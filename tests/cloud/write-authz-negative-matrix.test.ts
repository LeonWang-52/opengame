import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { describe, it } from 'node:test';
import { getRequestListener } from '@hono/node-server';
import { drizzle } from 'drizzle-orm/node-postgres';
import {
  InMemoryAuthCache,
  InMemoryAuthStore,
  SESSION_COOKIE_NAME,
  createBrowserSession,
  createPat,
} from '../../src/auth/index.ts';
import { DEFAULT_PAT_SCOPES, type AuthContext, type WorkspaceRole } from '../../src/contracts/auth.ts';
import type { StoragePort } from '../../src/contracts/storage.ts';
import type { Database } from '../../src/db/client.ts';
import * as schema from '../../src/db/schema/index.ts';
import {
  createApiApp,
  loadCloudBridge,
  type ApiEventBusPort,
  type ApiQueuesPort,
  type CreateApiAppDeps,
} from '../../src/entrypoints/api.ts';
import { parseConfig, type AppConfig } from '../../src/infra/config.ts';
import { createLogger } from '../../src/infra/logger.ts';
import { diskGameRecords } from '../../src/services/disk-game-records.ts';
import { setGameShelfForTesting } from '../../gateway/cloud/shelf/client.ts';
import { cloudDataDir } from '../../shared/cloud-data-dir.ts';

const PUBLIC_ORIGIN = 'https://app.opengame.example.test';
const SHARE_ORIGIN = 'https://share.opengame.example.test';
const SILENT_LOGGER = createLogger({ level: 'error' });

class MemoryStorage implements StoragePort {
  readonly objects = new Map<string, { bytes: Buffer; contentType: string }>();

  async putObject(key: string, body: Buffer | Uint8Array | Readable | string, contentType: string): Promise<void> {
    if (Buffer.isBuffer(body) || body instanceof Uint8Array) {
      this.objects.set(key, { bytes: Buffer.from(body), contentType });
    } else if (typeof body === 'string') {
      this.objects.set(key, { bytes: Buffer.from(body, 'utf8'), contentType });
    } else {
      const chunks: Buffer[] = [];
      for await (const chunk of body) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
      this.objects.set(key, { bytes: Buffer.concat(chunks), contentType });
    }
  }

  async putBlobIfAbsent(key: string, body: Buffer, contentType: string): Promise<{ uploaded: boolean }> {
    if (this.objects.has(key)) return { uploaded: false };
    await this.putObject(key, body, contentType);
    return { uploaded: true };
  }

  async getObjectBuffer(key: string): Promise<Buffer> {
    const found = this.objects.get(key);
    if (!found) throw new Error(`NoSuchKey: ${key}`);
    return Buffer.from(found.bytes);
  }

  async getObjectStream(key: string) {
    const buf = await this.getObjectBuffer(key);
    return {
      stream: Readable.from(buf),
      contentType: this.objects.get(key)!.contentType,
      contentLength: buf.byteLength,
      etag: '"mem-etag"',
    };
  }

  async headObject(key: string) {
    const found = this.objects.get(key);
    if (!found) return null;
    return { contentLength: found.bytes.byteLength, contentType: found.contentType, etag: '"mem-etag"' };
  }

  async deleteObject(key: string): Promise<void> {
    this.objects.delete(key);
  }

  async deletePrefix(prefix: string): Promise<number> {
    let removed = 0;
    for (const k of [...this.objects.keys()]) {
      if (k.startsWith(prefix)) {
        this.objects.delete(k);
        removed += 1;
      }
    }
    return removed;
  }

  async presignPut(key: string): Promise<string> {
    return `https://s3.example.test/${encodeURI(key)}?sig=put`;
  }

  async presignGet(key: string): Promise<string> {
    return `https://s3.example.test/${encodeURI(key)}?sig=get`;
  }

  async createMultipartUpload(): Promise<{ uploadId: string }> {
    return { uploadId: 'mp-1' };
  }

  async presignUploadPart(key: string, uploadId: string, partNumber: number): Promise<string> {
    return `https://s3.example.test/${encodeURI(key)}?uploadId=${uploadId}&partNumber=${partNumber}`;
  }

