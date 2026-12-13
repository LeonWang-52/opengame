import type { HtmlBundleOptimizationSummary } from './html-bundle-treeshake.ts';
import type { WebPublishStats, WebPublishTargetKind } from './web-publish.ts';

export type { HtmlBundleOptimizationSummary };

export const HTML_COMMUNITY_CATEGORIES = [
  'games',
  'web-apps',
  'decks-reports',
  'tools-dashboards',
  'motion-3d',
  'other',
] as const;

export type HtmlCommunityCategory = typeof HTML_COMMUNITY_CATEGORIES[number];

export const HTML_COMMUNITY_CATEGORY_META: ReadonlyArray<{
  id: HtmlCommunityCategory;
  label: string;
  icon: string;
}> = [
  { id: 'games', label: 'Games & Playables', icon: 'gamepad-line' },
  { id: 'web-apps', label: 'Web & Mobile Apps', icon: 'layout-2-line' },
  { id: 'decks-reports', label: 'Decks & Reports', icon: 'slideshow-line' },
  { id: 'tools-dashboards', label: 'Tools & Dashboards', icon: 'bar-chart-box-line' },
  { id: 'motion-3d', label: 'Motion & 3D', icon: 'sparkling-line' },
  { id: 'other', label: 'Other HTML', icon: 'code-s-slash-line' },
];

export const HTML_COMMUNITY_VISIBILITIES = ['public', 'unlisted'] as const;
export type HtmlCommunityVisibility = typeof HTML_COMMUNITY_VISIBILITIES[number];

export const HTML_COMMUNITY_MODERATION_STATUSES = [
  'none',
  'pending',
  'approved',
  'featured',
  'rejected',
] as const;
export type HtmlCommunityModerationStatus = typeof HTML_COMMUNITY_MODERATION_STATUSES[number];

export const HTML_COMMUNITY_SOURCE_KINDS = [
  'user-published',
  'game-template',
  'curated-game',
  'design-template',
  'motion-template',
] as const;
export type HtmlCommunitySourceKind = typeof HTML_COMMUNITY_SOURCE_KINDS[number];

export const HTML_COMMUNITY_DEPLOYMENT_MODES = [
  'cloud',
  'local_preview',
  'builtin',
] as const;
export type HtmlCommunityDeploymentMode = typeof HTML_COMMUNITY_DEPLOYMENT_MODES[number];

export const HTML_COMMUNITY_REACTIONS = [
  'love',
  'unicorn',
  'mindblown',
  'hands',
  'fire',
  'money',
] as const;
export type HtmlCommunityReactionId = typeof HTML_COMMUNITY_REACTIONS[number];

export const HTML_COMMUNITY_SORT_MODES = [
  'for_you',
  'trending',
  'latest',
  'following',
] as const;
export type HtmlCommunitySortMode = typeof HTML_COMMUNITY_SORT_MODES[number];

export type HtmlRecommendReason =
  | 'followed_category'
  | 'followed_topic'
  | 'followed_author'
  | 'similar_to_remixed'
  | 'similar_to_liked'
  | 'similar_to_viewed'
  | 'featured'
  | 'trending'
  | 'fresh_discovery';

export type HtmlRemixTarget = {
  studio: 'game' | 'design' | 'motion';
  mode: string;
  templateId?: string;
  prompt: string;
};

export type HtmlCommunityStats = {
  views: number;
  plays: number;
  likes: number;
  remixes: number;
  comments: number;
  shares: number;
  reactions: Record<string, number>;
};

export type HtmlCommunityWebPublishRef = {
  targetKind: WebPublishTargetKind;
  targetId: string;
  slug?: string;
  version?: number;
  status: 'published' | 'stopped' | 'local_preview';
  totalBytes?: number;
  fileCount?: number;
  cloudStats?: WebPublishStats;
};

export type HtmlModerationPreflight = {
  ok: boolean;
  warnings: string[];
  autoScore: number;
  fileCount: number;
  totalBytes: number;
  checkedAt: number;
};

