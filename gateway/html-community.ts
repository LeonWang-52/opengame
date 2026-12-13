import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { designProjectsFor } from '../design-projects.ts';
import { GameProjects } from '../game-projects.ts';
import { designRoutes, type DesignProject } from '../shared/design-project.ts';
import type { GameCard } from '../shared/game-contract.ts';
import {
  HTML_COMMUNITY_CATEGORIES,
  HTML_COMMUNITY_REACTIONS,
  HTML_PROFILE_COVER_PRESETS,
  inferHtmlCategoryFromMetadata,
  isValidHtmlCategory,
  isVisibleInPublicHtmlCommunity,
  normalizeHtmlCategory,
  normalizeHtmlTags,
  type HtmlCommunityCategory,
  type HtmlCommunityComment,
  type HtmlCommunityFeedResponse,
  type HtmlCommunityItem,
  type HtmlCommunityModerationStatus,
  type HtmlCommunityReactionId,
  type HtmlCommunitySortMode,
  type HtmlModerationPreflight,
  type HtmlProfileCoverPreset,
  type HtmlUserEngagementAction,
  type HtmlUserFollows,
  type HtmlUserProfile,
  type HtmlUserProfileResponse,
} from '../shared/html-community.ts';
import {
  computeHotHtmlItems,
  computeHotHtmlTopics,
  computeSuggestedAuthors,
  rankHtmlCommunityFeed,
} from '../shared/html-community-ranking.ts';
import { withProcessLock } from '../shared/process-lock.ts';
import { readProjectZip } from '../shared/project-zip.ts';
import type { AccountSummary } from '../shared/provider-directory.ts';
import type { WebPublicationRecord, WebPublishTargetKind } from '../shared/web-publish.ts';
import {
  ALLOWED_HTML_BUNDLE_EXTENSIONS,
  extractHtmlUncompiledEntryRefs,
  isAllowedHtmlBundlePath,
  isIgnoredBundlePath,
  normalizeBundlePosixPath,
  treeShakeHtmlBundle,
  treeShakeHtmlBundleLazy,
  type HtmlBundleOptimizationSummary,
  type LazyBundleEntry,
} from '../shared/html-bundle-treeshake.ts';
import { WorkspaceStore } from '../workspace.ts';
import { accountDirectory } from './account-directory.ts';
import { loadSeededHtmlCommunityCatalog } from './html-community-catalog.ts';
import { buildMediaSettingsHandoff } from './media-use.ts';
import { requireLocalPublishIdentity } from './publish-approval.ts';
import { webPublishFor, type WebPublishService } from './web-publish.ts';
import { mapWebPublishError, resolveWebPublishTarget } from './web-publish-ops.ts';

const MAX_UPLOAD_FILES = 500;
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const MAX_SCAN_FILES = 5000;
const MAX_SCAN_BYTES = 200 * 1024 * 1024;
const MAX_UPLOAD_JSON_BYTES = 68 * 1024 * 1024;
const MAX_PROFILE_MEDIA_BYTES = 4 * 1024 * 1024;
const MAX_COMMENT_CHARS = 1500;
const MAX_ENGAGEMENTS = 400;

const PROFILE_MEDIA_EXT_BY_MIME: Record<string, { ext: string; mime: string }> = {
  'image/png': { ext: 'png', mime: 'image/png' },
  'image/jpeg': { ext: 'jpg', mime: 'image/jpeg' },
  'image/jpg': { ext: 'jpg', mime: 'image/jpeg' },
  'image/webp': { ext: 'webp', mime: 'image/webp' },
  'image/gif': { ext: 'gif', mime: 'image/gif' },
};

const COVER_PRESET_SET = new Set<string>(HTML_PROFILE_COVER_PRESETS);

function detectImageTypeByMagic(buf: Buffer): { ext: string; mime: string } | null {
  if (buf.length < 12) return null;
  // PNG
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { ext: 'png', mime: 'image/png' };
  }
  // JPEG
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: 'jpg', mime: 'image/jpeg' };
  }
  // GIF
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) {
    return { ext: 'gif', mime: 'image/gif' };
  }
  // WEBP (RIFF....WEBP)
  if (
    buf.subarray(0, 4).toString('ascii') === 'RIFF'
    && buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { ext: 'webp', mime: 'image/webp' };
  }
  return null;
}

function normalizeProfileMediaUrl(raw: unknown): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== 'string') {
    throw new HtmlCommunityError('Media URL must be a string or null', 400, 'INVALID_MEDIA_URL');
  }
  const clean = raw.trim();
  if (!clean) return null;
  if (clean.length > 500 || /[\s\0]/.test(clean)) {
    throw new HtmlCommunityError('Invalid media URL', 400, 'INVALID_MEDIA_URL');
  }
  if (
    clean.startsWith('/motion-api/html-community/media/')
    || clean.startsWith('/motion-api/html-community/pub-asset/')
    || clean.startsWith('/motion-api/games/')
    || ((clean.startsWith('/src/') || clean.startsWith('/assets/')) && !clean.includes('..'))
    || /^https:\/\/[^\s]+$/i.test(clean)
  ) {
    return clean;
  }
  throw new HtmlCommunityError('Unsupported media URL scheme', 400, 'INVALID_MEDIA_URL');
}

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.wasm': 'application/wasm',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

const SENSITIVE_PATH_SEGMENTS = new Set([
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.azure',
  '.docker',
  '.git-credentials',
  '.netrc',
  '.pypirc',
]);

function assertSafeUploadSourcePath(resolved: string): void {
  const segments = resolved.split(path.sep).filter(Boolean);
  if (segments.some(seg => SENSITIVE_PATH_SEGMENTS.has(seg))) {
    throw new HtmlCommunityError('Source path points inside a restricted credential directory', 400, 'INVALID_PATH');
  }
}

