import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { AuthContext } from '../../src/contracts/auth.ts';
import { PAT_SCOPES } from '../../src/contracts/auth.ts';
import { parseConfig, type AppConfig } from '../../src/infra/config.ts';
import { McpToolDispatcher } from '../../src/mcp/tool-dispatcher.ts';
import { PILOT_RESERVED_MEDIA_TOOL_NAMES, PILOT_TURN_TOOL_NAMES, pilotTurnTools } from '../../src/mcp/pilot-turn-tools.ts';
import { designCatalog } from '../../shared/design-catalog.ts';
import { evaluateKernelGates } from '../../shared/opendesign-kernel-tools.ts';
import { KERNEL_GATE_LIMITS } from '../../shared/registries/types.ts';

function makeStatelessCloudConfig(product: 'opengame' | 'openmotion' = 'opengame'): AppConfig {
  return parseConfig({
    APP_PRODUCT: product,
    NODE_ENV: 'test',
    WORKER_ROLE: 'api',
    APP_PUBLIC_ORIGIN: 'https://cloud.opendesign.test',
    AUTH_MODE: 'oidc',
    PAT_AUTH_ENABLED: 'true',
    OIDC_ISSUER: 'https://idp.example.test',
    OIDC_CLIENT_ID: 'opendesign-cloud',
    SESSION_SECRET: '0'.repeat(32),
    MODEL_GATEWAY_MODE: 'mock',
    DATABASE_URL: 'postgres://postgres:postgres@127.0.0.1:5432/openmotion',
    REDIS_URL: 'redis://127.0.0.1:6379',
    // Explicitly omit APP_DATA_DIR to verify stateless cloud execution (OPEND-6399).
  });
}

function makePilotAuth(overrides: Partial<AuthContext> = {}): AuthContext {
  return {
    workspaceId: 'ws-cloud-1',
    userId: 'user-cloud-1',
    role: 'editor',
    authMode: 'oidc',
    authMethod: 'pilot_turn',
    scopes: [
      'projects:read',
      'projects:write',
      'assets:read',
      'assets:write',
      'media:generate',
      'exports:write',
      'mcp:tools',
    ],
    pilotTurn: { chatId: 'chat-stateless-1', turnId: 'turn-stateless-1' },
    ...overrides,
  };
}

function makePatAuth(overrides: Partial<AuthContext> = {}): AuthContext {
  return {
    workspaceId: 'ws-cloud-1',
    userId: 'user-cloud-1',
    role: 'editor',
    authMode: 'oidc',
    authMethod: 'pat',
    scopes: [...PAT_SCOPES],
    ...overrides,
  };
}

