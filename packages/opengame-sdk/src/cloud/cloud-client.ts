/**
 * Phase 1 Full-Stack Game Cloud Client (`@opendesignai/game-sdk/cloud`, OPEND-6750).
 *
 * Implements every Phase 1 + P0 guardrail without ever blocking gameplay:
 * - Third-party export silent degradation (Playgama / Poki / MiniGame -> zero external HTTP).
 * - Lazy Guest Creation (`ready()` never writes a server row; guest row created only on first
 *   cloud write or `signIn()` merge).
 * - Cold-start hydration barrier (blocks empty initial writes from overwriting existing cloud saves).
 * - 1-3s per-key write debounce + `visibilitychange`/`pagehide` urgent flush.
 * - Multi-device `409` CAS conflict self-healing (re-read -> `onMergeConflict` -> max 1 CAS retry).
 * - Hard client guards: `<= 32` keys per player, `<= 256 KiB` per entry (preserves last valid cloud
 *   save and silently degrades locally without throwing or crashing).
 * - Shared-device `signOut()` isolation (wipes current account's local scope, keeps cloud history).
 */
import type { SdkResult } from '../core/types.ts';
import { createStudioPreviewSession } from './preview-bridge.ts';
import { createScopedLocalStore, type ScopedLocalStore } from './local-store.ts';
import { createRuntimeClient, type RuntimeClient } from './runtime-client.ts';
import {
  DEFAULT_DEBOUNCE_MS,
  DEFAULT_MAX_ENTRY_BYTES,
  DEFAULT_MAX_KEYS_PER_PLAYER,
  generateLocalId,
  normalizeRuntimeOrigin,
  sanitizePlainText,
  sanitizeSlotKey,
  utf8ByteLength,
} from './sanitize.ts';
import type {
  CloudClientOptions,
  CloudSaveSnapshotEntry,
  CloudSaveVisibility,
  CloudSignInResult,
  CloudStorageExtensions,
  CloudStorageSaveOptions,
  CloudStorageSetResult,
  GameBridgeAuth,
  GameCloudClient,
  GamePlayerProfile,
  MergeConflictContext,
  MergeConflictHandler,
  MergeConflictResolution,
  OpenGameRuntimeInjectedConfig,
  RuntimeDegradeCode,
} from './types.ts';

interface CachedSlotEntry {
  value: unknown;
  version: number;
  updatedAt: string;
  visibility: CloudSaveVisibility;
  summary?: string;
  // Persist the outbox marker and its payload atomically in the same slot.
  pending?: boolean;
  // An oversized save is authoritative on this device but must never enter the outbox.
  localOnly?: boolean;
  expectedVersion?: number;
}

const ACCOUNT_HINT = 'signed_in';
const META_SCOPE = '__meta__';
const GUEST_ID_META_KEY = 'guest_id';
const GUEST_SECRET_META_KEY = 'guest_secret';

function isObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function readRuntimeErrorCode(res: unknown): string {
  if (res && typeof res === 'object' && 'code' in res && typeof (res as { code?: unknown }).code === 'string') {
    return (res as { code: string }).code;
  }
  return 'OFFLINE_OR_UNAVAILABLE';
}

function readInjectedConfig(scope: Record<string, unknown>): OpenGameRuntimeInjectedConfig | null {
  const raw = scope.__OPENGAME_RUNTIME_CONFIG__;
  if (!isObject(raw) || typeof raw.gameId !== 'string' || !raw.gameId.trim()) {
    return null;
  }
  return raw as unknown as OpenGameRuntimeInjectedConfig;
}

function isThirdPartyRestrictedHost(
  scope: Record<string, unknown>,
  explicitExternalGate?: () => boolean,
): boolean {
  if (typeof explicitExternalGate === 'function') {
    try {
      if (!explicitExternalGate()) return true;
    } catch {
      return true;
    }
  }
  if (scope.__omPlaygamaBridgeInstalled === true) return true;
  const playgamaBridge = scope.bridge as { platform?: { isExternalCallsSupported?: unknown } } | undefined;
  if (playgamaBridge?.platform && playgamaBridge.platform.isExternalCallsSupported === false) {
    return true;
  }
  // Domestic MiniGame hosts (WeChat / Douyin / QQ / Kuaishou / Alipay / etc.)
  const miniGlobals = ['wx', 'tt', 'qq', 'ks', 'my', 'swan', 'qg'];
  for (const g of miniGlobals) {
    const hostObj = scope[g];
    if (isObject(hostObj) && typeof hostObj.getSystemInfoSync === 'function') {
      return true;
    }
  }
  return false;
}