export class HtmlCommunityError extends Error {
  status: number;
  code: string;
  extra?: Record<string, unknown>;
  constructor(message: string, status = 400, code = 'INVALID_ARGUMENT', extra?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export type HtmlCommunitySubmissionRecord = HtmlCommunityItem & {
  uploadId?: string;
  entryPath?: string;
  sourcePath?: string;
};

type ItemStatsOverride = {
  views: number;
  plays: number;
  likes: number;
  remixes: number;
  comments: number;
  shares: number;
  reactions: Record<string, number>;
};

type ModerationAuditEntry = {
  id: string;
  itemId: string;
  decision: 'approve' | 'feature' | 'reject' | 'submit' | 'withdraw';
  reason?: string | null;
  actorId: string;
  at: number;
};

type PersistedHtmlCommunityState = {
  schemaVersion: 1;
  submissions: Record<string, HtmlCommunitySubmissionRecord>;
  statsOverrides: Record<string, ItemStatsOverride>;
  comments: Record<string, HtmlCommunityComment[]>;
  profiles: Record<string, HtmlUserProfile>;
  moderationLog: ModerationAuditEntry[];
};

const emptyState = (): PersistedHtmlCommunityState => ({
  schemaVersion: 1,
  submissions: {},
  statsOverrides: {},
  comments: {},
  profiles: {},
  moderationLog: [],
});

const reactionSet = new Set<string>(HTML_COMMUNITY_REACTIONS);

export async function resolveHtmlCommunityViewer(workspace: string): Promise<{
  viewerId: string;
  signedIn: boolean;
  displayName?: string;
  email?: string;
  avatarUrl?: string;
}> {
  try {
    const root = accountDirectory(workspace);
    const [credentials, session] = await Promise.all([
      readFile(path.join(root, 'credentials', 'config.json'), 'utf8').then(JSON.parse),
      readFile(path.join(root, 'session.json'), 'utf8').then(JSON.parse),
    ]);
    const profile = credentials?.profiles?.prod;
    if (
      typeof session?.id === 'string' && session.id && !profile?.pendingLogin
      && profile?.controlKey && profile.controlKeyId && profile.runtimeKey
      && typeof profile.user?.id === 'string' && profile.user.id
    ) {
      const viewerId = 'account-' + createHash('sha256').update('opengame-html-community\0' + profile.user.id).digest('hex').slice(0, 24);
      const displayName = typeof profile.user?.name === 'string' && profile.user.name.trim()
        ? profile.user.name.trim()
        : typeof profile.user?.email === 'string'
          ? profile.user.email.split('@')[0]
          : undefined;
      const email = typeof profile.user?.email === 'string' ? profile.user.email.trim() : undefined;
      const avatarUrl = typeof profile.user?.image === 'string' && /^https:\/\/[^\s]+$/i.test(profile.user.image.trim())
        ? profile.user.image.trim().slice(0, 500)
        : undefined;
      return { viewerId, signedIn: true, displayName, email, avatarUrl };
    }
  } catch {
    // Fall back to local viewer profile when credentials are unavailable or signed out.
  }
  return { viewerId: 'local', signedIn: false };
}

function defaultProfile(viewerId: string, nameHint?: string): HtmlUserProfile {
  const displayName = nameHint?.trim() || 'Creator';
  const baseHandle = displayName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'creator';
  return {
    viewerId,
    displayName,
    handle: `@${baseHandle}`,
    bio: 'Building and sharing interactive HTML creations.',
    avatarUrl: null,
    coverUrl: null,
    coverPreset: 'aurora',
    website: null,
    follows: { categories: [], topics: [], authors: [] },
    likedIds: [],
    bookmarkedIds: [],
    notInterestedIds: [],
    reactions: {},
    engagements: [],
    updatedAt: Date.now(),
  };
}

function validateRawRelativePath(raw: string): string {
  const cleaned = normalizeBundlePosixPath(raw);
  if (!cleaned || cleaned.length > 300 || cleaned.includes('\0') || cleaned.includes(':')) {
    throw new HtmlCommunityError(`Invalid file path: ${raw}`, 400, 'INVALID_PATH');
  }
  for (const seg of cleaned.split('/')) {
    if (!seg || seg === '.' || seg === '..') {
      throw new HtmlCommunityError(`Unsupported or hidden path segment: ${cleaned}`, 400, 'INVALID_PATH');
    }
  }
  return cleaned;
}

function normalizeRelativeUploadPath(raw: string): string {
  const cleaned = validateRawRelativePath(raw);
  for (const seg of cleaned.split('/')) {
    if (seg.startsWith('.') || seg === '__MACOSX' || seg === 'node_modules') {
      throw new HtmlCommunityError(`Unsupported or hidden path segment: ${cleaned}`, 400, 'INVALID_PATH');
    }
  }
  const ext = path.extname(cleaned).slice(1).toLowerCase();
  if (ext && !ALLOWED_HTML_BUNDLE_EXTENSIONS.has(ext)) {
    throw new HtmlCommunityError(`Unsupported file extension ".${ext}" in "${cleaned}"`, 400, 'UNSUPPORTED_FILE_TYPE');
  }
  return cleaned;
}

function extractHtmlHeadMetadata(html: string): { title: string | null; description: string | null } {
  const titleMatch = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? titleMatch[1].replace(/\s+/g, ' ').trim().slice(0, 140) || null : null;
  const descMatch = html.match(/<meta\b[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i)
    || html.match(/<meta\b[^>]+content=["']([^"']*)["'][^>]+name=["']description["']/i);
  const description = descMatch ? descMatch[1].replace(/\s+/g, ' ').trim().slice(0, 500) || null : null;
  return { title, description };
}

export function runHtmlModerationPreflight(
  files: ReadonlyMap<string, Buffer>,
  entryPath: string,
): HtmlModerationPreflight {
  const warnings: string[] = [];
  let totalBytes = 0;
  for (const buf of files.values()) totalBytes += buf.length;

  const entryHtml = files.get(entryPath)?.toString('utf8') ?? '';
  if (!entryHtml.trim()) {
    warnings.push('Entry HTML document is empty.');
  }
  if (/<meta\b[^>]+http-equiv=["']refresh["'][^>]+url=["']?https?:/i.test(entryHtml)) {
    warnings.push('External meta-refresh redirect detected; requires manual review.');
  }
  if (/<form\b[^>]+action=["']https?:\/\/[^"']+["'][^>]*>[\s\S]{0,1200}type=["']password["']/i.test(entryHtml)) {
    warnings.push('External password submission form detected; requires safety verification.');
  }
  if (/window\.location(?:\.href)?\s*=\s*["']https?:\/\//i.test(entryHtml) && entryHtml.length < 1024) {
    warnings.push('Minimal page with immediate external redirect.');
  }

  let autoScore = 80;
  if (files.size > 1) autoScore += 4;
  if (/<title\b/i.test(entryHtml)) autoScore += 4;
  if (/<meta\b[^>]+name=["']viewport["']/i.test(entryHtml)) autoScore += 4;
  autoScore -= warnings.length * 18;
  autoScore = Math.max(20, Math.min(96, autoScore));

  return {
    ok: entryHtml.trim().length > 0 && warnings.length === 0,
    warnings,
    autoScore,
    fileCount: files.size,
    totalBytes,
    checkedAt: Date.now(),
  };
}

function slugifyTitle(title: string): string {
  return (
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'html-page'
  );
}

type SkippedUnsupportedEntry = { path: string; size: number };

async function scanLocalDirectoryLazy(dirPath: string): Promise<{
  entries: Map<string, LazyBundleEntry>;
  rawPaths: string[];
  skippedUnsupported: SkippedUnsupportedEntry[];
}> {
  const out = new Map<string, LazyBundleEntry>();
  const rawPaths: string[] = [];
  const skippedUnsupported: SkippedUnsupportedEntry[] = [];
  let totalBytes = 0;

  async function walk(rel: string) {
    const abs = rel ? path.join(dirPath, rel) : dirPath;
    const entries = await readdir(abs, { withFileTypes: true });
    for (const entry of entries) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (isIgnoredBundlePath(childRel)) continue;
      const childAbs = path.join(dirPath, childRel);
      const info = await lstat(childAbs);
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory()) {
        await walk(childRel);
      } else if (info.isFile()) {
        const cleanRel = validateRawRelativePath(childRel);
        rawPaths.push(cleanRel);
        if (!isAllowedHtmlBundlePath(cleanRel)) {
          skippedUnsupported.push({ path: cleanRel, size: info.size });
          continue;
        }
        totalBytes += info.size;
        if (out.size >= MAX_SCAN_FILES || totalBytes > MAX_SCAN_BYTES) {
          throw new HtmlCommunityError('HTML scan exceeds 5000 files or 200 MiB raw limit', 413, 'UPLOAD_TOO_LARGE');
        }
        out.set(cleanRel, {
          size: info.size,
          readBytes: async () => new Uint8Array(await readBoundedRegularFile(childAbs, MAX_SCAN_BYTES)),
        });
      }
    }
  }

  await walk('');
  return { entries: out, rawPaths, skippedUnsupported };
}

function mergeSkippedIntoOptimization(
  base: HtmlBundleOptimizationSummary,
  skippedUnsupported: readonly SkippedUnsupportedEntry[],
): HtmlBundleOptimizationSummary {
  if (skippedUnsupported.length === 0) return base;
  const prefix = base.unwrappedPrefix ? `${base.unwrappedPrefix}/` : null;
  const extraPaths: string[] = [];
  let extraBytes = 0;
  const extraLookup = new Set<string>();
  for (const item of skippedUnsupported) {
    extraBytes += item.size;
    const rel = prefix && item.path.startsWith(prefix) ? item.path.slice(prefix.length) : item.path;
    extraPaths.push(rel);
    extraLookup.add(rel);
    extraLookup.add(rel.toLowerCase());
  }
  const mergedRemoved = [...new Set([...base.removedFiles, ...extraPaths])].sort((a, b) => a.localeCompare(b));
  const filteredMissing = base.missingLocalRefs.filter(rawRef => {
    const clean = rawRef.split(/[?#]/)[0]?.replace(/^\.?\//, '').trim() ?? '';
    return clean && !extraLookup.has(clean) && !extraLookup.has(clean.toLowerCase());
  });
  return {
    ...base,
    originalFileCount: base.originalFileCount + skippedUnsupported.length,
    originalBytes: base.originalBytes + extraBytes,
    removedFileCount: base.removedFileCount + skippedUnsupported.length,
    removedBytes: base.removedBytes + extraBytes,
    removedFiles: mergedRemoved.slice(0, 200),
    missingLocalRefs: filteredMissing,
  };
}

async function readBoundedRegularFile(filePath: string, maxBytes = MAX_UPLOAD_BYTES): Promise<Buffer> {
  const handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new HtmlCommunityError('Source path must be a regular file', 400, 'INVALID_ARGUMENT');
    if (info.size > maxBytes) throw new HtmlCommunityError('File exceeds 50 MiB upload limit', 413, 'UPLOAD_TOO_LARGE');
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      total += chunk.length;
      if (total > maxBytes) throw new HtmlCommunityError('File exceeds 50 MiB upload limit', 413, 'UPLOAD_TOO_LARGE');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, total);
  } finally {
    await handle.close();
  }
}

export type UploadDeployHtmlInput = {
  mode?: 'html' | 'files' | 'zip' | 'path' | 'project';
  htmlContent?: string;
  files?: Array<{ path: string; contentBase64: string }>;
  zipBase64?: string;
  zipPath?: string;
  sourcePath?: string;
  project?: { targetKind: 'design' | 'game' | 'motion'; targetId: string };
  title?: string;
  description?: string;
  category?: HtmlCommunityCategory;
  tags?: string[];
  allowRemix?: boolean;
  submitToCommunity?: boolean;
  allowLocalFallback?: boolean;
  entryPath?: string;
  deployMode?: 'publish' | 'resume' | 'new_link';
  updateSubmissionId?: string;
};

export type StageHtmlResult = {
  uploadId: string;
  uploadDir: string;
  entryPath: string;
  fileCount: number;
  totalBytes: number;
  inferredTitle: string | null;
  inferredDescription: string | null;
  preflight: HtmlModerationPreflight;
  optimization?: HtmlBundleOptimizationSummary;
};

function normalizeUploadedHtmlDocument(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return trimmed;
  if (/^\s*<!doctype\s+html\b/i.test(trimmed) || /<html[\s>]/i.test(trimmed)) {
    return trimmed;
  }
  const titleMatch = trimmed.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.replace(/\s+/g, ' ').trim();
  const safeTitle = (titleMatch || 'Interactive HTML Creation')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  if (/^\s*(?:<\?xml[^>]*>\s*)?<svg[\s>]/i.test(trimmed)) {
    return [
      '<!doctype html>',
      '<html lang="en">',
      '<head>',
      '  <meta charset="utf-8" />',
      '  <meta name="viewport" content="width=device-width, initial-scale=1" />',
      `  <title>${safeTitle}</title>`,
      '  <style>html, body { margin: 0; min-height: 100%; display: grid; place-items: center; background: canvas; color: canvastext; } svg { max-width: min(100vw, 960px); max-height: 100vh; height: auto; }</style>',
      '</head>',
      '<body>',
      trimmed,
      '</body>',
      '</html>',
    ].join('\n');
  }
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '  <meta charset="utf-8" />',
    '  <meta name="viewport" content="width=device-width, initial-scale=1" />',
    `  <title>${safeTitle}</title>`,
    '  <style>*, *::before, *::after { box-sizing: border-box; } body { margin: 0; min-height: 100vh; font-family: system-ui, -apple-system, sans-serif; background: canvas; color: canvastext; }</style>',
    '</head>',
    '<body>',
    trimmed,
    '</body>',
    '</html>',
  ].join('\n');
}

export class HtmlCommunityService {
  readonly dataDirectory: string;
  private readonly statePath: string;
  private readonly uploadsRoot: string;
  private readonly mediaRoot: string;
  private readonly webPublishOverride?: WebPublishService;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(dataDirectory: string, options: { webPublishService?: WebPublishService } = {}) {
    this.dataDirectory = path.resolve(dataDirectory);
    this.statePath = path.join(this.dataDirectory, 'html-community', 'state.json');
    this.uploadsRoot = path.join(this.dataDirectory, 'html-uploads');
    this.mediaRoot = path.join(this.dataDirectory, 'html-community', 'media');
    this.webPublishOverride = options.webPublishService;
  }

  private get publishService(): WebPublishService {
    return this.webPublishOverride ?? webPublishFor(this.dataDirectory);
  }

  private async readState(): Promise<PersistedHtmlCommunityState> {
    try {
      const raw = await readFile(this.statePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedHtmlCommunityState>;
      return {
        schemaVersion: 1,
        submissions: parsed.submissions && typeof parsed.submissions === 'object' ? parsed.submissions : {},
        statsOverrides: parsed.statsOverrides && typeof parsed.statsOverrides === 'object' ? parsed.statsOverrides : {},
        comments: parsed.comments && typeof parsed.comments === 'object' ? parsed.comments : {},
        profiles: parsed.profiles && typeof parsed.profiles === 'object' ? parsed.profiles : {},
        moderationLog: Array.isArray(parsed.moderationLog) ? parsed.moderationLog : [],
      };
    } catch {
      return emptyState();
    }
  }

  private async writeState(state: PersistedHtmlCommunityState): Promise<void> {
    await mkdir(path.dirname(this.statePath), { recursive: true });
    const tmp = `${this.statePath}.${randomUUID()}.tmp`;
    await writeFile(tmp, JSON.stringify(state, null, 2), 'utf8');
    await rename(tmp, this.statePath);
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(() => withProcessLock(`${this.statePath}.lock`, fn));
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async ensureProfile(
    state: PersistedHtmlCommunityState,
    viewerId: string,
    nameHint?: string,
  ): Promise<HtmlUserProfile> {
    let profile = state.profiles[viewerId];
    if (!profile) {
      profile = defaultProfile(viewerId, nameHint);
      state.profiles[viewerId] = profile;
    } else if (nameHint && profile.displayName === 'Creator') {
      profile.displayName = nameHint;
    }
    return profile;
  }

  async stageHtmlUpload(input: {
    htmlContent?: string;
    files?: Array<{ path: string; contentBase64: string }>;
    zipBase64?: string;
    zipPath?: string;
    sourcePath?: string;
    entryPath?: string;
  }): Promise<StageHtmlResult> {
    let keptFiles = new Map<string, Buffer>();
    let entryPath = 'index.html';
    let optimization: HtmlBundleOptimizationSummary | undefined;

    const runInMemoryShake = (
      rawMap: Map<string, Uint8Array>,
      extraRawPaths: readonly string[] = [],
      skippedUnsupported: readonly SkippedUnsupportedEntry[] = [],
    ) => {
      if (rawMap.size === 0) {
        if (skippedUnsupported.length > 0) {
          throw new HtmlCommunityError('HTML upload must include an .html or .htm entry file', 400, 'MISSING_HTML_ENTRY');
        }
        throw new HtmlCommunityError('No valid files found in upload', 400, 'EMPTY_UPLOAD');
      }
      let shaken;
      try {
        shaken = treeShakeHtmlBundle(rawMap, { requestedEntry: input.entryPath });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.startsWith('MISSING_HTML_ENTRY:')) {
          throw new HtmlCommunityError('HTML upload must include an .html or .htm entry file', 400, 'MISSING_HTML_ENTRY');
        }
        throw err;
      }
      const entryBytes = shaken.files.get(shaken.entryPath);
      const entryHtmlText = entryBytes ? Buffer.from(entryBytes).toString('utf8') : '';
      const rawPaths = [...rawMap.keys(), ...extraRawPaths];
      const uncompiled = extractHtmlUncompiledEntryRefs(entryHtmlText, shaken.entryPath, rawPaths);
      if (uncompiled.length > 0) {
        throw new HtmlCommunityError(
          `This bundle references uncompiled source files (${uncompiled.slice(0, 3).join(', ')}). Build it first and upload the output folder.`,
          400,
          'UNCOMPILED_SOURCE',
        );
      }
      entryPath = shaken.entryPath;
      optimization = mergeSkippedIntoOptimization(shaken.optimization, skippedUnsupported);
      for (const [rel, bytes] of shaken.files.entries()) {
        keptFiles.set(rel, Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes));
      }
    };

    if (typeof input.htmlContent === 'string' && input.htmlContent.trim()) {
      const normalizedHtml = normalizeUploadedHtmlDocument(input.htmlContent);
      const buf = Buffer.from(normalizedHtml, 'utf8');
      if (buf.length > MAX_UPLOAD_BYTES) {
        throw new HtmlCommunityError('HTML document exceeds 50 MiB limit', 413, 'UPLOAD_TOO_LARGE');
      }
      const singlePath = normalizeRelativeUploadPath(input.entryPath?.trim() || 'index.html');
      const rawMap = new Map<string, Uint8Array>([[singlePath, buf]]);
      runInMemoryShake(rawMap);
    } else if (Array.isArray(input.files) && input.files.length > 0) {
      if (input.files.length > MAX_SCAN_FILES) {
        throw new HtmlCommunityError('Upload exceeds 5000 scanned files limit', 413, 'UPLOAD_TOO_LARGE');
      }
      const rawMap = new Map<string, Uint8Array>();
      const extraRawPaths: string[] = [];
      const skippedUnsupported: SkippedUnsupportedEntry[] = [];
      let scanTotal = 0;
      for (const file of input.files) {
        if (!file || typeof file.path !== 'string' || typeof file.contentBase64 !== 'string') continue;
        const cleanPath = validateRawRelativePath(file.path);
        const rawBytesLen = Buffer.byteLength(file.contentBase64, 'base64');
        if (!isAllowedHtmlBundlePath(cleanPath)) {
          if (!isIgnoredBundlePath(cleanPath)) {
            extraRawPaths.push(cleanPath);
            skippedUnsupported.push({ path: cleanPath, size: rawBytesLen });
          }
          continue;
        }
        const buf = Buffer.from(file.contentBase64, 'base64');
        scanTotal += buf.length;
        if (scanTotal > MAX_SCAN_BYTES) {
          throw new HtmlCommunityError('Upload exceeds 200 MiB scan limit', 413, 'UPLOAD_TOO_LARGE');
        }
        rawMap.set(cleanPath, buf);
      }
      runInMemoryShake(rawMap, extraRawPaths, skippedUnsupported);
    } else if (typeof input.zipBase64 === 'string' && input.zipBase64.trim()) {
      const zipBuffer = Buffer.from(input.zipBase64, 'base64');
      if (zipBuffer.length > MAX_SCAN_BYTES) {
        throw new HtmlCommunityError('ZIP archive exceeds 200 MiB limit', 413, 'UPLOAD_TOO_LARGE');
      }
      let extracted: Map<string, Buffer>;
      try {
        extracted = readProjectZip(zipBuffer);
      } catch (err) {
        throw new HtmlCommunityError((err as Error).message, 400, 'INVALID_ZIP');
      }
      const rawMap = new Map<string, Uint8Array>();
      for (const [k, v] of extracted.entries()) rawMap.set(k, v);
      runInMemoryShake(rawMap);
    } else if (typeof input.zipPath === 'string' && input.zipPath.trim()) {
      const resolvedZip = path.resolve(input.zipPath.trim());
      assertSafeUploadSourcePath(resolvedZip);
      const zipBuffer = await readBoundedRegularFile(resolvedZip, MAX_SCAN_BYTES);
      let extracted: Map<string, Buffer>;
      try {
        extracted = readProjectZip(zipBuffer);
      } catch (err) {
        throw new HtmlCommunityError((err as Error).message, 400, 'INVALID_ZIP');
      }
      const rawMap = new Map<string, Uint8Array>();
      for (const [k, v] of extracted.entries()) rawMap.set(k, v);
      runInMemoryShake(rawMap);
    } else if (typeof input.sourcePath === 'string' && input.sourcePath.trim()) {
      const resolved = path.resolve(input.sourcePath.trim());
      assertSafeUploadSourcePath(resolved);
      const info = await lstat(resolved).catch(() => null);
      if (!info) {
        throw new HtmlCommunityError(`Source path not found: ${input.sourcePath}`, 404, 'NOT_FOUND');
      }
      if (info.isSymbolicLink()) {
        throw new HtmlCommunityError('Symlinks cannot be uploaded', 400, 'INVALID_PATH');
      }
      if (info.isFile()) {
        if (/\.zip$/i.test(resolved)) {
          const zipBuffer = await readBoundedRegularFile(resolved, MAX_SCAN_BYTES);
          let extracted: Map<string, Buffer>;
          try {
            extracted = readProjectZip(zipBuffer);
          } catch (err) {
            throw new HtmlCommunityError((err as Error).message, 400, 'INVALID_ZIP');
          }
          const rawMap = new Map<string, Uint8Array>();
          for (const [k, v] of extracted.entries()) rawMap.set(k, v);
          runInMemoryShake(rawMap);
        } else if (/\.html?$/i.test(resolved)) {
          const buf = await readBoundedRegularFile(resolved);
          runInMemoryShake(new Map<string, Uint8Array>([['index.html', buf]]));
        } else {
          throw new HtmlCommunityError('Single file must be .html, .htm, or .zip', 400, 'UNSUPPORTED_FILE_TYPE');
        }
      } else if (info.isDirectory()) {
        const scanned = await scanLocalDirectoryLazy(resolved);
        if (scanned.entries.size === 0) {
          if (scanned.skippedUnsupported.length > 0) {
            throw new HtmlCommunityError('HTML upload must include an .html or .htm entry file', 400, 'MISSING_HTML_ENTRY');
          }
          throw new HtmlCommunityError('No valid files found in upload', 400, 'EMPTY_UPLOAD');
        }
        let shaken;
        try {
          shaken = await treeShakeHtmlBundleLazy(scanned.entries, { requestedEntry: input.entryPath });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.startsWith('MISSING_HTML_ENTRY:')) {
            throw new HtmlCommunityError('HTML upload must include an .html or .htm entry file', 400, 'MISSING_HTML_ENTRY');
          }
          throw err;
        }
        entryPath = shaken.entryPath;
        for (const [keptRel, origRel] of shaken.sourcePathByKeptPath.entries()) {
          const cached = shaken.cachedBytes.get(keptRel);
          if (cached) {
            keptFiles.set(keptRel, Buffer.isBuffer(cached) ? cached : Buffer.from(cached));
          } else {
            const rawBytes = await scanned.entries.get(origRel)!.readBytes();
            keptFiles.set(keptRel, Buffer.isBuffer(rawBytes) ? rawBytes : Buffer.from(rawBytes));
          }
        }
        const entryHtmlText = keptFiles.get(entryPath)?.toString('utf8') ?? '';
        const uncompiled = extractHtmlUncompiledEntryRefs(entryHtmlText, entryPath, scanned.rawPaths);
        if (uncompiled.length > 0) {
          throw new HtmlCommunityError(
            `This bundle references uncompiled source files (${uncompiled.slice(0, 3).join(', ')}). Build it first and upload the output folder.`,
            400,
            'UNCOMPILED_SOURCE',
          );
        }
        optimization = mergeSkippedIntoOptimization(shaken.optimization, scanned.skippedUnsupported);
      }
    } else {
      throw new HtmlCommunityError('Provide HTML code, files, a ZIP archive, or a local path', 400, 'MISSING_CONTENT');
    }

    if (keptFiles.size === 0) {
      throw new HtmlCommunityError('No valid files found in upload', 400, 'EMPTY_UPLOAD');
    }
    if (keptFiles.size > MAX_UPLOAD_FILES) {
      throw new HtmlCommunityError('Upload exceeds 500 files limit', 413, 'UPLOAD_TOO_LARGE');
    }

    const sanitized = new Map<string, Buffer>();
    let totalBytes = 0;
    for (const [rel, buf] of keptFiles.entries()) {
      const cleanRel = normalizeRelativeUploadPath(rel);
      totalBytes += buf.length;
      if (totalBytes > MAX_UPLOAD_BYTES) {
        throw new HtmlCommunityError('Expanded upload exceeds 50 MiB limit', 413, 'UPLOAD_TOO_LARGE');
      }
      sanitized.set(cleanRel, buf);
    }

    entryPath = normalizeRelativeUploadPath(entryPath);
    if (!sanitized.has(entryPath)) {
      throw new HtmlCommunityError('HTML upload must include an .html or .htm entry file', 400, 'MISSING_HTML_ENTRY');
    }
    const preflight = runHtmlModerationPreflight(sanitized, entryPath);
    const meta = extractHtmlHeadMetadata(sanitized.get(entryPath)?.toString('utf8') ?? '');

    const hasher = createHash('sha256');
    hasher.update(entryPath).update('\0');
    for (const rel of [...sanitized.keys()].sort()) {
      hasher.update(rel).update('\0').update(sanitized.get(rel)!).update('\0');
    }
    const uploadId = `html-${hasher.digest('hex').slice(0, 12)}`;
    const uploadDir = path.join(this.uploadsRoot, uploadId);
    await mkdir(uploadDir, { recursive: true });
    for (const [rel, buf] of sanitized.entries()) {
      const target = path.join(uploadDir, rel);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, buf);
    }

    return {
      uploadId,
      uploadDir,
      entryPath,
      fileCount: sanitized.size,
      totalBytes,
      inferredTitle: meta.title,
      inferredDescription: meta.description,
      preflight,
      ...(optimization ? { optimization } : {}),
    };
  }

  async deployAndMaybeSubmit(
    input: UploadDeployHtmlInput,
    origin: string,
  ): Promise<{
    item: HtmlCommunitySubmissionRecord;
    deployment: WebPublicationRecord | null;
    notice: string;
    optimization?: HtmlBundleOptimizationSummary;
  }> {
    const viewer = await resolveHtmlCommunityViewer(this.dataDirectory);
    let existingToUpdate: HtmlCommunitySubmissionRecord | null = null;
    if (input.updateSubmissionId?.trim()) {
      const state = await this.readState();
      const found = state.submissions[input.updateSubmissionId.trim()];
      if (!found) {
        throw new HtmlCommunityError('Submission to update was not found', 404, 'NOT_FOUND');
      }
      if (found.authorId !== viewer.viewerId) {
        throw new HtmlCommunityError('You can only update your own published links', 403, 'FORBIDDEN');
      }
      existingToUpdate = found;
    }

    let targetKind: WebPublishTargetKind = 'html';
    let targetId = '';
    let uploadId: string | undefined;
    let sourcePath = '';
    let entryPath = 'index.html';
    let title = input.title?.trim() || existingToUpdate?.title || '';
    let description = input.description !== undefined ? input.description.trim() : (existingToUpdate?.description || '');
    let preflight: HtmlModerationPreflight | undefined;
    let fileCount = 1;
    let totalBytes = 0;
    let stagedOptimization: HtmlBundleOptimizationSummary | undefined;

    if (input.project?.targetKind && input.project?.targetId) {
      targetKind = input.project.targetKind;
      targetId = input.project.targetId.trim();
      const store = new WorkspaceStore(this.dataDirectory);
      const resolved = await resolveWebPublishTarget(store, {
        targetKind,
        targetId,
        title: title || undefined,
      }, origin);
      sourcePath = resolved.sourcePath;
      entryPath = resolved.entryPath;
      if (!title) title = resolved.title;
    } else {
      const staged = await this.stageHtmlUpload({
        ...input,
        entryPath: input.entryPath || (typeof input.htmlContent === 'string' && existingToUpdate?.entryPath ? existingToUpdate.entryPath : undefined),
      });
      uploadId = staged.uploadId;
      sourcePath = staged.uploadDir;
      entryPath = staged.entryPath;
      fileCount = staged.fileCount;
      totalBytes = staged.totalBytes;
      preflight = staged.preflight;
      stagedOptimization = staged.optimization;
      targetId = existingToUpdate
        ? (existingToUpdate.webPublish?.targetKind === 'html'
            ? existingToUpdate.webPublish.targetId
            : existingToUpdate.uploadId || staged.uploadId)
        : staged.uploadId;
      if (!input.title?.trim()) {
        title = staged.inferredTitle || existingToUpdate?.title || 'Interactive HTML Page';
      }
      if (input.description === undefined) {
        description = staged.inferredDescription || existingToUpdate?.description || '';
      }
    }

    const tags = input.tags
      ? normalizeHtmlTags(input.tags)
      : existingToUpdate?.tags ?? [];
    const category = input.category && isValidHtmlCategory(input.category)
      ? input.category
      : existingToUpdate?.category ?? inferHtmlCategoryFromMetadata({
          scenario: targetKind === 'game' ? 'game' : targetKind === 'motion' ? 'motion' : undefined,
          title,
          description,
          tags,
        });

    let deployment: WebPublicationRecord | null = null;
    try {
      await requireLocalPublishIdentity(this.publishService, targetKind);
      const store = new WorkspaceStore(this.dataDirectory);
      const resolved = await resolveWebPublishTarget(store, {
        targetKind,
        targetId,
        sourcePath: targetKind === 'html' ? sourcePath : undefined,
        filePath: entryPath,
        title,
      }, origin);
      const published = await this.publishService.publish(resolved, {
        filePath: entryPath,
        name: title,
        mode: input.deployMode,
      });
      deployment = published.publication;
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error);
      const code = (error as { code?: string } | null)?.code;
      const isAuthMissing = raw.startsWith('OPENDESIGN_SIGN_IN_REQUIRED') || code === 'OPENDESIGN_SIGN_IN_REQUIRED';
      if (!isAuthMissing || !input.allowLocalFallback || targetKind !== 'html') {
        if (isAuthMissing) {
          throw new HtmlCommunityError(
            'Sign in with OpenDesign to publish HTML to the cloud and generate a public share link.',
            401,
            'AUTH_REQUIRED',
            { settingsHandoff: buildMediaSettingsHandoff('agent_design_deploy_signed_out') },
          );
        }
        const mapped = mapWebPublishError(error);
        throw new HtmlCommunityError(mapped.message, mapped.status, mapped.code);
      }
    }

    const submitToCommunity = Boolean(input.submitToCommunity);
    const now = Date.now();
    const submissionId = existingToUpdate
      ? existingToUpdate.id
      : `sub-${targetKind}-${slugifyTitle(targetId)}-${createHash('sha256').update(`${targetKind}:${targetId}`).digest('hex').slice(0, 6)}`;
    const localPreviewUrl = uploadId
      ? `/motion-api/html-community/preview/${encodeURIComponent(uploadId)}/${entryPath.split('/').map(encodeURIComponent).join('/')}`
      : targetKind === 'game'
        ? `/motion-api/games/${encodeURIComponent(targetId)}/play/`
        : targetKind === 'design'
          ? `/motion-api/design/raw/${encodeURIComponent(targetId)}/${entryPath.split('/').map(encodeURIComponent).join('/')}`
          : '';
    const shareUrl = deployment?.url || existingToUpdate?.shareUrl || localPreviewUrl;
    const previewUrl = localPreviewUrl || deployment?.url || '';

    const item = await this.runSerialized(async () => {
      const state = await this.readState();
      const profile = await this.ensureProfile(state, viewer.viewerId, viewer.displayName);
      const existing = state.submissions[submissionId];
      const moderationStatus: HtmlCommunityModerationStatus = submitToCommunity ? 'pending' : 'none';
      const fallbackVersion = existing?.webPublish?.version !== undefined
        ? existing.webPublish.version + 1
        : 1;
      const record: HtmlCommunitySubmissionRecord = {
        id: submissionId,
        slug: deployment?.slug || existing?.slug || slugifyTitle(title),
        title,
        description,
        category,
        tags: tags.length ? tags : [category],
        sourceKind: 'user-published',
        deploymentMode: deployment ? 'cloud' : 'local_preview',
        shareUrl,
        previewUrl,
        coverUrl: existing?.coverUrl ?? null,
        authorId: viewer.viewerId,
        authorName: profile.displayName || viewer.displayName || 'Creator',
        authorHandle: profile.handle,
        authorAvatar: profile.avatarUrl ?? null,
        visibility: submitToCommunity ? 'public' : 'unlisted',
        moderationStatus,
        moderationReason: null,
        reviewedAt: null,
        preflight: preflight ?? existing?.preflight,
        allowRemix: input.allowRemix !== undefined ? input.allowRemix !== false : (existing?.allowRemix ?? true),
        remixTarget: {
          studio: category === 'games' ? 'game' : category === 'motion-3d' ? 'motion' : 'design',
          mode: category === 'games' ? 'game' : category === 'motion-3d' ? 'motion' : 'design',
          prompt: `Create an original interactive HTML creation inspired by "${title}": ${description || 'clean modern layout and responsive controls.'}`,
        },
        qualityScore: preflight?.autoScore ?? existing?.qualityScore ?? 82,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        publishedAt: deployment?.publishedAt ?? existing?.publishedAt ?? now,
        stats: existing?.stats ?? {
          views: 0,
          plays: 0,
          likes: 0,
          remixes: 0,
          comments: 0,
          shares: 0,
          reactions: {},
        },
        webPublish: deployment
          ? {
              targetKind: deployment.targetKind,
              targetId: deployment.targetId,
              slug: deployment.slug,
              version: deployment.version,
              status: deployment.status,
              totalBytes: deployment.totalBytes,
              fileCount: deployment.fileCount,
              cloudStats: deployment.stats,
            }
          : {
              targetKind,
              targetId,
              ...(existing ? { version: fallbackVersion } : {}),
              status: 'local_preview',
              totalBytes,
              fileCount,
            },
        uploadId: uploadId ?? existing?.uploadId,
        entryPath,
        sourcePath: sourcePath || existing?.sourcePath,
      };
      state.submissions[submissionId] = record;
      if (submitToCommunity) {
        state.moderationLog.unshift({
          id: `mod-${randomUUID().slice(0, 8)}`,
          itemId: submissionId,
          decision: 'submit',
          actorId: viewer.viewerId,
          at: now,
        });
        state.moderationLog = state.moderationLog.slice(0, 500);
      }
      await this.writeState(state);
      return record;
    });

    const updatedVersion = item.webPublish?.version ?? 2;
    const notice = existingToUpdate && deployment
      ? submitToCommunity
        ? `Updated your live link to v${updatedVersion}. Your existing share URL stays the same; community listing is pending moderation review.`
        : `Updated your live link to v${updatedVersion}. Your existing share URL stays the same.`
      : deployment
        ? submitToCommunity
          ? 'Deployed to cloud. Live share link is active now; community listing is pending moderation review.'
          : 'Deployed to cloud. Your shareable link is ready.'
        : submitToCommunity
          ? 'Saved local preview and queued for community review. Sign in to publish a public cloud link.'
          : 'Saved local preview. Sign in to deploy to OpenDesign Cloud.';

    return { item, deployment, notice, ...(stagedOptimization ? { optimization: stagedOptimization } : {}) };
  }

  async submitExistingToCommunity(input: {
    submissionId?: string;
    targetKind?: WebPublishTargetKind;
    targetId?: string;
    title?: string;
    description?: string;
    category?: HtmlCommunityCategory;
    tags?: string[];
    allowRemix?: boolean;
  }): Promise<HtmlCommunitySubmissionRecord> {
    const viewer = await resolveHtmlCommunityViewer(this.dataDirectory);
    const publications = await this.publishService.listAll().then(r => r.publications).catch(() => [] as WebPublicationRecord[]);

    return this.runSerialized(async () => {
      const state = await this.readState();
      const profile = await this.ensureProfile(state, viewer.viewerId, viewer.displayName);
      const now = Date.now();

      let targetRecord = input.submissionId ? state.submissions[input.submissionId] : undefined;
      if (!targetRecord && input.targetKind && input.targetId) {
        targetRecord = Object.values(state.submissions).find(
          s => s.webPublish?.targetKind === input.targetKind && s.webPublish?.targetId === input.targetId,
        );
      }

      if (!targetRecord && input.targetKind && input.targetId) {
        const pub = publications.find(p => p.targetKind === input.targetKind && p.targetId === input.targetId);
        if (!pub) {
          throw new HtmlCommunityError('Published item not found. Deploy to cloud first.', 404, 'NOT_FOUND');
        }
        const id = `sub-${pub.targetKind}-${slugifyTitle(pub.targetId)}-${createHash('sha256').update(`${pub.targetKind}:${pub.targetId}`).digest('hex').slice(0, 6)}`;
        const title = input.title?.trim() || pub.name || pub.targetId;
        const category = input.category && isValidHtmlCategory(input.category)
          ? input.category
          : inferHtmlCategoryFromMetadata({ scenario: pub.targetKind, title, description: input.description, tags: input.tags });
        targetRecord = {
          id,
          slug: pub.slug,
          title,
          description: input.description?.trim() || '',
          category,
          tags: normalizeHtmlTags(input.tags?.length ? input.tags : [pub.targetKind, category]),
          sourceKind: 'user-published',
          deploymentMode: 'cloud',
          shareUrl: pub.url || '',
          previewUrl: pub.url || '',
          coverUrl: null,
          authorId: viewer.viewerId,
          authorName: profile.displayName || viewer.displayName || 'Creator',
          authorHandle: profile.handle,
          authorAvatar: profile.avatarUrl ?? null,
          visibility: 'public',
          moderationStatus: 'pending',
          moderationReason: null,
          reviewedAt: null,
          allowRemix: input.allowRemix !== false,
          remixTarget: {
            studio: pub.targetKind === 'game' ? 'game' : pub.targetKind === 'motion' ? 'motion' : 'design',
            mode: pub.targetKind === 'game' ? 'game' : pub.targetKind === 'motion' ? 'motion' : 'design',
            prompt: `Create an interactive HTML creation inspired by "${title}".`,
          },
          qualityScore: 82,
          createdAt: pub.publishedAt || now,
          updatedAt: now,
          publishedAt: pub.publishedAt || now,
          stats: { views: pub.stats?.plays ?? 0, plays: pub.stats?.plays ?? 0, likes: 0, remixes: 0, comments: 0, shares: 0, reactions: {} },
          webPublish: {
            targetKind: pub.targetKind,
            targetId: pub.targetId,
            slug: pub.slug,
            version: pub.version,
            status: pub.status,
            totalBytes: pub.totalBytes,
            fileCount: pub.fileCount,
            cloudStats: pub.stats,
          },
          entryPath: pub.entryPath,
        };
      }

      if (!targetRecord) {
        throw new HtmlCommunityError('Submission not found', 404, 'NOT_FOUND');
      }

      if (input.title?.trim()) targetRecord.title = input.title.trim();
      if (input.description !== undefined) targetRecord.description = input.description.trim();
      if (input.category && isValidHtmlCategory(input.category)) targetRecord.category = input.category;
      if (input.tags) targetRecord.tags = normalizeHtmlTags(input.tags);
      if (input.allowRemix !== undefined) targetRecord.allowRemix = input.allowRemix;
      targetRecord.visibility = 'public';
      targetRecord.moderationStatus = 'pending';
      targetRecord.moderationReason = null;
      targetRecord.reviewedAt = null;
      targetRecord.updatedAt = now;

      state.submissions[targetRecord.id] = targetRecord;
      state.moderationLog.unshift({
        id: `mod-${randomUUID().slice(0, 8)}`,
        itemId: targetRecord.id,
        decision: 'submit',
        actorId: viewer.viewerId,
        at: now,
      });
      await this.writeState(state);
      return targetRecord;
    });
  }

  async withdrawSubmission(id: string): Promise<HtmlCommunitySubmissionRecord> {
    const viewer = await resolveHtmlCommunityViewer(this.dataDirectory);
    return this.runSerialized(async () => {
      const state = await this.readState();
      const record = state.submissions[id];
      if (!record) throw new HtmlCommunityError('Submission not found', 404, 'NOT_FOUND');
      record.visibility = 'unlisted';
      record.moderationStatus = 'none';
      record.moderationReason = null;
      record.updatedAt = Date.now();
      state.moderationLog.unshift({
        id: `mod-${randomUUID().slice(0, 8)}`,
        itemId: id,
        decision: 'withdraw',
        actorId: viewer.viewerId,
        at: Date.now(),
      });
      await this.writeState(state);
      return record;
    });
  }

  async upgradeSubmissionToCloud(id: string, origin: string): Promise<HtmlCommunitySubmissionRecord> {
    const state = await this.readState();
    const record = state.submissions[id];
    if (!record) throw new HtmlCommunityError('Submission not found', 404, 'NOT_FOUND');
    if (!record.sourcePath) {
      throw new HtmlCommunityError('Original staged HTML files are no longer available locally', 400, 'MISSING_SOURCE');
    }
    const result = await this.deployAndMaybeSubmit(
      {
        updateSubmissionId: id,
        sourcePath: record.sourcePath,
        title: record.title,
        description: record.description,
        category: record.category,
        tags: record.tags,
        allowRemix: record.allowRemix,
        submitToCommunity: record.visibility === 'public',
        allowLocalFallback: false,
        entryPath: record.entryPath,
      },
      origin,
    );
    return result.item;
  }

  async deleteSubmission(id: string, unpublishCloud = false): Promise<{ deleted: boolean }> {
    const existing = (await this.readState()).submissions[id];
    if (!existing) throw new HtmlCommunityError('Submission not found', 404, 'NOT_FOUND');
    if (unpublishCloud && existing.deploymentMode === 'cloud' && existing.webPublish) {
      const target = {
        kind: existing.webPublish.targetKind,
        id: existing.webPublish.targetId,
        entryPath: existing.entryPath || 'index.html',
      };
      await this.publishService.unpublish(target, { filePath: existing.entryPath }).catch(() => undefined);
    }
    await this.runSerialized(async () => {
      const state = await this.readState();
      delete state.submissions[id];
      delete state.comments[id];
      await this.writeState(state);
    });
    if (existing.uploadId) {
      await rm(path.join(this.uploadsRoot, existing.uploadId), { recursive: true, force: true }).catch(() => undefined);
    }
    return { deleted: true };
  }

  async reviewModeration(
    id: string,
    input: { decision: 'approve' | 'feature' | 'reject'; reason?: string },
  ): Promise<HtmlCommunitySubmissionRecord> {
    const viewer = await resolveHtmlCommunityViewer(this.dataDirectory);
    if (!['approve', 'feature', 'reject'].includes(input.decision)) {
      throw new HtmlCommunityError('decision must be approve, feature, or reject', 400, 'INVALID_DECISION');
    }
    return this.runSerialized(async () => {
      const state = await this.readState();
      const record = state.submissions[id];
      if (!record) throw new HtmlCommunityError('Submission not found', 404, 'NOT_FOUND');
      const now = Date.now();
      record.moderationStatus =
        input.decision === 'feature'
          ? 'featured'
          : input.decision === 'approve'
            ? 'approved'
            : 'rejected';
      record.moderationReason = input.decision === 'reject' ? (input.reason?.trim() || 'Did not meet community publishing guidelines.') : null;
      record.reviewedAt = now;
      record.updatedAt = now;
      if (input.decision !== 'reject') {
        record.visibility = 'public';
      }
      state.moderationLog.unshift({
        id: `mod-${randomUUID().slice(0, 8)}`,
        itemId: id,
        decision: input.decision,
        reason: record.moderationReason,
        actorId: viewer.viewerId,
        at: now,
      });
      state.moderationLog = state.moderationLog.slice(0, 500);
      await this.writeState(state);
      return record;
    });
  }

  async listModerationQueue(statusFilter?: HtmlCommunityModerationStatus | 'all'): Promise<{
    items: HtmlCommunitySubmissionRecord[];
    pendingCount: number;
  }> {
    const state = await this.readState();
    const all = Object.values(state.submissions)
      .filter(s => s.moderationStatus !== 'none')
      .sort((a, b) => b.updatedAt - a.updatedAt);
    const pendingCount = all.filter(s => s.moderationStatus === 'pending').length;
    const items = statusFilter && statusFilter !== 'all'
      ? all.filter(s => s.moderationStatus === statusFilter)
      : all;
    return { items, pendingCount };
  }

  private mergeStats(item: HtmlCommunityItem, state: PersistedHtmlCommunityState): HtmlCommunityItem {
    const delta = state.statsOverrides[item.id];
    const commentCount = (state.comments[item.id] ?? []).length;
    if (!delta && commentCount === 0) return item;
    const reactions: Record<string, number> = { ...item.stats.reactions };
    if (delta) {
      for (const [k, v] of Object.entries(delta.reactions)) {
        reactions[k] = Math.max(0, (reactions[k] ?? 0) + v);
      }
    }
    return {
      ...item,
      stats: {
        views: Math.max(0, item.stats.views + (delta?.views ?? 0)),
        plays: Math.max(0, item.stats.plays + (delta?.plays ?? 0)),
        likes: Math.max(0, item.stats.likes + (delta?.likes ?? 0)),
        remixes: Math.max(0, item.stats.remixes + (delta?.remixes ?? 0)),
        comments: Math.max(0, item.stats.comments + commentCount),
        shares: Math.max(0, item.stats.shares + (delta?.shares ?? 0)),
        reactions,
      },
    };
  }

  private async loadMergedCorpus(state: PersistedHtmlCommunityState): Promise<HtmlCommunityItem[]> {
    const seeded = await loadSeededHtmlCommunityCatalog();
    const userSubmissions = Object.values(state.submissions);
    const map = new Map<string, HtmlCommunityItem>();
    for (const item of seeded) map.set(item.id, this.mergeStats(item, state));
    for (const sub of userSubmissions) map.set(sub.id, this.mergeStats(sub, state));
    return [...map.values()];
  }

  async feed(query: {
    sort?: HtmlCommunitySortMode;
    category?: HtmlCommunityCategory | 'all';
    topic?: string;
    query?: string;
    limit?: number;
    cursor?: string;
    seed?: string;
    exclude?: readonly string[];
    studioHints?: readonly string[];
  } = {}): Promise<HtmlCommunityFeedResponse> {
    const viewer = await resolveHtmlCommunityViewer(this.dataDirectory);
    const state = await this.readState();
    const profile = state.profiles[viewer.viewerId] ?? defaultProfile(viewer.viewerId, viewer.displayName);
    const corpus = await this.loadMergedCorpus(state);

    const offset = /^\d+$/.test(query.cursor ?? '') ? Number(query.cursor) : 0;
    const limit = Math.min(Math.max(1, query.limit ?? 24), 60);
    const sort: HtmlCommunitySortMode =
      query.sort && ['for_you', 'trending', 'latest', 'following'].includes(query.sort)
        ? query.sort
        : 'for_you';

    const ranked = rankHtmlCommunityFeed(corpus, profile, {
      sort,
      category: query.category ?? 'all',
      topic: query.topic,
      query: query.query,
      limit,
      offset,
      seed: query.seed,
      excludeIds: query.exclude?.length ? new Set(query.exclude) : undefined,
      studioHints: query.studioHints,
    });

    const pendingModerationCount = Object.values(state.submissions).filter(s => s.moderationStatus === 'pending').length;

    return {
      items: ranked.items,
      total: ranked.total,
      nextCursor: ranked.nextOffset !== null ? String(ranked.nextOffset) : null,
      sort,
      categoryCounts: ranked.categoryCounts,
      hotItems7d: computeHotHtmlItems(corpus, 7, 5),
      hotItems30d: computeHotHtmlItems(corpus, 30, 5),
      hotTopics: computeHotHtmlTopics(corpus, 14),
      suggestedAuthors: computeSuggestedAuthors(corpus, 6),
      pendingModerationCount,
      viewer: {
        viewerId: viewer.viewerId,
        likedIds: profile.likedIds,
        bookmarkedIds: profile.bookmarkedIds,
        reactions: profile.reactions,
        follows: profile.follows,
      },
    };
  }

  async getItem(id: string): Promise<{
    item: HtmlCommunityItem;
    comments: HtmlCommunityComment[];
    related: HtmlCommunityItem[];
    viewer: { liked: boolean; bookmarked: boolean; reactions: HtmlCommunityReactionId[] };
  }> {
    const viewer = await resolveHtmlCommunityViewer(this.dataDirectory);
    const state = await this.readState();
    const profile = state.profiles[viewer.viewerId] ?? defaultProfile(viewer.viewerId, viewer.displayName);
    const corpus = await this.loadMergedCorpus(state);
    const item = corpus.find(entry => entry.id === id);
    if (!item) throw new HtmlCommunityError('HTML item not found', 404, 'NOT_FOUND');

    const canViewPrivate = item.authorId === viewer.viewerId;
    if (!isVisibleInPublicHtmlCommunity(item) && !canViewPrivate) {
      throw new HtmlCommunityError('Item is not publicly visible', 404, 'NOT_FOUND');
    }

    const related = rankHtmlCommunityFeed(corpus, profile, {
      sort: 'for_you',
      category: item.category,
      limit: 4,
      excludeIds: new Set([item.id]),
    }).items;

    return {
      item,
      comments: state.comments[id] ?? [],
      related,
      viewer: {
        liked: profile.likedIds.includes(id),
        bookmarked: profile.bookmarkedIds.includes(id),
        reactions: profile.reactions[id] ?? [],
      },
    };
  }

  async interact(
    id: string,
    input: {
      action: HtmlUserEngagementAction;
      on?: boolean;
      reaction?: HtmlCommunityReactionId;
      dwellMs?: number;
    },
  ): Promise<{
    item: HtmlCommunityItem;
    viewer: HtmlUserProfile;
  }> {
    const viewer = await resolveHtmlCommunityViewer(this.dataDirectory);
    const seeded = await loadSeededHtmlCommunityCatalog();

    return this.runSerialized(async () => {
      const state = await this.readState();
      const profile = await this.ensureProfile(state, viewer.viewerId, viewer.displayName);
      const baseItem = state.submissions[id] ?? seeded.find(entry => entry.id === id);
      if (!baseItem) throw new HtmlCommunityError('HTML item not found', 404, 'NOT_FOUND');

      const override = state.statsOverrides[id] ?? {
        views: 0,
        plays: 0,
        likes: 0,
        remixes: 0,
        comments: 0,
        shares: 0,
        reactions: {},
      };
      const now = Date.now();
      let recordEngagement = true;

      switch (input.action) {
        case 'view':
          override.views += 1;
          break;
        case 'dwell':
          override.plays += 1;
          break;
        case 'remix':
          override.remixes += 1;
          break;
        case 'share':
          override.shares += 1;
          break;
        case 'like': {
          const currentlyLiked = profile.likedIds.includes(id);
          const nextOn = input.on ?? !currentlyLiked;
          if (nextOn && !currentlyLiked) {
            profile.likedIds.push(id);
            override.likes += 1;
          } else if (!nextOn && currentlyLiked) {
            profile.likedIds = profile.likedIds.filter(x => x !== id);
            override.likes = Math.max(-baseItem.stats.likes, override.likes - 1);
            recordEngagement = false;
          } else {
            recordEngagement = false;
          }
          break;
        }
        case 'bookmark': {
          const currentlySaved = profile.bookmarkedIds.includes(id);
          const nextOn = input.on ?? !currentlySaved;
          if (nextOn && !currentlySaved) {
            profile.bookmarkedIds.push(id);
          } else if (!nextOn && currentlySaved) {
            profile.bookmarkedIds = profile.bookmarkedIds.filter(x => x !== id);
            recordEngagement = false;
          } else {
            recordEngagement = false;
          }
          break;
        }
        case 'reaction': {
          if (!input.reaction || !reactionSet.has(input.reaction)) {
            throw new HtmlCommunityError('Invalid reaction id', 400, 'INVALID_REACTION');
          }
          const current = profile.reactions[id] ?? [];
          const exists = current.includes(input.reaction);
          const nextOn = input.on ?? !exists;
          if (nextOn && !exists) {
            profile.reactions[id] = [...current, input.reaction];
            override.reactions[input.reaction] = (override.reactions[input.reaction] ?? 0) + 1;
          } else if (!nextOn && exists) {
            profile.reactions[id] = current.filter(r => r !== input.reaction);
            override.reactions[input.reaction] = (override.reactions[input.reaction] ?? 0) - 1;
            recordEngagement = false;
          } else {
            recordEngagement = false;
          }
          break;
        }
        case 'not_interested': {
          if (!profile.notInterestedIds.includes(id)) {
            profile.notInterestedIds.push(id);
          }
          break;
        }
        default:
          throw new HtmlCommunityError('Unsupported interaction action', 400, 'INVALID_ACTION');
      }

      if (recordEngagement) {
        profile.engagements.unshift({
          itemId: baseItem.id,
          category: baseItem.category,
          tags: baseItem.tags,
          authorId: baseItem.authorId,
          action: input.action,
          ...(typeof input.dwellMs === 'number' ? { dwellMs: input.dwellMs } : {}),
          at: now,
        });
        profile.engagements = profile.engagements.slice(0, MAX_ENGAGEMENTS);
      }

      profile.updatedAt = now;
      state.statsOverrides[id] = override;
      state.profiles[viewer.viewerId] = profile;
      await this.writeState(state);

      return {
        item: this.mergeStats(baseItem, state),
        viewer: profile,
      };
    });
  }

  async addComment(id: string, input: { body: string; parentId?: string | null }): Promise<{
    comment: HtmlCommunityComment;
    comments: HtmlCommunityComment[];
  }> {
    const body = input.body?.trim() ?? '';
    if (!body) throw new HtmlCommunityError('Comment body cannot be empty', 400, 'EMPTY_COMMENT');
    if (body.length > MAX_COMMENT_CHARS) {
      throw new HtmlCommunityError(`Comment exceeds ${MAX_COMMENT_CHARS} characters`, 400, 'COMMENT_TOO_LONG');
    }
    const viewer = await resolveHtmlCommunityViewer(this.dataDirectory);
    const seeded = await loadSeededHtmlCommunityCatalog();

    return this.runSerialized(async () => {
      const state = await this.readState();
      const profile = await this.ensureProfile(state, viewer.viewerId, viewer.displayName);
      const baseItem = state.submissions[id] ?? seeded.find(entry => entry.id === id);
      if (!baseItem) throw new HtmlCommunityError('HTML item not found', 404, 'NOT_FOUND');

      const existingComments = state.comments[id] ?? [];
      let parentId: string | null = input.parentId?.trim() || null;
      if (parentId) {
        const parent = existingComments.find(c => c.id === parentId);
        if (!parent) throw new HtmlCommunityError('Parent comment not found', 404, 'NOT_FOUND');
        // Enforce strictly 1-level replies (like amr/services/api/src/collab/public-share-comments.ts).
        if (parent.parentId) parentId = parent.parentId;
      }

      const comment: HtmlCommunityComment = {
        id: `cmt-${randomUUID().slice(0, 10)}`,
        itemId: id,
        parentId,
        authorId: viewer.viewerId,
        authorName: profile.displayName || viewer.displayName || 'Creator',
        body,
        createdAt: Date.now(),
      };
      const nextComments = [...existingComments, comment];
      state.comments[id] = nextComments;

      profile.engagements.unshift({
        itemId: baseItem.id,
        category: baseItem.category,
        tags: baseItem.tags,
        authorId: baseItem.authorId,
        action: 'comment',
        at: Date.now(),
      });
      profile.engagements = profile.engagements.slice(0, MAX_ENGAGEMENTS);
      profile.updatedAt = Date.now();
      state.profiles[viewer.viewerId] = profile;

      await this.writeState(state);
      return { comment, comments: nextComments };
    });
  }

  async updateFollows(patch: {
    category?: HtmlCommunityCategory;
    topic?: string;
    authorId?: string;
    on?: boolean;
    resetRecommendations?: boolean;
  }): Promise<HtmlUserFollows> {
    const viewer = await resolveHtmlCommunityViewer(this.dataDirectory);
    return this.runSerialized(async () => {
      const state = await this.readState();
      const profile = await this.ensureProfile(state, viewer.viewerId, viewer.displayName);

      if (patch.resetRecommendations) {
        profile.notInterestedIds = [];
        profile.engagements = [];
      }
      if (patch.category && isValidHtmlCategory(patch.category)) {
        const has = profile.follows.categories.includes(patch.category);
        const on = patch.on ?? !has;
        profile.follows.categories = on
          ? [...new Set([...profile.follows.categories, patch.category])]
          : profile.follows.categories.filter(c => c !== patch.category);
      }
      if (patch.topic?.trim()) {
        const clean = patch.topic.trim().toLowerCase();
        const has = profile.follows.topics.includes(clean);
        const on = patch.on ?? !has;
        profile.follows.topics = on
          ? [...new Set([...profile.follows.topics, clean])]
          : profile.follows.topics.filter(t => t !== clean);
      }
      if (patch.authorId?.trim()) {
        const clean = patch.authorId.trim();
        const has = profile.follows.authors.includes(clean);
        const on = patch.on ?? !has;
        profile.follows.authors = on
          ? [...new Set([...profile.follows.authors, clean])]
          : profile.follows.authors.filter(a => a !== clean);
      }

      profile.updatedAt = Date.now();
      state.profiles[viewer.viewerId] = profile;
      await this.writeState(state);
      return profile.follows;
    });
  }

  async updateProfile(patch: {
    displayName?: string;
    handle?: string;
    bio?: string;
    website?: string | null;
    avatarUrl?: string | null;
    coverUrl?: string | null;
    coverPreset?: HtmlProfileCoverPreset;
  }): Promise<HtmlUserProfile> {
    const nextAvatar = normalizeProfileMediaUrl(patch.avatarUrl);
    const nextCover = normalizeProfileMediaUrl(patch.coverUrl);
    if (patch.coverPreset !== undefined && !COVER_PRESET_SET.has(patch.coverPreset)) {
      throw new HtmlCommunityError('Invalid cover preset', 400, 'INVALID_COVER_PRESET');
    }

    const viewer = await resolveHtmlCommunityViewer(this.dataDirectory);
    return this.runSerialized(async () => {
      const state = await this.readState();
      const profile = await this.ensureProfile(state, viewer.viewerId, viewer.displayName);
      if (typeof patch.displayName === 'string' && patch.displayName.trim()) {
        profile.displayName = patch.displayName.trim().slice(0, 60);
      }
      if (typeof patch.handle === 'string' && patch.handle.trim()) {
        const clean = patch.handle.trim().replace(/^@+/, '').replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 32);
        if (clean) profile.handle = `@${clean}`;
      }
      if (typeof patch.bio === 'string') {
        profile.bio = patch.bio.trim().slice(0, 280);
      }
      if (patch.website !== undefined) {
        const w = patch.website?.trim() ?? '';
        profile.website = w && /^https?:\/\//i.test(w) ? w.slice(0, 200) : null;
      }
      if (nextAvatar !== undefined) {
        profile.avatarUrl = nextAvatar;
      }
      if (nextCover !== undefined) {
        profile.coverUrl = nextCover;
      }
      if (patch.coverPreset !== undefined) {
        profile.coverPreset = patch.coverPreset;
      }
      profile.updatedAt = Date.now();
      state.profiles[viewer.viewerId] = profile;
      await this.writeState(state);
      return profile;
    });
  }

  async saveProfileMedia(input: {
    kind?: string;
    dataBase64?: string;
    mime?: string;
  }): Promise<{ url: string; profile: HtmlUserProfile }> {
    const kind = input.kind === 'avatar' ? 'avatar' : input.kind === 'cover' ? 'cover' : null;
    if (!kind) {
      throw new HtmlCommunityError('Media kind must be "avatar" or "cover"', 400, 'INVALID_ARGUMENT');
    }
    if (typeof input.dataBase64 !== 'string' || !input.dataBase64.trim()) {
      throw new HtmlCommunityError('Image payload is required', 400, 'INVALID_ARGUMENT');
    }
    const rawMime = typeof input.mime === 'string' ? input.mime.trim().toLowerCase() : '';
    const mimeMeta = PROFILE_MEDIA_EXT_BY_MIME[rawMime];
    if (!mimeMeta) {
      throw new HtmlCommunityError('Image must be PNG, JPEG, WebP, or GIF', 415, 'UNSUPPORTED_MEDIA_TYPE');
    }

    const base64Body = input.dataBase64.trim().replace(/^data:image\/[a-z0-9.+-]+;base64,/i, '');
    const buffer = Buffer.from(base64Body, 'base64');
    if (buffer.length === 0) {
      throw new HtmlCommunityError('Empty image payload', 400, 'INVALID_ARGUMENT');
    }
    if (buffer.length > MAX_PROFILE_MEDIA_BYTES) {
      throw new HtmlCommunityError('Image exceeds 4 MiB upload limit', 413, 'UPLOAD_TOO_LARGE');
    }
    const detected = detectImageTypeByMagic(buffer);
    if (!detected) {
      throw new HtmlCommunityError('File content does not match a supported image format', 415, 'UNSUPPORTED_MEDIA_TYPE');
    }

    const viewer = await resolveHtmlCommunityViewer(this.dataDirectory);
    const viewerHash = createHash('sha256').update(viewer.viewerId).digest('hex').slice(0, 10);
    const filename = `${viewerHash}-${kind}-${randomUUID().slice(0, 12)}.${detected.ext}`;
    await mkdir(this.mediaRoot, { recursive: true });
    const targetPath = path.join(this.mediaRoot, filename);
    const tmpPath = `${targetPath}.${randomUUID()}.tmp`;
    await writeFile(tmpPath, buffer);
    await rename(tmpPath, targetPath);

    const url = `/motion-api/html-community/media/${filename}`;
    return this.runSerialized(async () => {
      const state = await this.readState();
      const profile = await this.ensureProfile(state, viewer.viewerId, viewer.displayName);
      if (kind === 'avatar') {
        profile.avatarUrl = url;
      } else {
        profile.coverUrl = url;
      }
      profile.updatedAt = Date.now();
      state.profiles[viewer.viewerId] = profile;
      await this.writeState(state);
      return { url, profile };
    });
  }

  async readProfileMediaFile(filename: string): Promise<{ data: Buffer; mime: string } | null> {
    if (!/^[a-z0-9_-]+\.(?:png|jpg|jpeg|webp|gif)$/i.test(filename)) return null;
    const base = path.resolve(this.mediaRoot);
    const target = path.resolve(base, filename);
    if (!target.startsWith(base + path.sep)) return null;
    const info = await stat(target).catch(() => null);
    if (!info || !info.isFile()) return null;
    const ext = path.extname(target).toLowerCase();
    return {
      data: await readFile(target),
      mime: MIME_BY_EXT[ext] ?? 'application/octet-stream',
    };
  }

  private async resolveMotionThumbnailFile(projectId: string): Promise<{ filePath: string; mime: string } | null> {
    if (!/^[a-z0-9_-]{4,80}$/i.test(projectId)) return null;
    const thumbDir = path.resolve(this.dataDirectory, 'projects', projectId, '.thumbnails');
    const entries = await readdir(thumbDir, { withFileTypes: true }).catch(() => []);
    const candidates: Array<{ name: string; fullPath: string; score: number; mtimeMs: number }> = [];
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (ext !== '.jpg' && ext !== '.jpeg' && ext !== '.png' && ext !== '.webp') continue;
      const fullPath = path.join(thumbDir, entry.name);
      const st = await stat(fullPath).catch(() => null);
      if (!st || !st.isFile() || st.size === 0) continue;
      const isSourceFrame = entry.name.includes('_source_index.html_');
      const score = (isSourceFrame ? 1_000_000_000 : 0) + st.size;
      candidates.push({ name: entry.name, fullPath, score, mtimeMs: st.mtimeMs });
    }
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => b.score - a.score || b.mtimeMs - a.mtimeMs);
    const chosen = candidates[0]!;
    const ext = path.extname(chosen.name).toLowerCase();
    return {
      filePath: chosen.fullPath,
      mime: MIME_BY_EXT[ext] ?? 'image/jpeg',
    };
  }

