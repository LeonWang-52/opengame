import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { designProjectsFor } from '../design-projects.ts';
import { zip } from '../scripts/zip.mjs';
import { HtmlCommunityError, HtmlCommunityService } from '../gateway/html-community.ts';
import { clearSeededHtmlCommunityCatalogCache, loadSeededHtmlCommunityCatalog } from '../gateway/html-community-catalog.ts';
import { WebPublishService } from '../gateway/web-publish.ts';

function createMockWebPublishService(dir: string, signedIn = true): WebPublishService {
  const catalogByProject = new Map<string, { schemaVersion: 1; revision: number; files: Array<Record<string, unknown>> }>();
  let versionCounter = 0;
  const mockAccount = {
    async readLocalSessionState() {
      return signedIn
        ? { signedIn: true, identity: 'html-creator@openmotion.dev' }
        : { signedIn: false, identity: null };
    },
    async isSignedIn() { return signedIn; },
    async listWorkspaces() {
      if (!signedIn) return [];
      return [{
        workspaceId: 'ws_html_1',
        workspaceName: 'HTML Studio Workspace',
        workspaceType: 'personal' as const,
        workspaceMemberId: 'member_html_1',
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
          workspaceId: 'ws_html_1',
          ownerMemberId: 'member_html_1',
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

test('HtmlCommunityService seeds rich multi-category HTML catalog', async t => {
  clearSeededHtmlCommunityCatalogCache();
  const seeded = await loadSeededHtmlCommunityCatalog();
  assert.ok(seeded.length >= 12);
  for (const entry of seeded) {
    assert.ok(entry.previewUrl && entry.previewUrl.trim().length > 0, `Expected non-empty previewUrl for ${entry.id}`);
    assert.equal(/\.json(?:[?#]|$)/i.test(entry.previewUrl), false, `Unexpected .json previewUrl for ${entry.id}`);
  }
  assert.equal(seeded.some(i => i.id === 'curated-uno-com-escada'), false);
  assert.equal(seeded.some(i => i.id === 'curated-saltline'), false);
  assert.equal(seeded.some(i => i.id === 'curated-starry-nightrider'), false);

  const dir = await mkdtemp(path.join(os.tmpdir(), 'html-comm-seed-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const service = new HtmlCommunityService(dir, {
    webPublishService: createMockWebPublishService(dir),
  });
  const feed = await service.feed({ limit: 40 });
  assert.ok(feed.items.length >= 12, `Expected rich seeded feed, got ${feed.items.length}`);
  assert.ok((feed.categoryCounts.games ?? 0) > 0);
  assert.ok(feed.hotItems7d.length > 0);
  assert.ok(feed.hotItems30d.length >= feed.hotItems7d.length);
  assert.ok(feed.hotTopics.length > 0);
});

test('stageHtmlUpload validates ZIP extraction, multi-file bundles, and rejects Zip Slip', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'html-comm-zip-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const service = new HtmlCommunityService(dir, {
    webPublishService: createMockWebPublishService(dir),
  });

  const validZip = zip([
    {
      name: 'my-bundle/index.html',
      data: Buffer.from('<!doctype html><title>Bundle Demo</title><h1>Hi</h1><script src="./app.js"></script>'),
    },
    { name: 'my-bundle/app.js', data: Buffer.from('console.log("ok");') },
    { name: 'my-bundle/README.md', data: Buffer.from('# Unreferenced readme') },
    { name: 'my-bundle/unused.png', data: Buffer.from('unreferenced-image-bytes') },
    { name: 'my-bundle/design.psd', data: Buffer.from('8BPS-unreferenced') },
  ]);
  const stagedZip = await service.stageHtmlUpload({
    zipBase64: validZip.toString('base64'),
  });
  assert.equal(stagedZip.entryPath, 'index.html');
  assert.equal(stagedZip.fileCount, 2);
  assert.equal(stagedZip.inferredTitle, 'Bundle Demo');
  assert.equal(stagedZip.optimization?.removedFileCount, 3);
  assert.ok(await service.readStagedPreviewFile(stagedZip.uploadId, 'app.js'));
  assert.equal(await service.readStagedPreviewFile(stagedZip.uploadId, 'README.md'), null);
  assert.equal(await service.readStagedPreviewFile(stagedZip.uploadId, 'unused.png'), null);

  const multiFile = await service.stageHtmlUpload({
    files: [
      { path: 'styles/main.css', contentBase64: Buffer.from('body { margin: 0; }').toString('base64') },
      {
        path: 'deck.html',
        contentBase64: Buffer.from(
          '<!doctype html><title>Deck</title><link rel="stylesheet" href="./styles/main.css"><main>Slide</main>',
        ).toString('base64'),
      },
      { path: 'unused-notes.txt', contentBase64: Buffer.from('skip me').toString('base64') },
    ],
  });
  assert.equal(multiFile.entryPath, 'deck.html');
  assert.equal(multiFile.fileCount, 2);
  assert.equal(multiFile.optimization?.removedFileCount, 1);

  const folderDir = path.join(dir, 'local-site');
  await mkdir(path.join(folderDir, 'assets'), { recursive: true });
  await writeFile(
    path.join(folderDir, 'index.html'),
    '<!doctype html><title>Folder Site</title><script src="./assets/used.js"></script>',
  );
  await writeFile(path.join(folderDir, 'assets', 'used.js'), 'console.log("kept");');
  await writeFile(path.join(folderDir, 'assets', 'unused.bin'), Buffer.alloc(1024, 7));
  await writeFile(path.join(folderDir, 'NOTES.md'), 'unused markdown doc');

  const stagedFolder = await service.stageHtmlUpload({ sourcePath: folderDir });
  assert.equal(stagedFolder.entryPath, 'index.html');
  assert.equal(stagedFolder.fileCount, 2);
  assert.equal(stagedFolder.optimization?.removedFileCount, 2);
  assert.ok(await service.readStagedPreviewFile(stagedFolder.uploadId, 'assets/used.js'));
  assert.equal(await service.readStagedPreviewFile(stagedFolder.uploadId, 'assets/unused.bin'), null);
  assert.equal(await service.readStagedPreviewFile(stagedFolder.uploadId, 'NOTES.md'), null);

  const slipZip = zip([
    { name: '../../evil.html', data: Buffer.from('<h1>escape</h1>') },
  ]);
  await assert.rejects(
    () => service.stageHtmlUpload({ zipBase64: slipZip.toString('base64') }),
    err => err instanceof HtmlCommunityError && err.code === 'INVALID_ZIP',
  );
});

test('stageHtmlUpload silently filters unsupported files (.pdf, .docx, .pptx, .psd) across files, zipBase64, and sourcePath folders', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'html-comm-filter-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const service = new HtmlCommunityService(dir, {
    webPublishService: createMockWebPublishService(dir),
  });

  const html = Buffer.from(
    '<!doctype html><title>OpenDesign Offer</title><link rel="stylesheet" href="./style.css"><a href="./蒋淑媛-OpenDesign-Offer.pdf">Offer PDF</a><script src="./app.js"></script>',
  );
  const css = Buffer.from('body { margin: 0; }');
  const js = Buffer.from('console.log("ok");');
  const pdf = Buffer.from('%PDF-1.7 fake offer pdf');

  // 1. files[] upload with unsupported .pdf/.docx/.psd
  const filesRes = await service.stageHtmlUpload({
    files: [
      { path: '2026-11-02-OpenDesign-Offer-V4/index.html', contentBase64: html.toString('base64') },
      { path: '2026-11-02-OpenDesign-Offer-V4/style.css', contentBase64: css.toString('base64') },
      { path: '2026-11-02-OpenDesign-Offer-V4/app.js', contentBase64: js.toString('base64') },
      { path: '2026-11-02-OpenDesign-Offer-V4/蒋淑媛-OpenDesign-Offer.pdf', contentBase64: pdf.toString('base64') },
      { path: '2026-11-02-OpenDesign-Offer-V4/deck.pptx', contentBase64: Buffer.from('pptx').toString('base64') },
      { path: '2026-11-02-OpenDesign-Offer-V4/layout.psd', contentBase64: Buffer.from('8BPS').toString('base64') },
    ],
  });
  assert.equal(filesRes.entryPath, 'index.html');
  assert.equal(filesRes.fileCount, 3);
  assert.equal(filesRes.optimization?.removedFileCount, 3);
  assert.equal(await service.readStagedPreviewFile(filesRes.uploadId, '蒋淑媛-OpenDesign-Offer.pdf'), null);

  // 2. zipBase64 upload with .pdf + .docx
  const zipRes = await service.stageHtmlUpload({
    zipBase64: zip([
      { name: '2026-11-02-OpenDesign-Offer-V4/index.html', data: html },
      { name: '2026-11-02-OpenDesign-Offer-V4/style.css', data: css },
      { name: '2026-11-02-OpenDesign-Offer-V4/app.js', data: js },
      { name: '2026-11-02-OpenDesign-Offer-V4/蒋淑媛-OpenDesign-Offer.pdf', data: pdf },
      { name: '2026-11-02-OpenDesign-Offer-V4/notes.docx', data: Buffer.from('docx') },
    ]).toString('base64'),
  });
  assert.equal(zipRes.entryPath, 'index.html');
  assert.equal(zipRes.fileCount, 3);
  assert.equal(zipRes.optimization?.removedFileCount, 2);

  // 3. Local sourcePath directory with .pdf + .psd
  const folder = path.join(dir, '2026-11-02-OpenDesign-Offer-V4');
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, 'index.html'), html);
  await writeFile(path.join(folder, 'style.css'), css);
  await writeFile(path.join(folder, 'app.js'), js);
  await writeFile(path.join(folder, '蒋淑媛-OpenDesign-Offer.pdf'), pdf);
  await writeFile(path.join(folder, 'source.psd'), '8BPS');

  const dirRes = await service.stageHtmlUpload({ sourcePath: folder });
  assert.equal(dirRes.entryPath, 'index.html');
  assert.equal(dirRes.fileCount, 3);
  assert.equal(dirRes.optimization?.removedFileCount, 2);
});

