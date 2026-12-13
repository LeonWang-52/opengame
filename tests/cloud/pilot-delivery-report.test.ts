import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { sql } from 'drizzle-orm';
import type { StoragePort } from '../../src/contracts/storage.ts';
import { createDbHandle, type Database } from '../../src/db/client.ts';
import { runMigrations } from '../../src/db/migrate.ts';
import { trackingTurnRuns } from '../../src/db/schema/tracking-v2.ts';
import { createApiApp, type ApiEventBusPort, type ApiQueuesPort, type CreateApiAppDeps } from '../../src/entrypoints/api.ts';
import { parseConfig } from '../../src/infra/config.ts';
import { pilotDeliveryReport } from '../../src/services/pilot-delivery-report.ts';

const route = '/internal/tracking/pilot-delivery';
const reportToken = randomUUID().replaceAll('-', '');
const internalToken = randomUUID();

function reportRuntime(t: TestContext, token?: string, db = {} as Database,
  tracking: Pick<CreateApiAppDeps, 'trackingEnv' | 'trackingOptions'> = {}) {
  const config = parseConfig({
    NODE_ENV: 'test',
    WORKER_ROLE: 'api',
    APP_PUBLIC_ORIGIN: 'http://localhost:5173',
    AUTH_MODE: 'dev',
    SESSION_SECRET: randomUUID(),
    MODEL_GATEWAY_MODE: 'mock',
    OPENDESIGN_INTERNAL_API_TOKEN: internalToken,
    APP_TRACKING_PILOT_REPORT_TOKEN: token,
    DATABASE_URL: 'postgres://localhost/openmotion',
    REDIS_URL: 'redis://localhost:6379',
  });
  const runtime = createApiApp({
    config, db, storage: {} as StoragePort, queues: {} as ApiQueuesPort, eventBus: {} as ApiEventBusPort,
    trackingEnv: { APP_TRACKING_ENABLED: '0' },
    ...tracking,
    disableWelcomeBootstrap: true,
  });
  t.after(async () => {
    runtime.unregisterShelfBridge();
    await runtime.cloudTracking.shutdown({ timeoutMs: 2000 });
  });
  return runtime;
}

test('the Pilot report requires a dedicated read-only bearer credential', async t => {
  assert.throws(() => reportRuntime(t, reportToken.slice(1)), /APP_TRACKING_PILOT_REPORT_TOKEN/);
  assert.throws(() => reportRuntime(t, internalToken), /APP_TRACKING_PILOT_REPORT_TOKEN/);
  const disabled = reportRuntime(t).app;
  assert.equal((await disabled.request(route, { headers: { Authorization: `Bearer ${internalToken}` } })).status, 503);
  const { app } = reportRuntime(t, reportToken);
  assert.equal((await app.request(route)).status, 401);
  assert.equal((await app.request(route, { headers: { 'x-internal-token': reportToken } })).status, 401);
  assert.equal((await app.request(route, { headers: { Authorization: `Bearer ${internalToken}` } })).status, 401);
  const other = await app.request('/internal/tracking/dimensions/contract-enums', {
    headers: { Authorization: `Bearer ${reportToken}` },
  });
  assert.equal(other.status, 401);
});

const connectionString = process.env.OPENMOTION_TEST_DATABASE_URL;
test('Pilot hooks settle a saved delivery once in PostgreSQL without extending Tracking v2',
  { skip: !connectionString }, async t => {
    await runMigrations({ connectionString });
    // One connection keeps the temporary ledger local and serializes the fire-and-forget start insert.
    const handle = createDbHandle({ connectionString: connectionString!, max: 1 });
    t.after(() => handle.close());
    const { db } = handle;
    await db.execute(sql`CREATE TEMP TABLE tracking_turn_runs (LIKE public.tracking_turn_runs INCLUDING ALL)`);
    const events: Array<{ event: string; properties: Record<string, unknown> }> = [];
    const { cloudTrackingHooks: hooks, cloudTracking } = reportRuntime(t, reportToken, db, {
      trackingEnv: {
        NODE_ENV: 'production', APP_PUBLIC_ORIGIN: 'https://apps.open-design.ai',
        APP_TRACKING_ENABLED: '1', APP_COMMIT: 'abcdef1',
        APP_POSTHOG_TOKEN: 'phc_fake_test', APP_POSTHOG_HOST: 'https://posthog.example.test',
        APP_TRACKING_INTERNAL_ACCOUNTS: 'acct_staff_1',
      },
      trackingOptions: {
        posthogFetch: async (_input, init) => {
          const { batch } = JSON.parse(String(init?.body)) as { batch: typeof events };
          events.push(...batch);
          return Response.json({ status: 1 });
        },
      },
    });
    assert.equal(cloudTracking.env(), 'production');
    // The signed-in HTTP bridge supplies the AMR account and workspace without a caller override.
    const actor = { accountId: 'acct_person_1', externalWorkspaceId: 'ws_ext_1', workspaceType: 'team' } as const;
    const start = {
      isPilot: true, turnId: randomUUID(), chatId: randomUUID(), workType: 'none', studio: 'super_agent',
      turnIndex: 1, attachmentCount: 0, attachmentKinds: [], traceId: randomUUID(),
    } as const;
    await hooks.onTurnStarted(actor, start);
    const [running] = await db.select().from(trackingTurnRuns);
    assert.equal(running?.status, 'running');
    assert.equal(running.pilotExternal, true);
    assert.equal(running.accountId, actor.accountId);
    assert.equal(running.workspaceId, actor.externalWorkspaceId);
    const savedAt = new Date(running.startedAt.getTime() + 1000);
    const finish = {
      ...start, outcome: 'success', isWorkModified: true, isUsableAfterTurn: false, isWorkUsableBeforeTurn: false,
      modelId: 'fixture-model', durationMs: 1000, toolCallCount: 0, toolFailureCount: 0, toolSequence: [], occurredAt: savedAt,
      savedDelivery: { savedAt, kinds: ['game', 'image'] },
    } as const;
    await hooks.onTurnFinished(actor, finish);
    const later = new Date(savedAt.getTime() + 86_400_000);
    await hooks.onTurnFinished({ ...actor, caller: 'user' }, {
      ...finish, occurredAt: later, savedDelivery: { savedAt: later, kinds: ['video'] },
    });
    const rows = await db.select().from(trackingTurnRuns);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, 'settled');
    assert.deepEqual(rows[0].startedAt, running.startedAt);
    assert.deepEqual(rows[0].deliveredAt, savedAt);
    assert.deepEqual(rows[0].deliveryKinds, ['game', 'image']);
    await hooks.onTurnFinished({ ...actor, accountId: 'acct_staff_1' }, { ...finish, turnId: randomUUID() });
    await hooks.onTurnFinished({ ...actor, caller: 'external_client' }, { ...finish, turnId: randomUUID() });
    await hooks.onTurnFinished(actor, { ...finish, turnId: randomUUID(), isPilot: false });
    const excluded = (await db.select().from(trackingTurnRuns)).filter(row => row.turnId !== start.turnId);
    assert.equal(excluded.length, 3);
    for (const row of excluded) {
      assert.equal(row.pilotExternal, false);
      assert.equal(row.deliveredAt, null);
      assert.equal(row.deliveryKinds, null);
    }
    await cloudTracking.flush();
    assert.equal(events.filter(e => e.event === 'turn_finished' && e.properties.turn_id === start.turnId).length, 1);
    for (const { properties } of events) {
      for (const key of Object.keys(properties)) {
        assert.doesNotMatch(key, /^(is_?pilot|pilot_?external|saved_?delivery|delivered_?at|delivery_?kinds)$/i);
      }
    }
  });

