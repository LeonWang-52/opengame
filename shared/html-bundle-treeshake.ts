export type HtmlBundleOptimizationSummary = {
  entryPath: string;
  originalFileCount: number;
  originalBytes: number;
  keptFileCount: number;
  keptBytes: number;
  removedFileCount: number;
  removedBytes: number;
  removedFiles: string[];
  missingLocalRefs: string[];
  unwrappedPrefix?: string | null;
};

export type LazyBundleEntry = {
  size: number;
  readBytes: () => Promise<Uint8Array>;
};

export type TreeShakeOptions = {
  requestedEntry?: string;
  unwrapSingleRoot?: boolean;
  postUnwrapSingleRoot?: boolean;
  maxRemovedList?: number;
};

export type TreeShakeResult = {
  entryPath: string;
  files: Map<string, Uint8Array>;
  optimization: HtmlBundleOptimizationSummary;
};

export type TreeShakeLazyResult = {
  entryPath: string;
  keptPathBySourcePath: Map<string, string>;
  sourcePathByKeptPath: Map<string, string>;
  cachedBytes: Map<string, Uint8Array>;
  optimization: HtmlBundleOptimizationSummary;
};

type ImportMapData = {
  imports?: Record<string, string>;
  scopes?: Record<string, Record<string, string>>;
};

const ALLOWED_HTML_BUNDLE_EXT_LIST = [
  'html', 'htm', 'css', 'js', 'mjs', 'cjs', 'json', 'csv', 'xml', 'txt', 'md',
  'svg', 'png', 'jpg', 'jpeg', 'webp', 'gif', 'avif', 'ico',
  'woff', 'woff2', 'ttf', 'otf', 'eot',
  'mp3', 'wav', 'ogg', 'm4a', 'mp4', 'webm',
  'glb', 'gltf', 'bin', 'wasm', 'glsl', 'vert', 'frag', 'wgsl',
  'atlas', 'fnt', 'tmx', 'plist', 'webmanifest',
] as const;

export const ALLOWED_HTML_BUNDLE_EXTENSIONS: ReadonlySet<string> = new Set(ALLOWED_HTML_BUNDLE_EXT_LIST);

const IGNORED_EXACT_SEGMENTS = new Set([
  'node_modules',
  '__macosx',
  '__pycache__',
  'thumbs.db',
  'desktop.ini',
]);

const GRAPH_TRAVERSABLE_EXTS = new Set([
  '.html',
  '.htm',
  '.css',
  '.js',
  '.mjs',
  '.cjs',
  '.svg',
  '.webmanifest',
  '.gltf',
  '.json',
  '.atlas',
  '.fnt',
  '.tmx',
  '.plist',
  '.xml',
]);

const KNOWN_ASSET_EXT_PATTERN =
  'png|webp|jpg|jpeg|gif|svg|avif|ico|json|mp3|ogg|wav|m4a|mp4|webm|glb|gltf|bin|wasm|js|mjs|cjs|css|html|htm|woff|woff2|ttf|otf|txt|xml|csv|atlas|fnt|tmx|plist';

const DYNAMIC_ASSET_SUFFIX_RE = new RegExp(`\\.(?:${KNOWN_ASSET_EXT_PATTERN})$`, 'i');
const STRING_WITH_EXTENSION_RE = /\.[a-z0-9]{1,10}$/i;
const REMOTE_OR_SPECIAL_URI_RE = /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i;
const UNCOMPILED_SCRIPT_ATTR_RE = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
const UNCOMPILED_EXT_RE = /\.(?:ts|tsx|jsx|vue|svelte)$/i;
const ROOT_BUILT_ENTRY_CANDIDATES = [
  'dist/index.html',
  'dist/index.htm',
  'build/index.html',
  'build/index.htm',
  'out/index.html',
  'out/index.htm',
];

const JS_PREFIX_KEYWORDS = new Set([
  'return',
  'throw',
  'typeof',
  'void',
  'delete',
  'await',
  'yield',
  'case',
  'default',
  'else',
  'in',
  'of',
  'instanceof',
  'new',
  'export',
]);

const JS_PRE_REGEX_OPERATORS = new Set([
  '(', '[', '{', ',', ';', ':', '?', '=', '!', '~', '&', '|', '^', '+', '-', '*', '%', '<', '>', '/', '=>',
]);

export function normalizeBundlePosixPath(raw: string): string {
  const unified = raw.replace(/\\/g, '/').trim();
  const parts: string[] = [];
  for (const part of unified.split('/')) {
    if (!part || part === '.') continue;
    parts.push(part);
  }
  return parts.join('/');
}

export function isIgnoredBundlePath(relPath: string): boolean {
  const clean = normalizeBundlePosixPath(relPath);
  if (!clean) return true;
  const segments = clean.split('/');
  for (const seg of segments) {
    if (!seg) return true;
    if (seg.startsWith('.')) return true;
    if (IGNORED_EXACT_SEGMENTS.has(seg.toLowerCase())) return true;
  }
  return false;
}

export function isAllowedHtmlBundlePath(relPath: string): boolean {
  if (!relPath || relPath.includes('\0') || relPath.includes(':')) return false;
  if (relPath.replace(/\\/g, '/').split('/').some(seg => seg === '..')) return false;
  const clean = normalizeBundlePosixPath(relPath);
  if (!clean || clean.length > 300 || isIgnoredBundlePath(clean)) return false;
  const ext = extnamePosix(clean).slice(1).toLowerCase();
  if (!ext) return true;
  return ALLOWED_HTML_BUNDLE_EXTENSIONS.has(ext);
}

/**
 * Checks whether an entry HTML's `<script src="...">` points to an uncompiled source file
 * (such as `.ts`, `.tsx`, `.jsx`, `.vue`, `.svelte`) present in the raw upload paths.
 */
export function extractHtmlUncompiledEntryRefs(
  entryHtml: string,
  entryPath: string,
  rawInputPaths: Iterable<string>,
): string[] {
  const normalizedRaw = [...rawInputPaths].map(normalizeBundlePosixPath).filter(Boolean);
  if (normalizedRaw.length === 0) return [];

  const candidateLookup = new Map<string, string>();
  const register = (key: string, orig: string) => {
    if (!candidateLookup.has(key)) candidateLookup.set(key, orig);
    const lower = key.toLowerCase();
    if (!candidateLookup.has(lower)) candidateLookup.set(lower, orig);
  };
  for (const raw of normalizedRaw) {
    register(raw, raw);
  }
  // Also allow matching unwrapped relative refs when rawInputPaths still carry a single top-level wrapper folder.
  const firstSegments = new Set(normalizedRaw.map(p => (p.includes('/') ? p.slice(0, p.indexOf('/')) : p)));
  if (firstSegments.size === 1) {
    const onlySeg = [...firstSegments][0]!;
    const prefix = `${onlySeg}/`;
    if (normalizedRaw.every(p => p.startsWith(prefix))) {
      for (const raw of normalizedRaw) {
        register(raw.slice(prefix.length), raw);
      }
    }
  }

  const stripped = entryHtml.replace(/<!--[\s\S]*?-->/g, '');
  const entryDir = dirnamePosix(normalizeBundlePosixPath(entryPath));
  const matched: string[] = [];
  const seen = new Set<string>();

  for (const match of stripped.matchAll(/<script\b([^>]*)>/gi)) {
    const src = readAttrValue(match[1] ?? '', 'src');
    if (!src || isRemoteOrSpecialUri(src)) continue;
    const clean = stripQueryAndHash(src);
    if (!clean || !UNCOMPILED_EXT_RE.test(clean)) continue;
    const target = clean.startsWith('/')
      ? normalizePosixSegments(clean.replace(/^\/+/, ''))
      : normalizePosixSegments(entryDir ? `${entryDir}/${clean}` : clean);
    if (!target) continue;
    const hit = candidateLookup.get(target) ?? candidateLookup.get(target.toLowerCase());
    if (hit && !seen.has(hit)) {
      seen.add(hit);
      matched.push(hit);
    }
  }
  return matched.sort((a, b) => a.localeCompare(b));
}

function dirnamePosix(relPath: string): string {
  const idx = relPath.lastIndexOf('/');
  return idx <= 0 ? '' : relPath.slice(0, idx);
}