test('cloud deploy + pending moderation gating + approve/reject + withdraw + profile snapshot', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'html-comm-mod-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const service = new HtmlCommunityService(dir, {
    webPublishService: createMockWebPublishService(dir, true),
  });

  const deployed = await service.deployAndMaybeSubmit({
    htmlContent: '<!doctype html><title>Quarterly KPI Explorer</title><main>Metrics</main>',
    description: 'Interactive KPI dashboard built with vanilla HTML',
    category: 'tools-dashboards',
    tags: ['kpi', 'analytics'],
    submitToCommunity: true,
    allowRemix: true,
  }, 'http://127.0.0.1:4173');

  assert.equal(deployed.item.deploymentMode, 'cloud');
  assert.match(deployed.item.shareUrl, /^https:\/\/open-design\.app\/artifact\//);
  assert.equal(deployed.item.visibility, 'public');
  assert.equal(deployed.item.moderationStatus, 'pending');

  // Pending submission MUST NOT appear in public community feed yet
  const feedPending = await service.feed({ sort: 'latest', limit: 100 });
  assert.equal(feedPending.items.some(i => i.id === deployed.item.id), false);

  // Appears in pending moderation queue and User Profile
  const pendingQueue = await service.listModerationQueue('pending');
  assert.ok(pendingQueue.items.some(i => i.id === deployed.item.id));
  const profileBefore = await service.getUserProfileSnapshot();
  assert.ok(profileBefore.publications.some(p => p.id === deployed.item.id && p.moderationStatus === 'pending'));

  // Approve -> immediately visible in public community feed
  const approved = await service.reviewModeration(deployed.item.id, { decision: 'approve' });
  assert.equal(approved.moderationStatus, 'approved');
  const feedApproved = await service.feed({ sort: 'latest', limit: 100 });
  assert.ok(feedApproved.items.some(i => i.id === deployed.item.id));

  // Withdraw -> unlisted again, share link still tracked in profile
  const withdrawn = await service.withdrawSubmission(deployed.item.id);
  assert.equal(withdrawn.visibility, 'unlisted');
  assert.equal(withdrawn.moderationStatus, 'none');
  const feedAfterWithdraw = await service.feed({ sort: 'latest', limit: 100 });
  assert.equal(feedAfterWithdraw.items.some(i => i.id === deployed.item.id), false);
});

