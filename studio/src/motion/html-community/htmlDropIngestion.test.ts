// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { readZipEntries } from '../../../../shared/browser-zip';
import { zip } from '../../../../scripts/zip.mjs';
import {
  buildHtmlEmbedCode,
  buildShareOnXUrl,
  extractDroppedFiles,
  inspectClientUploadBundle,
  looksLikePasteableHtml,
  normalizePastedHtmlDocument,
  packPreparedBundleForUpload,
  prepareOptimizedUploadBundle,
  relativePathOf,
} from './htmlDropIngestion';

describe('htmlDropIngestion', () => {
  it('passes through full HTML documents and extracts metadata', () => {
    const raw = '<!doctype html><html><head><title>Solar Clock</title><meta name="description" content="Ambient sundial" /></head><body><h1>Hi</h1></body></html>';
    const result = normalizePastedHtmlDocument(raw);
    expect(result.kind).toBe('full_document');
    expect(result.wrapped).toBe(false);
    expect(result.title).toBe('Solar Clock');
    expect(result.description).toBe('Ambient sundial');
    expect(result.html).toBe(raw);
  });

  it('auto-wraps HTML fragments and standalone SVGs into valid HTML5 documents', () => {
    const fragment = '<main><h1>Quick Canvas Tool</h1><button>Run</button></main>';
    const fragResult = normalizePastedHtmlDocument(fragment);
    expect(fragResult.kind).toBe('fragment');
    expect(fragResult.wrapped).toBe(true);
    expect(fragResult.title).toBe('Quick Canvas Tool');
    expect(fragResult.html).toContain('<!doctype html>');
    expect(fragResult.html).toContain('<meta name="viewport"');
    expect(fragResult.html).toContain(fragment);

    const svg = '<svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="40" /></svg>';
    const svgResult = normalizePastedHtmlDocument(svg);
    expect(svgResult.kind).toBe('svg');
    expect(svgResult.wrapped).toBe(true);
    expect(svgResult.html).toContain('<!doctype html>');
    expect(svgResult.html).toContain(svg);
  });

  it('flags raw React/JSX modules with jsx_warning', () => {
    const jsx = `import { useState } from 'react';\nexport default function App() { const [n, setN] = useState(0); return <button onClick={() => setN(n + 1)}>{n}</button>; }`;
    const result = normalizePastedHtmlDocument(jsx);
    expect(result.kind).toBe('jsx_warning');
    expect(result.wrapped).toBe(false);
  });

  it('detects pasteable HTML accurately without triggering on plain prose or URLs', () => {
    expect(looksLikePasteableHtml('https://open-design.app/artifact/123/abc')).toBe(false);
    expect(looksLikePasteableHtml('Hello world note')).toBe(false);
    expect(looksLikePasteableHtml('<div class="card"><h2>Stats</h2></div>')).toBe(true);
    expect(looksLikePasteableHtml('<svg viewBox="0 0 10 10"><rect width="10" height="10" /></svg>')).toBe(true);
  });

  it('preflights single HTML, ZIP archives, nested folders, and missing-entry bundles', () => {
    const htmlFile = new File(['<!doctype html><h1>Ok</h1>'], 'demo.html', { type: 'text/html' });
    expect(inspectClientUploadBundle([htmlFile])).toMatchObject({
      ok: true,
      kind: 'single_html',
      fileCount: 1,
      entryFile: 'demo.html',
      blockingError: null,
    });

    const folderFiles = [
      Object.defineProperty(new File(['body{}'], 'style.css'), 'webkitRelativePath', { value: 'site/assets/style.css' }),
      Object.defineProperty(new File(['<h1>Home</h1>'], 'index.html'), 'webkitRelativePath', { value: 'site/index.html' }),
    ];
    expect(inspectClientUploadBundle(folderFiles)).toMatchObject({
      ok: true,
      kind: 'folder',
      fileCount: 2,
      entryFile: 'site/index.html',
      blockingError: null,
    });

    const noHtml = [new File(['console.log(1)'], 'app.js', { type: 'text/javascript' })];
    expect(inspectClientUploadBundle(noHtml)).toMatchObject({
      ok: false,
      entryFile: null,
    });
    expect(inspectClientUploadBundle(noHtml).blockingError).toContain('.html');

    const zipFile = new File(['PK'], 'bundle.zip', { type: 'application/zip' });
    expect(inspectClientUploadBundle([zipFile])).toMatchObject({
      ok: true,
      kind: 'zip',
      entryFile: 'bundle.zip',
    });
  });

  it('extracts recursive dropped directories while filtering OS junk files', async () => {
    const nestedFile = new File(['<h1>Hello</h1>'], 'index.html', { type: 'text/html' });
    const junkFile = new File([''], '.DS_Store');
    const styleFile = new File(['body{}'], 'app.css', { type: 'text/css' });

    const dirEntry = {
      isFile: false,
      isDirectory: true,
      name: 'my-site',
      createReader: () => {
        let called = false;
        return {
          readEntries: cb => {
            if (called) {
              cb([]);
              return;
            }
            called = true;
            cb([
              {
                isFile: true,
                isDirectory: false,
                name: 'index.html',
                file: onFile => onFile(nestedFile),
              },
              {
                isFile: true,
                isDirectory: false,
                name: '.DS_Store',
                file: onFile => onFile(junkFile),
              },
              {
                isFile: false,
                isDirectory: true,
                name: 'css',
                createReader: () => {
                  let innerCalled = false;
                  return {
                    readEntries: innerCb => {
                      if (innerCalled) {
                        innerCb([]);
                        return;
                      }
                      innerCalled = true;
                      innerCb([
                        {
                          isFile: true,
                          isDirectory: false,
                          name: 'app.css',
                          file: onFile => onFile(styleFile),
                        },
                      ]);
                    },
                  };
                },
              },
            ]);
          },
        };
      },
    };

    const mockDataTransfer = {
      files: [],
      items: [
        {
          webkitGetAsEntry: () => dirEntry,
        },
      ],
    } as unknown as DataTransfer;

    const extracted = await extractDroppedFiles(mockDataTransfer);
    expect(extracted).toHaveLength(2);
    expect(extracted.map(relativePathOf)).toEqual(['my-site/index.html', 'my-site/css/app.css']);
  });

  it('escapes HTML embed snippets and encodes X share URLs', () => {
    const embed = buildHtmlEmbedCode('https://open-design.app/artifact/1/2', 'My "Cool" <App>');
    expect(embed).toContain('title="My &quot;Cool&quot; &lt;App&gt;"');
    expect(embed).toContain('<iframe src="https://open-design.app/artifact/1/2"');

    const shareX = buildShareOnXUrl('https://open-design.app/artifact/1/2', 'Orbit Card');
    expect(shareX).toContain('https://twitter.com/intent/tweet?');
    expect(shareX).toContain(encodeURIComponent('https://open-design.app/artifact/1/2'));
  });

  it('prunes unreferenced folder files before packing into a deflated ZIP upload', async () => {
    const htmlFile = Object.defineProperty(
      new File(['<!doctype html><title>Pruned Folder</title><script src="./app.js"></script>'], 'index.html', { type: 'text/html' }),
      'webkitRelativePath',
      { value: 'my-site/index.html' },
    );
    const jsFile = Object.defineProperty(
      new File(['console.log("referenced");'.repeat(10)], 'app.js', { type: 'text/javascript' }),
      'webkitRelativePath',
      { value: 'my-site/app.js' },
    );
    const unusedImg = Object.defineProperty(
      new File([new Uint8Array(2048)], 'unused.png', { type: 'image/png' }),
      'webkitRelativePath',
      { value: 'my-site/unused.png' },
    );
    const readme = Object.defineProperty(
      new File(['# Notes'], 'README.md', { type: 'text/markdown' }),
      'webkitRelativePath',
      { value: 'my-site/README.md' },
    );
    const dsStore = Object.defineProperty(
      new File(['junk'], '.DS_Store'),
      'webkitRelativePath',
      { value: 'my-site/.DS_Store' },
    );

    const prepared = await prepareOptimizedUploadBundle([htmlFile, jsFile, unusedImg, readme, dsStore]);
    expect(prepared.ok).toBe(true);
    expect(prepared.kind).toBe('folder');
    expect(prepared.entryFile).toBe('index.html');
    expect(prepared.inferredTitle).toBe('Pruned Folder');
    expect(prepared.keptFileCount).toBe(2);
    expect(prepared.removedFileCount).toBe(2);
    expect(prepared.removedFiles).toEqual(['README.md', 'unused.png']);
    expect(prepared.removedBytes).toBeGreaterThanOrEqual(2048);

    const packed = await packPreparedBundleForUpload(prepared);
    expect(packed.mode).toBe('zip');
    if (packed.mode === 'zip') {
      const zipBin = Uint8Array.from(atob(packed.zipBase64), c => c.charCodeAt(0));
      const unpacked = await readZipEntries(zipBin);
      expect([...unpacked.keys()].sort()).toEqual(['app.js', 'index.html']);
    }
  });

  it('prunes unreferenced entries inside uploaded ZIP archives and blocks uncompiled source folders', async () => {
    const rawZip = zip([
      { name: 'demo/index.html', data: Buffer.from('<!doctype html><title>ZIP App</title><link rel="stylesheet" href="./styles/app.css">') },
      { name: 'demo/styles/app.css', data: Buffer.from('body { color: black; }') },
      { name: 'demo/unused.png', data: Buffer.alloc(1500, 9) },
      { name: 'demo/notes.md', data: Buffer.from('skip docs') },
    ]);
    const zipFile = new File([rawZip], 'demo.zip', { type: 'application/zip' });

    const prepared = await prepareOptimizedUploadBundle([zipFile]);
    expect(prepared.ok).toBe(true);
    expect(prepared.kind).toBe('zip');
    expect(prepared.entryFile).toBe('index.html');
    expect(prepared.inferredTitle).toBe('ZIP App');
    expect(prepared.keptFileCount).toBe(2);
    expect(prepared.removedFileCount).toBe(2);
    expect(prepared.keptFiles.map(f => f.path).sort()).toEqual(['index.html', 'styles/app.css']);

    // Uncompiled TSX reference without dist/ blocks cleanly with UNCOMPILED_SOURCE key
    const uncompiledHtml = new File(['<!doctype html><script type="module" src="./main.tsx"></script>'], 'index.html');
    const uncompiledTsx = new File(['export const x = 1;'], 'main.tsx');
    const blocked = await prepareOptimizedUploadBundle([uncompiledHtml, uncompiledTsx]);
    expect(blocked.ok).toBe(false);
    expect(blocked.blockingErrorKey).toContain('uncompiled source files');
    expect(blocked.uncompiledSourceFiles).toEqual(['main.tsx']);
  });
});
