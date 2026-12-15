import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { archivePathspecs, difference, scan, summarize } from '../scripts/ui-metrics.ts';
import { classifyStyle } from '../scripts/ui-style-metrics.ts';

test('CSS literals, token fallbacks, mixed values and runtime references', () => {
  const tokens = new Set(['--motion-fg', '--motion-space-4']);
  for (const [key, value, expected] of [
    ['padding', '0 auto', 'standard'], ['padding', 'calc(var(--motion-space-4) * 2)', 'standard'],
    ['font-size', 'var(--local)', 'unknown'], ['left', '9px', undefined], ['border', '1px solid', undefined],
    ['border', '1px solid var(--motion-fg)', 'standard'], ['color', 'var(--motion-fg, salmon)', 'detached'],
    ['background', 'var(--motion-fg, #fff)', 'detached'], ['padding', 'var(--motion-space-4) 7px', 'detached'],
  ]) assert.equal(classifyStyle(key!, value!, tokens), expected, key + ' ' + value);
});

test('adoption follows import identity; deltas preserve duplicates and ignore line shifts', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ui-metrics-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (file: string, content: string) => {
    const absolute = path.join(dir, file);
    mkdirSync(path.dirname(absolute), { recursive: true });
    writeFileSync(absolute, content);
  };
  const tokens = 'packages/design-system/';
  for (const file of ['tokens.css', 'studio/tokens.css', 'material.css', 'tailwind.css', 'studio/palette-reset.css', 'studio/theme.css']) {
    mkdirSync(path.dirname(path.join(dir, tokens, file)), { recursive: true });
    cpSync(new URL('../' + tokens + file, import.meta.url), path.join(dir, tokens, file));
  }
  const source = 'packages/open-design-ui/button.tsx';
  write(source, 'export function Button() { return <button/> }');
  write('packages/open-design-ui/registry.json', JSON.stringify({ items: [{ source, export: 'Button' }] }));
  write('studio/src/ui.ts', "export {Button as Action} from 'open-design-ui/button'");
  write('studio/src/demo.test.tsx', 'export const fixture = <button/>');
  write('studio/src/components/ComponentInspector.tsx', 'export const inspector = <button/>');
  write('web/demo.css', '.card { color:var(--motion-surface); border-radius:9px }');
  write('mcp-ui/cards/build/bundle.css', '.compiled { color: #abc }');
  write('mcp-ui/cards/app.css', '.card { padding: var(--motion-space-4) }');
  const demo = [
    "import * as UI from './ui'; import {Action as A} from './ui';",
    'function Button() {return null;}',
    'export function Demo(){return <><UI.Action/><A/><Button/>',
    '<button role="tab"/><input type={"range"}/>',
    '<div className="text-[11px] gap-2 text-[11px]" style={{color:customColor,padding:7,left:11}}/>',
    '<svg><path className="text-[72px]" /></svg></>}',
  ].join('\n');
  write('studio/src/demo.tsx', demo);
  const before = await scan(dir);
  assert.deepEqual(summarize(before).coverage, { hits: 2, total: 4, percent: 50 });
  assert.equal(before.filter(site => site.value === 'text-[11px]' && site.status === 'detached' && site.line === 5).length, 2);
  assert.ok(before.some(site => site.value === 'gap-2' && site.status === 'standard'));
  assert.ok(before.some(site => site.value === 'padding: 7' && site.status === 'detached'));
  assert.ok(before.some(site => site.value === 'color: customColor' && site.status === 'unknown'));
  assert.ok(!before.some(site => site.value.includes('72px')));
  assert.ok(before.some(site => site.status === 'specialized native'));
  assert.ok(!before.some(site => site.file.includes('/build/')));
  write('studio/src/demo.tsx', '\n' + demo.replace('text-[11px] gap-2', 'gap-2').replace('<button role="tab"/>', '<A/>'));
  const after = await scan(dir);
  assert.deepEqual(difference(before, after).map(site => site.value).sort(), ['button role=tab', 'text-[11px]']);
  assert.deepEqual(difference(after, before).map(site => site.value), ['Button']);
  assert.equal(summarize(after).coverage.percent, 75);
  write('studio/src/demo.tsx', '<><button onClick={() => save()} /><button onClick={event => sample(event.clientX)} /></>');
  assert.deepEqual((await scan(dir)).filter(site => site.kind === 'control').map(site => site.status),
    ['native migration candidate', 'native to review']);
});

