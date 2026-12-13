import {
  isVisibleInPublicHtmlCommunity,
  type HtmlCommunityCategory,
  type HtmlCommunityHotBoardItem,
  type HtmlCommunityHotTopic,
  type HtmlCommunityItem,
  type HtmlCommunitySortMode,
  type HtmlCommunitySuggestedAuthor,
  type HtmlRecommendReason,
  type HtmlUserEngagementAction,
  type HtmlUserProfile,
} from './html-community.ts';

/**
 * Operational action weights inspired by `xai-org/x-algorithm` (`home-mixer/params/param.rs`),
 * balancing creative remixing, sharing, liking, dwell time, and explicit negative feedback.
 */
export const HTML_RANKING_WEIGHTS = Object.freeze({
  click: 1.2,
  dwell: 1.6,
  like: 1.8,
  remix: 3.2,
  share: 2.2,
  negative: -4.5,
  featuredBoost: 0.35,
  inNetworkBonus: 0.45,
});

export type PostFusionMultiplier = {
  authorDiversity: number;
  oon: number;
};

export type RetrievalSource = 'in_network' | 'out_of_network' | 'both';

export type HydratedUserContext = {
  viewerId: string;
  followedCategories: Set<HtmlCommunityCategory>;
  followedTopics: Set<string>;
  followedAuthors: Set<string>;
  likedIds: Set<string>;
  bookmarkedIds: Set<string>;
  notInterestedIds: Set<string>;
  remixedIds: Set<string>;
  viewedIds: Set<string>;
  categoryAffinity: Map<HtmlCommunityCategory, number>;
  topicAffinity: Map<string, number>;
  authorAffinity: Map<string, number>;
  negativeCategoryPenalty: Map<HtmlCommunityCategory, number>;
  negativeTopicPenalty: Map<string, number>;
  hasExplicitFollows: boolean;
  personalizationAlpha: number;
  normAffinityMagnitude: number;
};

export type RetrievedCandidate = {
  item: HtmlCommunityItem;
  retrievalSource: RetrievalSource;
  similarityScore: number;
};

export type ScoredCandidate = RetrievedCandidate & {
  predictions: {
    pClick: number;
    pDwell: number;
    pLike: number;
    pRemix: number;
    pShare: number;
    pNegative: number;
  };
  baseScore: number;
  negativePenalty: number;
  recommendReason: HtmlRecommendReason;
};

const HALF_LIFE_MS = 14 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const ACTION_STRENGTH: Record<HtmlUserEngagementAction, number> = {
  view: 0.9,
  dwell: 1.5,
  like: 1.8,
  reaction: 1.5,
  bookmark: 2.0,
  comment: 1.8,
  share: 2.1,
  remix: 2.8,
  not_interested: 3.5,
};

function rotl32(value: number, shift: number): number {
  return ((value << shift) | (value >>> (32 - shift))) >>> 0;
}

function mix32(value: number): number {
  let z = (value + 0x9e3779b9) >>> 0;
  z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
  z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
  return (z ^ (z >>> 16)) >>> 0;
}

/**
 * Deterministic 128-bit `xoshiro128**` PRNG seeded by visitor & round,
 * matching the `amr` community game feed architecture so returning sessions
 * see repeatable ordering for a `(visitorSeed, round)` pair.
 */