test('local_preview fallback works when signed out and refuses fake cloud URLs', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'html-comm-local-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const service = new HtmlCommunityService(dir, {
    webPublishService: createMockWebPublishService(dir, false),
  });

  const localRes = await service.deployAndMaybeSubmit({
    htmlContent: '<!doctype html><title>Offline Sketch</title><canvas></canvas>',
    submitToCommunity: false,
    allowLocalFallback: true,
  }, 'http://127.0.0.1:4173');

  assert.equal(localRes.item.deploymentMode, 'local_preview');
  assert.equal(localRes.deployment, null);
  assert.ok(localRes.item.shareUrl.startsWith('/motion-api/html-community/preview/'));

  await assert.rejects(
    () => service.deployAndMaybeSubmit({
      htmlContent: '<!doctype html><title>Strict Cloud</title>',
      allowLocalFallback: false,
    }, 'http://127.0.0.1:4173'),
    HtmlCommunityError,
  );
});

test('interactions, 1-level comment replies, follows, and profile edits persist cleanly', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'html-comm-social-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const service = new HtmlCommunityService(dir, {
    webPublishService: createMockWebPublishService(dir, true),
  });

  const feed = await service.feed({ limit: 5 });
  const target = feed.items[0]!;
  const initialLikes = target.stats.likes;

  const liked = await service.interact(target.id, { action: 'like', on: true });
  assert.equal(liked.item.stats.likes, initialLikes + 1);
  assert.ok(liked.viewer.likedIds.includes(target.id));

  await service.interact(target.id, { action: 'reaction', reaction: 'fire', on: true });
  await service.interact(target.id, { action: 'bookmark', on: true });

  const rootCmt = await service.addComment(target.id, { body: 'Awesome interactive demo!' });
  const reply1 = await service.addComment(target.id, { body: 'Thanks!', parentId: rootCmt.comment.id });
  // Replying to a reply collapses to top-level parentId (1-level threading)
  const reply2 = await service.addComment(target.id, { body: 'Agreed', parentId: reply1.comment.id });
  assert.equal(reply1.comment.parentId, rootCmt.comment.id);
  assert.equal(reply2.comment.parentId, rootCmt.comment.id);

  await service.updateFollows({ category: 'games', on: true });
  await service.updateFollows({ topic: 'Arcade', on: true });
  await service.updateProfile({ displayName: 'Ada Lovelace', handle: 'ada_html', bio: 'Building HTML micro-apps' });

  const snapshot = await service.getUserProfileSnapshot();
  assert.equal(snapshot.profile.displayName, 'Ada Lovelace');
  assert.equal(snapshot.profile.handle, '@ada_html');
  assert.ok(snapshot.profile.follows.categories.includes('games'));
  assert.ok(snapshot.profile.follows.topics.includes('arcade'));
  assert.ok(snapshot.savedItems.some(i => i.id === target.id));
  assert.ok(snapshot.likedItems.some(i => i.id === target.id));
});