export type HtmlCommunityItem = {
  id: string;
  slug: string;
  title: string;
  description: string;
  category: HtmlCommunityCategory;
  tags: string[];
  sourceKind: HtmlCommunitySourceKind;
  deploymentMode: HtmlCommunityDeploymentMode;
  shareUrl: string;
  previewUrl: string;
  previewVideoUrl?: string | null;
  coverUrl?: string | null;
  authorId: string;
  authorName: string;
  authorHandle?: string | null;
  authorAvatar?: string | null;
  visibility: HtmlCommunityVisibility;
  moderationStatus: HtmlCommunityModerationStatus;
  moderationReason?: string | null;
  reviewedAt?: number | null;
  preflight?: HtmlModerationPreflight;
  allowRemix: boolean;
  remixOfId?: string | null;
  remixTarget?: HtmlRemixTarget;
  qualityScore: number;
  createdAt: number;
  updatedAt: number;
  publishedAt: number;
  stats: HtmlCommunityStats;
  webPublish?: HtmlCommunityWebPublishRef;
  i18n?: Record<string, { title?: string; description?: string }>;
  recommendReason?: HtmlRecommendReason | null;
  rankingScore?: number;
};

export type HtmlCommunityComment = {
  id: string;
  itemId: string;
  parentId: string | null;
  authorId: string;
  authorName: string;
  body: string;
  createdAt: number;
};

export type HtmlUserEngagementAction =
  | 'view'
  | 'dwell'
  | 'like'
  | 'reaction'
  | 'bookmark'
  | 'remix'
  | 'share'
  | 'comment'
  | 'not_interested';

export type HtmlUserEngagementEvent = {
  itemId: string;
  category: HtmlCommunityCategory;
  tags: string[];
  authorId: string;
  action: HtmlUserEngagementAction;
  dwellMs?: number;
  at: number;
};

export type HtmlUserFollows = {
  categories: HtmlCommunityCategory[];
  topics: string[];
  authors: string[];
};

export const HTML_PROFILE_COVER_PRESETS = ['aurora', 'cosmos', 'sunset', 'emerald', 'prism'] as const;
export type HtmlProfileCoverPreset = typeof HTML_PROFILE_COVER_PRESETS[number];

export type HtmlUserProfile = {
  viewerId: string;
  displayName: string;
  handle: string;
  bio: string;
  avatarUrl?: string | null;
  coverUrl?: string | null;
  coverPreset?: HtmlProfileCoverPreset;
  website?: string | null;
  follows: HtmlUserFollows;
  likedIds: string[];
  bookmarkedIds: string[];
  notInterestedIds: string[];
  reactions: Record<string, HtmlCommunityReactionId[]>;
  engagements: HtmlUserEngagementEvent[];
  updatedAt: number;
};

export type HtmlCommunityViewerState = {
  viewerId: string;
  likedIds: string[];
  bookmarkedIds: string[];
  reactions: Record<string, HtmlCommunityReactionId[]>;
  follows: HtmlUserFollows;
};

export type HtmlCommunityHotBoardItem = {
  id: string;
  title: string;
  category: HtmlCommunityCategory;
  authorName: string;
  coverUrl?: string | null;
  sourceKind?: HtmlCommunitySourceKind;
  score: number;
  likes: number;
  views: number;
  remixes: number;
};

export type HtmlCommunityHotTopic = {
  tag: string;
  count: number;
  heat: number;
};

export type HtmlCommunitySuggestedAuthor = {
  authorId: string;
  authorName: string;
  authorAvatar?: string | null;
  itemCount: number;
  totalLikes: number;
  primaryCategory: HtmlCommunityCategory;
};

export type HtmlCommunityFeedResponse = {
  items: HtmlCommunityItem[];
  total: number;
  nextCursor: string | null;
  sort: HtmlCommunitySortMode;
  categoryCounts: Record<string, number>;
  hotItems7d: HtmlCommunityHotBoardItem[];
  hotItems30d: HtmlCommunityHotBoardItem[];
  hotTopics: HtmlCommunityHotTopic[];
  suggestedAuthors: HtmlCommunitySuggestedAuthor[];
  pendingModerationCount: number;
  viewer: HtmlCommunityViewerState;
};

