import type { CreativePage } from '../motion/exploreTracking';
import type { SettingsSection, WorkspacePage } from '../motion/workspacePageRouting';
import type { V2Page, V2PageScene, V2Studio, V2WorkType } from '../../../tracking/v2/enums.ts';
import { normalizeStudio, normalizeWorkType, sanitizeV2EntityId } from '../../../tracking/v2/contract.ts';

export type WorkspaceRouteId =
  | 'templates'
  | 'not-found'
  | 'explore'
  | 'agent'
  | 'mcp'
  | 'brand-kit'
  | 'settings'
  | 'model-overview'
  | 'model-hub'
  | 'studio'
  | 'motion'
  | 'cinema'
  | 'design'
  | 'scenarios'
  | 'scenario'
  | 'game'
  | 'skills'
  | 'plugins'
  | 'assets'
  | 'editor';

export type WorkspaceRouteMatchContext = {
  templatesPage: boolean;
  standaloneMcp: boolean;
  pathname?: string;
  redirecting?: boolean;
};

export interface WorkspaceRouteRedirectFlags {
  readonly modelProvidersEnabled: boolean;
  readonly localAgentsEnabled: boolean;
  readonly cloudDiskless: boolean;
  readonly brandKitEnabled: boolean;
  readonly designStudioEnabled: boolean;
  readonly workflowsEnabled: boolean;
  readonly gameStudioEnabled: boolean;
  /** True when a dynamic `/create/:scene` path awaits catalog hydration before settling. */
  readonly pendingCreateSceneUnsettled?: boolean;
}

export type WorkspaceRouteRedirectTarget =
  | { readonly kind: 'settings'; readonly section: SettingsSection }
  | { readonly kind: 'explore' }
  | { readonly kind: 'pending' };

/**
 * Pure cross-route feature-gate redirect resolver shared by `WorkspaceFrame` and
 * `resolveV2PageArrival()`. In-page query cleanup (such as `/sound?tab=sfx`) stays
 * separate because the user remains on the same route.
 */
export function resolveWorkspaceRouteRedirect(
  page: WorkspacePage,
  flags: WorkspaceRouteRedirectFlags,
): WorkspaceRouteRedirectTarget | null {
  if (flags.pendingCreateSceneUnsettled) {
    return { kind: 'pending' };
  }
  if (
    (page.settings === 'providers' && !flags.modelProvidersEnabled)
    || (page.settings === 'local' && !flags.localAgentsEnabled)
    || (page.settings === 'privacy' && flags.cloudDiskless)
  ) {
    const fallbackSection: SettingsSection =
      page.settings === 'privacy' ? 'general' : flags.modelProvidersEnabled ? 'providers' : 'models';
    return { kind: 'settings', section: fallbackSection };
  }
  if (
    (page.settings === 'brand-kit' && !flags.brandKitEnabled)
    || (page.designScene && !flags.designStudioEnabled)
    || ((page.scenarioHub || page.scenario || page.specialty?.id === 'ads' || page.studio?.studio.id === 'ads') && !flags.workflowsEnabled)
    || ((page.specialty?.id === 'game' || page.studio?.studio.id === 'game' || page.modelHub === 'fable-5-2') && !flags.gameStudioEnabled)
  ) {
    return { kind: 'explore' };
  }
  return null;
}

export type WorkspaceRouteDefinition = {
  id: WorkspaceRouteId;
  /** Keep mounted once visited (hidden + inert while inactive) so edits/scroll persist. */
  keepAlive: boolean;
  /**
   * Wrap hidden KeepAlive subtrees in React 19.2 `<Activity mode="hidden">` so
   * observers, timers, media decoders, and low-priority updates suspend while offscreen.
   * Keep `false` on routes that run background SSE streams or in-flight uploads (`agent`, `assets`).
   */
  suspendWhenHidden?: boolean;
  /** Standalone surfaces do not require a local native project session to render. */
  standalone: boolean;
  trackingPage: CreativePage;
  matches: (page: WorkspacePage, context: WorkspaceRouteMatchContext) => boolean;
};

/**
 * Declarative workspace route table ordered by match precedence.
 * Phase 2 keeps existing query-driven URLs intact while decoupling route metadata
 * and lazy surface ownership from WorkspaceFrame.
 */