function extnamePosix(relPath: string): string {
  const baseStart = relPath.lastIndexOf('/') + 1;
  const dot = relPath.lastIndexOf('.');
  return dot > baseStart ? relPath.slice(dot).toLowerCase() : '';
}

function basenamePosix(relPath: string): string {
  const idx = relPath.lastIndexOf('/');
  return idx < 0 ? relPath : relPath.slice(idx + 1);
}

function normalizePosixSegments(raw: string): string | null {
  const parts = raw.replace(/\\/g, '/').split('/');
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (stack.length === 0) return null;
      stack.pop();
    } else {
      stack.push(part);
    }
  }
  return stack.join('/');
}

function stripQueryAndHash(rawRef: string): string {
  let clean = rawRef.trim();
  const qIdx = clean.indexOf('?');
  const hIdx = clean.indexOf('#');
  let cut = clean.length;
  if (qIdx >= 0 && qIdx < cut) cut = qIdx;
  if (hIdx >= 0 && hIdx < cut) cut = hIdx;
  clean = clean.slice(0, cut).trim();
  if (!clean) return '';
  try {
    return decodeURIComponent(clean);
  } catch {
    return clean;
  }
}

function isRemoteOrSpecialUri(rawRef: string): boolean {
  const trimmed = rawRef.trim();
  if (!trimmed) return true;
  return REMOTE_OR_SPECIAL_URI_RE.test(trimmed);
}

function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

function looksLikeTiledXml(content: string): boolean {
  const head = content.slice(0, 400).trimStart();
  return /^<\?xml\b/i.test(head) || /^<tileset\b/i.test(head);
}

export function findUncompiledSourceFiles(
  paths: Iterable<string>,
  readText?: (relPath: string) => string | undefined,
): string[] {
  const hits: string[] = [];
  for (const relPath of paths) {
    const ext = extnamePosix(relPath);
    if (!UNCOMPILED_EXT_RE.test(ext)) continue;
    if (ext === '.tsx' && readText) {
      const content = readText(relPath);
      if (content && looksLikeTiledXml(content)) {
        continue;
      }
    }
    hits.push(relPath);
  }
  return hits.sort((a, b) => a.localeCompare(b));
}

function unwrapSingleRootFromPaths(
  paths: readonly string[],
): { prefix: string | null; mapped: Map<string, string> } {
  const mapped = new Map<string, string>();
  if (paths.length === 0) return { prefix: null, mapped };

  const hasRootHtml = paths.some(p => !p.includes('/') && /\.html?$/i.test(p));
  if (hasRootHtml) {
    for (const p of paths) mapped.set(p, p);
    return { prefix: null, mapped };
  }

  const firstSegments = new Set<string>();
  for (const p of paths) {
    const slash = p.indexOf('/');
    firstSegments.add(slash >= 0 ? p.slice(0, slash) : p);
  }

  if (firstSegments.size === 1) {
    const onlySeg = [...firstSegments][0]!;
    const prefixWithSlash = `${onlySeg}/`;
    if (paths.every(p => p.startsWith(prefixWithSlash) && p.length > prefixWithSlash.length)) {
      for (const p of paths) {
        mapped.set(p, p.slice(prefixWithSlash.length));
      }
      return { prefix: onlySeg, mapped };
    }
  }

  for (const p of paths) mapped.set(p, p);
  return { prefix: null, mapped };
}

function computeCommonDirectoryPrefix(paths: readonly string[]): string | null {
  if (paths.length === 0) return null;
  const firstSlash = paths[0]!.indexOf('/');
  if (firstSlash <= 0) return null;
  const firstSeg = paths[0]!.slice(0, firstSlash);
  const prefix = `${firstSeg}/`;
  if (paths.every(p => p.startsWith(prefix) && p.length > prefix.length)) {
    return firstSeg;
  }
  return null;
}

function htmlHasUncompiledScriptRef(html: string): boolean {
  const stripped = html.replace(/<!--[\s\S]*?-->/g, '');
  const scriptRe = /<script\b([^>]*)>/gi;
  for (const match of stripped.matchAll(scriptRe)) {
    const attrs = match[1] ?? '';
    const srcMatch = UNCOMPILED_SCRIPT_ATTR_RE.exec(attrs);
    const src = srcMatch?.[1] ?? srcMatch?.[2] ?? srcMatch?.[3] ?? '';
    if (!src) continue;
    const clean = stripQueryAndHash(src);
    if (UNCOMPILED_EXT_RE.test(clean)) return true;
  }
  return false;
}

async function pickEntryHtmlPath(
  candidatePaths: readonly string[],
  lookupExact: ReadonlyMap<string, string>,
  readTextByPath: (relPath: string) => Promise<string>,
  requestedEntry?: string,
): Promise<string> {
  if (requestedEntry?.trim()) {
    const clean = normalizeBundlePosixPath(requestedEntry);
    const hit = lookupExact.get(clean) ?? lookupExact.get(clean.toLowerCase());
    if (hit && /\.html?$/i.test(hit)) return hit;
    const lowerMap = new Map<string, string>();
    for (const p of candidatePaths) lowerMap.set(p.toLowerCase(), p);
    const ciHit = lowerMap.get(clean.toLowerCase());
    if (ciHit && /\.html?$/i.test(ciHit)) return ciHit;
  }

  const htmlCandidates = candidatePaths
    .filter(p => /\.html?$/i.test(p))
    .sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));

  if (htmlCandidates.length === 0) {
    throw new Error('MISSING_HTML_ENTRY: HTML upload must include an .html or .htm entry file');
  }

  const rootIndex = htmlCandidates.find(p => /^index\.html?$/i.test(p));
  if (rootIndex) {
    const builtCandidates = ROOT_BUILT_ENTRY_CANDIDATES
      .map(c => htmlCandidates.find(p => p.toLowerCase() === c))
      .filter((p): p is string => Boolean(p));
    if (builtCandidates.length > 0) {
      const rootHtml = await readTextByPath(rootIndex).catch(() => '');
      if (htmlHasUncompiledScriptRef(rootHtml)) {
        for (const builtPath of builtCandidates) {
          const builtHtml = await readTextByPath(builtPath).catch(() => '');
          if (!htmlHasUncompiledScriptRef(builtHtml)) {
            return builtPath;
          }
        }
      }
    }
    return rootIndex;
  }

  const shallowIndex = htmlCandidates.find(p => /(?:^|\/)index\.html?$/i.test(p));
  if (shallowIndex) return shallowIndex;

  return htmlCandidates[0]!;
}

