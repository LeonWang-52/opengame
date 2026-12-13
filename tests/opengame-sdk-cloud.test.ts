import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createCloudClient,
  createPreviewSelfCheckBridge,
  sanitizePlainText,
  validateCustomMetricDeclarations,
  type CloudFetchLike,
  type CloudSaveSnapshotEntry,
  type ShellAuthBridge,
} from '../packages/opengame-sdk/src/cloud/index.ts';
import { createGameBridge } from '../packages/opengame-sdk/src/core/index.ts';
import { createAnalyticsModule } from '../packages/opengame-sdk/src/modules/analytics/index.ts';
import { buildTracertEnvelope } from '../packages/opengame-sdk/src/modules/analytics/transports/tracert.ts';

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(k: string) {
      return map.get(k) ?? null;
    },
    key(i: number) {
      return [...map.keys()][i] ?? null;
    },
    removeItem(k: string) {
      map.delete(k);
    },
    setItem(k: string, v: string) {
      map.set(k, v);
    },
  };
}

interface MockRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | null;
}

function createMockRuntimeServer(opts?: {
  entitlementStatus?: 'active' | 'grace_7d' | 'suspended_readonly' | 'purged';
  abuseSuspended?: boolean;
  cloudConflictOnFirstPut?: CloudSaveSnapshotEntry;
  mergeConflictCloud?: Record<string, CloudSaveSnapshotEntry>;
}) {
  const requests: MockRequest[] = [];
  const kvStore = new Map<string, CloudSaveSnapshotEntry & { version: number }>();
  let putCalls = 0;

  const fetchFn: CloudFetchLike = async (input, init) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    const headers = (init?.headers as Record<string, string>) ?? {};
    requests.push({ method, url: input, headers, body });

    if (input.includes('/v1/bootstrap')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            runtimeOrigin: 'https://runtime.opengame.test',
            entitlementStatus: opts?.entitlementStatus ?? 'active',
            abuseSuspended: opts?.abuseSuspended ?? false,
            capabilities: {
              authEnabled: true,
              cloudSaveEnabled: true,
              customAnalyticsEnabled: true,
            },
            limits: {
              maxEntryBytes: 262_144,
              maxKeysPerPlayer: 32,
            },
          };
        },
      };
    }

    if (input.endsWith('/v1/auth/guest')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            token: 'og_rt_guest_tok.sig',
            guestSecret: 'gsec_123',
            player: {
              playerId: 'p_guest_srv',
              playerType: 'guest',
              authProvider: 'guest',
              displayName: 'Guest',
            },
          };
        },
      };
    }

    if (input.endsWith('/v1/auth/merge-guest') || input.endsWith('/v1/auth/exchange')) {
      const strategy = body?.conflictStrategy;
      if (strategy === 'preview' && opts?.mergeConflictCloud) {
        const guestSnap: Record<string, CloudSaveSnapshotEntry> = {};
        for (const [k, v] of kvStore.entries()) guestSnap[k] = v;
        return {
          ok: false,
          status: 409,
          async json() {
            return { cloud: opts.mergeConflictCloud, guest: guestSnap };
          },
        };
      }
      if (strategy === 'custom_merge' && body?.entries && typeof body.entries === 'object') {
        kvStore.clear();
        for (const [k, v] of Object.entries(body.entries as Record<string, unknown>)) {
          kvStore.set(k, { value: v, version: 13, updatedAt: '2026-12-10T10:00:00.000Z' });
        }
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            token: 'og_rt_reg_tok.sig',
            player: {
              playerId: 'p_reg_elian',
              playerType: 'registered',
              authProvider: 'opendesign',
              displayName: 'Elian',
            },
            mergedFromGuest: true,
          };
        },
      };
    }

    if (input.endsWith('/v1/kv') && method === 'GET') {
      const entries: Record<string, CloudSaveSnapshotEntry> = {};
      for (const [k, v] of kvStore.entries()) entries[k] = v;
      return {
        ok: true,
        status: 200,
        async json() {
          return { entries };
        },
      };
    }

    if (input.includes('/v1/kv/') && method === 'PUT') {
      putCalls += 1;
      const key = decodeURIComponent(input.split('/v1/kv/')[1] ?? '');
      if (putCalls === 1 && opts?.cloudConflictOnFirstPut) {
        return {
          ok: false,
          status: 409,
          async json() {
            return { latest: opts.cloudConflictOnFirstPut };
          },
        };
      }
      const nextVersion = (kvStore.get(key)?.version ?? 0) + 1;
      const updatedAt = '2026-12-10T10:05:00.000Z';
      kvStore.set(key, {
        value: body?.value,
        version: nextVersion,
        updatedAt,
        summary: typeof body?.summary === 'string' ? body.summary : undefined,
      });
      return {
        ok: true,
        status: 200,
        async json() {
          return { version: nextVersion, updatedAt };
        },
      };
    }

    return { ok: false, status: 404, async json() { return { code: 'NOT_FOUND' }; } };
  };

  return { fetchFn, requests, kvStore };
}