export function seedXoshiro128ss(seed: string): () => number {
  const lanes: [number, number, number, number] = [
    0x243f6a88, 0x85a308d3, 0x13198a2e, 0x03707344,
  ];
  for (let i = 0; i < seed.length; i++) {
    const ch = seed.charCodeAt(i);
    const laneIdx = (i & 3) as 0 | 1 | 2 | 3;
    lanes[laneIdx] = Math.imul(lanes[laneIdx] ^ ch, 16777619) >>> 0;
    lanes[((i + 1) & 3) as 0 | 1 | 2 | 3] =
      (lanes[((i + 1) & 3) as 0 | 1 | 2 | 3] + rotl32(ch + i + 1, 7)) >>> 0;
  }
  let s0 = mix32(lanes[0] ^ lanes[2]);
  let s1 = mix32(lanes[1] ^ lanes[3]);
  let s2 = mix32(lanes[2] ^ rotl32(lanes[0], 11));
  let s3 = mix32(lanes[3] ^ rotl32(lanes[1], 19));
  if ((s0 | s1 | s2 | s3) === 0) {
    s0 = 0x9e3779b9;
    s2 = 0x6d2b79f5;
  }
  const nextUint32 = () => {
    const result = Math.imul(rotl32(Math.imul(s1, 5) >>> 0, 7), 9) >>> 0;
    const t = (s1 << 9) >>> 0;
    s2 ^= s0;
    s3 ^= s1;
    s1 ^= s2;
    s0 ^= s3;
    s2 ^= t;
    s3 = rotl32(s3, 11);
    return result;
  };
  for (let i = 0; i < 4; i++) nextUint32();
  return () => nextUint32() / 4294967296;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function sigmoid(x: number): number {
  return 1 / (1 + Math.exp(-x));
}

function addMap(map: Map<string, number>, key: string, delta: number): void {
  map.set(key, (map.get(key) ?? 0) + delta);
}

/**
 * Stage 1 (Query Hydration): convert raw user profile, follows, negative signals,
 * and recent engagement logs into time-decayed user interest vectors.
 */
export function hydrateRankingContext(
  profile: Partial<HtmlUserProfile> | null | undefined,
  options: {
    now?: number;
    studioHints?: readonly string[];
    itemIndex?: ReadonlyMap<string, HtmlCommunityItem>;
  } = {},
): HydratedUserContext {
  const now = options.now ?? Date.now();
  const followedCategories = new Set<HtmlCommunityCategory>(profile?.follows?.categories ?? []);
  const followedTopics = new Set<string>((profile?.follows?.topics ?? []).map(t => t.toLowerCase()));
  const followedAuthors = new Set<string>(profile?.follows?.authors ?? []);
  const likedIds = new Set<string>(profile?.likedIds ?? []);
  const bookmarkedIds = new Set<string>(profile?.bookmarkedIds ?? []);
  const notInterestedIds = new Set<string>(profile?.notInterestedIds ?? []);
  const remixedIds = new Set<string>();
  const viewedIds = new Set<string>();

  const categoryAffinity = new Map<HtmlCommunityCategory, number>();
  const topicAffinity = new Map<string, number>();
  const authorAffinity = new Map<string, number>();
  const negativeCategoryPenalty = new Map<HtmlCommunityCategory, number>();
  const negativeTopicPenalty = new Map<string, number>();
  let positiveSignalMass = 0;

  for (const cat of followedCategories) {
    categoryAffinity.set(cat, (categoryAffinity.get(cat) ?? 0) + 2.4);
    positiveSignalMass += 2.2;
  }
  for (const topic of followedTopics) {
    addMap(topicAffinity, topic, 2.2);
    positiveSignalMass += 1.6;
  }
  for (const author of followedAuthors) {
    addMap(authorAffinity, author, 2.5);
    positiveSignalMass += 2.0;
  }

  for (const studio of options.studioHints ?? []) {
    if (studio === 'game') categoryAffinity.set('games', (categoryAffinity.get('games') ?? 0) + 0.8);
    else if (studio === 'design' || studio === 'website') categoryAffinity.set('web-apps', (categoryAffinity.get('web-apps') ?? 0) + 0.8);
    else if (studio === 'deck' || studio === 'document') categoryAffinity.set('decks-reports', (categoryAffinity.get('decks-reports') ?? 0) + 0.8);
    else if (studio === 'visualization') categoryAffinity.set('tools-dashboards', (categoryAffinity.get('tools-dashboards') ?? 0) + 0.8);
    else if (studio === 'motion') categoryAffinity.set('motion-3d', (categoryAffinity.get('motion-3d') ?? 0) + 0.8);
    positiveSignalMass += 0.6;
  }

  if (options.itemIndex) {
    for (const id of likedIds) {
      const item = options.itemIndex.get(id);
      if (!item) continue;
      categoryAffinity.set(item.category, (categoryAffinity.get(item.category) ?? 0) + 0.9);
      for (const tag of item.tags) addMap(topicAffinity, tag.toLowerCase(), 0.7);
      addMap(authorAffinity, item.authorId, 0.8);
      positiveSignalMass += 1.2;
    }
    for (const id of bookmarkedIds) {
      const item = options.itemIndex.get(id);
      if (!item) continue;
      categoryAffinity.set(item.category, (categoryAffinity.get(item.category) ?? 0) + 1.1);
      for (const tag of item.tags) addMap(topicAffinity, tag.toLowerCase(), 0.9);
      positiveSignalMass += 1.4;
    }
    for (const id of notInterestedIds) {
      const item = options.itemIndex.get(id);
      if (!item) continue;
      negativeCategoryPenalty.set(item.category, (negativeCategoryPenalty.get(item.category) ?? 0) + 1.4);
      for (const tag of item.tags) addMap(negativeTopicPenalty, tag.toLowerCase(), 1.1);
    }
  }

  for (const ev of profile?.engagements ?? []) {
    const ageMs = Math.max(0, now - ev.at);
    const decay = Math.pow(0.5, ageMs / HALF_LIFE_MS);
    const baseStrength = (ACTION_STRENGTH[ev.action] ?? 0.5) * decay;
    if (ev.action === 'not_interested') {
      negativeCategoryPenalty.set(ev.category, (negativeCategoryPenalty.get(ev.category) ?? 0) + baseStrength);
      for (const tag of ev.tags) addMap(negativeTopicPenalty, tag.toLowerCase(), baseStrength * 0.85);
      continue;
    }
    if (ev.action === 'view' || ev.action === 'dwell') {
      viewedIds.add(ev.itemId);
    }
    if (ev.action === 'remix') {
      remixedIds.add(ev.itemId);
    }
    const dwellFactor = ev.action === 'dwell' && ev.dwellMs ? Math.min(2.0, 0.6 + ev.dwellMs / 30_000) : 1;
    const weight = baseStrength * dwellFactor;
    positiveSignalMass += weight;
    categoryAffinity.set(ev.category, (categoryAffinity.get(ev.category) ?? 0) + weight);
    for (const tag of ev.tags) addMap(topicAffinity, tag.toLowerCase(), weight * 0.8);
    addMap(authorAffinity, ev.authorId, weight * 0.75);
  }

  let sqSum = 0;
  for (const val of categoryAffinity.values()) sqSum += val * val;
  for (const val of topicAffinity.values()) sqSum += val * val;
  for (const val of authorAffinity.values()) sqSum += val * val;

  return {
    viewerId: profile?.viewerId ?? 'local',
    followedCategories,
    followedTopics,
    followedAuthors,
    likedIds,
    bookmarkedIds,
    notInterestedIds,
    remixedIds,
    viewedIds,
    categoryAffinity,
    topicAffinity,
    authorAffinity,
    negativeCategoryPenalty,
    negativeTopicPenalty,
    hasExplicitFollows: followedCategories.size > 0 || followedTopics.size > 0 || followedAuthors.size > 0,
    personalizationAlpha: clamp01(1 - Math.exp(-positiveSignalMass / 4.5)),
    normAffinityMagnitude: Math.sqrt(sqSum) || 1,
  };
}

function computeCosineSimilarity(item: HtmlCommunityItem, ctx: HydratedUserContext): number {
  let dot = 0;
  let itemSq = 1; // category unit weight = 1
  dot += (ctx.categoryAffinity.get(item.category) ?? 0) * 1;
  dot += (ctx.authorAffinity.get(item.authorId) ?? 0) * 0.75;
  itemSq += 0.75 * 0.75;
  for (const rawTag of item.tags) {
    const tag = rawTag.toLowerCase();
    dot += (ctx.topicAffinity.get(tag) ?? 0) * 0.8;
    itemSq += 0.8 * 0.8;
  }
  if (dot <= 0) return 0;
  return clamp01(dot / (Math.sqrt(itemSq) * ctx.normAffinityMagnitude));
}

/**
 * Stage 2 (Multi-Source Retrieval): splits candidates into In-Network (explicit follows
 * & remix lineage) and Out-of-Network (Two-Tower cosine affinity + quality discovery).
 */
export function retrieveCandidates(
  corpus: readonly HtmlCommunityItem[],
  ctx: HydratedUserContext,
): RetrievedCandidate[] {
  const results: RetrievedCandidate[] = [];
  for (const item of corpus) {
    const matchesFollow =
      ctx.followedCategories.has(item.category)
      || ctx.followedAuthors.has(item.authorId)
      || item.tags.some(tag => ctx.followedTopics.has(tag.toLowerCase()))
      || (item.remixOfId ? ctx.remixedIds.has(item.remixOfId) : false);

    const similarityScore = computeCosineSimilarity(item, ctx);
    const hasAffinity =
      similarityScore > 0.05
      || (ctx.categoryAffinity.get(item.category) ?? 0) > 0
      || (ctx.authorAffinity.get(item.authorId) ?? 0) > 0;

    let retrievalSource: RetrievalSource = 'out_of_network';
    if (matchesFollow && hasAffinity) retrievalSource = 'both';
    else if (matchesFollow) retrievalSource = 'in_network';

    results.push({ item, retrievalSource, similarityScore });
  }
  return results;
}

/**
 * Stage 3 (Pre-Scoring Filters): hard moderation gate + explicit user blocks +
 * requested facet filters (`category`, `topic`, `query`, `followingOnly`, `excludeIds`).
 */
export function applyPreScoringFilters(
  candidates: readonly RetrievedCandidate[],
  ctx: HydratedUserContext,
  options: {
    category?: HtmlCommunityCategory | 'all';
    topic?: string;
    query?: string;
    followingOnly?: boolean;
    excludeIds?: ReadonlySet<string>;
  } = {},
): RetrievedCandidate[] {
  const q = options.query?.trim().toLowerCase() ?? '';
  const topicFilter = options.topic?.trim().toLowerCase() ?? '';
  return candidates.filter(({ item, retrievalSource }) => {
    if (!isVisibleInPublicHtmlCommunity(item)) return false;
    if (ctx.notInterestedIds.has(item.id)) return false;
    if (options.excludeIds?.has(item.id)) return false;
    if (options.category && options.category !== 'all' && item.category !== options.category) return false;
    if (topicFilter && !item.tags.some(tag => tag.toLowerCase() === topicFilter)) return false;
    if (options.followingOnly && retrievalSource === 'out_of_network') return false;
    if (q) {
      const text = [
        item.title,
        item.description,
        item.authorName,
        item.category,
        ...item.tags,
        item.i18n?.['zh-CN']?.title ?? '',
        item.i18n?.['zh-CN']?.description ?? '',
      ].join(' ').toLowerCase();
      if (!text.includes(q)) return false;
    }
    return true;
  });
}

function queryMatchBonus(item: HtmlCommunityItem, query?: string): number {
  const q = query?.trim().toLowerCase();
  if (!q) return 0;
  const title = item.title.toLowerCase();
  if (title === q) return 0.35;
  if (title.includes(q)) return 0.22;
  if (item.tags.some(tag => tag.toLowerCase().includes(q))) return 0.16;
  return 0.08;
}

/**
 * Stage 4 (Candidate-Isolated Multi-Action Weighted Scorer — Phoenix style):
 * Computes per-action probabilities for each candidate in complete isolation from other candidates.
 */
export function scoreCandidate(
  candidate: RetrievedCandidate,
  ctx: HydratedUserContext,
  options: { now?: number; query?: string } = {},
): ScoredCandidate {
  const { item, retrievalSource, similarityScore } = candidate;
  const now = options.now ?? Date.now();
  const catAff = ctx.categoryAffinity.get(item.category) ?? 0;
  const authorAff = ctx.authorAffinity.get(item.authorId) ?? 0;
  const topicAff = item.tags.reduce((acc, t) => acc + (ctx.topicAffinity.get(t.toLowerCase()) ?? 0), 0);
  const negCat = ctx.negativeCategoryPenalty.get(item.category) ?? 0;
  const negTopic = item.tags.reduce((acc, t) => acc + (ctx.negativeTopicPenalty.get(t.toLowerCase()) ?? 0), 0);

  const qualityPrior = clamp01(item.qualityScore / 100);
  const views = Math.max(0, item.stats.views + item.stats.plays);
  const reactionSum = Object.values(item.stats.reactions).reduce((a, b) => a + b, 0);
  // Bayesian-smoothed rates prevent low-view synthetic templates from skewing pLike/pRemix.
  const likeRate = clamp01((item.stats.likes + reactionSum * 0.5 + 12) / (views + 250));
  const remixRate = clamp01((item.stats.remixes + 4) / (views + 250));
  const shareRate = clamp01((item.stats.shares + item.stats.comments * 0.7 + 4) / (views + 250));

  const pClick = clamp01(
    sigmoid(
      -0.8
      + qualityPrior * 1.0
      + similarityScore * 2.4
      + Math.min(catAff, 6) * 0.55
      + Math.min(topicAff, 6) * 0.3
      + Math.min(authorAff, 5) * 0.35,
    ) + queryMatchBonus(item, options.query),
  );
  const pDwell = clamp01(
    sigmoid(-0.9 + qualityPrior * 0.95 + Math.min(catAff * 0.55 + topicAff * 0.42, 6) * 0.45),
  );
  const pLike = clamp01(
    sigmoid(-1.2 + likeRate * 4.5 + Math.min(topicAff * 0.42 + authorAff * 0.48, 6) * 0.4 + qualityPrior * 0.45),
  );
  const pRemix = item.allowRemix
    ? clamp01(sigmoid(-1.35 + remixRate * 5.0 + Math.min(catAff * 0.5 + topicAff * 0.4, 5) * 0.4))
    : 0.02;
  const pShare = clamp01(
    sigmoid(-1.5 + shareRate * 4.8 + Math.min(authorAff, 5) * 0.45 + qualityPrior * 0.4),
  );
  const pNegative = clamp01(sigmoid(-2.4 + negCat * 0.9 + negTopic * 0.65) - (negCat === 0 && negTopic === 0 ? 0.08 : 0));

  const ageDays = Math.max(0, (now - item.publishedAt) / DAY_MS);
  const freshnessBoost = 0.45 * Math.exp(-ageDays / 21);
  const featuredBoost = item.moderationStatus === 'featured' ? HTML_RANKING_WEIGHTS.featuredBoost : 0;
  const inNetworkBonus = retrievalSource === 'in_network' || retrievalSource === 'both' ? HTML_RANKING_WEIGHTS.inNetworkBonus : 0;
  const affinityBonus = Math.min(2.4, catAff * 0.35 + topicAff * 0.25 + authorAff * 0.25);
  const negativePenalty = HTML_RANKING_WEIGHTS.negative * pNegative;

  const baseScore =
    HTML_RANKING_WEIGHTS.click * pClick
    + HTML_RANKING_WEIGHTS.dwell * pDwell
    + HTML_RANKING_WEIGHTS.like * pLike
    + HTML_RANKING_WEIGHTS.remix * pRemix
    + HTML_RANKING_WEIGHTS.share * pShare
    + negativePenalty
    + featuredBoost
    + freshnessBoost
    + inNetworkBonus
    + affinityBonus;

  let recommendReason: HtmlRecommendReason = 'fresh_discovery';
  if (ctx.followedAuthors.has(item.authorId)) {
    recommendReason = 'followed_author';
  } else if (item.tags.some(tag => ctx.followedTopics.has(tag.toLowerCase()))) {
    recommendReason = 'followed_topic';
  } else if (ctx.followedCategories.has(item.category)) {
    recommendReason = 'followed_category';
  } else if (ctx.remixedIds.size > 0 && catAff >= 1.5 && pRemix >= 0.35) {
    recommendReason = 'similar_to_remixed';
  } else if ((ctx.likedIds.size > 0 || ctx.bookmarkedIds.size > 0) && similarityScore >= 0.18) {
    recommendReason = 'similar_to_liked';
  } else if (ctx.viewedIds.size > 0 && !ctx.viewedIds.has(item.id) && (catAff >= 0.7 || similarityScore >= 0.16)) {
    recommendReason = 'similar_to_viewed';
  } else if (item.moderationStatus === 'featured') {
    recommendReason = 'featured';
  } else if (item.stats.likes + item.stats.remixes * 2 >= 20) {
    recommendReason = 'trending';
  }

  return {
    ...candidate,
    predictions: { pClick, pDwell, pLike, pRemix, pShare, pNegative },
    baseScore,
    negativePenalty,
    recommendReason,
  };
}

/**
 * Stage 5 (Post-Fusion Multipliers & Anti-Clump Selection):
 * Applies `authorDiversity` & `oon` multipliers, deterministic `xoshiro128**` exploration
 * jitter, and a sliding anti-clump pass preventing repetitive authors or category streaks.
 */
export function selectRankedFeed(
  scored: readonly ScoredCandidate[],
  ctx: HydratedUserContext,
  options: {
    sort: HtmlCommunitySortMode;
    limit: number;
    offset?: number;
    seed?: string;
    hasQuery?: boolean;
    singleCategory?: boolean;
    now?: number;
  },
): { items: HtmlCommunityItem[]; total: number; nextOffset: number | null } {
  const now = options.now ?? Date.now();
  const total = scored.length;
  const offset = Math.max(0, options.offset ?? 0);
  const limit = Math.max(1, options.limit);
  if (total === 0) {
    return { items: [], total: 0, nextOffset: null };
  }

  if (options.sort === 'latest') {
    const sorted = [...scored]
      .sort((a, b) => b.item.publishedAt - a.item.publishedAt || b.baseScore - a.baseScore)
      .slice(offset, offset + limit)
      .map(entry => ({
        ...entry.item,
        recommendReason: entry.recommendReason,
        rankingScore: Number(entry.baseScore.toFixed(4)),
      }));
    return {
      items: sorted,
      total,
      nextOffset: offset + sorted.length < total ? offset + sorted.length : null,
    };
  }

  if (options.sort === 'trending') {
    const sorted = [...scored]
      .sort((a, b) => computeTrendingScore(b.item, now) - computeTrendingScore(a.item, now))
      .slice(offset, offset + limit)
      .map(entry => ({
        ...entry.item,
        recommendReason: (entry.item.moderationStatus === 'featured' ? 'featured' : 'trending') as HtmlRecommendReason,
        rankingScore: Number(computeTrendingScore(entry.item, now).toFixed(4)),
      }));
    return {
      items: sorted,
      total,
      nextOffset: offset + sorted.length < total ? offset + sorted.length : null,
    };
  }

  // 'for_you' and 'following': adaptive Explore -> Exploit with xoshiro128** + multi-bucket diversity.
  const rng = seedXoshiro128ss(options.seed?.trim() || `${ctx.viewerId}:default`);
  const alpha = ctx.personalizationAlpha;
  const exploitWeight = options.hasQuery ? 0.95 : 0.32 + 0.68 * alpha;
  const exploreSpan = options.hasQuery ? 0.15 : 2.8 * (1 - 0.78 * alpha);

  type JitteredCandidate = {
    entry: ScoredCandidate;
    oonMultiplier: number;
    jitteredScore: number;
  };

  const buckets = new Map<HtmlCommunityCategory, JitteredCandidate[]>();
  let totalRemaining = 0;

  for (const entry of scored) {
    const positiveCore = Math.max(0.05, entry.baseScore - entry.negativePenalty);
    const oonMultiplier = entry.retrievalSource === 'out_of_network' && ctx.hasExplicitFollows ? 0.86 : 1.0;
    const seenMultiplier = ctx.viewedIds.has(entry.item.id) ? 0.72 : 1.0;
    const exploreTerm = rng() * exploreSpan;
    const scaledPositive = Math.max(0.05, positiveCore * exploitWeight + exploreTerm) * oonMultiplier * seenMultiplier;
    const jitteredScore = scaledPositive + entry.negativePenalty * 1.4;

    const arr = buckets.get(entry.item.category);
    const candidate: JitteredCandidate = { entry, oonMultiplier, jitteredScore };
    if (arr) arr.push(candidate);
    else buckets.set(entry.item.category, [candidate]);
    totalRemaining += 1;
  }

  const bucketOrder: HtmlCommunityCategory[] = [];
  for (const [cat, arr] of buckets.entries()) {
    arr.sort((a, b) => b.jitteredScore - a.jitteredScore);
    bucketOrder.push(cat);
  }

  const ordered: HtmlCommunityItem[] = [];
  const authorCounts = new Map<string, number>();
  const categoryCounts = new Map<HtmlCommunityCategory, number>();
  const targetCount = Math.min(totalRemaining, offset + limit);

  while (ordered.length < targetCount && totalRemaining > 0) {
    const prev1 = ordered[ordered.length - 1];
    const prev2 = ordered[ordered.length - 2];
    const sameCatStreak = Boolean(prev1 && prev2 && prev1.category === prev2.category);

    let bestBucketCat: HtmlCommunityCategory | null = null;
    let bestBucketIdx = 0;
    let bestCandidate: JitteredCandidate | null = null;
    let bestEffective = -Infinity;
    let bestMultiplier: PostFusionMultiplier = { authorDiversity: 1, oon: 1 };

    // Multi-bucket frontier ensures every category participates without Top-48 starvation.
    for (const cat of bucketOrder) {
      const arr = buckets.get(cat);
      if (!arr || arr.length === 0) continue;
      const sliceLimit = Math.min(arr.length, 12);
      for (let i = 0; i < sliceLimit; i++) {
        const cand = arr[i]!;
        const seenAuthor = authorCounts.get(cand.entry.item.authorId) ?? 0;
        const authorDiversity = 0.14 + 0.86 * Math.pow(0.45, seenAuthor);
        const multiplier: PostFusionMultiplier = {
          authorDiversity,
          oon: cand.oonMultiplier,
        };

        const seenCategory = !options.singleCategory ? (categoryCounts.get(cand.entry.item.category) ?? 0) : 0;
        let penalty = prev1 && prev1.authorId === cand.entry.item.authorId ? 0.35 : 1.0;
        if (ordered.slice(-3).some(prev => prev.authorId === cand.entry.item.authorId)) {
          penalty *= 0.35;
        }
        if (ordered.length < 12 && seenAuthor > 0) {
          penalty *= !options.singleCategory && seenCategory === 0 && alpha < 0.35 ? 0.55 : 0.14;
        }
        if (!options.singleCategory) {
          if (alpha < 0.35) {
            const categoryDiversity = seenCategory === 0 ? 1.85 : 0.30 + 0.70 * Math.pow(0.50, seenCategory);
            penalty *= categoryDiversity;
            if (prev1 && prev1.category === cand.entry.item.category) penalty *= 0.35;
            if (sameCatStreak && prev1!.category === cand.entry.item.category) penalty *= 0.20;
          } else {
            const categoryDiversity = 0.55 + 0.45 * Math.pow(0.75, seenCategory);
            penalty *= categoryDiversity;
            if (prev1 && prev1.category === cand.entry.item.category) penalty *= 0.82;
            if (sameCatStreak && prev1!.category === cand.entry.item.category) penalty *= 0.45;
          }
        }

        const effectiveScore =
          cand.jitteredScore >= 0
            ? cand.jitteredScore * multiplier.authorDiversity * penalty
            : cand.jitteredScore / Math.max(0.1, multiplier.authorDiversity * penalty);

        if (effectiveScore > bestEffective) {
          bestEffective = effectiveScore;
          bestBucketCat = cat;
          bestBucketIdx = i;
          bestCandidate = cand;
          bestMultiplier = multiplier;
        }
      }
    }

    if (!bestCandidate || !bestBucketCat) break;
    buckets.get(bestBucketCat)!.splice(bestBucketIdx, 1);
    totalRemaining -= 1;

    authorCounts.set(
      bestCandidate.entry.item.authorId,
      (authorCounts.get(bestCandidate.entry.item.authorId) ?? 0) + 1,
    );
    categoryCounts.set(
      bestCandidate.entry.item.category,
      (categoryCounts.get(bestCandidate.entry.item.category) ?? 0) + 1,
    );
    ordered.push({
      ...bestCandidate.entry.item,
      recommendReason: bestCandidate.entry.recommendReason,
      rankingScore: Number(
        (bestCandidate.entry.baseScore * bestMultiplier.authorDiversity * bestMultiplier.oon).toFixed(4),
      ),
    });
  }

  const page = ordered.slice(offset, offset + limit);
  return {
    items: page,
    total,
    nextOffset: offset + page.length < total ? offset + page.length : null,
  };
}

export function computeTrendingScore(item: HtmlCommunityItem, now = Date.now()): number {
  const { views, plays, likes, remixes, comments, shares, reactions } = item.stats;
  const reactionTotal = Object.values(reactions).reduce((a, b) => a + b, 0);
  const engagement =
    likes * 3
    + remixes * 6
    + shares * 4.5
    + comments * 3.5
    + reactionTotal * 1.5
    + Math.log1p(views + plays) * 2
    + (item.moderationStatus === 'featured' ? 25 : 0)
    + item.qualityScore * 0.4;
  const ageDays = Math.max(0.5, (now - item.publishedAt) / DAY_MS);
  return engagement / Math.pow(ageDays + 2, 0.85);
}

/**
 * Full 5-stage `x-algorithm` entry point returning a ranked, filtered, and diversified feed slice.
 */
export function rankHtmlCommunityFeed(
  corpus: readonly HtmlCommunityItem[],
  profile: Partial<HtmlUserProfile> | null | undefined,
  options: {
    sort?: HtmlCommunitySortMode;
    category?: HtmlCommunityCategory | 'all';
    topic?: string;
    query?: string;
    limit?: number;
    offset?: number;
    seed?: string;
    excludeIds?: ReadonlySet<string>;
    studioHints?: readonly string[];
    now?: number;
  } = {},
): { items: HtmlCommunityItem[]; total: number; nextOffset: number | null; categoryCounts: Record<string, number> } {
  const now = options.now ?? Date.now();
  const sort = options.sort ?? 'for_you';
  const itemIndex = new Map(corpus.map(item => [item.id, item]));
  const ctx = hydrateRankingContext(profile, { now, studioHints: options.studioHints, itemIndex });
  const retrieved = retrieveCandidates(corpus, ctx);

  // Compute category counts over moderation-clean, non-muted corpus before narrowing to one category tab.
  const baseVisible = applyPreScoringFilters(retrieved, ctx, {
    topic: options.topic,
    query: options.query,
    followingOnly: sort === 'following',
    excludeIds: options.excludeIds,
  });
  const categoryCounts: Record<string, number> = { all: baseVisible.length };
  for (const { item } of baseVisible) {
    categoryCounts[item.category] = (categoryCounts[item.category] ?? 0) + 1;
  }

  const filtered = options.category && options.category !== 'all'
    ? baseVisible.filter(({ item }) => item.category === options.category)
    : baseVisible;

  const scored = filtered.map(candidate => scoreCandidate(candidate, ctx, { now, query: options.query }));
  const selected = selectRankedFeed(scored, ctx, {
    sort,
    limit: options.limit ?? 24,
    offset: options.offset ?? 0,
    seed: options.seed,
    hasQuery: Boolean(options.query?.trim()),
    singleCategory: Boolean(options.category && options.category !== 'all'),
    now,
  });

  return {
    ...selected,
    categoryCounts,
  };
}

export function computeHotHtmlItems(
  corpus: readonly HtmlCommunityItem[],
  windowDays: number,
  limit = 5,
  now = Date.now(),
): HtmlCommunityHotBoardItem[] {
  const visible = corpus.filter(item => isVisibleInPublicHtmlCommunity(item));
  const isMonthly = windowDays > 7;

  const scored = visible.map(item => {
    const ageDays = Math.max(0, (now - item.publishedAt) / DAY_MS);
    const hasCover = Boolean(item.coverUrl && item.coverUrl.trim()) || item.sourceKind === 'curated-game';
    const reactionCount = Object.values(item.stats.reactions).reduce((a, b) => a + b, 0);
    const weeklyEngagement =
      item.stats.likes * 0.9
      + item.stats.remixes * 8
      + item.stats.comments * 5
      + item.stats.shares * 4
      + reactionCount * 2
      + (item.stats.views + item.stats.plays) * 0.02;
    const weeklyScore = (weeklyEngagement / Math.pow(ageDays + 1.5, 1.35)) + item.qualityScore * 0.35;
    const monthlyEngagement =
      item.stats.likes * 2.2
      + item.stats.remixes * 10
      + item.stats.shares * 4
      + item.stats.comments * 3
      + reactionCount * 1.5
      + (item.stats.views + item.stats.plays) * 0.05;
    const monthlyScore = (monthlyEngagement / Math.pow(ageDays + 14, 0.25)) + item.qualityScore * 0.2;
    const score = Math.round(isMonthly ? monthlyScore : weeklyScore);
    return {
      item,
      hasCover,
      score,
    };
  });

  // Sort by cover availability (so leaderboard rows always showcase real artwork when available),
  // then by window-specific score.
  scored.sort((a, b) => {
    if (a.hasCover !== b.hasCover) return a.hasCover ? -1 : 1;
    return b.score - a.score;
  });

  // Enforce author diversity in the leaderboard so one studio never monopolizes all 5 slots.
  const picked: typeof scored = [];
  const seenAuthors = new Set<string>();
  const deferred: typeof scored = [];

  for (const entry of scored) {
    if (picked.length >= limit) break;
    const authorKey = entry.item.authorId || entry.item.authorName;
    if (!seenAuthors.has(authorKey)) {
      seenAuthors.add(authorKey);
      picked.push(entry);
    } else {
      deferred.push(entry);
    }
  }
  for (const entry of deferred) {
    if (picked.length >= limit) break;
    picked.push(entry);
  }

  return picked.map(({ item, score }) => ({
    id: item.id,
    title: item.title,
    category: item.category,
    authorName: item.authorName,
    coverUrl: item.coverUrl ?? null,
    sourceKind: item.sourceKind,
    score,
    likes: item.stats.likes,
    views: item.stats.views + item.stats.plays,
    remixes: item.stats.remixes,
  }));
}

export function computeHotHtmlTopics(
  corpus: readonly HtmlCommunityItem[],
  limit = 14,
  now = Date.now(),
): HtmlCommunityHotTopic[] {
  const map = new Map<string, { count: number; heat: number }>();
  for (const item of corpus) {
    if (!isVisibleInPublicHtmlCommunity(item)) continue;
    const score = computeTrendingScore(item, now);
    for (const rawTag of item.tags) {
      const tag = rawTag.toLowerCase();
      const prev = map.get(tag) ?? { count: 0, heat: 0 };
      prev.count += 1;
      prev.heat += score;
      map.set(tag, prev);
    }
  }
  return [...map.entries()]
    .map(([tag, info]) => ({ tag, count: info.count, heat: Math.round(info.heat) }))
    .sort((a, b) => b.heat - a.heat || b.count - a.count)
    .slice(0, limit);
}

export function computeSuggestedAuthors(
  corpus: readonly HtmlCommunityItem[],
  limit = 6,
): HtmlCommunitySuggestedAuthor[] {
  const map = new Map<string, {
    authorId: string;
    authorName: string;
    authorAvatar: string | null;
    itemCount: number;
    totalLikes: number;
    categories: Map<HtmlCommunityCategory, number>;
  }>();
  for (const item of corpus) {
    if (!isVisibleInPublicHtmlCommunity(item)) continue;
    const entry = map.get(item.authorId) ?? {
      authorId: item.authorId,
      authorName: item.authorName,
      authorAvatar: item.authorAvatar ?? null,
      itemCount: 0,
      totalLikes: 0,
      categories: new Map(),
    };
    if (!entry.authorAvatar && item.authorAvatar) {
      entry.authorAvatar = item.authorAvatar;
    }
    entry.itemCount += 1;
    entry.totalLikes += item.stats.likes;
    entry.categories.set(item.category, (entry.categories.get(item.category) ?? 0) + 1);
    map.set(item.authorId, entry);
  }
  return [...map.values()]
    .map((entry) => {
      let primaryCategory: HtmlCommunityCategory = 'other';
      let topCount = -1;
      for (const [cat, count] of entry.categories.entries()) {
        if (count > topCount) {
          topCount = count;
          primaryCategory = cat;
        }
      }
      return {
        authorId: entry.authorId,
        authorName: entry.authorName,
        authorAvatar: entry.authorAvatar,
        itemCount: entry.itemCount,
        totalLikes: entry.totalLikes,
        primaryCategory,
      };
    })
    .sort((a, b) => b.totalLikes - a.totalLikes || b.itemCount - a.itemCount)
    .slice(0, limit);
}