export const workspaceRouteRegistry: readonly WorkspaceRouteDefinition[] = [
  {
    id: 'templates',
    keepAlive: false,
    standalone: true,
    trackingPage: 'studio',
    matches: (_page, { templatesPage }) => templatesPage,
  },
  {
    id: 'not-found',
    keepAlive: false,
    standalone: true,
    trackingPage: 'explore',
    matches: page => page.notFound,
  },
  {
    id: 'explore',
    keepAlive: true,
    suspendWhenHidden: true,
    standalone: true,
    trackingPage: 'explore',
    matches: page => page.explore,
  },
  {
    id: 'agent',
    keepAlive: true,
    standalone: true,
    trackingPage: 'creative_studio',
    matches: page => page.superAgent,
  },
  {
    id: 'mcp',
    keepAlive: false,
    standalone: true,
    trackingPage: 'mcp',
    matches: (_page, { standaloneMcp }) => standaloneMcp,
  },
  {
    id: 'brand-kit',
    keepAlive: false,
    standalone: true,
    trackingPage: 'brand_kit',
    matches: page => page.settings === 'brand-kit',
  },
  {
    id: 'settings',
    keepAlive: false,
    standalone: true,
    trackingPage: 'settings',
    matches: page => Boolean(page.settings),
  },
  {
    id: 'model-overview',
    keepAlive: false,
    standalone: true,
    trackingPage: 'model_overview',
    matches: page => Boolean(page.modelOverview),
  },
  {
    id: 'model-hub',
    keepAlive: false,
    standalone: true,
    trackingPage: 'model_hub',
    matches: page => Boolean(page.modelHub),
  },
  {
    id: 'studio',
    keepAlive: false,
    standalone: true,
    trackingPage: 'creative_studio',
    matches: page => Boolean(page.studio),
  },
  {
    id: 'motion',
    keepAlive: false,
    standalone: true,
    trackingPage: 'creative_studio',
    matches: page => page.motion,
  },
  {
    id: 'cinema',
    keepAlive: false,
    standalone: true,
    trackingPage: 'creative_studio',
    matches: page => Boolean(page.cinemaLanding),
  },
  {
    id: 'design',
    keepAlive: false,
    standalone: true,
    trackingPage: 'creative_studio',
    matches: page => Boolean(page.designScene),
  },
  {
    id: 'scenarios',
    keepAlive: false,
    standalone: true,
    trackingPage: 'creative_studio',
    matches: page => page.scenarioHub,
  },
  {
    id: 'scenario',
    keepAlive: false,
    standalone: true,
    trackingPage: 'creative_studio',
    matches: page => Boolean(page.scenario),
  },
  {
    id: 'game',
    keepAlive: false,
    standalone: true,
    trackingPage: 'skills',
    matches: page => page.specialty?.id === 'game' && !page.skills,
  },
  {
    id: 'skills',
    keepAlive: false,
    standalone: true,
    trackingPage: 'skills',
    matches: page => page.skills || Boolean(page.specialty),
  },
  {
    id: 'plugins',
    keepAlive: false,
    standalone: true,
    trackingPage: 'skills',
    matches: page => page.plugins,
  },
  {
    id: 'assets',
    keepAlive: true,
    standalone: true,
    trackingPage: 'assets',
    matches: page => page.assets,
  },
  {
    id: 'editor',
    keepAlive: true,
    standalone: false,
    trackingPage: 'studio',
    matches: () => true,
  },
];

export function getRouteDefinition(id: WorkspaceRouteId): WorkspaceRouteDefinition {
  const found = workspaceRouteRegistry.find(route => route.id === id);
  if (!found) throw new Error(`Unknown workspace route id: ${id}`);
  return found;
}

export const KEEP_ALIVE_ROUTE_IDS: readonly WorkspaceRouteId[] = workspaceRouteRegistry
  .filter(route => route.keepAlive)
  .map(route => route.id);

export function isKeepAliveRoute(id: WorkspaceRouteId): boolean {
  return getRouteDefinition(id).keepAlive;
}

export function shouldSuspendHiddenKeepAliveRoute(id: WorkspaceRouteId): boolean {
  const definition = getRouteDefinition(id);
  return definition.keepAlive && Boolean(definition.suspendWhenHidden);
}

