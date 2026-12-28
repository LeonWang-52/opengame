import { generationFailureCode, persistedGenerationRejection, type TerminalMediaJobError } from './media-job-failure.ts';
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { and, eq } from 'drizzle-orm';
import { MAX_MEDIA_BYTES, ProviderError, mediaType } from '../../gateway/network.ts';
import { DEFAULT_GALLERY_THUMBNAIL_SPEC, type AssetReference } from '../../shared/asset-library.ts';
import type { Model } from '../../shared/gateway.ts';
import { normalizeClientApp, normalizeStudio, normalizeWorkType, normalizeWorkspaceType, sanitizeV2EntityId, sanitizeV2UpstreamErrorCode } from '../../tracking/v2/contract.ts';
import type { V2FailureCategory, V2GenerationFailureCode, V2GenerationFailureStage, V2Modality } from '../../tracking/v2/enums.ts';
import type { CloudTrackingHandle } from '../cloud-tracking.ts';
import { clearMediaBalanceCircuit, tripMediaBalanceCircuit, type MediaBalanceCircuitRedis } from '../services/media-balance-circuit.ts';
import { extractInvalidInputTrackingFields } from '../services/media-preflight-guidance.ts';
import { CloudError, isCloudError } from '../contracts/errors.ts';
import type { JobProgressEvent } from '../contracts/events.ts';
import { readRetrySaveRequestId, type MediaGenerateJobName, type MediaGeneratePayloadMap } from '../contracts/jobs.ts';
import type { StoragePort } from '../contracts/storage.ts';
import type { Database, DbExecutor } from '../db/client.ts';
import { DEFAULT_LIBRARY_QUOTA_SETTINGS } from '../services/library-quota-config.ts';
import { hasLibraryCopyReservation, lockWorkspaceLibraryQuota, refreshLibraryCopyReservation, refreshWorkerQuotaReservation, resolveWorkerLibraryQuotaLimit, settleLibraryQuotaReservation, type LibraryQuotaGuard } from '../services/library-quota-ledger.ts';
import { asInsert, asUpdate } from '../db/helpers.ts';
import { workspaces } from '../db/schema/auth.ts';
import { assets, assetVersions, type AssetModality } from '../db/schema/blobs-assets.ts';
import { jobs } from '../db/schema/jobs.ts';
import type { Logger } from '../infra/logger.ts';
import { cancelChannel, jobChannel, type RedisEventBus } from '../infra/redis.ts';
import { thumbnailKey, workspaceBlobKey } from '../infra/storage.ts';
import type { ThumbnailFormat } from '../services/image-thumbnail.ts';
import { GatewayError } from '../services/model-gateway.ts';
import {
  deterministicUuid,
  locationColumns,
  readLibraryBuffer,
  type LibraryFileLocation,
  type LibraryFileStore,
} from '../services/shelf-asset-store.ts';
import { commitLocalFileToLibrary } from '../services/shelf-library-shards.ts';
import {
  claimOrTakeOverMediaJob,
  parseMediaGenerationInput,
  tryCooperativeMediaBusyRequeue,
  yieldCooperativeMediaPoll,
  type ParsedGenerationInput,
} from './media-claim-lifecycle.ts';
import { classifyMediaGenerationFailure } from './media-generate-failure.ts';
import {
  defaultGenerateThumbnailBuffer,
  normalizeSdrPngFileIfApplicable,
  probeMediaFile,
  type ProbedMediaInfo,
} from './media-ingest.ts';
import {
  createMediaDownloadSemaphore,
  DEFAULT_BALANCE_CIRCUIT_TTL_MS,
  DEFAULT_CONCURRENCY_COOLDOWN_MS,
  DEFAULT_CONCURRENCY_PROBE_TTL_MS,
  DEFAULT_COOPERATIVE_POLL_INTERVAL_MS,
  DEFAULT_MEDIA_DOWNLOAD_CONCURRENCY,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_STALE_CLAIM_TIMEOUT_MS,
  isMediaJobCancelledError,
  MediaJobCancelledError,
  resolveCloudMediaPollTimeoutMs,
  type MediaDownloadSemaphore,
  type MediaQueueCoordinationStore,
} from './media-queue-coordination.ts';
import {
  classifyBalanceCircuitTrigger,
  classifyPreSubmitBusyError,
  classifyRemoteTerminalBusyError,
  isExpiredCachedReferenceSubmitError,
  resolveRunningCapPerWorkspace,
  type CloudBusyClassification,
} from './media-queue-policy.ts';
export { classifyMediaGenerationFailure } from './media-generate-failure.ts';
export {
  CLOUD_MEDIA_MODALITY_POLL_TIMEOUT_MS,
  createMediaDownloadSemaphore,
  DEFAULT_MEDIA_DOWNLOAD_CONCURRENCY,
  InMemoryMediaQueueCoordinationStore,
  RedisMediaQueueCoordinationStore,
  resolveCloudMediaPollTimeoutMs,
  type BalanceCircuitBlock,
  type MediaDownloadSemaphore,
  type MediaQueueCoordinationStore,
} from './media-queue-coordination.ts';
export interface GatewayCallContext {
  readonly workspaceId: string;
  readonly externalWorkspaceId?: string;
  readonly externalUserId?: string;
  readonly appUserId?: string;
  readonly amrWorkspaceMemberId?: string;
  readonly amrWorkspaceRole?: 'owner' | 'admin' | 'member';
  readonly amrWorkspaceLifecycleState?: string;
  readonly signal: AbortSignal;
  readonly idempotencyKey?: string;
}
export interface GatewayUploadedInput {
  readonly remoteAssetId: string;
  readonly role?: 'first_frame' | 'last_frame' | 'reference';
}
export interface GatewaySubmitInput {
  readonly requireSignupGrant?: boolean;
  readonly jobId: string;
  readonly modality: AssetModality;
  readonly mode: 'text-to-image' | 'text-to-video' | 'text-to-audio' | 'text-to-speech';
  readonly modelId: string;
  readonly prompt: string;
  readonly parameters: Record<string, unknown>;
  readonly inputs: readonly GatewayUploadedInput[];
}
export interface GatewayTaskOutput {
  readonly remoteAssetId?: string;
  readonly downloadUrl?: string;
  readonly contentPath?: string;
  readonly inlineBytes?: Buffer;
  readonly mimeType?: string;
  readonly sizeBytes?: number;
}
export interface GatewayTaskPollResult {
  readonly remoteTaskId: string;
  readonly status: 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  readonly outputs?: readonly GatewayTaskOutput[];
  readonly metadata?: Record<string, unknown>;
  readonly error?: {
    readonly code: string;
    readonly message: string;
    readonly retryable?: boolean;
    readonly outcomeUnknown?: boolean;
    readonly upstreamCode?: string;
    readonly retryAfterMs?: number;
  };
}
export interface PlatformModelGateway {
  readonly providerId: 'opendesign';
  listMediaModels(ctx: GatewayCallContext): Promise<Model[]>;
  uploadReference(
    ctx: GatewayCallContext,
    input: { bytes: Buffer; mimeType: string; idempotencyKey: string },
  ): Promise<{ remoteAssetId: string }>;
  submitTask(ctx: GatewayCallContext, input: GatewaySubmitInput): Promise<{ remoteTaskId: string }>;
  pollTask(
    ctx: GatewayCallContext,
    input: { modality: AssetModality; remoteTaskId: string },
  ): Promise<GatewayTaskPollResult>;
  downloadOutput(
    ctx: GatewayCallContext,
    output: GatewayTaskOutput,
  ): Promise<ReadableStream<Uint8Array>>;
}
export interface MediaGenerateDeps {
  readonly db: Database;
  readonly storage: StoragePort;
  readonly eventBus: Pick<RedisEventBus, 'publish' | 'subscribe'>;
  readonly logger: Logger;
  readonly workerId: string;
  readonly gateway: PlatformModelGateway;
  readonly libraryQuota?: LibraryQuotaGuard;
  readonly libraryQuotaHardBlockEnabled?: boolean;
  readonly libraryQuotaReservationTtlSec?: number;
  readonly libraryQuotaLimitBytes?: number;
  readonly libraryQuotaFailOpen?: boolean;
  readonly cloudTracking?: CloudTrackingHandle;
  readonly balanceCircuitRedis?: MediaBalanceCircuitRedis;
  readonly pollIntervalMs?: number;
  readonly maxPollMs?: number;
  readonly tmpBaseDir?: string;
  readonly probeMedia?: (filePath: string, modality: AssetModality) => Promise<ProbedMediaInfo>;
  readonly generateThumbnailBuffer?: (
    filePath: string,
    media: ProbedMediaInfo,
    options: { width: number; format?: ThumbnailFormat },
  ) => Promise<Buffer | null>;
  readonly library?: LibraryFileStore | null;
  readonly delayJob?: (delayMs: number) => Promise<void>;
  readonly promoteToInFlightPriority?: () => Promise<void>;
  readonly coordination?: MediaQueueCoordinationStore;
  readonly downloadSemaphore?: MediaDownloadSemaphore;
  readonly staleClaimTimeoutMs?: number;
  readonly maxConcurrencyQueueWindowMs?: number;
  readonly concurrencyCooldownMs?: number;
  readonly balanceCircuitTtlMs?: number;
  readonly maxBusyRequeues?: number;
  readonly maxBusyQueueWindowMs?: number;
  readonly videoBusyQueueWindowMs?: number;
  readonly maxRunningPerWorkspace?: number;
  readonly busyBaseDelayMs?: number;
  readonly jitterUnit?: () => number;
}
const defaultProcessDownloadSemaphore = createMediaDownloadSemaphore(DEFAULT_MEDIA_DOWNLOAD_CONCURRENCY);
const MAX_TRANSIENT_POLL_ERRORS = 5;
async function writeGeneratedThumbnail(
  storage: StoragePort,
  key: string,
  bytes: Buffer,
  contentType: string,
): Promise<void> {
  try {
    await storage.putObject(key, bytes, contentType, bytes.byteLength);
  } catch (error) {
    if (isCloudError(error)) throw error;
    throw new CloudError('STORAGE_ERROR', 'Could not store the generated media thumbnail', {
      status: 503,
      cause: error,
    });
  }
}
function requireLibrary(deps: Pick<MediaGenerateDeps, 'library'>): LibraryFileStore {
  if (!deps.library) {
    throw new CloudError('SERVICE_UNAVAILABLE', 'Library files need Shelf, which is not configured for this worker', {
      status: 503,
    });
  }
  return deps.library;
}
async function delayWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw new MediaJobCancelledError();
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new MediaJobCancelledError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
async function writeGatewayOutputToFile(
  gateway: PlatformModelGateway,
  callCtx: GatewayCallContext,
  output: GatewayTaskOutput,
  destPath: string,
): Promise<{ bytes: number; sha256: string }> {
  if (output.inlineBytes && output.inlineBytes.byteLength > 0) {
    if (output.inlineBytes.byteLength > MAX_MEDIA_BYTES) {
      throw new CloudError('INVALID_ARGUMENT', 'Generated media output exceeds byte limit', { status: 413 });
    }
    await writeFile(destPath, output.inlineBytes);
    return {
      bytes: output.inlineBytes.byteLength,
      sha256: createHash('sha256').update(output.inlineBytes).digest('hex'),
    };
  }
  const webStream = await gateway.downloadOutput(callCtx, output);
  const nodeStream = Readable.fromWeb(webStream as Parameters<typeof Readable.fromWeb>[0]);
  const digest = createHash('sha256');
  let bytes = 0;
  const limiter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buf.byteLength;
      if (bytes > MAX_MEDIA_BYTES) {
        callback(new CloudError('INVALID_ARGUMENT', 'Generated media output exceeds byte limit', { status: 413 }));
        return;
      }
      digest.update(buf);
      callback(null, buf);
    },
  });
  await pipeline(nodeStream, limiter, createWriteStream(destPath, { mode: 0o600 }));
  return { bytes, sha256: digest.digest('hex') };
}
async function defaultProbeGeneratedMedia(filePath: string, modality: AssetModality): Promise<ProbedMediaInfo> {
  try {
    return await probeMediaFile(filePath);
  } catch {
    // fail-open: fallback to deterministic magic-byte inspection when ffprobe is unavailable in minimal test environments.
    const bytes = await readFile(filePath);
    const detected = mediaType(bytes, modality);
    return {
      modality,
      mimeType: detected.mimeType,
      extension: detected.extension,
      sizeBytes: bytes.byteLength,
    };
  }
}
export async function processMediaGenerateJob<K extends MediaGenerateJobName>(
  deps: MediaGenerateDeps,
  name: K,
  payload: MediaGeneratePayloadMap[K],
): Promise<Record<string, unknown>> {
  const { jobId, workspaceId } = payload;
  const claimToken = randomUUID();
  const retrySave = name === 'retry_save_generation';
  const workDir = path.join(deps.tmpBaseDir ?? os.tmpdir(), `om-gen-${jobId}-${claimToken}`);
  const abortController = new AbortController();
  const pollIntervalMs =
    deps.pollIntervalMs ?? (deps.delayJob ? DEFAULT_COOPERATIVE_POLL_INTERVAL_MS : DEFAULT_POLL_INTERVAL_MS);
  const downloadSemaphore = deps.downloadSemaphore ?? defaultProcessDownloadSemaphore;
  const staleClaimTimeoutMs = deps.staleClaimTimeoutMs ?? DEFAULT_STALE_CLAIM_TIMEOUT_MS;
  const concurrencyCooldownMs = deps.concurrencyCooldownMs ?? DEFAULT_CONCURRENCY_COOLDOWN_MS;
  const balanceCircuitTtlMs = deps.balanceCircuitTtlMs ?? DEFAULT_BALANCE_CIRCUIT_TTL_MS;
  const runningCap = deps.maxRunningPerWorkspace ?? resolveRunningCapPerWorkspace();
  const settleGenerationReservation = (executor: DbExecutor, state: 'committed' | 'released') => deps.libraryQuotaHardBlockEnabled
    ? settleLibraryQuotaReservation(executor, workspaceId, `generation:${jobId}`, state)
    : Promise.resolve();
  let unsubscribeCancel: (() => Promise<void>) | null = null;
  let claimedJob: typeof jobs.$inferSelect | null = null;
  let claimedFromRunning = false;
  let terminalHandled = false;
  let savePending = retrySave;
  let currentStage: V2GenerationFailureStage = 'upstream';
  let pollTimedOut = false;
  let parsedModality: AssetModality | null = null;
  let parsedSpec: ParsedGenerationInput | null = null;
  let actorUserId: string | undefined;
  let resolvedExternalWorkspaceId: string | null = null;
  let resolvedWorkspaceType: 'personal' | 'team' | 'none' = 'personal';
  let terminalResultTracked = false;
  const startedRunMs = Date.now();
  let submitRefused = false;
  const classifyGenerationFailure = (
    rawCode?: string,
    stage?: string,
    upstreamCode?: string,
  ): {
    failureStage: V2GenerationFailureStage;
    failureCode: V2GenerationFailureCode;
    failureCategory: V2FailureCategory;
  } =>
    classifyMediaGenerationFailure(rawCode, stage, savePending, {
      upstreamCode,
      policyPhase: submitRefused ? 'submit' : 'result',
    });
  const emitMediaResult = (
    jobState: 'completed' | 'failed' | 'cancelled',
    _assetCount: number,
    failure?: { errorCode?: string; errorMessage?: string; stage?: string; upstreamErrorCode?: string },
  ) => {
    if (terminalResultTracked || !parsedModality || !deps.cloudTracking) return;
    terminalResultTracked = true;
    const spec = parsedSpec;
    const outcome = jobState === 'completed' ? 'success' : jobState === 'cancelled' ? 'cancelled' : 'failure';
    const safeUpstreamCode =
      outcome !== 'success' ? sanitizeV2UpstreamErrorCode(failure?.upstreamErrorCode) : undefined;
    const failInfo =
      outcome === 'failure'
        ? classifyGenerationFailure(failure?.errorCode, failure?.stage, safeUpstreamCode)
        : undefined;
    const invalidInputMeta =
      failInfo?.failureCode === 'invalid_input'
        ? extractInvalidInputTrackingFields(failure?.errorCode)
        : undefined;
    const createdAtMs = claimedJob?.createdAt ? claimedJob.createdAt.getTime() : startedRunMs;
    const queuedAtMs = spec?.attemptQueuedAtMs ?? createdAtMs;
    const effectiveStartMs = claimedJob?.startedAt ? claimedJob.startedAt.getTime() : startedRunMs;
    const queueMs = Math.max(0, Math.round(effectiveStartMs - queuedAtMs));
    const durationMs = Math.max(0, Math.round(Date.now() - queuedAtMs));
    const caller = spec?.caller ?? 'user';
    const clientApp = caller === 'external_client' ? normalizeClientApp(spec?.clientApp).clientApp : undefined;
    const attemptNo = Math.max(1, spec?.attemptNo ?? 1);
    const workId = sanitizeV2EntityId(claimedJob?.projectId ?? spec?.workId ?? undefined);
    const chatId = sanitizeV2EntityId(spec?.chatId);
    const turnId = sanitizeV2EntityId(spec?.turnId);
    const v2Modality: V2Modality = parsedModality;
    deps.cloudTracking.trackGenerationFinished(
      {
        accountId: actorUserId,
        workspaceId: resolvedExternalWorkspaceId,
        workspaceType: resolvedWorkspaceType,
        studio: normalizeStudio(
          spec?.studio ?? (workId ? 'motion' : caller === 'own_agent' ? 'super_agent' : 'none'),
        ),
        workType: normalizeWorkType(spec?.workType ?? (workId ? 'motion' : 'none')),
        surface: caller === 'external_client' ? 'external_mcp' : 'cloud_web',
        traceId: spec?.traceId ?? claimedJob?.requestId ?? jobId,
      },
      {
        generation_id: jobId,
        attempt_no: attemptNo,
        modality: v2Modality,
        model_id: spec?.modelId ?? 'unknown',
        model_provider: spec?.modelProvider ?? 'opendesign_gateway',
        ...(spec?.capabilityId ? { capability_id: spec.capabilityId } : {}),
        billing_route: spec?.billingRoute ?? 'platform',
        caller,
        ...(clientApp ? { client_app: clientApp } : {}),
        outcome,
        ...(failInfo
          ? {
              failure_stage: failInfo.failureStage,
              failure_code: failInfo.failureCode,
              failure_category: failInfo.failureCategory,
            }
          : {}),
        ...(safeUpstreamCode ? { upstream_error_code: safeUpstreamCode } : {}),
        ...(invalidInputMeta
          ? { error_code: invalidInputMeta.errorCode, invalid_field: invalidInputMeta.invalidField, error_reason: invalidInputMeta.errorReason }
          : {}),
        duration_ms: durationMs,
        queue_ms: queueMs,
        ...(workId ? { work_id: workId } : {}),
        ...(chatId ? { chat_id: chatId } : {}),
        ...(turnId ? { turn_id: turnId } : {}),
      },
    );
  };
  const publishProgress = async (
    state: JobProgressEvent['state'],
    stage: string,
    progress: number,
    extra: Partial<JobProgressEvent> = {},
  ) => {
    const event: JobProgressEvent = {
      jobId,
      workspaceId,
      projectId: claimedJob?.projectId ?? null,
      kind: 'media_generate',
      state,
      stage,
      progress,
      ts: Date.now(),
      ...extra,
    };
    await deps.eventBus.publish(jobChannel(jobId), event).catch(() => {
      // fail-open: best-effort SSE progress broadcast.
    });
  };
  try {
    const claimOutcome = await claimOrTakeOverMediaJob({
      db: deps.db,
      jobId,
      workspaceId,
      name,
      workerId: deps.workerId,
      claimToken,
      runningCap,
      staleClaimTimeoutMs,
      canDeferPollWakeup: Boolean(deps.delayJob) && !retrySave,
    });
    if (claimOutcome.kind === 'skipped') {
      deps.logger.info('Skipping ineligible media-generate job', { jobId, workspaceId, name });
      // fail-open: skip handling must not fail because cleanup could not reach the ledger.
      if (claimOutcome.terminal === true) await settleGenerationReservation(deps.db, 'released').catch(() => {});
      return { skipped: true, jobId };
    }
    if (claimOutcome.kind === 'poll_cap_exceeded') {
      const unitRaw = deps.jitterUnit ? deps.jitterUnit() : Math.random();
      const unit = Number.isFinite(unitRaw) ? Math.min(1, Math.max(0, unitRaw)) : 0.5;
      const deferMs = Math.max(10, Math.round(Math.min(pollIntervalMs, 1_000) * (0.8 + unit * 0.4)));
      await deps.delayJob!(deferMs);
      terminalHandled = true;
      return { jobId, state: 'polling', stage: claimOutcome.row.stage ?? 'generating', remoteId: claimOutcome.row.remoteId, deferredByRunningCap: true, delayMs: deferMs };
    }
    if (claimOutcome.kind === 'crashed_pre_submit') {
      const crashedRow = claimOutcome.row;
      claimedJob = crashedRow;
      // fail-open: cleanup must not hide the crashed-job error.
      await settleGenerationReservation(deps.db, 'released').catch(() => {});
      try {
        const crashedSpec = parseMediaGenerationInput((crashedRow.inputPayload ?? {}) as Record<string, unknown>);
        parsedSpec = crashedSpec;
        parsedModality = crashedSpec.modality;
        actorUserId = crashedSpec.appUserId ?? crashedSpec.accountId ?? crashedSpec.externalUserId;
        resolvedExternalWorkspaceId = crashedSpec.externalWorkspaceId ?? null;
        resolvedWorkspaceType = normalizeWorkspaceType(crashedSpec.workspaceType ?? 'personal');
      } catch {
        // fail-open: best-effort telemetry enrichment for malformed crashed job payload.
      }
      await publishProgress('failed', 'failed', 0, {
        errorCode: 'request_state_unknown',
        errorMessage: claimOutcome.message,
        remoteTerminal: false,
      });
      emitMediaResult('failed', 0, { errorCode: 'request_state_unknown', stage: 'upstream' });
      terminalHandled = true;
      throw new GatewayError('request_state_unknown', claimOutcome.message, {
        outcomeUnknown: true,
        retryable: false,
      });
    }
    claimedJob = claimOutcome.row;
    claimedFromRunning = claimOutcome.kind === 'claimed';
    const retrySaveRequestId = retrySave ? readRetrySaveRequestId(claimedJob.resultJson) : null;
    unsubscribeCancel = await deps.eventBus.subscribe(cancelChannel(jobId), () => {
      abortController.abort(new MediaJobCancelledError());
    });
    const spec = parseMediaGenerationInput((claimedJob.inputPayload ?? {}) as Record<string, unknown>);
    parsedSpec = spec;
    parsedModality = spec.modality;
    actorUserId = spec.appUserId ?? spec.accountId ?? spec.externalUserId;
    resolvedExternalWorkspaceId = spec.externalWorkspaceId ?? null;
    resolvedWorkspaceType = normalizeWorkspaceType(spec.workspaceType ?? 'personal');
    if (!resolvedExternalWorkspaceId && deps.cloudTracking?.isEnabled()) {
      try {
        const query = deps.db
          .select({
            externalWorkspaceId: workspaces.externalWorkspaceId,
            workspaceType: workspaces.workspaceType,
          })
          .from(workspaces)
          .where(eq(workspaces.id, workspaceId));
        const rows = typeof query?.limit === 'function' ? await query.limit(1) : await query;
        const ws = Array.isArray(rows) ? rows[0] : undefined;
        if (ws) {
          resolvedExternalWorkspaceId = ws.externalWorkspaceId ?? null;
          resolvedWorkspaceType = normalizeWorkspaceType(ws.workspaceType);
        }
      } catch {
        // fail-open: best-effort workspace lookup for telemetry enrichment.
      }
    }
    let activeSubmitIdempotencyKey = spec.submitIdempotencyKey ?? jobId;
    const callCtx: GatewayCallContext = {
      workspaceId,
      externalWorkspaceId: spec.externalWorkspaceId,
      externalUserId: spec.externalUserId,
      appUserId: spec.appUserId,
      amrWorkspaceMemberId: spec.amrWorkspaceMemberId,
      amrWorkspaceRole: spec.amrWorkspaceRole,
      amrWorkspaceLifecycleState: spec.amrWorkspaceLifecycleState,
      signal: abortController.signal,
      get idempotencyKey() {
        return activeSubmitIdempotencyKey;
      },
    };
    const balanceActorId = spec.accountId ?? spec.appUserId ?? spec.externalUserId ?? 'anon';
    if (claimedFromRunning && claimedJob.state === 'cancelling') {
      const cancelNow = new Date();
      await deps.db
        .update(jobs)
        .set(
          asUpdate(jobs, {
            state: 'cancelled',
            stage: 'cancelled',
            savePending: false,
            workerId: null,
            claimToken: null,
            terminalAt: cancelNow,
            updatedAt: cancelNow,
          }),
        )
        .where(and(eq(jobs.id, jobId), eq(jobs.workspaceId, workspaceId), eq(jobs.claimToken, claimToken)));
      await publishProgress('cancelled', 'cancelled', 0);
      emitMediaResult('cancelled', 0);
      // fail-open: cleanup must not hide the cancellation result.
      await settleGenerationReservation(deps.db, 'released').catch(() => {});
      terminalHandled = true;
      return { jobId, state: 'cancelled', ...(claimedJob.remoteId ? { remoteId: claimedJob.remoteId } : {}) };
    }
    const recordBalanceCircuitIfApplicable = async (err: unknown) => {
      if (spec.billingRoute !== 'platform' || spec.requireSignupGrant || !deps.coordination) return;
      const trigger = classifyBalanceCircuitTrigger(err);
      if (!trigger) return;
      await deps.coordination.setBalanceBlock({
        workspaceId,
        actorId: balanceActorId,
        ...(trigger.accountWide ? {} : { modality: spec.modality, modelId: spec.modelId }),
        errorCode: trigger.errorCode,
        errorMessage: trigger.errorMessage,
        ttlMs: balanceCircuitTtlMs,
      });
      await deps.coordination.clearConcurrencyCooldown(workspaceId, spec.modality);
    };
    const rawInputRecord: Record<string, unknown> =
      claimedJob.inputPayload && typeof claimedJob.inputPayload === 'object' && !Array.isArray(claimedJob.inputPayload)
        ? { ...(claimedJob.inputPayload as Record<string, unknown>) }
        : {};
    let uploadedInputsSnapshot: GatewayUploadedInput[] = [...spec.cachedUploadedInputs];
    const tryCooperativeBusyRequeue = (
      busy: CloudBusyClassification,
      options?: { fromPacingGate?: boolean; countAsUpstreamBusyRequeue?: boolean },
    ) =>
      tryCooperativeMediaBusyRequeue({
        busy,
        fromPacingGate: options?.fromPacingGate,
        countAsUpstreamBusyRequeue: options?.countAsUpstreamBusyRequeue,
        claimedFromRunning,
        delayJob: deps.delayJob,
        isGenerateMedia: name === 'generate_media',
        savePending,
        aborted: abortController.signal.aborted,
        spec,
        maxConcurrencyQueueWindowMs: deps.maxConcurrencyQueueWindowMs,
        maxBusyRequeues: deps.maxBusyRequeues,
        maxBusyQueueWindowMs: deps.maxBusyQueueWindowMs,
        videoBusyQueueWindowMs: deps.videoBusyQueueWindowMs,
        busyBaseDelayMs: deps.busyBaseDelayMs,
        jitterUnit: deps.jitterUnit,
        concurrencyCooldownMs,
        coordination: deps.coordination,
        activeSubmitIdempotencyKey,
        rawInputRecord,
        uploadedInputsSnapshot,
        db: deps.db,
        jobId,
        workspaceId,
        workerId: deps.workerId,
        claimToken,
        logger: deps.logger,
        publishProgress,
        onCancelled: () => emitMediaResult('cancelled', 0),
        onSettledYield: () => {
          terminalHandled = true;
        },
    });
    const releaseCancelledResult = async (result: Record<string, unknown>) => {
      if (result.state === 'cancelled') await settleGenerationReservation(deps.db, 'released').catch(() => { /* fail-open: cancellation cleanup is best effort. */ });
      return result;
    };
    if (claimOutcome.kind === 'cap_exceeded') {
      const requeued = await tryCooperativeBusyRequeue(
        { canRequeue: true, kind: 'pre_submit_busy', queueReason: 'server_busy' },
        { countAsUpstreamBusyRequeue: false },
      );
      if (requeued) return releaseCancelledResult(requeued);
      throw new GatewayError(
        'server_busy',
        `Workspace active worker running media cap (${runningCap}) wait window exceeded`,
        { status: 429, retryable: false },
      );
    }
    let remoteId: string | null =
      claimedJob.remoteId
      ?? (name === 'resume_generation' ? (payload as MediaGeneratePayloadMap['resume_generation']).remoteId : null);
    if (name === 'generate_media' && !savePending && !remoteId) {
      const estimate = deps.libraryQuota?.settings.generationEstimateBytes[spec.modality] ?? DEFAULT_LIBRARY_QUOTA_SETTINGS.generationEstimateBytes[spec.modality];
      const allowed = await refreshWorkerQuotaReservation(deps.db, deps.libraryQuota, workspaceId, `generation:${jobId}`, estimate, deps.libraryQuotaReservationTtlSec, deps.libraryQuotaHardBlockEnabled, deps.libraryQuotaLimitBytes, deps.libraryQuotaFailOpen);
      if (!allowed) throw new CloudError('LIBRARY_QUOTA_EXCEEDED', 'Generation library quota is full', { status: 413 });
    }
    const maxPollMs = deps.maxPollMs ?? resolveCloudMediaPollTimeoutMs(spec.modality);
    if (!remoteId) {
      if (
        name === 'generate_media'
        && !savePending
        && spec.billingRoute === 'platform'
        && !spec.requireSignupGrant
        && deps.coordination
      ) {
        const balanceBlock = await deps.coordination.getBalanceBlock({
          workspaceId,
          actorId: balanceActorId,
          modality: spec.modality,
          modelId: spec.modelId,
        });
        if (balanceBlock) {
          submitRefused = true;
          throw new GatewayError(balanceBlock.errorCode, balanceBlock.errorMessage, {
            status: 402,
            upstreamCode: balanceBlock.errorCode,
            retryable: false,
          });
        }
      }
      if (name === 'generate_media' && !savePending && deps.delayJob && deps.coordination) {
        const cooldownUntilMs = await deps.coordination.getConcurrencyCooldownUntil(workspaceId, spec.modality);
        if (cooldownUntilMs !== null) {
          const paced = await tryCooperativeBusyRequeue(
            { canRequeue: true, kind: 'pre_submit_busy', queueReason: 'concurrency_limit' },
            { fromPacingGate: true },
          );
          if (paced) return releaseCancelledResult(paced);
        } else if (
          spec.busyQueueReason === 'concurrency_limit'
          && spec.references.length > 0
          && uploadedInputsSnapshot.length < spec.references.length
          && deps.coordination.tryAcquireConcurrencyProbe
        ) {
          const acquired = await deps.coordination.tryAcquireConcurrencyProbe(workspaceId, spec.modality);
          if (!acquired) {
            const paced = await tryCooperativeBusyRequeue(
              {
                canRequeue: true,
                kind: 'pre_submit_busy',
                queueReason: 'concurrency_limit',
                retryAfterMs: DEFAULT_CONCURRENCY_PROBE_TTL_MS,
              },
              { fromPacingGate: true },
            );
            if (paced) return releaseCancelledResult(paced);
          }
        }
      }
      let uploadGeneration = spec.uploadGeneration;
      let retriedExpiredUploads = false;
      while (!remoteId) {
        let usedCachedUploads = false;
        try {
          const uploadedInputs: GatewayUploadedInput[] = [];
          if (spec.references.length > 0 && uploadedInputsSnapshot.length === spec.references.length) {
            usedCachedUploads = true;
            uploadedInputs.push(...uploadedInputsSnapshot);
          } else {
            await publishProgress('running', 'uploading', 10);
            for (const [index, ref] of spec.references.entries()) {
              if (abortController.signal.aborted) throw new MediaJobCancelledError();
              const cached = uploadedInputsSnapshot[index];
              if (cached && cached.remoteAssetId) {
                usedCachedUploads = true;
                uploadedInputs.push(cached);
                continue;
              }
              currentStage = 'download';
              const bytes = ref.location
                ? await readLibraryBuffer(requireLibrary(deps), ref.location, MAX_MEDIA_BYTES)
                : await deps.storage.getObjectBuffer(workspaceBlobKey(workspaceId, ref.sha256), MAX_MEDIA_BYTES);
              currentStage = 'upstream';
              const uploadKey =
                uploadGeneration > 0 ? `${jobId}-upload-g${uploadGeneration}-${index}` : `${jobId}-upload-${index}`;
              const uploaded = await deps.gateway.uploadReference(callCtx, {
                bytes,
                mimeType: ref.mimeType,
                idempotencyKey: uploadKey,
              });
              const entry: GatewayUploadedInput = {
                remoteAssetId: uploaded.remoteAssetId,
                ...(ref.role ? { role: ref.role } : {}),
              };
              uploadedInputs.push(entry);
              uploadedInputsSnapshot = [...uploadedInputs];
            }
            if (uploadedInputs.length > 0) {
              rawInputRecord.__cachedUploadedInputs = uploadedInputs;
            }
          }
          currentStage = 'upstream';
          await publishProgress('running', 'submitting', 20);
          const submitted = await deps.gateway.submitTask(callCtx, {
            jobId,
            modality: spec.modality,
            mode: spec.mode,
            modelId: spec.modelId,
            prompt: spec.prompt,
            parameters: spec.parameters,
            ...(spec.requireSignupGrant ? { requireSignupGrant: true } : {}),
            inputs: uploadedInputs,
          }).catch((error: unknown) => {
            submitRefused = error instanceof GatewayError && !error.outcomeUnknown;
            throw error;
          });
          remoteId = submitted.remoteTaskId;
          await deps.coordination?.clearConcurrencyProbe?.(workspaceId, spec.modality);
        } catch (submitErr) {
          if (
            currentStage === 'upstream'
            && usedCachedUploads
            && !retriedExpiredUploads
            && spec.references.length > 0
            && isExpiredCachedReferenceSubmitError(submitErr)
          ) {
            submitRefused = false;
            retriedExpiredUploads = true;
            uploadGeneration += 1;
            uploadedInputsSnapshot = [];
            delete rawInputRecord.__cachedUploadedInputs;
            activeSubmitIdempotencyKey = randomUUID();
            rawInputRecord.__uploadGeneration = uploadGeneration;
            rawInputRecord.__submitIdempotencyKey = activeSubmitIdempotencyKey;
            continue;
          }
          if (currentStage === 'upstream') {
            await recordBalanceCircuitIfApplicable(submitErr);
            const requeued = await tryCooperativeBusyRequeue(classifyPreSubmitBusyError(submitErr));
            if (requeued) return releaseCancelledResult(requeued);
          }
          throw submitErr;
        }
      }
      const submittedNow = new Date();
      const persistedDeadline = new Date(submittedNow.getTime() + maxPollMs);
      rawInputRecord.__pollAttempts = 0;
      rawInputRecord.__transientPollErrors = 0;
      const persisted = await deps.db
        .update(jobs)
        .set(
          asUpdate(jobs, {
            remoteId,
            stage: 'submitted',
            progress: 25,
            deadlineAt: persistedDeadline,
            ...(uploadedInputsSnapshot.length > 0 || uploadGeneration > 0
              ? {
                  inputPayload: {
                    ...rawInputRecord,
                    ...(uploadedInputsSnapshot.length > 0 ? { __cachedUploadedInputs: uploadedInputsSnapshot } : {}),
                  },
                }
              : {}),
            updatedAt: submittedNow,
          }),
        )
        .where(and(eq(jobs.id, jobId), eq(jobs.workspaceId, workspaceId), eq(jobs.claimToken, claimToken)))
        .returning({ id: jobs.id });
      if (persisted.length === 0) {
        throw new Error('CLAIM_TOKEN_LOST');
      }
      claimedJob = { ...claimedJob, remoteId, deadlineAt: persistedDeadline };
      await deps.promoteToInFlightPriority?.().catch(() => {
        // fail-open: BullMQ priority promotion is best-effort after PG remote_id commit.
      });
      await publishProgress('running', 'submitted', 25);
    } else if (claimedJob.remoteId !== remoteId || !claimedJob.deadlineAt) {
      const nextDeadline = claimedJob.deadlineAt ?? new Date(Date.now() + maxPollMs);
      await deps.db
        .update(jobs)
        .set(
          asUpdate(jobs, {
            remoteId,
            stage: claimedJob.stage && claimedJob.stage !== 'claiming' ? claimedJob.stage : 'polling',
            deadlineAt: nextDeadline,
            updatedAt: new Date(),
          }),
        )
        .where(and(eq(jobs.id, jobId), eq(jobs.workspaceId, workspaceId), eq(jobs.claimToken, claimToken)));
      claimedJob = { ...claimedJob, remoteId, deadlineAt: nextDeadline };
    }
    const pollDeadline =
      claimedJob.deadlineAt instanceof Date ? claimedJob.deadlineAt.getTime() : Date.now() + maxPollMs;
    const useCooperativePollYield = Boolean(deps.delayJob) && !retrySave;
    let pollResult: GatewayTaskPollResult | null = null;
    let transientErrors = spec.transientPollErrors;
    let localPollTicks = 0;
    while (Date.now() < pollDeadline) {
      if (abortController.signal.aborted) {
        throw new MediaJobCancelledError();
      }
      if (!useCooperativePollYield && localPollTicks > 0) {
        await delayWithSignal(pollIntervalMs, abortController.signal);
      }
      localPollTicks += 1;
      try {
        pollResult = await deps.gateway.pollTask(callCtx, {
          modality: spec.modality,
          remoteTaskId: remoteId,
        });
        transientErrors = 0;
      } catch (pollErr) {
        if (abortController.signal.aborted) throw new MediaJobCancelledError();
        transientErrors += 1;
        if (transientErrors >= MAX_TRANSIENT_POLL_ERRORS) {
          throw pollErr;
        }
        const reconnectProgress = Math.min(80, Math.max(Number(claimedJob.progress ?? 25), 25) + 3);
        if (useCooperativePollYield) {
          const remainingMs = pollDeadline - Date.now();
          if (remainingMs <= 0) break;
          const yielded = await yieldCooperativeMediaPoll({
            delayJob: deps.delayJob,
            db: deps.db,
            jobId,
            workspaceId,
            workerId: deps.workerId,
            claimToken,
            remoteId,
            pollDeadline,
            nextStage: 'reconnecting',
            nextProgress: reconnectProgress,
            prevTransientErrors: spec.transientPollErrors,
            nextTransientErrors: transientErrors,
            delayMs: Math.max(10, Math.min(pollIntervalMs, remainingMs)),
            rawInputRecord,
            uploadedInputsSnapshot,
            logger: deps.logger,
            publishProgress,
            onCancelled: () => emitMediaResult('cancelled', 0),
            onSettledYield: () => {
              terminalHandled = true;
            },
          });
          if (yielded) return releaseCancelledResult(yielded);
        }
        await publishProgress('running', 'reconnecting', reconnectProgress);
        continue;
      }
      if (pollResult.status === 'succeeded') {
        await deps.coordination?.clearConcurrencyCooldown(workspaceId, spec.modality);
        break;
      }
      if (pollResult.status === 'cancelled') {
        await deps.coordination?.clearConcurrencyCooldown(workspaceId, spec.modality);
        const outcomeUnknown = Boolean(pollResult.error?.outcomeUnknown);
        const errorCode = pollResult.error?.code ?? 'REMOTE_TASK_CANCELLED';
        const errorMessage = pollResult.error?.message ?? `Upstream generation task cancelled (${errorCode})`;
        let userCancelled: boolean = abortController.signal.aborted;
        if (!userCancelled) {
          try {
            const stateQuery = deps.db
              .select({ state: jobs.state })
              .from(jobs)
              .where(and(eq(jobs.id, jobId), eq(jobs.workspaceId, workspaceId), eq(jobs.claimToken, claimToken)));
            const stateRows = typeof stateQuery?.limit === 'function' ? await stateQuery.limit(1) : await stateQuery;
            const currentRow = Array.isArray(stateRows) ? (stateRows[0] as { state?: unknown } | undefined) : undefined;
            if (currentRow?.state === 'cancelling' || currentRow?.state === 'cancelled') {
              userCancelled = true;
            }
          } catch {
            // fail-open: fall back to abort signal alone if state check fails.
          }
        }
        const terminalNow = new Date();
        await deps.db
          .update(jobs)
          .set(
            asUpdate(jobs, {
              state: 'cancelled',
              stage: 'cancelled',
              remoteTerminal: !outcomeUnknown,
              savePending: false,
              failureStage: 'generating',
              errorCode,
              errorMessage,
              workerId: null,
              claimToken: null,
              resultJson: pollResult.error ? { error: pollResult.error } : null,
              terminalAt: terminalNow,
              updatedAt: terminalNow,
            }),
          )
          .where(and(eq(jobs.id, jobId), eq(jobs.workspaceId, workspaceId), eq(jobs.claimToken, claimToken)));
        await publishProgress('cancelled', 'cancelled', 0, {
          errorCode,
          errorMessage,
          remoteTerminal: !outcomeUnknown,
        });
        if (userCancelled || abortController.signal.aborted) {
          emitMediaResult('cancelled', 0);
        } else {
          emitMediaResult('failed', 0, {
            errorCode,
            stage: 'upstream',
            upstreamErrorCode: pollResult.error?.upstreamCode,
          });
        }
        await settleGenerationReservation(deps.db, 'released').catch(() => { /* fail-open: terminal cleanup is best effort. */ });
        terminalHandled = true;
        return { jobId, state: 'cancelled', remoteId };
      }

      if (pollResult.status === 'failed') {
        if (pollResult.error) {
          const requeued = await tryCooperativeBusyRequeue(classifyRemoteTerminalBusyError(pollResult.error));
          if (requeued) return releaseCancelledResult(requeued);
        }
        await deps.coordination?.clearConcurrencyCooldown(workspaceId, spec.modality);
        const outcomeUnknown = Boolean(pollResult.error?.outcomeUnknown);
        const errorCode = pollResult.error?.code ?? 'REMOTE_TASK_FAILED';
        const errorMessage = pollResult.error?.message ?? `Upstream generation task failed (${errorCode})`;
        await recordBalanceCircuitIfApplicable(
          new GatewayError(errorCode, errorMessage, {
            upstreamCode: pollResult.error?.upstreamCode,
            outcomeUnknown,
          }),
        );
        const terminalNow = new Date();
        const updatedFailed = await deps.db
          .update(jobs)
          .set(
            asUpdate(jobs, {
              state: 'failed',
              stage: 'failed',
              remoteTerminal: !outcomeUnknown,
              savePending: outcomeUnknown && savePending,
              failureStage: outcomeUnknown && savePending ? 'saving' : 'generating',
              errorCode,
              errorMessage,
              workerId: null,
              claimToken: null,
              resultJson: pollResult.error ? { error: pollResult.error } : null,
              terminalAt: terminalNow,
              updatedAt: terminalNow,
            }),
          )
          .where(
            and(
              eq(jobs.id, jobId),
              eq(jobs.workspaceId, workspaceId),
              eq(jobs.claimToken, claimToken),
              eq(jobs.state, 'running'),
            ),
          )
          .returning();

        if (updatedFailed.length === 0) {
          const updatedCancelled = await deps.db
            .update(jobs)
            .set(
              asUpdate(jobs, {
                state: 'cancelled',
                stage: 'cancelled',
                savePending: false,
                workerId: null,
                claimToken: null,
                terminalAt: terminalNow,
                updatedAt: terminalNow,
              }),
            )
            .where(
              and(
                eq(jobs.id, jobId),
                eq(jobs.workspaceId, workspaceId),
                eq(jobs.claimToken, claimToken),
                eq(jobs.state, 'cancelling'),
              ),
            )
            .returning();
          if (updatedCancelled.length > 0) {
            await publishProgress('cancelled', 'cancelled', 0);
            emitMediaResult('cancelled', 0);
            terminalHandled = true;
            return releaseCancelledResult({ jobId, state: 'cancelled', remoteId });
          }
        } else {
          if (!spec.requireSignupGrant && classifyGenerationFailure(errorCode, 'upstream', pollResult.error?.upstreamCode).failureCode === 'insufficient_balance') {
            await tripMediaBalanceCircuit(workspaceId, { redis: deps.balanceCircuitRedis });
          }
          await publishProgress('failed', 'failed', 0, {
            errorCode,
            errorMessage,
            remoteTerminal: !outcomeUnknown,
          });
          emitMediaResult('failed', 0, {
            errorCode,
            errorMessage,
            stage: 'upstream',
            upstreamErrorCode: pollResult.error?.upstreamCode,
          });
        }
        await settleGenerationReservation(deps.db, 'released').catch(() => { /* fail-open: terminal cleanup is best effort. */ });
        terminalHandled = true;
        throw new GatewayError(errorCode, errorMessage, {
          retryable: pollResult.error?.retryable,
          outcomeUnknown,
          upstreamCode: pollResult.error?.upstreamCode,
        });
      }

      const baseProgress = Math.max(Number(claimedJob.progress ?? 25), 25);
      const estimatedProgress = Math.min(80, Math.max(30, baseProgress + 5));
      if (useCooperativePollYield) {
        const remainingMs = pollDeadline - Date.now();
        if (remainingMs <= 0) break;
        const yielded = await yieldCooperativeMediaPoll({
          delayJob: deps.delayJob,
          db: deps.db,
          jobId,
          workspaceId,
          workerId: deps.workerId,
          claimToken,
          remoteId,
          pollDeadline,
          nextStage: 'generating',
          nextProgress: estimatedProgress,
          prevTransientErrors: spec.transientPollErrors,
          nextTransientErrors: 0,
          delayMs: Math.max(10, Math.min(pollIntervalMs, remainingMs)),
          rawInputRecord,
          uploadedInputsSnapshot,
          logger: deps.logger,
          publishProgress,
          onCancelled: () => emitMediaResult('cancelled', 0),
          onSettledYield: () => {
            terminalHandled = true;
          },
        });
        if (yielded) return releaseCancelledResult(yielded);
      }
      claimedJob = { ...claimedJob, progress: estimatedProgress };
      await publishProgress('running', 'generating', estimatedProgress);
    }

    if (!pollResult || pollResult.status !== 'succeeded') {
      pollTimedOut = true;
      throw new CloudError(
        'SERVICE_UNAVAILABLE',
        retrySave
          ? 'Timed out retrieving upstream media result; use retry_save to retry saving'
          : 'Upstream media generation timed out; use resume to continue polling',
        { status: 504 },
      );
    }

    const outputs = pollResult.outputs ?? [];
    if (outputs.length === 0) {
      throw new GatewayError('provider_error', 'Upstream generation completed without media outputs', {
        status: 502,
      });
    }

    const placements = outputs.map((_item, index) => ({
      assetId: index === 0 && spec.assetId ? spec.assetId : deterministicUuid(`${jobId}:asset:${index}`),
      versionId: deterministicUuid(`${jobId}:version:${index}`),
    }));
    const preparedOutputs: Array<{ sha256: string; sizeBytes: number; probed: ProbedMediaInfo }> = [];
    const locations: LibraryFileLocation[] = [];
    let resolvedLibrary: LibraryFileStore | null = null;

    await downloadSemaphore.run(async () => {
      currentStage = 'download';
      await mkdir(workDir, { recursive: true, mode: 0o700 });
      await publishProgress('running', 'downloading', 85);

      const probeFn = deps.probeMedia ?? defaultProbeGeneratedMedia;
      const thumbFn =
        deps.generateThumbnailBuffer
        ?? ((file: string, media: ProbedMediaInfo, opts: { width: number; format?: ThumbnailFormat }) =>
          defaultGenerateThumbnailBuffer(file, media, opts));

      const downloadedFiles: Array<{
        localPath: string;
        sha256: string;
        sizeBytes: number;
        probed: ProbedMediaInfo;
      }> = [];

      for (const [index, output] of outputs.entries()) {
        if (abortController.signal.aborted) throw new MediaJobCancelledError();
        const localPath = path.join(workDir, `output-${index}.bin`);
        const written = await writeGatewayOutputToFile(deps.gateway, callCtx, output, localPath);
        const probed = await probeFn(localPath, spec.modality);
        const normalized = await normalizeSdrPngFileIfApplicable(localPath, probed.mimeType, written.sha256);
        const sha256 = normalized.sha256;
        const thumbBuf = await thumbFn(localPath, probed, { width: 320 }).catch(() => /* fail-open: optional thumbnail */ null);
        if (thumbBuf && thumbBuf.byteLength > 0) {
          await writeGeneratedThumbnail(deps.storage, thumbnailKey(workspaceId, sha256, 'w320'), thumbBuf, 'image/jpeg');
        }
        if (probed.modality === 'image' && probed.mimeType.toLowerCase() !== 'image/svg+xml') {
          const galleryThumbBuf = await thumbFn(localPath, probed, { width: 640, format: 'webp' }).catch(() => /* fail-open: optional thumbnail */ null);
          if (galleryThumbBuf && galleryThumbBuf.byteLength > 0) {
            await writeGeneratedThumbnail(
              deps.storage,
              thumbnailKey(workspaceId, sha256, DEFAULT_GALLERY_THUMBNAIL_SPEC),
              galleryThumbBuf,
              'image/webp',
            );
          }
        }
        downloadedFiles.push({ localPath, sha256, sizeBytes: normalized.sizeBytes, probed });
      }

      savePending = true;
      currentStage = 'save';
      await publishProgress('running', 'saving', 92);

      // Files go to the workspace's Shelf library project (with shard rollover, OPEND-7848) before the PG transaction.
      const library = requireLibrary(deps);
      resolvedLibrary = library;
      for (const [index, item] of downloadedFiles.entries()) {
        locations.push(
          await commitLocalFileToLibrary({
            library,
            workspaceId,
            assetId: placements[index].assetId,
            versionId: placements[index].versionId,
            filename: `media.${item.probed.extension}`,
            filePath: item.localPath,
            sha256: item.sha256,
            sizeBytes: item.sizeBytes,
            contentType: item.probed.mimeType,
          }),
        );
        preparedOutputs.push({ sha256: item.sha256, sizeBytes: item.sizeBytes, probed: item.probed });
      }
    });
    const library = resolvedLibrary ?? requireLibrary(deps);
    const totalOutputBytes = preparedOutputs.reduce((sum, item) => sum + item.sizeBytes, 0);
    let generationCommitLimit = deps.libraryQuotaLimitBytes;
    const generationRequestId = `generation:${jobId}`;
    if (deps.libraryQuotaHardBlockEnabled && generationCommitLimit === undefined && deps.libraryQuota && !(await hasLibraryCopyReservation(deps.db, workspaceId, jobId, generationRequestId))) {
      generationCommitLimit = await resolveWorkerLibraryQuotaLimit(deps.db, deps.libraryQuota, workspaceId) ?? undefined;
    }

    const referencesJson: AssetReference[] = spec.references.map((r) => ({
      assetId: r.assetId,
      versionId: r.versionId,
      ...(r.role ? { role: r.role } : {}),
    }));

    const committedResult: {
      cancelled: boolean;
      libraryAssets: Array<{ assetId: string; versionId: string; sha256: string }>;
    } = await deps.db.transaction(async (tx) => {
      const currentRows = await tx
        .select({ state: jobs.state, claimToken: jobs.claimToken })
        .from(jobs)
        .where(and(eq(jobs.id, jobId), eq(jobs.workspaceId, workspaceId)))
        .for('update')
        .limit(1);

      if (currentRows.length === 0 || currentRows[0].claimToken !== claimToken) {
        throw new Error('CLAIM_TOKEN_LOST');
      }
      if (currentRows[0].state === 'cancelling' || currentRows[0].state === 'cancelled' || abortController.signal.aborted) {
        const cancelNow = new Date();
        await tx
          .update(jobs)
          .set(
            asUpdate(jobs, {
              state: 'cancelled',
              stage: 'cancelled',
              savePending: false,
              workerId: null,
              claimToken: null,
              terminalAt: cancelNow,
              updatedAt: cancelNow,
            }),
          )
          .where(and(eq(jobs.id, jobId), eq(jobs.workspaceId, workspaceId), eq(jobs.claimToken, claimToken)));
        return { cancelled: true, libraryAssets: [] };
      }

      const commitNow = new Date();
      const libraryAssets: Array<{ assetId: string; versionId: string; sha256: string }> = [];
      if (deps.libraryQuotaHardBlockEnabled) {
        await lockWorkspaceLibraryQuota(tx, workspaceId);
        const generationAllowed = await refreshLibraryCopyReservation(tx, workspaceId, jobId, totalOutputBytes, deps.libraryQuotaReservationTtlSec, generationCommitLimit, true, deps.libraryQuotaFailOpen, generationRequestId);
        if (!generationAllowed) throw new CloudError('LIBRARY_QUOTA_EXCEEDED', 'Generation library quota is full', { status: 413 });
      }

      for (const [index, item] of preparedOutputs.entries()) {
        let assetId: string | undefined = placements[index].assetId;
        const found = await tx
          .select({ id: assets.id })
          .from(assets)
          .where(and(eq(assets.id, assetId), eq(assets.workspaceId, workspaceId)))
          .for('update')
          .limit(1);
        if (found.length === 0) {
          if (index === 0 && spec.assetId) assetId = deterministicUuid(`${jobId}:asset:${index}`);
          await tx.insert(assets).values(
            asInsert(assets, {
              id: assetId,
              workspaceId,
              name: preparedOutputs.length > 1 ? `${spec.assetName} (${index + 1})` : spec.assetName,
              modality: item.probed.modality,
              trashed: false,
              trashedAt: null,
              createdAt: commitNow,
              updatedAt: commitNow,
            }),
          );
        }

        const versionId = placements[index].versionId;
        await tx.insert(assetVersions).values(
          asInsert(assetVersions, {
            id: versionId,
            workspaceId,
            assetId,
            source: 'generated',
            filename: `media.${item.probed.extension}`,
            displayName: spec.assetName,
            sha256: item.sha256,
            sizeBytes: item.sizeBytes,
            mimeType: item.probed.mimeType,
            width: item.probed.width ?? null,
            height: item.probed.height ?? null,
            durationSec: item.probed.durationSec ?? null,
            prompt: spec.prompt,
            model: `opendesign:${spec.modelId}`,
            parameters: spec.parameters,
            references: referencesJson,
            parentVersionId: index === 0 ? spec.parentVersionId ?? null : null,
            jobId,
            providerResult: pollResult?.metadata ?? null,
            ...locationColumns(locations[index]),
            createdAt: commitNow,
          }),
        );

        await tx
          .update(assets)
          .set(asUpdate(assets, { currentVersionId: versionId, updatedAt: commitNow }))
          .where(and(eq(assets.id, assetId), eq(assets.workspaceId, workspaceId)));

        libraryAssets.push({ assetId, versionId, sha256: item.sha256 });
      }

      const resultJson = {
        remoteId,
        libraryAssets,
        ...(pollResult?.metadata ? { providerResult: pollResult.metadata } : {}),
        ...(retrySaveRequestId ? { retrySaveRequestId } : {}),
      };

      await tx
        .update(jobs)
        .set(
          asUpdate(jobs, {
            state: 'completed',
            stage: 'completed',
            progress: 100,
            savePending: false,
            failureStage: null,
            errorCode: null,
            errorMessage: null,
            workerId: null,
            claimToken: null,
            resultJson,
            terminalAt: commitNow,
            updatedAt: commitNow,
          }),
        )
        .where(and(eq(jobs.id, jobId), eq(jobs.workspaceId, workspaceId), eq(jobs.claimToken, claimToken)));
      await settleGenerationReservation(tx, 'committed');

      return { cancelled: false, libraryAssets };
    });

    if (committedResult.cancelled) {
      await settleGenerationReservation(deps.db, 'released');
      for (const [index, location] of locations.entries()) {
        await library.remove(workspaceId, location, placements[index].versionId).catch(() => {});
      }
      await publishProgress('cancelled', 'cancelled', 0);
      emitMediaResult('cancelled', 0);
      return { jobId, state: 'cancelled' };
    }

    const finalPayload = { remoteId, libraryAssets: committedResult.libraryAssets };
    if (!spec.requireSignupGrant) await clearMediaBalanceCircuit(workspaceId, { redis: deps.balanceCircuitRedis });
    await publishProgress('completed', 'completed', 100, { resultJson: finalPayload });
    emitMediaResult('completed', committedResult.libraryAssets.length);
    return { jobId, state: 'completed', ...finalPayload };
  } catch (error) {
    let persistedRejection: TerminalMediaJobError | undefined;
    if (claimedJob && !terminalHandled) {
      const isCancelled = abortController.signal.aborted || isMediaJobCancelledError(error);
      const now = new Date();
      if (isCancelled) {
        try {
          await deps.db
            .update(jobs)
            .set(
              asUpdate(jobs, {
                state: 'cancelled',
                stage: 'cancelled',
                savePending: false,
                failureStage: null,
                workerId: null,
                claimToken: null,
                terminalAt: now,
                updatedAt: now,
              }),
            )
            .where(
              and(
                eq(jobs.id, jobId),
                eq(jobs.workspaceId, workspaceId),
                claimedFromRunning ? eq(jobs.claimToken, claimToken) : eq(jobs.state, 'queued'),
              ),
            );
        } catch {
          // fail-open: best-effort terminal persistence during cancellation.
        }
        // fail-open: cancellation must not fail because cleanup could not reach the ledger.
        await settleGenerationReservation(deps.db, 'released').catch(() => {});
        await publishProgress('cancelled', 'cancelled', 0);
        emitMediaResult('cancelled', 0);
      } else {
        const errorCode = generationFailureCode(error);
        const errorMessage = error instanceof Error ? error.message : 'Media generation failed';
        let finalizedState: 'failed' | 'cancelled' | null = null;
        try {
          const updatedFailed = await deps.db
            .update(jobs)
            .set(
              asUpdate(jobs, {
                state: 'failed',
                stage: 'failed',
                failureStage: savePending ? 'saving' : 'generate',
                savePending,
                errorCode,
                errorMessage,
                ...(savePending ? {} : { workerId: null, claimToken: null }),
                terminalAt: now,
                updatedAt: now,
              }),
            )
            .where(
              and(
                eq(jobs.id, jobId),
                eq(jobs.workspaceId, workspaceId),
                claimedFromRunning
                  ? and(eq(jobs.claimToken, claimToken), eq(jobs.state, 'running'))
                  : eq(jobs.state, 'queued'),
              ),
            )
            .returning();
          if (updatedFailed.length > 0) {
            finalizedState = 'failed';
          } else {
            const updatedCancelled = await deps.db
              .update(jobs)
              .set(
                asUpdate(jobs, {
                  state: 'cancelled',
                  stage: 'cancelled',
                  savePending: false,
                  workerId: null,
                  claimToken: null,
                  terminalAt: now,
                  updatedAt: now,
                }),
              )
              .where(
                and(
                  eq(jobs.id, jobId),
                  eq(jobs.workspaceId, workspaceId),
                  claimedFromRunning
                    ? and(eq(jobs.claimToken, claimToken), eq(jobs.state, 'cancelling'))
                    : eq(jobs.state, 'cancelling'),
                ),
              )
              .returning();
            if (updatedCancelled.length > 0) {
              finalizedState = 'cancelled';
            }
          }
        } catch {
          // fail-open: best-effort terminal persistence during failure handling.
        }
        if (finalizedState === 'failed' || finalizedState === 'cancelled') {
          // fail-open: reservation cleanup must not hide the original generation failure.
          await settleGenerationReservation(deps.db, 'released').catch(() => {});
        }
        if (finalizedState === 'cancelled') {
          await publishProgress('cancelled', 'cancelled', 0);
          emitMediaResult('cancelled', 0);
          return { jobId, state: 'cancelled' };
        }
        if (finalizedState === 'failed') {
          persistedRejection = persistedGenerationRejection(error, name === 'generate_media' && submitRefused);
          await publishProgress('failed', 'failed', 0, {
            errorCode,
            errorMessage,
            remoteTerminal: false,
          });
          const rawUpstreamCode =
            error instanceof GatewayError
              ? error.upstreamCode
              : error instanceof ProviderError
                ? (error.upstreamCode ?? (typeof error.status === 'number' ? `http_${error.status}` : undefined))
                : undefined;
          const finalCode = pollTimedOut ? 'UPSTREAM_TIMEOUT' : errorCode;
          if (!parsedSpec?.requireSignupGrant && classifyGenerationFailure(finalCode, currentStage, rawUpstreamCode).failureCode === 'insufficient_balance') {
            await tripMediaBalanceCircuit(workspaceId, { redis: deps.balanceCircuitRedis });
          }
          emitMediaResult('failed', 0, { errorCode: finalCode, errorMessage, stage: currentStage, upstreamErrorCode: rawUpstreamCode });
        }
      }
    }
    throw persistedRejection ?? error;
  } finally {
    if (unsubscribeCancel) await unsubscribeCancel().catch(() => {});
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}
