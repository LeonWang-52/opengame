import assert from 'node:assert/strict';
import { createServer, type IncomingMessage } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { zip } from '../scripts/zip.mjs';
import { closeHtmlCommunityFor, htmlCommunityHttp } from '../gateway/html-community.ts';
import { WebPublishService } from '../gateway/web-publish.ts';

function readJsonBody(req: IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      resolve(text ? JSON.parse(text) : {});
    });
    req.on('error', reject);
  });
}

function createMockWebPublishService(dir: string): WebPublishService {
  const catalogByProject = new Map<string, { schemaVersion: 1; revision: number; files: Array<Record<string, unknown>> }>();
  let versionCounter = 0;
  const mockAccount = {
    async readLocalSessionState() { return { signedIn: true, identity: 'http-e2e@openmotion.dev' }; },
    async isSignedIn() { return true; },
    async listWorkspaces() {
      return [{
        workspaceId: 'ws_http_1',
        workspaceName: 'HTTP E2E Workspace',
        workspaceType: 'personal' as const,
        workspaceMemberId: 'member_http_1',
        role: 'owner',
        isDefault: true,
        memberStatus: 'active',
        lifecycleState: 'active',
      }];
    },
    async runWithEnv(args: string[]) {
      const cmd = args.slice(0, 2).join(' ');
      if (cmd === 'team-projects ensure-private') return JSON.stringify({ projectId: args[2], ok: true });
      if (cmd === 'team-projects register-resource') return JSON.stringify({ ok: true });
      if (cmd === 'team-projects get') {
        const projectId = args[2];
        const state = catalogByProject.get(projectId) ?? { schemaVersion: 1 as const, revision: 0, files: [] };
        return JSON.stringify({
          projectId,
          workspaceId: 'ws_http_1',
          ownerMemberId: 'member_http_1',
          resourceId: `root-${projectId}`,
          metadata: state.revision > 0 || state.files.length > 0 ? { _commentFiles: state } : {},
        });
      }
      if (cmd === 'team-projects upsert') {
        const projectId = args[2];
        const metaIdx = args.indexOf('--metadata-json');
        const payload = JSON.parse(args[metaIdx + 1]) as {
          _commentFiles?: { resourceId: string; versionId: string; files: Array<Record<string, unknown>> };
        };
        const current = catalogByProject.get(projectId) ?? { schemaVersion: 1 as const, revision: 0, files: [] };
        if (payload._commentFiles) {
          catalogByProject.set(projectId, {
            schemaVersion: 1,
            revision: current.revision + 1,
            files: payload._commentFiles.files.map(item => ({
              ...item,
              resourceId: payload._commentFiles!.resourceId,
              versionId: payload._commentFiles!.versionId,
            })),
          });
        }
        return JSON.stringify({ projectId, ok: true });
      }
      if (cmd === 'resource push') {
        versionCounter += 1;
        return JSON.stringify({ id: `ver_${versionCounter}` });
      }
      if (cmd === 'share publish') {
        const projectId = args[args.indexOf('--project-id') + 1];
        const slug = args[args.indexOf('--slug') + 1];
        const versionId = args[args.indexOf('--version-id') + 1];
        return JSON.stringify({
          status: 'published',
          slug,
          version: versionCounter,
          publishedAt: Date.now() + versionCounter,
          snapshot: { versionId },
          url: `https://open-design.app/artifact/${projectId}/${slug}`,
        });
      }
      if (cmd === 'share stop') return JSON.stringify({ status: 'stopped', slug: args[2] });
      if (cmd === 'share get') return JSON.stringify({ status: 'published' });
      throw new Error(`Unexpected mock account command: ${args.join(' ')}`);
    },
  };
  return new WebPublishService(dir, mockAccount);
}