describe('Cloud Kernel v2 Motion Consolidation & Stateless Design Catalog', () => {
  it('exposes strictly opendesign_* Kernel v2 tools on Pilot turns and passes all byte/description budgets', () => {
    const tools = pilotTurnTools();
    assert.equal(tools.length, 11);
    for (const tool of tools) {
      assert.match(tool.name, /^opendesign_/);
      assert.equal(PILOT_TURN_TOOL_NAMES.has(tool.name), true);
      assert.equal(PILOT_RESERVED_MEDIA_TOOL_NAMES.has(tool.name), false, `${tool.name} collides with Pilot built-in media tools`);
      const bytes = Buffer.byteLength(JSON.stringify(tool), 'utf8');
      assert.ok(
        bytes <= KERNEL_GATE_LIMITS.maxSingleToolBytes,
        `${tool.name} exceeded maxSingleToolBytes (${bytes} > ${KERNEL_GATE_LIMITS.maxSingleToolBytes})`,
      );
    }

    // Zero overlapping Pilot built-in media/job tools or local-only automation leak into Pilot turns.
    for (const forbidden of [
      'opendesign_discover',
      'opendesign_capability_run',
      'opendesign_job_read',
      'opendesign_job_write',
      'opendesign_automation',
    ]) {
      assert.equal(PILOT_TURN_TOOL_NAMES.has(forbidden), false, `${forbidden} must not be exposed on Pilot turns`);
    }

    // Newly completed cloud-safe workspace Kernel v2 tools are exposed cleanly.
    for (const required of ['opendesign_present', 'opendesign_asset_read', 'opendesign_asset_write']) {
      assert.equal(PILOT_TURN_TOOL_NAMES.has(required), true, `${required} must be exposed on Pilot turns`);
    }

    // opendesign_file_read and opendesign_file_write are cropped strictly to server-DB Motion projects.
    for (const fileToolName of ['opendesign_file_read', 'opendesign_file_write']) {
      const def = tools.find(tool => tool.name === fileToolName)!;
      const studioProp = (def.inputSchema.properties as Record<string, { enum?: string[] }>).studio;
      assert.deepEqual(studioProp.enum, ['motion'], `${fileToolName} must only advertise studio=["motion"]`);
    }

    const report = evaluateKernelGates(tools);
    assert.equal(report.ok, true, JSON.stringify(report.violations));
  });

  it('serves stateless read-only Design Catalog entries via opendesign_catalog without APP_DATA_DIR', async () => {
    const config = makeStatelessCloudConfig('opengame');
    assert.equal(config.APP_DATA_DIR, undefined);
    const dispatcher = new McpToolDispatcher(config, {});
    const auth = makePilotAuth();
    const localCatalog = designCatalog();

    const callCatalog = async (args: Record<string, unknown>) => {
      const res = await dispatcher.dispatch('opendesign_catalog', args, { auth, supportsMcpAppsUi: false });
      assert.notEqual(res.isError, true, JSON.stringify(res.structuredContent));
      return res.structuredContent as Record<string, any>;
    };

    // 1. Scenarios discovery + single scenario guide read
    const scenarios = await callCatalog({ studio: 'design', kind: 'scenarios', action: 'list' });
    assert.equal(scenarios.scenarios.length, localCatalog.scenarios().length);
    assert.ok(scenarios.scenarios.every((s: any) => typeof s.guide === 'string' && s.guide.length > 20));
    const singleScenario = await callCatalog({ studio: 'design', kind: 'scenarios', action: 'get', id: 'deck' });
    assert.equal(singleScenario.scenario.id, 'deck');
    assert.ok(singleScenario.scenario.guide.length > 50);

    const posterScenario = await callCatalog({ studio: 'design', kind: 'scenarios', action: 'get', id: 'poster' });
    assert.equal(posterScenario.scenario.id, 'poster');
    assert.ok(posterScenario.scenario.guide.length > 200);

    const documentScenario = await callCatalog({ studio: 'design', kind: 'scenarios', action: 'get', id: 'document' });
    assert.equal(documentScenario.scenario.id, 'document');
    assert.ok(documentScenario.scenario.guide.length > 200);

    const slidesAliasScenario = await callCatalog({ studio: 'design', kind: 'scenarios', action: 'get', id: 'slides' });
    assert.equal(slidesAliasScenario.scenario.id, 'deck');

    // 2. Design starter templates discovery + get (without leaking server filesystem dir)
    const posterTemplates = await callCatalog({ studio: 'design', kind: 'templates', action: 'list', scenario: 'poster', limit: 10 });
    assert.ok(posterTemplates.items.length >= 1, 'expected poster starter templates in design catalog');
    const slidesAliasTemplates = await callCatalog({ studio: 'design', kind: 'templates', action: 'list', scenario: 'slides', limit: 3 });
    assert.ok(slidesAliasTemplates.items.length > 0 && slidesAliasTemplates.items.every((t: any) => t.scenario === 'deck'));
    const templates = await callCatalog({ studio: 'design', kind: 'templates', action: 'list', scenario: 'prototype', limit: 3 });
    assert.ok(templates.items.length > 0 && templates.items.length <= 3);
    assert.ok(templates.total >= templates.items.length);
    const templateId = templates.items[0].id as string;
    const templateDetail = await callCatalog({ studio: 'design', kind: 'templates', action: 'get', id: templateId });
    assert.equal(templateDetail.template.id, templateId);
    assert.equal('dir' in templateDetail.template, false, 'server OS path dir must never leak in cloud catalog responses');
    assert.equal('entryContent' in templateDetail, false, 'templates get must omit raw entryContent by default');
    assert.equal(templateDetail.entry, templateDetail.template.entry);
    assert.ok(Array.isArray(templateDetail.files) && templateDetail.files.length > 0);
    assert.ok(templateDetail.files.some((f: any) => f.path === templateDetail.entry && typeof f.size === 'number' && f.size > 0));
    assert.match(String(templateDetail.hint), /templateId=/);

    const templateEntryRef = await callCatalog({
      studio: 'design',
      kind: 'templates',
      action: 'get',
      id: templateId,
      referencePath: templateDetail.entry,
    });
    assert.equal('entryContent' in templateEntryRef, false);
    assert.equal(templateEntryRef.referencePath, templateDetail.entry);
    assert.ok(typeof templateEntryRef.referenceContent === 'string' && templateEntryRef.referenceContent.length > 20);
    const badTemplateRef = await dispatcher.dispatch(
      'opendesign_catalog',
      { studio: 'design', kind: 'templates', action: 'get', id: templateId, referencePath: '../catalog.json' },
      { auth, supportsMcpAppsUi: false },
    );
    assert.equal(badTemplateRef.isError, true);
    assert.equal((badTemplateRef.structuredContent as any).error.status, 404);

    // 3. Curated vertical design skills/styles discovery, pagination, Chinese title search, and referencePath read
    const allSkills = localCatalog.skills();
    const skillsPage1 = await callCatalog({ studio: 'design', kind: 'skills', action: 'list', limit: 4 });
    assert.equal(skillsPage1.total, allSkills.length);
    assert.equal(skillsPage1.skills.length, 4);
    assert.equal(skillsPage1.nextCursor, '4');

    const zhMentions = JSON.parse(
      readFileSync(fileURLToPath(new URL('../../shared/design-mention-titles.zh-CN.json', import.meta.url)), 'utf8'),
    ) as { skills: Record<string, string> };
    const sampleZhEntry = Object.entries(zhMentions.skills).find(([id, zh]) => Boolean(zh) && localCatalog.skill(id));
    assert.ok(sampleZhEntry, 'expected at least one design skill with a Chinese title');
    const [expectedZhSkillId, zhTitle] = sampleZhEntry;
    const zhQuery = zhTitle.slice(0, Math.min(4, zhTitle.length));
    const zhSearch = await callCatalog({ studio: 'design', kind: 'skills', action: 'search', query: zhQuery, limit: 10 });
    assert.ok(
      zhSearch.skills.some((item: any) => item.id === expectedZhSkillId),
      `Expected Chinese query "${zhQuery}" to find ${expectedZhSkillId}`,
    );

    const skillDetail = await callCatalog({ studio: 'design', kind: 'skills', action: 'get', id: expectedZhSkillId });
    assert.equal(skillDetail.skill.id, expectedZhSkillId);
    assert.ok(skillDetail.skill.content.length > 50);

    const skillWithRef = allSkills.map(s => localCatalog.skill(s.id)).find(d => d && d.references.length > 0);
    if (skillWithRef) {
      const refPath = skillWithRef.references[0];
      const refRead = await callCatalog({
        kind: 'skills',
        action: 'get',
        id: skillWithRef.id,
        referencePath: refPath,
      });
      assert.equal(refRead.studio, 'design');
      assert.equal(refRead.referencePath, refPath);
      assert.ok(typeof refRead.content === 'string' && refRead.content.length > 10);
    }

    // 4. Design systems & craft references
    const systems = await callCatalog({ kind: 'design_systems', action: 'list', limit: 5 });
    assert.ok(systems.systems.length > 0);
    const firstSystemId = systems.systems[0].id as string;
    const sysDetail = await callCatalog({ kind: 'design_systems', action: 'get', id: firstSystemId });
    assert.equal(sysDetail.system.id, firstSystemId);
    assert.equal('tokensCss' in sysDetail.system, false, 'design_systems get must omit raw tokensCss by default');
    assert.equal('designMd' in sysDetail.system, false, 'design_systems get must omit full designMd by default');
    assert.deepEqual(sysDetail.system.files, ['DESIGN.md', 'tokens.css']);
    assert.ok(typeof sysDetail.system.guideExcerpt === 'string' && sysDetail.system.guideExcerpt.length > 40 && sysDetail.system.guideExcerpt.length <= 1400);
    assert.ok(sysDetail.system.tokenSummary && sysDetail.system.tokenSummary.totalTokens > 0);
    assert.match(String(sysDetail.system.installHint), new RegExp(`design-system:${firstSystemId}`));

    const sysTokensRef = await callCatalog({
      kind: 'design_systems',
      action: 'get',
      id: firstSystemId,
      referencePath: 'tokens.css',
    });
    assert.equal(sysTokensRef.referencePath, 'tokens.css');
    assert.equal(sysTokensRef.content, localCatalog.system(firstSystemId)!.tokensCss);
    assert.equal('tokensCss' in sysTokensRef.system, false);

    const sysGuideRef = await callCatalog({
      kind: 'design_systems',
      action: 'get',
      id: firstSystemId,
      referencePath: 'DESIGN.md',
    });
    assert.equal(sysGuideRef.referencePath, 'DESIGN.md');
    assert.equal(sysGuideRef.content, localCatalog.system(firstSystemId)!.designMd);

    const badSysRef = await dispatcher.dispatch(
      'opendesign_catalog',
      { kind: 'design_systems', action: 'get', id: firstSystemId, referencePath: '../catalog.json' },
      { auth, supportsMcpAppsUi: false },
    );
    assert.equal(badSysRef.isError, true);
    assert.equal((badSysRef.structuredContent as any).error.status, 404);

    const craftList = await callCatalog({ kind: 'craft', action: 'list' });
    assert.ok(craftList.craft.length > 0);
    const craftDoc = await callCatalog({ kind: 'craft', action: 'get', id: craftList.craft[0].id });
    assert.ok(typeof craftDoc.content === 'string' && craftDoc.content.length > 20);

    // 5. Built-in 3D prop catalog search via opendesign_catalog(kind="models_3d") works statelessly offline
    const props3d = await callCatalog({ studio: 'game', kind: 'models_3d', action: 'search', query: 'drift', limit: 10 });
    assert.equal(props3d.studio, 'game');
    assert.equal(props3d.kind, 'models_3d');
    assert.ok(
      Array.isArray(props3d.models) && props3d.models.some((item: any) => item.id === 'opengame-kits:vehicles/drift_coupe'),
      `Expected built-in opengame-kits drift_coupe in models_3d search: ${JSON.stringify(props3d)}`,
    );
  });

  it('serves the game skill and its references only on request when no Prism package is bound', async () => {
    const dispatcher = new McpToolDispatcher(makeStatelessCloudConfig(), {});
    const ctx = { auth: makePilotAuth(), supportsMcpAppsUi: false };
    const catalog = (args: Record<string, unknown>) =>
      dispatcher.dispatch('opendesign_catalog', { studio: 'game', kind: 'skills', ...args }, ctx);
    const list = await catalog({ action: 'list' });
    assert.notEqual(list.isError, true);
    assert.doesNotMatch(JSON.stringify(list.structuredContent), /runSelfTests/);
    for (const file of ['SKILL.md', 'references/game-remix-customize.md']) {
      const reference = file === 'SKILL.md' ? {} : { referencePath: file };
      const result = await catalog({ action: 'get', id: 'game', ...reference });
      assert.notEqual(result.isError, true);
      assert.equal(result.structuredContent?.content,
        readFileSync(new URL(`../../skills-v2/game/${file}`, import.meta.url), 'utf8'));
    }
    for (const name of ['OneHandInput', 'SafeAudioKit', 'PlayableShell']) {
      const referencePath = `kits/${name}.js`;
      const result = await catalog({ action: 'get', id: 'game', referencePath });
      assert.notEqual(result.isError, true);
      const body = result.structuredContent as Record<string, any>;
      assert.equal(body.content, undefined, `Catalog must not dump raw JS source for ${referencePath}`);
      assert.equal(body.runtimeKit?.files?.[0], referencePath);
      assert.match(String(body.installHint ?? ''), /acquire_catalog/);
      assert.ok(JSON.stringify(body).length < 1500, `Expected compact kit metadata for ${referencePath}`);
    }
    const kitList = await catalog({ action: 'get', id: 'game', referencePath: 'kits' });
    assert.notEqual(kitList.isError, true);
    assert.deepEqual(
      ((kitList.structuredContent as any)?.runtimeKits ?? []).map((k: any) => k.id),
      ['one-hand-input', 'safe-audio', 'playable-shell', 'three-3d', 'characters-cc0'],
    );
    for (const referencePath of ['../media/SKILL.md', 'references/missing.md', 'kits/unknown.js']) {
      const result = await catalog({ action: 'get', id: 'game', referencePath });
      assert.equal(result.isError, true);
    }
  });

  it('serves real read-only Design Catalog entries to external MCP callers via legacy openmotion_design_catalog', async () => {
    const config = makeStatelessCloudConfig('openmotion');
    const dispatcher = new McpToolDispatcher(config, {});
    const auth = makePatAuth();

    const callLegacy = async (args: Record<string, unknown>) =>
      dispatcher.dispatch('openmotion_design_catalog', args, { auth, supportsMcpAppsUi: false });

    const scenarios = await callLegacy({ action: 'list_scenarios' });
    assert.equal(scenarios.isError, undefined);
    const scenarioList = (scenarios.structuredContent as any).scenarios as Array<{ id: string; guide: string }>;
    assert.equal(scenarioList.length, 8);
    for (const s of scenarioList) {
      assert.doesNotMatch(s.guide, /\.od-frames\//, `scenario guide "${s.id}" must not reference unstaged .od-frames/ files`);
    }

    const templates = await callLegacy({ action: 'list_templates', scenario: 'deck', limit: 5 });
    assert.equal(templates.isError, undefined);
    const templateItems = (templates.structuredContent as any).items as Array<{ id: string }>;
    assert.ok(templateItems.length > 0, 'list_templates must return real items instead of empty P2 stub');

    const tplDetail = await callLegacy({ action: 'get_template', id: templateItems[0].id });
    assert.equal(tplDetail.isError, undefined);
    const tplPayload = tplDetail.structuredContent as any;
    assert.equal('dir' in tplPayload.template, false);
    assert.equal('entryContent' in tplPayload, false, 'legacy get_template must omit raw entryContent by default');
    assert.ok(Array.isArray(tplPayload.files) && tplPayload.files.length > 0);
    assert.match(tplPayload.hint, /openmotion_design_project/);
    assert.doesNotMatch(tplPayload.hint, /opendesign_/);

    const tplRef = await callLegacy({ action: 'get_template', id: templateItems[0].id, referencePath: tplPayload.entry });
    assert.equal(tplRef.isError, undefined);
    assert.ok(typeof (tplRef.structuredContent as any).referenceContent === 'string' && (tplRef.structuredContent as any).referenceContent.length > 20);

    const skills = await callLegacy({ action: 'list_skills', limit: 5 });
    assert.equal(skills.isError, undefined);
    const skillItems = (skills.structuredContent as any).skills as Array<{ id: string }>;
    assert.equal(skillItems.length, 5);
    assert.ok((skills.structuredContent as any).total > 5);

    const skillDetail = await callLegacy({ action: 'get_skill', id: skillItems[0].id });
    assert.equal(skillDetail.isError, undefined);
    assert.equal((skillDetail.structuredContent as any).skill.id, skillItems[0].id);

    const systems = await callLegacy({ action: 'list_design_systems', limit: 3 });
    assert.equal(systems.isError, undefined);
    const systemItems = (systems.structuredContent as any).systems as Array<{ id: string }>;
    assert.ok(systemItems.length > 0);

    const systemDetail = await callLegacy({ action: 'get_design_system', id: systemItems[0].id });
    assert.equal(systemDetail.isError, undefined);
    const legacySysPayload = systemDetail.structuredContent as any;
    assert.equal('tokensCss' in legacySysPayload.system, false, 'legacy get_design_system must omit raw tokensCss by default');
    assert.equal('designMd' in legacySysPayload.system, false, 'legacy get_design_system must omit full designMd by default');
    assert.ok(typeof legacySysPayload.system.guideExcerpt === 'string' && legacySysPayload.system.guideExcerpt.length > 20);
    assert.match(legacySysPayload.system.installHint, /openmotion_design_project\(action="apply_design_system"/);
    assert.doesNotMatch(legacySysPayload.system.installHint, /opendesign_/);

    const legacySysTokens = await callLegacy({ action: 'get_design_system', id: systemItems[0].id, referencePath: 'tokens.css' });
    assert.equal(legacySysTokens.isError, undefined);
    assert.equal((legacySysTokens.structuredContent as any).referencePath, 'tokens.css');
    assert.ok(typeof (legacySysTokens.structuredContent as any).content === 'string' && (legacySysTokens.structuredContent as any).content.includes('--'));

    const missing = await callLegacy({ action: 'get_skill', id: 'nonexistent-design-style-999' });
    assert.equal(missing.isError, true);
    assert.equal((missing.structuredContent as any).error.status, 404);
  });

  it('enforces viewer/read-only workspace blocks and scopes on all Motion Pilot writes while allowing reads', async () => {
    const config = makeStatelessCloudConfig('opengame');
    const calls: string[] = [];
    const dispatcher = new McpToolDispatcher(config, {
      projects: {
        async getProject() { calls.push('getProject'); return { projectId: 'p1', revision: 'a'.repeat(64), currentVersionId: 'v1', files: [] }; },
        async createProject() { calls.push('createProject'); return { projectId: 'p1', sessionId: 's1' }; },
        async editProject() { calls.push('editProject'); return { projectId: 'p1', revision: 'b'.repeat(64) }; },
        async openPreview(_auth, args) { calls.push(`openPreview:${String(args.action)}`); return { projectId: 'p1' }; },
        async manageProject(_auth, args) { calls.push(`manageProject:${String(args.action)}`); return { projectId: 'p1' }; },
      },
      versions: {
        async listVersions() { calls.push('listVersions'); return { versions: [] }; },
        async restoreVersion() { calls.push('restoreVersion'); return { projectId: 'p1', versionId: 'v2' }; },
      },
      exports: {
        async exportRequest() { calls.push('exportRequest'); return { jobId: 'job-1' }; },
        async exportCancel() { calls.push('exportCancel'); return { jobId: 'job-1', state: 'cancelled' }; },
      },
    });

    const rev = 'a'.repeat(64);
    const writeCalls: Array<[string, Record<string, unknown>]> = [
      ['opendesign_project_write', { studio: 'motion', action: 'create', requestId: 'r1', title: 'T', requirements: 'R' }],
      ['opendesign_project_write', { studio: 'motion', action: 'update_meta', projectId: 'p1', title: 'T2' }],
      ['opendesign_project_write', { studio: 'motion', action: 'archive', projectId: 'p1', requestId: 'r2' }],
      ['opendesign_project_write', { studio: 'motion', action: 'restore_version', projectId: 'p1', requestId: 'r3', versionId: 'v1', expectedRevision: rev, expectedVersionId: 'v1' }],
      ['opendesign_file_write', { studio: 'motion', action: 'write', projectId: 'p1', requestId: 'r4', expectedRevision: rev, expectedVersionId: 'v1', files: [{ path: 'index.html', content: 'hi' }] }],
      ['opendesign_studio_action', { studio: 'motion', action: 'export', projectId: 'p1', requestId: 'r5', params: { subAction: 'request' } }],
      ['opendesign_studio_action', { studio: 'motion', action: 'canvas', projectId: 'p1', requestId: 'r6', params: { expectedRevision: rev, expectedVersionId: 'v1', compositionPath: 'index.html', ratio: '9:16', fit: 'contain' } }],
      ['opendesign_studio_action', { studio: 'motion', action: 'work_round', projectId: 'p1', requestId: 'r7', params: { subAction: 'begin', mode: 'create' } }],
    ];

    for (const actor of [makePilotAuth({ role: 'viewer' }), makePilotAuth({ effectiveWriteAccess: 'read_only' })]) {
      for (const [tool, args] of writeCalls) {
        const res = await dispatcher.dispatch(tool, args, { auth: actor, supportsMcpAppsUi: false });
        assert.equal(res.isError, true, `${tool} should fail for read-only actor`);
        assert.equal((res.structuredContent as any).error.status, 403);
      }
    }
    assert.deepEqual(calls, [], 'zero backend mutations may run for viewer or read_only workspace');

    // Read-only Motion & Catalog operations succeed for viewer
    const viewer = makePilotAuth({ role: 'viewer' });
    for (const [tool, args] of [
      ['opendesign_project_read', { studio: 'motion', action: 'get', projectId: 'p1' }],
      ['opendesign_project_read', { studio: 'motion', action: 'versions', projectId: 'p1' }],
      ['opendesign_file_read', { studio: 'motion', projectId: 'p1' }],
      ['opendesign_verify', { studio: 'motion', projectId: 'p1', verifier: 'info' }],
      ['opendesign_studio_action', { studio: 'motion', action: 'work_round', projectId: 'p1', params: { subAction: 'open' } }],
    ] as const) {
      const res = await dispatcher.dispatch(tool, args, { auth: viewer, supportsMcpAppsUi: false });
      assert.equal(res.isError, undefined, `${tool} should succeed for viewer: ${JSON.stringify(res.structuredContent)}`);
    }
    assert.deepEqual(calls, ['getProject', 'listVersions', 'getProject', 'getProject', 'openPreview:open']);
  });
});