test('lazy guest creation skips /v1/auth/guest on ready(), enforces hydration barrier, and coalesces debounced writes', async () => {
  const { fetchFn, requests } = createMockRuntimeServer();
  const localStorage = createMemoryStorage();
  const client = createCloudClient({
    gameId: 'sky-hopper',
    runtimeOrigin: 'https://runtime.opengame.test',
    globalScope: { localStorage },
    fetchFn,
    debounceMs: 50,
  });

  // 1. Cold-start hydration barrier blocks writes before ready()
  const early = await client.storage.setJson('progress', { level: 1 });
  assert.equal(early.ok, false);
  assert.equal(early.code, 'NOT_HYDRATED');

  // 2. ready() creates local guest WITHOUT calling /v1/auth/guest (Lazy Guest Creation)
  const profile = await client.auth.ready();
  assert.equal(profile.playerType, 'guest');
  assert.equal(requests.filter((r) => r.url.includes('/v1/auth/guest')).length, 0);

  // 3. Rapid writes on same slot coalesce into 1 PUT + trigger lazy guest creation once
  await client.storage.setJson('progress', { level: 2, coins: 100 });
  await client.storage.setJson('progress', { level: 3, coins: 250 }, { summary: '<b>Lv3</b> & safe' });
  await client.storage.flush();

  const guestCalls = requests.filter((r) => r.url.includes('/v1/auth/guest'));
  const putCalls = requests.filter((r) => r.method === 'PUT' && r.url.includes('/v1/kv/progress'));
  assert.equal(guestCalls.length, 1);
  assert.equal(putCalls.length, 1);
  assert.deepEqual(putCalls[0].body?.value, { level: 3, coins: 250 });
  assert.equal(putCalls[0].body?.summary, 'Lv3 & safe');

  client.dispose();
});

test('multi-device 409 CAS conflict self-heals via onMergeConflict and retries CAS once', async () => {
  const { fetchFn, requests } = createMockRuntimeServer({
    cloudConflictOnFirstPut: {
      value: { level: 8, coins: 900 },
      version: 5,
      updatedAt: '2026-12-10T09:00:00.000Z',
    },
  });
  const client = createCloudClient({
    gameId: 'sky-hopper',
    runtimeOrigin: 'https://runtime.opengame.test',
    globalScope: { localStorage: createMemoryStorage() },
    fetchFn,
    debounceMs: 0,
  });

  await client.auth.ready();
  client.auth.onMergeConflict((ctx) => {
    assert.equal(ctx.reason, 'cas_conflict');
    const cloudVal = ctx.cloud.progress.value as { level: number; coins: number };
    const localVal = ctx.guest.progress.value as { level: number; coins: number };
    return {
      strategy: 'custom_merge',
      entries: {
        progress: {
          level: Math.max(cloudVal.level, localVal.level),
          coins: Math.max(cloudVal.coins, localVal.coins),
        },
      },
    };
  });

  const res = await client.storage.setJson('progress', { level: 4, coins: 1200 }, { immediate: true });
  assert.equal(res.ok, true);
  assert.equal(res.data?.degradedToLocal, false);

  const putCalls = requests.filter((r) => r.method === 'PUT');
  assert.equal(putCalls.length, 2);
  assert.equal(putCalls[1].body?.expectedVersion, 5);
  assert.deepEqual(putCalls[1].body?.value, { level: 8, coins: 1200 });

  const merged = await client.storage.getJson('progress', { level: 0, coins: 0 });
  assert.deepEqual(merged, { level: 8, coins: 1200 });
  client.dispose();
});