  async readMotionThumbnail(projectId: string): Promise<{ data: Buffer; mime: string } | null> {
    const resolved = await this.resolveMotionThumbnailFile(projectId);
    if (!resolved) return null;
    return {
      data: await readFile(resolved.filePath),
      mime: resolved.mime,
    };
  }

  async readCachedProfilePreviewFile(slug: string, relPath: string): Promise<{ data: Buffer; mime: string } | null> {
    if (!/^[a-z0-9_-]{2,80}$/i.test(slug)) return null;
    const baseDir = path.resolve(this.dataDirectory, 'web-publish-cache', 'profiles', slug);
    const cleanRel = relPath.replace(/^\/+/, '') || 'index.html';
    if (cleanRel.includes('\0') || cleanRel.split('/').some(p => !p || p === '.' || p === '..')) return null;
    const target = path.resolve(baseDir, cleanRel);
    if (!target.startsWith(baseDir + path.sep)) return null;
    const info = await stat(target).catch(() => null);
    if (!info || !info.isFile()) return null;
    const ext = path.extname(target).toLowerCase();
    return {
      data: await readFile(target),
      mime: MIME_BY_EXT[ext] ?? 'application/octet-stream',
    };
  }

  async getUserProfileSnapshot(accountSummary?: AccountSummary | null): Promise<HtmlUserProfileResponse> {
    const viewer = await resolveHtmlCommunityViewer(this.dataDirectory);
    const state = await this.readState();
    const profile = state.profiles[viewer.viewerId] ?? defaultProfile(viewer.viewerId, accountSummary?.user?.name || viewer.displayName);
    const [corpus, webPubs, designList, gameList] = await Promise.all([
      this.loadMergedCorpus(state),
      this.publishService.listAll().then(r => r.publications).catch(() => [] as WebPublicationRecord[]),
      designProjectsFor(this.dataDirectory).list({ trashed: false }).catch((): DesignProject[] => []),
      new GameProjects(this.dataDirectory).catalog().then(c => c.games).catch((): GameCard[] => []),
    ]);
    const corpusMap = new Map(corpus.map(item => [item.id, item] as const));
    const designMap = new Map(designList.map(d => [d.id, d] as const));
    const gameMap = new Map(gameList.map(g => [g.id, g] as const));

    // Aggregate all WebPublishService publications (Design, Game, Motion, HTML) alongside HTML submissions.
    const submissionByPubKey = new Map<string, HtmlCommunitySubmissionRecord>();
    for (const sub of Object.values(state.submissions)) {
      if (sub.webPublish) {
        submissionByPubKey.set(`${sub.webPublish.targetKind}:${sub.webPublish.targetId}`, sub);
      }
    }

    const publications: HtmlCommunityItem[] = [...Object.values(state.submissions).map(s => this.mergeStats(s, state))];
    for (const pub of webPubs) {
      const key = `${pub.targetKind}:${pub.targetId}`;
      if (submissionByPubKey.has(key)) {
        const existing = publications.find(p => p.webPublish?.targetKind === pub.targetKind && p.webPublish?.targetId === pub.targetId);
        if (existing && pub.stats && existing.webPublish) {
          existing.webPublish.cloudStats = pub.stats;
          existing.webPublish.status = pub.status;
          if (pub.url) existing.shareUrl = pub.url;
        }
        continue;
      }

      let coverUrl: string | null = null;
      let previewUrl = pub.url || '';
      let description = '';
      let scenario: string | undefined = pub.targetKind === 'game' ? 'game' : pub.targetKind === 'motion' ? 'motion' : undefined;
      const extraTags: string[] = [];

      if (pub.targetKind === 'design') {
        const designProj = designMap.get(pub.targetId);
        if (designProj) {
          previewUrl = designRoutes.raw(designProj.id, designProj.entry || pub.entryPath || 'index.html');
          scenario = designProj.scenario;
          extraTags.push(designProj.scenario);
        }
      } else if (pub.targetKind === 'game') {
        const gameCard = gameMap.get(pub.targetId);
        if (gameCard) {
          if (gameCard.cover) {
            coverUrl = gameCard.cover.startsWith('/api/games/')
              ? `/motion-api/games/${gameCard.cover.slice('/api/games/'.length)}`
              : gameCard.cover;
          }
          previewUrl = `/motion-api/games/${encodeURIComponent(gameCard.id)}/play/index.html`;
          description = gameCard.description || '';
          if (gameCard.genre) extraTags.push(gameCard.genre);
          if (gameCard.style) extraTags.push(gameCard.style);
        } else if (pub.targetId.startsWith('community-')) {
          const curated = corpusMap.get(`curated-${pub.targetId.slice('community-'.length)}`);
          if (curated) {
            coverUrl = curated.coverUrl ?? null;
            description = curated.description || '';
            extraTags.push(...curated.tags);
          }
        }
      } else if (pub.targetKind === 'motion') {
        const thumb = await this.resolveMotionThumbnailFile(pub.targetId);
        if (thumb) {
          coverUrl = `/motion-api/html-community/pub-asset/motion/${encodeURIComponent(pub.targetId)}/thumb`;
        }
      } else if (pub.targetKind === 'html' && pub.targetId.startsWith('creator-profile-')) {
        const profileSlug = pub.targetId.slice('creator-profile-'.length);
        const cachedEntry = await this.readCachedProfilePreviewFile(profileSlug, 'index.html');
        if (cachedEntry) {
          previewUrl = `/motion-api/html-community/pub-asset/profile-cache/${encodeURIComponent(profileSlug)}/index.html`;
        }
        extraTags.push('profile');
      }

      const category = inferHtmlCategoryFromMetadata({
        scenario,
        title: pub.name,
        description,
        tags: [
          pub.targetKind,
          ...extraTags,
          ...pub.targetId.split(/[-_]+/),
          ...(pub.slug ? pub.slug.split(/[-_]+/) : []),
        ],
      });

      publications.push({
        id: `pub-${pub.targetKind}-${pub.targetId}`,
        slug: pub.slug,
        title: pub.name || pub.targetId,
        description,
        category,
        tags: normalizeHtmlTags([pub.targetKind, category, ...extraTags]),
        sourceKind: 'user-published',
        deploymentMode: 'cloud',
        shareUrl: pub.url || '',
        previewUrl,
        coverUrl,
        authorId: viewer.viewerId,
        authorName: profile.displayName,
        authorHandle: profile.handle,
        visibility: 'unlisted',
        moderationStatus: 'none',
        allowRemix: true,
        remixTarget: {
          studio: pub.targetKind === 'game' ? 'game' : pub.targetKind === 'motion' ? 'motion' : 'design',
          mode: pub.targetKind === 'game' ? 'game' : pub.targetKind === 'motion' ? 'motion' : 'design',
          prompt: `Create a new version inspired by "${pub.name || pub.targetId}".`,
        },
        qualityScore: 80,
        createdAt: pub.publishedAt,
        updatedAt: pub.updatedAt,
        publishedAt: pub.publishedAt,
        stats: {
          views: pub.stats?.plays ?? 0,
          plays: pub.stats?.plays ?? 0,
          likes: 0,
          remixes: 0,
          comments: 0,
          shares: 0,
          reactions: {},
        },
        webPublish: {
          targetKind: pub.targetKind,
          targetId: pub.targetId,
          slug: pub.slug,
          version: pub.version,
          status: pub.status,
          totalBytes: pub.totalBytes,
          fileCount: pub.fileCount,
          cloudStats: pub.stats,
        },
      });
    }

    publications.sort((a, b) => b.updatedAt - a.updatedAt);

    const savedItems = profile.bookmarkedIds.map(id => corpusMap.get(id)).filter((x): x is HtmlCommunityItem => Boolean(x));
    const likedItems = profile.likedIds.map(id => corpusMap.get(id)).filter((x): x is HtmlCommunityItem => Boolean(x));

    const metrics = {
      publishedCount: publications.length,
      cloudLiveCount: publications.filter(p => p.deploymentMode === 'cloud' && p.webPublish?.status !== 'stopped').length,
      approvedCommunityCount: publications.filter(p => p.visibility === 'public' && (p.moderationStatus === 'approved' || p.moderationStatus === 'featured')).length,
      pendingReviewCount: publications.filter(p => p.moderationStatus === 'pending').length,
      totalViews: publications.reduce((sum, p) => sum + p.stats.views + (p.webPublish?.cloudStats?.plays ?? 0), 0),
      totalLikes: publications.reduce((sum, p) => sum + p.stats.likes, 0),
      totalRemixes: publications.reduce((sum, p) => sum + p.stats.remixes, 0),
      totalComments: publications.reduce((sum, p) => sum + p.stats.comments, 0),
    };

    return {
      profile,
      account: {
        signedIn: accountSummary ? accountSummary.state === 'signed-in' : viewer.signedIn,
        name: accountSummary?.user?.name ?? viewer.displayName ?? null,
        email: accountSummary?.user?.email ?? viewer.email ?? null,
        plan: accountSummary?.plan ?? null,
        avatarUrl: viewer.avatarUrl ?? null,
      },
      metrics,
      publications,
      savedItems,
      likedItems,
    };
  }