type BundleResolver = {
  resolveExact(fromDir: string, rawRef: string, probeDirs?: readonly string[]): string | null;
  resolveModule(fromDir: string, specifier: string, importerRelPath: string, importMaps: readonly ImportMapData[]): string | null;
  resolvePattern(fromDir: string, rawPrefix: string, rawSuffix: string, probeDirs?: readonly string[]): string[];
  matchStaticCandidate(candidate: string): string | null;
};

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function createBundleResolver(
  allPaths: readonly string[],
  entryPath: string,
): BundleResolver {
  const exactSet = new Set(allPaths);
  const lowerToExact = new Map<string, string>();
  for (const p of allPaths) {
    const lower = p.toLowerCase();
    if (!lowerToExact.has(lower)) lowerToExact.set(lower, p);
  }
  const entryDir = dirnamePosix(entryPath);

  const matchStaticCandidate = (candidate: string): string | null => {
    const norm = normalizePosixSegments(candidate);
    if (!norm) return null;
    if (exactSet.has(norm)) return norm;
    return lowerToExact.get(norm.toLowerCase()) ?? null;
  };

  const resolveExact = (
    fromDir: string,
    rawRef: string,
    extraDirs: readonly string[] = [],
  ): string | null => {
    const clean = stripQueryAndHash(rawRef);
    if (!clean || isRemoteOrSpecialUri(clean)) return null;

    const searchDirs: string[] = [];
    const pushDir = (d: string) => {
      if (!searchDirs.includes(d)) searchDirs.push(d);
    };

    if (clean.startsWith('/')) {
      const rootStripped = clean.replace(/^\/+/, '');
      const rootHit = matchStaticCandidate(rootStripped);
      if (rootHit) return rootHit;
      if (entryDir) {
        const entryScopedHit = matchStaticCandidate(`${entryDir}/${rootStripped}`);
        if (entryScopedHit) return entryScopedHit;
      }
      return null;
    }

    pushDir(fromDir);
    for (const d of extraDirs) pushDir(d);
    if (entryDir) pushDir(entryDir);
    pushDir('');

    for (const dir of searchDirs) {
      const combined = dir ? `${dir}/${clean}` : clean;
      const hit = matchStaticCandidate(combined);
      if (hit) return hit;
    }
    return null;
  };

  const lookupImportMapTable = (
    table: Record<string, string> | undefined,
    specifiers: string[],
    entryDirUrl: string,
  ): string | null => {
    if (!table) return null;
    let prefixMatch: [number, string] | null = null;
    for (const [rawKey, target] of Object.entries(table)) {
      if (typeof target !== 'string') continue;
      const normalizedKey = /^(?:\.{1,2}\/|\/)/.test(rawKey)
        ? new URL(rawKey, entryDirUrl).href
        : rawKey;
      for (const spec of specifiers) {
        if (spec === normalizedKey) return target;
        if (
          normalizedKey.endsWith('/')
          && spec.startsWith(normalizedKey)
          && (!prefixMatch || normalizedKey.length > prefixMatch[0])
        ) {
          prefixMatch = [normalizedKey.length, target + spec.slice(normalizedKey.length)];
        }
      }
    }
    return prefixMatch?.[1] ?? null;
  };

  const resolveImportMap = (
    specifier: string,
    importerRelPath: string,
    importMaps: readonly ImportMapData[],
  ): string | null => {
    if (importMaps.length === 0) return null;
    const base = 'https://om.local/';
    const entryDirUrl = new URL(entryDir ? `${entryDir}/` : '', base).href;
    const importerUrl = new URL(importerRelPath, base).href;
    const specifiers = /^(?:\.{1,2}\/|\/)/.test(specifier)
      ? [specifier, new URL(specifier, importerUrl).href]
      : [specifier];

    for (const map of importMaps) {
      const scopes = Object.entries(map.scopes ?? {})
        .map(([scope, table]) => [new URL(scope, entryDirUrl).href, table] as const)
        .sort((a, b) => b[0].length - a[0].length);
      for (const [scopeUrl, table] of scopes) {
        if (importerUrl.startsWith(scopeUrl)) {
          const hit = lookupImportMapTable(table, specifiers, entryDirUrl);
          if (hit !== null) return hit;
        }
      }
      const topHit = lookupImportMapTable(map.imports, specifiers, entryDirUrl);
      if (topHit !== null) return topHit;
    }
    return null;
  };

  const probeModuleFile = (dir: string, spec: string): string | null => {
    const clean = stripQueryAndHash(spec);
    if (!clean || isRemoteOrSpecialUri(clean)) return null;
    const bases: string[] = [];
    if (clean.startsWith('/')) {
      const stripped = clean.replace(/^\/+/, '');
      const rootNorm = normalizePosixSegments(stripped);
      if (rootNorm) bases.push(rootNorm);
      if (entryDir) {
        const scopedNorm = normalizePosixSegments(`${entryDir}/${stripped}`);
        if (scopedNorm && !bases.includes(scopedNorm)) bases.push(scopedNorm);
      }
    } else {
      const relNorm = normalizePosixSegments(dir ? `${dir}/${clean}` : clean);
      if (relNorm) bases.push(relNorm);
    }

    for (const base of bases) {
      const candidates = [
        base,
        `${base}.js`,
        `${base}.mjs`,
        `${base}.cjs`,
        `${base}.json`,
        `${base}/index.js`,
        `${base}/index.mjs`,
      ];
      for (const candidate of candidates) {
        const hit = matchStaticCandidate(candidate);
        if (hit) return hit;
      }
    }
    return null;
  };

  const resolveModule = (
    fromDir: string,
    specifier: string,
    importerRelPath: string,
    importMaps: readonly ImportMapData[],
  ): string | null => {
    const mapped = resolveImportMap(specifier, importerRelPath, importMaps);
    const candidateSpec = mapped ?? specifier;
    const searchDirs: string[] = [];
    if (mapped !== null) {
      searchDirs.push(entryDir, '');
    } else {
      searchDirs.push(fromDir);
      if (entryDir && entryDir !== fromDir) searchDirs.push(entryDir);
      if (fromDir !== '' && entryDir !== '') searchDirs.push('');
    }
    for (const dir of searchDirs) {
      const hit = probeModuleFile(dir, candidateSpec);
      if (hit) return hit;
    }
    return null;
  };

  const resolvePattern = (
    fromDir: string,
    rawPrefix: string,
    rawSuffix: string,
    extraDirs: readonly string[] = [],
  ): string[] => {
    const suffix = stripQueryAndHash(rawSuffix);
    if (!DYNAMIC_ASSET_SUFFIX_RE.test(suffix)) return [];
    const prefix = rawPrefix.trimStart();
    if (isRemoteOrSpecialUri(prefix)) return [];
    const meaningfulPrefix = prefix.replace(/^\.\//, '');
    if (!meaningfulPrefix.includes('/') && meaningfulPrefix.length < 2) {
      return [];
    }

    const baseDirs: string[] = [];
    if (prefix.startsWith('/')) {
      baseDirs.push('');
      if (entryDir) baseDirs.push(entryDir);
    } else {
      baseDirs.push(fromDir);
      for (const d of extraDirs) {
        if (!baseDirs.includes(d)) baseDirs.push(d);
      }
      if (entryDir && !baseDirs.includes(entryDir)) baseDirs.push(entryDir);
      if (!baseDirs.includes('')) baseDirs.push('');
    }

    const matched = new Set<string>();
    for (const dir of baseDirs) {
      const rawJoinedPrefix = prefix.startsWith('/')
        ? prefix.replace(/^\/+/, '')
        : dir
          ? `${dir}/${prefix}`
          : prefix;
      const trailingSlash = rawJoinedPrefix.endsWith('/');
      const normPrefix = normalizePosixSegments(rawJoinedPrefix);
      if (normPrefix === null) continue;
      const finalPrefix = normPrefix && trailingSlash ? `${normPrefix}/` : normPrefix;
      const re = new RegExp(`^${escapeRegExp(finalPrefix)}.*${escapeRegExp(suffix)}$`, 'i');
      for (const p of allPaths) {
        if (re.test(p)) matched.add(p);
      }
    }
    return [...matched];
  };

  return {
    resolveExact,
    resolveModule,
    resolvePattern,
    matchStaticCandidate,
  };
}

function readAttrValue(attrs: string, name: string): string | null {
  const re = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');
  const match = re.exec(attrs);
  if (!match) return null;
  return (match[1] ?? match[2] ?? match[3] ?? '').trim();
}

function parseSrcsetUrls(raw: string): string[] {
  const out: string[] = [];
  for (const part of raw.split(',')) {
    const candidate = part.trim();
    if (!candidate) continue;
    if (/^data:/i.test(candidate)) continue;
    const firstSpace = candidate.search(/\s/);
    const urlPart = firstSpace >= 0 ? candidate.slice(0, firstSpace) : candidate;
    if (urlPart) out.push(urlPart);
  }
  return out;
}

function extractCssUrls(
  css: string,
  fromCssPath: string,
  resolver: BundleResolver,
  extraDirs: readonly string[] = [],
): string[] {
  const cssDir = dirnamePosix(fromCssPath);
  const cleaned = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const found = new Set<string>();

  const addRef = (rawRef: string) => {
    const hit = resolver.resolveExact(cssDir, rawRef, extraDirs);
    if (hit) found.add(hit);
  };

  for (const match of cleaned.matchAll(/@import\s+(?:url\(\s*)?(?:"([^"]*)"|'([^']*)'|([^)\s;"']+))/gi)) {
    const raw = (match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (raw) addRef(raw);
  }

  for (const match of cleaned.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s"']+))\s*\)/gi)) {
    const raw = (match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (raw) addRef(raw);
  }

  for (const match of cleaned.matchAll(/(?:-webkit-)?image-set\(\s*([\s\S]*?)\)/gi)) {
    const body = match[1] ?? '';
    for (const strMatch of body.matchAll(/(?:"([^"]*)"|'([^']*)')/g)) {
      const raw = (strMatch[1] ?? strMatch[2] ?? '').trim();
      if (raw) addRef(raw);
    }
  }

  return [...found];
}

type JsToken =
  | { kind: 'id'; text: string; start: number; end: number }
  | { kind: 'str'; value: string; start: number; end: number }
  | { kind: 'tpl'; quasis: string[]; hasExpr: boolean; start: number; end: number }
  | { kind: 'op'; text: string; start: number; end: number };

function scanJsTokens(code: string): JsToken[] {
  const tokens: JsToken[] = [];
  const len = code.length;
  let i = 0;

  const lastToken = () => tokens[tokens.length - 1];
  const regexAllowedBefore = (): boolean => {
    const prev = lastToken();
    if (!prev) return true;
    if (prev.kind === 'op') return JS_PRE_REGEX_OPERATORS.has(prev.text);
    if (prev.kind === 'id') return JS_PREFIX_KEYWORDS.has(prev.text);
    return false;
  };

  const readEscapeChar = (): string => {
    i += 1;
    if (i >= len) return '';
    const ch = code[i]!;
    i += 1;
    if (ch === 'n') return '\n';
    if (ch === 'r') return '\r';
    if (ch === 't') return '\t';
    if (ch === 'x' && i + 2 <= len) {
      const hex = code.slice(i, i + 2);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        i += 2;
        return String.fromCharCode(parseInt(hex, 16));
      }
    }
    if (ch === 'u' && i < len) {
      if (code[i] === '{') {
        const close = code.indexOf('}', i + 1);
        if (close > i + 1 && close - i <= 8) {
          const hex = code.slice(i + 1, close);
          if (/^[0-9a-fA-F]+$/.test(hex)) {
            i = close + 1;
            return String.fromCodePoint(parseInt(hex, 16));
          }
        }
      } else if (i + 4 <= len) {
        const hex = code.slice(i, i + 4);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          i += 4;
          return String.fromCharCode(parseInt(hex, 16));
        }
      }
    }
    return ch;
  };

  const readTemplate = () => {
    const start = i;
    i += 1; // skip `
    const quasis: string[] = [];
    let current = '';
    let hasExpr = false;

    while (i < len) {
      const ch = code[i]!;
      if (ch === '`') {
        i += 1;
        quasis.push(current);
        tokens.push({ kind: 'tpl', quasis, hasExpr, start, end: i });
        return;
      }
      if (ch === '\\') {
        current += readEscapeChar();
        continue;
      }
      if (ch === '$' && code[i + 1] === '{') {
        hasExpr = true;
        quasis.push(current);
        current = '';
        i += 2;
        let braceDepth = 1;
        while (i < len && braceDepth > 0) {
          const inner = code[i]!;
          if (inner === '{') {
            braceDepth += 1;
            i += 1;
          } else if (inner === '}') {
            braceDepth -= 1;
            i += 1;
          } else if (inner === "'" || inner === '"') {
            const quote = inner;
            i += 1;
            while (i < len && code[i] !== quote) {
              if (code[i] === '\\') i += 2;
              else i += 1;
            }
            if (i < len) i += 1;
          } else if (inner === '`') {
            readTemplate();
          } else if (inner === '/' && code[i + 1] === '/') {
            const nl = code.indexOf('\n', i + 2);
            i = nl < 0 ? len : nl + 1;
          } else if (inner === '/' && code[i + 1] === '*') {
            const close = code.indexOf('*/', i + 2);
            i = close < 0 ? len : close + 2;
          } else {
            i += 1;
          }
        }
        continue;
      }
      current += ch;
      i += 1;
    }

    quasis.push(current);
    tokens.push({ kind: 'tpl', quasis, hasExpr, start, end: i });
  };

  while (i < len) {
    const ch = code[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i += 1;
      continue;
    }

    if (ch === '/') {
      const next = code[i + 1];
      if (next === '/') {
        const nl = code.indexOf('\n', i + 2);
        i = nl < 0 ? len : nl + 1;
        continue;
      }
      if (next === '*') {
        const close = code.indexOf('*/', i + 2);
        i = close < 0 ? len : close + 2;
        continue;
      }
      if (regexAllowedBefore()) {
        i += 1;
        let inClass = false;
        while (i < len) {
          const rc = code[i]!;
          if (rc === '\\') {
            i += 2;
            continue;
          }
          if (rc === '[') inClass = true;
          else if (rc === ']') inClass = false;
          else if (rc === '/' && !inClass) {
            i += 1;
            while (i < len && /[a-zA-Z]/.test(code[i]!)) i += 1;
            break;
          } else if (rc === '\n' || rc === '\r') {
            break;
          }
          i += 1;
        }
        tokens.push({ kind: 'id', text: '<regex>', start: i, end: i });
        continue;
      }
    }

    if (ch === "'" || ch === '"') {
      const quote = ch;
      const start = i;
      i += 1;
      let val = '';
      while (i < len) {
        const sc = code[i]!;
        if (sc === quote) {
          i += 1;
          break;
        }
        if (sc === '\\') {
          val += readEscapeChar();
          continue;
        }
        if (sc === '\n' || sc === '\r') break;
        val += sc;
        i += 1;
      }
      tokens.push({ kind: 'str', value: val, start, end: i });
      continue;
    }

    if (ch === '`') {
      readTemplate();
      continue;
    }

    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < len && /[A-Za-z0-9_$]/.test(code[i]!)) i += 1;
      tokens.push({ kind: 'id', text: code.slice(start, i), start, end: i });
      continue;
    }

    if (/[0-9]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < len && /[0-9a-fA-FxXoObBn._]/.test(code[i]!)) i += 1;
      tokens.push({ kind: 'id', text: '<num>', start, end: i });
      continue;
    }

    if (ch === '=' && code[i + 1] === '>') {
      tokens.push({ kind: 'op', text: '=>', start: i, end: i + 2 });
      i += 2;
      continue;
    }

    tokens.push({ kind: 'op', text: ch, start: i, end: i + 1 });
    i += 1;
  }

  return tokens;
}