test('PostgreSQL counts first deliveries in closed Shanghai cohorts per account, workspace and chat',
  { skip: !connectionString }, async t => {
    await runMigrations({ connectionString });
    const handle = createDbHandle({ connectionString: connectionString! });
    t.after(() => handle.close());
    await handle.db.transaction(async tx => {
      // Shadow the real table on this connection so concurrent tests cannot change the first tracked date.
      await tx.execute(sql`CREATE TEMP TABLE tracking_turn_runs (LIKE public.tracking_turn_runs INCLUDING ALL) ON COMMIT DROP`);
      const now = new Date('2026-12-30T16:00:01Z'); // Shanghai Dec 31
      const start = Date.parse('2026-12-27T16:00:00Z'); // Shanghai Dec 28
      const day = 86_400_000;
      const row = (chatId: string, at: number, overrides: Partial<typeof trackingTurnRuns.$inferInsert> = {}) => ({
        chatId, turnId: randomUUID(), traceId: randomUUID(), accountId: 'a', workspaceId: 'w',
        pilotExternal: true, turnIndex: 1, startedAt: new Date(at), status: 'settled', ...overrides,
      });
      await tx.insert(trackingTurnRuns).values([
        row('pre-rollout', start - 3 * day, { pilotExternal: null }),
        row('partial-day', start - day - 1),
        row('no-delivery', start - 1, { deliveredAt: new Date(start), deliveryKinds: [] }),
        row('same', start),
        row('same', start, { accountId: 'b' }),
        row('same', start, { workspaceId: 'other' }),
        row('same', start + 100, { turnIndex: 2, deliveredAt: new Date(start + 200), deliveryKinds: ['game'] }),
        row('same', start + 300, { turnIndex: 3, deliveredAt: new Date(start + 400), deliveryKinds: ['game', 'image'] }),
        row('internal', start, { pilotExternal: false }),
        row('legacy', start, { pilotExternal: null }),
        row('orphan', start, { turnIndex: 2 }),
        row('yesterday', start + 2 * day),
      ]);
      const last = start + 2 * day - 1;
      const delivered = (delay: number) => row(String(delay), last, {
        workspaceId: null, deliveredAt: new Date(last + delay), deliveryKinds: ['image'],
      });
      await tx.insert(trackingTurnRuns).values([
        ...Array.from({ length: 10 }, (_, i) => delivered(i * 1000)),
        delivered(day - 1), delivered(day), delivered(-1),
      ]);
      assert.deepEqual((await pilotDeliveryReport(tx, now)).daily, [
        { day: '2026-12-27', sessions: 1, delivered: 0, p50Ms: null, p90Ms: null, byKind: {} },
        { day: '2026-12-28', sessions: 3, delivered: 1, p50Ms: 200, p90Ms: 200, byKind: { game: 1, image: 1 } },
        { day: '2026-12-29', sessions: 13, delivered: 11, p50Ms: 5000, p90Ms: 9000, byKind: { image: 11 } },
      ]);
      const earliest = start - 26 * day; // Shanghai Dec 2, 29 days before today
      await tx.insert(trackingTurnRuns).values([
        row('rollout', earliest - 2 * day),
        row('expired', earliest - 1),
        row('included', earliest),
      ]);
      assert.equal((await pilotDeliveryReport(tx, now)).daily[0]?.day, '2026-12-02');
    });
    const { app } = reportRuntime(t, reportToken, handle.db);
    const response = await app.request(route, { headers: { Authorization: `Bearer ${reportToken}` } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.ok(Array.isArray((await response.json()).daily));
  });