  async readStagedPreviewFile(uploadId: string, relPath: string): Promise<{ data: Buffer; mime: string } | null> {
    if (!/^html-[a-f0-9-]+$/i.test(uploadId)) return null;
    const baseDir = path.resolve(this.uploadsRoot, uploadId);
    const cleanRel = relPath.replace(/^\/+/, '') || 'index.html';
    if (cleanRel.includes('\0') || cleanRel.split('/').some(p => !p || p === '.' || p === '..')) return null;
    const target = path.resolve(baseDir, cleanRel);
    if (!target.startsWith(baseDir + path.sep)) return null;
    const info = await stat(target).catch(() => null);
    if (!info || !info.isFile()) return null;
    const ext = path.extname(target).toLowerCase();
    return {
      data: await readFile(target),
      mime: MIME_BY_EXT[ext] ?? 'application/octet-stream',
    };
  }

  async listWorkspaceProjects(): Promise<Array<{ targetKind: 'design' | 'game' | 'motion'; targetId: string; title: string; updatedAt: number }>> {
    const out: Array<{ targetKind: 'design' | 'game' | 'motion'; targetId: string; title: string; updatedAt: number }> = [];
    const store = new WorkspaceStore(this.dataDirectory);
    const [designList, gameList] = await Promise.all([
      designProjectsFor(this.dataDirectory).list({ trashed: false }).catch(() => []),
      new GameProjects(this.dataDirectory).catalog().then(c => c.games).catch(() => []),
    ]);
    for (const d of designList) {
      out.push({ targetKind: 'design', targetId: d.id, title: d.title || d.id, updatedAt: d.updatedAt });
    }
    for (const g of gameList) {
      if (g.source === 'mine') {
        out.push({ targetKind: 'game', targetId: g.id, title: g.title || g.id, updatedAt: g.updatedAt });
      }
    }
    for (const m of store.projectCatalog().projects) {
      if (!m.trashedAt) {
        out.push({ targetKind: 'motion', targetId: m.id, title: m.title || m.id, updatedAt: m.openedAt ?? m.createdAt ?? 0 });
      }
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 40);
  }
}