test('profile media uploads, cover presets, and design publication preview hydration work safely', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'html-comm-media-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const webPublishService = createMockWebPublishService(dir, true);
  const service = new HtmlCommunityService(dir, { webPublishService });

  // Cover preset persistence & URL validation
  const presetProfile = await service.updateProfile({ coverPreset: 'cosmos' });
  assert.equal(presetProfile.coverPreset, 'cosmos');

  await assert.rejects(
    () => service.updateProfile({ coverUrl: 'javascript:alert(1)' }),
    err => err instanceof HtmlCommunityError && err.code === 'INVALID_MEDIA_URL',
  );
  await assert.rejects(
    () => service.updateProfile({ coverPreset: 'invalid-preset' as any }),
    err => err instanceof HtmlCommunityError && err.code === 'INVALID_COVER_PRESET',
  );

  // Magic-byte validation rejects spoofed non-image bytes
  await assert.rejects(
    () => service.saveProfileMedia({
      kind: 'avatar',
      mime: 'image/png',
      dataBase64: Buffer.from('<svg onload=alert(1)>').toString('base64'),
    }),
    err => err instanceof HtmlCommunityError && err.code === 'UNSUPPORTED_MEDIA_TYPE',
  );

  // Valid minimal 1x1 PNG upload persists under html-community/media and is readable
  const pngBytes = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex',
  );
  const uploadedCover = await service.saveProfileMedia({
    kind: 'cover',
    mime: 'image/png',
    dataBase64: pngBytes.toString('base64'),
  });
  assert.match(uploadedCover.url, /^\/motion-api\/html-community\/media\/[a-z0-9_-]+\.png$/);
  assert.equal(uploadedCover.profile.coverUrl, uploadedCover.url);
  const filename = uploadedCover.url.split('/').pop()!;
  const readBack = await service.readProfileMediaFile(filename);
  assert.ok(readBack);
  assert.equal(readBack.mime, 'image/png');
  assert.equal(Buffer.compare(readBack.data, pngBytes), 0);

  // Design project publication hydrates local previewUrl and scenario category
  const designProj = await designProjectsFor(dir).create({
    requestId: 'req-profile-deck-1',
    scenario: 'deck',
    title: 'Growth Deck 2026',
  });
  await webPublishService.publish({
    kind: 'design',
    id: designProj.id,
    title: designProj.title,
    entryPath: designProj.entry,
    sourceRevision: designProj.revision,
    sourcePath: designProj.path,
  });

  const profileSnap = await service.getUserProfileSnapshot();
  const hydrated = profileSnap.publications.find(p => p.id === `pub-design-${designProj.id}`);
  assert.ok(hydrated, 'Expected published design item in profile snapshot');
  assert.equal(hydrated.category, 'decks-reports');
  assert.equal(hydrated.previewUrl, `/motion-api/design/raw/${designProj.id}/${designProj.entry}`);
  assert.match(hydrated.shareUrl, /^https:\/\/open-design\.app\/artifact\//);
});