function isModuleSpecPosition(tokens: readonly JsToken[], idx: number): boolean {
  const prev = idx > 0 ? tokens[idx - 1] : undefined;
  const prev2 = idx > 1 ? tokens[idx - 2] : undefined;
  const prev3 = idx > 2 ? tokens[idx - 3] : undefined;
  const prev4 = idx > 3 ? tokens[idx - 4] : undefined;

  if (prev?.kind === 'id' && (prev.text === 'from' || prev.text === 'import')) {
    return true;
  }
  if (
    prev?.kind === 'op' && prev.text === '('
    && prev2?.kind === 'id'
    && (prev2.text === 'import' || prev2.text === 'require' || prev2.text === 'Worker' || prev2.text === 'SharedWorker' || prev2.text === 'importScripts')
  ) {
    return true;
  }
  if (
    prev?.kind === 'op' && prev.text === '('
    && prev2?.kind === 'id' && prev2.text === 'register'
    && prev3?.kind === 'op' && prev3.text === '.'
    && prev4?.kind === 'id' && prev4.text === 'serviceWorker'
  ) {
    return true;
  }
  if (
    prev?.kind === 'op' && prev.text === '('
    && prev2?.kind === 'id' && prev2.text === 'URL'
  ) {
    return true;
  }
  return false;
}

function looksLikeExplicitAssetString(val: string): boolean {
  if (!val || val.length > 260 || /[\r\n]/.test(val)) return false;
  if (isRemoteOrSpecialUri(val)) return false;
  return val.startsWith('./') || val.startsWith('../') || val.startsWith('/') || STRING_WITH_EXTENSION_RE.test(val);
}

