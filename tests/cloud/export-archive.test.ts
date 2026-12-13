import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { DEFAULT_PAT_SCOPES, type AuthContext } from '../../src/contracts/auth.ts';
import type { Database } from '../../src/db/client.ts';
import {
  EXPORT_ARCHIVE_JOB_OPTIONS,
  buildExportArchiveJobId,
} from '../../src/infra/queues.ts';
import { createExportRoutes } from '../../src/routes/exports.ts';
import type { ExportService } from '../../src/services/export-service.ts';
import {
  exportArchiveJobId,
  loadExportArchives,
  requestExportArchive,
} from '../../src/services/export-archive.ts';

const WID = '11111111-1111-4111-8111-111111111111';
const UID = '33333333-3333-4333-8333-333333333333';
const EXPORT_V1 = '44444444-4444-4444-8444-444444444444';
const EXPORT_V2 = '55555555-5555-4555-8555-555555555555';

/** A queue-driven stand-in for the Drizzle calls the archive service makes. */
function fakeDb(selectQueue: unknown[][], updateReturning: unknown[] = [], created = false) {
  const queue = [...selectQueue];
  const selectConditions: SQL[] = [];
  const inserts: unknown[] = [];
  const updates: unknown[] = [];
  const thenable = (rows: unknown[]) => {
    const chain: Record<string, unknown> = {
      from: () => chain,
      where: () => chain,
      limit: () => chain,
      returning: () => Promise.resolve(rows),
      onConflictDoNothing: () => chain,
      then: (ok: (v: unknown) => unknown, err?: (e: unknown) => unknown) => Promise.resolve(rows).then(ok, err),
    };
    return chain;
  };
  const db = {
    select: () => {
      const chain: Record<string, unknown> = {
        from: () => chain,
        innerJoin: (_table: unknown, on: SQL) => {
          selectConditions.push(on);
          return chain;
        },
        where: (condition: SQL) => {
          selectConditions.push(condition);
          return chain;
        },
        limit: () => chain,
        then: (ok: (v: unknown) => unknown, err?: (e: unknown) => unknown) =>
          Promise.resolve(queue.shift() ?? []).then(ok, err),
      };
      return chain;
    },
    insert: () => ({
      values(values: unknown) {
        inserts.push(values);
        return thenable(created ? [{ id: (values as { id: string }).id }] : []);
      },
    }),
    update: () => ({
      set(values: unknown) {
        updates.push(values);
        return thenable(updateReturning);
      },
    }),
  };
  return { db: db as unknown as Database, inserts, updates, selectConditions };
}

function archiveRow(state: string, extra: Record<string, unknown> = {}) {
  return {
    id: exportArchiveJobId(EXPORT_V1),
    state,
    resultJson: null,
    errorCode: null,
    errorMessage: null,
    updatedAt: new Date('2026-12-10T00:00:00Z'),
    ...extra,
  };
}

function recordingQueue() {
  const enqueued: Array<{ name: string; payload: Record<string, unknown> }> = [];
  return {
    enqueued,
    queues: {
      enqueueMediaIngest: async (name: string, payload: Record<string, unknown>) => {
        enqueued.push({ name, payload });
        return {};
      },
    },
  };
}