  async listMultipartParts() {
    return [];
  }

  async completeMultipartUpload(): Promise<void> {}

  async abortMultipartUpload(): Promise<void> {}

  async ensureBucketAndCors(): Promise<void> {}
}

type TableRow = Record<string, unknown>;

/**
 * Compact Drizzle-compatible PG client backing `game_web_publications`, `assets`, `asset_versions`,
 * and `upload_tickets` so all HTTP authz routes execute against the real `createApiApp` stack.
 */
class MatrixPgClient {
  readonly tables = new Map<string, TableRow[]>([
    ['game_web_publications', []],
    ['assets', []],
    ['asset_versions', []],
    ['upload_tickets', []],
    ['workspaces', []],
    ['projects', []],
    ['sessions', []],
    ['jobs', []],
    ['idempotency_receipts', []],
  ]);

  seed(table: string, row: TableRow): void {
    this.tables.get(table)!.push({ ...row });
  }

  rows(table: string): TableRow[] {
    return this.tables.get(table)!;
  }

  async connect() {
    return { query: this.query.bind(this), release() {} };
  }

  async query(config: string | { text: string; rowMode?: string }, params: unknown[] = []): Promise<{ rows: unknown[] }> {
    const sqlText = (typeof config === 'string' ? config : config.text).trim();
    const rowMode = typeof config === 'string' ? undefined : config.rowMode;
    const upper = sqlText.toUpperCase();

    if (
      upper === 'BEGIN' ||
      upper === 'COMMIT' ||
      upper === 'ROLLBACK' ||
      upper.startsWith('SELECT PG_ADVISORY_XACT_LOCK')
    ) {
      return { rows: [] };
    }

    if (upper.startsWith('SELECT ')) {
      const cleaned = sqlText.replace(/\s+for\s+(?:update|share)\s*$/i, '').trim();
      const m = /^select\s+([\s\S]+?)\s+from\s+"([^"]+)"(?:\s+where\s+([\s\S]+?))?(?:\s+order\s+by\s+[\s\S]+?)?(?:\s+limit\s+\$\d+)?$/i.exec(cleaned);
      if (!m) throw new Error(`Unsupported SELECT in MatrixPgClient: ${sqlText}`);
      const cols = m[1]!.split(',').map((part) => {
        const colMatch = /"([^"]+)"\s*$/.exec(part.trim());
        return colMatch ? colMatch[1]! : part.trim();
      });
      const table = m[2]!;
      const whereClause = m[3] ?? '';
      const matched = this.rows(table).filter((row) => matchWhere(row, whereClause, params));
      return {
        rows: matched.map((row) =>
          rowMode === 'array'
            ? cols.map((col) => row[col] ?? null)
            : Object.fromEntries(cols.map((col) => [col, row[col] ?? null])),
        ),
      };
    }

    if (upper.startsWith('INSERT INTO ')) {
      const m = /^insert\s+into\s+"([^"]+)"\s*\(([^)]+)\)\s*values\s*\(([^)]+)\)/i.exec(sqlText);
      if (!m) throw new Error(`Unsupported INSERT in MatrixPgClient: ${sqlText}`);
      const table = m[1]!;
      const cols = m[2]!.split(',').map((c) => c.trim().replace(/^"|"$/g, ''));
      const vals = m[3]!.split(',').map((v) => v.trim());
      const row: TableRow = {};
      cols.forEach((col, i) => {
        const expr = vals[i]!;
        const p = /^\$(\d+)/.exec(expr);
        row[col] = p ? params[Number(p[1]) - 1] : expr === 'default' ? null : expr.replace(/^'|'$/g, '');
      });
      this.rows(table).push(row);
      return { rows: [] };
    }

    if (upper.startsWith('UPDATE ')) {
      const m = /^update\s+"([^"]+)"\s+set\s+([\s\S]+?)\s+where\s+([\s\S]+)$/i.exec(sqlText);
      if (!m) throw new Error(`Unsupported UPDATE in MatrixPgClient: ${sqlText}`);
      const table = m[1]!;
      const assignments = m[2]!.split(',').map((item) => item.trim());
      const whereClause = m[3]!;
      for (const row of this.rows(table)) {
        if (!matchWhere(row, whereClause, params)) continue;
        for (const assign of assignments) {
          const am = /^"([^"]+)"\s*=\s*(\$\d+)/.exec(assign);
          if (am) row[am[1]!] = params[Number(am[2]!.slice(1)) - 1];
        }
      }
      return { rows: [] };
    }

    if (upper.startsWith('DELETE FROM ')) {
      const m = /^delete\s+from\s+"([^"]+)"\s+where\s+([\s\S]+)$/i.exec(sqlText);
      if (!m) throw new Error(`Unsupported DELETE in MatrixPgClient: ${sqlText}`);
      const table = m[1]!;
      const whereClause = m[2]!;
      const kept = this.rows(table).filter((row) => !matchWhere(row, whereClause, params));
      this.tables.set(table, kept);
      return { rows: [] };
    }

    throw new Error(`Unsupported SQL in MatrixPgClient: ${sqlText}`);
  }
}