test('adoption resolves shared controls from installed open-design-ui npm package', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ui-metrics-npm-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (file: string, content: string) => {
    const absolute = path.join(dir, file);
    mkdirSync(path.dirname(absolute), { recursive: true });
    writeFileSync(absolute, content);
  };
  const tokens = 'packages/design-system/';
  for (const file of ['tokens.css', 'studio/tokens.css', 'material.css', 'tailwind.css', 'studio/palette-reset.css', 'studio/theme.css']) {
    mkdirSync(path.dirname(path.join(dir, tokens, file)), { recursive: true });
    cpSync(new URL('../' + tokens + file, import.meta.url), path.join(dir, tokens, file));
  }
  write('node_modules/open-design-ui/package.json', JSON.stringify({
    name: 'open-design-ui',
    exports: {
      './button': { types: './dist/button.d.ts', import: './dist/button.js' },
      './icon-button': { types: './dist/icon-button.d.ts', import: './dist/icon-button.js' },
      './slider': { types: './dist/slider.d.ts', import: './dist/slider.js' },
    },
  }));
  write('node_modules/open-design-ui/registry.json', JSON.stringify({
    items: [
      { name: 'button', import: 'open-design-ui/button', export: 'Button' },
      { name: 'icon-button', import: 'open-design-ui/icon-button', export: 'IconButton' },
      { name: 'slider', import: 'open-design-ui/slider', export: 'Slider' },
    ],
  }));
  write('node_modules/open-design-ui/dist/button.d.ts', 'export declare const Button: (props: Record<string, unknown>) => unknown;');
  write('node_modules/open-design-ui/dist/icon-button.d.ts', 'export declare const IconButton: (props: Record<string, unknown>) => unknown;');
  write('node_modules/open-design-ui/dist/slider.d.ts', 'export declare function Slider(props: Record<string, unknown>): unknown;');
  write('web/demo.css', '.card { color: var(--motion-fg); }');
  write('mcp-ui/cards/app.css', '.card { padding: var(--motion-space-4); }');
  write('studio/src/demo.tsx', [
    "import { Button } from 'open-design-ui/button';",
    "import { IconButton } from 'open-design-ui/icon-button';",
    "import { Slider } from 'open-design-ui/slider';",
    'export function Demo() {',
    '  return <><Button>Save</Button><IconButton aria-label="Close" /><Slider /><button onClick={() => {}} /></>;',
    '}',
  ].join('\n'));
  const sites = await scan(dir);
  const summary = summarize(sites);
  assert.deepEqual(summary.coverage, { hits: 3, total: 4, percent: 75 });
  assert.deepEqual(summary.controls, { Button: 1, IconButton: 1, Slider: 1, 'native migration candidate': 1 });

  // CI compares against a git archive with no node_modules of its own.
  rmSync(path.join(dir, 'node_modules'), { recursive: true });
  const archived = summarize(await scan(dir));
  assert.deepEqual(archived.controls, summary.controls);
  assert.deepEqual(archived.coverage, summary.coverage);
});

test('archivePathspecs skips unmatched legacy globs so git archive succeeds after removing packages/open-design-ui', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ui-metrics-archive-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (file: string, content: string) => {
    const absolute = path.join(dir, file);
    mkdirSync(path.dirname(absolute), { recursive: true });
    writeFileSync(absolute, content);
  };
  write('studio/src/demo.tsx', 'export const Demo = () => null;\n');
  write('packages/design-system/tokens.css', ':root { --motion-fg: #111; }\n');
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'init'], { cwd: dir });

  const specs = archivePathspecs('HEAD', dir);
  assert.deepEqual(specs, ['studio/src', ':(glob)packages/**/*.css']);
  const archive = path.join(dir, 'base.tar');
  execFileSync('git', ['archive', '--format=tar', '-o', archive, 'HEAD', '--', ...specs], { cwd: dir });
});
