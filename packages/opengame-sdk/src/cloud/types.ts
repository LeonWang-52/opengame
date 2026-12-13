/**
 * M0 frozen protocol types for `@opendesignai/game-sdk/cloud` (OPEND-6750 Phase 1).
 * Zero Node or DOM build dependencies; safe in pure-JS MiniGame hosts, WebView, and browsers.
 */
import type { SdkResult } from '../core/types.ts';
import type { GameBridgeAnalytics } from '../modules/analytics/types.ts';

export type CloudAuthProvider = 'guest' | 'opendesign' | 'local';

export type CloudPlayerType = 'guest' | 'registered';

export type CloudSaveVisibility = 'private' | 'public';

export type EntitlementStatus =
  | 'active'
  | 'grace_7d'
  | 'suspended_readonly'
  | 'purged';

export type RuntimeDegradeCode =
  | 'CAPABILITY_DISABLED'
  | 'ENTITLEMENT_SUSPENDED'
  | 'ABUSE_SUSPENDED'
  | 'QUOTA_EXCEEDED'
  | 'PAYLOAD_TOO_LARGE'
  | 'MAX_KEYS_EXCEEDED'
  | 'GUEST_ALREADY_MERGED'
  | 'INVALID_GUEST'
  | 'OFFLINE_OR_UNAVAILABLE';

export interface GamePlayerProfile {
  readonly playerId: string;
  readonly playerType: CloudPlayerType;
  readonly authProvider: CloudAuthProvider;
  readonly displayName: string;
  readonly avatarUrl?: string;
}

export interface CloudSaveSnapshotEntry {
  readonly value: unknown;
  readonly updatedAt: string;
  readonly version?: number;
  readonly summary?: string;
  readonly visibility?: CloudSaveVisibility;
}

export interface MergeConflictContext {
  readonly reason: 'sign_in_merge' | 'cas_conflict';
  readonly cloud: Readonly<Record<string, CloudSaveSnapshotEntry>>;
  readonly guest: Readonly<Record<string, CloudSaveSnapshotEntry>>;
}

export type MergeConflictResolution =
  | { readonly strategy: 'keep_cloud' | 'keep_guest' }
  | { readonly strategy: 'custom_merge'; readonly entries: Readonly<Record<string, unknown>> };

export type MergeConflictHandler = (
  ctx: MergeConflictContext,
) => Promise<MergeConflictResolution | null | undefined> | MergeConflictResolution | null | undefined;

export interface CloudSignInResult {
  readonly player: GamePlayerProfile;
  readonly mergedFromGuest?: boolean;
  readonly mergeStrategy?: 'in_place' | 'keep_cloud' | 'keep_guest' | 'custom_merge';
}

export interface GameBridgeAuth {
  readonly provider: string;
  /**
   * Resolves the current player profile without forcing login or creating a server row
   * for transient bounce traffic (Lazy Guest Creation).
   */
  ready(): Promise<GamePlayerProfile>;
  getPlayer(): GamePlayerProfile | null;
  signIn(): Promise<SdkResult<CloudSignInResult>>;
  /**
   * Signs out the active registered player: keeps cloud history intact and clears/isolates
   * the current account's local storage scope on shared devices.
   */
  signOut(): Promise<SdkResult>;
  onAuthChange(cb: (player: GamePlayerProfile | null) => void): () => void;
  /**
   * Register game-specific conflict resolution (used for both guest->account merge and
   * multi-device 409 CAS conflict self-healing). Return null/undefined to defer to platform fallback.
   */
  onMergeConflict(cb: MergeConflictHandler): () => void;
}

export interface CloudStorageSaveOptions {
  readonly visibility?: CloudSaveVisibility;
  /** Plain-text human summary (<= 120 chars, HTML stripped) for branch conflict chooser cards. */
  readonly summary?: string;
  /** Explicit optimistic-lock version (0 for Create-Only). Defaults to the last known server version. */
  readonly expectedVersion?: number;
  /** Flush immediately instead of waiting for the 1-3s debounce window. */
  readonly immediate?: boolean;
}

export interface CloudStorageSetResult {
  readonly version?: number;
  readonly degradedToLocal?: boolean;
  readonly degradeCode?: RuntimeDegradeCode;
}

export interface CloudStorageExtensions {
  readonly provider: string;
  readonly hydrated: boolean;
  readonly cloudWritable: boolean;
  getDegradeReason(): RuntimeDegradeCode | null;
  getJson<T>(key: string, fallback: T): Promise<T>;
  setJson(
    key: string,
    value: unknown,
    opts?: CloudStorageSaveOptions,
  ): Promise<SdkResult<CloudStorageSetResult>>;
  remove(key: string): Promise<SdkResult>;
  getPublic<T>(playerId: string, key: string): Promise<T | null>;
  hydrate(): Promise<SdkResult>;
  flush(): Promise<SdkResult>;
}