test('HTML Community HTTP router supports end-to-end feed, upload-deploy, preview sandbox, moderation, interactions, follows, and profile lifecycle', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'html-comm-http-'));
  const webPublishService = createMockWebPublishService(dir);

  const server = createServer(async (req, res) => {
    const origin = `http://127.0.0.1:${(server.address() as any).port}`;
    const url = new URL(req.url || '/', origin);
    const handled = await htmlCommunityHttp(req, res, url, dir, origin, readJsonBody, {
      webPublishService,
      accountSummary: async () => ({
        state: 'signed-in',
        user: { name: 'HTTP E2E Tester', email: 'http-e2e@openmotion.dev' },
        plan: 'pro',
      }) as any,
    });
    if (!handled) {
      res.writeHead(404).end('Not Found');
    }
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    closeHtmlCommunityFor(dir);
    await rm(dir, { recursive: true, force: true });
  });

  // 1. Seeded feed
  const feedRes = await fetch(`${baseUrl}/api/html-community/feed?sort=for_you&limit=24`);
  assert.equal(feedRes.status, 200);
  const feedJson = await feedRes.json() as any;
  assert.ok(Array.isArray(feedJson.items) && feedJson.items.length > 0);
  assert.ok(feedJson.categoryCounts.all > 0);
  assert.ok(feedJson.hotItems7d.length > 0);
  assert.ok(feedJson.hotTopics.length > 0);

  // 2. Upload-deploy ZIP bundle with submitToCommunity=true
  const validZip = zip([
    { name: 'bundle/index.html', data: Buffer.from('<!doctype html><title>HTTP ZIP Widget</title><h1>Widget</h1><script src="./app.js"></script>') },
    { name: 'bundle/app.js', data: Buffer.from('console.log("loaded");') },
  ]);
  const uploadRes = await fetch(`${baseUrl}/api/html-community/upload-deploy`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      zipBase64: validZip.toString('base64'),
      description: 'Interactive widget uploaded over HTTP',
      category: 'tools-dashboards',
      tags: ['widget', 'http-e2e'],
      submitToCommunity: true,
      allowRemix: true,
    }),
  });
  assert.equal(uploadRes.status, 200);
  const uploaded = await uploadRes.json() as any;
  assert.equal(uploaded.item.title, 'HTTP ZIP Widget');
  assert.equal(uploaded.item.moderationStatus, 'pending');
  assert.match(uploaded.item.shareUrl, /^https:\/\/open-design\.app\/artifact\//);
  const subId = uploaded.item.id as string;

  // Verify staged preview endpoint & security headers
  const previewPath = uploaded.item.previewUrl.replace(/^\/motion-api/, '/api');
  const previewRes = await fetch(`${baseUrl}${previewPath}`);
  assert.equal(previewRes.status, 200);
  assert.match(previewRes.headers.get('content-type') ?? '', /text\/html/);
  assert.match(previewRes.headers.get('content-security-policy') ?? '', /^sandbox allow-scripts/);
  assert.equal(previewRes.headers.get('x-content-type-options'), 'nosniff');

  // Verify path traversal is blocked
  const traversalRes = await fetch(`${baseUrl}/api/html-community/preview/${uploaded.item.uploadId}/..%2F..%2Fetc%2Fpasswd`);
  assert.equal(traversalRes.status, 404);

  // Verify Zip Slip rejection over HTTP
  const evilZip = zip([{ name: '../../evil.html', data: Buffer.from('<script>alert(1)</script>') }]);
  const evilRes = await fetch(`${baseUrl}/api/html-community/upload-deploy`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ zipBase64: evilZip.toString('base64') }),
  });
  assert.equal(evilRes.status, 400);

  // 3. Pending submission is hidden from public feed until approved
  const hiddenFeed = await (await fetch(`${baseUrl}/api/html-community/feed?sort=latest&q=HTTP%20ZIP%20Widget`)).json() as any;
  assert.equal(hiddenFeed.items.length, 0);

  const queueRes = await (await fetch(`${baseUrl}/api/html-community/moderation/queue?status=pending`)).json() as any;
  assert.ok(queueRes.items.some((i: any) => i.id === subId));

  const reviewRes = await fetch(`${baseUrl}/api/html-community/moderation/${encodeURIComponent(subId)}/review`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ decision: 'approve' }),
  });
  assert.equal(reviewRes.status, 200);
  const reviewed = await reviewRes.json() as any;
  assert.equal(reviewed.submission.moderationStatus, 'approved');

  const visibleFeed = await (await fetch(`${baseUrl}/api/html-community/feed?sort=latest&q=HTTP%20ZIP%20Widget`)).json() as any;
  assert.equal(visibleFeed.items.length, 1);
  assert.equal(visibleFeed.items[0].id, subId);

  // 4. Interactions, 1-level comments, follows, and negative feedback
  await fetch(`${baseUrl}/api/html-community/items/${encodeURIComponent(subId)}/interact`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'like', on: true }),
  });
  await fetch(`${baseUrl}/api/html-community/items/${encodeURIComponent(subId)}/interact`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'bookmark', on: true }),
  });
  const rootCmt = await (await fetch(`${baseUrl}/api/html-community/items/${encodeURIComponent(subId)}/comments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ body: 'HTTP E2E root comment' }),
  })).json() as any;
  const replyCmt = await (await fetch(`${baseUrl}/api/html-community/items/${encodeURIComponent(subId)}/comments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ body: 'HTTP E2E reply', parentId: rootCmt.comment.id }),
  })).json() as any;
  assert.equal(replyCmt.comment.parentId, rootCmt.comment.id);
  assert.equal(replyCmt.comments.length, 2);

  await fetch(`${baseUrl}/api/html-community/follows`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ category: 'tools-dashboards', on: true }),
  });

  // 5. Profile snapshot, edit, withdraw, re-submit, and delete
  const editProfile = await (await fetch(`${baseUrl}/api/html-community/profile`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ displayName: 'HTTP Tester', bio: 'Verified HTTP workflow' }),
  })).json() as any;
  assert.equal(editProfile.profile.displayName, 'HTTP Tester');

  const profileSnap = await (await fetch(`${baseUrl}/api/html-community/profile`)).json() as any;
  assert.equal(profileSnap.account.signedIn, true);
  assert.ok(profileSnap.publications.some((p: any) => p.id === subId));
  assert.ok(profileSnap.savedItems.some((p: any) => p.id === subId));
  assert.ok(profileSnap.likedItems.some((p: any) => p.id === subId));

  const withdrawRes = await (await fetch(`${baseUrl}/api/html-community/submissions/${encodeURIComponent(subId)}/withdraw`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  })).json() as any;
  assert.equal(withdrawRes.submission.visibility, 'unlisted');

  // Re-submit existing publication -> back to pending
  const resubmitRes = await (await fetch(`${baseUrl}/api/html-community/submissions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ submissionId: subId, category: 'tools-dashboards' }),
  })).json() as any;
  assert.equal(resubmitRes.submission.moderationStatus, 'pending');

  // Negative feedback removes seeded item from For You feed; resetRecommendations clears it
  const firstSeededId = feedJson.items[0].id as string;
  await fetch(`${baseUrl}/api/html-community/items/${encodeURIComponent(firstSeededId)}/interact`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'not_interested' }),
  });
  const mutedFeed = await (await fetch(`${baseUrl}/api/html-community/feed?sort=for_you&limit=60`)).json() as any;
  assert.equal(mutedFeed.items.some((i: any) => i.id === firstSeededId), false);

  await fetch(`${baseUrl}/api/html-community/follows`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ resetRecommendations: true }),
  });
  const followingFeed = await (await fetch(`${baseUrl}/api/html-community/feed?sort=following&limit=20`)).json() as any;
  assert.ok(followingFeed.items.length > 0 && followingFeed.items.every((i: any) => i.category === 'tools-dashboards'));

  // In-place update over HTTP preserves id & live shareUrl while bumping version
  const updatedRes = await fetch(`${baseUrl}/api/html-community/upload-deploy`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      updateSubmissionId: subId,
      htmlContent: '<main><h1>Updated Widget v2</h1></main>',
      title: 'HTTP ZIP Widget v2',
      submitToCommunity: false,
    }),
  });
  assert.equal(updatedRes.status, 200);
  const updatedJson = await updatedRes.json() as any;
  assert.equal(updatedJson.item.id, subId);
  assert.equal(updatedJson.item.shareUrl, uploaded.item.shareUrl);
  assert.equal(updatedJson.item.webPublish.version, 2);
  assert.equal(updatedJson.item.title, 'HTTP ZIP Widget v2');

  const delRes = await fetch(`${baseUrl}/api/html-community/submissions/${encodeURIComponent(subId)}`, {
    method: 'DELETE',
  });
  assert.equal(delRes.status, 200);
});
