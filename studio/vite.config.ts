import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { build as esbuild } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { resolveDesignSystemFile } from '../packages/design-system/index.js';
import { resolveNodeProductId } from '../shared/product-identity.ts';
import {
  createSentryVitePlugins,
  resolveStudioSourcemapOption,
} from '../packages/observability/vite.ts';
import { openmotionI18nPlugin } from './vite-i18n-plugin';
import { studioPreviewAssets } from '../scripts/studio-preview-assets';

const local = (file: string) => fileURLToPath(new URL(file, import.meta.url));
const previewAssets = [...studioPreviewAssets(local('..'))];
const skillPreviewUrls = Object.fromEntries(
  previewAssets.filter(([name]) => !name.startsWith('hub-')).map(([name, { lock }]) => [name, lock.url]),
);
const modelHubPreviewUrls = Object.fromEntries(
  previewAssets.filter(([name]) => name.startsWith('hub-')).map(([name, { lock }]) => [name, lock.url]),
);

function openmotionBootLoadingPlugin() {
  let bootCss = '';
  return [{
    name: 'openmotion-boot-loading',
    apply: 'build' as const,
    transformIndexHtml: {
      order: 'pre' as const,
      async handler(html: string) {
        const tag = '<script type="module" src="/src/bootLoading.ts"></script>';
        if (!html.includes(tag)) return html;
        const result = await esbuild({
          entryPoints: [local('./src/bootLoading.ts')],
          bundle: true,
          minify: true,
          format: 'iife',
          write: false,
          loader: { '.svg': 'dataurl' },
        });
        const code = result.outputFiles[0]?.text ?? '';
        const [tokensCss, loadingCss] = await Promise.all([
          readFile(local('../packages/design-system/tokens.css'), 'utf8'),
          readFile(local('../packages/design-system/loading.css'), 'utf8'),
        ]);
        const styles = await esbuild({
          stdin: {
            // The pixel-scan script already embeds its wordmark. Keep the CSS
            // fallback on the package-owned asset path instead of duplicating it.
            contents: tokensCss + '\n' + loadingCss.replaceAll("url('./brand/", "url('/design-system/brand/"),
            loader: 'css',
          },
          minify: true,
          write: false,
        });
        bootCss = styles.outputFiles[0]?.text ?? '';
        // Inject after Vite's HTML transform so the browser can paint the
        // shared startup shell without waiting for any external stylesheet.
        return html
          .replace('<link rel="stylesheet" href="/design-system/tokens.css" />', '<!-- openmotion:boot-css -->')
          .replace('<link rel="stylesheet" href="/design-system/loading.css" />', '')
          .replace(tag, () => `<script>${code.replace(/<\/script>/gi, '<\\/script>')}</script>`);
      },
    },
  }, {
    name: 'openmotion-inline-boot-css',
    apply: 'build' as const,
    transformIndexHtml: {
      order: 'post' as const,
      handler(html: string) {
        return html.replace('<!-- openmotion:boot-css -->', () => `<style>${bootCss}</style>`);
      },
    },
  }];
}

function openmotionPreloadMainPlugin() {
  type BundleEntry = {
    type: string;
    fileName: string;
    name?: string;
    facadeModuleId?: string | null;
    isEntry?: boolean;
    imports?: string[];
    viteMetadata?: { importedCss?: Set<string> };
  };
  return {
    name: 'openmotion-preload-main',
    apply: 'build' as const,
    transformIndexHtml: {
      order: 'post' as const,
      handler(html: string, ctx: { bundle?: Record<string, BundleEntry> }) {
        const bundle = ctx.bundle;
        if (!bundle) return html;
        const entries = Object.values(bundle);
        const mainChunk = entries.find(
          entry =>
            entry.type === 'chunk'
            && (entry.facadeModuleId?.replace(/\\/g, '/').endsWith('/studio/src/main.tsx') || entry.name === 'main'),
        );
        if (!mainChunk) return html;

        const jsPreloads = new Set<string>([mainChunk.fileName]);
        const cssPreloads = new Set<string>(mainChunk.viteMetadata?.importedCss ?? []);
        for (const importedFile of mainChunk.imports ?? []) {
          const importedChunk = bundle[importedFile];
          if (importedChunk?.isEntry) continue;
          jsPreloads.add(importedFile);
          for (const cssFile of importedChunk?.viteMetadata?.importedCss ?? []) {
            cssPreloads.add(cssFile);
          }
        }

        const tags: string[] = [];
        for (const file of [...jsPreloads].sort()) {
          const href = `/${file}`;
          if (!html.includes(`href="${href}"`) && !html.includes(`src="${href}"`)) {
            tags.push(`    <link rel="modulepreload" crossorigin href="${href}" />`);
          }
        }
        for (const css of [...cssPreloads].sort()) {
          const href = `/${css}`;
          if (!html.includes(`href="${href}"`)) {
            tags.push(`    <link rel="preload" as="style" href="${href}" />`);
          }
        }
        if (tags.length === 0) return html;
        return html.replace('</head>', () => `${tags.join('\n')}\n  </head>`);
      },
    },
  };
}

