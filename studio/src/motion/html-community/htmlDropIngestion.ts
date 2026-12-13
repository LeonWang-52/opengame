import { createZipArchive, readZipEntries } from '../../../../shared/browser-zip';
import {
  extractHtmlUncompiledEntryRefs,
  isAllowedHtmlBundlePath,
  isIgnoredBundlePath,
  normalizeBundlePosixPath,
  treeShakeHtmlBundle,
  treeShakeHtmlBundleLazy,
  type HtmlBundleOptimizationSummary,
  type LazyBundleEntry,
} from '../../../../shared/html-bundle-treeshake';

const MAX_CLIENT_UPLOAD_FILES = 500;
const MAX_CLIENT_SCAN_FILES = 5000;
const MAX_CLIENT_UPLOAD_BYTES = 50 * 1024 * 1024;
const MAX_CLIENT_SCAN_BYTES = 200 * 1024 * 1024;
const WARN_BUNDLE_BYTES = 15 * 1024 * 1024;

const IGNORED_PATH_SEGMENTS = new Set([
  '.DS_Store',
  'Thumbs.db',
  'Desktop.ini',
  'desktop.ini',
  '__MACOSX',
  '.git',
  'node_modules',
  '.venv',
  '__pycache__',
  '.next',
  '.nuxt',
  '.cache',
  '.parcel-cache',
  '.turbo',
  '.idea',
  '.vscode',
  '.svn',
  '.hg',
]);

type DropFileEntryLike = {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  fullPath?: string;
  file?: (success: (file: File) => void, error?: (err: unknown) => void) => void;
  createReader?: () => {
    readEntries: (success: (entries: DropFileEntryLike[]) => void, error?: (err: unknown) => void) => void;
  };
};

export type PastedHtmlAnalysis = {
  html: string;
  wrapped: boolean;
  kind: 'empty' | 'full_document' | 'svg' | 'fragment' | 'jsx_warning';
  title?: string;
  description?: string;
};

export type ClientBundlePreflight = {
  ok: boolean;
  kind: 'empty' | 'single_html' | 'zip' | 'folder';
  fileCount: number;
  totalBytes: number;
  entryFile: string | null;
  warnings: string[];
  blockingError: string | null;
};

export function relativePathOf(file: File): string {
  const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath;
  const raw = (rel && rel.trim()) ? rel : file.name;
  return raw.replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/^\/+/, '');
}

function attachRelativePath(file: File, relPath: string): File {
  const clean = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const current = (file as File & { webkitRelativePath?: string }).webkitRelativePath;
  if (current === clean) return file;
  try {
    Object.defineProperty(file, 'webkitRelativePath', {
      value: clean,
      configurable: true,
    });
  } catch {
    // Some immutable File wrappers forbid redefining webkitRelativePath.
  }
  return file;
}

function shouldSkipPath(relPath: string): boolean {
  const segs = relPath.split('/');
  return segs.some(seg => !seg || IGNORED_PATH_SEGMENTS.has(seg)) || isIgnoredBundlePath(relPath);
}

function readFileEntry(entry: DropFileEntryLike): Promise<File | null> {
  return new Promise(resolve => {
    if (!entry.file) {
      resolve(null);
      return;
    }
    entry.file(
      file => resolve(file),
      () => resolve(null),
    );
  });
}

function readAllDirectoryEntries(entry: DropFileEntryLike): Promise<DropFileEntryLike[]> {
  return new Promise(resolve => {
    const reader = entry.createReader?.();
    if (!reader) {
      resolve([]);
      return;
    }
    const collected: DropFileEntryLike[] = [];
    const readNext = () => {
      reader.readEntries(
        batch => {
          if (!batch || batch.length === 0) {
            resolve(collected);
            return;
          }
          collected.push(...batch);
          readNext();
        },
        () => resolve(collected),
      );
    };
    readNext();
  });
}