function extractJsReferences(
  code: string,
  fromJsPath: string,
  entryPath: string,
  importMaps: readonly ImportMapData[],
  resolver: BundleResolver,
): string[] {
  const jsDir = dirnamePosix(fromJsPath);
  const entryDir = dirnamePosix(entryPath);
  const tokens = scanJsTokens(code);
  const found = new Set<string>();
  const extraDirs = entryDir ? [entryDir] : [];

  const addSpec = (spec: string) => {
    const modHit = resolver.resolveModule(jsDir, spec, fromJsPath, importMaps);
    if (modHit) found.add(modHit);
    const assetHit = resolver.resolveExact(jsDir, spec, extraDirs);
    if (assetHit) found.add(assetHit);
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok.kind === 'str') {
      const val = tok.value;
      if (isModuleSpecPosition(tokens, i)) {
        addSpec(val);
      } else if (looksLikeExplicitAssetString(val)) {
        const hit = resolver.resolveExact(jsDir, val, extraDirs);
        if (hit) found.add(hit);
      }

      // Check `'prefix' + expr + '.ext'` string concatenation around '+' operators
      const nextOp = tokens[i + 1];
      if (nextOp?.kind === 'op' && nextOp.text === '+') {
        for (let j = i + 2; j < Math.min(tokens.length, i + 10); j += 1) {
          const tail = tokens[j]!;
          if (tail.kind === 'op' && (tail.text === ';' || tail.text === ',' || tail.text === ')' || tail.text === '}')) {
            break;
          }
          const prevBeforeTail = tokens[j - 1];
          if (
            tail.kind === 'str'
            && prevBeforeTail?.kind === 'op' && prevBeforeTail.text === '+'
            && DYNAMIC_ASSET_SUFFIX_RE.test(stripQueryAndHash(tail.value))
          ) {
            for (const matched of resolver.resolvePattern(jsDir, val, tail.value, extraDirs)) {
              found.add(matched);
            }
          }
        }
      }
      continue;
    }

    if (tok.kind === 'tpl') {
      if (!tok.hasExpr && tok.quasis.length === 1) {
        const single = tok.quasis[0]!;
        if (isModuleSpecPosition(tokens, i)) {
          addSpec(single);
        } else if (looksLikeExplicitAssetString(single)) {
          const hit = resolver.resolveExact(jsDir, single, extraDirs);
          if (hit) found.add(hit);
        }
      } else if (tok.hasExpr && tok.quasis.length >= 2) {
        const prefix = tok.quasis[0] ?? '';
        const suffix = tok.quasis[tok.quasis.length - 1] ?? '';
        for (const matched of resolver.resolvePattern(jsDir, prefix, suffix, extraDirs)) {
          found.add(matched);
        }
      }
    }
  }

  return [...found];
}

function collectImportMapUrls(map: ImportMapData, baseDir: string, resolver: BundleResolver, found: Set<string>) {
  for (const target of Object.values(map.imports ?? {})) {
    if (typeof target !== 'string' || target.endsWith('/')) continue;
    const hit = resolver.resolveExact(baseDir, target);
    if (hit) found.add(hit);
  }
  for (const scopeTable of Object.values(map.scopes ?? {})) {
    for (const target of Object.values(scopeTable ?? {})) {
      if (typeof target !== 'string' || target.endsWith('/')) continue;
      const hit = resolver.resolveExact(baseDir, target);
      if (hit) found.add(hit);
    }
  }
}

const URL_ATTRS_TO_CHECK = [
  'src',
  'href',
  'xlink:href',
  'poster',
  'data',
  'data-src',
  'data-href',
  'data-poster',
  'data-bg',
  'data-background',
  'data-background-image',
  'data-url',
  'data-model',
  'data-file',
  'data-asset',
];

const SRCSET_ATTRS = ['srcset', 'imagesrcset', 'data-srcset'];
const STATIC_ASSET_TAGS = new Set(['script', 'img', 'source', 'audio', 'video', 'iframe', 'embed', 'track']);
const STATIC_LINK_RELS = new Set(['stylesheet', 'icon', 'shortcut icon', 'apple-touch-icon', 'manifest', 'modulepreload', 'preload']);

function extractHtmlReferences(
  html: string,
  fromHtmlPath: string,
  entryPath: string,
  importMaps: ImportMapData[],
  resolver: BundleResolver,
  filteredPathsLookup?: ReadonlySet<string>,
): { refs: string[]; missingRefs: string[] } {
  const htmlDir = dirnamePosix(fromHtmlPath);
  const entryDir = dirnamePosix(entryPath);
  const found = new Set<string>();
  const missing: string[] = [];

  // 1. Parse raw <script> and <style> blocks first, blanking them out so HTML comment stripping
  //    never corrupts JS/CSS code containing `<!--`.
  const htmlComments: Array<[number, number]> = [];
  for (const m of html.matchAll(/<!--[\s\S]*?-->/g)) {
    const start = m.index ?? 0;
    htmlComments.push([start, start + m[0].length]);
  }
  const insideComment = (idx: number) => htmlComments.some(([s, e]) => idx >= s && idx < e);

  // Extract <base href="..."> before scanning tags so baseDir applies consistently.
  let baseDir = htmlDir;
  for (const match of html.matchAll(/<base\b([^>]*)>/gi)) {
    if (insideComment(match.index ?? 0)) continue;
    const href = readAttrValue(match[1] ?? '', 'href');
    if (href && !isRemoteOrSpecialUri(href)) {
      const clean = stripQueryAndHash(href).replace(/\/+$/, '');
      if (href.startsWith('/')) {
        baseDir = normalizePosixSegments(clean.replace(/^\/+/, '')) ?? '';
      } else {
        baseDir = normalizePosixSegments(htmlDir ? `${htmlDir}/${clean}` : clean) ?? htmlDir;
      }
      break;
    }
  }

  const inlineStyleBodies: string[] = [];
  const inlineScriptBlocks: Array<{ type: string; body: string }> = [];

  for (const match of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi)) {
    if (insideComment(match.index ?? 0)) continue;
    if (match[1]) inlineStyleBodies.push(match[1]);
  }

  for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    if (insideComment(match.index ?? 0)) continue;
    const attrs = match[1] ?? '';
    const type = (readAttrValue(attrs, 'type') ?? '').trim().toLowerCase();
    const body = match[2] ?? '';
    if (type === 'importmap') {
      try {
        const parsed = JSON.parse(body) as ImportMapData;
        if (parsed && typeof parsed === 'object') {
          importMaps.push(parsed);
          collectImportMapUrls(parsed, baseDir, resolver, found);
        }
      } catch {
        // Ignore invalid importmap JSON safely.
      }
    } else if (body.trim()) {
      inlineScriptBlocks.push({ type, body });
    }
  }

  const strippedHtml = html
    .replace(/<script\b([^>]*)>[\s\S]*?<\/script\s*>/gi, (_match, attrs: string) => `<script${attrs}></script>`)
    .replace(/<style\b([^>]*)>[\s\S]*?<\/style\s*>/gi, (_match, attrs: string) => `<style${attrs}></style>`)
    .replace(/<!--[\s\S]*?-->/g, '');

  const resolveLinkTarget = (rawRef: string): string | null => {
    const direct = resolver.resolveExact(baseDir, rawRef);
    if (direct) return direct;
    const clean = stripQueryAndHash(rawRef);
    if (!clean || isRemoteOrSpecialUri(clean)) return null;
    if (clean.endsWith('/') || !extnamePosix(clean)) {
      const stripped = clean.replace(/\/+$/, '');
      for (const suffix of ['index.html', 'index.htm']) {
        const candidate = stripped ? `${stripped}/${suffix}` : suffix;
        const dirHit = resolver.resolveExact(baseDir, candidate);
        if (dirHit) return dirHit;
      }
    }
    return null;
  };

  const isFilteredTarget = (dir: string, rawRef: string): boolean => {
    if (!filteredPathsLookup || filteredPathsLookup.size === 0) return false;
    const clean = stripQueryAndHash(rawRef);
    if (!clean || isRemoteOrSpecialUri(clean)) return false;
    const candidates: string[] = [];
    if (clean.startsWith('/')) {
      const stripped = normalizePosixSegments(clean.replace(/^\/+/, ''));
      if (stripped) candidates.push(stripped);
      if (entryDir) {
        const scoped = normalizePosixSegments(`${entryDir}/${clean.replace(/^\/+/, '')}`);
        if (scoped) candidates.push(scoped);
      }
    } else {
      for (const searchDir of [dir, entryDir, '']) {
        const norm = normalizePosixSegments(searchDir ? `${searchDir}/${clean}` : clean);
        if (norm) candidates.push(norm);
      }
    }
    return candidates.some(c => filteredPathsLookup.has(c) || filteredPathsLookup.has(c.toLowerCase()));
  };

  for (const tagMatch of strippedHtml.matchAll(/<([a-z][a-z0-9-]*)\b([^>]*)>/gi)) {
    const tag = (tagMatch[1] ?? '').toLowerCase();
    const attrs = tagMatch[2] ?? '';
    if (!attrs) continue;

    for (const attr of URL_ATTRS_TO_CHECK) {
      const rawVal = readAttrValue(attrs, attr);
      if (!rawVal || isRemoteOrSpecialUri(rawVal)) continue;

      const hit = attr === 'href' && tag === 'a'
        ? resolveLinkTarget(rawVal)
        : resolver.resolveExact(baseDir, rawVal);
      if (hit) {
        found.add(hit);
      } else if (!isFilteredTarget(baseDir, rawVal)) {
        const isStaticAssetRef =
          (STATIC_ASSET_TAGS.has(tag) && (attr === 'src' || attr === 'poster' || attr === 'data'))
          || (tag === 'link' && attr === 'href' && STATIC_LINK_RELS.has((readAttrValue(attrs, 'rel') ?? '').toLowerCase()));
        if (isStaticAssetRef) {
          missing.push(rawVal);
        }
      }
    }

    for (const srcsetAttr of SRCSET_ATTRS) {
      const rawSrcset = readAttrValue(attrs, srcsetAttr);
      if (!rawSrcset) continue;
      for (const candidate of parseSrcsetUrls(rawSrcset)) {
        if (isRemoteOrSpecialUri(candidate)) continue;
        const hit = resolver.resolveExact(baseDir, candidate);
        if (hit) found.add(hit);
        else if (!isFilteredTarget(baseDir, candidate)) missing.push(candidate);
      }
    }

    if (tag === 'meta') {
      const metaKey = (readAttrValue(attrs, 'property') ?? readAttrValue(attrs, 'name') ?? '').toLowerCase();
      if (
        metaKey === 'og:image'
        || metaKey === 'twitter:image'
        || metaKey === 'msapplication-tileimage'
        || metaKey === 'msapplication-config'
      ) {
        const content = readAttrValue(attrs, 'content');
        if (content && !isRemoteOrSpecialUri(content)) {
          const hit = resolver.resolveExact(baseDir, content);
          if (hit) found.add(hit);
        }
      }
    }

    const inlineStyle = readAttrValue(attrs, 'style');
    if (inlineStyle && /url\s*\(/i.test(inlineStyle)) {
      for (const cssRef of extractCssUrls(inlineStyle, fromHtmlPath, resolver, baseDir !== htmlDir ? [baseDir] : [])) {
        found.add(cssRef);
      }
    }
  }

  for (const styleBody of inlineStyleBodies) {
    for (const cssRef of extractCssUrls(styleBody, fromHtmlPath, resolver, baseDir !== htmlDir ? [baseDir] : [])) {
      found.add(cssRef);
    }
  }

  for (const block of inlineScriptBlocks) {
    if (block.type === 'application/json' || block.type === 'application/ld+json') {
      for (const jsonRef of extractJsonReferences(block.body, fromHtmlPath, entryPath, resolver)) {
        found.add(jsonRef);
      }
      continue;
    }
    if (block.type && !block.type.includes('javascript') && block.type !== 'module') {
      continue;
    }
    const virtualImporter = baseDir ? `${baseDir}/${basenamePosix(fromHtmlPath)}` : basenamePosix(fromHtmlPath);
    for (const jsRef of extractJsReferences(block.body, virtualImporter, entryPath, importMaps, resolver)) {
      found.add(jsRef);
    }
  }

  if (entryDir !== baseDir) {
    // No-op; resolver already includes entryDir fallback.
  }

  return { refs: [...found], missingRefs: missing };
}

