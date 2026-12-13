import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ENTRY_MODES,
  isEntryMode,
  isMountableProjectId,
  PROJECT_CATEGORIES,
  projectMountPath,
} from '../shared/agent-projects.ts';
import {
  composerTurnOptions,
  renderTurnContext,
  resolveTurnClarificationGuard,
  TURN_CONTEXT_MAX_BYTES,
  TURN_CONTEXT_MAX_OPTIONS,
  type TurnContextProject,
} from '../shared/agent-turn-context.ts';
import { GAMEPLAY_SCREENSHOTS_MAX, normalizeGameplayScreenshots, parseGameplayScreenshotPath } from '../shared/game-contract.ts';

const bytes = (text: string) => Buffer.byteLength(text, 'utf8');

const game = (id: string, extra: Partial<TurnContextProject> = {}): TurnContextProject => ({
  studio: 'game', category: 'game', id, title: `Game ${id}`,
  mount: { path: projectMountPath(id, 'ro'), writable: false, ownership: 'owned' }, ...extra,
});

test('mount paths name the project by its own ID and separate writable projects from references', () => {
  assert.equal(projectMountPath('game_8f2a', 'rw'), '/workspace/projects/game_8f2a/');
  assert.equal(projectMountPath('3c1b-uuid', 'ro'), '/workspace/refs/3c1b-uuid/');
  assert.equal(isMountableProjectId('../etc'), false);
  assert.equal(isMountableProjectId('x'.repeat(129)), false);
  assert.throws(() => projectMountPath('a/b', 'rw'));
});

test('a turn without projects renders only the entry mode', () => {
  assert.equal(renderTurnContext({ entryMode: 'super-agent' }),
    '<opendesign_turn_context><entry_mode>super-agent</entry_mode></opendesign_turn_context>');
});

test('selecting a studio does not also select the engine named on its display chip', () => {
  const chip = { kind: 'mode', label: 'AI video', source: 'explicit' } as const;
  assert.deepEqual(composerTurnOptions({ mode: 'motion', contextTags: [chip] }), [{ ...chip, label: 'motion' }]);
  assert.deepEqual(composerTurnOptions({ contextTags: [chip] }), [{ ...chip, source: 'default' }]);
});

test('the options sent with the turn follow the entry mode, escaped, trimmed and capped', () => {
  const option = (label: string) => ({ kind: 'param', label, source: 'explicit' } as const);
  assert.equal(renderTurnContext({ entryMode: 'game', options: [option('Platformer'), option(' Pixel <art> '), option('')] }),
    '<opendesign_turn_context><entry_mode>game</entry_mode><requested_options><option>Platformer</option>'
    + '<option>Pixel &lt;art&gt;</option></requested_options></opendesign_turn_context>');
  const many = renderTurnContext({ entryMode: 'game', options: Array.from({ length: 100 }, (_, index) => option(`o${index}`)) });
  assert.equal(many.match(/<option>/g)?.length, TURN_CONTEXT_MAX_OPTIONS);
  const withProject = renderTurnContext({ entryMode: 'game', options: [option('9:16')], active: game('game_1') });
  assert.match(withProject, /^<opendesign_turn_context>\n  <entry_mode>game<\/entry_mode>\n  <requested_options><option>9:16<\/option><\/requested_options>\n  <active_project /);
});

test('long fallback options leave room for explicit selections and the rest of the turn context', () => {
  const options = [
    ...Array.from({ length: 20 }, () => ({ kind: 'param' as const, label: '&'.repeat(600) })),
    { kind: 'param' as const, label: 'https://example.test/' + 'page/'.repeat(100), source: 'explicit' as const, optionKey: 'webReferenceUrl' },
  ];
  for (const active of [undefined, game('g', { description: 'long description '.repeat(400) })]) {
    const block = renderTurnContext({ entryMode: 'website', options, active });
    assert.ok(bytes(block) <= TURN_CONTEXT_MAX_BYTES);
    assert.ok(block.includes(options.at(-1)!.label));
  }
});

