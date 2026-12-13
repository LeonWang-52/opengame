import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Hono } from 'hono';
import type { ShelfClient } from '../../gateway/cloud/shelf/client.ts';
import { readProjectZip } from '../../shared/project-zip.ts';
import { LocalPublishApprovalStore, PublishApprovals } from '../../shared/publish-approval.ts';
import type { AuthEnv } from '../../src/auth/index.ts';
import type { AuthContext } from '../../src/contracts/auth.ts';
import { CloudError } from '../../src/contracts/errors.ts';
import { gameFileRoutes, publicPlayShellRoutes, webPublicationRoutes } from '../../src/routes/games/publication.ts';
import { GameBundleFiles } from '../../src/services/game-bundle-files.ts';
import type { GameProjectRecord } from '../../src/services/game-ports.ts';
import type { GamePublication, GamePublicationStore } from '../../src/services/game-publication-store.ts';
import { GameWebPublishService } from '../../src/services/game-web-publish.ts';

function memoryPublicationStore(): GamePublicationStore {
  const byKey = new Map<string, GamePublication>();
  const bySlugMap = new Map<string, GamePublication>();
  const storeKey = (id: string, owner?: { workspaceId: string; ownerId: string }) =>
    owner ? `${owner.workspaceId}:${owner.ownerId}:${id}` : id;
  return {
    async byGame(id, owner) {
      return byKey.get(storeKey(id, owner)) ?? null;
    },
    async bySlug(slug) {
      return bySlugMap.get(slug) ?? null;
    },
    async mutate(id, update, owner) {
      const key = storeKey(id, owner);
      const previous = byKey.get(key) ?? null;
      const next = await update(previous);
      if (previous && previous.slug !== next.slug) bySlugMap.delete(previous.slug);
      byKey.set(key, next);
      bySlugMap.set(next.slug, next);
      return next;
    },
  };
}

function mockShelfForRevisions(revisions: Record<string, Record<string, string>>, headRevision: string): ShelfClient {
  return {
    async getRevision() {
      return { revision: headRevision };
    },
    async list(options: { projectId: string; revision?: string; prefix?: string }) {
      const revision = options.revision || headRevision;
      const files = revisions[revision];
      if (!files) throw new Error(`Unknown revision ${revision}`);
      const entries = Object.entries(files)
        .filter(([filePath]) => !options.prefix || filePath.startsWith(options.prefix))
        .map(([filePath, content]) => ({
          kind: 'file' as const,
          path: filePath,
          size: Buffer.byteLength(content),
          etag: `etag-${revision}-${filePath}`,
        }));
      return { entries, revision, nextCursor: undefined };
    },
    async read(options: { projectId: string; path: string; revision?: string }) {
      const revision = options.revision || headRevision;
      const content = revisions[revision]?.[options.path];
      if (content === undefined) return { status: 'not_found' as const, revision };
      return {
        status: 'ok' as const,
        revision,
        body: new TextEncoder().encode(content),
        etag: `etag-${revision}-${options.path}`,
      };
    },
  } as unknown as ShelfClient;
}