function extractSvgReferences(
  svg: string,
  fromSvgPath: string,
  resolver: BundleResolver,
): string[] {
  const svgDir = dirnamePosix(fromSvgPath);
  const found = new Set<string>();
  const stripped = svg.replace(/<!--[\s\S]*?-->/g, '');

  for (const match of stripped.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi)) {
    for (const cssRef of extractCssUrls(match[1] ?? '', fromSvgPath, resolver)) {
      found.add(cssRef);
    }
  }

  for (const tagMatch of stripped.matchAll(/<[a-z][a-z0-9:-]*\b([^>]*)>/gi)) {
    const attrs = tagMatch[1] ?? '';
    for (const attr of ['href', 'xlink:href', 'src']) {
      const val = readAttrValue(attrs, attr);
      if (val && !isRemoteOrSpecialUri(val)) {
        const hit = resolver.resolveExact(svgDir, val);
        if (hit) found.add(hit);
      }
    }
    const inlineStyle = readAttrValue(attrs, 'style');
    if (inlineStyle && /url\s*\(/i.test(inlineStyle)) {
      for (const cssRef of extractCssUrls(inlineStyle, fromSvgPath, resolver)) {
        found.add(cssRef);
      }
    }
  }
  return [...found];
}

function extractWebManifestReferences(
  rawJson: string,
  fromPath: string,
  resolver: BundleResolver,
): string[] {
  const dir = dirnamePosix(fromPath);
  const found = new Set<string>();
  let parsed: any;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== 'object') return [];

  const add = (val: unknown) => {
    if (typeof val !== 'string' || isRemoteOrSpecialUri(val)) return;
    const hit = resolver.resolveExact(dir, val);
    if (hit) found.add(hit);
  };

  add(parsed.start_url);
  for (const list of [parsed.icons, parsed.screenshots]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) add(item?.src);
  }
  if (Array.isArray(parsed.shortcuts)) {
    for (const shortcut of parsed.shortcuts) {
      add(shortcut?.url);
      if (Array.isArray(shortcut?.icons)) {
        for (const icon of shortcut.icons) add(icon?.src);
      }
    }
  }
  return [...found];
}

function extractGltfReferences(rawJson: string, fromPath: string, resolver: BundleResolver): string[] {
  const dir = dirnamePosix(fromPath);
  const found = new Set<string>();
  let parsed: any;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== 'object') return [];
  for (const list of [parsed.buffers, parsed.images]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item?.uri === 'string' && !isRemoteOrSpecialUri(item.uri)) {
        const hit = resolver.resolveExact(dir, item.uri);
        if (hit) found.add(hit);
      }
    }
  }
  return [...found];
}

function extractJsonReferences(
  rawJson: string,
  fromPath: string,
  entryPath: string,
  resolver: BundleResolver,
): string[] {
  if (rawJson.length > 2 * 1024 * 1024) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return [];
  }
  const dir = dirnamePosix(fromPath);
  const entryDir = dirnamePosix(entryPath);
  const found = new Set<string>();
  const stack: unknown[] = [parsed];
  let visited = 0;

  while (stack.length > 0 && visited < 20_000) {
    const val = stack.pop();
    visited += 1;
    if (typeof val === 'string') {
      if (looksLikeExplicitAssetString(val)) {
        const hit = resolver.resolveExact(dir, val, entryDir ? [entryDir] : []);
        if (hit) found.add(hit);
      }
    } else if (Array.isArray(val)) {
      for (const item of val) stack.push(item);
    } else if (val && typeof val === 'object') {
      for (const item of Object.values(val)) stack.push(item);
    }
  }
  return [...found];
}

function extractDescriptorReferences(
  text: string,
  fromPath: string,
  entryPath: string,
  resolver: BundleResolver,
): string[] {
  const dir = dirnamePosix(fromPath);
  const entryDir = dirnamePosix(entryPath);
  const ext = extnamePosix(fromPath);
  const found = new Set<string>();

  if (ext === '.atlas') {
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.includes(':') || !DYNAMIC_ASSET_SUFFIX_RE.test(trimmed)) continue;
      const hit = resolver.resolveExact(dir, trimmed, entryDir ? [entryDir] : []);
      if (hit) found.add(hit);
    }
    return [...found];
  }

  if (ext === '.fnt') {
    for (const match of text.matchAll(/\bfile\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s]+))/gi)) {
      const raw = (match[1] ?? match[2] ?? match[3] ?? '').trim();
      if (raw && !isRemoteOrSpecialUri(raw)) {
        const hit = resolver.resolveExact(dir, raw, entryDir ? [entryDir] : []);
        if (hit) found.add(hit);
      }
    }
    return [...found];
  }

  // XML / TMX / PLIST / Tiled .tsx
  for (const attrMatch of text.matchAll(/\b(?:source|file|image|href|src)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
    const raw = (attrMatch[1] ?? attrMatch[2] ?? '').trim();
    if (raw && !isRemoteOrSpecialUri(raw)) {
      const hit = resolver.resolveExact(dir, raw, entryDir ? [entryDir] : []);
      if (hit) found.add(hit);
    }
  }
  for (const tagMatch of text.matchAll(/<string>([^<\r\n]{1,260})<\/string>/gi)) {
    const raw = (tagMatch[1] ?? '').trim();
    if (looksLikeExplicitAssetString(raw)) {
      const hit = resolver.resolveExact(dir, raw, entryDir ? [entryDir] : []);
      if (hit) found.add(hit);
    }
  }
  return [...found];
}

