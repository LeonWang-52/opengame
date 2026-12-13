import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import type { GameCloudCapabilities } from '../game-contract.ts';

// Keep the SDK under the authorized game path. Relative URLs preserve both a
// Studio preview token and the publication slug in an opaque-origin iframe.
const prefix = '__opengame_cloud/';
const sources = new Set(['index', 'cloud-client', 'runtime-client', 'local-store', 'preview-bridge', 'sanitize']);
const compiled = new Map<string, Buffer>();

const importMap = (entry: string) =>
  `<script type="importmap">{"imports":{"@opendesignai/game-sdk/cloud":"./${prefix}${entry}.js"}}</script>`;
export const cloudImportMap = importMap('index');
export const localCloudImportMap = importMap('local');

// Published games can retain the SDK import after opting out. Keep their
// saves local to this share even if stale game code supplied a runtime URL.
const localEntry = Buffer.from(`
  export * from './index.js';
  import { createCloudClient as createClient } from './index.js';
  export function createCloudClient(options = {}) {
    return createClient({ ...options, gameId: new URL('.', import.meta.url).pathname,
      shellBridge: undefined, isExternalCallsSupported: () => false });
  }
`);

export function hasGameCloud(cloud?: GameCloudCapabilities): boolean {
  return Boolean(cloud?.auth || cloud?.cloudSave || cloud?.customAnalytics);
}

// Packaged and production installs ship SDK sources, but no esbuild or SDK dist.
// Only expose the fixed set of browser modules, never an arbitrary project path.
export async function readCloudModule(path: string, revision = '') {
  if (!path.startsWith(prefix) || !path.endsWith('.js')) return null;
  const name = path.slice(prefix.length, -3);
  if (name === 'local') return { path, data: localEntry, mime: 'text/javascript; charset=utf-8', revision };
  if (!sources.has(name)) return null;
  let data = compiled.get(name);
  if (!data) {
    const url = new URL(`../../packages/opengame-sdk/src/cloud/${name}.ts`, import.meta.url);
    const source = stripTypeScriptTypes(await readFile(url, 'utf8'));
    data = Buffer.from(source.replace(/(\bfrom\s+['"]\.\/[\w-]+)\.ts(['"])/g, '$1.js$2'));
    compiled.set(name, data);
  }
  return { path, data, mime: 'text/javascript; charset=utf-8', revision };
}