test('signIn merges branch conflict, binds analytics user_id preserving anonymous_id, and signOut isolates local scope', async () => {
  const { fetchFn } = createMockRuntimeServer({
    mergeConflictCloud: {
      progress: {
        value: { level: 10, coins: 2450 },
        version: 12,
        updatedAt: '2026-12-09T21:14:00.000Z',
        summary: 'Level 10',
      },
    },
  });
  const localStorage = createMemoryStorage();
  const capturedBatches: Array<{ userId: string | null; anonymousId: string }> = [];

  const core = createGameBridge({ host: { localStorage }, mode: 'production' }).use(
    createAnalyticsModule({
      gameId: 'sky-hopper',
      transport: {
        provider: 'capture',
        send(events, meta) {
          for (const ev of events) {
            const env = buildTracertEnvelope(ev, meta);
            capturedBatches.push({
              userId: env.identity.user_id,
              anonymousId: env.identity.anonymous_id,
            });
          }
          return { ok: true, status: 200 };
        },
      },
      flushIntervalMs: 0,
    }),
  );

  const shellBridge: ShellAuthBridge = {
    async requestSignIn() {
      return { ok: true, credential: 'amr_oidc_cred_xyz' };
    },
  };

  const client = createCloudClient({
    gameId: 'sky-hopper',
    runtimeOrigin: 'https://runtime.opengame.test',
    globalScope: { localStorage },
    fetchFn,
    shellBridge,
    analytics: core.analytics,
  });

  await client.auth.ready();
  await client.storage.setJson('progress', { level: 3, coins: 3000 }, { immediate: true });
  core.analytics.track('before_login');
  await core.analytics.flush();

  client.auth.onMergeConflict((ctx) => {
    const cloudVal = ctx.cloud.progress.value as { level: number; coins: number };
    const guestVal = ctx.guest.progress.value as { level: number; coins: number };
    return {
      strategy: 'custom_merge',
      entries: {
        progress: {
          level: Math.max(cloudVal.level, guestVal.level),
          coins: Math.max(cloudVal.coins, guestVal.coins),
        },
      },
    };
  });

  const signInRes = await client.auth.signIn();
  assert.equal(signInRes.ok, true);
  assert.equal(signInRes.data?.player.playerId, 'p_reg_elian');
  assert.equal(signInRes.data?.mergeStrategy, 'custom_merge');
  assert.equal(core.analytics.getUserId?.(), 'p_reg_elian');

  core.analytics.track('after_login');
  await core.analytics.flush();

  // Verify user_id transitioned null -> p_reg_elian while anonymous_id stayed continuous
  const before = capturedBatches.find((b) => b.userId === null);
  const after = capturedBatches.find((b) => b.userId === 'p_reg_elian');
  assert.ok(before && after);
  assert.equal(before.anonymousId, after.anonymousId);

  // Shared-device signOut wipes signed-out local scope & clears analytics user_id
  await client.auth.signOut();
  assert.equal(core.analytics.getUserId?.(), null);
  assert.equal(client.auth.getPlayer()?.playerType, 'guest');
  const afterSignOutProgress = await client.storage.getJson('progress', null);
  assert.equal(afterSignOutProgress, null);

  client.dispose();
  core.dispose();
});

