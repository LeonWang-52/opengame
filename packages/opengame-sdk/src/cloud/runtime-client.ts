/**
 * Zero-cookie HTTP client for `opengame-runtime` (`runtime.opengame.*`).
 *
 * Security & resilience invariants:
 * - Always uses `credentials: 'omit'` (never transmits main-site `om_session` cookies).
 * - Authenticates solely via `Authorization: Bearer og_rt_...`.
 * - Maps all business degradation responses (403/409/413/429) and network errors to typed
 *   discriminated objects; never throws unhandled exceptions into game code.
 */
import { utf8ByteLength } from './sanitize.ts';
import type {
  CloudFetchLike,
  CloudSaveSnapshotEntry,
  CloudSaveVisibility,
  GamePlayerProfile,
  RuntimeBootstrapPayload,
  RuntimeDegradeCode,
} from './types.ts';

export interface RuntimeAuthResponse {
  readonly ok: true;
  readonly token: string;
  readonly expiresAt?: string;
  readonly guestSecret?: string;
  readonly player: GamePlayerProfile;
  readonly mergedFromGuest?: boolean;
}

export interface RuntimeMergeConflictResponse {
  readonly ok: false;
  readonly conflict: true;
  readonly cloud: Readonly<Record<string, CloudSaveSnapshotEntry>>;
  readonly guest: Readonly<Record<string, CloudSaveSnapshotEntry>>;
}

export interface RuntimeErrorResponse {
  readonly ok: false;
  readonly conflict?: false;
  readonly status: number;
  readonly code: RuntimeDegradeCode | string;
  readonly message?: string;
}

export interface RuntimeKvPutConflict {
  readonly ok: false;
  readonly conflict: true;
  readonly latest: CloudSaveSnapshotEntry;
}

export interface RuntimeKvPutSuccess {
  readonly ok: true;
  readonly version: number;
  readonly updatedAt: string;
}

export interface RuntimeClient {
  bootstrap(gameId: string): Promise<{ ok: true; data: RuntimeBootstrapPayload } | RuntimeErrorResponse>;
  createOrRefreshGuest(
    gameId: string,
    guestSecret?: string,
    playerId?: string,
  ): Promise<RuntimeAuthResponse | RuntimeErrorResponse>;
  exchangeAuth(
    gameId: string,
    amrCredential: string,
  ): Promise<RuntimeAuthResponse | RuntimeErrorResponse>;
  mergeGuest(params: {
    gameId: string;
    guestToken: string;
    amrCredential: string;
    conflictStrategy: 'preview' | 'keep_cloud' | 'keep_guest' | 'custom_merge';
    entries?: Readonly<Record<string, unknown>>;
  }): Promise<RuntimeAuthResponse | RuntimeMergeConflictResponse | RuntimeErrorResponse>;
  getAllKv(
    token: string,
  ): Promise<{ ok: true; entries: Readonly<Record<string, CloudSaveSnapshotEntry>> } | RuntimeErrorResponse>;
  getPublicKv(
    token: string,
    playerId: string,
    key: string,
  ): Promise<{ ok: true; entry: CloudSaveSnapshotEntry | null } | RuntimeErrorResponse>;
  putKv(
    token: string,
    key: string,
    body: {
      value: unknown;
      visibility?: CloudSaveVisibility;
      summary?: string;
      expectedVersion?: number;
    },
  ): Promise<RuntimeKvPutSuccess | RuntimeKvPutConflict | RuntimeErrorResponse>;
  deleteKv(token: string, key: string): Promise<{ ok: true } | RuntimeErrorResponse>;
}

const KNOWN_DEGRADE_CODES = new Set<RuntimeDegradeCode>([
  'CAPABILITY_DISABLED',
  'ENTITLEMENT_SUSPENDED',
  'ABUSE_SUSPENDED',
  'QUOTA_EXCEEDED',
  'PAYLOAD_TOO_LARGE',
  'MAX_KEYS_EXCEEDED',
  'OFFLINE_OR_UNAVAILABLE',
]);

