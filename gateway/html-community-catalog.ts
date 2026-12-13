import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { COMMUNITY_MORE_GAMES, CURATED_COMMUNITY_SHOWCASE } from '../shared/community-games.ts';
import { designCatalog } from '../shared/design-catalog.ts';
import { designRoutes } from '../shared/design-project.ts';
import {
  inferHtmlCategoryFromMetadata,
  normalizeHtmlTags,
  type HtmlCommunityCategory,
  type HtmlCommunityItem,
} from '../shared/html-community.ts';
import { libraryTemplates } from '../template-catalog.ts';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const gameTemplatesRoot = path.join(repoRoot, 'templates', 'games');

const CACHE_TTL_MS = 5 * 60 * 1000;
let cachedCatalog: { expiresAt: number; items: HtmlCommunityItem[] } | null = null;

function deterministicHashInt(seed: string): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function resolvePreviewVideoUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || !/^(?:\/|https:\/\/)/i.test(trimmed)) return null;
  if (!/\.(?:mp4|webm|mov|m4v)(?:[?#]|$)/i.test(trimmed)) return null;
  return trimmed;
}

function resolveGameCoverUrl(folderName: string, id: string, rawCover: unknown): string | null {
  if (typeof rawCover !== 'string' || !rawCover.trim()) return null;
  const cover = rawCover.trim();
  if (/^https:\/\//i.test(cover)) return cover;
  const clean = cover.replace(/^\/+/, '');
  const onDisk = path.join(gameTemplatesRoot, folderName, clean);
  if (!existsSync(onDisk)) return null;
  return `/motion-api/games/${encodeURIComponent(id)}/play/${clean}`;
}

async function loadGameTemplateItems(maxItems = 80): Promise<HtmlCommunityItem[]> {
  let entries;
  try {
    entries = await readdir(gameTemplatesRoot, { withFileTypes: true });
  } catch {
    return [];
  }

  const parsed: Array<{ item: HtmlCommunityItem; priority: number }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    if (!existsSync(path.join(gameTemplatesRoot, entry.name, 'index.html'))) continue;
    const manifestPath = path.join(gameTemplatesRoot, entry.name, 'game.json');
    let raw: Record<string, any>;
    try {
      raw = JSON.parse(await readFile(manifestPath, 'utf8'));
    } catch {
      continue;
    }
    if (!raw || raw.status !== 'published') continue;
    const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : entry.name;
    const title = typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : id;
    const description = typeof raw.description === 'string' ? raw.description.trim() : '';
    const badges = Array.isArray(raw.badges) ? raw.badges.map((b: unknown) => String(b).toLowerCase()) : [];
    const plays = typeof raw.plays === 'number' && Number.isFinite(raw.plays) ? raw.plays : 0;
    const likes = typeof raw.likes === 'number' && Number.isFinite(raw.likes) ? raw.likes : 0;
    const h = deterministicHashInt(`game:${id}`);
    const isFeatured = badges.includes('featured') || badges.includes('hot') || badges.includes('top-earning');
    const tierBonus = isFeatured ? 420 + ((h >>> 7) % 1400) : (h % 5 === 0 ? 310 + ((h >>> 6) % 760) : 0);
    const syntheticLikes = (likes > 0 ? likes : 0) + 165 + (h % 620) + tierBonus;
    const syntheticViews = Math.max(
      plays > 0 ? plays : 120 + (h % 680),
      Math.round(syntheticLikes * (2.6 + ((h >>> 9) % 24) / 10)),
    );
    const createdAt = typeof raw.createdAt === 'number' ? raw.createdAt : Date.parse(String(raw.createdAt || '')) || 1_762_000_000_000 + (h % 2_500_000_000);
    const updatedAt = typeof raw.updatedAt === 'number' ? raw.updatedAt : createdAt;

    const tags = normalizeHtmlTags([
      raw.genre,
      raw.style,
      raw.setting,
      ...(Array.isArray(raw.tags) ? raw.tags : []),
    ]);

    const i18nZh = raw.i18n?.['zh-CN'];
    const coverUrl = resolveGameCoverUrl(entry.name, id, raw.cover);
    const previewVideoUrl = resolvePreviewVideoUrl(raw.previewVideo ?? raw.videoUrl);
    const qualityScore = Math.min(98, 66 + (coverUrl ? 12 : 0) + (isFeatured ? 14 : 0) + (i18nZh ? 4 : 0));

    parsed.push({
      priority: (isFeatured ? 1000 : 0) + (coverUrl ? 200 : 0) + syntheticLikes + Math.min(500, syntheticViews / 10),
      item: {
        id: `tpl-game-${id}`,
        slug: `tpl-game-${id}`,
        title,
        description,
        category: 'games',
        tags: tags.length ? tags : ['html-game', 'playable'],
        sourceKind: 'game-template',
        deploymentMode: 'builtin',
        shareUrl: `/motion-api/games/${encodeURIComponent(id)}/play/`,
        previewUrl: `/motion-api/games/${encodeURIComponent(id)}/play/`,
        ...(previewVideoUrl ? { previewVideoUrl } : {}),
        coverUrl,
        authorId: 'opengame-templates',
        authorName: 'OpenGame Studio',
        authorHandle: '@opengame',
        visibility: 'public',
        moderationStatus: isFeatured ? 'featured' : 'approved',
        allowRemix: true,
        remixTarget: {
          studio: 'game',
          mode: 'game',
          templateId: id,
          prompt: `Create a new original playable browser game inspired by "${title}".`,
        },
        qualityScore,
        createdAt,
        updatedAt,
        publishedAt: updatedAt,
        stats: {
          views: syntheticViews,
          plays: syntheticViews,
          likes: syntheticLikes,
          remixes: 2 + (h % 18),
          comments: 1 + (h % 6),
          shares: 1 + (h % 12),
          reactions: {
            fire: 18 + (h % 74),
            love: 22 + ((h >>> 4) % 96),
          },
        },
        ...(i18nZh ? { i18n: { 'zh-CN': { title: i18nZh.title, description: i18nZh.description } } } : {}),
      },
    });
  }

  return parsed
    .sort((a, b) => b.priority - a.priority)
    .slice(0, maxItems)
    .map(entry => entry.item);
}

function hasCuratedCommunityCover(id: string): boolean {
  const clean = id.trim().replace(/^curated-/, '').replace(/^community-/, '');
  return existsSync(path.join(repoRoot, 'studio', 'src', 'motion', 'game', 'community', `${clean}.jpg`));
}

function loadCuratedGameShowcaseItems(): HtmlCommunityItem[] {
  const combined = [...CURATED_COMMUNITY_SHOWCASE, ...COMMUNITY_MORE_GAMES];
  const seen = new Set<string>();
  const items: HtmlCommunityItem[] = [];

  for (const entry of combined) {
    if (!entry?.id || !entry.url || entry.embeddable === false || seen.has(entry.id)) continue;
    seen.add(entry.id);
    const h = deterministicHashInt(`curated:${entry.id}`);
    const publishedAt = entry.createdAt ? Date.parse(entry.createdAt) || 1_762_000_000_000 : 1_762_000_000_000 + (h % 2_000_000_000);
    const views = entry.views?.value ?? 500 + (h % 4000);
    const authorName = entry.author || 'Creator';
    const rawCover = typeof (entry as { cover?: string }).cover === 'string'
      ? (entry as { cover?: string }).cover!.trim()
      : '';
    const resolvedRemoteCover = rawCover && /^(?:\/|https:\/\/)/i.test(rawCover) ? rawCover : null;
    const previewVideoUrl = resolvePreviewVideoUrl(
      (entry as { previewVideo?: string; videoUrl?: string }).previewVideo
      ?? (entry as { videoUrl?: string }).videoUrl,
    );
    const coverExists = Boolean(resolvedRemoteCover) || hasCuratedCommunityCover(entry.id);
    const tags = normalizeHtmlTags([
      entry.genre,
      entry.style,
      'html5',
    ]);
    items.push({
      id: `curated-${entry.id}`,
      slug: `curated-${entry.id}`,
      title: entry.title,
      description: entry.description,
      category: 'games',
      tags: tags.length ? tags : ['html5', 'showcase'],
      sourceKind: 'curated-game',
      deploymentMode: 'builtin',
      shareUrl: entry.url,
      previewUrl: entry.url,
      ...(previewVideoUrl ? { previewVideoUrl } : {}),
      coverUrl: resolvedRemoteCover,
      authorId: `creator-${authorName.replace(/[^a-z0-9_-]/gi, '').toLowerCase() || 'community'}`,
      authorName,
      authorHandle: authorName.startsWith('@') ? authorName : `@${authorName.toLowerCase().replace(/\s+/g, '')}`,
      visibility: 'public',
      moderationStatus: 'featured',
      allowRemix: true,
      remixTarget: {
        studio: 'game',
        mode: 'game',
        prompt: `Create an original HTML5 game inspired by "${entry.title}": ${entry.description}`,
      },
      qualityScore: coverExists ? 94 : 78,
      createdAt: publishedAt,
      updatedAt: publishedAt,
      publishedAt,
      stats: {
        views: Math.max(views, Math.round((((entry as { likes?: number }).likes ?? 240 + (h % 860)) + 140 + ((h >>> 3) % 520)) * 2.4)),
        plays: Math.round(Math.max(views, (((entry as { likes?: number }).likes ?? 240 + (h % 860)) + 140 + ((h >>> 3) % 520)) * 2.4) * 0.65),
        likes: ((entry as { likes?: number }).likes ?? 240 + (h % 860)) + 140 + ((h >>> 3) % 520),
        remixes: 6 + (h % 35),
        comments: 2 + (h % 14),
        shares: 4 + (h % 30),
        reactions: {
          mindblown: 24 + (h % 88),
          fire: 32 + ((h >>> 4) % 115),
        },
      },
      ...(entry.zh ? { i18n: { 'zh-CN': { title: entry.zh.title, description: entry.zh.description } } } : {}),
    });
  }
  return items;
}

function loadDesignTemplateItems(): HtmlCommunityItem[] {
  const catalog = designCatalog();
  const { items: templates } = catalog.templates({ limit: 200 });
  const result: HtmlCommunityItem[] = [];

  for (const tpl of templates) {
    const h = deterministicHashInt(`design:${tpl.id}`);
    const category: HtmlCommunityCategory = inferHtmlCategoryFromMetadata({
      scenario: tpl.scenario,
      title: tpl.title,
      description: tpl.description,
      tags: tpl.tags,
    });
    const previewUrl = designRoutes.catalogTemplatePreview(tpl.id, tpl.entry);
    const createdAt = 1_761_500_000_000 + (h % 3_000_000_000);
    const isFeatured = tpl.scenario === 'prototype' || tpl.scenario === 'live-artifact' || (h % 5 === 0);
    const tags = normalizeHtmlTags([tpl.scenario, tpl.category, ...(tpl.tags ?? [])]);
    const agentMode = tpl.scenario === 'deck' ? 'deck' : tpl.scenario === 'document' ? 'document' : 'design';

    result.push({
      id: `tpl-design-${tpl.id}`,
      slug: `tpl-design-${tpl.id}`,
      title: tpl.title,
      description: tpl.description,
      category,
      tags: tags.length ? tags : ['html', tpl.scenario],
      sourceKind: 'design-template',
      deploymentMode: 'builtin',
      shareUrl: previewUrl,
      previewUrl,
      coverUrl: null,
      authorId: 'opendesign-library',
      authorName: 'OpenDesign Library',
      authorHandle: '@opendesign',
      visibility: 'public',
      moderationStatus: isFeatured ? 'featured' : 'approved',
      allowRemix: true,
      remixTarget: {
        studio: 'design',
        mode: agentMode,
        templateId: tpl.id,
        prompt: tpl.examplePrompt || `Create and customize an interactive HTML ${tpl.scenario} inspired by "${tpl.title}".`,
      },
      qualityScore: 76 + (h % 20),
      createdAt,
      updatedAt: createdAt,
      publishedAt: createdAt,
      stats: (() => {
        const tierBonus = h % 5 === 0 ? 620 + ((h >>> 6) % 1450) : 0;
        const likes = 185 + (h % 540) + tierBonus;
        const views = Math.max(160 + (h % 950), Math.round(likes * (2.8 + ((h >>> 9) % 26) / 10)));
        return {
          views,
          plays: Math.round(views * 0.52),
          likes,
          remixes: 5 + (h % 28),
          comments: 1 + (h % 7),
          shares: 3 + (h % 19),
          reactions: {
            unicorn: 16 + (h % 64),
            love: 28 + ((h >>> 4) % 110),
          },
        };
      })(),
    });
  }
  return result;
}

function loadMotionTemplateItems(maxItems = 30): HtmlCommunityItem[] {
  const result: HtmlCommunityItem[] = [];
  for (const tpl of libraryTemplates.slice(0, maxItems)) {
    const h = deterministicHashInt(`motion:${tpl.id}`);
    const createdAt = 1_761_000_000_000 + (h % 2_500_000_000);
    const authorName = tpl.author || 'OpenMotion';
    const rawPreview = (tpl.previewUrl || '').trim();
    if (!rawPreview || /\.json(?:[?#]|$)/i.test(rawPreview)) continue;
    const previewVideoUrl = resolvePreviewVideoUrl(rawPreview) ?? resolvePreviewVideoUrl(tpl.sourceUrl);
    const coverUrl = tpl.posterUrl || null;
    result.push({
      id: `tpl-motion-${tpl.id}`,
      slug: `tpl-motion-${tpl.id}`,
      title: tpl.title,
      description: tpl.description || tpl.subtitle || '',
      category: 'motion-3d',
      tags: normalizeHtmlTags(['motion', 'hyperframes', ...(tpl.tags ?? [])]),
      sourceKind: 'motion-template',
      deploymentMode: 'builtin',
      shareUrl: rawPreview,
      previewUrl: rawPreview,
      ...(previewVideoUrl ? { previewVideoUrl } : {}),
      coverUrl,
      authorId: `motion-${authorName.replace(/[^a-z0-9_-]/gi, '').toLowerCase() || 'studio'}`,
      authorName,
      authorHandle: `@${authorName.replace(/[^a-z0-9_-]/gi, '').toLowerCase() || 'openmotion'}`,
      visibility: 'public',
      moderationStatus: h % 4 === 0 ? 'featured' : 'approved',
      allowRemix: true,
      remixTarget: {
        studio: 'motion',
        mode: 'motion',
        templateId: tpl.id,
        prompt: `Create an editable HTML motion composition based on "${tpl.title}".`,
      },
      qualityScore: 74 + (h % 18),
      createdAt,
      updatedAt: createdAt,
      publishedAt: createdAt,
      stats: (() => {
        const tierBonus = h % 4 === 0 ? 480 + ((h >>> 6) % 1200) : 0;
        const likes = 150 + (h % 490) + tierBonus;
        const views = Math.max(110 + (h % 620), Math.round(likes * (2.7 + ((h >>> 9) % 25) / 10)));
        return {
          views,
          plays: Math.round(views * 0.55),
          likes,
          remixes: 3 + (h % 16),
          comments: h % 5,
          shares: 2 + (h % 14),
          reactions: {
            fire: 22 + (h % 84),
            love: 18 + ((h >>> 5) % 72),
          },
        };
      })(),
    });
  }
  return result;
}

/**
 * Loads the seeded initial HTML community corpus directly from existing built-in
 * game templates, curated showcase games, design HTML templates, and motion templates.
 */
export async function loadSeededHtmlCommunityCatalog(): Promise<HtmlCommunityItem[]> {
  const now = Date.now();
  if (cachedCatalog && cachedCatalog.expiresAt > now) {
    return cachedCatalog.items;
  }
  const [games, curated, design, motion] = await Promise.all([
    loadGameTemplateItems(80),
    Promise.resolve(loadCuratedGameShowcaseItems()),
    Promise.resolve(loadDesignTemplateItems()),
    Promise.resolve(loadMotionTemplateItems(24)),
  ]);
  const items = [...curated, ...design, ...games, ...motion];
  cachedCatalog = { expiresAt: now + CACHE_TTL_MS, items };
  return items;
}

export function clearSeededHtmlCommunityCatalogCache(): void {
  cachedCatalog = null;
}