export function createCloudClient(options: CloudClientOptions = {}): GameCloudClient {
  const scopeObj = options.globalScope
    ?? (typeof globalThis !== 'undefined' ? (globalThis as Record<string, unknown>) : {});
  const injected = readInjectedConfig(scopeObj);

  // A shell ticket, its local storage namespace and API must belong to the same publication.
  const studioPreview = injected?.environment === 'preview' && injected.studioPreview === true;
  const publication = studioPreview || injected?.shellBridge ? injected : undefined;
  const gameId = (publication?.gameId ?? options.gameId ?? injected?.gameId ?? 'local-game').trim() || 'local-game';
  const environment: 'preview' | 'prod' = studioPreview ? 'preview' : options.environment ?? injected?.environment ?? 'prod';
  const now = options.now ?? (() => Date.now());
  const debounceMs = Math.max(0, Math.min(3_000, options.debounceMs ?? DEFAULT_DEBOUNCE_MS));
  let maxEntryBytes = options.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES;
  let maxKeysPerPlayer = options.maxKeysPerPlayer ?? DEFAULT_MAX_KEYS_PER_PLAYER;

  const thirdPartyBlocked = isThirdPartyRestrictedHost(scopeObj, options.isExternalCallsSupported);
  const shellBridge = options.shellBridge ?? (thirdPartyBlocked ? undefined : injected?.shellBridge);
  const rawOrigin = publication ? publication.runtimeOrigin : options.runtimeOrigin ?? injected?.runtimeOrigin;
  const runtimeOrigin = thirdPartyBlocked ? null : normalizeRuntimeOrigin(rawOrigin);

  const fetchImpl = options.fetchFn
    ?? (typeof scopeObj.fetch === 'function'
      ? (scopeObj.fetch as typeof fetch).bind(scopeObj) as unknown as CloudClientOptions['fetchFn']
      : undefined);

  const runtime: RuntimeClient | null = runtimeOrigin && fetchImpl
    ? createRuntimeClient({ runtimeOrigin, fetchFn: fetchImpl })
    : null;

  const isLocalFallback = runtime === null || environment === 'preview';
  const preview = studioPreview ? createStudioPreviewSession(scopeObj, gameId) : null;
  const localStore: ScopedLocalStore = createScopedLocalStore({
    gameId,
    globalScope: studioPreview ? {} : scopeObj,
    shellBridge: studioPreview ? undefined : shellBridge,
  });

  // Runtime state
  let disposed = false;
  let player: GamePlayerProfile | null = null;
  let runtimeToken: string | null = null;
  let guestSecret: string | null = null;
  let guestRecovery: 'GUEST_ALREADY_MERGED' | 'INVALID_GUEST' | null = null;
  let authEnabled = injected?.authEnabled !== false;
  let cloudSaveEnabled = injected?.cloudSaveEnabled !== false;
  let hydrated = isLocalFallback;
  let cloudWritable = !isLocalFallback && cloudSaveEnabled;
  let degradeReason: RuntimeDegradeCode | null = isLocalFallback
    ? (thirdPartyBlocked ? 'CAPABILITY_DISABLED' : null)
    : null;
  let bootstrapLoaded = false;

  const cache = new Map<string, CachedSlotEntry>();
  const hasPending = () => [...cache.values()].some(entry => entry.pending);
  let initialization: Promise<void> | null = null;
  let identityChanging = false;
  let tokenRequest: Promise<string | null> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryDelay = 1000;
  const authListeners = new Set<(next: GamePlayerProfile | null) => void>();
  let mergeConflictHandler: MergeConflictHandler | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let flushInFlight: Promise<SdkResult> | null = null;

  function activeScope(): string {
    return player ? player.playerId : 'guest_default';
  }

  function notifyAuthChange(next: GamePlayerProfile | null): void {
    try {
      options.analytics?.setIdentity?.({
        userId: next && next.playerType === 'registered' ? next.playerId : null,
      });
    } catch {
      // Never throw into game code.
    }
    for (const listener of authListeners) {
      try {
        listener(next);
      } catch {
        // Isolate user callback failures.
      }
    }
  }

  function setDegraded(code: RuntimeDegradeCode, disableWrites: boolean): void {
    degradeReason = code;
    if (disableWrites) {
      cloudWritable = false;
    }
  }

  function clearDebounce(): void {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
  }

  async function ensureLocalGuestProfile(): Promise<GamePlayerProfile> {
    if (player) return player;
    let storedId = await localStore.get(META_SCOPE, GUEST_ID_META_KEY);
    if (!storedId) {
      storedId = generateLocalId('guest');
      await localStore.set(META_SCOPE, GUEST_ID_META_KEY, storedId);
    }
    guestSecret = await localStore.get(META_SCOPE, GUEST_SECRET_META_KEY);
    player = {
      playerId: storedId,
      playerType: 'guest',
      authProvider: isLocalFallback ? 'local' : 'guest',
      displayName: 'Guest',
    };
    return player;
  }

  async function loadLocalCacheForScope(scope: string): Promise<void> {
    cache.clear();
    const keys = await localStore.listKeys(scope);
    for (const key of keys) {
      const raw = await localStore.get(scope, key);
      if (raw === null) continue;
      try {
        const parsed = JSON.parse(raw) as Partial<CachedSlotEntry>;
        if (parsed && typeof parsed === 'object' && 'value' in parsed) {
          cache.set(key, {
            value: parsed.value,
            pending: parsed.pending === true,
            localOnly: parsed.localOnly === true,
            expectedVersion: typeof parsed.expectedVersion === 'number' ? parsed.expectedVersion : undefined,
            version: typeof parsed.version === 'number' ? parsed.version : 0,
            updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date(now()).toISOString(),
            visibility: parsed.visibility === 'public' ? 'public' : 'private',
            summary: typeof parsed.summary === 'string' ? parsed.summary : undefined,
          });
        }
      } catch {
        // Ignore malformed local entry.
      }
    }
  }

  async function persistLocalSlot(scope: string, key: string, entry: CachedSlotEntry): Promise<void> {
    preview?.save(key, entry.value);
    await localStore.set(scope, key, JSON.stringify(entry));
  }

  async function ensureBootstrap(): Promise<void> {
    if (bootstrapLoaded || !runtime || isLocalFallback) {
      bootstrapLoaded = true;
      return;
    }
    const res = await runtime.bootstrap(gameId);
    if (!res.ok) {
      setDegraded('OFFLINE_OR_UNAVAILABLE', false);
      return;
    }
    bootstrapLoaded = true;
    const { data } = res;
    authEnabled = injected?.authEnabled !== false && data.capabilities?.authEnabled !== false;
    cloudSaveEnabled = injected?.cloudSaveEnabled !== false && data.capabilities?.cloudSaveEnabled !== false;
    if (typeof data.limits?.maxEntryBytes === 'number' && data.limits.maxEntryBytes > 0) {
      maxEntryBytes = options.maxEntryBytes !== undefined
        ? Math.min(options.maxEntryBytes, data.limits.maxEntryBytes)
        : data.limits.maxEntryBytes;
    }
    if (typeof data.limits?.maxKeysPerPlayer === 'number' && data.limits.maxKeysPerPlayer > 0) {
      maxKeysPerPlayer = options.maxKeysPerPlayer !== undefined
        ? Math.min(options.maxKeysPerPlayer, data.limits.maxKeysPerPlayer)
        : data.limits.maxKeysPerPlayer;
    }
    if (data.abuseSuspended) {
      setDegraded('ABUSE_SUSPENDED', true);
    } else if (!cloudSaveEnabled) {
      setDegraded('CAPABILITY_DISABLED', true);
    } else if (data.entitlementStatus === 'suspended_readonly' || data.entitlementStatus === 'purged') {
      setDegraded('ENTITLEMENT_SUSPENDED', true);
    } else {
      cloudWritable = true;
      degradeReason = null;
    }
  }

  async function restoreAccount(): Promise<boolean> {
    if (!runtime || !shellBridge?.restoreSession || !authEnabled) return false;
    const previous = player;
    try {
      const ticket = await shellBridge.restoreSession({ gameId });
      if (!ticket.ok || !ticket.credential) return false;
      const result = await runtime.exchangeAuth(gameId, ticket.credential);
      if (disposed || !result.ok || result.player.playerType !== 'registered' || previous !== player) return false;
      if (previous?.playerType === 'registered' && previous.playerId !== result.player.playerId) return false;
      runtimeToken = result.token;
      player = result.player;
      guestSecret = null;
      return true;
    } catch {
      return false;
    }
  }

  function suspendGuest(code: 'GUEST_ALREADY_MERGED' | 'INVALID_GUEST'): void {
    // The old capability is spent. Keep the local scope and pending writes intact
    // until the host explicitly authenticates the same player.
    runtimeToken = null;
    guestRecovery = code;
    cancelRetry();
    setDegraded(code, false);
  }

  async function ensureRuntimeTokenForCloudOp(): Promise<string | null> {
    if (!tokenRequest) tokenRequest = obtainToken().finally(() => { tokenRequest = null; });
    return tokenRequest;
  }

  /**
   * Lazily mints a server-side guest token ONLY when a cloud write or guest->account merge
   * actually happens (prevents bounce traffic from flooding `game_players`).
   */
  async function obtainToken(): Promise<string | null> {
    if (!runtime || isLocalFallback || guestRecovery) return null;
    if (runtimeToken) return runtimeToken;
    await ensureBootstrap();
    if (!bootstrapLoaded) return null;
    if (!authEnabled) {
      setDegraded('CAPABILITY_DISABLED', true);
      return null;
    }
    const current = await ensureLocalGuestProfile();
    if (current.playerType === 'registered') {
      if (await restoreAccount()) return runtimeToken;
      setDegraded('OFFLINE_OR_UNAVAILABLE', false);
      return null;
    }
    const res = await runtime.createOrRefreshGuest(gameId, guestSecret ?? undefined, current.playerId);
    if (current !== player || disposed) return null;
    if ('code' in res && (res.code === 'GUEST_ALREADY_MERGED' || res.code === 'INVALID_GUEST')) {
      suspendGuest(res.code);
      return null;
    }
    if (!res.ok) {
      setDegraded('OFFLINE_OR_UNAVAILABLE', false);
      return null;
    }
    if (res.player.playerType !== 'guest' || (guestSecret && res.player.playerId !== current.playerId)) {
      suspendGuest('INVALID_GUEST');
      return null;
    }
    const prevScope = current.playerId;
    player = res.player;
    if (prevScope !== player.playerId) {
      for (const [k, entry] of cache) {
        entry.version = 0;
        await persistLocalSlot(player.playerId, k, entry);
      }
    }
    if (res.guestSecret) {
      guestSecret = res.guestSecret;
      await localStore.set(META_SCOPE, GUEST_SECRET_META_KEY, guestSecret);
    }
    await localStore.set(META_SCOPE, GUEST_ID_META_KEY, player.playerId);
    if (prevScope !== player.playerId) await localStore.clearScope(prevScope);
    runtimeToken = res.token;
    notifyAuthChange(player);
    return runtimeToken;
  }

  async function resolveConflict(ctx: MergeConflictContext): Promise<MergeConflictResolution | null> {
    if (mergeConflictHandler) {
      try {
        const res = await mergeConflictHandler(ctx);
        if (res) return res;
      } catch {
        // Fall through to shell chooser.
      }
    }
    if (shellBridge?.requestConflictChoice) {
      try {
        return await shellBridge.requestConflictChoice(ctx);
      } catch {
        return null;
      }
    }
    return null;
  }

  async function flushSingleWrite(key: string, entry: CachedSlotEntry, token: string): Promise<boolean> {
    if (!runtime) return false;
    const item = { ...entry, key, expectedVersion: entry.expectedVersion ?? entry.version };
    const scope = activeScope();
    async function acknowledge(updated: CachedSlotEntry): Promise<boolean> {
      const current = cache.get(key);
      if (disposed || scope !== activeScope() || !current) return false;
      // A newer local save may have arrived during PUT. Advance only its CAS baseline.
      if (current === entry) cache.set(key, updated);
      else current.version = updated.version;
      await persistLocalSlot(scope, key, current === entry ? updated : current);
      return true;
    }

    const putRes = await runtime.putKv(token, key, {
      value: item.value,
      visibility: item.visibility,
      ...(item.summary ? { summary: item.summary } : {}),
      expectedVersion: item.expectedVersion,
    });
    if (putRes.ok) {
      return acknowledge({
        value: item.value, version: putRes.version, updatedAt: putRes.updatedAt,
        visibility: item.visibility, summary: item.summary,
      });
    }
    if (disposed || cache.get(key) !== entry || scope !== activeScope()) return false;

    // Multi-device 409 CAS self-healing loop (max 1 retry)
    if ('conflict' in putRes && putRes.conflict) {
      const latest = putRes.latest;
      const localEntry = cache.get(item.key);
      const resolution = await resolveConflict({
        reason: 'cas_conflict',
        cloud: { [item.key]: latest },
        guest: {
          [item.key]: {
            value: item.value,
            updatedAt: localEntry?.updatedAt ?? new Date(now()).toISOString(),
            version: item.expectedVersion,
            summary: item.summary,
            visibility: item.visibility,
          },
        },
      });

      if (!resolution || (resolution.strategy === 'custom_merge' && !Object.prototype.hasOwnProperty.call(resolution.entries, key))
        || disposed || cache.get(key) !== entry || typeof latest.version !== 'number') {
        // Keep local dirty state without clobbering cloud.
        return false;
      }

      if (resolution.strategy === 'keep_cloud') {
        const adopted: CachedSlotEntry = {
          value: latest.value,
          version: typeof latest.version === 'number' ? latest.version : 1,
          updatedAt: latest.updatedAt,
          visibility: latest.visibility ?? item.visibility,
          summary: latest.summary,
        };
        return acknowledge(adopted);
      }

      const nextValue = resolution.strategy === 'custom_merge' && item.key in resolution.entries
        ? resolution.entries[item.key]
        : item.value;
      const retryRes = await runtime.putKv(token, item.key, {
        value: nextValue,
        visibility: item.visibility,
        ...(item.summary ? { summary: item.summary } : {}),
        ...(typeof latest.version === 'number' ? { expectedVersion: latest.version } : {}),
      });
      if (retryRes.ok) {
        const merged: CachedSlotEntry = {
          value: nextValue,
          version: retryRes.version,
          updatedAt: retryRes.updatedAt,
          visibility: item.visibility,
          summary: item.summary,
        };
        return acknowledge(merged);
      }
      if ("status" in retryRes) {
        if (retryRes.status === 401) runtimeToken = null;
        setDegraded('OFFLINE_OR_UNAVAILABLE', false);
      }
      return false;
    }

    if ("status" in putRes && putRes.status === 401) runtimeToken = null;
    const code = readRuntimeErrorCode(putRes) as RuntimeDegradeCode;
    if (
      code === 'ENTITLEMENT_SUSPENDED'
      || code === 'ABUSE_SUSPENDED'
      || code === 'QUOTA_EXCEEDED'
      || code === 'CAPABILITY_DISABLED'
    ) {
      setDegraded(code, true);
    } else if (code === 'PAYLOAD_TOO_LARGE' || code === 'MAX_KEYS_EXCEEDED') {
      // Preserve last valid cloud save; keep cloud writable for other valid slots.
      setDegraded(code, false);
    } else {
      setDegraded('OFFLINE_OR_UNAVAILABLE', false);
    }
    return false;
  }

  function cancelRetry(): void {
    if (retryTimer !== null) clearTimeout(retryTimer);
    retryTimer = null;
  }

  function retryLater(): void {
    if (disposed || retryTimer !== null || !hasPending()) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void flushDirtyWrites();
    }, retryDelay);
    retryDelay = Math.min(retryDelay * 2, 60_000);
    (retryTimer as { unref?: () => void }).unref?.();
  }

  async function flushDirtyWrites(): Promise<SdkResult> {
    clearDebounce();
    while (flushInFlight) await flushInFlight;
    if (guestRecovery) return { ok: true, provider: 'local', code: guestRecovery };
    if (!hasPending() || isLocalFallback || !runtime || !cloudWritable || disposed) {
      return { ok: true, provider: isLocalFallback || !cloudWritable ? 'local' : 'opengame-runtime' };
    }
    const run = (async (): Promise<SdkResult> => {
      const token = await ensureRuntimeTokenForCloudOp();
      if (!token || !cloudWritable) {
        if (cloudWritable && !guestRecovery) retryLater();
        return { ok: true, provider: 'local', code: degradeReason ?? 'OFFLINE_OR_UNAVAILABLE' };
      }
      if (degradeReason === 'OFFLINE_OR_UNAVAILABLE') degradeReason = null;
      cancelRetry();
      for (const [key, entry] of [...cache]) {
        if (disposed || token !== runtimeToken || !cloudWritable) break;
        if (!entry.pending || cache.get(key) !== entry) continue;
        await flushSingleWrite(key, entry, token);
      }
      if (!hasPending()) {
        cancelRetry();
        retryDelay = 1000;
        return { ok: true, provider: 'opengame-runtime' };
      }
      if (storage.getDegradeReason() === 'OFFLINE_OR_UNAVAILABLE') retryLater();
      return { ok: true, provider: 'local', code: degradeReason ?? 'MERGE_CONFLICT' };
    })();
    flushInFlight = run;
    try {
      return await run;
    } finally {
      flushInFlight = null;
    }
  }

  function scheduleDebouncedFlush(): void {
    if (disposed || debounceTimer !== null) return;
    if (debounceMs === 0) {
      void flushDirtyWrites();
      return;
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void flushDirtyWrites();
    }, debounceMs);
    (debounceTimer as { unref?: () => void }).unref?.();
  }

  // Automatic urgent flush on pagehide / visibilitychange (hidden)
  const cleanups: Array<() => void> = [];
  if (typeof scopeObj.addEventListener === 'function') {
    const onPageHide = () => {
      if (hasPending()) void flushDirtyWrites();
    };
    const onVisibilityChange = () => {
      const doc = scopeObj.document as { visibilityState?: string } | undefined;
      if (doc?.visibilityState === 'hidden' && hasPending()) {
        void flushDirtyWrites();
      }
    };
    const add = scopeObj.addEventListener as (ev: string, fn: () => void) => void;
    const remove = scopeObj.removeEventListener as ((ev: string, fn: () => void) => void) | undefined;
    try {
      for (const event of ['pagehide', 'online']) {
        add.call(scopeObj, event, onPageHide);
        if (remove) cleanups.push(() => remove.call(scopeObj, event, onPageHide));
      }
      const doc = scopeObj.document as {
        addEventListener?: (ev: string, fn: () => void) => void;
        removeEventListener?: (ev: string, fn: () => void) => void;
      } | undefined;
      if (doc && typeof doc.addEventListener === 'function') {
        doc.addEventListener('visibilitychange', onVisibilityChange);
        if (typeof doc.removeEventListener === 'function') {
          cleanups.push(() => doc.removeEventListener?.('visibilitychange', onVisibilityChange));
        }
      }
    } catch {
      // Ignore in non-DOM runtimes.
    }
  }

  async function initialize(): Promise<void> {
    if (preview) {
      const snapshot = await preview.load();
      if (snapshot) {
        player = snapshot.profile;
        for (const [key, value] of Object.entries(snapshot.entries)) {
          if (sanitizeSlotKey(key)) cache.set(key, {
            value, version: 0, updatedAt: new Date(now()).toISOString(), visibility: 'private',
          });
        }
        hydrated = true;
        return;
      }
    }
    await ensureBootstrap();
    // If an offline guest started a branch, only explicit sign-in can merge it.
    const hint = !isLocalFallback && bootstrapLoaded && await localStore.get(META_SCOPE, ACCOUNT_HINT);
    const localGuestId = hint && await localStore.get(META_SCOPE, GUEST_ID_META_KEY);
    const hasGuestBranch = localGuestId && (await localStore.listKeys(localGuestId)).length > 0;
    const restored = hint && !hasGuestBranch && await restoreAccount();
    const current = await ensureLocalGuestProfile();
    await loadLocalCacheForScope(current.playerId);
    if (restored) {
      await readCloud();
      notifyAuthChange(current);
    }
    hydrated = true;
    if (hasPending()) scheduleDebouncedFlush();
  }

  async function ready(): Promise<GamePlayerProfile> {
    initialization ??= initialize();
    await initialization;
    return player!;
  }

  async function readCloud(): Promise<SdkResult> {
    if (!runtime || !runtimeToken) return { ok: true, provider: 'local' };
    const token = runtimeToken;
    const before = new Map(cache);
    const res = await runtime.getAllKv(token);
    if (token !== runtimeToken || disposed) return { ok: false, provider: 'local', code: 'SESSION_CHANGED' };
    if (!res.ok) {
      if ("status" in res && res.status === 401) runtimeToken = null;
      setDegraded((readRuntimeErrorCode(res) as RuntimeDegradeCode) || 'OFFLINE_OR_UNAVAILABLE', false);
      return { ok: true, provider: 'local', code: degradeReason ?? undefined };
    }
    for (const [key, entry] of Object.entries(res.entries)) {
      if (token !== runtimeToken || disposed) break;
      const current = cache.get(key);
      if (before.get(key) !== current || current?.pending || current?.localOnly) continue;
      const normalized: CachedSlotEntry = {
        value: entry.value,
        version: typeof entry.version === 'number' ? entry.version : 1,
        updatedAt: entry.updatedAt,
        visibility: entry.visibility === 'public' ? 'public' : 'private',
        summary: entry.summary,
      };
      cache.set(key, normalized);
      await persistLocalSlot(activeScope(), key, normalized);
    }
    return { ok: true, provider: 'opengame-runtime' };
  }

  async function hydrateFromCloud(): Promise<SdkResult> {
    const first = !initialization;
    await ready();
    if (first && player?.playerType === 'registered') {
      return { ok: true, provider: degradeReason ? 'local' : 'opengame-runtime' };
    }
    if ((guestSecret || player?.playerType === 'registered') && !runtimeToken) await ensureRuntimeTokenForCloudOp();
    if (guestRecovery) return { ok: true, provider: 'local', code: guestRecovery };
    return readCloud();
  }

  async function adoptAccount(result: { token: string; player: GamePlayerProfile }): Promise<void> {
    const guestScope = activeScope();
    if (guestRecovery) {
      guestRecovery = null;
      degradeReason = null;
    }
    hydrated = false;
    runtimeToken = result.token;
    player = result.player;
    guestSecret = null;
    await localStore.remove(META_SCOPE, GUEST_SECRET_META_KEY);
    await localStore.remove(META_SCOPE, GUEST_ID_META_KEY);
    await localStore.set(META_SCOPE, ACCOUNT_HINT, '1');
    if (guestScope !== result.player.playerId) await localStore.clearScope(guestScope);
    await loadLocalCacheForScope(result.player.playerId);
    await readCloud();
    hydrated = true;
    if (hasPending()) scheduleDebouncedFlush();
    notifyAuthChange(player);
  }

  async function transitionIdentity<T>(change: () => Promise<SdkResult<T>>): Promise<SdkResult<T>> {
    if (identityChanging) return { ok: false, provider: 'local', code: 'AUTH_IN_PROGRESS' };
    identityChanging = true;
    try {
      return await change();
    } finally {
      identityChanging = false;
      hydrated = true;
    }
  }

  async function signIn(): Promise<SdkResult<CloudSignInResult>> {
    const current = await ready();
    if (!isLocalFallback && current.playerType === 'registered') {
      return { ok: true, provider: 'opendesign', data: { player: current } };
    }
    if (isLocalFallback || !runtime) {
      return { ok: false, provider: 'local', code: 'CAPABILITY_DISABLED' };
    }
    await ensureBootstrap();
    if (!authEnabled) {
      return { ok: false, provider: 'opendesign', code: 'CAPABILITY_DISABLED' };
    }
    if (!shellBridge) {
      return { ok: false, provider: 'opendesign', code: 'SHELL_BRIDGE_UNAVAILABLE' };
    }

    // Flush local dirty saves before switching identity.
    await flushDirtyWrites();

    if (guestSecret && !runtimeToken && !guestRecovery) await ensureRuntimeTokenForCloudOp();
    if ((hasPending() && !guestRecovery) || !bootstrapLoaded) {
      return { ok: false, provider: 'local', code: degradeReason ?? 'UNSYNCED_PROGRESS' };
    }
    let shellRes;
    try {
      shellRes = await shellBridge.requestSignIn({ gameId });
    } catch {
      return { ok: false, provider: 'opendesign', code: 'AUTH_FAILED' };
    }
    if (!shellRes || disposed) return { ok: false, provider: 'opendesign', code: 'AUTH_FAILED' };
    if (!shellRes.ok || !shellRes.credential) {
      return {
        ok: false,
        provider: 'opendesign',
        code: shellRes.cancelled ? 'AUTH_CANCELLED' : (shellRes.code ?? 'AUTH_FAILED'),
      };
    }

    // From this point the server may promote the guest in place. Do not
    // acknowledge new guest saves until the identity transition settles.
    hydrated = false;
    const credential = shellRes.credential;
    const hasLocalProgress = cache.size > 0;
    if (hasPending() && !guestRecovery) return { ok: false, provider: 'local', code: 'UNSYNCED_PROGRESS' };

    // Only a fresh host credential can recover a promoted guest. The guest
    // secret cannot authorize the account or identify a cross-player merge.
    if (guestRecovery || (!hasLocalProgress && !runtimeToken && !guestSecret)) {
      const ex = await runtime.exchangeAuth(gameId, credential);
      if (!ex.ok) {
        return { ok: false, provider: 'opendesign', code: readRuntimeErrorCode(ex) };
      }
      if (ex.player.playerType !== 'registered') return { ok: false, provider: 'opendesign', code: 'AUTH_FAILED' };
      if (guestRecovery && ex.player.playerId !== activeScope() && hasPending()) {
        return { ok: false, provider: 'local', code: 'UNSYNCED_PROGRESS' };
      }
      await adoptAccount(ex);
      return {
        ok: true,
        provider: 'opendesign',
        data: { player: ex.player, mergedFromGuest: false },
      };
    }

    // Ensure guest exists on server & flush any un-synced local progress before merge-guest.
    const guestToken = await ensureRuntimeTokenForCloudOp();
    if (!guestToken) {
      return { ok: false, provider: 'local', code: degradeReason ?? 'OFFLINE_OR_UNAVAILABLE' };
    }
    if ([...cache.values()].some(entry => entry.pending || entry.version === 0)) {
      return { ok: false, provider: 'local', code: 'UNSYNCED_PROGRESS' };
    }

    // Step 1: preview merge transaction
    const preview = await runtime.mergeGuest({
      gameId,
      guestToken,
      amrCredential: credential,
      conflictStrategy: 'preview',
    });

    if (preview.ok) {
      await adoptAccount(preview);
      return {
        ok: true,
        provider: 'opendesign',
        data: { player: preview.player, mergedFromGuest: true, mergeStrategy: 'in_place' },
      };
    }

    if (!('conflict' in preview) || !preview.conflict) {
      if ('status' in preview && preview.status === 401) runtimeToken = null;
      if (readRuntimeErrorCode(preview) === 'GUEST_ALREADY_MERGED') suspendGuest('GUEST_ALREADY_MERGED');
      return { ok: false, provider: 'opendesign', code: readRuntimeErrorCode(preview) };
    }

    // Step 2: branch conflict -> game onMergeConflict (auto-merge) or shell chooser fallback
    const resolution = await resolveConflict({
      reason: 'sign_in_merge',
      cloud: preview.cloud,
      guest: preview.guest,
    });
    if (!resolution) {
      return { ok: false, provider: 'opendesign', code: 'MERGE_CONFLICT_CANCELLED' };
    }

    const finalMerge = await runtime.mergeGuest({
      gameId,
      guestToken,
      amrCredential: credential,
      conflictStrategy: resolution.strategy,
      ...(resolution.strategy === 'custom_merge' ? { entries: resolution.entries } : {}),
    });
    if (!finalMerge.ok) {
      if ('status' in finalMerge && finalMerge.status === 401) runtimeToken = null;
      if (readRuntimeErrorCode(finalMerge) === 'GUEST_ALREADY_MERGED') suspendGuest('GUEST_ALREADY_MERGED');
      return {
        ok: false,
        provider: 'opendesign',
        code: 'conflict' in finalMerge && finalMerge.conflict ? 'MERGE_CONFLICT' : readRuntimeErrorCode(finalMerge),
      };
    }

    await adoptAccount(finalMerge);
    return {
      ok: true,
      provider: 'opendesign',
      data: {
        player: finalMerge.player,
        mergedFromGuest: true,
        mergeStrategy: resolution.strategy,
      },
    };
  }

  async function signOut(): Promise<SdkResult> {
    await ready();
    if (studioPreview) return { ok: false, provider: 'local', code: 'CAPABILITY_DISABLED' };
    hydrated = false;
    clearDebounce();
    cancelRetry();
    if (hasPending() && cloudWritable) await flushDirtyWrites();
    // Signing out clears the entire local scope. Never discard an offline
    // checkpoint or unresolved conflict while claiming sign-out succeeded.
    if (hasPending()) return { ok: false, provider: 'local', code: 'UNSYNCED_PROGRESS' };
    if (tokenRequest) await tokenRequest;
    cancelRetry();
    const prevScope = activeScope();
    // PRD 3.1 shared-device isolation: wipe local cache for the signed-out account
    // while preserving all cloud saves safely on the server.
    await localStore.clearScope(prevScope);
    await localStore.remove(META_SCOPE, GUEST_ID_META_KEY);
    await localStore.remove(META_SCOPE, GUEST_SECRET_META_KEY);
    cache.clear();
    await localStore.remove(META_SCOPE, ACCOUNT_HINT);
    runtimeToken = null;
    guestSecret = null;
    if (guestRecovery) {
      guestRecovery = null;
      degradeReason = null;
    }
    player = null;

    const freshGuest = await ensureLocalGuestProfile();
    hydrated = true;
    notifyAuthChange(freshGuest);
    return { ok: true, provider: isLocalFallback ? 'local' : 'opendesign' };
  }

  const auth: GameBridgeAuth = {
    get provider() {
      return isLocalFallback ? 'local' : 'opendesign';
    },

    ready,

    getPlayer(): GamePlayerProfile | null {
      return player;
    },

    signIn() {
      return transitionIdentity(signIn);
    },

    signOut() {
      return transitionIdentity(signOut);
    },

    onAuthChange(cb: (next: GamePlayerProfile | null) => void): () => void {
      authListeners.add(cb);
      return () => {
        authListeners.delete(cb);
      };
    },

    onMergeConflict(cb: MergeConflictHandler): () => void {
      mergeConflictHandler = cb;
      return () => {
        if (mergeConflictHandler === cb) {
          mergeConflictHandler = null;
        }
      };
    },
  };

  const storage: CloudStorageExtensions = {
    get provider() {
      return isLocalFallback || !cloudWritable || guestRecovery ? 'local' : 'opengame-runtime';
    },
    get hydrated() {
      return hydrated;
    },
    get cloudWritable() {
      return cloudWritable && !guestRecovery;
    },
    getDegradeReason(): RuntimeDegradeCode | null {
      return degradeReason;
    },

    async getJson<T>(key: string, fallback: T): Promise<T> {
      const clean = sanitizeSlotKey(key);
      if (!clean) return fallback;
      await ready();
      const hit = cache.get(clean);
      if (hit !== undefined) {
        return hit.value as T;
      }
      return fallback;
    },

    async setJson(
      key: string,
      value: unknown,
      opts: CloudStorageSaveOptions = {},
    ): Promise<SdkResult<CloudStorageSetResult>> {
      const clean = sanitizeSlotKey(key);
      if (!clean) {
        return { ok: false, provider: storage.provider, code: 'INVALID_SLOT_KEY' };
      }
      if (isLocalFallback) await ready();

      // Cold-start hydration barrier: never let an early empty write overwrite existing cloud saves.
      if (!hydrated) {
        return {
          ok: false,
          provider: storage.provider,
          code: 'NOT_HYDRATED',
          message: 'Wait for storage.hydrate() or auth.ready() before writing saves.',
        };
      }

      let serialized: string;
      try {
        serialized = JSON.stringify(value);
      } catch {
        return { ok: false, provider: storage.provider, code: 'SERIALIZE_FAILED' };
      }
      if (typeof serialized !== 'string') {
        return { ok: false, provider: storage.provider, code: 'SERIALIZE_FAILED' };
      }

      const existing = cache.get(clean);
      const visibility: CloudSaveVisibility = opts.visibility === 'public' ? 'public' : 'private';
      const summary = sanitizePlainText(opts.summary);
      const entryBytes = utf8ByteLength(serialized);

      // Guard 1: Hard per-player key cap (prevents AI dynamic-key write amplification).
      if (!existing && cache.size >= maxKeysPerPlayer) {
        setDegraded('MAX_KEYS_EXCEEDED', false);
        return { ok: false, provider: storage.provider, code: 'MAX_KEYS_EXCEEDED' };
      }

      // Guard 2: 256 KiB silent payload protection (preserve last valid cloud save, zero player crash).
      if (entryBytes > maxEntryBytes) {
        setDegraded('PAYLOAD_TOO_LARGE', false);
        const localOnlyEntry: CachedSlotEntry = {
          value: JSON.parse(serialized),
          localOnly: true,
          version: existing?.version ?? 0,
          updatedAt: new Date(now()).toISOString(),
          visibility,
          summary,
        };
        cache.set(clean, localOnlyEntry);
        await persistLocalSlot(activeScope(), clean, localOnlyEntry);
        return {
          ok: true,
          provider: 'local',
          code: 'PAYLOAD_TOO_LARGE',
          data: { degradedToLocal: true, degradeCode: 'PAYLOAD_TOO_LARGE' },
        };
      }

      const nextEntry: CachedSlotEntry = {
        value: JSON.parse(serialized),
        pending: !isLocalFallback && cloudWritable,
        expectedVersion: opts.expectedVersion,
        version: existing?.version ?? 0,
        updatedAt: new Date(now()).toISOString(),
        visibility,
        summary,
      };
      cache.set(clean, nextEntry);
      await persistLocalSlot(activeScope(), clean, nextEntry);

      // Local-only / suspended / quota-exceeded silent degradation
      if (isLocalFallback || !runtime || !cloudWritable || guestRecovery) {
        return {
          ok: true,
          provider: 'local',
          ...(degradeReason ? { code: degradeReason } : {}),
          data: {
            degradedToLocal: true,
            ...(degradeReason ? { degradeCode: degradeReason } : {}),
          },
        };
      }

      if (opts.immediate) {
        const result = await flushDirtyWrites();
        const saved = cache.get(clean);
        if (!saved || saved.pending) {
          return {
            ok: true,
            provider: 'local',
            code: result.code ?? 'OFFLINE_OR_UNAVAILABLE',
            data: { degradedToLocal: true, degradeCode: degradeReason ?? undefined },
          };
        }
        return {
          ok: true,
          provider: 'opengame-runtime',
          data: { version: saved.version, degradedToLocal: false },
        };
      }

      scheduleDebouncedFlush();
      return {
        ok: true,
        provider: 'opengame-runtime',
        data: { version: existing?.version, degradedToLocal: false },
      };
    },

    async remove(key: string): Promise<SdkResult> {
      const clean = sanitizeSlotKey(key);
      if (!clean) return { ok: false, provider: storage.provider, code: 'INVALID_SLOT_KEY' };
      await ready();
      if (!hydrated) return { ok: false, provider: 'local', code: 'NOT_HYDRATED' };
      if ((guestSecret || player?.playerType === 'registered') && !runtimeToken) await ensureRuntimeTokenForCloudOp();
      cache.delete(clean);
      preview?.remove(clean);
      await localStore.remove(activeScope(), clean);
      if (isLocalFallback || !runtime || !cloudWritable || !runtimeToken) {
        return { ok: true, provider: 'local' };
      }
      if (flushInFlight) await flushInFlight;
      if (cache.has(clean) || !runtimeToken) return { ok: true, provider: 'local' };
      const res = await runtime.deleteKv(runtimeToken, clean);
      if (!res.ok) {
        return { ok: false, provider: 'opengame-runtime', code: readRuntimeErrorCode(res) };
      }
      return { ok: true, provider: 'opengame-runtime' };
    },

    async getPublic<T>(targetPlayerId: string, key: string): Promise<T | null> {
      const clean = sanitizeSlotKey(key);
      const pid = typeof targetPlayerId === 'string' ? targetPlayerId.trim() : '';
      if (!clean || !pid || isLocalFallback || !runtime) return null;
      await ready();
      const token = await ensureRuntimeTokenForCloudOp();
      if (!token) return null;
      const res = await runtime.getPublicKv(token, pid, clean);
      if (!res.ok || !res.entry) return null;
      return res.entry.value as T;
    },

    hydrate: hydrateFromCloud,
    flush: flushDirtyWrites,
  };

  if (!isLocalFallback && shellBridge?.bindAuth) {
    try {
      cleanups.push(shellBridge.bindAuth(auth));
    } catch {
      // Host controls are optional.
    }
  }

  return {
    gameId,
    environment,
    isLocalFallback,
    auth,
    storage,
    dispose() {
      if (disposed) return;
      disposed = true;
      preview?.dispose();
      clearDebounce();
      cancelRetry();
      for (const cleanup of cleanups) {
        try {
          cleanup();
        } catch {
          // Ignore cleanup errors.
        }
      }
      cleanups.length = 0;
      authListeners.clear();
    },
  };
}