test('in-place updateSubmissionId preserves shareUrl, stats, comments, bumps version, and auto-wraps fragments', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'html-comm-update-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const service = new HtmlCommunityService(dir, {
    webPublishService: createMockWebPublishService(dir, true),
  });

  // 1. Deploy an HTML fragment (auto-wrapped) and standalone SVG
  const v1 = await service.deployAndMaybeSubmit(
    {
      htmlContent: '<main><h1>Version One</h1><button>Go</button></main>',
      title: 'Live Updater Demo',
      submitToCommunity: true,
    },
    'http://127.0.0.1:4196',
  );
  assert.equal(v1.item.webPublish?.version, 1);
  assert.match(v1.item.shareUrl, /^https:\/\/open-design\.app\/artifact\//);

  const previewV1 = await service.readStagedPreviewFile(v1.item.uploadId!, 'index.html');
  assert.ok(previewV1);
  assert.match(previewV1.data.toString('utf8'), /<!doctype html>/i);
  assert.match(previewV1.data.toString('utf8'), /Version One/);

  // 2. Accumulate stats & a comment on v1
  await service.interact(v1.item.id, { action: 'view' });
  await service.interact(v1.item.id, { action: 'like', on: true });
  await service.addComment(v1.item.id, { body: 'Keep this link forever!' });

  // 3. Re-deploy onto the same live link with updateSubmissionId
  const v2 = await service.deployAndMaybeSubmit(
    {
      updateSubmissionId: v1.item.id,
      htmlContent: '<svg viewBox="0 0 60 60"><circle cx="30" cy="30" r="24" /></svg>',
      submitToCommunity: true,
    },
    'http://127.0.0.1:4196',
  );
  assert.equal(v2.item.id, v1.item.id);
  assert.equal(v2.item.shareUrl, v1.item.shareUrl);
  assert.equal(v2.item.webPublish?.version, 2);
  assert.equal(v2.item.moderationStatus, 'pending');
  assert.match(v2.notice, /v2/);

  const detail = await service.getItem(v1.item.id);
  assert.equal(detail.item.stats.views, 1);
  assert.equal(detail.item.stats.likes, 1);
  assert.equal(detail.comments.length, 1);

  const previewV2 = await service.readStagedPreviewFile(v2.item.uploadId!, 'index.html');
  assert.ok(previewV2);
  assert.match(previewV2.data.toString('utf8'), /<svg viewBox="0 0 60 60">/);

  await assert.rejects(
    () => service.deployAndMaybeSubmit({ updateSubmissionId: 'sub-missing', htmlContent: '<h1>Missing</h1>' }, 'http://127.0.0.1:4196'),
    err => err instanceof HtmlCommunityError && err.code === 'NOT_FOUND',
  );
});