export function resolveActiveWorkspaceRoute(
  page: WorkspacePage,
  context: WorkspaceRouteMatchContext,
): WorkspaceRouteDefinition {
  return workspaceRouteRegistry.find(route => route.matches(page, context))
    ?? workspaceRouteRegistry[workspaceRouteRegistry.length - 1]!;
}

export function resolveNavTrackingPage(
  page: WorkspacePage,
  context: WorkspaceRouteMatchContext,
): CreativePage {
  return resolveActiveWorkspaceRoute(page, context).trackingPage;
}

export function isWorkspacePageOpen(page: WorkspacePage, templatesPage: boolean): boolean {
  return templatesPage
    || page.superAgent
    || page.notFound
    || page.motion
    || Boolean(page.cinemaLanding)
    || Boolean(page.designScene)
    || Boolean(page.modelOverview)
    || Boolean(page.modelHub)
    || Boolean(page.specialty)
    || page.explore
    || page.scenarioHub
    || Boolean(page.scenario)
    || page.assets
    || page.skills
    || page.plugins
    || Boolean(page.studio);
}

/** Count arrivals to template and discovery pages. Media forms report their own scene views. */
export function resolveRouteArrival(page: WorkspacePage, templatesPage: boolean): string | null {
  if (templatesPage) return null;
  if (page.explore) return 'explore';
  if (page.motion) return 'motion';
  if (page.designScene && page.designScene !== 'projects' && !page.designProject) return 'design';
  if (page.cinemaLanding) return 'cinema';
  if (page.modelOverview) return 'model:' + page.modelOverview;
  // Surfaces that previously reported no arrival at all. Each key changes only when the user reaches a
  // different surface, so in-page state (an opened game, a chat, a workflow step) never repeats the view.
  if (page.superAgent && !page.settings) return 'agent';
  if (page.scenarioHub) return 'workflows';
  if (page.scenario) return 'workflow:' + page.scenario;
  if (page.specialty?.id === 'game' && !page.skills) return 'game';
  if (page.designProject) return 'design:project';
  if (page.designScene === 'projects') return 'design:projects';
  return null;
}

/** The creative-studio dimensions reported for an arrival key returned by `resolveRouteArrival`. */
export function routeArrivalTarget(view: string, page: WorkspacePage): { studio?: string; scene?: string; landing?: boolean } {
  if (view === 'motion' || view === 'design' || view === 'cinema') return { studio: view, landing: true };
  if (view === 'agent') return { studio: 'super-agent', ...(page.superAgentMode ? { scene: page.superAgentMode } : {}) };
  if (view === 'workflows') return { studio: 'workflows', landing: true };
  if (view.startsWith('workflow:')) return { studio: 'workflows', scene: view.slice('workflow:'.length) };
  if (view === 'game') return { studio: 'game', landing: true };
  if (view === 'design:projects') return { studio: 'design', scene: 'projects' };
  if (view === 'design:project') return { studio: 'design', scene: 'project-editor' };
  return {};
}

export interface V2RouteArrivalDescriptor {
  readonly arrivalKey: string;
  readonly page: V2Page;
  readonly scene?: V2PageScene;
  readonly studio: V2Studio;
  readonly workType: V2WorkType;
  readonly workId?: string;
  readonly templateId?: string;
}

/**
 * Maps any legacy `CreativePage` identifier to the closed Tracking v2 `V2Page` enum.
 *
 * @deprecated Prefer `useV2RouteContext()` or `resolveV2PageArrival()` for runtime callers.
 * Retained as a fallback for isolated component tests and legacy call sites.
 */
export function mapCreativePageToV2Page(creativePage: string | undefined): V2Page {
  switch (creativePage) {
    case 'explore':
    case 'skills':
    case 'model_overview':
    case 'model_hub':
      return 'explore';
    case 'studio':
    case 'creative_studio':
      return 'studio';
    case 'assets':
    case 'projects':
      return 'home';
    case 'settings':
    case 'mcp':
    case 'brand_kit':
      return 'settings';
    case 'pricing':
      return 'pricing';
    case 'account':
      return 'account';
    default:
      return 'explore';
  }
}