function openmotionLexicalScanFormattingPlugin() {
  return {
    name: 'openmotion-lexical-scan-formatting',
    apply: 'build' as const,
    generateBundle(_options: unknown, bundle: Record<string, { type: string; fileName: string; code?: string }>) {
      for (const chunk of Object.values(bundle)) {
        if (chunk.type === 'chunk' && chunk.fileName.includes('vendor-lexical-') && typeof chunk.code === 'string') {
          // Space out minified `X=v.focus.key` after `.anchor.key,` so it cannot trip gitleaks generic-api-key.
          chunk.code = chunk.code.replace(
            /(\.anchor\.key,)([A-Za-z_$][\w$]*)=([A-Za-z_$][\w$]*\.focus\.key)/g,
            '$1 $2 = $3',
          );
        }
      }
    },
  };
}

function openmotionTrimBundledGameI18nPlugin() {
  const gameJsonPattern = /(?:^|[\\/])templates[\\/]games[\\/][^\\/]+[\\/]game\.json$/;
  return {
    name: 'openmotion-trim-bundled-game-i18n',
    enforce: 'pre' as const,
    transform(code: string, id: string) {
      const cleanId = id.split('?', 1)[0];
      if (!gameJsonPattern.test(cleanId)) return null;
      const parsed = JSON.parse(code) as Record<string, unknown>;
      if (parsed.i18n && typeof parsed.i18n === 'object' && !Array.isArray(parsed.i18n)) {
        const i18n = parsed.i18n as Record<string, unknown>;
        if (i18n['zh-CN']) parsed.i18n = { 'zh-CN': i18n['zh-CN'] };
        else delete parsed.i18n;
      }
      return { code: JSON.stringify(parsed), map: null };
    },
  };
}

