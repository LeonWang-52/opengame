import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ShelfError } from '@powerformer-internal/shelf-sdk';
import { readRecordedShelfFile, type ShelfClient } from '../../gateway/cloud/shelf/client.ts';
import { isCloudError } from '../../src/contracts/errors.ts';
import type { Database } from '../../src/db/client.ts';
import { ShelfLibraryFileStore } from '../../src/services/shelf-asset-store.ts';

type ReadInput = { projectId: string; path: string; revision?: string; range?: string };

/**
 * A Shelf stand-in with one file at the latest revision `head`. Revisions in `pruned` are gone, as after Shelf's
 * revision GC; any other revision reads the same bytes.
 */
function fakeShelf(options: { body: Uint8Array; etag: string; head?: string; pruned?: string[]; headFailure?: ShelfError }) {
  const head = options.head ?? 'r-200';
  const reads: ReadInput[] = [];
  const client = {
    async read(input: ReadInput) {
      reads.push(input);
      if (input.revision && options.pruned?.includes(input.revision)) throw new ShelfError('not_found', 'revision not found', { status: 404 });
      if (!input.revision && options.headFailure) throw options.headFailure;
      const match = /^bytes=(\d+)-(\d+)$/.exec(input.range ?? '');
      const body = match ? options.body.subarray(Number(match[1]), Number(match[2]) + 1) : options.body;
      return { status: 'ok', body, revision: input.revision ?? head, etag: options.etag };
    },
  } as unknown as ShelfClient;
  return { client, reads };
}

const bytes = new TextEncoder().encode('red triangle');
const recorded = { projectId: 'p-attachments', path: 'uploads/red_triangle.png', revision: 'r-12', etag: '"sha256:aa"' };

describe('reading a file at the revision it was recorded at (OPEND-6655)', () => {
  it('reads the recorded revision while Shelf still has it', async () => {
    const shelf = fakeShelf({ body: bytes, etag: recorded.etag });
    const result = await readRecordedShelfFile(shelf.client, recorded);
    assert.equal(result.status === 'ok' && result.revision, 'r-12');
    assert.deepEqual(shelf.reads.map(read => read.revision), ['r-12']);
  });

  it('reads the latest revision when the recorded one was pruned and the file is unchanged', async () => {
    const shelf = fakeShelf({ body: bytes, etag: recorded.etag, pruned: ['r-12'] });
    const result = await readRecordedShelfFile(shelf.client, recorded, 'bytes=0-2');
    assert.equal(result.status, 'ok');
    assert.equal(result.status === 'ok' && result.revision, 'r-200');
    assert.deepEqual(result.status === 'ok' && [...result.body], [...bytes.subarray(0, 3)]);
    assert.deepEqual(shelf.reads.map(read => [read.revision, read.range]), [['r-12', 'bytes=0-2'], [undefined, 'bytes=0-2']]);
  });

  it('keeps the not-found error when the file changed since, or when no etag was recorded', async () => {
    const changed = fakeShelf({ body: bytes, etag: '"sha256:bb"', pruned: ['r-12'] });
    await assert.rejects(readRecordedShelfFile(changed.client, recorded), (error: unknown) => error instanceof ShelfError && error.code === 'not_found');
    const unknown = fakeShelf({ body: bytes, etag: recorded.etag, pruned: ['r-12'] });
    await assert.rejects(readRecordedShelfFile(unknown.client, { ...recorded, etag: undefined }), (error: unknown) => error instanceof ShelfError && error.code === 'not_found');
    assert.equal(unknown.reads.length, 1, 'without an etag the latest revision is not read at all');
  });

  it('keeps not-found for a file deleted since, and reports Shelf being unavailable as it is', async () => {
    const deleted = fakeShelf({ body: bytes, etag: recorded.etag, pruned: ['r-12'], headFailure: new ShelfError('not_found', 'No such file', { status: 404 }) });
    await assert.rejects(readRecordedShelfFile(deleted.client, recorded), (error: unknown) => error instanceof ShelfError && error.message === 'revision not found');
    const down = fakeShelf({ body: bytes, etag: recorded.etag, pruned: ['r-12'], headFailure: new ShelfError('unavailable', 'Shelf is down', { status: 503 }) });
    await assert.rejects(readRecordedShelfFile(down.client, recorded), (error: unknown) => error instanceof ShelfError && error.code === 'unavailable');
  });
});

