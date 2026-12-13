import { readFile } from 'node:fs/promises';
import { isShortFormTemplate, matchesTemplateCategory, type GalleryTemplate } from '../../shared/catalog.ts';
import {
  buildDesignSystemMcpDetail,
  buildDesignTemplateMcpDetail,
  designCatalog,
} from '../../shared/design-catalog.ts';
import { normalizeDesignScenario } from '../../shared/design-project.ts';
import { rankSearchResults } from '../../shared/fuzzy-search.ts';
import type { GameCard } from '../../shared/game-contract.ts';
import { gameTemplateEvidenceView, lookupCommunityShowcaseDetail } from '../../shared/community-games.ts';
import { searchGameTemplateCards } from '../../shared/game-template-search.ts';
import { getStudioSpec } from '../../shared/registries/studio-registry.ts';
import { isGameAssetCatalogKind } from '../../shared/registries/types.ts';
import { loadPrismGameAssets, type PrismGameAssetItem } from '../../shared/prism-game-assets.ts';
import { runtimeEnv } from '../../shared/runtime-env.ts';
import { describeGameRuntimeKitReference, listGameRuntimeKits } from '../../shared/game-runtime-kit.ts';
import { assertProjectWriteMetaFieldScope } from '../../shared/opendesign-kernel-tools.ts';
import { ToolInputError } from '../../shared/tool-input-error.ts';
import type { AuthContext, PatScope } from '../contracts/auth.ts';
import { CloudError } from '../contracts/errors.ts';
import { BuiltinTemplateGameSource, createGameTemplateRootResolver } from '../services/game-play-service.ts';
import type { McpDomainPorts } from './tool-dispatcher.ts';

type Args = Record<string, unknown>;

const CONTROL_PARAM_KEYS = ['action', 'subAction', 'command', 'operation'] as const;
const MOTION_PROJECT_TYPES = new Set(['natural_language', 'template', 'reference_video']);
const MOTION_EXPORT_SUB_ACTIONS = new Set(['request', 'record_review', 'cancel']);
const MOTION_WORK_ROUND_SUB_ACTIONS = new Set(['begin', 'complete_generation', 'record_display', 'record_review', 'open']);

const CLOUD_GAME_SKILLS = Object.freeze([
  {
    id: 'game',
    kind: 'skill' as const,
    studio: 'game' as const,
    title: 'OpenDesign Game Production',
    description: 'Single-player 2D, 3D, and 9:16 browser game design, implementation, self-testing, and verification.',
  },
  {
    id: 'opendesign',
    kind: 'skill' as const,
    studio: 'game' as const,
    title: 'OpenDesign',
    description: 'Unified OpenDesign Kernel v2 interface across Game, Design, and Motion studios.',
  },
]);

// For sessions without a Prism skill package, serve the same game documents on demand.
async function gameSkillDetail(skill: (typeof CLOUD_GAME_SKILLS)[number], referencePath?: string) {
  if (skill.id !== 'game') return { studio: 'game', skill };
  if (referencePath === 'kits' || referencePath === 'kits/') {
    return {
      studio: 'game',
      skill,
      referencePath,
      runtimeKits: listGameRuntimeKits(),
      installHint: 'Install runtime kits server-side via create(runtimeKits=[...]) or opendesign_asset_write(action="acquire_catalog", catalogId="game-kit:<id>", params={ projectId }). Raw source code is not returned through catalog.',
    };
  }
  if (referencePath?.startsWith('kits/')) {
    const runtimeKit = describeGameRuntimeKitReference(referencePath);
    return {
      studio: 'game',
      skill,
      referencePath,
      runtimeKit,
      installHint: runtimeKit.installHint,
    };
  }
  const file = referencePath ?? 'SKILL.md';
  if (file !== 'SKILL.md' && !/^references\/[a-z0-9-]+\.md$/.test(file)) {
    throw new ToolInputError('Expected a game skill Markdown reference.', 'referencePath', 'invalid_format');
  }
  const url = new URL(`../../skills-v2/game/${file}`, import.meta.url);
  try {
    const content = await readFile(url, 'utf8');
    return { studio: 'game', skill, ...(referencePath ? { referencePath } : {}), content };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    throw new CloudError('NOT_FOUND', `Game skill file '${file}' not found`, { status: 404, applied: false });
  }
}

let sharedGameTemplates: BuiltinTemplateGameSource | undefined;

function getStatelessGameTemplateSource(): BuiltinTemplateGameSource {
  return (sharedGameTemplates ??= new BuiltinTemplateGameSource({
    resolveTemplatesRoot: createGameTemplateRootResolver(),
    cacheDir: null,
  }));
}