function isGraphTraversable(relPath: string): boolean {
  return GRAPH_TRAVERSABLE_EXTS.has(extnamePosix(relPath));
}

function extractDepsForFile(
  relPath: string,
  text: string,
  entryPath: string,
  importMaps: ImportMapData[],
  resolver: BundleResolver,
  filteredPathsLookup?: ReadonlySet<string>,
): { deps: string[]; missingRefs: string[] } {
  const ext = extnamePosix(relPath);
  if (ext === '.html' || ext === '.htm') {
    const res = extractHtmlReferences(text, relPath, entryPath, importMaps, resolver, filteredPathsLookup);
    return { deps: res.refs, missingRefs: res.missingRefs };
  }
  if (ext === '.css') {
    return { deps: extractCssUrls(text, relPath, resolver), missingRefs: [] };
  }
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
    return { deps: extractJsReferences(text, relPath, entryPath, importMaps, resolver), missingRefs: [] };
  }
  if (ext === '.svg') {
    return { deps: extractSvgReferences(text, relPath, resolver), missingRefs: [] };
  }
  if (ext === '.webmanifest' || basenamePosix(relPath).toLowerCase() === 'manifest.json') {
    return { deps: extractWebManifestReferences(text, relPath, resolver), missingRefs: [] };
  }
  if (ext === '.gltf') {
    return { deps: extractGltfReferences(text, relPath, resolver), missingRefs: [] };
  }
  if (ext === '.json') {
    return { deps: extractJsonReferences(text, relPath, entryPath, resolver), missingRefs: [] };
  }
  if (ext === '.atlas' || ext === '.fnt' || ext === '.tmx' || ext === '.plist' || ext === '.xml' || ext === '.tsx') {
    return { deps: extractDescriptorReferences(text, relPath, entryPath, resolver), missingRefs: [] };
  }
  return { deps: [], missingRefs: [] };
}

function finalizeSummary(input: {
  finalEntryPath: string;
  originalFileCount: number;
  originalBytes: number;
  keptFileCount: number;
  keptBytes: number;
  removedEntries: Array<{ path: string; size: number }>;
  missingRefs: string[];
  unwrappedPrefix: string | null;
  maxRemovedList: number;
}): HtmlBundleOptimizationSummary {
  const sortedRemoved = [...input.removedEntries].sort((a, b) => a.path.localeCompare(b.path));
  const removedBytes = sortedRemoved.reduce((sum, item) => sum + item.size, 0);
  const dedupMissing: string[] = [];
  const seenMissing = new Set<string>();
  for (const ref of input.missingRefs) {
    if (!seenMissing.has(ref)) {
      seenMissing.add(ref);
      dedupMissing.push(ref);
      if (dedupMissing.length >= 12) break;
    }
  }
  return {
    entryPath: input.finalEntryPath,
    originalFileCount: input.originalFileCount,
    originalBytes: input.originalBytes,
    keptFileCount: input.keptFileCount,
    keptBytes: input.keptBytes,
    removedFileCount: sortedRemoved.length,
    removedBytes,
    removedFiles: sortedRemoved.slice(0, input.maxRemovedList).map(item => item.path),
    missingLocalRefs: dedupMissing,
    ...(input.unwrappedPrefix ? { unwrappedPrefix: input.unwrappedPrefix } : {}),
  };
}

/**
 * Synchronous dependency-graph tree-shaker for in-memory HTML bundles (`Map<path, Uint8Array>`).
 */
export function treeShakeHtmlBundle(
  files: ReadonlyMap<string, Uint8Array>,
  options?: TreeShakeOptions,
): TreeShakeResult {
  const maxRemovedList = options?.maxRemovedList ?? 200;
  const cleanedEntries: Array<[string, Uint8Array]> = [];
  const filteredUnsupported: Array<{ path: string; size: number }> = [];
  const ignoredRemoved: Array<{ path: string; size: number }> = [];
  let totalOriginalBytes = 0;
  let totalOriginalCount = 0;

  for (const [rawPath, bytes] of files.entries()) {
    const clean = normalizeBundlePosixPath(rawPath);
    if (!clean) continue;
    totalOriginalCount += 1;
    totalOriginalBytes += bytes.byteLength;
    if (isIgnoredBundlePath(clean)) {
      ignoredRemoved.push({ path: clean, size: bytes.byteLength });
    } else if (!isAllowedHtmlBundlePath(clean)) {
      filteredUnsupported.push({ path: clean, size: bytes.byteLength });
    } else {
      cleanedEntries.push([clean, bytes]);
    }
  }

  const unwrapInputPaths = [
    ...cleanedEntries.map(([p]) => p),
    ...filteredUnsupported.map(item => item.path),
  ];
  const preUnwrap = options?.unwrapSingleRoot !== false
    ? unwrapSingleRootFromPaths(unwrapInputPaths)
    : { prefix: null, mapped: new Map(unwrapInputPaths.map(p => [p, p])) };

  const activeMap = new Map<string, Uint8Array>();
  for (const [rawPath, bytes] of cleanedEntries) {
    const mapped = preUnwrap.mapped.get(rawPath) ?? rawPath;
    activeMap.set(mapped, bytes);
  }
  const filteredPathsLookup = new Set<string>();
  const unwrappedFilteredRemoved: Array<{ path: string; size: number }> = [];
  for (const item of filteredUnsupported) {
    const mapped = preUnwrap.mapped.get(item.path) ?? item.path;
    filteredPathsLookup.add(mapped);
    filteredPathsLookup.add(mapped.toLowerCase());
    unwrappedFilteredRemoved.push({ path: mapped, size: item.size });
  }

  const activePaths = [...activeMap.keys()].sort((a, b) => a.localeCompare(b));
  const exactLookup = new Map(activePaths.map(p => [p, p]));

  // Sync entry HTML lookup
  const requestedClean = options?.requestedEntry?.trim()
    ? normalizeBundlePosixPath(options.requestedEntry)
    : '';
  let entryPath: string | null = null;
  if (requestedClean) {
    const lowerMap = new Map(activePaths.map(p => [p.toLowerCase(), p]));
    const hit = exactLookup.get(requestedClean) ?? lowerMap.get(requestedClean.toLowerCase());
    if (hit && /\.html?$/i.test(hit)) entryPath = hit;
  }
  if (!entryPath) {
    const htmlCandidates = activePaths
      .filter(p => /\.html?$/i.test(p))
      .sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
    if (htmlCandidates.length === 0) {
      throw new Error('MISSING_HTML_ENTRY: HTML upload must include an .html or .htm entry file');
    }
    const rootIndex = htmlCandidates.find(p => /^index\.html?$/i.test(p));
    if (rootIndex) {
      const builtCandidates = ROOT_BUILT_ENTRY_CANDIDATES
        .map(c => htmlCandidates.find(p => p.toLowerCase() === c))
        .filter((p): p is string => Boolean(p));
      if (builtCandidates.length > 0 && htmlHasUncompiledScriptRef(decodeUtf8(activeMap.get(rootIndex)!))) {
        for (const built of builtCandidates) {
          if (!htmlHasUncompiledScriptRef(decodeUtf8(activeMap.get(built)!))) {
            entryPath = built;
            break;
          }
        }
      }
      if (!entryPath) entryPath = rootIndex;
    } else {
      entryPath = htmlCandidates.find(p => /(?:^|\/)index\.html?$/i.test(p)) ?? htmlCandidates[0]!;
    }
  }

  const resolver = createBundleResolver(activePaths, entryPath);
  const importMaps: ImportMapData[] = [];
  const visited = new Set<string>([entryPath]);
  const queue: string[] = [entryPath];
  const missingRefs: string[] = [];

  for (let head = 0; head < queue.length; head += 1) {
    const current = queue[head]!;
    if (!isGraphTraversable(current)) continue;
    const data = activeMap.get(current);
    if (!data) continue;
    const text = decodeUtf8(data);
    const extracted = extractDepsForFile(current, text, entryPath, importMaps, resolver, filteredPathsLookup);
    if (extracted.missingRefs.length > 0) missingRefs.push(...extracted.missingRefs);
    for (const dep of extracted.deps) {
      if (!visited.has(dep) && activeMap.has(dep)) {
        visited.add(dep);
        queue.push(dep);
      }
    }
  }

  const keptRawPaths = [...visited].sort((a, b) => a.localeCompare(b));
  const postPrefix =
    options?.postUnwrapSingleRoot !== false && !options?.requestedEntry
      ? computeCommonDirectoryPrefix(keptRawPaths)
      : null;

  const finalFiles = new Map<string, Uint8Array>();
  let keptBytes = 0;
  for (const p of keptRawPaths) {
    const bytes = activeMap.get(p)!;
    keptBytes += bytes.byteLength;
    const finalPath = postPrefix ? p.slice(postPrefix.length + 1) : p;
    finalFiles.set(finalPath, bytes);
  }
  const finalEntryPath = postPrefix ? entryPath.slice(postPrefix.length + 1) : entryPath;

  const removedEntries: Array<{ path: string; size: number }> = [
    ...ignoredRemoved,
    ...unwrappedFilteredRemoved,
  ];
  for (const p of activePaths) {
    if (!visited.has(p)) {
      removedEntries.push({ path: p, size: activeMap.get(p)!.byteLength });
    }
  }

  const combinedPrefix = preUnwrap.prefix && postPrefix
    ? `${preUnwrap.prefix}/${postPrefix}`
    : preUnwrap.prefix ?? postPrefix;

  return {
    entryPath: finalEntryPath,
    files: finalFiles,
    optimization: finalizeSummary({
      finalEntryPath,
      originalFileCount: totalOriginalCount,
      originalBytes: totalOriginalBytes,
      keptFileCount: finalFiles.size,
      keptBytes,
      removedEntries,
      missingRefs,
      unwrappedPrefix: combinedPrefix,
      maxRemovedList,
    }),
  };
}