describe('library file reads after Shelf pruned the recorded revision (OPEND-6655)', () => {
  const store = (client: ShelfClient) => new ShelfLibraryFileStore({ db: {} as Database, client: () => client });
  const collect = async (pieces: AsyncIterable<Uint8Array>) => {
    const parts: Uint8Array[] = [];
    for await (const piece of pieces) parts.push(piece);
    return Buffer.concat(parts);
  };

  it('serves the unchanged file and reads every later piece at the revision the first one fell back to', async () => {
    const body = new Uint8Array(9 * 1024 * 1024).map((_, index) => index % 251);
    const shelf = fakeShelf({ body, etag: recorded.etag, pruned: ['r-12'] });
    const read = await collect(store(shelf.client).read({ ...recorded, size: body.byteLength }));
    assert.ok(read.equals(body), 'the whole file is served');
    assert.deepEqual(shelf.reads.map(entry => entry.revision), ['r-12', undefined, 'r-200'], 'the second piece is pinned to the revision read');
  });

  it('still answers 404 file_gone when the file at the latest revision is a different one', async () => {
    const shelf = fakeShelf({ body: bytes, etag: '"sha256:bb"', pruned: ['r-12'] });
    await assert.rejects(collect(store(shelf.client).read({ ...recorded, size: bytes.byteLength })), (error: unknown) =>
      isCloudError(error) && error.status === 404 && error.code === 'ASSET_VERSION_UNAVAILABLE');
  });
});

