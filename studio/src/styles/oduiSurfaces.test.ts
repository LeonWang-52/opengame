import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { REPO_ROOT } from './styleSources';

const motion = path.join(REPO_ROOT, 'studio/src/motion');
const read = (name: string) => readFileSync(path.resolve(motion, name), 'utf8');
const files = [
  ...readdirSync(motion).filter(name => /^(?:Asset|Mcp|asset).*\.(tsx|css)$/.test(name) && !name.includes('.test.')),
  'AgentConnectionDialog.tsx', 'HorizontalRail.tsx', 'GenerationModelPickers.tsx', 'GenerationParameters.tsx', 'GenerationHistoryFilters.tsx',
  'MediaModelPopover.tsx', 'ModelArtwork.tsx', 'ModelAssetPreview.tsx', 'ProviderSetupNotice.tsx',
  'RatioGlyph.tsx', 'game/GameAssetsSection.tsx', 'EntitlementTouchpointCards.tsx',
  'monetization/StudioFreeGateCard.tsx', 'monetization/McpPostCopyUpsellCard.tsx',
  '../components/nle/AudioPreviewWaveform.tsx', '../components/nle/audioPreviewWaveform.css',
  '../components/sidebar/MediaDurationBadge.tsx', 'mediaModelPopover.css', 'modelAssetPreview.css',
  'monetization/StudioFreeGateCard.module.css', 'monetization/McpPostCopyUpsellCard.module.css', 'EntitlementTouchpointCards.css',
  '../../../packages/design-system/studio/mcp.css',
];

it('keeps asset and MCP controls on the published ODUI package', () => {
  for (const file of files.filter(name => name.endsWith('.tsx'))) {
    const source = read(file);
    // VideoFrameThumbnail extracts a video frame. It is not a UI control.
    expect(source, file).not.toMatch(/from ['"][^'"]*(?:components\/ui\/(?!VideoFrameThumbnail['"])|icons\/RemixIcons|design-system\/react\/|settingsPrimitives|@base-ui\/)/);
    for (const [, entry] of source.matchAll(/from ['"](open-design-ui[^'"]*)['"]/g)) {
      expect(entry, file).toMatch(/^open-design-ui-studio\//);
    }
    expect(source, file).not.toMatch(/<(?:button|select)\b|data-tone="agent"|\bom-(?:button|nav-item|field|badge|switch|choice-tabs|creation-icon|creation-type)(?![\w-])/);
  }
});

it('uses published tokens and keeps legacy theme overrides out of asset and MCP styles', () => {
  const css = read('../../../node_modules/open-design-ui-studio/dist/tokens.css');
  const published = new Set(css.match(/--od-[\w-]+(?=:)/g));
  for (const file of [...files, 'brand-kits.css']) {
    const source = file === 'brand-kits.css' ? read(file).split('/* Unified Library chrome')[1] : read(file);
    expect(source, file).toBeDefined();
    expect(source, file).not.toMatch(/--(?:motion|design|color|studio-form|ea)-|\.om-(?:button|field|creation-icon)(?![\w-])/);
    const used = new Set(source.match(/--od-[\w-]+/g));
    expect([...used].filter(token => !published.has(token)), file).toEqual([]);
  }
});