test('third-party Playgama/MiniGame hosts, suspended entitlements, and oversized payloads degrade locally while excess keys are rejected', async () => {
  const { fetchFn, requests } = createMockRuntimeServer();

  // 1. Playgama host: zero outbound HTTP calls
  const playgamaClient = createCloudClient({
    gameId: 'sky-hopper',
    runtimeOrigin: 'https://runtime.opengame.test',
    globalScope: { __omPlaygamaBridgeInstalled: true, localStorage: createMemoryStorage() },
    fetchFn,
  });
  assert.equal(playgamaClient.isLocalFallback, true);
  await playgamaClient.auth.ready();
  const pgSave = await playgamaClient.storage.setJson('progress', { level: 5 }, { immediate: true });
  assert.equal(pgSave.ok, true);
  assert.equal(pgSave.data?.degradedToLocal, true);
  assert.equal(requests.length, 0);
  playgamaClient.dispose();

  // 2. Expired day-8 suspended_readonly entitlement: silent local fallback
  const suspendedServer = createMockRuntimeServer({ entitlementStatus: 'suspended_readonly' });
  const suspendedClient = createCloudClient({
    gameId: 'sky-hopper',
    runtimeOrigin: 'https://runtime.opengame.test',
    globalScope: { localStorage: createMemoryStorage() },
    fetchFn: suspendedServer.fetchFn,
  });
  await suspendedClient.auth.ready();
  assert.equal(suspendedClient.storage.cloudWritable, false);
  assert.equal(suspendedClient.storage.getDegradeReason(), 'ENTITLEMENT_SUSPENDED');
  const susSave = await suspendedClient.storage.setJson('progress', { level: 2 });
  assert.equal(susSave.ok, true);
  assert.equal(susSave.data?.degradedToLocal, true);
  suspendedClient.dispose();

  // 3. Payload > 256KiB & > 32 keys hard client guards
  const guardClient = createCloudClient({
    gameId: 'sky-hopper',
    runtimeOrigin: 'https://runtime.opengame.test',
    globalScope: { localStorage: createMemoryStorage() },
    fetchFn,
    maxEntryBytes: 128,
    maxKeysPerPlayer: 2,
  });
  await guardClient.auth.ready();
  const big = await guardClient.storage.setJson('k1', { blob: 'x'.repeat(200) });
  assert.equal(big.ok, true);
  assert.equal(big.code, 'PAYLOAD_TOO_LARGE');
  assert.equal(big.data?.degradedToLocal, true);

  await guardClient.storage.setJson('k2', { ok: 1 });
  const overKeys = await guardClient.storage.setJson('k3', { ok: 2 });
  assert.equal(overKeys.ok, false);
  assert.equal(overKeys.data?.degradedToLocal, undefined);
  assert.equal(await guardClient.storage.getJson('k3', null), null);
  assert.deepEqual(await guardClient.storage.getJson('k2', null), { ok: 1 });
  assert.equal(overKeys.code, 'MAX_KEYS_EXCEEDED');
  guardClient.dispose();
});

test('Studio PreviewSelfCheckBridge isolates personas, replays conflict, and validates <= 10 custom metrics', async () => {
  const captured: string[] = [];
  const bridge = createPreviewSelfCheckBridge({
    onMergeConflict: () => ({ strategy: 'keep_cloud' }),
  });
  bridge.onPreviewMetricCaptured((ev) => captured.push(`${ev.name}:${ev.count}:${String(ev.properties.environment)}`));

  bridge.setPersonaSave('progress', { level: 2 });
  await bridge.switchIdentity('test_account_a');
  assert.deepEqual(bridge.getPersonaSave('progress', { level: 0 }), { level: 0 });
  bridge.setPersonaSave('progress', { level: 7 });

  await bridge.switchIdentity('test_account_b');
  assert.deepEqual(bridge.getPersonaSave('progress', { level: 0 }), { level: 0 });

  const reopen = await bridge.simulateReopen();
  assert.equal(reopen.ok, true);

  const conflictRes = await bridge.simulateMergeConflict();
  assert.equal(conflictRes.ok, true);
  assert.equal(conflictRes.data?.mergeStrategy, 'keep_cloud');
  assert.equal((bridge.getPersonaSave('progress', { level: 0 }) as { level: number }).level, 10);

  bridge.recordPreviewMetric('level_complete', { level: 3 });
  bridge.recordPreviewMetric('level_complete', { level: 4 });
  assert.deepEqual(captured, ['level_complete:1:preview', 'level_complete:2:preview']);

  assert.equal(sanitizePlainText('<script>alert(1)</script>Hello <b>World</b>'), 'alert(1)Hello World');

  const manyMetrics = Array.from({ length: 12 }, (_, idx) => ({
    metricKey: `metric_${idx + 1}`,
    title: `Metric ${idx + 1}`,
    eventName: `event_${idx + 1}`,
    chartType: 'funnel',
  }));
  const validation = validateCustomMetricDeclarations(manyMetrics);
  assert.equal(validation.valid.length, 10);
  assert.equal(validation.errors.length, 1);
});

const sdkOptions = {
  gameId: 'reliable-game',
  runtimeOrigin: 'http://localhost:3000/play/example/api/',
  debounceMs: 3000,
};