async function traverseEntry(
  entry: DropFileEntryLike,
  prefix: string,
  out: File[],
): Promise<void> {
  if (out.length >= MAX_CLIENT_SCAN_FILES) return;
  const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
  if (shouldSkipPath(relPath)) return;

  if (entry.isFile) {
    const file = await readFileEntry(entry);
    if (file) {
      out.push(attachRelativePath(file, relPath));
    }
    return;
  }

  if (entry.isDirectory) {
    const children = await readAllDirectoryEntries(entry);
    for (const child of children) {
      if (out.length >= MAX_CLIENT_SCAN_FILES) break;
      await traverseEntry(child, relPath, out);
    }
  }
}

/**
 * Extract files from drag-and-drop DataTransfer while preserving nested directory structure
 * via FileSystemEntry traversal when dropping folders from Finder/Explorer.
 */
export async function extractDroppedFiles(dataTransfer: DataTransfer | null): Promise<File[]> {
  if (!dataTransfer) return [];
  const items = dataTransfer.items ? Array.from(dataTransfer.items) : [];
  const entries = items
    .map(item => (item as unknown as { webkitGetAsEntry?: () => DropFileEntryLike | null }).webkitGetAsEntry?.())
    .filter((entry): entry is DropFileEntryLike => Boolean(entry));

  if (entries.length > 0) {
    const collected: File[] = [];
    for (const entry of entries) {
      if (collected.length >= MAX_CLIENT_SCAN_FILES) break;
      await traverseEntry(entry, '', collected);
    }
    if (collected.length > 0) return collected;
  }

  return Array.from(dataTransfer.files ?? []).filter(file => !shouldSkipPath(relativePathOf(file)));
}

