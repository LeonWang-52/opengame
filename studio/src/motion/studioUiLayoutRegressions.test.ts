import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const readStudioCss = (relativePath: string) =>
  readFileSync(resolve(import.meta.dirname, relativePath), 'utf8');

describe('Studio UI layout regressions', () => {
  it('reserves the selector for owned game previews at 560px without a feed rail', () => {
    const css = readStudioCss('../super-agent/gameSessionToolbar.css');
    const rules = [...css.matchAll(/@container sa-viewer \(max-width: (\d+)px\) \{([\s\S]*?)\n\}/g)]
      .filter(([, width]) => Number(width) >= 560)
      .map(([, , body]) => body).join('\n');
    expect(css).not.toContain('.om-gf-rail');
    expect(css).toMatch(/om-sa-game-studio-bar[^{}]*:has\(\.om-sa-publish-trigger\)\s*\{[^}]*display: flex;[^}]*flex-wrap: wrap;/);
    expect(css).toMatch(/om-sa-game-studio-center\s*\{[^}]*flex: 1 1 min\(220px, 40%\);/);
    expect(css).toContain('grid-template-columns: auto minmax(0, 1fr) max-content;');
    expect(rules).toMatch(/om-sa-publish-trigger[^{}]*om-game-mcp\s*\{\s*display: none/);
    expect(rules).toMatch(/om-sa-publish-trigger[^{}]*a\[data-layout="header"\]\s*\{\s*display: none/);
  });

  it('keeps design template metadata labels on one line while tag values wrap', () => {
    const css = readStudioCss('../design/design.css');
    expect(css).toMatch(/\.om-design-tpl-meta-row > \.om-design-muted\s*\{[^}]*flex-shrink: 0;[^}]*white-space: nowrap;/);
  });

  it('uses the shell surface throughout the pinned sidebar and mobile drawer', () => {
    const css = readStudioCss('./appSidebar.css');
    for (const suffix of ['', '-slot', '-drawer', '-foot']) {
      const selector = 'om-app-sidebar' + suffix;
      const rule = css.match(new RegExp(`^\\.${selector}\\s*\\{([^}]*)\\}`, 'm'));
      expect(rule?.[1], selector).toContain('background: var(--design-shell);');
    }
  });

  it('keeps the conversation footer clear of floating Help without padding landing or split-view composers', () => {
    const css = readStudioCss('../super-agent/composerInput.css');
    const help = readStudioCss('./AppsCornerEntries.module.css');
    const tokens = readStudioCss('../../../packages/design-system/tokens.css');
    const inset = Number(help.match(/\.floatingHelpRoot\s*\{[^}]*right:\s*(\d+)px/)?.[1]);
    const size = Number(help.match(/\.floatingHelpFab\s*\{[^}]*width:\s*(\d+)px/)?.[1]);
    const rule = css.match(/@media \(min-width: 768px\)\s*\{([^}]+)/)?.[1] ?? '';
    expect(rule).toContain('.om-super-agent:not([data-viewer-open]) .om-sa-stream > .om-sa-composer-placement .om-sa-composer-wrap');
    const space = rule.match(/padding-inline: var\((--motion-space-\d+)\)/)?.[1];
    expect(space).toBeDefined();
    const clearance = Number(tokens.match(new RegExp(`${space}: (\\d+)px`))?.[1]);
    expect(clearance).toBeGreaterThan(inset + size);
  });

  it('shares the inline card surface across composers and preserves pending approvals', () => {
    const workspace = readStudioCss('../super-agent/superAgent.css');
    expect(workspace).toContain("@import './composerInput.css'");
    const css = readStudioCss('../super-agent/composerInput.css') + '\n' + workspace;
    expect(css).toMatch(/^\.om-sa-composer\s*\{[^}]*background: var\(--design-card\);/m);
    expect(css).not.toMatch(/^\.om-sa-composer\[data-(?:design|motion)-integrated\]\s*\{[^}]*background:/m);
    expect(css).toMatch(/\.om-sa-composer\[data-approval-pending\]:focus-within\s*\{[^}]*background: color-mix\([^;]*--motion-warning-soft/);
  });

  it('keeps creation panels on the same card surface as their inline prompts', () => {
    expect(readStudioCss('../../../packages/design-system/studio/application.css'))
      .toMatch(/\.om-sound-block\s*\{[^}]*background: var\(--design-card\)/);
    expect(readStudioCss('../design/design.css')).toMatch(/\.om-design-card\s*\{[^}]*background: var\(--design-card\)/);
    expect(readStudioCss('./sceneDiscovery.css')).toMatch(/\.om-studio-new-project-button\s*\{[^}]*background: var\(--design-card\)/);
  });

  it('keeps the video guide glass independent of the shared card surface', () => {
    const css = readStudioCss('./CreateVideoGuide.module.css');
    const card = css.match(/^\.card\s*\{([^}]*)\}/m)?.[1] ?? '';
    expect(card).toContain('background: color-mix(in srgb, var(--motion-neutral-n0) 8%, transparent);');
    expect(card).toContain('--guide-backdrop: blur(28px) saturate(1.8);');
    expect(card).toMatch(/^\s*backdrop-filter: var\(--guide-backdrop\);/m);
    expect(card).not.toContain('var(--design-card)');
  });

  it('swaps guest avatar icons for account triggers in every layout (OPEND-6448)', () => {
    const css = readStudioCss('./application.css');
    expect(css).toMatch(/^\.om-account-trigger \.om-default-avatar-icon-solid\s*\{\s*display: none;\s*\}/m);
    const activeTrigger = '.om-account-trigger:is(:hover, :focus-visible, [aria-expanded="true"])';
    expect(css.split('\n')).toContain(`${activeTrigger} .om-default-avatar-icon-outline { display: none; }`);
    expect(css.split('\n')).toContain(`${activeTrigger} .om-default-avatar-icon-solid { display: block; }`);
    expect(readStudioCss('./appSidebar.css')).not.toContain('.om-default-avatar-icon-solid');
  });

  it('scopes Black Friday negative hero offsets away from hosted MCP media guides (OPEND-6435)', () => {
    const css = readStudioCss('./McpConnectionPage.css');
    expect(css).toContain('.om-application[data-has-bf-banner="true"] .om-mcp-page:not([data-media-guide]) .om-mcp-hero-h1');
    expect(css).toContain('.om-application[data-has-bf-banner="true"] .om-mcp-page:not([data-media-guide]) .om-mcp-hero-endpoint');
    expect(css).not.toMatch(/\.om-application\[data-has-bf-banner="true"\]\s+\.om-mcp-hero-h1\s*\{/);
    expect(css).not.toMatch(/\.om-application\[data-has-bf-banner="true"\]\s+\.om-mcp-hero-endpoint\s*\{/);
  });

  it('moves leaderboard hover actions into flex flow so Remix never overlaps row text (OPEND-6450)', () => {
    const css = readStudioCss('./game/gameLeaderboards.css');
    const hoverBlock = css.match(
      /\.om-game-boards-scroll \.om-game-board-row:hover \.om-game-board-action-wrap,[\s\S]*?\{([\s\S]*?)\}/,
    );
    expect(hoverBlock?.[1]).toContain('position: relative;');
    expect(hoverBlock?.[1]).toContain('transform: none;');
  });

  it('centers ChipRail scroll arrow icons and sizes the rail for narrow split panes (OPEND-6457)', () => {
    const chipRailCss = readStudioCss('./game/chipRail.css');
    const arrowBlock = chipRailCss.match(/:root \.om-chip-rail-arrow\s*\{([\s\S]*?)\}/);
    expect(arrowBlock?.[1]).toContain('display: inline-flex;');
    expect(arrowBlock?.[1]).toContain('align-items: center;');
    expect(arrowBlock?.[1]).toContain('justify-content: center;');

    const superAgentCss = readStudioCss('../super-agent/superAgent.css');
    expect(superAgentCss).toContain('.om-sa-showcase-bar > :is(.om-sa-showcase-tabs, .om-sa-showcase-tabs-rail, .om-chip-rail)');
    expect(superAgentCss).toContain(':root .om-chip-rail-arrow');
  });

  it('keeps the video sidebar hero model preview sharp without default blur (OPEND-6743)', () => {
    const css = readStudioCss('./assets.css');
    const heroArtBlock = css.match(/^\.om-hero-model-art\s*\{([\s\S]*?)\}/m);
    expect(heroArtBlock?.[1]).toBeTruthy();
    expect(heroArtBlock?.[1]).not.toMatch(/\bblur\s*\(/);
    const heroArtHoverBlock = css.match(/^\.om-hero-model-card:hover\s+\.om-hero-model-art\s*\{([\s\S]*?)\}/m);
    expect(heroArtHoverBlock?.[1]).toBeTruthy();
    expect(heroArtHoverBlock?.[1]).not.toMatch(/\bblur\s*\(/);
  });

  it('stacks and wraps the image dock composer inside narrow containers like the asset inspector pane', () => {
    const assetsCss = readStudioCss('./assets.css');
    const cardBlock = assetsCss.match(/\.om-image-dock-card\s*\{([\s\S]*?)\}/);
    expect(cardBlock?.[1]).toContain('container: image-dock / inline-size;');

    const inspectorDockBlock = assetsCss.match(
      /:root\[data-motion-ui\]\[data-motion-studio\] \.om-asset-inspector-pane \.om-image-dock-composer\s*\{([\s\S]*?)\}/,
    );
    expect(inspectorDockBlock?.[1]).toContain('padding: var(--od-space-12);');
    expect(inspectorDockBlock?.[1]).toContain('overflow-y: auto;');

    const controlsRowBlock = assetsCss.match(/\.om-dock-controls-row\s*\{([\s\S]*?)\}/);
    expect(controlsRowBlock?.[1]).toContain('flex: 1 1 auto;');
    expect(controlsRowBlock?.[1]).toContain('flex-wrap: wrap;');

    const paramsBlock = assetsCss.match(/\.om-dock-params\s*\{([\s\S]*?)\}/);
    expect(paramsBlock?.[1]).toContain('flex-wrap: wrap;');

    const narrowDockBlock = assetsCss.match(/@container image-dock \(max-width: 640px\)\s*\{([\s\S]*?)\n\}/);
    expect(narrowDockBlock?.[1]).toContain('.om-dock-bottom-bar');
    expect(narrowDockBlock?.[1]).toContain('flex-direction: column;');
    expect(narrowDockBlock?.[1]).toContain('.om-dock-actions');
    expect(narrowDockBlock?.[1]).toContain('width: 100%;');
  });

  it('compensates the Explore arcade hero height when the campaign banner is mounted inside .om-app-shell (#986)', () => {
    const heroCss = readStudioCss('./ExploreYearEndArcadeHero.module.css');
    expect(heroCss).toContain(':global(.om-app-shell:has(> [data-bf-top-banner="true"])) .hero');
    expect(heroCss).toContain('min-height: 390px;');
  });

  it('prevents MCP manual configuration preview blocks from clipping URLs', () => {
    const css = readStudioCss('./McpConnectionPage.css');
    const rule = css.match(/^\.om-mcp-manual-code\[data-preview\]\s*\{([^}]*)\}/m)?.[1] ?? '';
    expect(rule).toContain('overflow-x: auto;');
    expect(rule).toContain('white-space: pre-wrap;');
    expect(rule).toContain('overflow-wrap: anywhere;');
    expect(rule).not.toMatch(/overflow:\s*hidden/);
  });

  it('balances promo modal headlines inside both default and Shadow DOM CMS bodies', () => {
    const css = readStudioCss('./Magi2LaunchModal.module.css');
    const headline = css.match(/^\.headline\s*\{([^}]*)\}/m)?.[1] ?? '';
    expect(headline).toContain('text-wrap: balance;');
    const tsx = readStudioCss('./Magi2LaunchModal.tsx');
    expect(tsx).toContain('extraCss="h2{text-wrap:balance;}"');
  });

  it('reserves a workspace header row above the Explore cards without a tab bar', () => {
    const css = readStudioCss('./appSidebar.css');
    const controls = css.match(/\.om-app-stage-body\[data-workspace-explore\] > :is\(([^{}]+)\)\s*\{([^}]*)\}/);
    expect(controls?.[1]).toContain('.om-stage-top-right-bar');
    expect(controls?.[1]).toContain('.om-app-collapsed-bar');
    expect(controls?.[2]).toContain('position: relative;');
    const workspace = css.match(/\.om-app-stage-body\[data-workspace-explore\] > \.motion-workspace\s*\{([^}]*)\}/);
    expect(workspace?.[1]).toContain('--stage-inset: 0px;');
  });

  it('sizes workspace cards by feed width and keeps the discovery rail beside them', () => {
    const feed = readStudioCss('./html-community/styles/hero-sidebar.css');
    const responsive = readStudioCss('./html-community/styles/detail-modal.css');
    expect(feed).toContain('grid-template-columns: minmax(0, 1fr) var(--om-html-rail-w);');
    expect(feed).toContain('container: html-feed / inline-size;');
    expect(feed).toContain('width: calc(100% + var(--motion-space-24) + var(--om-html-rail-w));');
    expect(responsive).toMatch(/@container \(max-width: 960px\)\s*\{[\s\S]*?:where\(\[data-html-layout="standalone"\]\) \.om-html-rail\s*\{\s*position: static;/);
    expect(responsive).not.toMatch(/\[data-html-layout="workspace"\]\) \.om-html-rail\s*\{[^}]*position: static/);
    expect(responsive).not.toMatch(/\.om-html-hub\s*\{[^}]*--om-html-rail-w:/);
  });

  it('keeps outer stage clearance for non-empty video and image-dock studio bars without double-padding the library', () => {
    const assetsCss = readStudioCss('./assets.css');
    const outerRule = assetsCss.match(
      /\.om-app-stage-body \.om-creative-workspace:has\(> \.om-studio-bar:is\(\[data-video-bar\], \[data-image-dock-bar\]\):not\(\[data-empty\]\)\)\s*\{([^}]*)\}/,
    );
    expect(outerRule?.[1]).toContain('box-sizing: border-box;');
    expect(outerRule?.[1]).toContain('padding-block-start: var(--stage-inset, 0px);');

    const innerResetRule = assetsCss.match(
      /\.om-app-stage-body \.om-creative-workspace:has\(> \.om-studio-bar:is\(\[data-video-bar\], \[data-image-dock-bar\]\):not\(\[data-empty\]\)\) \.om-assets-page:is\(\[data-create-video-layout\], \[data-image-dock="true"\]\) \.om-assets-library\s*\{([^}]*)\}/,
    );
    expect(innerResetRule?.[1]).toContain('padding-block-start: 0;');
  });

  it('keeps the full-width stage top bar transparent at y=0 and restores frosted glass on scroll across studios', () => {
    const cornerCss = readStudioCss('./AppsCornerEntries.module.css');
    const barBlock = cornerCss.match(/^\.stageTopRightBar\s*\{([\s\S]*?)\}/m);
    expect(barBlock?.[1]).toContain('position: absolute;');
    expect(barBlock?.[1]).toContain('inset-inline: 0;');
    expect(barBlock?.[1]).toContain('width: 100%;');
    expect(barBlock?.[1]).toContain('background: transparent;');
    expect(barBlock?.[1]).not.toContain('width: auto;');

    const sidebarCss = readStudioCss('./appSidebar.css');
    expect(sidebarCss).toContain('.om-app-stage-body > :is(.om-stage-top-right-bar, .om-app-collapsed-bar[data-variant=\'bar\']:not([data-under-top-nav=\'true\'])) {');
    expect(sidebarCss).not.toContain('.om-stage-top-right-bar:has(> [data-media-tabs]:not(:empty))');
    const scrollTimelineBlock = sidebarCss.match(
      /@supports \(timeline-scope: --stage-scroll\) and \(animation-timeline: scroll\(\)\)\s*\{([\s\S]*?)animation: stage-header-glass/,
    );
    expect(scrollTimelineBlock?.[1]).toContain('.om-explore,');
    expect(scrollTimelineBlock?.[1]).not.toContain('.om-explore:not(.om-ads-framer-hub');
  });
});