test('guest refresh sends the previous ID and secret, remembers rotation, and preserves the proxy prefix', async () => {
  const server = createMockRuntimeServer();
  const globalScope = { localStorage: createMemoryStorage() };
  let counter = 0;
  const fetchFn: CloudFetchLike = async (url, init) => {
    const response = await server.fetchFn(url, init);
    if (!url.endsWith('/auth/guest')) return response;
    const data = await response.json() as Record<string, unknown>;
    counter++;
    return { ...response, json: async () => ({ ...data, guestSecret: 'rotated-' + counter }) };
  };
  for (const i of [1, 2, 3]) {
    const client = createCloudClient({ ...sdkOptions, globalScope, fetchFn });
    await client.auth.ready();
    await client.storage.setJson('slot', i, { immediate: true });
    client.dispose();
  }
  const requests = server.requests;
  assert.ok(requests.every(r => r.url.startsWith('http://localhost:3000/play/example/api/v1/')));
  const guests = requests.filter(r => r.url.endsWith('/auth/guest'));
  assert.deepEqual(guests.map(r => r.body?.playerId), [undefined, 'p_guest_srv', 'p_guest_srv']);
  assert.deepEqual(guests.map(r => r.body?.guestSecret), [undefined, 'rotated-1', 'rotated-2']);
  assert.deepEqual(requests.filter(r => r.method === 'PUT').map(r => r.body?.expectedVersion), [0, 1, 2]);
});

test('offline bootstrap and failed saves survive restart and flush on reconnect', async () => {
  const server = createMockRuntimeServer();
  const globalScope = Object.assign(new EventTarget(), { localStorage: createMemoryStorage() });
  let offline = true;
  const fetchFn: CloudFetchLike = async (url, init) => {
    if (offline) throw new Error('offline');
    return server.fetchFn(url, init);
  };
  const open = () => createCloudClient({ ...sdkOptions, globalScope: { localStorage: globalScope.localStorage,
    addEventListener: globalScope.addEventListener.bind(globalScope),
    removeEventListener: globalScope.removeEventListener.bind(globalScope) }, fetchFn });
  const first = open();
  await first.auth.ready();
  assert.equal((await first.storage.setJson('slot', { level: 5 }, { immediate: true })).provider, 'local');
  first.dispose();
  const second = open();
  await second.auth.ready();
  assert.deepEqual(await second.storage.getJson('slot', null), { level: 5 });
  offline = false;
  globalScope.dispatchEvent(new Event('online'));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(server.kvStore.get('slot')?.value, { level: 5 });
  assert.equal(second.storage.getDegradeReason(), null);
  second.dispose();
});

test('immediate writes supersede debounce and a late acknowledgement advances only the CAS version', async () => {
  const server = createMockRuntimeServer();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const fetchFn: CloudFetchLike = async (url, init) => {
    if (init?.method === 'PUT') {
      started.resolve();
      await release.promise;
    }
    return server.fetchFn(url, init);
  };
  const client = createCloudClient({ ...sdkOptions, fetchFn });
  await client.auth.ready();
  await client.storage.setJson('slot', 0);
  const first = client.storage.setJson('slot', 1, { immediate: true });
  await started.promise;
  const second = client.storage.setJson('slot', 2, { immediate: true });
  release.resolve();
  await Promise.all([first, second]);
  await client.storage.flush();
  assert.deepEqual(server.requests.filter(r => r.method === 'PUT').map(r => [r.body?.value, r.body?.expectedVersion]),
    [[1, 0], [2, 1]]);
  assert.equal(await client.storage.getJson('slot', null), 2);
  client.dispose();
});

test('oversized local saves survive cloud hydration and reload until a valid replacement', async () => {
  const server = createMockRuntimeServer();
  const globalScope = { localStorage: createMemoryStorage() };
  const open = () => createCloudClient({ ...sdkOptions, globalScope, fetchFn: server.fetchFn, maxEntryBytes: 32 });
  const first = open();
  await first.auth.ready();
  await first.storage.setJson('slot', 'original', { immediate: true });
  const large = { data: 'x'.repeat(64) };
  assert.equal((await first.storage.setJson('slot', large)).code, 'PAYLOAD_TOO_LARGE');
  await first.storage.hydrate();
  assert.deepEqual(await first.storage.getJson('slot', null), large);
  first.dispose();

  const second = open();
  await second.auth.ready();
  await second.storage.hydrate();
  await second.storage.flush();
  assert.deepEqual(await second.storage.getJson('slot', null), large);
  assert.equal(server.kvStore.get('slot')?.value, 'original');
  assert.equal(server.requests.filter(r => r.method === 'PUT').length, 1);
  await second.storage.setJson('slot', 'new', { immediate: true });
  assert.equal(server.kvStore.get('slot')?.value, 'new');
  second.dispose();
});