const services = new Map<string, HtmlCommunityService>();

export function htmlCommunityFor(workspace: string, options?: { webPublishService?: WebPublishService }): HtmlCommunityService {
  const key = path.resolve(workspace);
  if (options?.webPublishService) {
    return new HtmlCommunityService(key, options);
  }
  let svc = services.get(key);
  if (!svc) {
    svc = new HtmlCommunityService(key);
    services.set(key, svc);
  }
  return svc;
}

export function closeHtmlCommunityFor(workspace: string): void {
  services.delete(path.resolve(workspace));
}

export async function htmlCommunityHttp(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  workspace: string,
  origin: string,
  input: (req: IncomingMessage, maxBytes?: number) => Promise<any>,
  options: { accountSummary?: () => Promise<AccountSummary | null>; webPublishService?: WebPublishService } = {},
): Promise<boolean> {
  const prefixMatch = /^\/(?:api|motion-api)\/html-community(?=\/|$)/.exec(url.pathname);
  if (!prefixMatch) return false;
  const sub = url.pathname.slice(prefixMatch[0].length);
  const service = htmlCommunityFor(workspace, { webPublishService: options.webPublishService });

  const json = (status: number, body: unknown) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
    return true;
  };

  try {
    // 1. Staged local preview asset serving
    const previewMatch = /^\/preview\/([^/]+)\/(.*)$/.exec(sub);
    if (previewMatch && (req.method === 'GET' || req.method === 'HEAD')) {
      const uploadId = decodeURIComponent(previewMatch[1]);
      const rel = decodeURIComponent(previewMatch[2] || 'index.html');
      const file = await service.readStagedPreviewFile(uploadId, rel);
      if (!file) return json(404, { error: { code: 'NOT_FOUND', message: 'Preview file not found' } });
      const headers: Record<string, string> = {
        'Content-Type': file.mime,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Access-Control-Allow-Origin': '*',
      };
      if (file.mime.startsWith('text/html') || file.mime.startsWith('image/svg+xml')) {
        headers['Content-Security-Policy'] = 'sandbox allow-scripts allow-forms allow-modals allow-popups allow-pointer-lock';
      }
      res.writeHead(200, headers);
      res.end(req.method === 'HEAD' ? undefined : file.data);
      return true;
    }

    // 1b. Creator profile uploaded media & local publication asset previews
    const mediaMatch = /^\/media\/([^/]+)$/.exec(sub);
    if (mediaMatch && (req.method === 'GET' || req.method === 'HEAD')) {
      const filename = decodeURIComponent(mediaMatch[1]);
      const file = await service.readProfileMediaFile(filename);
      if (!file) return json(404, { error: { code: 'NOT_FOUND', message: 'Media file not found' } });
      res.writeHead(200, {
        'Content-Type': file.mime,
        'Cache-Control': 'public, max-age=31536000, immutable',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(req.method === 'HEAD' ? undefined : file.data);
      return true;
    }

    const motionThumbMatch = /^\/pub-asset\/motion\/([^/]+)\/thumb$/.exec(sub);
    if (motionThumbMatch && (req.method === 'GET' || req.method === 'HEAD')) {
      const projectId = decodeURIComponent(motionThumbMatch[1]);
      const file = await service.readMotionThumbnail(projectId);
      if (!file) return json(404, { error: { code: 'NOT_FOUND', message: 'Thumbnail not found' } });
      res.writeHead(200, {
        'Content-Type': file.mime,
        'Cache-Control': 'private, max-age=300',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(req.method === 'HEAD' ? undefined : file.data);
      return true;
    }

    const cachedProfileMatch = /^\/pub-asset\/profile-cache\/([^/]+)\/(.*)$/.exec(sub);
    if (cachedProfileMatch && (req.method === 'GET' || req.method === 'HEAD')) {
      const slug = decodeURIComponent(cachedProfileMatch[1]);
      const rel = decodeURIComponent(cachedProfileMatch[2] || 'index.html');
      const file = await service.readCachedProfilePreviewFile(slug, rel);
      if (!file) return json(404, { error: { code: 'NOT_FOUND', message: 'Cached profile asset not found' } });
      const headers: Record<string, string> = {
        'Content-Type': file.mime,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      };
      if (file.mime.startsWith('text/html') || file.mime.startsWith('image/svg+xml')) {
        headers['Content-Security-Policy'] = 'sandbox allow-scripts allow-forms allow-modals allow-popups allow-pointer-lock';
      }
      res.writeHead(200, headers);
      res.end(req.method === 'HEAD' ? undefined : file.data);
      return true;
    }

    // 2. Personalized feed
    if (sub === '/feed' && req.method === 'GET') {
      const rawExclude = url.searchParams.get('exclude') ?? '';
      const exclude = rawExclude ? rawExclude.split(',').map(s => s.trim()).filter(Boolean) : undefined;
      const studioHintsRaw = url.searchParams.get('studioHints') ?? '';
      const studioHints = studioHintsRaw ? studioHintsRaw.split(',').map(s => s.trim()).filter(Boolean) : undefined;
      const categoryParam = url.searchParams.get('category');
      const category = categoryParam && categoryParam !== 'all'
        ? normalizeHtmlCategory(categoryParam, 'other')
        : 'all';
      const result = await service.feed({
        sort: (url.searchParams.get('sort') as HtmlCommunitySortMode) || 'for_you',
        category,
        topic: url.searchParams.get('topic') || undefined,
        query: url.searchParams.get('q') || undefined,
        limit: url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : undefined,
        cursor: url.searchParams.get('cursor') || undefined,
        seed: url.searchParams.get('seed') || undefined,
        exclude,
        studioHints,
      });
      return json(200, result);
    }

    // 3. Upload & one-click deploy (+ optional community submit)
    if (sub === '/upload-deploy' && req.method === 'POST') {
      const body = await input(req, MAX_UPLOAD_JSON_BYTES);
      const result = await service.deployAndMaybeSubmit(body ?? {}, origin);
      return json(200, result);
    }

    // 4. Submit existing publication to community
    if (sub === '/submissions' && req.method === 'POST') {
      const body = await input(req, 64 * 1024);
      const record = await service.submitExistingToCommunity(body ?? {});
      return json(200, { submission: record });
    }

    const subActionMatch = /^\/submissions\/([^/]+)\/(withdraw|upgrade-cloud)$/.exec(sub);
    if (subActionMatch && req.method === 'POST') {
      const id = decodeURIComponent(subActionMatch[1]);
      if (subActionMatch[2] === 'withdraw') {
        return json(200, { submission: await service.withdrawSubmission(id) });
      }
      return json(200, { submission: await service.upgradeSubmissionToCloud(id, origin) });
    }

    const subDeleteMatch = /^\/submissions\/([^/]+)$/.exec(sub);
    if (subDeleteMatch && req.method === 'DELETE') {
      const id = decodeURIComponent(subDeleteMatch[1]);
      const unpublishCloud = url.searchParams.get('unpublish') === '1';
      return json(200, await service.deleteSubmission(id, unpublishCloud));
    }

    // 5. Item detail, interactions & comments
    const itemMatch = /^\/items\/([^/]+)$/.exec(sub);
    if (itemMatch && req.method === 'GET') {
      return json(200, await service.getItem(decodeURIComponent(itemMatch[1])));
    }
    const interactMatch = /^\/items\/([^/]+)\/interact$/.exec(sub);
    if (interactMatch && req.method === 'POST') {
      const body = await input(req, 16 * 1024);
      return json(200, await service.interact(decodeURIComponent(interactMatch[1]), body ?? {}));
    }
    const commentsMatch = /^\/items\/([^/]+)\/comments$/.exec(sub);
    if (commentsMatch) {
      const id = decodeURIComponent(commentsMatch[1]);
      if (req.method === 'GET') {
        const detail = await service.getItem(id);
        return json(200, { comments: detail.comments });
      }
      if (req.method === 'POST') {
        const body = await input(req, 32 * 1024);
        return json(201, await service.addComment(id, body ?? {}));
      }
    }

    // 6. Follows & Personalization Profile
    if (sub === '/follows' && req.method === 'PUT') {
      const body = await input(req, 16 * 1024);
      return json(200, { follows: await service.updateFollows(body ?? {}) });
    }
    if (sub === '/profile/media' && req.method === 'POST') {
      const body = await input(req, 6 * 1024 * 1024);
      return json(200, await service.saveProfileMedia(body ?? {}));
    }
    if (sub === '/profile') {
      if (req.method === 'GET') {
        const summary = options.accountSummary ? await options.accountSummary().catch(() => null) : null;
        return json(200, await service.getUserProfileSnapshot(summary));
      }
      if (req.method === 'PUT') {
        const body = await input(req, 16 * 1024);
        return json(200, { profile: await service.updateProfile(body ?? {}) });
      }
    }

    // 7. Moderation Queue & Review
    if (sub === '/moderation/queue' && req.method === 'GET') {
      const status = (url.searchParams.get('status') as HtmlCommunityModerationStatus | 'all') || 'all';
      return json(200, await service.listModerationQueue(status));
    }
    const reviewMatch = /^\/moderation\/([^/]+)\/review$/.exec(sub);
    if (reviewMatch && req.method === 'POST') {
      const body = await input(req, 16 * 1024);
      return json(200, { submission: await service.reviewModeration(decodeURIComponent(reviewMatch[1]), body ?? {}) });
    }

    // 8. Workspace projects helper for Upload Dialog
    if (sub === '/workspace-projects' && req.method === 'GET') {
      return json(200, { projects: await service.listWorkspaceProjects() });
    }

    return json(404, { error: { code: 'NOT_FOUND', message: 'HTML community endpoint not found' } });
  } catch (error) {
    if (error instanceof HtmlCommunityError) {
      return json(error.status, {
        error: { code: error.code, message: error.message, ...(error.extra ?? {}) },
      });
    }
    return json(500, { error: { code: 'INTERNAL_ERROR', message: (error as Error)?.message || 'HTML community error' } });
  }
}

export { HTML_COMMUNITY_CATEGORIES };
