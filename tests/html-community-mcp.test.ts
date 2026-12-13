import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { zip } from '../scripts/zip.mjs';
import { closeHtmlCommunityFor } from '../gateway/html-community.ts';
import { WebPublishService } from '../gateway/web-publish.ts';
import { dispatchKernelTool } from '../kernel-dispatcher.ts';
import { Phase1Service } from '../phase1.ts';
import { evaluateKernelGates, kernelToolAnnotations } from '../shared/opendesign-kernel-tools.ts';
import { readWorkflowResource } from '../shared/workflow.ts';
import { WorkspaceStore } from '../workspace.ts';
import { approvePublishCall } from './publish-approval-fixture.ts';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));

function createMockWebPublishService(dir: string): WebPublishService {
  const catalogByProject = new Map<string, { schemaVersion: 1; revision: number; files: Array<Record<string, unknown>> }>();
  let versionCounter = 0;
  const mockAccount = {
    async readLocalSessionState() { return { signedIn: true, identity: 'mcp-html-test@openmotion.dev' }; },
    async isSignedIn() { return true; },
    async listWorkspaces() {
      return [{
        workspaceId: 'ws_mcp_1',
        workspaceName: 'MCP Workspace',
        workspaceType: 'personal' as const,
        workspaceMemberId: 'member_mcp_1',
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
          workspaceId: 'ws_mcp_1',
          ownerMemberId: 'member_mcp_1',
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

test('Kernel gates, annotations, and workflow resource include html_community surfaces cleanly', async () => {
  const gates = evaluateKernelGates();
  assert.equal(gates.ok, true, `Kernel gate violations: ${JSON.stringify(gates.violations)}`);

  const listHint = kernelToolAnnotations('opendesign_publish', { target: 'html_community', action: 'list' });
  const statusHint = kernelToolAnnotations('opendesign_publish', { target: 'html_community', action: 'status' });
  const submitHint = kernelToolAnnotations('opendesign_publish', { target: 'html_community', action: 'submit' });
  const reviewHint = kernelToolAnnotations('opendesign_publish', { target: 'html_community', action: 'review' });
  assert.equal(listHint?.readOnlyHint, true);
  assert.equal(statusHint?.readOnlyHint, true);
  assert.equal(submitHint?.readOnlyHint, false);
  assert.equal(reviewHint?.readOnlyHint, false);

  const workflow = await readWorkflowResource('opendesign://workflow/html-community/start', '/unused');
  const parsed = JSON.parse(workflow.text) as { content: string; toolSurface: string };
  assert.equal(parsed.toolSurface, 'opendesign_v2');
  assert.match(parsed.content, /opendesign_publish/);
  assert.match(parsed.content, /opendesign_catalog/);
});

test('MCP opendesign_publish supports htmlContent, zipPath, community review lifecycle, and opendesign_catalog(kind="html_community")', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'html-comm-mcp-'));
  t.after(async () => {
    await closeHtmlCommunityFor(dir);
    await rm(dir, { recursive: true, force: true });
  });

  const store = new WorkspaceStore(dir);
  const phase1 = new Phase1Service(store, repoRoot, {
    origin: () => 'http://127.0.0.1:4173',
    nativeUrl: () => undefined,
  });
  const mockWebPublishService = createMockWebPublishService(dir);

  const callPublish = (args: Record<string, unknown>) => {
    if (args.action === 'publish' || args.action === 'unpublish' || args.action === 'submit') {
      return approvePublishCall(
        params => dispatchKernelTool(phase1, 'opendesign_publish', { ...args, params }, { webPublishService: mockWebPublishService }),
        (args.params as Record<string, unknown> | undefined) ?? {},
        dir,
        'mcp-html-test@openmotion.dev',
      );
    }
    return dispatchKernelTool(phase1, 'opendesign_publish', args, { webPublishService: mockWebPublishService });
  };

  // 1. Deploy raw HTML to cloud_web without submitting yet
  const cloudDeploy: any = await callPublish({
    target: 'cloud_web',
    action: 'publish',
    requestId: 'mcp-html-1',
    params: {
      htmlContent: '<!doctype html><title>MCP Interactive Chart</title><main>Chart</main>',
      category: 'tools-dashboards',
      tags: ['chart', 'mcp'],
      publishToCommunity: false,
    },
  });
  assert.match(cloudDeploy.url, /^https:\/\/open-design\.app\/artifact\//);
  assert.equal(cloudDeploy.communitySubmission, undefined);
  const targetId = cloudDeploy.publication.targetId as string;

  // 2. Submit existing publication to HTML Community (requires moderation before public visibility)
  const submitted: any = await callPublish({
    target: 'html_community',
    action: 'submit',
    params: {
      targetKind: 'html',
      targetId,
      title: 'MCP Interactive Chart v2',
      category: 'tools-dashboards',
    },
  });
  assert.equal(submitted.submission.moderationStatus, 'pending');
  const submissionId = submitted.submission.id as string;

  const catalogPending: any = await dispatchKernelTool(phase1, 'opendesign_catalog', {
    kind: 'html_community',
    action: 'search',
    query: 'MCP Interactive Chart v2',
  });
  assert.equal(catalogPending.items.some((i: any) => i.id === submissionId), false);

  // 3. Approve in moderation queue -> visible in opendesign_catalog(kind="html_community")
  const reviewed: any = await callPublish({
    target: 'html_community',
    action: 'review',
    params: { submissionId, decision: 'feature' },
  });
  assert.equal(reviewed.moderationStatus, 'featured');

  const catalogApproved: any = await dispatchKernelTool(phase1, 'opendesign_catalog', {
    kind: 'html_community',
    action: 'search',
    query: 'MCP Interactive Chart v2',
  });
  assert.ok(catalogApproved.items.some((i: any) => i.id === submissionId));

  // 4. Verify profile list & withdraw
  const profileList: any = await callPublish({ target: 'html_community', action: 'list' });
  assert.ok(profileList.publications.some((p: any) => p.id === submissionId));

  const withdrawn: any = await callPublish({
    target: 'html_community',
    action: 'withdraw',
    params: { submissionId },
  });
  assert.equal(withdrawn.visibility, 'unlisted');
  assert.equal(withdrawn.moderationStatus, 'none');

  // 5. Deploy ZIP bundle directly via html_community(action="submit")
  const zipPath = path.join(dir, 'mcp-bundle.zip');
  await writeFile(zipPath, zip([
    { name: 'index.html', data: Buffer.from('<!doctype html><title>MCP ZIP App</title><p>Hello ZIP</p>') },
    { name: 'styles.css', data: Buffer.from('p { color: #222; }') },
  ]));
  const zipRes: any = await callPublish({
    target: 'html_community',
    action: 'submit',
    requestId: 'mcp-zip-submit-1',
    params: {
      zipPath,
      category: 'web-apps',
      publishToCommunity: true,
    },
  });
  assert.match(zipRes.url, /^https:\/\/open-design\.app\/artifact\//);
  assert.equal(zipRes.communitySubmission?.moderationStatus, 'pending');

  // 6. Remote Cloud MCP payloads: zipBase64 and inline files[] (with automatic tree-shaking of unused assets)
  const remoteZip = zip([
    { name: 'remote/index.html', data: Buffer.from('<!doctype html><title>Cloud MCP ZIP</title><script src="./main.js"></script>') },
    { name: 'remote/main.js', data: Buffer.from('console.log("cloud");') },
    { name: 'remote/unused.psd', data: Buffer.from('8BPS-unused') },
    { name: 'remote/README.md', data: Buffer.from('# skip me') },
  ]);
  const remoteZipRes: any = await callPublish({
    target: 'cloud_web',
    action: 'publish',
    requestId: 'mcp-remote-zip-1',
    params: {
      zipBase64: remoteZip.toString('base64'),
      category: 'web-apps',
      publishToCommunity: true,
    },
  });
  assert.match(remoteZipRes.url, /^https:\/\/open-design\.app\/artifact\//);
  assert.equal(remoteZipRes.publication.fileCount, 2);
  assert.equal(remoteZipRes.communitySubmission?.moderationStatus, 'pending');

  const remoteFilesRes: any = await callPublish({
    target: 'cloud_web',
    action: 'publish',
    requestId: 'mcp-remote-files-1',
    params: {
      files: [
        { path: 'index.html', contentBase64: Buffer.from('<!doctype html><title>Cloud MCP Files</title><link rel="stylesheet" href="./app.css">').toString('base64') },
        { path: 'app.css', contentBase64: Buffer.from('body { margin: 0; }').toString('base64') },
        { path: 'unused-notes.txt', contentBase64: Buffer.from('pruned').toString('base64') },
      ],
      publishToCommunity: false,
    },
  });
  assert.match(remoteFilesRes.url, /^https:\/\/open-design\.app\/artifact\//);
  assert.equal(remoteFilesRes.publication.fileCount, 2);
});