test('the active project and references render in the agreed shape', () => {
  const block = renderTurnContext({
    entryMode: 'super-agent',
    active: { studio: 'design', category: 'slides', id: 'design_3c1b', title: 'Neon Drift deck',
      mount: { path: '/workspace/projects/design_3c1b/', writable: true }, status: 'draft' },
    references: [game('game_8f2a', { controls: 'Arrows to drift', screenshots: ['assets/cover.png', 'assets/playtest-shot-1.png'],
      description: 'Neon racing.', selfTest: 'verified' })],
  });
  assert.equal(block, [
    '<opendesign_turn_context>',
    '  <entry_mode>super-agent</entry_mode>',
    '  <active_project studio="design" category="slides" id="design_3c1b">',
    '    <title>Neon Drift deck</title>',
    '    <mount writable="true">/workspace/projects/design_3c1b/</mount>',
    '    <status>draft</status>',
    '  </active_project>',
    '  <referenced_projects>',
    '    <project studio="game" category="game" id="game_8f2a">',
    '      <title>Game game_8f2a</title>',
    '      <mount writable="false" access="owned">/workspace/refs/game_8f2a/</mount>',
    '      <self_test>verified</self_test>',
    '      <controls>Arrows to drift</controls>',
    '      <screenshots>/workspace/refs/game_8f2a/assets/cover.png, /workspace/refs/game_8f2a/assets/playtest-shot-1.png</screenshots>',
    '      <description>Neon racing.</description>',
    '    </project>',
    '  </referenced_projects>',
    '</opendesign_turn_context>',
  ].join('\n'));
});

test('text is escaped and unmounted projects list no mount or screenshots', () => {
  const block = renderTurnContext({ entryMode: 'motion',
    active: { studio: 'motion', category: 'motion', id: 'm1', title: 'A & B <"x">', screenshots: ['assets/a.png'] } });
  assert.match(block, /<title>A &amp; B &lt;&quot;x&quot;&gt;<\/title>/);
  assert.doesNotMatch(block, /<mount|<screenshots/);
});

test('references keep the first five by relevance, listed by ID', () => {
  const block = renderTurnContext({ entryMode: 'game', references: ['f', 'a', 'e', 'b', 'd', 'c'].map(id => game(id)) });
  assert.deepEqual([...block.matchAll(/ id="(\w)"/g)].map(match => match[1]), ['a', 'b', 'd', 'e', 'f']);
});

test('over budget, descriptions are cut first and controls next; everything else stays', () => {
  const references = ['a', 'b', 'c', 'd', 'e'].map(id => game(id, {
    title: '标'.repeat(60), controls: 'c'.repeat(400), description: '长'.repeat(2000), screenshots: ['assets/1.png', 'assets/2.png', 'assets/3.png', 'assets/4.png'],
  }));
  const block = renderTurnContext({ entryMode: 'super-agent', references });
  assert.ok(bytes(block) <= TURN_CONTEXT_MAX_BYTES, `${bytes(block)} bytes`);
  assert.equal(block.match(/<mount /g)?.length, 5);
  assert.equal(block.match(/assets\/\d\.png/g)?.length, 15);
  assert.match(block, /<title>(标){40}<\/title>/);
  assert.ok((block.match(/<controls>(c+)<\/controls>/)?.[1].length ?? 160) <= 160);
  assert.ok(!block.includes('<description>' + '长'.repeat(2000)));
});

test('descriptions are dropped before any controls are removed', () => {
  const references = ['a', 'b', 'c', 'd', 'e'].map(id => game(id, { controls: 'c'.repeat(150), description: 'd'.repeat(1500) }));
  const block = renderTurnContext({ entryMode: 'super-agent', references });
  assert.ok(bytes(block) <= TURN_CONTEXT_MAX_BYTES);
  assert.equal(block.match(/<controls>/g)?.length, 5);
});