function mapStatusToDegradeCode(status: number, rawCode: unknown): RuntimeDegradeCode | string {
  if (typeof rawCode === 'string' && KNOWN_DEGRADE_CODES.has(rawCode as RuntimeDegradeCode)) {
    return rawCode as RuntimeDegradeCode;
  }
  if (status === 403) return 'ENTITLEMENT_SUSPENDED';
  if (status === 413) return 'PAYLOAD_TOO_LARGE';
  if (status === 429) return 'QUOTA_EXCEEDED';
  if (status === 0 || status >= 500) return 'OFFLINE_OR_UNAVAILABLE';
  return typeof rawCode === 'string' && rawCode ? rawCode : 'OFFLINE_OR_UNAVAILABLE';
}

export function createRuntimeClient(opts: {
  runtimeOrigin: string;
  fetchFn: CloudFetchLike;
}): RuntimeClient {
  const base = opts.runtimeOrigin.replace(/\/+$/, '');
  const fetchFn = opts.fetchFn;

  async function requestJson(
    path: string,
    init: {
      method: 'GET' | 'POST' | 'PUT' | 'DELETE';
      token?: string;
      body?: unknown;
      keepalive?: boolean;
    },
  ): Promise<{ status: number; ok: boolean; body: Record<string, unknown> }> {
    try {
      const headers: Record<string, string> = {
        Accept: 'application/json',
      };
      if (init.body !== undefined) {
        headers['Content-Type'] = 'application/json';
      }
      if (init.token) {
        headers.Authorization = `Bearer ${init.token}`;
      }
      const body = JSON.stringify(init.body);
      const res = await fetchFn(`${base}${path}`, {
        method: init.method,
        headers,
        credentials: 'omit',
        ...(body !== undefined ? { body } : {}),
        ...(init.keepalive && body && utf8ByteLength(body) <= 65_536 ? { keepalive: true } : {}),
      });
      let parsed: Record<string, unknown> = {};
      try {
        const raw = await res.json();
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
          parsed = raw as Record<string, unknown>;
        }
      } catch {
        parsed = {};
      }
      return { status: res.status, ok: res.ok, body: parsed };
    } catch {
      return { status: 0, ok: false, body: { code: 'OFFLINE_OR_UNAVAILABLE' } };
    }
  }

  return {
    async bootstrap(gameId: string) {
      const res = await requestJson(`/v1/bootstrap?gameId=${encodeURIComponent(gameId)}`, { method: 'GET' });
      if (!res.ok) {
        return { ok: false, status: res.status, code: mapStatusToDegradeCode(res.status, res.body.code) };
      }
      return { ok: true, data: res.body as unknown as RuntimeBootstrapPayload };
    },

    async createOrRefreshGuest(gameId: string, guestSecret?: string, playerId?: string) {
      const res = await requestJson('/v1/auth/guest', {
        method: 'POST',
        body: { gameId, ...(guestSecret && playerId ? { guestSecret, playerId } : {}) },
      });
      if (!res.ok || typeof res.body.token !== 'string' || !res.body.token
        || typeof (res.body.player as GamePlayerProfile | undefined)?.playerId !== 'string') {
        return { ok: false, status: res.status, code: mapStatusToDegradeCode(res.status, res.body.code) };
      }
      return {
        ok: true,
        token: res.body.token,
        expiresAt: typeof res.body.expiresAt === 'string' ? res.body.expiresAt : undefined,
        guestSecret: typeof res.body.guestSecret === 'string' ? res.body.guestSecret : undefined,
        player: res.body.player as GamePlayerProfile,
      };
    },

    async exchangeAuth(gameId: string, amrCredential: string) {
      const res = await requestJson('/v1/auth/exchange', {
        method: 'POST',
        body: { gameId, credential: amrCredential },
      });
      if (!res.ok || typeof res.body.token !== 'string' || !res.body.token
        || typeof (res.body.player as GamePlayerProfile | undefined)?.playerId !== 'string') {
        return { ok: false, status: res.status, code: mapStatusToDegradeCode(res.status, res.body.code) };
      }
      return {
        ok: true,
        token: res.body.token,
        expiresAt: typeof res.body.expiresAt === 'string' ? res.body.expiresAt : undefined,
        player: res.body.player as GamePlayerProfile,
      };
    },

    async mergeGuest(params) {
      const res = await requestJson('/v1/auth/merge-guest', {
        method: 'POST',
        token: params.guestToken,
        body: {
          gameId: params.gameId,
          credential: params.amrCredential,
          conflictStrategy: params.conflictStrategy,
          ...(params.entries ? { entries: params.entries } : {}),
        },
      });
      // An already merged guest has no branch snapshots. Never route that
      // authorization failure into the user-selectable conflict flow.
      if (res.status === 409 && res.body.cloud && res.body.guest && res.body.code !== 'GUEST_ALREADY_MERGED') {
        return {
          ok: false,
          conflict: true,
          cloud: (res.body.cloud as Record<string, CloudSaveSnapshotEntry>) ?? {},
          guest: (res.body.guest as Record<string, CloudSaveSnapshotEntry>) ?? {},
        };
      }
      if (!res.ok || typeof res.body.token !== 'string' || !res.body.token
        || typeof (res.body.player as GamePlayerProfile | undefined)?.playerId !== 'string') {
        return { ok: false, status: res.status, code: mapStatusToDegradeCode(res.status, res.body.code) };
      }
      return {
        ok: true,
        token: res.body.token,
        expiresAt: typeof res.body.expiresAt === 'string' ? res.body.expiresAt : undefined,
        player: res.body.player as GamePlayerProfile,
        mergedFromGuest: true,
      };
    },

    async getAllKv(token: string) {
      const res = await requestJson('/v1/kv', { method: 'GET', token });
      if (!res.ok) {
        return { ok: false, status: res.status, code: mapStatusToDegradeCode(res.status, res.body.code) };
      }
      const entries = (res.body.entries as Record<string, CloudSaveSnapshotEntry>) ?? {};
      return { ok: true, entries };
    },

    async getPublicKv(token: string, playerId: string, key: string) {
      const res = await requestJson(
        `/v1/kv/public/${encodeURIComponent(playerId)}/${encodeURIComponent(key)}`,
        { method: 'GET', token },
      );
      if (res.status === 404) {
        return { ok: true, entry: null };
      }
      if (!res.ok) {
        return { ok: false, status: res.status, code: mapStatusToDegradeCode(res.status, res.body.code) };
      }
      return { ok: true, entry: (res.body.entry as CloudSaveSnapshotEntry) ?? null };
    },

    async putKv(token: string, key: string, body) {
      const res = await requestJson(`/v1/kv/${encodeURIComponent(key)}`, {
        method: 'PUT',
        token,
        body,
        keepalive: true,
      });
      if (res.status === 409 && res.body.latest && typeof res.body.latest === 'object') {
        return {
          ok: false,
          conflict: true,
          latest: res.body.latest as CloudSaveSnapshotEntry,
        };
      }
      if (!res.ok || typeof res.body.version !== 'number') {
        return {
          ok: false,
          status: res.status,
          code: mapStatusToDegradeCode(res.status, res.body.code),
          message: typeof res.body.message === 'string' ? res.body.message : undefined,
        };
      }
      return {
        ok: true,
        version: res.body.version,
        updatedAt: typeof res.body.updatedAt === 'string' ? res.body.updatedAt : new Date().toISOString(),
      };
    },

    async deleteKv(token: string, key: string) {
      const res = await requestJson(`/v1/kv/${encodeURIComponent(key)}`, {
        method: 'DELETE',
        token,
      });
      if (!res.ok) {
        return { ok: false, status: res.status, code: mapStatusToDegradeCode(res.status, res.body.code) };
      }
      return { ok: true };
    },
  };
}