describe('streaming library file writes to Shelf via CAS (OPEND-6767)', () => {
  function fakeDb(projectId: string): Database {
    return {
      select() {
        return {
          from() {
            return {
              where() {
                return {
                  async limit() {
                    return [{ projectId }];
                  },
                };
              },
            };
          },
        };
      },
    } as unknown as Database;
  }

  async function readWebStream(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
    const chunks: Uint8Array[] = [];
    const reader = stream.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks);
  }

  it('streams the file with uploadBlob(ReadableStream) and commits via wirePuts when blob is absent', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'shelf-putfile-'));
    try {
      const payload = Buffer.from('streamed-mp4-bytes-for-shelf-cas');
      const sha256 = createHash('sha256').update(payload).digest('hex');
      const filePath = path.join(dir, 'export.mp4');
      await writeFile(filePath, payload);

      const headCalls: string[] = [];
      const uploaded: Array<{ sha256: string; bytes: Buffer; contentType?: string; wasStream: boolean }> = [];
      const commits: Array<Record<string, unknown>> = [];
      const client = {
        async headBlob(input: { sha256: string }) {
          headCalls.push(input.sha256);
          return false;
        },
        async uploadBlob(input: { sha256: string; body: Uint8Array | string | ReadableStream<Uint8Array>; contentType?: string }) {
          const wasStream = input.body instanceof ReadableStream;
          assert.ok(wasStream, 'uploadBlob should receive a ReadableStream instead of a buffered Uint8Array');
          const streamedBytes = await readWebStream(input.body as ReadableStream<Uint8Array>);
          uploaded.push({ sha256: input.sha256, bytes: streamedBytes, contentType: input.contentType, wasStream });
          return { sha256: input.sha256, size: streamedBytes.byteLength };
        },
        async commit(input: Record<string, unknown>) {
          commits.push(input);
          return {
            revision: 'r-stream-1',
            files: [{ path: 'asset-1/ver-1/media.mp4', etag: '"sha256:stream"', size: payload.byteLength }],
          };
        },
      } as unknown as ShelfClient;

      const store = new ShelfLibraryFileStore({ db: fakeDb('p-lib'), client: () => client });
      const location = await store.putFile({
        workspaceId: 'ws-1',
        assetId: 'asset-1',
        versionId: 'ver-1',
        filename: 'media.mp4',
        filePath,
        sha256,
        sizeBytes: payload.byteLength,
        contentType: 'video/mp4',
      });

      assert.deepEqual(headCalls, [sha256]);
      assert.equal(uploaded.length, 1);
      assert.equal(uploaded[0]?.sha256, sha256);
      assert.equal(uploaded[0]?.contentType, 'video/mp4');
      assert.ok(uploaded[0]?.bytes.equals(payload));
      assert.equal(commits.length, 1);
      assert.deepEqual(commits[0], {
        projectId: 'p-lib',
        requestId: 'og-library-put:ver-1',
        wirePuts: [{ path: 'asset-1/ver-1/media.mp4', blobSha256: sha256, contentType: 'video/mp4' }],
      });
      assert.deepEqual(location, {
        projectId: 'p-lib',
        path: 'asset-1/ver-1/media.mp4',
        revision: 'r-stream-1',
        etag: '"sha256:stream"',
        size: payload.byteLength,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('skips uploadBlob when headBlob reports the CAS blob already exists', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'shelf-putfile-hit-'));
    try {
      const payload = Buffer.from('already-in-cas');
      const sha256 = createHash('sha256').update(payload).digest('hex');
      const filePath = path.join(dir, 'export.mp4');
      await writeFile(filePath, payload);

      let uploadCalls = 0;
      const commits: Array<Record<string, unknown>> = [];
      const client = {
        async headBlob() {
          return true;
        },
        async uploadBlob() {
          uploadCalls += 1;
          throw new Error('uploadBlob should not be called on CAS hit');
        },
        async commit(input: Record<string, unknown>) {
          commits.push(input);
          return {
            revision: 'r-stream-2',
            files: [{ path: 'asset-2/ver-2/media.mp4', etag: '"sha256:hit"', size: payload.byteLength }],
          };
        },
      } as unknown as ShelfClient;

      const store = new ShelfLibraryFileStore({ db: fakeDb('p-lib'), client: () => client });
      const location = await store.putFile({
        workspaceId: 'ws-1',
        assetId: 'asset-2',
        versionId: 'ver-2',
        filename: 'media.mp4',
        filePath,
        sha256,
        sizeBytes: payload.byteLength,
        contentType: 'video/mp4',
      });

      assert.equal(uploadCalls, 0);
      assert.equal(commits.length, 1);
      assert.equal(location.revision, 'r-stream-2');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('wraps uploadBlob failures as 503 STORAGE_ERROR', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'shelf-putfile-err-'));
    try {
      const payload = Buffer.from('fail-upload');
      const sha256 = createHash('sha256').update(payload).digest('hex');
      const filePath = path.join(dir, 'export.mp4');
      await writeFile(filePath, payload);

      const client = {
        async headBlob() {
          return false;
        },
        async uploadBlob() {
          throw new ShelfError('unavailable', 'Shelf blob store unavailable', { status: 503 });
        },
        async commit() {
          throw new Error('commit should not be called when uploadBlob fails');
        },
      } as unknown as ShelfClient;

      const store = new ShelfLibraryFileStore({ db: fakeDb('p-lib'), client: () => client });
      await assert.rejects(
        store.putFile({
          workspaceId: 'ws-1',
          assetId: 'asset-3',
          versionId: 'ver-3',
          filename: 'media.mp4',
          filePath,
          sha256,
          sizeBytes: payload.byteLength,
          contentType: 'video/mp4',
        }),
        (error: unknown) => isCloudError(error) && error.status === 503 && error.code === 'STORAGE_ERROR',
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