/**
 * Centralized route-arrival resolver for OpenDesign Tracking v2 `page_viewed`.
 *
 * Section 7.1 anti-duplication rule:
 * - `page_viewed` is emitted ONLY on top-level route arrivals resolved here.
 * - Changing in-page tabs, filters (`community`, `medium`, `soundTab`, settings tabs)
 *   or opening embedded sub-views MUST keep `arrivalKey` stable so no duplicate `page_viewed` fires.
 */
export function resolveV2PageArrival(
  page: WorkspacePage,
  context: WorkspaceRouteMatchContext,
  projectId?: string,
): V2RouteArrivalDescriptor | null {
  if (page.notFound || context.redirecting) return null;

  // Template detail route (both `/templates?template=<id>` and standalone `?template=<id>` URLs)
  if (page.template) {
    const templateId = sanitizeV2EntityId(page.template);
    if (templateId) {
      return {
        arrivalKey: `template_detail:${templateId}`,
        page: 'template_detail',
        scene: 'templates',
        studio: 'motion',
        workType: 'motion',
        templateId,
      };
    }
  }

  const route = resolveActiveWorkspaceRoute(page, context);
  switch (route.id) {
    case 'explore':
      if (/(?:^|\/)explore\/community(?:\/|$)/.test(context.pathname ?? '')) {
        return {
          arrivalKey: 'explore:community',
          page: 'explore',
          scene: 'community',
          studio: 'none',
          workType: 'none',
        };
      }
      return {
        arrivalKey: 'explore',
        page: 'explore',
        scene: 'gallery',
        studio: 'none',
        workType: 'none',
      };
    case 'templates':
      return {
        arrivalKey: 'explore:templates',
        page: 'explore',
        scene: 'templates',
        studio: 'motion',
        workType: 'motion',
      };
    case 'agent': {
      const agentGameWorkId = sanitizeV2EntityId(page.gameId);
      if (agentGameWorkId) {
        return {
          arrivalKey: `work_detail:game:${agentGameWorkId}`,
          page: 'work_detail',
          scene: 'game',
          studio: 'game',
          workType: 'game',
          workId: agentGameWorkId,
        };
      }
      let scene: V2PageScene;
      let workType: V2WorkType;
      switch (page.superAgentMode) {
        case 'game':
          scene = 'game';
          workType = 'game';
          break;
        case 'design':
          scene = 'design';
          workType = 'design';
          break;
        case 'motion':
        case 'media':
          scene = 'video';
          workType = 'motion';
          break;
        case 'website':
          scene = 'website';
          workType = 'website';
          break;
        case 'deck':
          scene = 'deck';
          workType = 'ppt';
          break;
        case 'image':
          scene = 'image';
          workType = 'none';
          break;
        case 'audio':
          scene = 'audio';
          workType = 'none';
          break;
        case 'document':
          scene = 'document';
          workType = 'none';
          break;
        case 'coding':
          scene = 'coding';
          workType = 'none';
          break;
        case 'research':
          scene = 'research';
          workType = 'none';
          break;
        case 'visualization':
          scene = 'visualization';
          workType = 'none';
          break;
        default:
          scene = page.superAgentChat ? 'agent' : 'composer';
          workType = 'none';
          break;
      }
      if (page.superAgentChat) {
        return {
          arrivalKey: `chat:${page.superAgentChat}`,
          page: 'chat',
          scene,
          studio: 'super_agent',
          workType,
        };
      }
      return {
        arrivalKey: page.superAgentMode ? `home:agent:${page.superAgentMode}` : 'home:agent',
        page: 'home',
        scene,
        studio: 'super_agent',
        workType,
      };
    }
    case 'game': {
      const gameWorkId = sanitizeV2EntityId(page.gameId);
      if (gameWorkId) {
        return {
          arrivalKey: `work_detail:game:${gameWorkId}`,
          page: 'work_detail',
          scene: 'game',
          studio: 'game',
          workType: 'game',
          workId: gameWorkId,
        };
      }
      if (page.gameNews) {
        return {
          arrivalKey: 'studio:game:community',
          page: 'studio',
          scene: 'community',
          studio: 'game',
          workType: 'game',
        };
      }
      if (page.gameTemplates) {
        return {
          arrivalKey: 'studio:game:templates',
          page: 'studio',
          scene: 'templates',
          studio: 'game',
          workType: 'game',
        };
      }
      return {
        arrivalKey: 'studio:game',
        page: 'studio',
        scene: 'game',
        studio: 'game',
        workType: 'game',
      };
    }
    case 'motion':
      return {
        arrivalKey: 'studio:motion',
        page: 'studio',
        scene: 'video',
        studio: 'motion',
        workType: 'motion',
      };
    case 'design': {
      const designWorkId = sanitizeV2EntityId(page.designProject);
      if (designWorkId) {
        return {
          arrivalKey: `work_detail:design:${designWorkId}`,
          page: 'work_detail',
          scene: 'design',
          studio: 'design',
          workType: 'design',
          workId: designWorkId,
        };
      }
      return {
        arrivalKey: 'studio:design',
        page: 'studio',
        scene: 'design',
        studio: 'design',
        workType: 'design',
      };
    }
    case 'studio': {
      const rawId = page.studio?.studio.id;
      const modality = page.studio?.scene.modality;
      if (rawId === 'design' || modality === 'image') {
        return {
          arrivalKey: 'studio:image',
          page: 'studio',
          scene: 'image',
          studio: 'design',
          workType: 'design',
        };
      }
      if (rawId === 'cinema' || modality === 'video') {
        return {
          arrivalKey: 'studio:cinema',
          page: 'studio',
          scene: 'video',
          studio: 'motion',
          workType: 'motion',
        };
      }
      if (rawId === 'sound' || modality === 'audio') {
        return {
          arrivalKey: 'studio:sound',
          page: 'studio',
          scene: 'audio',
          studio: 'motion',
          workType: 'other',
        };
      }
      const studio = normalizeStudio(rawId);
      const workType = normalizeWorkType(rawId);
      const scene: V2PageScene =
        studio === 'game' ? 'game' : studio === 'design' ? 'design' : 'video';
      return {
        arrivalKey: `studio:${rawId ?? 'generic'}`,
        page: 'studio',
        scene,
        studio,
        workType,
      };
    }
    case 'cinema':
      return {
        arrivalKey: 'studio:cinema',
        page: 'studio',
        scene: 'video',
        studio: 'motion',
        workType: 'motion',
      };
    case 'scenarios':
    case 'scenario':
      return {
        arrivalKey: page.scenario ? `studio:scenario:${page.scenario}` : 'studio:scenarios',
        page: 'studio',
        scene: 'workflows',
        studio: 'motion',
        workType: 'motion',
      };
    case 'skills':
      return {
        arrivalKey: 'explore:skills',
        page: 'explore',
        scene: 'skills',
        studio: 'none',
        workType: 'none',
      };
    case 'model-overview':
    case 'model-hub':
      return {
        arrivalKey: `explore:${route.id}:${page.modelOverview ?? page.modelHub ?? ''}`,
        page: 'explore',
        scene: route.id === 'model-hub' ? 'model_hub' : 'overview',
        studio: 'none',
        workType: 'none',
      };
    case 'assets': {
      const assetWorkId = sanitizeV2EntityId(page.assetId);
      if (assetWorkId) {
        return {
          arrivalKey: `work_detail:asset:${assetWorkId}`,
          page: 'work_detail',
          scene: 'my_works',
          studio: 'none',
          workType: 'none',
          workId: assetWorkId,
        };
      }
      return {
        arrivalKey: 'home:my_works',
        page: 'home',
        scene: 'my_works',
        studio: 'none',
        workType: 'none',
      };
    }
    case 'mcp':
      return {
        arrivalKey: 'settings:mcp',
        page: 'settings',
        scene: 'mcp',
        studio: 'none',
        workType: 'none',
      };
    case 'brand-kit':
      return {
        arrivalKey: 'settings:brand_kit',
        page: 'settings',
        scene: 'design',
        studio: 'design',
        workType: 'design',
      };
    case 'settings':
      if (page.settings === 'account' || page.settings === 'subscription') {
        return {
          arrivalKey: 'account',
          page: 'account',
          studio: 'none',
          workType: 'none',
        };
      }
      return {
        arrivalKey: 'settings',
        page: 'settings',
        studio: 'none',
        workType: 'none',
      };
    case 'editor':
      return {
        arrivalKey: `studio:editor:${projectId ?? 'default'}`,
        page: 'studio',
        scene: 'video',
        studio: 'motion',
        workType: 'motion',
        ...(projectId ? { workId: projectId } : {}),
      };
    default:
      return null;
  }
}