describe('export archive: requestExportArchive', () => {
  it('derives one archive job per export, distinct from the export job and from other exports', () => {
    assert.equal(exportArchiveJobId(EXPORT_V1), exportArchiveJobId(EXPORT_V1));
    assert.notEqual(exportArchiveJobId(EXPORT_V1), EXPORT_V1);
    assert.notEqual(exportArchiveJobId(EXPORT_V1), exportArchiveJobId(EXPORT_V2));
    assert.equal(buildExportArchiveJobId('abc'), 'exportarchive__abc');
    assert.deepEqual(EXPORT_ARCHIVE_JOB_OPTIONS, { attempts: 8, backoff: { type: 'exponential', delay: 30_000 } });
  });

  it('records a queued archive job and queues the media worker under the derived job ID', async () => {
    const { db, inserts, updates } = fakeDb([[archiveRow('queued')]], [], true);
    const { queues, enqueued } = recordingQueue();
    const status = await requestExportArchive({ db, queues }, { workspaceId: WID, exportJobId: EXPORT_V1 });

    assert.equal(status.state, 'queued');
    assert.equal(updates.length, 0);
    assert.equal(inserts.length, 1);
    const inserted = inserts[0] as Record<string, unknown>;
    assert.equal(inserted.id, exportArchiveJobId(EXPORT_V1));
    assert.equal(inserted.kind, 'media_ingest');
    // Project pages list a project's queued media_ingest jobs as pending imports; the save must not appear there.
    assert.equal(inserted.projectId, null);
    assert.deepEqual(inserted.inputPayload, { exportJobId: EXPORT_V1 });
    assert.deepEqual(enqueued, [{
      name: 'export_archive',
      payload: { jobId: exportArchiveJobId(EXPORT_V1), workspaceId: WID, exportJobId: EXPORT_V1 },
    }]);
  });

  it('reports a completed save without queueing it again', async () => {
    const { db, updates } = fakeDb([
      [archiveRow('completed', { resultJson: { assetId: 'asset-1', versionId: 'version-1' } })],
      [{ id: 'version-1' }],
    ]);
    const { queues, enqueued } = recordingQueue();
    const status = await requestExportArchive({ db, queues }, { workspaceId: WID, exportJobId: EXPORT_V1 });

    assert.deepEqual({ state: status.state, assetId: status.assetId, versionId: status.versionId }, {
      state: 'completed',
      assetId: 'asset-1',
      versionId: 'version-1',
    });
    assert.equal(enqueued.length, 0);
    assert.equal(updates.length, 0);
  });

  it('saves again when the saved asset version was deleted from the library', async () => {
    const { db, updates } = fakeDb(
      [[archiveRow('completed', { resultJson: { assetId: 'asset-1', versionId: 'version-1' } })], []],
      [archiveRow('queued')],
    );
    const { queues, enqueued } = recordingQueue();
    const status = await requestExportArchive({ db, queues }, { workspaceId: WID, exportJobId: EXPORT_V1 });

    assert.equal(status.state, 'queued');
    assert.equal((updates[0] as Record<string, unknown>).resultJson, null);
    // A new save generation gives the save new library IDs (see handleExportArchiveJob).
    assert.deepEqual((updates[0] as Record<string, unknown>).inputPayload, { exportJobId: EXPORT_V1, saveGeneration: 1 });
    assert.equal(enqueued.length, 1);
  });

  it('queues an existing unfinished save again and marks the new request without changing its state', async () => {
    const touched = { ...archiveRow('running'), updatedAt: new Date() };
    const { db, updates } = fakeDb([[archiveRow('running')]], [touched]);
    const { queues, enqueued } = recordingQueue();
    const status = await requestExportArchive({ db, queues }, { workspaceId: WID, exportJobId: EXPORT_V1 });

    assert.equal(status.state, 'running');
    assert.deepEqual(Object.keys(updates[0] as object), ['updatedAt']);
    assert.equal(status.updatedAt, touched.updatedAt.getTime());
    assert.equal(enqueued.length, 1);
  });

  it('reports the stored state when a concurrent request reset the failed save first', async () => {
    const { db } = fakeDb([[archiveRow('failed')], [archiveRow('running')]], []);
    const { queues } = recordingQueue();
    const status = await requestExportArchive({ db, queues }, { workspaceId: WID, exportJobId: EXPORT_V1 });
    assert.equal(status.state, 'running');
  });

  it('reports the stored state without re-queueing a permanent ASSET_TOO_LARGE failure', async () => {
    const oversized = archiveRow('failed', { errorCode: 'ASSET_TOO_LARGE', errorMessage: 'exceeds 500 MB' });
    const { db, updates } = fakeDb([[oversized]]);
    const { queues, enqueued } = recordingQueue();
    const status = await requestExportArchive({ db, queues }, { workspaceId: WID, exportJobId: EXPORT_V1 });

    assert.equal(status.state, 'failed');
    assert.equal(status.errorCode, 'ASSET_TOO_LARGE');
    assert.equal(updates.length, 0);
    assert.equal(enqueued.length, 0);
  });

  it('resets a failed save to queued, clears the error and queues it again', async () => {
    const failed = archiveRow('failed', { errorCode: 'STORAGE_ERROR', errorMessage: 'boom' });
    const { db, updates } = fakeDb([[failed]], [archiveRow('queued')]);
    const { queues, enqueued } = recordingQueue();
    const status = await requestExportArchive({ db, queues }, { workspaceId: WID, exportJobId: EXPORT_V1 });

    assert.equal(status.state, 'queued');
    assert.equal(status.errorCode, undefined);
    const reset = updates[0] as Record<string, unknown>;
    assert.equal(reset.state, 'queued');
    assert.equal(reset.errorCode, null);
    assert.equal(reset.errorMessage, null);
    assert.equal(enqueued.length, 1);
  });

  it('treats a completed save whose asset version was deleted as never saved', async () => {
    const saved = (exportJobId: string, versionId: string) => ({
      ...archiveRow('completed', { resultJson: { assetId: 'a', versionId } }),
      id: exportArchiveJobId(exportJobId),
    });
    const { db } = fakeDb([[saved(EXPORT_V1, 'kept'), saved(EXPORT_V2, 'deleted')], [{ id: 'kept' }]]);
    const statuses = await loadExportArchives(db, WID, [EXPORT_V1, EXPORT_V2]);
    assert.equal(statuses.get(EXPORT_V1)?.versionId, 'kept');
    assert.equal(statuses.has(EXPORT_V2), false);
  });

  it('counts a saved version only while its asset is out of the Trash', async () => {
    const savedRow = { ...archiveRow('completed', { resultJson: { assetId: 'a', versionId: 'trashed' } }), id: exportArchiveJobId(EXPORT_V1) };
    const { db, selectConditions } = fakeDb([[savedRow], []]);
    const statuses = await loadExportArchives(db, WID, [EXPORT_V1]);
    assert.equal(statuses.has(EXPORT_V1), false);

    // The version lookup joins its asset and requires it not to be trashed.
    const dialect = new PgDialect();
    const [, joinOn, versionWhere] = selectConditions.map((condition) => dialect.sqlToQuery(condition));
    assert.match(joinOn.sql, /"assets"\."id" = "asset_versions"\."asset_id"/);
    assert.match(versionWhere.sql, /"assets"\."trashed" = \$(\d+)/);
    const index = Number(/"assets"\."trashed" = \$(\d+)/.exec(versionWhere.sql)?.[1]) - 1;
    assert.equal(versionWhere.params[index], false);
  });

  it('maps archive rows back to their exports and omits exports never saved', async () => {
    const v2Archive = { ...archiveRow('failed', { errorCode: 'ASSET_TOO_LARGE' }), id: exportArchiveJobId(EXPORT_V2) };
    const { db } = fakeDb([[v2Archive]]);
    const statuses = await loadExportArchives(db, WID, [EXPORT_V1, EXPORT_V2]);

    assert.equal(statuses.has(EXPORT_V1), false);
    assert.deepEqual(statuses.get(EXPORT_V2), {
      state: 'failed',
      errorCode: 'ASSET_TOO_LARGE',
      updatedAt: new Date('2026-12-10T00:00:00Z').getTime(),
    });
  });
});