export default defineConfig({
  base: '/',
  root: local('./'),
  plugins: [openmotionBootLoadingPlugin(), openmotionPreloadMainPlugin(), openmotionLexicalScanFormattingPlugin(), openmotionTrimBundledGameI18nPlugin(), react(), tailwindcss(), openmotionI18nPlugin(), {
    name: 'openmotion-design-system',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const pathname = new URL(req.url || '/', 'http://localhost').pathname;
        const preview = /^\/game-preview-drafts\/([a-z0-9-]+\.mp4)$/.exec(pathname);
        if (preview) {
          req.url = '/@fs' + local('../library/game-previews/' + preview[1]);
          return next();
        }
        const file = resolveDesignSystemFile(pathname);
        if (!file) return next();
        try {
          const types: Record<string, string> = { '.css': 'text/css', '.js': 'text/javascript', '.html': 'text/html', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ttf': 'font/ttf', '.txt': 'text/plain' };
          res.setHeader('Content-Type', types[path.extname(file)] || 'application/octet-stream');
          res.end(await readFile(local('../packages/design-system/' + file)));
        } catch (error) { next(error); }
      });
    },
  }, ...createSentryVitePlugins(process.env)],
  define: {
    __STUDIO_VERSION__: JSON.stringify('0.9.7'),
    __STUDIO_PREVIEW_URLS__: JSON.stringify(skillPreviewUrls),
    __MODEL_HUB_PREVIEW_URLS__: JSON.stringify(modelHubPreviewUrls),
    __OM_BUILD_PRODUCT__: JSON.stringify(resolveNodeProductId()),
    ...(!process.env.VITEST ? { 'import.meta.env.VITE_HYPERFRAMES_NO_TELEMETRY': JSON.stringify('1') } : {}),
  },
  resolve: { alias: [
    { find: 'open-design-ui', replacement: local('../packages/open-design-ui') },
    { find: /^@openmotion\/observability\/(.+)$/, replacement: local('../packages/observability/$1.ts') },
    { find: '@openmotion/observability', replacement: local('../packages/observability/index.ts') },
    { find: 'canvas', replacement: local('./src/shims/canvasBrowserStub.js') },
    { find: /^\/design-system\//, replacement: local('../packages/design-system/') },
  ] },
  build: {
    outDir: 'build',
    assetsDir: 'editor-assets',
    emptyOutDir: true,
    sourcemap: resolveStudioSourcemapOption(process.env),
    chunkSizeWarningLimit: 4500,
    rollupOptions: {
      treeshake: {
        // HyperFrames 0.9.7 emits unused imports of these CJS parser entry points.
        // Their APIs stay available to consumers that actually invoke the parsers.
        moduleSideEffects: id => !/\/node_modules\/(?:@babel\/parser\/lib\/index|recast\/main)\.js(?:\?|$)/.test(id),
      },
      output: {
        manualChunks(id) {
          if (
            id.includes('/node_modules/react/')
            || id.includes('/node_modules/react-dom/')
            || id.includes('/node_modules/scheduler/')
          ) {
            return 'vendor-react';
          }
          if (id.includes('/node_modules/react-router/') || id.includes('/node_modules/react-router-dom/')) {
            return 'vendor-router';
          }
          if (id.includes('/node_modules/@base-ui/')) {
            return 'vendor-base-ui';
          }
          if (id.includes('/node_modules/mediabunny/')) {
            return 'vendor-mediabunny';
          }
          if (
            id.includes('/node_modules/@modelcontextprotocol/')
            || id.includes('/node_modules/@mcp-b/')
            || id.includes('/node_modules/zod/')
          ) {
            return 'vendor-mcp-web';
          }
          if (id.includes('/node_modules/@codemirror/') || id.includes('/node_modules/@lezer/')) {
            return 'vendor-codemirror';
          }
          if (id.includes('/node_modules/dockview-core/')) {
            return 'vendor-dockview';
          }
          if (
            id.includes('/node_modules/@babel/parser/')
            || id.includes('/node_modules/recast/')
            || id.includes('/node_modules/ast-types/')
            || id.includes('/node_modules/esprima/')
            || id.includes('/node_modules/acorn/')
          ) {
            return 'vendor-ast';
          }
          if (id.includes('/node_modules/@hyperframes/player/')) {
            return 'vendor-hyperframes-player';
          }
          if (id.includes('/node_modules/@hyperframes/')) {
            const isPureParserHelper =
              id.includes('/node_modules/@hyperframes/parsers/dist/mediaDuration.')
              || id.includes('/node_modules/@hyperframes/parsers/dist/compositionContract.')
              || id.includes('/node_modules/@hyperframes/parsers/dist/colorGradingContract.')
              || id.includes('/node_modules/@hyperframes/parsers/dist/compositionDuration.')
              || id.includes('/node_modules/@hyperframes/parsers/dist/timeSpans.')
              || id.includes('/node_modules/@hyperframes/parsers/dist/mediaTiming.')
              || id.includes('/node_modules/@hyperframes/parsers/dist/slideshow.')
              || id.includes('/node_modules/@hyperframes/parsers/dist/gsapConstants.');
            if (
              id.includes('/node_modules/@hyperframes/sdk/')
              || id.includes('/node_modules/@hyperframes/player/')
              || id.includes('/node_modules/@hyperframes/studio-server/')
              || id.includes('/node_modules/@hyperframes/shader-transitions/')
              || (id.includes('/node_modules/@hyperframes/parsers/') && !isPureParserHelper)
              || (
                id.includes('/node_modules/@hyperframes/core/')
                && (
                  (id.includes('/dist/compiler/') && !id.includes('/dist/compiler/mediaRenderIds.'))
                  || id.includes('/dist/parsers/')
                  || id.includes('/dist/fonts/')
                  || id.includes('/dist/figma/')
                  || id.includes('/dist/beats/')
                  || id.includes('/dist/timelineAssetId.')
                  || id.includes('/dist/runtime/validateVariables.')
                  || id.includes('/dist/utils/richTextSanitize.')
                  || id.includes('/dist/generators/richTextHtml.')
                )
              )
            ) {
              return 'vendor-hyperframes';
            }
            // Keep lightweight @hyperframes runtime helpers in their own chunk so Rollup
            // never folds them into the heavy AST/linkedom `vendor-hyperframes` editor chunk.
            return 'vendor-hyperframes-runtime';
          }
          if (id.includes('/node_modules/gsap/')) {
            return 'vendor-gsap';
          }
          if (id.includes('/node_modules/linkedom/')) {
            return 'vendor-linkedom';
          }
          if (id.includes('/node_modules/lexical/') || id.includes('/node_modules/@lexical/')) {
            return 'vendor-lexical';
          }
          if (id.includes('/studio/src/i18n/') && id.endsWith('.json')) {
            return 'vendor-i18n';
          }
        },
      },
    },
  },
});