test('unresolved CAS survives hydration and reload until an explicit choice', async () => {
  const latest = { version: 7, value: 'remote', updatedAt: '2026-12-10T10:00:00.000Z' };
  const server = createMockRuntimeServer();
  server.kvStore.set('slot', latest);
  const globalScope = { localStorage: createMemoryStorage() };
  const fetchFn: CloudFetchLike = async (url, init) => {
    if (init?.method === 'PUT') return { ok: false, status: 409, json: async () => ({ latest }) };
    return server.fetchFn(url, init);
  };
  const first = createCloudClient({ ...sdkOptions, globalScope, fetchFn });
  await first.auth.ready();
  const result = await first.storage.setJson('slot', 'local', { immediate: true });
  assert.equal(result.code, 'MERGE_CONFLICT');
  await first.storage.hydrate();
  assert.equal(await first.storage.getJson('slot', null), 'local');
  first.dispose();
  const second = createCloudClient({ ...sdkOptions, globalScope, fetchFn });
  await second.auth.ready();
  assert.equal(await second.storage.getJson('slot', null), 'local');
  second.auth.onMergeConflict(() => ({ strategy: 'keep_cloud' }));
  assert.equal((await second.storage.flush()).provider, 'opengame-runtime');
  assert.equal(await second.storage.getJson('slot', null), 'remote');
  second.dispose();
});

test('host restores an account with a fresh ticket, while sign-out prevents automatic re-entry', async () => {
  const { fetchFn, requests } = createMockRuntimeServer();
  let restored = 0;
  let bindings = 0;
  const shellBridge: ShellAuthBridge = {
    bindAuth() {
      bindings++;
      return () => { bindings--; };
    },
    async requestSignIn() { return { ok: true, credential: 'interactive' }; },
    async restoreSession() { restored++; return { ok: true, credential: 'silent' }; },
  };
  const globalScope = { localStorage: createMemoryStorage(), __OPENGAME_RUNTIME_CONFIG__: { ...sdkOptions, shellBridge } };
  const first = createCloudClient({ globalScope, fetchFn });
  assert.equal(bindings, 1);
  assert.equal((await first.auth.signIn()).ok, true);
  await first.storage.setJson('slot', 'account', { immediate: true });
  first.dispose();
  assert.equal(bindings, 0);
  const second = createCloudClient({ globalScope, fetchFn });
  await Promise.all([second.auth.ready(), second.auth.ready()]);
  assert.equal(second.auth.getPlayer()?.playerType, 'registered');
  assert.equal(await second.storage.getJson('slot', null), 'account');
  assert.equal(restored, 1);
  assert.equal(requests.filter(r => r.url.endsWith('/auth/guest')).length, 0);
  await second.auth.signOut();
  second.dispose();
  const third = createCloudClient({ globalScope, fetchFn });
  assert.equal((await third.auth.ready()).playerType, 'guest');
  assert.equal(await third.storage.getJson('slot', null), null);
  assert.equal(restored, 1);
  third.dispose();
});

test('a valid large JSON save avoids the browser keepalive body limit', async () => {
  const server = createMockRuntimeServer();
  let keepalive: boolean | undefined;
  const fetchFn: CloudFetchLike = async (url, init) => {
    if (init?.method === 'PUT') keepalive = init.keepalive;
    return server.fetchFn(url, init);
  };
  const client = createCloudClient({ ...sdkOptions, fetchFn });
  await client.auth.ready();
  const value = '中'.repeat(30000);
  await client.storage.setJson('slot', value, { immediate: true });
  assert.equal(server.kvStore.get('slot')?.value, value);
  assert.equal(keepalive, undefined);
  client.dispose();
});

test('expired account tokens renew silently without creating a guest or losing a checkpoint', async () => {
  const server = createMockRuntimeServer();
  let expired = true;
  let restores = 0;
  const shellBridge: ShellAuthBridge = {
    async requestSignIn() { return { ok: true, credential: 'interactive' }; },
    async restoreSession() { restores++; return { ok: true, credential: 'renewed' }; },
  };
  const fetchFn: CloudFetchLike = async (url, init) => {
    if (init?.method === 'PUT' && expired) {
      expired = false;
      return { ok: false, status: 401, json: async () => ({ code: 'AUTH_EXPIRED' }) };
    }
    return server.fetchFn(url, init);
  };
  const client = createCloudClient({ ...sdkOptions, shellBridge, fetchFn });
  await client.auth.signIn();
  assert.equal((await client.storage.setJson('slot', 'pending', { immediate: true })).provider, 'local');
  assert.equal((await client.storage.flush()).provider, 'opengame-runtime');
  assert.equal(restores, 1);
  assert.equal(server.kvStore.get('slot')?.value, 'pending');
  assert.equal(server.requests.some(r => r.url.endsWith('/auth/guest')), false);
  client.dispose();
});