/**
 * Lazy async dependency-graph tree-shaker: inspects directory/entry paths and invokes `readBytes()`
 * ONLY on reachable text files needed to trace dependencies, skipping unreferenced binaries completely.
 */
export async function treeShakeHtmlBundleLazy(
  entries: ReadonlyMap<string, LazyBundleEntry>,
  options?: TreeShakeOptions,
): Promise<TreeShakeLazyResult> {
  const maxRemovedList = options?.maxRemovedList ?? 200;
  const cleaned: Array<{ sourcePath: string; entry: LazyBundleEntry }> = [];
  const filteredUnsupported: Array<{ path: string; size: number }> = [];
  const ignoredRemoved: Array<{ path: string; size: number }> = [];
  let totalOriginalCount = 0;
  let totalOriginalBytes = 0;

  for (const [rawPath, entry] of entries.entries()) {
    const clean = normalizeBundlePosixPath(rawPath);
    if (!clean) continue;
    totalOriginalCount += 1;
    totalOriginalBytes += entry.size;
    if (isIgnoredBundlePath(clean)) {
      ignoredRemoved.push({ path: clean, size: entry.size });
    } else if (!isAllowedHtmlBundlePath(clean)) {
      filteredUnsupported.push({ path: clean, size: entry.size });
    } else {
      cleaned.push({ sourcePath: clean, entry });
    }
  }

  const unwrapInputPaths = [
    ...cleaned.map(item => item.sourcePath),
    ...filteredUnsupported.map(item => item.path),
  ];
  const preUnwrap = options?.unwrapSingleRoot !== false
    ? unwrapSingleRootFromPaths(unwrapInputPaths)
    : { prefix: null, mapped: new Map(unwrapInputPaths.map(p => [p, p])) };

  const activeSourceByPath = new Map<string, string>();
  const activeEntryByPath = new Map<string, LazyBundleEntry>();
  for (const item of cleaned) {
    const mapped = preUnwrap.mapped.get(item.sourcePath) ?? item.sourcePath;
    activeSourceByPath.set(mapped, item.sourcePath);
    activeEntryByPath.set(mapped, item.entry);
  }
  const filteredPathsLookup = new Set<string>();
  const unwrappedFilteredRemoved: Array<{ path: string; size: number }> = [];
  for (const item of filteredUnsupported) {
    const mapped = preUnwrap.mapped.get(item.path) ?? item.path;
    filteredPathsLookup.add(mapped);
    filteredPathsLookup.add(mapped.toLowerCase());
    unwrappedFilteredRemoved.push({ path: mapped, size: item.size });
  }

  const activePaths = [...activeEntryByPath.keys()].sort((a, b) => a.localeCompare(b));
  const exactLookup = new Map(activePaths.map(p => [p, p]));
  const cachedByActivePath = new Map<string, Uint8Array>();

  const readTextByPath = async (activePath: string): Promise<string> => {
    let bytes = cachedByActivePath.get(activePath);
    if (!bytes) {
      const entry = activeEntryByPath.get(activePath);
      if (!entry) return '';
      bytes = await entry.readBytes();
      cachedByActivePath.set(activePath, bytes);
    }
    return decodeUtf8(bytes);
  };

  const entryPath = await pickEntryHtmlPath(
    activePaths,
    exactLookup,
    readTextByPath,
    options?.requestedEntry,
  );

  const resolver = createBundleResolver(activePaths, entryPath);
  const importMaps: ImportMapData[] = [];
  const visited = new Set<string>([entryPath]);
  const queue: string[] = [entryPath];
  const missingRefs: string[] = [];

  for (let head = 0; head < queue.length; head += 1) {
    const current = queue[head]!;
    if (!isGraphTraversable(current)) continue;
    if (!activeEntryByPath.has(current)) continue;
    const text = await readTextByPath(current);
    const extracted = extractDepsForFile(current, text, entryPath, importMaps, resolver, filteredPathsLookup);
    if (extracted.missingRefs.length > 0) missingRefs.push(...extracted.missingRefs);
    for (const dep of extracted.deps) {
      if (!visited.has(dep) && activeEntryByPath.has(dep)) {
        visited.add(dep);
        queue.push(dep);
      }
    }
  }

  const keptActivePaths = [...visited].sort((a, b) => a.localeCompare(b));
  const postPrefix =
    options?.postUnwrapSingleRoot !== false && !options?.requestedEntry
      ? computeCommonDirectoryPrefix(keptActivePaths)
      : null;

  const keptPathBySourcePath = new Map<string, string>();
  const sourcePathByKeptPath = new Map<string, string>();
  const cachedBytes = new Map<string, Uint8Array>();
  let keptBytes = 0;

  for (const activePath of keptActivePaths) {
    const sourcePath = activeSourceByPath.get(activePath) ?? activePath;
    const keptPath = postPrefix ? activePath.slice(postPrefix.length + 1) : activePath;
    keptPathBySourcePath.set(sourcePath, keptPath);
    sourcePathByKeptPath.set(keptPath, sourcePath);
    keptBytes += activeEntryByPath.get(activePath)!.size;
    const maybeCached = cachedByActivePath.get(activePath);
    if (maybeCached) {
      cachedBytes.set(keptPath, maybeCached);
    }
  }
  const finalEntryPath = postPrefix ? entryPath.slice(postPrefix.length + 1) : entryPath;

  const removedEntries: Array<{ path: string; size: number }> = [
    ...ignoredRemoved,
    ...unwrappedFilteredRemoved,
  ];
  for (const p of activePaths) {
    if (!visited.has(p)) {
      removedEntries.push({ path: p, size: activeEntryByPath.get(p)!.size });
    }
  }

  const combinedPrefix = preUnwrap.prefix && postPrefix
    ? `${preUnwrap.prefix}/${postPrefix}`
    : preUnwrap.prefix ?? postPrefix;

  return {
    entryPath: finalEntryPath,
    keptPathBySourcePath,
    sourcePathByKeptPath,
    cachedBytes,
    optimization: finalizeSummary({
      finalEntryPath,
      originalFileCount: totalOriginalCount,
      originalBytes: totalOriginalBytes,
      keptFileCount: keptPathBySourcePath.size,
      keptBytes,
      removedEntries,
      missingRefs,
      unwrappedPrefix: combinedPrefix,
      maxRemovedList,
    }),
  };
}