function matchWhere(row: TableRow, whereClause: string, params: unknown[]): boolean {
  if (!whereClause.trim()) return true;
  const clauses = whereClause
    .replace(/^\(([\s\S]*)\)$/, '$1')
    .split(/\s+and\s+/i)
    .map((c) => c.trim());
  return clauses.every((clause) => {
    const stripped = clause.replace(/^\(([\s\S]*)\)$/, '$1').trim();
    const eqParam = /^(?:"[^"]+"\.)?"([^"]+)"\s*=\s*\$(\d+)/.exec(stripped);
    if (eqParam) {
      return row[eqParam[1]!] === params[Number(eqParam[2]) - 1];
    }
    return true;
  });
}

function makeConfig(dataDir: string): AppConfig {
  return parseConfig({
    APP_PRODUCT: 'opengame',
    APP_DEPLOYMENT_MODE: 'cloud',
    APP_TRACKING_ENV: 'test',
    NODE_ENV: 'test',
    WORKER_ROLE: 'api',
    APP_PUBLIC_ORIGIN: PUBLIC_ORIGIN,
    APP_GAME_PREVIEW_ORIGIN: SHARE_ORIGIN,
    APP_DATA_DIR: dataDir,
    AUTH_MODE: 'oidc',
    PAT_AUTH_ENABLED: 'true',
    OIDC_ISSUER: 'https://idp.example.test',
    OIDC_CLIENT_ID: 'opengame-test',
    OIDC_CLIENT_SECRET: 'opengame-test-secret',
    SESSION_SECRET: 's'.repeat(40),
    MODEL_GATEWAY_MODE: 'mock',
    LOG_LEVEL: 'error',
    DATABASE_URL: 'postgres://postgres:postgres@127.0.0.1:5432/opengame_test',
    REDIS_URL: 'redis://127.0.0.1:6379',
  });
}

describe('Write authz negative matrix and /share/game header contract', () => {
  it('blocks cross-workspace, non-owner, viewer, insufficient-scope, read-only, and CSRF writes across games, conversations, and assets and isolates /share/game responses', async (t) => {
    const dataDir = await mkdtemp(path.join(tmpdir(), 'opengame-write-authz-'));
    setGameShelfForTesting(null);
    t.after(async () => {
      setGameShelfForTesting(undefined);
      await rm(dataDir, { recursive: true, force: true });
    });

    const config = makeConfig(dataDir);
    const pgClient = new MatrixPgClient();
    const db = drizzle({ client: pgClient as never, schema }) as unknown as Database;
    const storage = new MemoryStorage();
    const authStore = new InMemoryAuthStore();
    const authCache = new InMemoryAuthCache();
    const eventBus = {
      publish: async () => 1,
      subscribe: () => () => {},
      checkHealth: async () => true,
    } as unknown as ApiEventBusPort;
    const queues = {
      enqueueMediaIngest: async () => ({ id: 'job-1' }),
      checkHealth: async () => true,
    } as unknown as ApiQueuesPort;

    const readOnlyUserIds = new Set<string>();
    const amrIdentity = {
      isOneTapConfigured: () => false,
      async verifyAndEnrichAuthContext(_store: unknown, auth: AuthContext): Promise<AuthContext> {
        if (readOnlyUserIds.has(auth.userId)) {
          return { ...auth, effectiveWriteAccess: 'read_only' };
        }
        return { ...auth, effectiveWriteAccess: 'writable' };
      },
    } as unknown as CreateApiAppDeps['amrIdentity'];

    const { app } = createApiApp({
      config,
      db,
      storage,
      queues,
      eventBus,
      authStore,
      authCache,
      amrIdentity,
      gameRecords: diskGameRecords(dataDir),
      disableWelcomeBootstrap: true,
      logger: SILENT_LOGGER,
    });

    const server = createServer(getRequestListener(app.fetch));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    t.after(async () => {
      await (await loadCloudBridge(config)).close().catch(() => undefined);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    const seedActor = async (opts: {
      workspaceId: string;
      userId?: string;
      role: WorkspaceRole;
      effectiveWriteAccess?: 'writable' | 'read_only';
      patScopes?: readonly ('projects:read' | 'projects:write' | 'assets:read' | 'assets:write' | 'mcp:tools')[];
      email: string;
    }) => {
      const userId = opts.userId ?? randomUUID();
      if (opts.effectiveWriteAccess === 'read_only') {
        readOnlyUserIds.add(userId);
      }
      authStore.seedWorkspace({
        workspaceId: opts.workspaceId,
        userId,
        email: opts.email,
        role: opts.role,
      });
      const session = await createBrowserSession(authStore, { workspaceId: opts.workspaceId, userId });
      const authCtx: AuthContext = {
        workspaceId: opts.workspaceId,
        userId,
        role: opts.role,
        scopes: [...DEFAULT_PAT_SCOPES],
        authMode: 'oidc',
        authMethod: 'session_cookie',
        ...(opts.effectiveWriteAccess ? { effectiveWriteAccess: opts.effectiveWriteAccess } : {}),
      };
      const pat = opts.patScopes
        ? await createPat(authStore, authCtx, { name: `${opts.email}-pat`, scopes: [...opts.patScopes] })
        : null;
      return {
        workspaceId: opts.workspaceId,
        userId,
        cookie: `${SESSION_COOKIE_NAME}=${session.token}`,
        cookieHeaders: {
          Cookie: `${SESSION_COOKIE_NAME}=${session.token}`,
          Origin: PUBLIC_ORIGIN,
          'Content-Type': 'application/json',
        },
        csrfHeaders: {
          Cookie: `${SESSION_COOKIE_NAME}=${session.token}`,
          Origin: 'https://evil.example',
          'Sec-Fetch-Site': 'cross-site',
          'Content-Type': 'application/json',
        },
        ...(pat
          ? {
              patHeaders: {
                Authorization: `Bearer ${pat.token}`,
                'Content-Type': 'application/json',
              },
            }
          : {}),
      };
    };

    const wsA = randomUUID();
    const wsB = randomUUID();
    const ownerA = await seedActor({
      workspaceId: wsA,
      role: 'owner',
      email: 'owner-a@example.test',
    });
    const peerEditorA = await seedActor({
      workspaceId: wsA,
      role: 'editor',
      email: 'peer-editor-a@example.test',
    });
    const viewerA = await seedActor({
      workspaceId: wsA,
      role: 'viewer',
      email: 'viewer-a@example.test',
      patScopes: ['projects:read', 'assets:read'],
    });
    const readOnlyOwnerA = await seedActor({
      workspaceId: wsA,
      role: 'owner',
      effectiveWriteAccess: 'read_only',
      email: 'readonly-a@example.test',
    });
    const readOnlyPatOwnerA = await seedActor({
      workspaceId: wsA,
      role: 'owner',
      email: 'ropat-a@example.test',
      patScopes: ['projects:read', 'assets:read'],
    });
    const ownerB = await seedActor({
      workspaceId: wsB,
      role: 'owner',
      email: 'owner-b@example.test',
    });

    // Seed Owner A's game, conversation, asset, and upload ticket.
    const gameId = 'arcade';
    const gameRoot = path.join(cloudDataDir(dataDir, ownerA), 'games', gameId);
    await mkdir(gameRoot, { recursive: true });
    await writeFile(path.join(gameRoot, 'game.json'), JSON.stringify({ id: gameId, title: 'Arcade', source: 'mine' }));
    await writeFile(
      path.join(gameRoot, 'index.html'),
      '<!doctype html><html><body><h1>Arcade Share</h1></body></html>',
    );

    const publishRes = await fetch(`${base}/motion-api/web-publish/game/${gameId}`, {
      method: 'POST',
      headers: ownerA.cookieHeaders,
      body: JSON.stringify({ deployMode: 'publish' }),
    });
    assert.equal(publishRes.status, 200, await publishRes.clone().text());
    const publishedBody = (await publishRes.json()) as {
      url: string;
      publication: { slug: string; status: string; version: number };
    };
    assert.equal(publishedBody.publication.status, 'published');
    assert.equal(new URL(publishedBody.url).origin, SHARE_ORIGIN);

    const createChatRes = await fetch(`${base}/cloud-api/super-agent/chats`, {
      method: 'POST',
      headers: ownerA.cookieHeaders,
      body: JSON.stringify({ title: 'Owner A Private Chat' }),
    });
    assert.equal(createChatRes.status, 200, await createChatRes.clone().text());
    const chatId = ((await createChatRes.json()) as { conversation: { id: string } }).conversation.id;

    const assetId = randomUUID();
    const versionId = randomUUID();
    const ticketId = randomUUID();
    const uploadId = randomUUID();
    pgClient.seed('assets', {
      id: assetId,
      workspace_id: wsA,
      name: 'Owner Sprite',
      modality: 'image',
      audio_kind: null,
      source: 'upload',
      current_version_id: versionId,
      trashed: false,
      trashed_at: null,
      created_at: new Date(),
      updated_at: new Date(),
    });
    pgClient.seed('asset_versions', {
      id: versionId,
      asset_id: assetId,
      workspace_id: wsA,
      version_number: 1,
      sha256: 'a'.repeat(64),
      size_bytes: 128,
      filename: 'sprite.png',
      mime_type: 'image/png',
      source: 'upload',
      created_at: new Date(),
    });
    pgClient.seed('upload_tickets', {
      id: uploadId,
      workspace_id: wsA,
      user_id: ownerA.userId,
      purpose: 'library_asset',
      state: 'issued',
      s3_staging_key: `workspaces/${wsA}/uploads/${ticketId}`,
      filename: 'upload.png',
      mime_type: 'image/png',
      size_bytes: 512,
      result_payload: { mode: 'multipart', s3UploadId: 'mp-1', partSize: 5_242_880, totalParts: 1 },
      expires_at: new Date(Date.now() + 600_000),
      created_at: new Date(),
      updated_at: new Date(),
    });

    // 1. Games write mutations negative matrix (all unauthorized actors return 403).
    const gameForbiddenMatrix: Array<{ label: string; method: string; path: string; headers: Record<string, string>; body?: string }> = [
      { label: 'cross-workspace POST web-publish', method: 'POST', path: `/motion-api/web-publish/game/${gameId}`, headers: ownerB.cookieHeaders, body: '{}' },
      { label: 'cross-workspace DELETE web-publish', method: 'DELETE', path: `/motion-api/web-publish/game/${gameId}`, headers: ownerB.cookieHeaders },
      { label: 'same-workspace non-owner POST web-publish', method: 'POST', path: `/motion-api/web-publish/game/${gameId}`, headers: peerEditorA.cookieHeaders, body: '{}' },
      { label: 'same-workspace non-owner DELETE web-publish', method: 'DELETE', path: `/motion-api/web-publish/game/${gameId}`, headers: peerEditorA.cookieHeaders },
      { label: 'mismatched workspaceId POST web-publish', method: 'POST', path: `/motion-api/web-publish/game/${gameId}`, headers: ownerA.cookieHeaders, body: JSON.stringify({ workspaceId: wsB }) },
      { label: 'viewer POST web-publish', method: 'POST', path: `/motion-api/web-publish/game/${gameId}`, headers: viewerA.cookieHeaders, body: '{}' },
      { label: 'read-only PAT POST web-publish', method: 'POST', path: `/motion-api/web-publish/game/${gameId}`, headers: readOnlyPatOwnerA.patHeaders!, body: '{}' },
      { label: 'CSRF POST web-publish', method: 'POST', path: `/motion-api/web-publish/game/${gameId}`, headers: ownerA.csrfHeaders, body: '{}' },
      { label: 'viewer POST remix-state', method: 'POST', path: `/cloud-api/games/${gameId}/remix-state`, headers: viewerA.cookieHeaders, body: '{}' },
      { label: 'read-only workspace POST remix-state', method: 'POST', path: `/cloud-api/games/${gameId}/remix-state`, headers: readOnlyOwnerA.cookieHeaders, body: '{}' },
      { label: 'read-only PAT POST remix-state', method: 'POST', path: `/cloud-api/games/${gameId}/remix-state`, headers: readOnlyPatOwnerA.patHeaders!, body: '{}' },
      { label: 'viewer POST /cloud-api/games', method: 'POST', path: '/cloud-api/games', headers: viewerA.cookieHeaders, body: JSON.stringify({ title: 'Blocked' }) },
      { label: 'read-only workspace POST /cloud-api/games', method: 'POST', path: '/cloud-api/games', headers: readOnlyOwnerA.cookieHeaders, body: JSON.stringify({ title: 'Blocked' }) },
      { label: 'read-only PAT POST /cloud-api/games', method: 'POST', path: '/cloud-api/games', headers: readOnlyPatOwnerA.patHeaders!, body: JSON.stringify({ title: 'Blocked' }) },
      { label: 'CSRF POST /cloud-api/games', method: 'POST', path: '/cloud-api/games', headers: ownerA.csrfHeaders, body: JSON.stringify({ title: 'Blocked' }) },
    ];

    for (const item of gameForbiddenMatrix) {
      const res = await fetch(`${base}${item.path}`, {
        method: item.method,
        headers: item.headers,
        ...(item.body !== undefined ? { body: item.body } : {}),
      });
      assert.equal(res.status, 403, `Expected 403 for ${item.label}, got ${res.status}`);
    }

    // Confirm Owner A's game publication state remained untouched.
    const pubRow = pgClient.rows('game_web_publications')[0]!;
    assert.equal(pubRow.status, 'published');
    assert.equal(pubRow.version, 1);

    // 2. Conversations write mutations negative matrix.
    const conversationForbiddenMatrix: Array<{ label: string; method: string; path: string; headers: Record<string, string>; body?: string }> = [
      { label: 'viewer POST chats', method: 'POST', path: '/cloud-api/super-agent/chats', headers: viewerA.cookieHeaders, body: JSON.stringify({ title: 'Denied' }) },
      { label: 'read-only workspace POST chats', method: 'POST', path: '/cloud-api/super-agent/chats', headers: readOnlyOwnerA.cookieHeaders, body: JSON.stringify({ title: 'Denied' }) },
      { label: 'read-only PAT POST chats', method: 'POST', path: '/cloud-api/super-agent/chats', headers: readOnlyPatOwnerA.patHeaders!, body: JSON.stringify({ title: 'Denied' }) },
      { label: 'CSRF POST chats', method: 'POST', path: '/cloud-api/super-agent/chats', headers: ownerA.csrfHeaders, body: JSON.stringify({ title: 'Denied' }) },
      { label: 'viewer PATCH chat', method: 'PATCH', path: `/cloud-api/super-agent/chats/${chatId}`, headers: viewerA.cookieHeaders, body: JSON.stringify({ title: 'Mutated' }) },
      { label: 'read-only workspace DELETE chat', method: 'DELETE', path: `/cloud-api/super-agent/chats/${chatId}`, headers: readOnlyOwnerA.cookieHeaders },
      { label: 'read-only PAT POST turn', method: 'POST', path: `/cloud-api/super-agent/chats/${chatId}/turn`, headers: readOnlyPatOwnerA.patHeaders!, body: JSON.stringify({ prompt: 'Denied' }) },
      { label: 'viewer POST /motion-api/sessions', method: 'POST', path: '/motion-api/sessions', headers: viewerA.cookieHeaders, body: JSON.stringify({ title: 'Denied' }) },
      { label: 'read-only PAT PATCH /motion-api/sessions/:id', method: 'PATCH', path: `/motion-api/sessions/${randomUUID()}`, headers: readOnlyPatOwnerA.patHeaders!, body: JSON.stringify({ title: 'Denied' }) },
    ];

    for (const item of conversationForbiddenMatrix) {
      const res = await fetch(`${base}${item.path}`, {
        method: item.method,
        headers: item.headers,
        ...(item.body !== undefined ? { body: item.body } : {}),
      });
      assert.equal(res.status, 403, `Expected 403 for ${item.label}, got ${res.status}`);
    }

    // Cross-workspace & same-workspace non-owner callers cannot mutate Owner A's isolated conversation.
    for (const [label, headers] of [
      ['cross-workspace owner', ownerB.cookieHeaders],
      ['same-workspace peer', peerEditorA.cookieHeaders],
    ] as const) {
      for (const [method, suffix, body] of [
        ['PATCH', '', JSON.stringify({ title: 'Hijacked' })],
        ['POST', '/turn', JSON.stringify({ prompt: 'Hijacked' })],
      ] as const) {
        const res = await fetch(`${base}/cloud-api/super-agent/chats/${chatId}${suffix}`, {
          method,
          headers,
          body,
        });
        assert.ok(
          res.status === 400 || res.status === 403 || res.status === 404,
          `Expected 400/403/404 for ${label} ${method}, got ${res.status}`,
        );
      }
      const deleteRes = await fetch(`${base}/cloud-api/super-agent/chats/${chatId}`, {
        method: 'DELETE',
        headers,
      });
      assert.equal(deleteRes.status, 404, `Expected 404 for ${label} DELETE, got ${deleteRes.status}`);
    }

    const ownerChatCheck = await fetch(`${base}/cloud-api/super-agent/chats/${chatId}`, {
      headers: ownerA.cookieHeaders,
    });
    assert.equal(ownerChatCheck.status, 200);
    const ownerChatData = (await ownerChatCheck.json()) as { conversation: { title: string } };
    assert.equal(ownerChatData.conversation.title, 'Owner A Private Chat');

    // 3. Assets write mutations negative matrix.
    const assetForbiddenMatrix: Array<{ label: string; method: string; path: string; headers: Record<string, string>; body?: string }> = [
      { label: 'viewer POST upload ticket', method: 'POST', path: '/motion-api/assets/uploads/tickets', headers: viewerA.cookieHeaders, body: JSON.stringify({ filename: 'x.png', mimeType: 'image/png', sizeBytes: 100 }) },
      { label: 'read-only PAT POST upload ticket', method: 'POST', path: '/motion-api/assets/uploads/tickets', headers: readOnlyPatOwnerA.patHeaders!, body: JSON.stringify({ filename: 'x.png', mimeType: 'image/png', sizeBytes: 100 }) },
      { label: 'CSRF POST upload ticket', method: 'POST', path: '/motion-api/assets/uploads/tickets', headers: ownerA.csrfHeaders, body: JSON.stringify({ filename: 'x.png', mimeType: 'image/png', sizeBytes: 100 }) },
      { label: 'viewer POST import-url', method: 'POST', path: '/motion-api/assets/import-url', headers: viewerA.cookieHeaders, body: JSON.stringify({ url: 'https://example.test/a.png', name: 'a.png', requestId: randomUUID() }) },
      { label: 'viewer PATCH asset', method: 'PATCH', path: `/motion-api/assets/${assetId}`, headers: viewerA.cookieHeaders, body: JSON.stringify({ name: 'Tampered' }) },
      { label: 'read-only PAT PATCH asset', method: 'PATCH', path: `/motion-api/assets/${assetId}`, headers: readOnlyPatOwnerA.patHeaders!, body: JSON.stringify({ name: 'Tampered' }) },
      { label: 'viewer DELETE asset', method: 'DELETE', path: `/motion-api/assets/${assetId}`, headers: viewerA.cookieHeaders },
      { label: 'read-only PAT DELETE asset version', method: 'DELETE', path: `/motion-api/assets/${assetId}/versions/${versionId}`, headers: readOnlyPatOwnerA.patHeaders! },
      { label: 'same-workspace non-owner POST upload parts', method: 'POST', path: `/motion-api/assets/uploads/${uploadId}/parts`, headers: peerEditorA.cookieHeaders, body: JSON.stringify({ partNumbers: [1] }) },
      { label: 'same-workspace non-owner POST complete-multipart', method: 'POST', path: `/motion-api/assets/uploads/${uploadId}/complete-multipart`, headers: peerEditorA.cookieHeaders, body: JSON.stringify({ parts: [] }) },
      { label: 'same-workspace non-owner POST confirm upload', method: 'POST', path: `/motion-api/assets/uploads/${uploadId}/confirm`, headers: peerEditorA.cookieHeaders, body: '{}' },
      { label: 'same-workspace non-owner DELETE upload ticket', method: 'DELETE', path: `/motion-api/assets/uploads/${uploadId}`, headers: peerEditorA.cookieHeaders },
    ];

    for (const item of assetForbiddenMatrix) {
      const res = await fetch(`${base}${item.path}`, {
        method: item.method,
        headers: item.headers,
        ...(item.body !== undefined ? { body: item.body } : {}),
      });
      assert.equal(res.status, 403, `Expected 403 for ${item.label}, got ${res.status}`);
    }

    // Cross-workspace owner cannot rename/delete Owner A's asset or upload ticket (never 200/500, no mutation).
    for (const [method, suffix, body] of [
      ['PATCH', `/motion-api/assets/${assetId}`, JSON.stringify({ name: 'CrossWorkspaceTamper' })],
      ['DELETE', `/motion-api/assets/${assetId}`, undefined],
      ['DELETE', `/motion-api/assets/${assetId}/versions/${versionId}`, undefined],
      ['DELETE', `/motion-api/assets/uploads/${uploadId}`, undefined],
    ] as const) {
      const res = await fetch(`${base}${suffix}`, {
        method,
        headers: ownerB.cookieHeaders,
        ...(body !== undefined ? { body } : {}),
      });
      assert.ok(res.status === 403 || res.status === 404, `Expected 403/404 for cross-workspace ${method} ${suffix}, got ${res.status}`);
    }

    // Verify target asset & upload ticket state remained unmutated.
    const assetRow = pgClient.rows('assets')[0]!;
    assert.equal(assetRow.name, 'Owner Sprite');
    assert.equal(assetRow.trashed, false);
    assert.equal(pgClient.rows('asset_versions').length, 1);
    assert.equal(pgClient.rows('upload_tickets')[0]!.state, 'issued');

    // 4. /share/game public share response headers & zero session leakage (OPEND-6387).
    const shareUrl = new URL(publishedBody.url);
    const shareRes = await app.request(shareUrl.href, {
      headers: { Cookie: ownerA.cookie },
    });
    assert.equal(shareRes.status, 200);
    assert.equal(shareRes.headers.get('cache-control'), 'public, max-age=30, stale-while-revalidate=60, no-transform');
    assert.equal(shareRes.headers.get('cdn-cache-control'), 'public, max-age=60, stale-while-revalidate=120');
    assert.match(shareRes.headers.get('etag') ?? '', /^"sha256:[a-f0-9]{64}"$/);
    assert.equal(shareRes.headers.get('set-cookie'), null);
    assert.equal(shareRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(shareRes.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(shareRes.headers.get('origin-agent-cluster'), '?1');
    const csp = shareRes.headers.get('content-security-policy') ?? '';
    assert.match(csp, /sandbox allow-scripts/);
    assert.doesNotMatch(csp, /allow-same-origin/);

    // Public share route must not be served from the main app origin when SHARE_ORIGIN is distinct.
    const appHostShareRes = await app.request(`${PUBLIC_ORIGIN}${shareUrl.pathname}`);
    assert.equal(appHostShareRes.status, 404);
  });
});