export type HtmlUserProfileResponse = {
  profile: HtmlUserProfile;
  account: {
    signedIn: boolean;
    name?: string | null;
    email?: string | null;
    plan?: string | null;
    avatarUrl?: string | null;
  };
  metrics: {
    publishedCount: number;
    cloudLiveCount: number;
    approvedCommunityCount: number;
    pendingReviewCount: number;
    totalViews: number;
    totalLikes: number;
    totalRemixes: number;
    totalComments: number;
  };
  publications: HtmlCommunityItem[];
  savedItems: HtmlCommunityItem[];
  likedItems: HtmlCommunityItem[];
};

export function isValidHtmlCategory(value: unknown): value is HtmlCommunityCategory {
  return typeof value === 'string' && (HTML_COMMUNITY_CATEGORIES as readonly string[]).includes(value);
}

export function normalizeHtmlCategory(value: unknown, fallback: HtmlCommunityCategory = 'other'): HtmlCommunityCategory {
  return isValidHtmlCategory(value) ? value : fallback;
}

const NOISY_COMMUNITY_TAG_RE = /^(?:9:16|16:9|4:3|1:1|landscape|portrait|top-?earning|top赚钱|published|featured|hot|(?:claude|opus|sonnet|haiku|fable|gpt|gemini|seedance|codex|kimi|glm|qwen)(?:-[a-z0-9._-]+)?)$/i;

export function normalizeHtmlTags(tags: unknown, maxTags = 12): string[] {
  if (!Array.isArray(tags)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of tags) {
    if (typeof raw !== 'string') continue;
    const clean = raw
      .trim()
      .toLowerCase()
      .replace(/^#+/, '')
      .replace(/\s+/g, '-')
      .slice(0, 32);
    if (!clean || NOISY_COMMUNITY_TAG_RE.test(clean) || seen.has(clean)) continue;
    seen.add(clean);
    result.push(clean);
    if (result.length >= maxTags) break;
  }
  return result;
}

/**
 * Hard visibility gate for the public HTML Community feed.
 * Built-in curated catalog templates are always public unless explicitly rejected;
 * user-published items MUST have public visibility AND approved/featured moderation status.
 */
export function isVisibleInPublicHtmlCommunity(
  item: Pick<HtmlCommunityItem, 'visibility' | 'moderationStatus'> & { sourceKind?: HtmlCommunitySourceKind },
): boolean {
  if (
    item.sourceKind === 'game-template'
    || item.sourceKind === 'curated-game'
    || item.sourceKind === 'design-template'
    || item.sourceKind === 'motion-template'
  ) {
    return item.visibility === 'public' && item.moderationStatus !== 'rejected';
  }
  return (
    item.visibility === 'public'
    && (item.moderationStatus === 'approved' || item.moderationStatus === 'featured')
  );
}

export function inferHtmlCategoryFromMetadata(input: {
  scenario?: string | null;
  title?: string | null;
  description?: string | null;
  tags?: readonly string[];
}): HtmlCommunityCategory {
  const scenario = (input.scenario ?? '').trim().toLowerCase();
  if (scenario === 'game') return 'games';
  if (scenario === 'prototype' || scenario === 'mobile-app' || scenario === 'web-clone') return 'web-apps';
  if (scenario === 'deck' || scenario === 'document') return 'decks-reports';
  if (scenario === 'live-artifact') return 'tools-dashboards';
  if (scenario === 'webgl' || scenario === 'motion') return 'motion-3d';

  const haystack = [
    input.title ?? '',
    input.description ?? '',
    ...(input.tags ?? []),
  ].join(' ').toLowerCase();

  if (/\b(game|arcade|puzzle|shooter|rpg|platformer|chess|tetris|snake|3d-game|playable)\b/.test(haystack)) {
    return 'games';
  }
  if (/\b(deck|slides|presentation|pitch|report|document|resume|newsletter|invoice|whitepaper)\b/.test(haystack)) {
    return 'decks-reports';
  }
  if (/\b(dashboard|chart|analytics|calculator|converter|formatter|editor|timer|planner|kanban|tool)\b/.test(haystack)) {
    return 'tools-dashboards';
  }
  if (/\b(webgl|threejs|shader|canvas|animation|motion|particles|generative|3d)\b/.test(haystack)) {
    return 'motion-3d';
  }
  if (/\b(app|landing|saas|portfolio|profile|ecommerce|checkout|mobile|website|prototype|ui)\b/.test(haystack)) {
    return 'web-apps';
  }
  return 'other';
}