export type CustomMetricChartType = 'line' | 'funnel' | 'pie';

export interface CustomMetricDeclaration {
  readonly metricKey: string;
  readonly title: string;
  readonly eventName: string;
  readonly chartType: CustomMetricChartType;
  readonly groupByField?: string;
  readonly steps?: readonly string[];
}

export type PreviewSelfCheckMode = 'guest' | 'test_account_a' | 'test_account_b';

export interface PreviewMetricEvent {
  readonly name: string;
  readonly properties: Readonly<Record<string, unknown>>;
  readonly count: number;
  readonly occurredAt: string;
}

export interface PreviewSelfCheckBridge {
  readonly environment: 'preview';
  getMode(): PreviewSelfCheckMode;
  switchIdentity(mode: PreviewSelfCheckMode): Promise<GamePlayerProfile>;
  simulateReopen(): Promise<SdkResult>;
  simulateMergeConflict(opts?: {
    cloudEntries?: Readonly<Record<string, CloudSaveSnapshotEntry>>;
    choose?: MergeConflictHandler;
  }): Promise<SdkResult<CloudSignInResult>>;
  recordPreviewMetric(name: string, properties?: Record<string, unknown>): void;
  getCapturedMetrics(): readonly PreviewMetricEvent[];
  onPreviewMetricCaptured(cb: (event: PreviewMetricEvent) => void): () => void;
}

export interface RuntimeBootstrapPayload {
  readonly runtimeOrigin: string;
  readonly entitlementStatus: EntitlementStatus;
  readonly abuseSuspended?: boolean;
  readonly capabilities: {
    readonly authEnabled: boolean;
    readonly cloudSaveEnabled: boolean;
    readonly customAnalyticsEnabled: boolean;
  };
  readonly limits?: {
    readonly maxEntryBytes?: number;
    readonly maxPlayerBytes?: number;
    readonly maxKeysPerPlayer?: number;
  };
}

export interface OpenGameRuntimeInjectedConfig {
  readonly studioPreview?: boolean;
  readonly shellBridge?: ShellAuthBridge;
  readonly gameId: string;
  readonly runtimeOrigin?: string;
  readonly environment?: 'preview' | 'prod';
  readonly authEnabled?: boolean;
  readonly cloudSaveEnabled?: boolean;
  readonly customAnalyticsEnabled?: boolean;
  readonly customMetrics?: readonly CustomMetricDeclaration[];
}

export interface ShellAuthBridge {
  /** Connect host sign-in controls to this game instance. */
  bindAuth?(auth: GameBridgeAuth): () => void;
  /** Prompts the trusted `/play/:slug` shell to complete AMR OIDC / Google One Tap sign-in. */
  requestSignIn(opts: { gameId: string }): Promise<{ ok: boolean; credential?: string; cancelled?: boolean; code?: string }>;
  /** Obtain a fresh scoped credential from an existing host session without prompting. */
  restoreSession?(opts: { gameId: string }): Promise<{ ok: boolean; credential?: string; code?: string }>;
  /** Optional fallback UI chooser when game code does not auto-merge a branch conflict. */
  requestConflictChoice?(ctx: MergeConflictContext): Promise<MergeConflictResolution | null>;
  /** Optional same-origin local storage proxy for strict null-origin iframes. */
  readLocal?(key: string): Promise<string | null> | string | null;
  writeLocal?(key: string, value: string): Promise<void> | void;
  removeLocal?(key: string): Promise<void> | void;
  listLocalKeys?(prefix: string): Promise<string[]> | string[];
}

export interface CloudFetchResponseLike {
  readonly ok: boolean;
  readonly status: number;
  json(): Promise<unknown>;
  text?(): Promise<string>;
}

export type CloudFetchLike = (
  input: string,
  init?: RequestInit,
) => Promise<CloudFetchResponseLike>;

export interface CloudClientOptions {
  readonly gameId?: string;
  readonly runtimeOrigin?: string;
  readonly environment?: 'preview' | 'prod';
  readonly globalScope?: Record<string, unknown>;
  readonly fetchFn?: CloudFetchLike;
  readonly shellBridge?: ShellAuthBridge;
  readonly analytics?: Pick<GameBridgeAnalytics, 'setIdentity'> | null;
  readonly debounceMs?: number;
  readonly maxEntryBytes?: number;
  readonly maxKeysPerPlayer?: number;
  readonly now?: () => number;
  readonly isExternalCallsSupported?: () => boolean;
}

export interface GameCloudClient {
  readonly gameId: string;
  readonly environment: 'preview' | 'prod';
  readonly isLocalFallback: boolean;
  readonly auth: GameBridgeAuth;
  readonly storage: CloudStorageExtensions;
  dispose(): void;
}