function isPlainRecord(value: unknown): value is Args {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function sliceCatalogItems<T>(
  items: readonly T[],
  limit?: number,
  cursor?: string,
): { items: T[]; total: number; nextCursor: string | null } {
  const start = typeof cursor === 'string' && /^\d+$/.test(cursor) ? Number(cursor) : 0;
  const safeLimit = typeof limit === 'number' && Number.isFinite(limit) ? Math.max(1, Math.min(200, Math.floor(limit))) : undefined;
  const sliced = safeLimit !== undefined ? items.slice(start, start + safeLimit) : items.slice(start);
  const nextCursor = safeLimit !== undefined && start + safeLimit < items.length ? String(start + safeLimit) : null;
  return {
    items: [...sliced],
    total: items.length,
    nextCursor,
  };
}

function matchesQuery(fields: ReadonlyArray<string | undefined>, query?: string): boolean {
  if (!query || !query.trim()) return true;
  const needle = query.trim().toLowerCase();
  return fields.some(field => typeof field === 'string' && field.toLowerCase().includes(needle));
}

function adaptMotionCatalogHintsForKernelV2(record: Args): Args {
  const out: Args = { ...record };
  if (typeof out.nextStep === 'string') {
    out.nextStep = out.nextStep.replace(
      /\bopenmotion_create_project\s+with\s+projectType=natural_language\b/g,
      'opendesign_project_write(studio="motion", action="create", projectType="natural_language")',
    );
  }
  if (typeof out.instructions === 'string') {
    out.instructions = out.instructions.replace(
      /\bopenmotion_create_project\s+with\s+projectType=template\b/g,
      'opendesign_project_write with studio="motion", action="create", projectType="template"',
    );
  }
  return out;
}

function readSafeDesignTemplateDetail(
  id: string,
  referencePath?: string,
  hintStyle: 'kernel' | 'phase1' = 'kernel',
): Args | null {
  const lookup = buildDesignTemplateMcpDetail(designCatalog(), id, referencePath, { hintStyle });
  if (lookup.kind === 'not_found') return null;
  if (lookup.kind === 'reference_not_found') {
    throw new CloudError('NOT_FOUND', `Design template file '${id}/${lookup.referencePath}' not found`, {
      status: 404,
      applied: false,
    });
  }
  return lookup.payload;
}

function readSafeDesignSystemDetail(
  id: string,
  referencePath?: string,
  hintStyle: 'kernel' | 'phase1' = 'kernel',
): Args | null {
  const lookup = buildDesignSystemMcpDetail(designCatalog(), id, referencePath, { hintStyle });
  if (lookup.kind === 'not_found') return null;
  if (lookup.kind === 'reference_not_found') {
    throw new CloudError('NOT_FOUND', `Design system file '${id}/${lookup.referencePath}' not found`, {
      status: 404,
      applied: false,
    });
  }
  return lookup.payload;
}

/**
 * Read-only Design Studio catalog handler for legacy external `openmotion_design_catalog` callers.
 * Serves bundled `library/design` scenarios, templates, skills/styles, design systems, and craft docs
 * directly from memory/read-only bundle without requiring `APP_DATA_DIR` or a writable disk.
 */
export async function handleDesignCatalog(args: Args): Promise<Args> {
  const catalog = designCatalog();
  const action = String(args.action ?? 'list_scenarios');
  const id = typeof args.id === 'string' && args.id.trim() ? args.id.trim() : undefined;
  const rawScenario = typeof args.scenario === 'string' && args.scenario.trim() ? args.scenario.trim() : undefined;
  const scenario = rawScenario ? (normalizeDesignScenario(rawScenario) ?? rawScenario) : undefined;
  const category = typeof args.category === 'string' && args.category.trim() ? args.category.trim() : undefined;
  const q = typeof args.q === 'string' ? args.q : typeof args.query === 'string' ? args.query : undefined;
  const limit = typeof args.limit === 'number' ? args.limit : undefined;
  const cursor = typeof args.cursor === 'string' ? args.cursor : undefined;
  const referencePath = typeof args.referencePath === 'string' && args.referencePath.trim() ? args.referencePath.trim() : undefined;

  switch (action) {
    case 'list_scenarios':
      return { scenarios: catalog.scenarios() };

    case 'list_templates': {
      const all = catalog.templates({ scenario, q, limit: 200 });
      const page = catalog.templates({ scenario, q, limit, cursor });
      return {
        items: page.items,
        total: all.items.length,
        nextCursor: page.nextCursor,
      };
    }

    case 'get_template': {
      if (!id) throw new ToolInputError('id is required for get_template.', 'id', 'missing');
      const detail = readSafeDesignTemplateDetail(id, referencePath, 'phase1');
      if (!detail) {
        throw new CloudError('NOT_FOUND', `Design template '${id}' not found`, { status: 404, applied: false });
      }
      return detail;
    }

    case 'list_skills': {
      const skills = catalog.skills({ scenario, q });
      const page = sliceCatalogItems(skills, limit, cursor);
      return {
        skills: page.items,
        total: page.total,
        nextCursor: page.nextCursor,
      };
    }

    case 'get_skill': {
      if (!id) throw new ToolInputError('id is required for get_skill.', 'id', 'missing');
      if (referencePath) {
        const content = catalog.skillReference(id, referencePath);
        if (content === null) {
          throw new CloudError('NOT_FOUND', `Design skill reference '${id}/${referencePath}' not found`, {
            status: 404,
            applied: false,
          });
        }
        return { id, referencePath, content };
      }
      const skill = catalog.skill(id);
      if (!skill) {
        throw new CloudError('NOT_FOUND', `Design skill '${id}' not found`, { status: 404, applied: false });
      }
      return { skill };
    }

    case 'list_design_systems': {
      const systems = catalog.systems({ q, category });
      const page = sliceCatalogItems(systems, limit, cursor);
      return {
        systems: page.items,
        total: page.total,
        nextCursor: page.nextCursor,
      };
    }

    case 'get_design_system': {
      if (!id) throw new ToolInputError('id is required for get_design_system.', 'id', 'missing');
      const detail = readSafeDesignSystemDetail(id, referencePath, 'phase1');
      if (!detail) {
        throw new CloudError('NOT_FOUND', `Design system '${id}' not found`, { status: 404, applied: false });
      }
      return detail;
    }

    case 'get_craft': {
      if (!id) return { craft: catalog.craft() };
      const content = catalog.craftDoc(id);
      if (content === null) {
        throw new CloudError('NOT_FOUND', `Design craft guide '${id}' not found`, { status: 404, applied: false });
      }
      return { id, content };
    }

    default:
      throw new ToolInputError(`Unsupported design catalog action '${action}'.`, 'action', 'invalid_enum');
  }
}

export function normalizeCloudCatalogArgs(rawArgs: unknown): unknown {
  if (!isPlainRecord(rawArgs)) return rawArgs;
  const out: Args = { ...rawArgs };
  if (out.id === undefined) {
    if (typeof out.skillId === 'string' && out.skillId.trim()) {
      out.id = out.skillId.trim();
      delete out.skillId;
    } else if (typeof out.templateId === 'string' && out.templateId.trim()) {
      out.id = out.templateId.trim();
      delete out.templateId;
    }
  }
  if (out.query === undefined && typeof out.q === 'string') {
    out.query = out.q;
    delete out.q;
  }
  return out;
}

async function getGameTemplateCard(id: string) {
  return await getStatelessGameTemplateSource().getCard(id) ?? lookupCommunityShowcaseDetail(id);
}

async function listOrSearchMotionTemplates(
  auth: AuthContext,
  catalogPort: NonNullable<McpDomainPorts['catalog']>,
  options: { query?: string; category?: string; limit?: number; cursor?: string },
): Promise<Args> {
  const raw = await catalogPort.listTemplates(auth, {});
  const all = Array.isArray(raw.templates) ? (raw.templates as GalleryTemplate[]) : [];
  const byCategory = options.category
    ? all.filter(item => matchesTemplateCategory(item, options.category!))
    : all;
  const matched = options.query?.trim()
    ? rankSearchResults(byCategory, options.query, item => ({
        id: item.id,
        title: item.title,
        subtitle: item.subtitle,
        description: item.description,
        tags: [...(item.tags ?? []), ...(item.uses ?? []), ...(item.styles ?? [])],
        aliases: item.searchAliases,
        author: item.authorName || item.author,
        extra: [...(item.industries ?? [])],
      })).map(entry => entry.item)
    : byCategory;
  const page = sliceCatalogItems(matched, options.limit, options.cursor);
  const templates = page.items.map(item => ({
    id: item.id,
    templateId: item.id,
    title: item.title,
    subtitle: item.subtitle,
    description: item.description,
    kind: item.kind,
    tags: item.tags,
    ...(item.duration !== undefined ? { duration: item.duration } : {}),
    ...(isShortFormTemplate(item) ? { shortForm: true } : {}),
    ...(item.author ? { author: item.author } : {}),
    ...(item.posterUrl ? { posterUrl: item.posterUrl } : {}),
    ...(item.previewUrl ? { previewUrl: item.previewUrl } : {}),
    ...(item.hasHtmlProject !== undefined ? { hasHtmlProject: item.hasHtmlProject } : {}),
  }));
  return {
    kind: 'templates',
    studio: 'motion',
    total: page.total,
    catalogTotal: all.length,
    ...(typeof raw.catalogVersion === 'string' ? { catalogVersion: raw.catalogVersion } : {}),
    ...(typeof raw.source === 'string' ? { source: raw.source } : {}),
    templates,
    nextCursor: page.nextCursor,
  };
}

async function listOrSearchMotionSkills(
  auth: AuthContext,
  catalogPort: NonNullable<McpDomainPorts['catalog']>,
  options: { query?: string; limit?: number; cursor?: string },
): Promise<Args> {
  const raw = await catalogPort.listSkills(auth, {});
  const all = Array.isArray(raw.skills)
    ? (raw.skills as Array<{ id: string; title?: string; description?: string; tags?: string[]; [key: string]: unknown }>)
    : [];
  const matched = options.query?.trim()
    ? rankSearchResults(all, options.query, item => ({
        id: item.id,
        title: item.title ?? item.id,
        description: item.description,
        tags: item.tags,
      })).map(entry => entry.item)
    : all;
  const page = sliceCatalogItems(matched, options.limit, options.cursor);
  return {
    kind: 'skills',
    studio: 'motion',
    ...(typeof raw.source === 'string' ? { source: raw.source } : {}),
    ...(typeof raw.skillVersion === 'string' ? { skillVersion: raw.skillVersion } : {}),
    total: page.total,
    skills: page.items,
    nextCursor: page.nextCursor,
  };
}

/**
 * Unified Kernel v2 `opendesign_catalog` handler for cloud deployments across `motion`, `design`, and `game`.
 */
export async function dispatchCloudCatalog(
  auth: AuthContext,
  ports: McpDomainPorts,
  args: Args,
): Promise<Args> {
  const kind = String(args.kind ?? '');
  const action = String(args.action ?? '') as 'list' | 'search' | 'get';
  const studio = typeof args.studio === 'string' ? (args.studio as 'game' | 'design' | 'motion') : undefined;
  const id = typeof args.id === 'string' && args.id.trim() ? args.id.trim() : undefined;
  const query = typeof args.query === 'string' ? args.query : undefined;
  const rawScenario = typeof args.scenario === 'string' && args.scenario.trim() ? args.scenario.trim() : undefined;
  const scenario = rawScenario ? (normalizeDesignScenario(rawScenario) ?? rawScenario) : undefined;
  const category = typeof args.category === 'string' && args.category.trim() ? args.category.trim() : undefined;
  const referencePath = typeof args.referencePath === 'string' && args.referencePath.trim() ? args.referencePath.trim() : undefined;
  const limit = typeof args.limit === 'number' ? args.limit : undefined;
  const cursor = typeof args.cursor === 'string' ? args.cursor : undefined;

  const design = designCatalog();

  if (kind === 'scenarios') {
    if (studio && studio !== 'design') {
      throw new ToolInputError(`kind="scenarios" belongs to studio="design" (got "${studio}").`, 'studio', 'invalid_combination');
    }
    const scenarios = design.scenarios();
    if (action === 'get') {
      if (!id) throw new ToolInputError('id is required for scenarios get.', 'id', 'missing');
      const scenarioId = normalizeDesignScenario(id) ?? id;
      const found = scenarios.find(item => item.id === scenarioId);
      if (!found) throw new CloudError('NOT_FOUND', `Design scenario '${id}' not found`, { status: 404, applied: false });
      return { studio: 'design', scenario: found };
    }
    const matched = query?.trim()
      ? scenarios.filter(item => matchesQuery([item.id, item.label, item.hint, item.guide], query))
      : scenarios;
    const page = sliceCatalogItems(matched, limit, cursor);
    return {
      kind: 'scenarios',
      studio: 'design',
      total: page.total,
      scenarios: page.items,
      nextCursor: page.nextCursor,
    };
  }

  if (kind === 'craft') {
    if (studio && studio !== 'design') {
      throw new ToolInputError(`kind="craft" belongs to studio="design" (got "${studio}").`, 'studio', 'invalid_combination');
    }
    if (action === 'get') {
      if (!id) throw new ToolInputError('id is required for craft get.', 'id', 'missing');
      const content = design.craftDoc(id);
      if (content === null) {
        throw new CloudError('NOT_FOUND', `Design craft guide '${id}' not found`, { status: 404, applied: false });
      }
      return { studio: 'design', id, content };
    }
    const craftList = design.craft().filter(item => matchesQuery([item.id, item.title], query));
    const page = sliceCatalogItems(craftList, limit, cursor);
    return {
      kind: 'craft',
      studio: 'design',
      total: page.total,
      craft: page.items,
      nextCursor: page.nextCursor,
    };
  }

  if (kind === 'design_systems') {
    if (studio && studio !== 'design') {
      throw new ToolInputError(`kind="design_systems" belongs to studio="design" (got "${studio}").`, 'studio', 'invalid_combination');
    }
    if (action === 'get') {
      if (!id) throw new ToolInputError('id is required for design_systems get.', 'id', 'missing');
      const detail = readSafeDesignSystemDetail(id, referencePath);
      if (!detail) {
        throw new CloudError('NOT_FOUND', `Design system '${id}' not found`, { status: 404, applied: false });
      }
      return { studio: 'design', ...detail };
    }
    const systems = design.systems({ q: query, category });
    const page = sliceCatalogItems(systems, limit, cursor);
    return {
      kind: 'design_systems',
      studio: 'design',
      total: page.total,
      systems: page.items,
      nextCursor: page.nextCursor,
    };
  }

  if (kind === 'skills') {
    if (studio === 'design') {
      if (action === 'get') {
        if (!id) throw new ToolInputError('id is required for design skill get.', 'id', 'missing');
        if (referencePath) {
          const content = design.skillReference(id, referencePath);
          if (content === null) {
            throw new CloudError('NOT_FOUND', `Design skill reference '${id}/${referencePath}' not found`, {
              status: 404,
              applied: false,
            });
          }
          return { studio: 'design', id, referencePath, content };
        }
        const skill = design.skill(id);
        if (!skill) {
          throw new CloudError('NOT_FOUND', `Design skill '${id}' not found`, { status: 404, applied: false });
        }
        return { studio: 'design', skill };
      }
      const skills = design.skills({ scenario, q: query });
      const page = sliceCatalogItems(skills, limit, cursor);
      return {
        kind: 'skills',
        studio: 'design',
        total: page.total,
        skills: page.items,
        nextCursor: page.nextCursor,
      };
    }

    if (studio === 'game') {
      if (action === 'get') {
        if (!id) throw new ToolInputError('id is required for game skill get.', 'id', 'missing');
        const found = CLOUD_GAME_SKILLS.find(item => item.id === id || (id === 'openmotion-game' && item.id === 'game'));
        if (!found) {
          throw new CloudError('NOT_FOUND', `Game skill '${id}' not found`, { status: 404, applied: false });
        }
        return gameSkillDetail(found, referencePath);
      }
      const matched = CLOUD_GAME_SKILLS.filter(item => matchesQuery([item.id, item.title, item.description], query));
      const page = sliceCatalogItems(matched, limit, cursor);
      return {
        kind: 'skills',
        studio: 'game',
        total: page.total,
        skills: page.items,
        nextCursor: page.nextCursor,
      };
    }

    if (studio === 'motion') {
      if (!ports.catalog) {
        throw new CloudError('SERVICE_UNAVAILABLE', 'Catalog service is not wired', { status: 503, applied: false });
      }
      if (action === 'get') {
        if (!id) throw new ToolInputError('id is required for motion skill get.', 'id', 'missing');
        const skill = await ports.catalog.getSkill(auth, { skillId: id });
        return { studio: 'motion', ...adaptMotionCatalogHintsForKernelV2(skill) };
      }
      return listOrSearchMotionSkills(auth, ports.catalog, { query, limit, cursor });
    }

    // studio omitted: auto-detect on get (design -> game -> motion), or aggregate on list/search.
    if (action === 'get') {
      if (!id) throw new ToolInputError('id is required for skills get.', 'id', 'missing');
      const designDetail = design.skill(id);
      if (designDetail) {
        if (referencePath) {
          const content = design.skillReference(id, referencePath);
          if (content === null) {
            throw new CloudError('NOT_FOUND', `Design skill reference '${id}/${referencePath}' not found`, {
              status: 404,
              applied: false,
            });
          }
          return { studio: 'design', id, referencePath, content };
        }
        return { studio: 'design', skill: designDetail };
      }
      const gameSkill = CLOUD_GAME_SKILLS.find(item => item.id === id);
      if (gameSkill) return gameSkillDetail(gameSkill, referencePath);
      if (!ports.catalog) {
        throw new CloudError('NOT_FOUND', `Skill '${id}' not found`, { status: 404, applied: false });
      }
      const motionSkill = await ports.catalog.getSkill(auth, { skillId: id });
      return { studio: 'motion', ...adaptMotionCatalogHintsForKernelV2(motionSkill) };
    }

    const [motionSkills, designSkills] = await Promise.all([
      ports.catalog ? listOrSearchMotionSkills(auth, ports.catalog, { query, limit, cursor }) : Promise.resolve(undefined),
      Promise.resolve(design.skills({ scenario, q: query })),
    ]);
    const designPage = sliceCatalogItems(designSkills, limit, cursor);
    const gameMatched = CLOUD_GAME_SKILLS.filter(item => matchesQuery([item.id, item.title, item.description], query));
    const gamePage = sliceCatalogItems(gameMatched, limit, cursor);
    return {
      kind: 'skills',
      ...(motionSkills ? { motion: motionSkills } : {}),
      design: designPage.items,
      designTotal: designPage.total,
      designNextCursor: designPage.nextCursor,
      game: {
        total: gamePage.total,
        skills: gamePage.items,
        nextCursor: gamePage.nextCursor,
      },
    };
  }

  if (kind === 'templates') {
    if (studio === 'design') {
      if (action === 'get') {
        if (!id) throw new ToolInputError('id is required for design template get.', 'id', 'missing');
        const detail = readSafeDesignTemplateDetail(id, referencePath);
        if (!detail) {
          throw new CloudError('NOT_FOUND', `Design template '${id}' not found`, { status: 404, applied: false });
        }
        return { studio: 'design', ...detail };
      }
      const all = design.templates({ scenario, q: query, limit: 200 });
      const page = design.templates({ scenario, q: query, limit, cursor });
      return {
        kind: 'templates',
        studio: 'design',
        total: all.items.length,
        items: page.items,
        nextCursor: page.nextCursor,
      };
    }

    if (studio === 'game') {
      if (action === 'get') {
        if (!id) throw new ToolInputError('id is required for game template get.', 'id', 'missing');
        const card = await getGameTemplateCard(id);
        if (!card) {
          throw new CloudError('NOT_FOUND', `Game template '${id}' not found`, { status: 404, applied: false });
        }
        return { studio: 'game', template: gameTemplateEvidenceView(card, args.referencePath) };
      }
      const catalog = await getStatelessGameTemplateSource().catalog();
      const { matches } = searchGameTemplateCards(catalog.games, { query, category });
      const page = sliceCatalogItems(matches, limit, cursor);
      return {
        kind: 'templates',
        studio: 'game',
        total: page.total,
        templates: page.items,
        nextCursor: page.nextCursor,
      };
    }

    if (studio === 'motion') {
      if (!ports.catalog) {
        throw new CloudError('SERVICE_UNAVAILABLE', 'Catalog service is not wired', { status: 503, applied: false });
      }
      if (action === 'get') {
        if (!id) throw new ToolInputError('id is required for motion template get.', 'id', 'missing');
        const detail = await ports.catalog.getTemplate(auth, { templateId: id });
        return { studio: 'motion', ...adaptMotionCatalogHintsForKernelV2(detail) };
      }
      return listOrSearchMotionTemplates(auth, ports.catalog, { query, category, limit, cursor });
    }

    // studio omitted: auto-detect on get (design -> game -> motion), or aggregate on list/search.
    if (action === 'get') {
      if (!id) throw new ToolInputError('id is required for templates get.', 'id', 'missing');
      const designDetail = readSafeDesignTemplateDetail(id, referencePath);
      if (designDetail) return { studio: 'design', ...designDetail };
      const gameCard = await getGameTemplateCard(id).catch(() => null);
      if (gameCard) return { studio: 'game', template: gameTemplateEvidenceView(gameCard, args.referencePath) };
      if (!ports.catalog) {
        throw new CloudError('NOT_FOUND', `Template '${id}' not found`, { status: 404, applied: false });
      }
      const motionDetail = await ports.catalog.getTemplate(auth, { templateId: id });
      return { studio: 'motion', ...adaptMotionCatalogHintsForKernelV2(motionDetail) };
    }

    const effectiveLimit = limit ?? 20;
    const [motionResult, gameCatalog] = await Promise.all([
      ports.catalog ? listOrSearchMotionTemplates(auth, ports.catalog, { query, category, limit: effectiveLimit, cursor }) : Promise.resolve(undefined),
      getStatelessGameTemplateSource().catalog().catch(() => ({ games: [] as GameCard[] })),
    ]);
    const designAll = design.templates({ scenario, q: query, limit: 200 });
    const designPage = design.templates({ scenario, q: query, limit: effectiveLimit, cursor });
    const { matches } = searchGameTemplateCards(gameCatalog.games, { query, category });
    const gamePage = sliceCatalogItems(matches, effectiveLimit, cursor);
    return {
      kind: 'templates',
      ...(motionResult ? { motion: motionResult } : {}),
      design: {
        total: designAll.items.length,
        items: designPage.items,
        nextCursor: designPage.nextCursor,
      },
      game: {
        total: gamePage.total,
        templates: gamePage.items,
        nextCursor: gamePage.nextCursor,
      },
    };
  }

  if (isGameAssetCatalogKind(kind)) {
    if (studio && studio !== 'game') {
      throw new ToolInputError(`kind="${kind}" belongs to studio="game" (got "${studio}").`, 'studio', 'invalid_combination');
    }
    if (action === 'get') {
      throw new ToolInputError(
        `kind="${kind}" supports action="list" or action="search"; use opendesign_asset_write(action="acquire_catalog", catalogId=...) to import a catalog item.`,
        'action',
        'invalid_enum',
      );
    }
    const items: Args[] = [];
    const seen = new Set<string>();
    if (kind === 'models_3d') {
      const { matchBuiltInKits } = await import('../../gateway/game-prop-catalog.ts');
      const kits = await matchBuiltInKits(query?.trim() || 'opengame-kits');
      for (const kit of kits) {
        if (seen.has(kit.id)) continue;
        seen.add(kit.id);
        items.push(kit as unknown as Args);
      }
    }
    // Merge curated Prism game asset catalog items when Prism is configured (graceful offline fallback).
    const prismConfigured = Boolean(runtimeEnv.raw('prismAssetsEnv') || runtimeEnv.raw('prismEnv'));
    if (prismConfigured && (kind !== 'models_3d' || query?.trim().toLowerCase() !== 'opengame-kits')) {
      try {
        const catalog = await loadPrismGameAssets({ locale: 'en' });
        const matchesKind = (asset: PrismGameAssetItem): boolean => {
          if (kind === 'textures') return asset.assetType === 'texture';
          if (kind === 'audio') return asset.assetType === 'audio';
          if (kind === 'models_2d') return asset.assetType === '2d' || asset.assetType === 'ui';
          return asset.assetType === '3d';
        };
        const matched = (catalog?.assets ?? []).filter(asset =>
          matchesKind(asset)
          && matchesQuery([asset.id, asset.name, asset.summary, asset.provider, ...(asset.tags ?? [])], query),
        );
        for (const asset of matched) {
          const catalogId = `cms:${asset.id}`;
          if (seen.has(catalogId)) continue;
          seen.add(catalogId);
          items.push({
            id: catalogId,
            title: asset.name,
            provider: asset.provider,
            author: asset.author,
            license: asset.license,
            sourceUrl: asset.sourceUrl,
            ...(asset.previewUrl ? { thumbnailUrl: asset.previewUrl } : {}),
            downloadable: asset.downloadable,
            kind: asset.assetType,
          });
        }
      } catch {
        // Keep built-in kits and offline catalog queries resilient when Prism is unreachable.
      }
    }
    const page = sliceCatalogItems(items, limit, cursor);
    return {
      kind,
      studio: 'game',
      total: page.total,
      models: page.items,
      items: page.items,
      nextCursor: page.nextCursor,
    };
  }

  throw new ToolInputError(`Unsupported catalog kind '${kind}'.`, 'kind', 'invalid_enum');
}

export function normalizeMotionKernelArgs(name: string, rawArgs: unknown): unknown {
  if (!isPlainRecord(rawArgs) || rawArgs.studio !== 'motion') return rawArgs;
  const out: Args = { ...rawArgs };
  const params = isPlainRecord(out.params) ? { ...out.params } : undefined;
  let paramsChanged = false;

  if (name === 'opendesign_file_write' && params) {
    for (const key of ['expectedRevision', 'expectedVersionId', 'files', 'summary'] as const) {
      if (out[key] === undefined && params[key] !== undefined) {
        out[key] = params[key];
        delete params[key];
        paramsChanged = true;
      }
    }
  } else if (name === 'opendesign_project_write' && out.action === 'restore_version' && params) {
    for (const key of ['versionId', 'expectedRevision', 'expectedVersionId'] as const) {
      if (out[key] === undefined && params[key] !== undefined) {
        out[key] = params[key];
        delete params[key];
        paramsChanged = true;
      }
    }
  }

  if (paramsChanged && params) out.params = params;
  return out;
}

function assertNoNestedIdentityOrControls(
  params: Args,
  options: { allowedControlKeys?: readonly string[]; context: string },
): Args {
  if (Object.hasOwn(params, 'id') || Object.hasOwn(params, 'projectId') || Object.hasOwn(params, 'studio')) {
    throw new ToolInputError('Pass project identity as studio and projectId at the top level.', 'params', 'invalid_combination');
  }
  const allowed = options.allowedControlKeys ?? [];
  for (const key of CONTROL_PARAM_KEYS) {
    if (params[key] !== undefined && !allowed.includes(key)) {
      throw new ToolInputError(`params.${key} is not allowed on ${options.context}.`, 'params', 'invalid_combination');
    }
  }
  const copy: Args = { ...params };
  for (const key of CONTROL_PARAM_KEYS) delete copy[key];
  return copy;
}

function resolveSubAction(
  params: Args,
  options: {
    allowedValues: ReadonlySet<string>;
    defaultValue: string;
    context: string;
  },
): { subAction: string; rest: Args } {
  const explicitSub = params.subAction;
  const explicitAction = params.action;
  if (explicitSub !== undefined && (typeof explicitSub !== 'string' || !explicitSub.trim())) {
    throw new ToolInputError(`params.subAction must be a non-empty string on ${options.context}.`, 'params', 'invalid_type');
  }
  if (explicitAction !== undefined && (typeof explicitAction !== 'string' || !explicitAction.trim())) {
    throw new ToolInputError(`params.action must be a non-empty string on ${options.context}.`, 'params', 'invalid_type');
  }
  if (explicitSub !== undefined && explicitAction !== undefined && explicitSub !== explicitAction) {
    throw new ToolInputError(`Conflicting sub-actions on ${options.context}.`, 'params', 'invalid_combination');
  }
  const subAction = (explicitSub as string | undefined) ?? (explicitAction as string | undefined) ?? options.defaultValue;
  if (!options.allowedValues.has(subAction)) {
    throw new ToolInputError(
      `Unsupported subAction "${subAction}" on ${options.context}.`,
      'params',
      'invalid_enum',
    );
  }
  const rest = assertNoNestedIdentityOrControls(params, {
    allowedControlKeys: ['subAction', 'action'],
    context: options.context,
  });
  return { subAction, rest };
}

export interface PreparedPilotMotionCall {
  readonly write: boolean;
  readonly scopes: readonly PatScope[];
  execute(auth: AuthContext, ports: McpDomainPorts, boundSessionId?: string): Promise<Args>;
}

/**
 * Validates and prepares a `studio="motion"` Kernel v2 operation for a cloud Pilot turn,
 * returning its exact read/write boundary, required scopes, and execution closure.
 */
export function preparePilotMotionOperation(name: string, input: Args): PreparedPilotMotionCall {
  const motionSpec = getStudioSpec('motion')!;
  const params = isPlainRecord(input.params) ? input.params : {};

  switch (name) {
    case 'opendesign_project_read': {
      const action = String(input.action ?? '');
      if (action === 'list') {
        if (input.projectId !== undefined) {
          throw new ToolInputError('Omit projectId when listing Motion projects.', 'projectId', 'invalid_combination');
        }
        return {
          write: false,
          scopes: ['projects:read'],
          async execute(auth, ports) {
            if (!ports.projects) {
              throw new CloudError('SERVICE_UNAVAILABLE', 'Project service is not wired', { status: 503, applied: false });
            }
            const res = await ports.projects.getProject(auth, {
              ...(input.trashed !== undefined ? { trashed: input.trashed } : {}),
              ...(typeof input.cursor === 'string' ? { cursor: input.cursor } : {}),
            });
            if (typeof input.limit === 'number' && Array.isArray(res.projects) && input.limit < res.projects.length) {
              const offset = typeof input.cursor === 'string' && /^\d+$/.test(input.cursor) ? Number(input.cursor) : 0;
              return {
                studio: 'motion',
                ...res,
                projects: res.projects.slice(0, input.limit),
                nextCursor: String(offset + input.limit),
              };
            }
            return { studio: 'motion', ...res };
          },
        };
      }

      if (typeof input.projectId !== 'string' || !input.projectId.trim()) {
        throw new ToolInputError(`projectId is required for opendesign_project_read(action="${action}").`, 'projectId', 'missing');
      }
      const projectId = input.projectId;

      if (action === 'versions') {
        return {
          write: false,
          scopes: ['projects:read'],
          async execute(auth, ports) {
            if (!ports.versions) {
              throw new CloudError('SERVICE_UNAVAILABLE', 'Version service is not wired', { status: 503, applied: false });
            }
            const res = await ports.versions.listVersions(auth, {
              projectId,
              ...(typeof input.cursor === 'string' ? { cursor: input.cursor } : {}),
            });
            return { studio: 'motion', ...res };
          },
        };
      }

      if (action === 'get') {
        return {
          write: false,
          scopes: ['projects:read'],
          async execute(auth, ports) {
            if (!ports.projects) {
              throw new CloudError('SERVICE_UNAVAILABLE', 'Project service is not wired', { status: 503, applied: false });
            }
            const res = await ports.projects.getProject(auth, {
              projectId,
              ...(typeof input.sessionId === 'string' ? { sessionId: input.sessionId } : {}),
              ...(typeof input.workId === 'string' ? { workId: input.workId } : {}),
              ...(typeof input.exportJobId === 'string' ? { exportJobId: input.exportJobId } : {}),
              ...(typeof input.expectedRevision === 'string' ? { expectedRevision: input.expectedRevision } : {}),
            });
            return 'inlineWork' in res
              ? { studio: 'motion', ...res }
              : { ...res, studio: 'motion', filePolicy: motionSpec.filePolicy };
          },
        };
      }

      throw new ToolInputError(`Unsupported project_read action "${action}" for studio="motion".`, 'action', 'invalid_enum');
    }

    case 'opendesign_file_read': {
      if (typeof input.projectId !== 'string' || !input.projectId.trim()) {
        throw new ToolInputError('projectId is required for opendesign_file_read.', 'projectId', 'missing');
      }
      const projectId = input.projectId;
      const filePath = typeof input.path === 'string' && input.path.trim() ? input.path : undefined;
      return {
        write: false,
        scopes: ['projects:read'],
        async execute(auth, ports) {
          if (!ports.projects) {
            throw new CloudError('SERVICE_UNAVAILABLE', 'Project service is not wired', { status: 503, applied: false });
          }
          if (!filePath) {
            const res = await ports.projects.getProject(auth, { projectId });
            return {
              studio: 'motion',
              projectId,
              revision: res.revision,
              currentVersionId: res.currentVersionId,
              files: Array.isArray(res.files) ? res.files : [],
            };
          }
          const res = await ports.projects.getProject(auth, {
            projectId,
            file: {
              path: filePath,
              mode: 'read',
              ...(typeof input.offset === 'number' ? { offset: input.offset } : {}),
              ...(typeof input.length === 'number' ? { length: input.length } : {}),
            },
          });
          return { studio: 'motion', ...res };
        },
      };
    }

    case 'opendesign_verify': {
      if (typeof input.projectId !== 'string' || !input.projectId.trim()) {
        throw new ToolInputError('projectId is required for opendesign_verify.', 'projectId', 'missing');
      }
      const verifier = String(input.verifier ?? '');
      if (verifier !== 'info' && verifier !== 'lint') {
        throw new ToolInputError(
          `verifier="${verifier}" is not supported for studio="motion" in cloud. Use "info" or "lint".`,
          'verifier',
          'invalid_enum',
        );
      }
      const safeParams = assertNoNestedIdentityOrControls(params, { context: 'opendesign_verify(studio="motion")' });
      const compositionPath = typeof safeParams.compositionPath === 'string' && safeParams.compositionPath.trim()
        ? safeParams.compositionPath.trim()
        : 'index.html';
      const offset = typeof safeParams.offset === 'number' ? safeParams.offset : undefined;
      const limit = typeof safeParams.limit === 'number' ? safeParams.limit : undefined;
      const projectId = input.projectId;

      return {
        write: false,
        scopes: ['projects:read'],
        async execute(auth, ports) {
          if (!ports.projects) {
            throw new CloudError('SERVICE_UNAVAILABLE', 'Project service is not wired', { status: 503, applied: false });
          }
          const inspected = await ports.projects.getProject(auth, {
            projectId,
            inspect: {
              compositionPath,
              ...(offset !== undefined ? { offset } : {}),
              ...(limit !== undefined ? { limit } : {}),
            },
          });
          return {
            studio: 'motion',
            projectId,
            verifier,
            ok: true,
            ...inspected,
          };
        },
      };
    }

    case 'opendesign_project_write': {
      const action = String(input.action ?? '');
      assertProjectWriteMetaFieldScope(input);
      const safeParams = assertNoNestedIdentityOrControls(params, {
        context: `opendesign_project_write(studio="motion", action="${action}")`,
      });

      if (action === 'set_status') {
        throw new ToolInputError('set_status is only supported for studio="game".', 'action', 'invalid_combination');
      }

      if (action === 'create') {
        if (input.projectId !== undefined) {
          throw new ToolInputError('create makes a new Motion project; do not pass projectId.', 'projectId', 'invalid_combination');
        }
        if (typeof input.requestId !== 'string' || !input.requestId.trim()) {
          throw new ToolInputError('requestId is required when creating a Motion project.', 'requestId', 'missing');
        }
        const templateId = typeof input.templateId === 'string' ? input.templateId : typeof safeParams.templateId === 'string' ? safeParams.templateId : undefined;
        const referenceVideoId = typeof input.referenceVideoId === 'string' ? input.referenceVideoId : typeof safeParams.referenceVideoId === 'string' ? safeParams.referenceVideoId : undefined;
        const referenceUrl = typeof input.referenceUrl === 'string' ? input.referenceUrl : typeof safeParams.referenceUrl === 'string' ? safeParams.referenceUrl : undefined;
        const projectType = typeof input.projectType === 'string'
          ? input.projectType
          : typeof safeParams.projectType === 'string'
            ? safeParams.projectType
            : templateId
              ? 'template'
              : referenceVideoId || referenceUrl
                ? 'reference_video'
                : 'natural_language';
        if (!MOTION_PROJECT_TYPES.has(projectType)) {
          throw new ToolInputError(`Unsupported Motion projectType "${projectType}".`, 'projectType', 'invalid_enum');
        }
        const title = typeof input.title === 'string' && input.title.trim()
          ? input.title.trim()
          : typeof safeParams.title === 'string' && safeParams.title.trim()
            ? safeParams.title.trim()
            : undefined;
        if (!title) {
          throw new ToolInputError('title is required when creating a Motion project.', 'title', 'missing');
        }
        const requirements = typeof input.requirements === 'string' && input.requirements.trim()
          ? input.requirements
          : typeof input.prompt === 'string' && input.prompt.trim()
            ? input.prompt
            : typeof safeParams.requirements === 'string' && safeParams.requirements.trim()
              ? safeParams.requirements
              : undefined;
        if (!requirements) {
          throw new ToolInputError('requirements is required when creating a Motion project.', 'requirements', 'missing');
        }
        if (projectType === 'template' && !templateId) {
          throw new ToolInputError('templateId is required when projectType="template".', 'templateId', 'missing');
        }

        const namingLanguage = typeof input.namingLanguage === 'string' ? input.namingLanguage : typeof safeParams.namingLanguage === 'string' ? safeParams.namingLanguage : undefined;
        const sessionId = typeof input.sessionId === 'string' ? input.sessionId : typeof safeParams.sessionId === 'string' ? safeParams.sessionId : undefined;
        const requestId = input.requestId;

        return {
          write: true,
          scopes: ['projects:write'],
          async execute(auth, ports) {
            if (!ports.projects) {
              throw new CloudError('SERVICE_UNAVAILABLE', 'Project service is not wired', { status: 503, applied: false });
            }
            const created = await ports.projects.createProject(auth, {
              requestId,
              projectType,
              title,
              requirements,
              ...(namingLanguage ? { namingLanguage } : {}),
              ...(sessionId ? { sessionId } : {}),
              ...(templateId ? { templateId } : {}),
              ...(referenceVideoId ? { referenceVideoId } : {}),
              ...(referenceUrl ? { referenceUrl } : {}),
              ...(safeParams.guideDraft !== undefined ? { guideDraft: safeParams.guideDraft } : {}),
            });
            return { ...created, studio: 'motion', filePolicy: motionSpec.filePolicy };
          },
        };
      }

      if (typeof input.projectId !== 'string' || !input.projectId.trim()) {
        throw new ToolInputError(`projectId is required for opendesign_project_write(action="${action}").`, 'projectId', 'missing');
      }
      const projectId = input.projectId;
      const requestId = typeof input.requestId === 'string' ? input.requestId : undefined;

      if (action === 'update_meta') {
        const title = typeof input.title === 'string' && input.title.trim()
          ? input.title.trim()
          : typeof safeParams.title === 'string' && safeParams.title.trim()
            ? safeParams.title.trim()
            : undefined;
        if (!title) {
          throw new ToolInputError('title is required for Motion update_meta.', 'title', 'missing');
        }
        return {
          write: true,
          scopes: ['projects:write'],
          async execute(auth, ports) {
            if (!ports.projects) {
              throw new CloudError('SERVICE_UNAVAILABLE', 'Project service is not wired', { status: 503, applied: false });
            }
            const res = await ports.projects.manageProject(auth, {
              action: 'rename',
              projectId,
              title,
              ...(typeof safeParams.expectedTitle === 'string' ? { expectedTitle: safeParams.expectedTitle } : {}),
              ...(requestId ? { requestId } : {}),
            });
            return { studio: 'motion', ...res };
          },
        };
      }

      if (action === 'duplicate') {
        const title = typeof input.title === 'string' ? input.title : typeof safeParams.title === 'string' ? safeParams.title : undefined;
        return {
          write: true,
          scopes: ['projects:write'],
          async execute(auth, ports) {
            if (!ports.projects) {
              throw new CloudError('SERVICE_UNAVAILABLE', 'Project service is not wired', { status: 503, applied: false });
            }
            const res = await ports.projects.manageProject(auth, {
              action: 'duplicate',
              projectId,
              ...(title ? { title } : {}),
              ...(requestId ? { requestId } : {}),
            });
            return { studio: 'motion', ...res };
          },
        };
      }

      if (action === 'archive' || action === 'restore') {
        const mapped = action === 'archive' ? 'trash' : 'restore';
        return {
          write: true,
          scopes: ['projects:write'],
          async execute(auth, ports) {
            if (!ports.projects) {
              throw new CloudError('SERVICE_UNAVAILABLE', 'Project service is not wired', { status: 503, applied: false });
            }
            const res = await ports.projects.manageProject(auth, {
              action: mapped,
              projectId,
              ...(requestId ? { requestId } : {}),
            });
            return { studio: 'motion', ...res };
          },
        };
      }

      if (action === 'restore_version') {
        if (!requestId) {
          throw new ToolInputError('requestId is required for Motion restore_version.', 'requestId', 'missing');
        }
        const versionId = typeof input.versionId === 'string' && input.versionId.trim() ? input.versionId : undefined;
        if (!versionId) {
          throw new ToolInputError('versionId is required for Motion restore_version.', 'versionId', 'missing');
        }
        const expectedRevision = typeof input.expectedRevision === 'string' && input.expectedRevision.trim() ? input.expectedRevision : undefined;
        const expectedVersionId = typeof input.expectedVersionId === 'string' && input.expectedVersionId.trim() ? input.expectedVersionId : undefined;
        if (!expectedRevision || !expectedVersionId) {
          throw new ToolInputError(
            'Motion restore_version requires expectedRevision and expectedVersionId.',
            !expectedRevision ? 'expectedRevision' : 'expectedVersionId',
            'missing',
          );
        }
        return {
          write: true,
          scopes: ['projects:write'],
          async execute(auth, ports) {
            if (!ports.versions) {
              throw new CloudError('SERVICE_UNAVAILABLE', 'Version service is not wired', { status: 503, applied: false });
            }
            const res = await ports.versions.restoreVersion(auth, {
              projectId,
              requestId,
              versionId,
              expectedRevision,
              expectedVersionId,
              ...(typeof safeParams.presentation === 'string' ? { presentation: safeParams.presentation } : {}),
            });
            return { studio: 'motion', ...res };
          },
        };
      }

      throw new ToolInputError(`Unsupported project_write action "${action}" for studio="motion".`, 'action', 'invalid_enum');
    }

    case 'opendesign_file_write': {
      if (input.action !== 'write') {
        throw new ToolInputError('Motion file_write in cloud supports action="write".', 'action', 'invalid_enum');
      }
      if (typeof input.projectId !== 'string' || !input.projectId.trim()) {
        throw new ToolInputError('projectId is required for opendesign_file_write.', 'projectId', 'missing');
      }
      if (typeof input.requestId !== 'string' || !input.requestId.trim()) {
        throw new ToolInputError('requestId is required for Motion opendesign_file_write.', 'requestId', 'missing');
      }
      if (typeof input.expectedRevision !== 'string' || !input.expectedRevision.trim()) {
        throw new ToolInputError(
          'expectedRevision is required for Motion opendesign_file_write. Read the project with opendesign_project_read(studio="motion", action="get") first.',
          'expectedRevision',
          'missing',
        );
      }
      if (typeof input.expectedVersionId !== 'string' || !input.expectedVersionId.trim()) {
        throw new ToolInputError(
          'expectedVersionId is required for Motion opendesign_file_write. Read the project with opendesign_project_read(studio="motion", action="get") first.',
          'expectedVersionId',
          'missing',
        );
      }
      const safeParams = assertNoNestedIdentityOrControls(params, {
        context: 'opendesign_file_write(studio="motion", action="write")',
      });
      const files = Array.isArray(input.files) ? input.files : undefined;
      const hasMutation =
        (files && files.length > 0)
        || safeParams.edit !== undefined
        || safeParams.textEdits !== undefined
        || safeParams.canvas !== undefined
        || safeParams.assetNames !== undefined
        || safeParams.requirements !== undefined
        || safeParams.namingLanguage !== undefined;
      if (!hasMutation) {
        throw new ToolInputError('Provide files (or params.edit) to update the Motion project.', 'files', 'missing');
      }
      const projectId = input.projectId;
      const requestId = input.requestId;
      const expectedRevision = input.expectedRevision;
      const expectedVersionId = input.expectedVersionId;
      const summary = typeof input.summary === 'string' ? input.summary : undefined;

      return {
        write: true,
        scopes: ['projects:write'],
        async execute(auth, ports) {
          if (!ports.projects) {
            throw new CloudError('SERVICE_UNAVAILABLE', 'Project service is not wired', { status: 503, applied: false });
          }
          const res = await ports.projects.editProject(auth, {
            ...safeParams,
            projectId,
            requestId,
            expectedRevision,
            expectedVersionId,
            ...(files ? { files } : {}),
            ...(summary !== undefined ? { summary } : {}),
          });
          return { ...res, studio: 'motion', filePolicy: motionSpec.filePolicy };
        },
      };
    }

    case 'opendesign_studio_action': {
      const action = String(input.action ?? '');
      const projectId = typeof input.projectId === 'string' && input.projectId.trim() ? input.projectId : undefined;
      const requestId = typeof input.requestId === 'string' && input.requestId.trim() ? input.requestId : undefined;

      if (action === 'export') {
        if (!projectId) {
          throw new ToolInputError('projectId is required for Motion export.', 'projectId', 'missing');
        }
        const { subAction, rest } = resolveSubAction(params, {
          allowedValues: MOTION_EXPORT_SUB_ACTIONS,
          defaultValue: 'request',
          context: 'opendesign_studio_action(studio="motion", action="export")',
        });
        if (subAction === 'cancel') {
          if (!requestId) {
            throw new ToolInputError('requestId is required to cancel a Motion export.', 'requestId', 'missing');
          }
          if (typeof rest.jobId !== 'string' || !rest.jobId.trim()) {
            throw new ToolInputError('params.jobId is required to cancel a Motion export.', 'params', 'missing');
          }
          return {
            write: true,
            scopes: ['exports:write'],
            async execute(auth, ports) {
              if (!ports.exports) {
                throw new CloudError('SERVICE_UNAVAILABLE', 'Export service is not wired', { status: 503, applied: false });
              }
              const res = await ports.exports.exportCancel(auth, { projectId, requestId, jobId: rest.jobId });
              return { studio: 'motion', ...res };
            },
          };
        }
        if (subAction === 'request' && !requestId) {
          throw new ToolInputError('requestId is required to request a Motion export.', 'requestId', 'missing');
        }
        return {
          write: true,
          scopes: subAction === 'record_review' ? ['projects:write'] : ['exports:write'],
          async execute(auth, ports) {
            if (!ports.exports) {
              throw new CloudError('SERVICE_UNAVAILABLE', 'Export service is not wired', { status: 503, applied: false });
            }
            const res = await ports.exports.exportRequest(auth, {
              ...rest,
              action: subAction,
              projectId,
              ...(requestId ? { requestId } : {}),
            });
            return { studio: 'motion', ...res };
          },
        };
      }

      if (action === 'canvas') {
        if (!projectId) {
          throw new ToolInputError('projectId is required for Motion canvas reframing.', 'projectId', 'missing');
        }
        if (!requestId) {
          throw new ToolInputError('requestId is required for Motion canvas reframing.', 'requestId', 'missing');
        }
        const safeParams = assertNoNestedIdentityOrControls(params, {
          context: 'opendesign_studio_action(studio="motion", action="canvas")',
        });
        for (const requiredKey of ['expectedRevision', 'expectedVersionId', 'compositionPath', 'ratio', 'fit'] as const) {
          if (typeof safeParams[requiredKey] !== 'string' || !safeParams[requiredKey].trim()) {
            throw new ToolInputError(`params.${requiredKey} is required for Motion canvas reframing.`, 'params', 'missing');
          }
        }
        return {
          write: true,
          scopes: ['projects:write'],
          async execute(auth, ports) {
            if (!ports.projects) {
              throw new CloudError('SERVICE_UNAVAILABLE', 'Project service is not wired', { status: 503, applied: false });
            }
            const res = await ports.projects.editProject(auth, {
              projectId,
              requestId,
              expectedRevision: safeParams.expectedRevision,
              expectedVersionId: safeParams.expectedVersionId,
              ...(typeof safeParams.summary === 'string' ? { summary: safeParams.summary } : {}),
              canvas: {
                compositionPath: safeParams.compositionPath,
                ratio: safeParams.ratio,
                fit: safeParams.fit,
              },
            });
            return { studio: 'motion', ...res };
          },
        };
      }

      if (action === 'work_round') {
        const { subAction, rest } = resolveSubAction(params, {
          allowedValues: MOTION_WORK_ROUND_SUB_ACTIONS,
          defaultValue: 'open',
          context: 'opendesign_studio_action(studio="motion", action="work_round")',
        });
        if (!projectId && subAction !== 'open') {
          throw new ToolInputError(
            `projectId is required for Motion work_round subAction="${subAction}".`,
            'projectId',
            'missing',
          );
        }
        const write = subAction !== 'open';
        return {
          write,
          scopes: write ? ['projects:read', 'projects:write'] : ['projects:read'],
          async execute(auth, ports, boundSessionId) {
            if (!ports.projects) {
              throw new CloudError('SERVICE_UNAVAILABLE', 'Project service is not wired', { status: 503, applied: false });
            }
            const effectiveArgs: Args = {
              ...rest,
              action: subAction,
              ...(projectId ? { projectId } : {}),
              ...(requestId ? { requestId } : {}),
            };
            if (!effectiveArgs.projectId && !effectiveArgs.sessionId && boundSessionId && subAction !== 'record_review') {
              effectiveArgs.sessionId = boundSessionId;
            }
            const res = await ports.projects.openPreview(auth, effectiveArgs);
            return { studio: 'motion', ...res };
          },
        };
      }

      throw new ToolInputError(`Action "${action}" is not supported for studio="motion" in cloud.`, 'action', 'invalid_enum');
    }

    default:
      throw new CloudError('NOT_FOUND', `MCP_TOOL_NOT_EXPOSED: ${name}`, { status: 404, applied: false });
  }
}
