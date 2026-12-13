import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const readRepoFile = (relPath: string) => readFileSync(path.join(repoRoot, relPath), 'utf8');
const statRepoFile = (relPath: string) => statSync(path.join(repoRoot, relPath));

const MEDIA_IMAGE_BUDGETS_BYTES: ReadonlyArray<{ path: string; maxBytes: number }> = [
  { path: 'studio/src/motion/scene-art/apollo-11.webp', maxBytes: 160 * 1024 },
  { path: 'studio/src/motion/scene-art/video-vfx-bullet.webp', maxBytes: 130 * 1024 },
  { path: 'studio/src/motion/scene-art/video-vfx-liquid.webp', maxBytes: 120 * 1024 },
  { path: 'studio/src/motion/scene-art/video-vfx-fpv.webp', maxBytes: 120 * 1024 },
  { path: 'studio/src/motion/scene-art/video-vfx-world.webp', maxBytes: 100 * 1024 },
  { path: 'studio/src/motion/scene-art/video-vfx-optic.webp', maxBytes: 60 * 1024 },
  { path: 'studio/src/motion/scene-art/sofa-edit.webp', maxBytes: 120 * 1024 },
  { path: 'studio/src/motion/game/hero-art/sea-of-stars.webp', maxBytes: 180 * 1024 },
  { path: 'studio/src/motion/mcp-gallery/template-brief.webp', maxBytes: 60 * 1024 },
];

describe('Studio media and route bundle performance budgets (Wave 2)', () => {
  it('keeps Video Studio, MCP, and Hero showcase artwork within WebP byte budgets', () => {
    for (const entry of MEDIA_IMAGE_BUDGETS_BYTES) {
      const size = statRepoFile(entry.path).size;
      expect(size, `${entry.path} is ${size} bytes (budget ${entry.maxBytes} bytes)`).toBeLessThanOrEqual(entry.maxBytes);
    }
  });

  it('ships all community game covers as compact WebP without raw JPGs', () => {
    const dir = path.join(repoRoot, 'studio/src/motion/game/community');
    const files = readdirSync(dir);
    const jpgs = files.filter(name => /\.jpe?g$/i.test(name));
    expect(jpgs).toEqual([]);
    const webps = files.filter(name => /\.webp$/i.test(name));
    expect(webps.length).toBeGreaterThan(0);
    for (const name of webps) {
      const size = statSync(path.join(dir, name)).size;
      expect(size, `community/${name} is ${size} bytes`).toBeLessThanOrEqual(110 * 1024);
    }
  });

  it('keeps AssetsPage audio/media surfaces decoupled from playerStore and GameStudio', () => {
    for (const relPath of [
      'studio/src/motion/SoundStudioWorkspace.tsx',
      'studio/src/motion/SoundPlayerDock.tsx',
      'studio/src/components/nle/MediaPreviewPlayer.tsx',
    ]) {
      const source = readRepoFile(relPath);
      expect(source, `${relPath} must not import from player/lib/time`).not.toMatch(/from\s+['"][^'"]*player\/lib\/time['"]/);
      expect(source, `${relPath} must not import from playerStore`).not.toMatch(/from\s+['"][^'"]*playerStore['"]/);
    }
    const assetsSection = readRepoFile('studio/src/motion/game/GameAssetsSection.tsx');
    expect(assetsSection).not.toMatch(/from\s+['"]\.\/GameStudio['"]/);
    expect(assetsSection).toMatch(/from\s+['"]\.\/useGameTitle['"]/);
  });

  it('isolates the eager 375-template game.json glob inside gameBundledCatalog.ts and keeps non-game routes on gameCatalogRuntime', () => {
    const runtime = readRepoFile('studio/src/motion/game/gameCatalogRuntime.ts');
    expect(runtime).not.toContain('templates/games/*/game.json');
    expect(runtime).not.toContain('templates/games/*/index.html');
    const bundled = readRepoFile('studio/src/motion/game/gameBundledCatalog.ts');
    expect(bundled).toContain('templates/games/*/game.json');
    for (const relPath of [
      'studio/src/motion/game/GameAssetsSection.tsx',
      'studio/src/motion/game/useGameTitle.ts',
      'studio/src/motion/FableModelHubView.tsx',
      'studio/src/motion/FableShowcasePrimitives.tsx',
      'studio/src/motion/model-hubs/fableCollection.ts',
      'studio/src/scenario/ScenarioStudioView.tsx',
    ]) {
      const source = readRepoFile(relPath);
      expect(source, `${relPath} should import gameCatalogRuntime instead of gameCatalog`).not.toMatch(/from\s+['"][^'"]*\/gameCatalog['"]/);
      expect(source, `${relPath} should import gameCatalogRuntime`).toMatch(/from\s+['"][^'"]*gameCatalogRuntime['"]/);
    }
  });
});