export function extractMetaFromHtmlText(html: string): { title?: string; description?: string } {
  const title = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.replace(/\s+/g, ' ').trim();
  const description = html.match(/<meta\b[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i)?.[1]?.trim();
  return {
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
  };
}

function escapeHtmlText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function looksLikeReactOrJsx(trimmed: string): boolean {
  if (/^\s*<!doctype\b/i.test(trimmed) || /<html[\s>]/i.test(trimmed)) return false;
  const hasModuleJsx =
    /^\s*import\s+[\s\S]{1,160}\s+from\s+['"][^'"]+['"]/m.test(trimmed)
    || /\bexport\s+(?:default\s+)?function\s+[A-Z]\w*\s*\(/.test(trimmed)
    || /\bfrom\s+['"]react['"]/.test(trimmed);
  const hasHooksWithoutScript =
    (/\buseState\s*\(/.test(trimmed) || /\buseEffect\s*\(/.test(trimmed))
    && !/<script[\s>]/i.test(trimmed);
  return hasModuleJsx || hasHooksWithoutScript;
}

/**
 * Inspect pasted markup and auto-wrap HTML fragments or standalone SVGs into a responsive HTML5 document.
 */
export function normalizePastedHtmlDocument(raw: string): PastedHtmlAnalysis {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { html: '', wrapped: false, kind: 'empty' };
  }

  const meta = extractMetaFromHtmlText(trimmed);

  if (looksLikeReactOrJsx(trimmed)) {
    return {
      html: trimmed,
      wrapped: false,
      kind: 'jsx_warning',
      ...meta,
    };
  }

  if (/^\s*<!doctype\s+html\b/i.test(trimmed) || /<html[\s>]/i.test(trimmed)) {
    return {
      html: trimmed,
      wrapped: false,
      kind: 'full_document',
      ...meta,
    };
  }

  if (/^\s*(?:<\?xml[^>]*>\s*)?<svg[\s>]/i.test(trimmed)) {
    const inferredTitle = meta.title || 'Interactive Vector Graphic';
    return {
      html: [
        '<!doctype html>',
        '<html lang="en">',
        '<head>',
        '  <meta charset="utf-8" />',
        '  <meta name="viewport" content="width=device-width, initial-scale=1" />',
        `  <title>${escapeHtmlText(inferredTitle)}</title>`,
        '  <style>html, body { margin: 0; min-height: 100%; display: grid; place-items: center; background: canvas; color: canvastext; } svg { max-width: min(100vw, 960px); max-height: 100vh; height: auto; }</style>',
        '</head>',
        '<body>',
        trimmed,
        '</body>',
        '</html>',
      ].join('\n'),
      wrapped: true,
      kind: 'svg',
      title: inferredTitle,
      description: meta.description,
    };
  }

  const inferredTitle =
    meta.title
    || trimmed.match(/<h[12]\b[^>]*>([\s\S]*?)<\/h[12]>/i)?.[1]?.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()
    || 'Interactive HTML Creation';

  return {
    html: [
      '<!doctype html>',
      '<html lang="en">',
      '<head>',
      '  <meta charset="utf-8" />',
      '  <meta name="viewport" content="width=device-width, initial-scale=1" />',
      `  <title>${escapeHtmlText(inferredTitle)}</title>`,
      '  <style>*, *::before, *::after { box-sizing: border-box; } body { margin: 0; min-height: 100vh; font-family: system-ui, -apple-system, sans-serif; background: canvas; color: canvastext; }</style>',
      '</head>',
      '<body>',
      trimmed,
      '</body>',
      '</html>',
    ].join('\n'),
    wrapped: true,
    kind: 'fragment',
    title: inferredTitle,
    description: meta.description,
  };
}

/**
 * Heuristic check for global Ctrl/Cmd+V HTML paste without misfiring on plain prose or URLs.
 */
export function looksLikePasteableHtml(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 12 || trimmed.length > 5_000_000) return false;
  if (/^\s*<!doctype\s+html\b/i.test(trimmed)) return true;
  if (/<html[\s>]/i.test(trimmed) && /<\/html>/i.test(trimmed)) return true;
  if (/^\s*(?:<\?xml[^>]*>\s*)?<svg[\s>]/i.test(trimmed) && /<\/svg>/i.test(trimmed)) return true;
  const hasOpeningTag = /<(?:div|section|main|article|canvas|style|script|header|footer|h1|h2|form|table|ul|ol)\b/i.test(trimmed);
  const hasClosingTag = /<\/[a-z][a-z0-9-]*>/i.test(trimmed) || /\/>/.test(trimmed);
  return hasOpeningTag && hasClosingTag;
}

/**
 * Instant client-side pre-flight before network upload (entry HTML, size, and bundle structure).
 */
export function inspectClientUploadBundle(files: readonly File[]): ClientBundlePreflight {
  if (files.length === 0) {
    return {
      ok: false,
      kind: 'empty',
      fileCount: 0,
      totalBytes: 0,
      entryFile: null,
      warnings: [],
      blockingError: null,
    };
  }

  const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
  const warnings: string[] = [];

  if (files.length > MAX_CLIENT_UPLOAD_FILES) {
    return {
      ok: false,
      kind: 'folder',
      fileCount: files.length,
      totalBytes,
      entryFile: null,
      warnings,
      blockingError: 'Upload exceeds 500 files limit',
    };
  }

  if (totalBytes > MAX_CLIENT_UPLOAD_BYTES) {
    return {
      ok: false,
      kind: files.length === 1 && /\.zip$/i.test(files[0]!.name) ? 'zip' : 'folder',
      fileCount: files.length,
      totalBytes,
      entryFile: null,
      warnings,
      blockingError: 'Upload exceeds 50 MB size limit',
    };
  }

  if (files.length === 1 && /\.zip$/i.test(files[0]!.name)) {
    if (totalBytes > WARN_BUNDLE_BYTES) {
      warnings.push('Large bundle (>15 MB) may take slightly longer to upload.');
    }
    return {
      ok: true,
      kind: 'zip',
      fileCount: 1,
      totalBytes,
      entryFile: files[0]!.name,
      warnings,
      blockingError: null,
    };
  }

  const relPaths = files.map(relativePathOf);
  const htmlCandidates = relPaths
    .filter(p => /\.html?$/i.test(p))
    .sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));

  const rootIndex = htmlCandidates.find(p => /^index\.html?$/i.test(p));
  const shallowIndex = htmlCandidates.find(p => /(?:^|\/)index\.html?$/i.test(p));
  const entryFile = rootIndex ?? shallowIndex ?? htmlCandidates[0] ?? null;

  if (!entryFile) {
    return {
      ok: false,
      kind: files.length === 1 ? 'single_html' : 'folder',
      fileCount: files.length,
      totalBytes,
      entryFile: null,
      warnings,
      blockingError: 'No .html entry file found. Include an index.html or upload a .zip bundle.',
    };
  }

  if (!/(?:^|\/)index\.html?$/i.test(entryFile) && files.length > 1) {
    warnings.push(`Using ${entryFile} as the entry page.`);
  }
  if (totalBytes > WARN_BUNDLE_BYTES) {
    warnings.push('Large bundle (>15 MB) may take slightly longer to upload.');
  }

  return {
    ok: true,
    kind: files.length === 1 ? 'single_html' : 'folder',
    fileCount: files.length,
    totalBytes,
    entryFile,
    warnings,
    blockingError: null,
  };
}

export type PreparedClientUploadFile = {
  path: string;
  bytes: Uint8Array;
};

export type PreparedClientUploadBundle = {
  ok: boolean;
  kind: 'empty' | 'single_html' | 'zip' | 'folder';
  entryFile: string | null;
  entryHtmlText: string | null;
  previewSrcDoc: string | null;
  inferredTitle?: string;
  inferredDescription?: string;
  keptFiles: PreparedClientUploadFile[];
  originalFileCount: number;
  originalBytes: number;
  keptFileCount: number;
  keptBytes: number;
  removedFileCount: number;
  removedBytes: number;
  removedFiles: string[];
  missingLocalRefs: string[];
  uncompiledSourceFiles: string[];
  warnings: string[];
  blockingErrorKey: string | null;
  blockingErrorParams?: Record<string, string | number>;
};

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return '<1 KB';
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function uint8ArrayToBase64(bytes: Uint8Array): string {
  const CHUNK_SIZE = 8192;
  const parts: string[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += CHUNK_SIZE) {
    const slice = bytes.subarray(offset, Math.min(bytes.byteLength, offset + CHUNK_SIZE));
    parts.push(String.fromCharCode(...slice));
  }
  return btoa(parts.join(''));
}

async function readFileBytes(file: File): Promise<Uint8Array> {
  if (typeof file.arrayBuffer === 'function') {
    return new Uint8Array(await file.arrayBuffer());
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array((reader.result as ArrayBuffer) ?? new ArrayBuffer(0)));
    reader.onerror = () => reject(reader.error ?? new Error(`Failed to read ${file.name}`));
    reader.readAsArrayBuffer(file);
  });
}

