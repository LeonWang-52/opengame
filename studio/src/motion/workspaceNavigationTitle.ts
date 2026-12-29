import type { Translate } from '../i18n/I18n';
import type { WorkspacePage } from './workspacePageRouting';

export function workspaceNavigationTitle(
  navPage: WorkspacePage,
  navSettings: WorkspacePage['settings'],
  navTemplatesPage: boolean,
  navCurrentPage: string | null,
  navEditorActive: boolean,
  t: Translate,
) {
  if (navSettings === 'brand-kit') return t('Library');
  if (navSettings) return t('Settings');
  if (navPage.assets && !navSettings && !navTemplatesPage) return t('Library');
  if (navPage.modelHub) return t('Model Hub');
  if (navPage.modelOverview) return t('Models');
  if (navCurrentPage === 'html-community') return navPage.workspaceRail ? t('OpenDesign Community') : t('HTML Hub', undefined, 'home nav');
  if (navCurrentPage === 'profile') return t('My Profile');
  if (navCurrentPage === 'explore') return t('Explore');
  if (navCurrentPage === 'mcp') return 'MCP';
  if (navCurrentPage === 'plugins') return t('Plugins');
  if (navPage.scenarioEntry === 'design') return t('Design Studio');
  if (navPage.scenario || navPage.scenarioHub) return t('Marketing Studio');
  if (navPage.specialty) return t(navPage.specialty.title);
  if (navPage.motion || navEditorActive) return t('Motion Studio');
  if (navPage.designScene) return t('Design Studio');
  if (navPage.shortDrama) return t('Short Drama Studio');
  if (navPage.cinemaLanding) return t('Cinema Studio');
  if (navPage.studio) {
    const modality = navPage.studio.scene.modality;
    return t(modality === 'image' ? 'Image' : modality === 'video' ? 'Video' : 'Audio');
  }
  if (navCurrentPage === 'agent') {
    if (navPage.superAgentChat) return undefined;
    if (navPage.superAgentMode === 'game') return t('Game Studio');
    if (navPage.superAgentMode === 'motion') return t('Motion Studio');
    if (navPage.superAgentMode === 'design') return t('Design Studio');
    return null;
  }
  return undefined;
}