test('gameplay screenshot paths require safe project-relative assets/ images, deduplicate, cap to 3, and accept legacy screenshotPath', () => {
  assert.equal(GAMEPLAY_SCREENSHOTS_MAX, 3);
  assert.equal(parseGameplayScreenshotPath('assets/playtest-shot-1.png'), 'assets/playtest-shot-1.png');
  assert.equal(parseGameplayScreenshotPath('./assets/sub/shot.webp'), 'assets/sub/shot.webp');
  assert.equal(parseGameplayScreenshotPath('../assets/shot.png'), null);
  assert.equal(parseGameplayScreenshotPath('/assets/shot.png'), null);
  assert.equal(parseGameplayScreenshotPath('https://example.com/assets/shot.png'), null);
  assert.equal(parseGameplayScreenshotPath('assets/playtests/internal.png'), null);
  assert.equal(parseGameplayScreenshotPath('assets/.hidden/shot.png'), null);
  assert.equal(parseGameplayScreenshotPath('index.html'), null);
  assert.equal(parseGameplayScreenshotPath('assets/notes.txt'), null);

  assert.deepEqual(
    normalizeGameplayScreenshots(
      ['./assets/shot-1.png', 'assets/shot-1.png', 'assets/shot-2.jpg', 'assets/shot-3.webp', 'assets/shot-4.png'],
      'assets/legacy.png',
    ),
    ['assets/shot-1.png', 'assets/shot-2.jpg', 'assets/shot-3.webp'],
  );
  assert.deepEqual(normalizeGameplayScreenshots(undefined, 'assets/legacy-only.png', { strict: true }), ['assets/legacy-only.png']);
  assert.throws(() => normalizeGameplayScreenshots(['../escape.png'], undefined, { strict: true }), /assets\//);
});

test('read-only public snapshot references render access="public_snapshot"', () => {
  const block = renderTurnContext({
    entryMode: 'design',
    active: { studio: 'design', category: 'poster', id: 'poster_1', title: 'Launch Poster',
      mount: { path: '/workspace/projects/poster_1/', writable: true } },
    references: [game('tpl_drift', {
      mount: { path: projectMountPath('tpl_drift', 'ro'), writable: false, ownership: 'public_snapshot' },
      screenshots: ['assets/cover.png'],
    })],
  });
  assert.match(block, /<active_project studio="design" category="poster" id="poster_1">/);
  assert.match(block, /<mount writable="false" access="public_snapshot">\/workspace\/refs\/tpl_drift\/<\/mount>/);
});

test('fine-grained entry modes and document project category render cleanly into turn context (OPEND-6587)', () => {
  const fineGrainedModes = [
    'slides',
    'document',
    'poster',
    'website',
    'visualization',
    'coding',
    'research',
    'image',
    'audio',
    'brand',
  ] as const;

  for (const mode of fineGrainedModes) {
    assert.ok(ENTRY_MODES.includes(mode), `ENTRY_MODES must include ${mode}`);
    assert.equal(isEntryMode(mode), true);
    assert.equal(
      renderTurnContext({ entryMode: mode }),
      `<opendesign_turn_context><entry_mode>${mode}</entry_mode></opendesign_turn_context>`,
    );
  }
  assert.equal(isEntryMode('unknown-mode'), false);
  assert.ok(PROJECT_CATEGORIES.includes('document'));

  const docBlock = renderTurnContext({
    entryMode: 'document',
    options: [{ kind: 'param', label: 'Document', source: 'explicit' }],
    active: {
      studio: 'design',
      category: 'document',
      id: 'doc_q3',
      title: 'Q3 Review',
      mount: { path: '/workspace/projects/doc_q3/', writable: true },
    },
  });
  assert.match(docBlock, /<entry_mode>document<\/entry_mode>/);
  assert.match(docBlock, /<requested_options><option>Document<\/option><\/requested_options>/);
  assert.match(docBlock, /<active_project studio="design" category="document" id="doc_q3">/);
});

test('optional <clarification> guard renders only when set and survives over-budget trimming', () => {
  assert.equal(renderTurnContext({ entryMode: 'game' }), '<opendesign_turn_context><entry_mode>game</entry_mode></opendesign_turn_context>');
  assert.equal(
    renderTurnContext({ entryMode: 'super-agent', clarification: 'no_card' }),
    '<opendesign_turn_context><entry_mode>super-agent</entry_mode><clarification>no_card</clarification></opendesign_turn_context>',
  );
  const overBudget = renderTurnContext({
    entryMode: 'game',
    clarification: 'forbid',
    references: ['a', 'b', 'c', 'd', 'e'].map(id => game(id, { controls: 'c'.repeat(200), description: 'd'.repeat(2000) })),
  });
  assert.ok(bytes(overBudget) <= TURN_CONTEXT_MAX_BYTES);
  assert.match(overBudget, /<entry_mode>game<\/entry_mode>\n  <clarification>forbid<\/clarification>/);
});

test('resolveTurnClarificationGuard locks eval, failFast, direct track, coding, publish, project, attachment, compaction, and follow-up turns to forbid', () => {
  assert.equal(resolveTurnClarificationGuard({ supportsChoiceCard: true }), undefined);
  assert.equal(resolveTurnClarificationGuard({ supportsChoiceCard: false }), 'no_card');
  assert.equal(resolveTurnClarificationGuard({}), 'no_card');
  for (const guard of [
    { isEval: true },
    { failFastOnApproval: true },
    { isDirectTrack: true },
    { isCoding: true },
    { isPublishTurn: true },
    { hasActiveOrReferencedProjects: true },
    { hasAttachments: true },
    { isFollowUpTurn: true },
    { hasCompactedHistory: true },
  ]) {
    assert.equal(resolveTurnClarificationGuard({ ...guard, supportsChoiceCard: true }), 'forbid');
    assert.equal(resolveTurnClarificationGuard({ ...guard, supportsChoiceCard: false }), 'forbid');
  }
});

test('writable <outputs> explicitly separates the outputs folder from game and design projects (OPEND-6890)', () => {
  const xml = renderTurnContext({
    entryMode: 'super-agent',
    outputs: { path: '/workspace/projects/_outputs/', access: 'rw' },
  });
  assert.match(xml, /<outputs path="\/workspace\/projects\/_outputs\/">/);
  assert.match(xml, /NOT a game or design project/);
  assert.match(xml, /cannot be passed as projectId/);
  assert.match(xml, /opendesign_project_write\(action="create"\)/);
});