function emptyPreparedBundle(
  kind: PreparedClientUploadBundle['kind'],
  blockingErrorKey: string | null,
  extra: Partial<PreparedClientUploadBundle> = {},
): PreparedClientUploadBundle {
  return {
    ok: false,
    kind,
    entryFile: null,
    entryHtmlText: null,
    previewSrcDoc: null,
    keptFiles: [],
    originalFileCount: 0,
    originalBytes: 0,
    keptFileCount: 0,
    keptBytes: 0,
    removedFileCount: 0,
    removedBytes: 0,
    removedFiles: [],
    missingLocalRefs: [],
    uncompiledSourceFiles: [],
    warnings: [],
    blockingErrorKey,
    ...extra,
  };
}

function mergeSkippedUnsupportedSummary(
  base: HtmlBundleOptimizationSummary,
  skippedUnsupported: ReadonlyArray<{ path: string; size: number }>,
): HtmlBundleOptimizationSummary {
  if (skippedUnsupported.length === 0) return base;
  const prefix = base.unwrappedPrefix ? `${base.unwrappedPrefix}/` : null;
  const extraPaths: string[] = [];
  const extraLookup = new Set<string>();
  let extraBytes = 0;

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

/**
 * Inspects a single HTML file, ZIP archive, or folder on the client and performs dependency-graph
 * tree-shaking before network transfer so only HTML-referenced assets are packaged and uploaded.
 */
export async function prepareOptimizedUploadBundle(
  files: readonly File[],
  options?: { entryPath?: string },
): Promise<PreparedClientUploadBundle> {
  if (files.length === 0) {
    return emptyPreparedBundle('empty', null);
  }

  const warnings: string[] = [];
  const decoder = new TextDecoder('utf-8', { fatal: false });

  // Case 1: Single ZIP archive
  if (files.length === 1 && /\.zip$/i.test(files[0]!.name)) {
    const zipFile = files[0]!;
    if (zipFile.size > MAX_CLIENT_SCAN_BYTES) {
      return emptyPreparedBundle('zip', 'ZIP archive is too large to process (max 200 MB).', {
        originalFileCount: 1,
        originalBytes: zipFile.size,
      });
    }

    const skippedUnsupported: Array<{ path: string; size: number }> = [];
    const rawInputPaths: string[] = [];
    let extracted: Map<string, Uint8Array>;
    try {
      const zipBytes = await readFileBytes(zipFile);
      extracted = await readZipEntries(zipBytes, {
        maxFiles: MAX_CLIENT_SCAN_FILES,
        maxExpandedBytes: MAX_CLIENT_SCAN_BYTES,
        shouldSkipPath: clean => !isAllowedHtmlBundlePath(clean),
        onSkip: (clean, uncompressedBytes) => {
          const norm = normalizeBundlePosixPath(clean);
          if (norm && !isIgnoredBundlePath(norm)) {
            rawInputPaths.push(norm);
            skippedUnsupported.push({ path: norm, size: uncompressedBytes });
          }
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (msg.startsWith('ZIP_TOO_LARGE:')) {
        return emptyPreparedBundle('zip', 'ZIP archive exceeds scan limit before optimization.', {
          originalFileCount: 1,
          originalBytes: zipFile.size,
        });
      }
      return emptyPreparedBundle('zip', 'Could not read ZIP archive. Please verify the file is valid and unencrypted.', {
        originalFileCount: 1,
        originalBytes: zipFile.size,
      });
    }

    for (const k of extracted.keys()) rawInputPaths.push(k);

    if (extracted.size === 0) {
      return emptyPreparedBundle('zip', 'No .html entry file found inside the ZIP archive.', {
        originalFileCount: skippedUnsupported.length,
        originalBytes: zipFile.size,
      });
    }

    let shaken;
    try {
      shaken = treeShakeHtmlBundle(extracted, { requestedEntry: options?.entryPath });
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (msg.startsWith('MISSING_HTML_ENTRY:')) {
        return emptyPreparedBundle('zip', 'No .html entry file found inside the ZIP archive.', {
          originalFileCount: extracted.size + skippedUnsupported.length,
          originalBytes: [...extracted.values()].reduce((sum, b) => sum + b.byteLength, 0),
        });
      }
      return emptyPreparedBundle('zip', 'Could not read ZIP archive. Please verify the file is valid and unencrypted.');
    }

    const entryBytes = shaken.files.get(shaken.entryPath);
    const entryHtmlText = entryBytes ? decoder.decode(entryBytes) : null;
    const mergedOpt = mergeSkippedUnsupportedSummary(shaken.optimization, skippedUnsupported);

    const uncompiled = entryHtmlText
      ? extractHtmlUncompiledEntryRefs(entryHtmlText, shaken.entryPath, rawInputPaths)
      : [];
    if (uncompiled.length > 0) {
      return emptyPreparedBundle(
        'zip',
        'This bundle references uncompiled source files ({files}). Build it first and upload the output folder.',
        {
          blockingErrorParams: { files: uncompiled.slice(0, 3).join(', ') },
          uncompiledSourceFiles: uncompiled,
          originalFileCount: mergedOpt.originalFileCount,
          originalBytes: mergedOpt.originalBytes,
        },
      );
    }

    if (mergedOpt.keptFileCount > MAX_CLIENT_UPLOAD_FILES) {
      return emptyPreparedBundle('zip', 'Upload exceeds 500 files limit', {
        originalFileCount: mergedOpt.originalFileCount,
        originalBytes: mergedOpt.originalBytes,
      });
    }
    if (mergedOpt.keptBytes > MAX_CLIENT_UPLOAD_BYTES) {
      return emptyPreparedBundle('zip', 'Upload exceeds 50 MB size limit', {
        originalFileCount: mergedOpt.originalFileCount,
        originalBytes: mergedOpt.originalBytes,
      });
    }

    const keptFiles: PreparedClientUploadFile[] = [...shaken.files.entries()].map(([path, bytes]) => ({
      path,
      bytes,
    }));
    const meta = entryHtmlText ? extractMetaFromHtmlText(entryHtmlText) : {};
    const entryBase = shaken.entryPath.split('/').pop() ?? shaken.entryPath;
    const inferredTitle = meta.title || entryBase.replace(/\.html?$/i, '') || zipFile.name.replace(/\.zip$/i, '');

    if (mergedOpt.keptBytes > WARN_BUNDLE_BYTES) {
      warnings.push('Large bundle (>15 MB) may take slightly longer to upload.');
    }

    return {
      ok: true,
      kind: 'zip',
      entryFile: shaken.entryPath,
      entryHtmlText,
      previewSrcDoc: keptFiles.length === 1 ? entryHtmlText : null,
      inferredTitle,
      inferredDescription: meta.description,
      keptFiles,
      originalFileCount: mergedOpt.originalFileCount,
      originalBytes: mergedOpt.originalBytes,
      keptFileCount: mergedOpt.keptFileCount,
      keptBytes: mergedOpt.keptBytes,
      removedFileCount: mergedOpt.removedFileCount,
      removedBytes: mergedOpt.removedBytes,
      removedFiles: mergedOpt.removedFiles,
      missingLocalRefs: mergedOpt.missingLocalRefs,
      uncompiledSourceFiles: [],
      warnings,
      blockingErrorKey: null,
    };
  }

  // Case 2: Single HTML file
  if (files.length === 1 && /\.html?$/i.test(files[0]!.name)) {
    const htmlFile = files[0]!;
    if (htmlFile.size > MAX_CLIENT_UPLOAD_BYTES) {
      return emptyPreparedBundle('single_html', 'Upload exceeds 50 MB size limit', {
        originalFileCount: 1,
        originalBytes: htmlFile.size,
      });
    }
    const bytes = await readFileBytes(htmlFile);
    const entryHtmlText = decoder.decode(bytes);
    const relPath = normalizeBundlePosixPath(relativePathOf(htmlFile)) || 'index.html';
    const shaken = treeShakeHtmlBundle(new Map([[relPath, bytes]]), {
      requestedEntry: options?.entryPath,
    });
    const meta = extractMetaFromHtmlText(entryHtmlText);
    const inferredTitle = meta.title || htmlFile.name.replace(/\.html?$/i, '');
    if (bytes.byteLength > WARN_BUNDLE_BYTES) {
      warnings.push('Large bundle (>15 MB) may take slightly longer to upload.');
    }

    return {
      ok: true,
      kind: 'single_html',
      entryFile: shaken.entryPath,
      entryHtmlText,
      previewSrcDoc: entryHtmlText,
      inferredTitle,
      inferredDescription: meta.description,
      keptFiles: [{ path: shaken.entryPath, bytes }],
      originalFileCount: 1,
      originalBytes: bytes.byteLength,
      keptFileCount: 1,
      keptBytes: bytes.byteLength,
      removedFileCount: 0,
      removedBytes: 0,
      removedFiles: [],
      missingLocalRefs: shaken.optimization.missingLocalRefs,
      uncompiledSourceFiles: [],
      warnings,
      blockingErrorKey: null,
    };
  }

  // Case 3: Folder or multi-file drop
  const lazyEntries = new Map<string, LazyBundleEntry>();
  const rawInputPaths: string[] = [];
  const skippedUnsupported: Array<{ path: string; size: number }> = [];
  let totalScannedBytes = 0;

  for (const file of files) {
    const normPath = normalizeBundlePosixPath(relativePathOf(file));
    if (!normPath || shouldSkipPath(normPath)) continue;
    rawInputPaths.push(normPath);
    if (!isAllowedHtmlBundlePath(normPath)) {
      skippedUnsupported.push({ path: normPath, size: file.size });
      continue;
    }
    totalScannedBytes += file.size;
    if (lazyEntries.size >= MAX_CLIENT_SCAN_FILES || totalScannedBytes > MAX_CLIENT_SCAN_BYTES) {
      return emptyPreparedBundle('folder', 'Upload exceeds 5000 scanned files or 200 MB scan limit', {
        originalFileCount: lazyEntries.size + skippedUnsupported.length,
        originalBytes: totalScannedBytes,
      });
    }
    lazyEntries.set(normPath, {
      size: file.size,
      readBytes: () => readFileBytes(file),
    });
  }

  if (lazyEntries.size === 0) {
    return emptyPreparedBundle(
      files.length === 1 ? 'single_html' : 'folder',
      'No .html entry file found. Include an index.html or upload a .zip bundle.',
    );
  }

  let shaken;
  try {
    shaken = await treeShakeHtmlBundleLazy(lazyEntries, { requestedEntry: options?.entryPath });
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    if (msg.startsWith('MISSING_HTML_ENTRY:')) {
      return emptyPreparedBundle(
        files.length === 1 ? 'single_html' : 'folder',
        'No .html entry file found. Include an index.html or upload a .zip bundle.',
        {
          originalFileCount: lazyEntries.size + skippedUnsupported.length,
          originalBytes: totalScannedBytes,
        },
      );
    }
    throw err;
  }

  const entryCached = shaken.cachedBytes.get(shaken.entryPath);
  const entryOrig = shaken.sourcePathByKeptPath.get(shaken.entryPath);
  const entryBytes = entryCached ?? (entryOrig ? await lazyEntries.get(entryOrig)!.readBytes() : undefined);
  const entryHtmlText = entryBytes ? decoder.decode(entryBytes) : null;
  const mergedOpt = mergeSkippedUnsupportedSummary(shaken.optimization, skippedUnsupported);

  const uncompiled = entryHtmlText
    ? extractHtmlUncompiledEntryRefs(entryHtmlText, shaken.entryPath, rawInputPaths)
    : [];
  if (uncompiled.length > 0) {
    return emptyPreparedBundle(
      'folder',
      'This bundle references uncompiled source files ({files}). Build it first and upload the output folder.',
      {
        blockingErrorParams: { files: uncompiled.slice(0, 3).join(', ') },
        uncompiledSourceFiles: uncompiled,
        originalFileCount: mergedOpt.originalFileCount,
        originalBytes: mergedOpt.originalBytes,
      },
    );
  }

  if (mergedOpt.keptFileCount > MAX_CLIENT_UPLOAD_FILES) {
    return emptyPreparedBundle('folder', 'Upload exceeds 500 files limit', {
      originalFileCount: mergedOpt.originalFileCount,
      originalBytes: mergedOpt.originalBytes,
    });
  }
  if (mergedOpt.keptBytes > MAX_CLIENT_UPLOAD_BYTES) {
    return emptyPreparedBundle('folder', 'Upload exceeds 50 MB size limit', {
      originalFileCount: mergedOpt.originalFileCount,
      originalBytes: mergedOpt.originalBytes,
    });
  }

  const keptFiles: PreparedClientUploadFile[] = [];
  for (const [keptPath, origPath] of shaken.sourcePathByKeptPath.entries()) {
    if (keptPath === shaken.entryPath && entryBytes) {
      keptFiles.push({ path: keptPath, bytes: entryBytes });
      continue;
    }
    const cached = shaken.cachedBytes.get(keptPath);
    const bytes = cached ?? await lazyEntries.get(origPath)!.readBytes();
    keptFiles.push({ path: keptPath, bytes });
  }
  keptFiles.sort((a, b) => a.path.localeCompare(b.path));

  const meta = entryHtmlText ? extractMetaFromHtmlText(entryHtmlText) : {};
  const entryBase = shaken.entryPath.split('/').pop() ?? shaken.entryPath;
  const inferredTitle = meta.title || entryBase.replace(/\.html?$/i, '');

  if (mergedOpt.keptBytes > WARN_BUNDLE_BYTES) {
    warnings.push('Large bundle (>15 MB) may take slightly longer to upload.');
  }

  return {
    ok: true,
    kind: keptFiles.length === 1 && /\.html?$/i.test(keptFiles[0]!.path) ? 'single_html' : 'folder',
    entryFile: shaken.entryPath,
    entryHtmlText,
    previewSrcDoc: keptFiles.length === 1 ? entryHtmlText : null,
    inferredTitle,
    inferredDescription: meta.description,
    keptFiles,
    originalFileCount: mergedOpt.originalFileCount,
    originalBytes: mergedOpt.originalBytes,
    keptFileCount: mergedOpt.keptFileCount,
    keptBytes: mergedOpt.keptBytes,
    removedFileCount: mergedOpt.removedFileCount,
    removedBytes: mergedOpt.removedBytes,
    removedFiles: mergedOpt.removedFiles,
    missingLocalRefs: mergedOpt.missingLocalRefs,
    uncompiledSourceFiles: [],
    warnings,
    blockingErrorKey: null,
  };
}

/**
 * Packages kept files after tree-shaking: a single file uploads cleanly via `files`,
 * while multi-file bundles are compressed into a deflated ZIP archive on the client.
 */
export async function packPreparedBundleForUpload(
  prepared: PreparedClientUploadBundle,
): Promise<
  | { mode: 'files'; files: Array<{ path: string; contentBase64: string }> }
  | { mode: 'zip'; zipBase64: string; packedZipBytes: number }
> {
  if (prepared.keptFiles.length === 1) {
    const only = prepared.keptFiles[0]!;
    return {
      mode: 'files',
      files: [{ path: only.path, contentBase64: uint8ArrayToBase64(only.bytes) }],
    };
  }
  const zipBytes = await createZipArchive(
    prepared.keptFiles.map(f => ({ name: f.path, data: f.bytes })),
    { deflate: true },
  );
  return {
    mode: 'zip',
    zipBase64: uint8ArrayToBase64(zipBytes),
    packedZipBytes: zipBytes.byteLength,
  };
}

export function buildHtmlEmbedCode(url: string, title: string): string {
  const safeTitle = escapeHtmlText(title || 'Interactive HTML Creation');
  const safeUrl = escapeHtmlText(url);
  return `<iframe src="${safeUrl}" title="${safeTitle}" width="100%" height="560" style="border:0;border-radius:12px;" loading="lazy" allowfullscreen></iframe>`;
}

export function buildShareOnXUrl(url: string, title: string): string {
  const params = new URLSearchParams({
    text: title ? `Check out "${title}" built & hosted on OpenMotion` : 'Check out this live HTML creation on OpenMotion',
    url,
  });
  return `https://twitter.com/intent/tweet?${params.toString()}`;
}