describe('export archive: POST /exports/:jobId/archive', () => {
  function appFor(auth: AuthContext) {
    const calls: string[] = [];
    const exportService = {
      archiveExport: async (_ctx: AuthContext, jobId: string) => {
        calls.push(jobId);
        return { id: jobId, archive: { state: 'queued', updatedAt: 1 } };
      },
    } as unknown as ExportService;
    return { app: createExportRoutes({ exportService, getAuth: () => auth }), calls };
  }
  const auth = (overrides: Partial<AuthContext> = {}): AuthContext => ({
    workspaceId: WID,
    userId: UID,
    role: 'editor',
    scopes: [...DEFAULT_PAT_SCOPES],
    authMode: 'dev',
    authMethod: 'dev_bypass',
    ...overrides,
  });

  it('queues the save for a workspace editor', async () => {
    const { app, calls } = appFor(auth());
    const res = await app.request(`http://localhost/exports/${EXPORT_V1}/archive`, { method: 'POST' });
    assert.equal(res.status, 202);
    assert.deepEqual(await res.json(), {
      jobId: EXPORT_V1,
      archive: { state: 'queued', updatedAt: 1 },
      job: { id: EXPORT_V1, archive: { state: 'queued', updatedAt: 1 } },
    });
    assert.deepEqual(calls, [EXPORT_V1]);
  });

  it('rejects a viewer and a token without assets:write before saving anything', async () => {
    for (const ctx of [
      auth({ role: 'viewer' }),
      auth({ scopes: DEFAULT_PAT_SCOPES.filter((scope) => scope !== 'assets:write') }),
    ]) {
      const { app, calls } = appFor(ctx);
      const res = await app.request(`http://localhost/exports/${EXPORT_V1}/archive`, { method: 'POST' });
      assert.equal(res.status, 403);
      assert.equal(calls.length, 0);
    }
  });
});