test('failed guest uploads prevent silent loss at the sign-in boundary', async () => {
  const server = createMockRuntimeServer();
  const fetchFn: CloudFetchLike = async (url, init) => {
    if (init?.method === 'PUT') throw new Error('offline');
    return server.fetchFn(url, init);
  };
  const client = createCloudClient({ ...sdkOptions, fetchFn,
    shellBridge: { async requestSignIn() { return { ok: true, credential: 'interactive' }; } } });
  await client.auth.ready();
  await client.storage.setJson('slot', 'checkpoint');
  assert.equal((await client.auth.signIn()).ok, false);
  assert.equal(client.auth.getPlayer()?.playerType, 'guest');
  assert.equal(await client.storage.getJson('slot', null), 'checkpoint');
  assert.equal(server.requests.some(r => r.url.endsWith('/auth/merge-guest')), false);
  client.dispose();
});

test('an official shell pins the game and proxy, and an account change never replays another player’s save', async () => {
  const server = createMockRuntimeServer();
  let account = 'account_a';
  let offline = false;
  const fetchFn: CloudFetchLike = async (url, init) => {
    if (init?.method === 'PUT' && offline) throw new Error('offline');
    const response = await server.fetchFn(url, init);
    if (!url.endsWith('/auth/exchange')) return response;
    const data = await response.json() as { player: Record<string, unknown> };
    return { ...response, json: async () => ({ ...data, player: { ...data.player, playerId: account } }) };
  };
  const shellBridge: ShellAuthBridge = {
    async requestSignIn() { return { ok: true, credential: 'interactive' }; },
    async restoreSession() { return { ok: true, credential: 'silent' }; },
  };
  const globalScope = { localStorage: createMemoryStorage(), __OPENGAME_RUNTIME_CONFIG__: { ...sdkOptions, shellBridge } };
  const open = () => createCloudClient({ globalScope, fetchFn, gameId: 'project-slug', runtimeOrigin: 'https://example.invalid' });
  const first = open();
  assert.equal(first.gameId, sdkOptions.gameId);
  await first.auth.signIn();
  offline = true;
  await first.storage.setJson('slot', 'offline-a', { immediate: true });
  assert.equal((await first.auth.signOut()).code, 'UNSYNCED_PROGRESS');
  assert.equal(first.auth.getPlayer()?.playerId, 'account_a');
  first.dispose();
  account = 'account_b';
  offline = false;
  const second = open();
  assert.equal((await second.auth.ready()).playerId, 'account_b');
  assert.equal(await second.storage.getJson('slot', null), null);
  await second.storage.flush();
  assert.equal(server.kvStore.size, 0);
  second.dispose();
  account = 'account_a';
  const third = open();
  assert.equal((await third.auth.ready()).playerId, 'account_a');
  assert.equal(await third.storage.getJson('slot', null), 'offline-a');
  await third.storage.flush();
  assert.equal(server.kvStore.get('slot')?.value, 'offline-a');
  assert.ok(server.requests.every(r => r.url.startsWith(sdkOptions.runtimeOrigin)));
  third.dispose();
});