test('GameWebPublishService preserves 409 optimistic lock by default and allows freezing a pinned historical Shelf revision when pinRevision=true', async () => {
  const workspaceId = randomUUID();
  const userId = randomUUID();
  const auth: AuthContext = {
    userId,
    workspaceId,
    role: 'owner',
    authMode: 'oidc',
    authMethod: 'session_cookie',
    scopes: ['projects:read', 'projects:write'],
  };
  const game: GameProjectRecord = {
    id: 'game-sa09',
    workspaceId,
    ownerUserId: userId,
    title: 'Neon Runner',
    description: '',
    genre: 'casual',
    style: null,
    cover: null,
    revision: '19',
    status: 'ready',
    shelfProjectId: 'shelf-sa09',
    updatedAt: '2026-12-02T00:00:00Z',
  };
  const shelf = mockShelfForRevisions(
    {
      '18': { 'index.html': '<!doctype html><html><body><main>V1</main></body></html>' },
      '19': { 'index.html': '<!doctype html><html><body><main>V2</main></body></html>' },
    },
    '19',
  );
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'opengame-sa09-publish-'));
  try {
    const files = new GameBundleFiles(dataDir, shelf);
    const service = new GameWebPublishService({
      files,
      projects: {
        async getProject(_auth, id) { return id === game.id ? game : null; },
        async searchProjects() { return []; },
      },
      store: memoryPublicationStore(),
      origin: 'https://opengame.example.test',
    });

    // Without pinRevision, publishing stale V1 against HEAD V2 must still fail with 409 REVISION_CONFLICT.
    await assert.rejects(
      () => service.change(auth, game.id, 'publish', '18'),
      (error: unknown) => error instanceof CloudError && error.status === 409 && error.code === 'REVISION_CONFLICT',
    );

    // With pinRevision=true, publishing historical V1 succeeds and freezes revision 18.
    const publishedV1 = await service.change(auth, game.id, 'publish', '18', undefined, { pinRevision: true });
    assert.equal(publishedV1.publication.sourceRevision, '18');
    const servedV1 = await service.readFile(publishedV1.publication.slug!, 'index.html');
    assert.ok(servedV1);
    assert.match(servedV1.data.toString('utf8'), /<main>V1<\/main>/);

    // Status scoped to V1 reports current; status scoped to V2 or HEAD reports outdated.
    const statusV1 = await service.status(auth, game.id, '18');
    const statusV2 = await service.status(auth, game.id, '19');
    const statusHead = await service.status(auth, game.id);
    assert.equal(statusV1.freshness, 'current');
    assert.equal(statusV2.freshness, 'outdated');
    assert.equal(statusHead.freshness, 'outdated');

    // Publishing V2 updates the frozen snapshot and flips freshness accordingly.
    const publishedV2 = await service.change(auth, game.id, 'publish', '19', undefined, { pinRevision: true });
    assert.equal(publishedV2.publication.sourceRevision, '19');
    const servedV2 = await service.readFile(publishedV2.publication.slug!, 'index.html');
    assert.ok(servedV2);
    assert.match(servedV2.data.toString('utf8'), /<main>V2<\/main>/);
    assert.equal((await service.status(auth, game.id, '18')).freshness, 'outdated');
    assert.equal((await service.status(auth, game.id, '19')).freshness, 'current');
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('webPublicationRoutes allows approval-gated clients to approve and freeze a pinned historical Shelf revision when pinRevision=true', async () => {
  const workspaceId = randomUUID();
  const userId = randomUUID();
  const patActor: AuthContext = {
    userId,
    workspaceId,
    role: 'owner',
    authMode: 'oidc',
    authMethod: 'pat',
    scopes: ['projects:read', 'projects:write'],
  };
  const game: GameProjectRecord = {
    id: 'game-sa09-gated',
    workspaceId,
    ownerUserId: userId,
    title: 'Neon Runner Gated',
    description: '',
    genre: 'casual',
    style: null,
    cover: null,
    revision: '19',
    status: 'ready',
    shelfProjectId: 'shelf-sa09-gated',
    updatedAt: '2026-12-02T00:00:00Z',
  };
  const shelf = mockShelfForRevisions(
    {
      '18': { 'index.html': '<!doctype html><html><body><main>V1-GATED</main></body></html>' },
      '19': { 'index.html': '<!doctype html><html><body><main>V2-GATED</main></body></html>' },
    },
    '19',
  );
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'opengame-sa09-gated-'));
  try {
    const origin = 'https://opengame.example.test';
    const files = new GameBundleFiles(dataDir, shelf);
    const service = new GameWebPublishService({
      files,
      projects: {
        async getProject(_auth, id) { return id === game.id ? game : null; },
        async searchProjects() { return []; },
      },
      store: memoryPublicationStore(),
      origin,
    });
    const approvals = new PublishApprovals(new LocalPublishApprovalStore());
    const app = new Hono<AuthEnv>();
    app.route(
      '/motion-api/web-publish/game',
      webPublicationRoutes(
        service,
        async (c, next) => {
          c.set('auth', patActor);
          await next();
        },
        { approvals, origin, kind: 'game' },
      ),
    );

    // Without pinRevision, a stale revision against HEAD still fails with 409 REVISION_CONFLICT.
    const staleRes = await app.request(`${origin}/motion-api/web-publish/game/${game.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer pat-test-token' },
      body: JSON.stringify({ deployMode: 'publish', revision: '18' }),
    });
    assert.equal(staleRes.status, 409);
    const staleBody = await staleRes.json() as { code?: string };
    assert.equal(staleBody.code, 'REVISION_CONFLICT');

    // With pinRevision=true, the first gated call issues a publish approval bound to revision 18.
    const gateRes = await app.request(`${origin}/motion-api/web-publish/game/${game.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer pat-test-token' },
      body: JSON.stringify({ deployMode: 'publish', revision: '18', pinRevision: true }),
    });
    assert.equal(gateRes.status, 409);
    const gateBody = await gateRes.json() as { code?: string; approvalId?: string };
    assert.equal(gateBody.code, 'PUBLISH_APPROVAL_REQUIRED');
    assert.ok(gateBody.approvalId);

    const approved = await approvals.decide(gateBody.approvalId, { user: userId, workspace: workspaceId }, true);
    assert.equal(approved, true);

    // Retrying with the approved approvalId freezes historical revision 18 cleanly.
    const publishRes = await app.request(`${origin}/motion-api/web-publish/game/${game.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer pat-test-token' },
      body: JSON.stringify({ deployMode: 'publish', revision: '18', pinRevision: true, approvalId: gateBody.approvalId }),
    });
    assert.equal(publishRes.status, 200);
    const published = await publishRes.json() as { publication: { slug?: string; sourceRevision?: string } };
    assert.equal(published.publication.sourceRevision, '18');
    const served = await service.readFile(published.publication.slug!, 'index.html');
    assert.ok(served);
    assert.match(served.data.toString('utf8'), /<main>V1-GATED<\/main>/);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('GET /:id/export?revision=4 exports historical R1 ZIP bytes even after HEAD advances to R2 revision 5 (OPEND-6569)', async () => {
  const workspaceId = randomUUID();
  const userId = randomUUID();
  const actor: AuthContext = {
    userId,
    workspaceId,
    role: 'owner',
    authMode: 'oidc',
    authMethod: 'session_cookie',
    scopes: ['projects:read', 'projects:write'],
  };
  const game: GameProjectRecord = {
    id: 'game-opend-6569',
    workspaceId,
    ownerUserId: userId,
    title: 'Red vs Blue',
    description: '',
    genre: 'casual',
    style: null,
    cover: null,
    revision: '5',
    status: 'ready',
    shelfProjectId: 'shelf-opend-6569',
    updatedAt: '2026-12-09T00:00:00Z',
  };

  const r1Html = '<!doctype html><body style="background:red"><script src="./game.js"></script></body>';
  const r1Js = 'export const COLOR = "red-r1";';
  const r2Html = '<!doctype html><body style="background:blue"><script src="./game.js"></script></body>';
  const r2Js = 'export const COLOR = "blue-r2";';
  const sha256 = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');

  const shelf = mockShelfForRevisions({
    '4': { 'index.html': r1Html, 'game.js': r1Js },
    '5': { 'index.html': r2Html, 'game.js': r2Js },
  }, '5');
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'game-export-rev-'));
  try {
    const files = new GameBundleFiles(dataDir, shelf);
    const service = new GameWebPublishService({
      projects: {
        async getProject(_auth, id) { return id === game.id ? game : null; },
        async searchProjects() { return []; },
      },
      store: memoryPublicationStore(),
      files,
      origin: 'https://preview.example.test',
    });
    const app = new Hono<AuthEnv>();
    app.route(
      '/motion-api/games',
      gameFileRoutes(service, async (c, next) => {
        c.set('auth', actor);
        await next();
      }),
    );

    const r1Res = await app.request(`https://app.example.test/motion-api/games/${game.id}/export?revision=4`);
    assert.equal(r1Res.status, 200);
    const r1Entries = readProjectZip(Buffer.from(await r1Res.arrayBuffer()));
    assert.equal(sha256(r1Entries.get('index.html')!), sha256(r1Html));
    assert.equal(sha256(r1Entries.get('game.js')!), sha256(r1Js));
    assert.notEqual(sha256(r1Entries.get('index.html')!), sha256(r2Html));

    const r2Res = await app.request(`https://app.example.test/motion-api/games/${game.id}/export?revision=5`);
    assert.equal(r2Res.status, 200);
    const r2Entries = readProjectZip(Buffer.from(await r2Res.arrayBuffer()));
    assert.equal(sha256(r2Entries.get('index.html')!), sha256(r2Html));
    assert.equal(sha256(r2Entries.get('game.js')!), sha256(r2Js));

    const headRes = await app.request(`https://app.example.test/motion-api/games/${game.id}/export`);
    assert.equal(headRes.status, 200);
    const headEntries = readProjectZip(Buffer.from(await headRes.arrayBuffer()));
    assert.equal(sha256(headEntries.get('index.html')!), sha256(r2Html));
    assert.equal(sha256(headEntries.get('game.js')!), sha256(r2Js));
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('OPEND-6667: GameWebPublishService scopes publications by (workspaceId, ownerId, gameId) without cross-tenant 403', async () => {
  const sharedGameId = randomUUID();
  const tenantA: AuthContext = {
    userId: randomUUID(),
    workspaceId: randomUUID(),
    role: 'owner',
    authMode: 'oidc',
    authMethod: 'session_cookie',
    scopes: ['projects:read', 'projects:write'],
  };
  const tenantB: AuthContext = {
    userId: randomUUID(),
    workspaceId: randomUUID(),
    role: 'owner',
    authMode: 'oidc',
    authMethod: 'session_cookie',
    scopes: ['projects:read', 'projects:write'],
  };
  const gamesByTenant = new Map<string, GameProjectRecord>([
    [`${tenantA.workspaceId}:${tenantA.userId}`, {
      id: sharedGameId,
      workspaceId: tenantA.workspaceId,
      ownerUserId: tenantA.userId,
      title: 'Tenant A Game',
      description: '',
      genre: 'casual',
      style: null,
      cover: null,
      revision: '1',
      status: 'ready',
      shelfProjectId: 'shelf-a',
      updatedAt: '2026-12-09T00:00:00Z',
    }],
    [`${tenantB.workspaceId}:${tenantB.userId}`, {
      id: sharedGameId,
      workspaceId: tenantB.workspaceId,
      ownerUserId: tenantB.userId,
      title: 'Tenant B Game',
      description: '',
      genre: 'casual',
      style: null,
      cover: null,
      revision: '1',
      status: 'ready',
      shelfProjectId: 'shelf-b',
      updatedAt: '2026-12-09T00:00:00Z',
    }],
  ]);
  const shelf = mockShelfForRevisions(
    { '1': { 'index.html': '<!doctype html><html><body>ok</body></html>' } },
    '1',
  );
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'opengame-6667-publish-'));
  try {
    const service = new GameWebPublishService({
      files: new GameBundleFiles(dataDir, shelf),
      projects: {
        async getProject(auth, id) {
          return id === sharedGameId ? (gamesByTenant.get(`${auth.workspaceId}:${auth.userId}`) ?? null) : null;
        },
        async searchProjects() { return []; },
      },
      store: memoryPublicationStore(),
      origin: 'https://opengame.example.test',
    });

    const pubA = await service.change(tenantA, sharedGameId, 'publish');
    const pubB = await service.change(tenantB, sharedGameId, 'publish');
    assert.notEqual(pubA.publication.slug, pubB.publication.slug);

    const statusA = await service.status(tenantA, sharedGameId);
    const statusB = await service.status(tenantB, sharedGameId);
    assert.equal(statusA.active?.slug, pubA.publication.slug);
    assert.equal(statusB.active?.slug, pubB.publication.slug);

    await service.change(tenantA, sharedGameId, 'stop');
    assert.equal((await service.status(tenantA, sharedGameId)).active?.status, 'stopped');
    assert.equal((await service.status(tenantB, sharedGameId)).active?.status, 'published');
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('cloud opt-in is frozen per publication and the proxy scopes every player operation to that publication', async t => {
  const origin = 'https://games.example.test';
  const shellOrigin = 'https://app.example.test';
  const runtimeOrigin = 'https://private.example.test';
  const store = memoryPublicationStore();
  const auth: AuthContext = {
    userId: randomUUID(), workspaceId: randomUUID(), appUserId: 'creator-private',
    authMethod: 'session_cookie', authMode: 'oidc', role: 'owner', scopes: ['projects:read', 'projects:write'],
  };
  const game: GameProjectRecord = {
    id: 'same-project-name', title: 'Test', status: 'ready', description: '', genre: 'casual',
    ownerUserId: auth.userId, workspaceId: auth.workspaceId, revision: '19', shelfProjectId: 'shelf',
    updatedAt: '2026-12-02T00:00:00Z', cover: null, style: null,
  };
  let draft = game;
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opengame-cloud-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const files = new GameBundleFiles(dir, mockShelfForRevisions({ '19': { 'index.html': '<html><head><script data-om-game-sdk-fallback="1"></script><script type="module">import { createCloudClient } from "@opendesignai/game-sdk/cloud"; createCloudClient();</script></head></html>' } }, '19'));
  const service = new GameWebPublishService({
    origin, shellOrigin, runtimeOrigin, files, store,
    projects: { async getProject() { return draft; }, async searchProjects() { return []; } },
  });
  const legacy = await service.change(auth, game.id, 'publish', '19');
  const slug = legacy.publication.slug!;
  assert.equal(legacy.url, origin + '/share/game/' + slug + '/index.html');
  draft = { ...game, cloud: { cloudSave: true } };
  assert.equal((await service.getShareSnapshot(slug))?.cloud, null);
  assert.doesNotMatch((await service.readShare(slug, 'index.html')).toString(), /__OPENGAME_RUNTIME_CONFIG__/);
  const enabled = await service.change(auth, game.id, 'publish', '19');
  const gameId = enabled.publication.cloudProjectId;
  assert.equal(enabled.url, shellOrigin + '/play/' + slug);
  assert.equal((await service.status(auth, game.id)).active?.url, enabled.url);
  assert.equal((await service.resolveEntry(slug))?.externalUrl, enabled.url);
  const html = (await service.readShare(slug, 'index.html')).toString();
  const map = /<script type="importmap">([^<]+)<\/script>/.exec(html);
  assert.ok(map && map.index < html.indexOf('<script type="module">'));
  const sdkPath = JSON.parse(map[1]!).imports['@opendesignai/game-sdk/cloud'];
  assert.ok(sdkPath.startsWith('./'));
  const sdk = await service.readFile(slug, sdkPath.slice(2));
  assert.match(sdk?.mime ?? '', /javascript/);
  assert.match(sdk?.data.toString() ?? '', /createCloudClient/);
  assert.doesNotMatch(html, /"studioPreview":true/);
  assert.ok(html.includes(shellOrigin + '/play/' + slug + '/api'));
  assert.ok(html.includes(String(gameId)));
  assert.doesNotMatch(html, /private\.example|creator-private/);
  draft = game;
  assert.equal((await service.getShareSnapshot(slug))?.cloud?.gameId, gameId);

  const calls: Request[] = [];
  const routes = publicPlayShellRoutes(service, {
    shareOrigin: origin, appOrigin: shellOrigin, runtimeOrigin, internalToken: 'internal-test',
    auth: async (c, next) => {
      c.set('auth', { ...auth, authUserId: 'verified-player' });
      await next();
    },
    fetchFn: async (input, init) => {
      const req = new Request(input, init);
      calls.push(req);
      return Response.json({ credential: 'og_ticket_short', extra: 'skip' }, { headers: { 'Set-Cookie': 'never=forward' } });
    },
  });
  const request = (suffix: string, init?: RequestInit) => routes.request(shellOrigin + '/' + slug + suffix, init);
  const headers = { origin: 'null', cookie: 'test=never', 'x-internal-token': 'spoof', 'x-opengame-game-id': 'wrong' };
  assert.equal((await request('/session', { method: 'POST', headers })).status, 404);
  assert.equal((await request('/api/v1/internal/v1/player-ticket', { method: 'POST', headers })).status, 404);
  assert.equal((await request('/api/v1/bootstrap', { headers: { origin: shellOrigin } })).status, 404);
  assert.equal((await request('/api/v1/kv/progress', { method: 'OPTIONS', headers: { ...headers, 'access-control-request-method': 'PUT' } })).status, 204);
  assert.equal((await request('/api/v1/auth/exchange', { method: 'POST', headers, body: '{"credential":"wrong"}' })).status, 400);
  assert.equal(calls.length, 0);
  const bootstrap = await request('/api/v1/bootstrap?gameId=wrong', { headers });
  assert.equal(bootstrap.status, 200);
  assert.equal(bootstrap.headers.get('access-control-allow-origin'), 'null');
  assert.equal(bootstrap.headers.get('set-cookie'), null);
  assert.equal(calls[0]!.url, runtimeOrigin + '/internal/v1/entitlements/sync');
  assert.equal(calls[0]!.headers.get('x-internal-token'), 'internal-test');
  assert.deepEqual(await calls[0]!.json(), { gameId, creatorUserId: auth.appUserId, authEnabled: true, cloudSaveEnabled: true, customAnalyticsEnabled: false });
  assert.equal(calls[1]!.url, runtimeOrigin + '/v1/bootstrap?gameId=' + gameId);
  await request('/api/v1/auth/guest', { method: 'POST', headers, body: '{"gameId":"wrong"}' });
  assert.deepEqual(await calls[2]!.json(), { gameId });
  await request('/api/v1/kv/progress', { method: 'PUT', headers: { ...headers, authorization: 'Bearer og_rt_test-player' }, body: '{"value":{"level":3}}' });
  assert.equal(calls[3]!.headers.get('authorization'), 'Bearer og_rt_test-player');
  for (const req of calls.slice(1)) {
    assert.equal(req.headers.get('x-opengame-game-id'), gameId);
    assert.equal(req.headers.get('x-internal-token'), null);
    assert.equal(req.headers.get('cookie'), null);
  }
  const ticket = await request('/session', { method: 'POST', headers: { origin: shellOrigin, 'x-opengame-shell': '1' }, body: '{"authUserId":"wrong"}' });
  assert.deepEqual(await ticket.json(), { credential: 'og_ticket_short' });
  assert.deepEqual(await calls[4]!.json(), { gameId, authUserId: 'verified-player' });
  await service.change(auth, game.id, 'stop');
  assert.equal((await request('/api/v1/bootstrap', { headers })).status, 404);
  assert.equal(calls.length, 5);

  // Republish the same revision without auth or saves. The game still imports
  // the package, even though the host no longer provides a session or proxy.
  await service.change(auth, game.id, 'publish', '19');
  const localHtml = (await service.readShare(slug, 'index.html')).toString();
  const localMap = /<script type="importmap">([^<]+)<\/script>/.exec(localHtml);
  assert.ok(localMap && localMap.index < localHtml.indexOf('<script type="module">'));
  const localPath = JSON.parse(localMap[1]!).imports['@opendesignai/game-sdk/cloud'];
  assert.notEqual(localPath, sdkPath);
  for (const modulePath of [localPath, sdkPath]) {
    const file = await service.readFile(slug, modulePath.slice(2));
    assert.match(file?.mime ?? '', /javascript/);
  }
  assert.doesNotMatch(localHtml, /__OPENGAME_RUNTIME_CONFIG__/);
  assert.equal((await request('/api/v1/bootstrap', { headers })).status, 404);
  assert.equal((await request('/session', { method: 'POST', headers: { origin: shellOrigin, 'x-opengame-shell': '1' } })).status, 404);
  assert.equal(calls.length, 5);
});
