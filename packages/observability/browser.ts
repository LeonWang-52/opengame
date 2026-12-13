import type * as SentryTypes from '@sentry/react';
import type { ErrorInfo } from 'react';
import { sentryPlugin, type SentryBrowserSdkLike as LensSentrySdkLike } from '@powerformer/lens/plugins/sentry';
import {
  readBrowserObservabilityConfig,
  type BrowserObservabilityConfig,
} from './config.ts';
import {
  sanitizeText,
  shouldDropBrowserEvent,
  type SentryLikeEvent,
} from './sanitize.ts';

const MAX_QUEUED_BOOT_OPERATIONS = 50;
const FIRST_PARTY_CDN_ORIGIN = 'https://r.open-design.ai';
// These API families can redirect to presigned storage. Trace headers attached
// on the first hop travel to the bucket and turn a simple GET into a preflight.
const storageRoutes = [
  /projects\/[^/?#]+\/(?:preview|sprite-sheet|image-thumbnail|thumbnail|renders\/file)/,
  /assets\/[^/?#]+\/versions\/[^/?#]+\/(?:file|thumbnail)/,
  /(?:render|exports)\/[^/?#]+\/(?:view|download)/,
  /project-archives\/[^/?#]+\/file/,
  /templates\/[^/?#]+\/(?:source|poster|preview)/,
  /template-source/,
].map(route => route.source).join('|');
const apiPrefix = '/(?:api|motion-api)/';
const storagePath = `${apiPrefix}(?:${storageRoutes})(?=[/?#]|$)`;
/** Shared RegExp matching API paths that redirect to presigned object storage (must not receive custom trace/session headers). */
export const PRESIGNED_STORAGE_REDIRECT_PATH_PATTERN = new RegExp(
  `^(?:https?://[^/?#]+)?${storagePath}`,
  'i',
);

export interface SentryBrowserSdkLike {
  init: typeof SentryTypes.init;
  browserTracingIntegration: typeof SentryTypes.browserTracingIntegration;
  captureException: typeof SentryTypes.captureException;
  captureReactException: typeof SentryTypes.captureReactException;
  reactErrorHandler: typeof SentryTypes.reactErrorHandler;
  setUser: typeof SentryTypes.setUser;
  setTag: typeof SentryTypes.setTag;
  setContext: typeof SentryTypes.setContext;
  addBreadcrumb: typeof SentryTypes.addBreadcrumb;
  flush: typeof SentryTypes.flush;
  metrics: typeof SentryTypes.metrics;
  withScope?: typeof SentryTypes.withScope;
}

export interface InitBrowserObservabilityOptions {
  readonly config?: BrowserObservabilityConfig | null;
  readonly sdk?: SentryBrowserSdkLike;
  readonly loader?: () => Promise<SentryBrowserSdkLike>;
}

export interface ObservabilityContextPatch {
  readonly userId?: string | null;
  readonly workspaceId?: string | null;
  readonly workspaceRole?: string | null;
  readonly projectId?: string | null;
  readonly sessionId?: string | null;
  readonly tracertSessionId?: string | null;
  readonly scopeId?: string | null;
  readonly page?: string | null;
  readonly authMode?: string | null;
  readonly hostKind?: 'desktop' | 'connect-script' | 'web' | null;
  readonly shellVersion?: string | null;
  readonly hostPlatform?: string | null;
  readonly releaseChannel?: string | null;
}

export interface CaptureExceptionContext {
  readonly area?: string;
  readonly tags?: Record<string, string>;
  readonly extra?: Record<string, unknown>;
}

export interface PerformanceMetricOptions {
  readonly unit?: 'millisecond' | 'second' | 'none' | 'ratio';
  readonly attributes?: Record<string, string | number | boolean>;
}

export interface ObservabilityBreadcrumbInput {
  readonly category: string;
  readonly message?: string;
  readonly level?: 'info' | 'warning' | 'error';
  readonly data?: Record<string, string | number | boolean>;
}

type QueuedOperation =
  | { readonly kind: 'exception'; readonly error: unknown; readonly context: CaptureExceptionContext }
  | { readonly kind: 'render_crash'; readonly event: SentryTypes.ErrorEvent }
  | {
      readonly kind: 'react_boundary';
      readonly error: Error;
      readonly componentStack?: string;
      readonly boundaryName: string;
    }
  | { readonly kind: 'metric'; readonly name: string; readonly value: number; readonly options: PerformanceMetricOptions }
  | { readonly kind: 'breadcrumb'; readonly breadcrumb: ObservabilityBreadcrumbInput };

let activeSdk: SentryBrowserSdkLike | null = null;
let renderCrashClient: ReturnType<typeof SentryTypes.init>;
let activeMonitorReset: (() => void) | null = null;
let activeConfig: BrowserObservabilityConfig | null = null;
let enabled = false;
let loadPromise: Promise<boolean> | null = null;
let pendingContext: ObservabilityContextPatch = {};
let queuedOperations: QueuedOperation[] = [];
let removeEarlyBootListeners: (() => void) | null = null;
let bootEpoch = 0;
let liveIdentityProvider: (() => { userId: string | null; sessionId: string | null; anonymousId: string | null }) | null = null;

export function registerObservabilityIdentityProvider(
  provider: (() => { userId: string | null; sessionId: string | null; anonymousId: string | null }) | null,
): void {
  liveIdentityProvider = provider;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function resolveTracePropagationTargets(
  config: BrowserObservabilityConfig,
): Array<string | RegExp> {
  if (config.tracePropagationTargets && config.tracePropagationTargets.length > 0) {
    // Sentry tests custom strings as substrings, against the full URL and,
    // for same-origin requests, the pathname. Exclude redirects in both forms.
    return config.tracePropagationTargets.map(target => new RegExp(
      `^(?!(?:https?://[^/?#]+)?${storagePath}).*${escapeRegExp(target)}`, 'i',
    ));
  }
  // A pathname target matches only same-origin requests in the browser SDK.
  return [new RegExp(`^(?!${storagePath})${apiPrefix}`)];
}

function resolveBrowserAppName(): string {
  const rawProduct =
    typeof globalThis !== 'undefined'
      ? (globalThis as { __OM_SOURCE_PRODUCT__?: unknown }).__OM_SOURCE_PRODUCT__
      : undefined;
  const sourceProduct = typeof rawProduct === 'string' ? rawProduct.trim() : '';
  const product = sourceProduct === 'openmotion' || sourceProduct === 'opengame' ? sourceProduct : 'opengame';
  return `${product}-cloud-web`;
}

function isEmbeddedPresentation(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return new URLSearchParams(window.location.search).get('embed') === '1';
  } catch {
    return false;
  }
}

function enqueueOperation(op: QueuedOperation): void {
  if (queuedOperations.length >= MAX_QUEUED_BOOT_OPERATIONS) return;
  queuedOperations.push(op);
}

function applyContextToSdk(sdk: SentryBrowserSdkLike, patch: ObservabilityContextPatch): void {
  if ('userId' in patch) {
    const id = patch.userId?.trim();
    sdk.setUser(id ? { id } : null);
  }
  if ('workspaceId' in patch) {
    sdk.setTag('workspace_id', patch.workspaceId?.trim() || undefined);
  }
  if ('workspaceRole' in patch) {
    sdk.setTag('workspace_role', patch.workspaceRole?.trim() || undefined);
  }
  if ('projectId' in patch) {
    sdk.setTag('project_id', patch.projectId?.trim() || undefined);
  }
  if ('authMode' in patch) {
    sdk.setTag('auth_mode', patch.authMode?.trim() || undefined);
  }
  if ('page' in patch) {
    sdk.setTag('studio_page', patch.page?.trim() || undefined);
  }
  if ('hostKind' in patch) {
    sdk.setTag('host_kind', patch.hostKind?.trim() || undefined);
  }
  if ('shellVersion' in patch) {
    sdk.setTag('shell_version', patch.shellVersion?.trim() || undefined);
  }
  if ('hostPlatform' in patch) {
    sdk.setTag('host_platform', patch.hostPlatform?.trim() || undefined);
  }
  if ('releaseChannel' in patch) {
    sdk.setTag('release_channel', patch.releaseChannel?.trim() || undefined);
  }
  if ('sessionId' in patch) {
    sdk.setContext(
      'studio_session',
      patch.sessionId?.trim() ? { session_id: patch.sessionId.trim() } : null,
    );
  }
  if ('tracertSessionId' in patch) {
    sdk.setTag('session_id', patch.tracertSessionId?.trim() || undefined);
  }
  if ('scopeId' in patch) {
    sdk.setTag('scope_id', patch.scopeId?.trim() || undefined);
  }
}

function replayQueuedOperations(sdk: SentryBrowserSdkLike): void {
  const contextSnapshot = pendingContext;
  pendingContext = {};
  if (Object.keys(contextSnapshot).length > 0) {
    applyContextToSdk(sdk, contextSnapshot);
  }

  const pending = queuedOperations;
  queuedOperations = [];
  for (const op of pending) {
    try {
      if (op.kind === 'breadcrumb') {
        sdk.addBreadcrumb({
          category: op.breadcrumb.category,
          ...(op.breadcrumb.message ? { message: sanitizeText(op.breadcrumb.message) } : {}),
          ...(op.breadcrumb.level ? { level: op.breadcrumb.level } : {}),
          ...(op.breadcrumb.data ? { data: op.breadcrumb.data } : {}),
        });
      } else if (op.kind === 'metric') {
        sdk.metrics.distribution(op.name, op.value, {
          ...(op.options.unit ? { unit: op.options.unit } : {}),
          ...(op.options.attributes ? { attributes: op.options.attributes } : {}),
        });
      } else if (op.kind === 'render_crash') {
        void sendRenderCrash(op.event);
      } else if (op.kind === 'react_boundary') {
        sdk.setTag('error_boundary', op.boundaryName);
        sdk.captureReactException(op.error, {
          componentStack: op.componentStack,
        });
      } else if (op.kind === 'exception') {
        const tags: Record<string, string> = { ...(op.context.tags ?? {}) };
        if (op.context.area) tags.area = op.context.area;
        sdk.captureException(op.error, {
          ...(Object.keys(tags).length > 0 ? { tags } : {}),
          ...(op.context.extra ? { extra: op.context.extra } : {}),
        });
      }
    } catch {
      // Never allow buffered telemetry replay to throw.
    }
  }
}

function installEarlyBootListeners(): () => void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
    return () => {};
  }
  const onError = (event: ErrorEvent) => {
    const err = event.error instanceof Error ? event.error : new Error(event.message || 'Unhandled error');
    enqueueOperation({ kind: 'exception', error: err, context: { area: 'early_boot_error' } });
  };
  const onRejection = (event: PromiseRejectionEvent) => {
    const err = event.reason instanceof Error ? event.reason : new Error(String(event.reason));
    enqueueOperation({ kind: 'exception', error: err, context: { area: 'early_boot_rejection' } });
  };
  window.addEventListener('error', onError);
  window.addEventListener('unhandledrejection', onRejection);
  return () => {
    window.removeEventListener('error', onError);
    window.removeEventListener('unhandledrejection', onRejection);
  };
}

function initializeSdkInstance(
  sdk: SentryBrowserSdkLike,
  config: BrowserObservabilityConfig,
): boolean {
  try {
    // Delegate Sentry initialization to Lens `sentryPlugin` so `propagateTraceparent: true`,
    // `/t/events` anti-loop filtering, PII scrubbing, session error quota, and live `session_id`
    // linkage are enabled uniformly by default, while also preserving OpenGame's preview-path
    // suppression on transactions (`beforeSendTransaction`).
    const wrappedSdk: SentryBrowserSdkLike = {
      ...sdk,
      init(initOptions) {
        const prevBeforeSendTransaction = initOptions.beforeSendTransaction;
        renderCrashClient = sdk.init({
          ...initOptions,
          beforeSendTransaction(event, hint) {
            if (shouldDropBrowserEvent(event as unknown as SentryLikeEvent, { previewOrigin: config.previewOrigin })) {
              return null;
            }
            return typeof prevBeforeSendTransaction === 'function'
              ? prevBeforeSendTransaction(event, hint)
              : event;
          },
        });
        return renderCrashClient;
      },
    };
    const previewExcludeUrls: Array<string | RegExp> = config.previewOrigin
      ? [config.previewOrigin]
      : [];
    const resourceErrorTargets: Array<string | RegExp> =
      typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null'
        ? [window.location.origin, /^\//, FIRST_PARTY_CDN_ORIGIN]
        : [/^\//, FIRST_PARTY_CDN_ORIGIN];
    const monitor = sentryPlugin({
      sdk: wrappedSdk as unknown as LensSentrySdkLike,
      dsn: config.dsn,
      tracesSampleRate: config.tracesSampleRate,
      tracePropagationTargets: resolveTracePropagationTargets(config),
      storageRedirectPaths: [PRESIGNED_STORAGE_REDIRECT_PATH_PATTERN],
      previewOrigin: config.previewOrigin ?? null,
      replay: false,
      captureHttpErrors: {
        enabled: true,
        ...(previewExcludeUrls.length > 0 ? { excludeUrls: previewExcludeUrls } : {}),
      },
      captureResourceErrors: {
        enabled: true,
        targets: resourceErrorTargets,
        ...(previewExcludeUrls.length > 0 ? { excludeUrls: previewExcludeUrls } : {}),
      },
    });

    monitor.init({
      app: resolveBrowserAppName(),
      environment: config.environment,
      ...(config.release ? { release: config.release } : {}),
      consent: 'granted',
      getIdentity: () =>
        liveIdentityProvider?.() ?? { userId: null, sessionId: null, anonymousId: null },
    });

    sdk.setTag('app_surface', 'studio-web');
    sdk.setTag('deployment_mode', config.deploymentMode ?? 'cloud-container');
    if (config.appVersion) sdk.setTag('app_version', config.appVersion);
    sdk.setTag('embedded', isEmbeddedPresentation() ? 'true' : 'false');

    activeSdk = sdk;
    activeMonitorReset = () => monitor.setConsent('denied');
    removeEarlyBootListeners?.();
    removeEarlyBootListeners = null;
    replayQueuedOperations(sdk);
    return true;
  } catch {
    removeEarlyBootListeners?.();
    removeEarlyBootListeners = null;
    enabled = false;
    activeConfig = null;
    activeSdk = null;
    renderCrashClient = undefined;
    activeMonitorReset = null;
    pendingContext = {};
    queuedOperations = [];
    return false;
  }
}

/**
 * Initializes Web Sentry from runtime-injected config (`window.__OPENMOTION_OBSERVABILITY__`)
 * or an explicitly supplied config object.
 *
 * When unconfigured (no DSN), returns `false` synchronously and never imports `@sentry/react`,
 * guaranteeing zero bundle download and zero network overhead for local/self-hosted users.
 * When configured, lazily code-splits and loads `@sentry/react` while buffering any early
 * errors, context tags, or metrics until initialization finishes.
 */
export function initBrowserObservability(
  options: InitBrowserObservabilityOptions = {},
): boolean {
  if (enabled) return true;

  const config =
    options.config !== undefined ? options.config : readBrowserObservabilityConfig();
  if (!config) return false;

  enabled = true;
  activeConfig = config;
  const currentEpoch = ++bootEpoch;

  if (options.sdk) {
    const ok = initializeSdkInstance(options.sdk, config);
    loadPromise = Promise.resolve(ok);
    return ok;
  }

  removeEarlyBootListeners = installEarlyBootListeners();
  const loadSdk = options.loader ?? (() => import('@sentry/react'));
  let sdkPromise: Promise<SentryBrowserSdkLike>;
  try {
    sdkPromise = Promise.resolve(loadSdk());
  } catch (error) {
    sdkPromise = Promise.reject(error);
  }
  loadPromise = sdkPromise
    .then((sdk) => {
      if (currentEpoch !== bootEpoch || !enabled) return false;
      return initializeSdkInstance(sdk, config);
    })
    .catch(() => {
      if (currentEpoch !== bootEpoch) return false;
      removeEarlyBootListeners?.();
      removeEarlyBootListeners = null;
      enabled = false;
      activeConfig = null;
      activeSdk = null;
      pendingContext = {};
      queuedOperations = [];
      return false;
    });

  return true;
}

export function isBrowserObservabilityEnabled(): boolean {
  return enabled;
}

export function getActiveBrowserObservabilityConfig(): BrowserObservabilityConfig | null {
  return activeConfig;
}

export async function waitForBrowserObservabilityReady(): Promise<boolean> {
  if (!loadPromise) return activeSdk !== null;
  return loadPromise;
}

export function captureBrowserException(
  error: unknown,
  context: CaptureExceptionContext = {},
): string | undefined {
  if (!enabled) return undefined;
  if (!activeSdk) {
    enqueueOperation({ kind: 'exception', error, context });
    return undefined;
  }
  try {
    const tags: Record<string, string> = { ...(context.tags ?? {}) };
    if (context.area) tags.area = context.area;
    return activeSdk.captureException(error, {
      ...(Object.keys(tags).length > 0 ? { tags } : {}),
      ...(context.extra ? { extra: context.extra } : {}),
    });
  } catch {
    return undefined;
  }
}

function isStudioModule(url: string): boolean {
  return performance.getEntriesByName(url, 'resource').some(entry => {
    const { initiatorType, responseStatus } = entry as PerformanceResourceTiming;
    if (responseStatus && responseStatus !== 200 && responseStatus !== 304) return false;
    // An ordinary preload also produces a timing entry. Vite uses modulepreload.
    if (initiatorType === 'link') {
      return Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel="modulepreload"]'))
        .some(link => link.href === url);
    }
    // Dynamic imports have no script element. Exclude classic scripts.
    return initiatorType === 'script' && !Array.from(document.scripts)
      .some(script => script.src === url && script.type !== 'module');
  });
}

// A formatted stack can contain a previous, longer message. Even a matching
// header cannot distinguish that text from frames. Only use native call sites.
function nativeCrashSite(error: Error): NodeJS.CallSite | undefined {
  const readStack = Object.getOwnPropertyDescriptor(new Error(), 'stack')?.get;
  if (!readStack || Object.getOwnPropertyDescriptor(error, 'stack')?.get !== readStack) return;
  const previous = Object.getOwnPropertyDescriptor(Error, 'prepareStackTrace');
  if (previous && (!previous.configurable || !('value' in previous))) return;
  if (Error.prepareStackTrace !== undefined) return;

  let site: NodeJS.CallSite | undefined;
  function restore() {
    if (previous) Object.defineProperty(Error, 'prepareStackTrace', previous);
    else Reflect.deleteProperty(Error, 'prepareStackTrace');
  }
  // V8 calls the formatter synchronously, only on the first stack read.
  // Restore it before delegating to V8's built-in string formatting.
  const collect = (value: Error, frames: NodeJS.CallSite[]) => {
    restore();
    if (value === error) site = frames[0];
    return readStack.call(value);
  };
  Object.defineProperty(Error, 'prepareStackTrace', { configurable: true, value: collect });
  try {
    readStack.call(error);
  } finally {
    if (Object.getOwnPropertyDescriptor(Error, 'prepareStackTrace')?.value === collect) restore();
  }
  return site;
}

const studioCrashFrames = new WeakMap<object, {
  filename: string; lineno: number; colno: number; in_app: true;
}>();

/** Read before React logs the error. Only report once componentDidCatch commits. */
export function rememberStudioCrashFrame(error: unknown): void {
  try {
    if (!(error instanceof Error) || studioCrashFrames.has(error)) return;
    const site = nativeCrashSite(error);
    if (!site || site.isEval() || site.isNative()) return;
    const url = site.getFileName();
    const lineno = site.getLineNumber();
    const colno = site.getColumnNumber();
    if (!url || !lineno || !colno || !url.startsWith(location.origin + '/')) return;
    const match = /^\/editor-assets\/[\w.-]+-([\w-]{8})\.js$/.exec(url.slice(location.origin.length));
    if (!match || !isStudioModule(url)) return;
    studioCrashFrames.set(error, { filename: 'studio-' + match[1] + '.js', lineno, colno, in_app: true });
  } catch {
    // Unsupported engines, inaccessible stacks and unverified sites stay unknown.
  }
}

async function sendRenderCrash(event: SentryTypes.ErrorEvent): Promise<void> {
  try {
    const client = renderCrashClient;
    if (!client) return;
    // Sentry 11 runs beforeSend in captureEvent, upstream of sendEvent.
    // Apply Lens consent and quota once, then send only the prepared event
    // without scope attachments, session updates or consecutive deduplication.
    const allowed = await client.getOptions().beforeSend?.(event, {});
    if (allowed && client === renderCrashClient) client.sendEvent(event);
  } catch {
    // Reporting must never interrupt recovery or trigger another exception.
  }
}

/** Returns the same verified location for local diagnostics, even without a DSN. */
export function captureStudioRenderCrash(
  error: unknown,
  boundary: 'RouteErrorBoundary' | 'SettingsSurfaceBoundary',
): string {
  const frame = error && typeof error === 'object' ? studioCrashFrames.get(error) : undefined;
  const site = frame ? [frame.filename, frame.lineno, frame.colno].join(':') : 'unknown';
  if (!enabled || !activeConfig) return site;
  try {
    const event: SentryTypes.ErrorEvent = {
      type: undefined,
      event_id: crypto.randomUUID().replaceAll('-', ''),
      timestamp: Date.now() / 1000,
      platform: 'javascript',
      level: 'error',
      environment: activeConfig.environment,
      release: activeConfig.release,
      tags: { app: resolveBrowserAppName(), app_surface: 'studio-web', error_boundary: boundary },
      fingerprint: ['StudioRenderError', boundary, site],
      exception: { values: [{
        type: 'StudioRenderError',
        value: boundary,
        mechanism: { type: 'react', handled: true },
        ...(frame && { stacktrace: { frames: [frame] } }),
      }] },
    };
    if (activeSdk) void sendRenderCrash(event);
    else enqueueOperation({ kind: 'render_crash', event });
  } catch {
    // Even during lazy initialization, never queue the original exception.
  }
  return site;
}

export function captureReactBoundaryError(
  error: Error,
  info: Pick<ErrorInfo, 'componentStack'>,
  boundaryName = 'StudioErrorBoundary',
): string | undefined {
  if (!enabled) return undefined;
  if (!activeSdk) {
    enqueueOperation({
      kind: 'react_boundary',
      error,
      componentStack: info.componentStack ?? undefined,
      boundaryName,
    });
    return undefined;
  }
  try {
    activeSdk.setTag('error_boundary', boundaryName);
    return activeSdk.captureReactException(error, {
      componentStack: info.componentStack ?? undefined,
    });
  } catch {
    return undefined;
  }
}

/**
 * Returns React 19 `createRoot` callbacks for uncaught/recoverable errors.
 * Intentionally omits `onCaughtError` so errors already handled by `StudioErrorBoundary`
 * are reported once via `captureReactBoundaryError`.
 */
export function createReactRootErrorHandlers(): {
  onUncaughtError?: (error: unknown, errorInfo: ErrorInfo) => void;
  onRecoverableError?: (error: unknown, errorInfo: ErrorInfo) => void;
} {
  if (!enabled) return {};
  return {
    onUncaughtError(error: unknown, errorInfo: ErrorInfo) {
      const normalized = error instanceof Error ? error : new Error(String(error));
      captureReactBoundaryError(normalized, errorInfo, 'ReactRootUncaught');
    },
    onRecoverableError(error: unknown, errorInfo: ErrorInfo) {
      const normalized = error instanceof Error ? error : new Error(String(error));
      captureReactBoundaryError(normalized, errorInfo, 'ReactRootRecoverable');
    },
  };
}

/**
 * Updates non-PII contextual tags (never email, display name, or tokens).
 */
export function setObservabilityContext(patch: ObservabilityContextPatch): void {
  if (!enabled) return;
  if (!activeSdk) {
    pendingContext = { ...pendingContext, ...patch };
    return;
  }
  try {
    applyContextToSdk(activeSdk, patch);
  } catch {
    // Observability context updates must never disrupt editor execution.
  }
}

export function recordPerformanceMetric(
  name: string,
  value: number,
  options: PerformanceMetricOptions = {},
): void {
  if (!enabled || !Number.isFinite(value) || value < 0) return;
  if (!activeSdk) {
    enqueueOperation({ kind: 'metric', name, value, options });
    return;
  }
  try {
    activeSdk.metrics.distribution(name, value, {
      ...(options.unit ? { unit: options.unit } : {}),
      ...(options.attributes ? { attributes: options.attributes } : {}),
    });
  } catch {
    // Performance measurement must never break the caller.
  }
}

export function addObservabilityBreadcrumb(breadcrumb: ObservabilityBreadcrumbInput): void {
  if (!enabled) return;
  if (!activeSdk) {
    enqueueOperation({ kind: 'breadcrumb', breadcrumb });
    return;
  }
  try {
    activeSdk.addBreadcrumb({
      category: breadcrumb.category,
      ...(breadcrumb.message ? { message: sanitizeText(breadcrumb.message) } : {}),
      ...(breadcrumb.level ? { level: breadcrumb.level } : {}),
      ...(breadcrumb.data ? { data: breadcrumb.data } : {}),
    });
  } catch {
    // Breadcrumbs are best effort.
  }
}

export async function flushBrowserObservability(timeoutMs = 2000): Promise<boolean> {
  if (!enabled) return false;
  try {
    if (loadPromise && !activeSdk) {
      await Promise.race([
        loadPromise,
        new Promise<void>((resolve) => {
          setTimeout(resolve, timeoutMs);
        }),
      ]);
    }
    if (!activeSdk) return false;
    return await activeSdk.flush(timeoutMs);
  } catch {
    return false;
  }
}

export function resetBrowserObservabilityForTests(): void {
  bootEpoch += 1;
  activeMonitorReset?.();
  activeMonitorReset = null;
  removeEarlyBootListeners?.();
  removeEarlyBootListeners = null;
  activeSdk = null;
  renderCrashClient = undefined;
  activeConfig = null;
  enabled = false;
  loadPromise = null;
  pendingContext = {};
  queuedOperations = [];
  liveIdentityProvider = null;
}