test('expired guest after remote promotion keeps the outbox until the host proves the same identity', async () => {
  const server = createMockRuntimeServer();
  const globalScope = { localStorage: createMemoryStorage() };
  let promoted = false;
  let account = 'unrelated_player';
  let refreshes = 0;
  let silentCalls = 0;
  const shellBridge: ShellAuthBridge = {
    async requestSignIn() { return { ok: true, credential: 'interactive' }; },
    async restoreSession() { silentCalls++; return { ok: true, credential: 'silent' }; },
  };
  const fetchFn: CloudFetchLike = async (url, init) => {
    if (promoted && url.endsWith('/auth/guest')) {
      refreshes++;
      return { ok: false, status: 409, json: async () => ({ code: 'GUEST_ALREADY_MERGED' }) };
    }
    if (promoted && init?.method === 'PUT' && account !== 'p_guest_srv') {
      return { ok: false, status: 401, json: async () => ({ code: 'UNAUTHORIZED' }) };
    }
    const response = await server.fetchFn(url, init);
    if (!url.endsWith('/auth/exchange')) return response;
    const data = await response.json() as { player: Record<string, unknown> };
    return { ...response, json: async () => ({ ...data, player: { ...data.player, playerId: account } }) };
  };
  const open = () => createCloudClient({ ...sdkOptions, globalScope, fetchFn, shellBridge });
  const first = open();
  await first.auth.ready();
  await first.storage.setJson('progress', 1, { immediate: true });
  promoted = true;
  assert.equal((await first.storage.setJson('progress', 2, { immediate: true })).provider, 'local');
  assert.equal((await first.storage.flush()).code, 'GUEST_ALREADY_MERGED');
  assert.equal(first.storage.cloudWritable, false);
  assert.equal((await first.storage.setJson('progress', 3)).provider, 'local');
  await first.storage.flush();
  assert.equal(refreshes, 1);
  assert.equal(first.auth.getPlayer()?.playerType, 'guest');
  assert.equal(server.kvStore.get('progress')?.value, 1);
  first.dispose();

  const second = open();
  await second.auth.ready();
  assert.equal(await second.storage.getJson('progress', 0), 3);
  const unrelated = await second.auth.signIn();
  assert.equal(unrelated.ok, false);
  assert.equal(unrelated.code, 'UNSYNCED_PROGRESS');
  assert.equal(second.auth.getPlayer()?.playerType, 'guest');
  assert.equal(await second.storage.getJson('progress', 0), 3);
  assert.equal(server.requests.filter(r => r.method === 'PUT').length, 1);
  assert.equal(silentCalls, 0);

  account = 'p_guest_srv';
  assert.equal((await second.auth.signIn()).ok, true);
  assert.equal(second.auth.getPlayer()?.playerType, 'registered');
  await second.storage.flush();
  assert.equal(second.storage.cloudWritable, true);
  assert.equal(server.kvStore.get('progress')?.value, 3);
  assert.equal(server.requests.filter(r => r.method === 'PUT').at(-1)?.body?.expectedVersion, 1);
  assert.equal(server.requests.some(r => r.url.endsWith('/auth/merge-guest')), false);
  second.dispose();
});

test('an authorization 409 on merge never opens the branch chooser or adopts a server-suggested account', async () => {
  const server = createMockRuntimeServer();
  let choices = 0;
  const fetchFn: CloudFetchLike = async (url, init) => {
    if (url.endsWith('/auth/merge-guest')) {
      return { ok: false, status: 409, json: async () => ({ code: 'GUEST_ALREADY_MERGED', mergedInto: 'another_account' }) };
    }
    return server.fetchFn(url, init);
  };
  const client = createCloudClient({ ...sdkOptions, fetchFn, shellBridge: {
    async requestSignIn() { return { ok: true, credential: 'interactive' }; },
    async requestConflictChoice() { choices++; return { strategy: 'keep_guest' }; },
  } });
  await client.auth.ready();
  await client.storage.setJson('slot', 'guest', { immediate: true });
  assert.equal((await client.auth.signIn()).code, 'GUEST_ALREADY_MERGED');
  assert.equal(client.auth.getPlayer()?.playerType, 'guest');
  assert.equal(choices, 0);
  assert.equal(await client.storage.getJson('slot', null), 'guest');
  client.dispose();
});

test('a guest refresh cannot replace the original owner or issue a registered profile', async () => {
  for (const playerType of ['guest', 'registered']) {
    const server = createMockRuntimeServer();
    const globalScope = { localStorage: createMemoryStorage() };
    const first = createCloudClient({ ...sdkOptions, globalScope, fetchFn: server.fetchFn });
    await first.auth.ready();
    await first.storage.setJson('slot', 1, { immediate: true });
    first.dispose();
    const fetchFn: CloudFetchLike = async (url, init) => {
      if (url.endsWith('/auth/guest')) {
        return { ok: true, status: 200, json: async () => ({
          token: 'unexpected', player: { playerType, playerId: 'other_player' },
        }) };
      }
      return server.fetchFn(url, init);
    };
    const second = createCloudClient({ ...sdkOptions, globalScope, fetchFn });
    await second.auth.ready();
    assert.equal((await second.storage.setJson('slot', 2, { immediate: true })).code, 'INVALID_GUEST');
    assert.equal(await second.storage.getJson('slot', null), 2);
    assert.equal(second.auth.getPlayer()?.playerId, 'p_guest_srv');
    assert.equal(second.auth.getPlayer()?.playerType, 'guest');
    assert.equal(server.kvStore.get('slot')?.value, 1);
    second.dispose();
  }
});
