import { Dialog } from '@base-ui/react/dialog';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  HTML_COMMUNITY_CATEGORY_META,
  type HtmlCommunityCategory,
  type HtmlCommunityFeedResponse,
  type HtmlCommunityItem,
  type HtmlCommunitySortMode,
  type HtmlRecommendReason,
} from '../../../../shared/html-community';
import { MCP_STATUS_API, type McpHttpStatus } from '../../../../shared/mcp-http';
import { Menu, MenuItem, MenuSeparator } from '../../components/ui/Menu';
import { Skeleton } from '../../components/ui/Skeleton';
import { useI18n } from '../../i18n/I18n';
import { RemixIcon } from '../../icons/RemixIcons';
import { useIntegrationInfo } from '../useIntegrationInfo';
import { HtmlCommunityDetailModal } from './HtmlCommunityDetailModal';
import { HtmlActiveFilterBar, HtmlCommunityDock } from './HtmlCommunityDock';
import { HtmlCommunityUploadDialog } from './HtmlCommunityUploadDialog';
import { HtmlItemThumb, hasRichHtmlVisual, resolveHtmlCoverSrc } from './HtmlItemThumb';
import { htmlCommunityClient, createHtmlFeedSessionSeed, localizeHtmlItem } from './htmlCommunityClient';
import { buildHtmlCommunityMcpSnippets, type HtmlMcpTabId } from './htmlCommunityMcp';
import {
  assignUniquePixelAvatars,
  CATEGORY_VISUAL_META,
  CreatorAvatar,
  formatCompactMetric,
  formatRelativeTime,
} from './htmlCommunityVisuals';
import { extractDroppedFiles, looksLikePasteableHtml } from './htmlDropIngestion';
import './htmlCommunity.css';

function LeaderboardRowThumb({
  id,
  title,
  category,
  coverUrl,
  sourceKind,
}: {
  id: string;
  title: string;
  category: HtmlCommunityCategory;
  coverUrl?: string | null;
  sourceKind?: HtmlCommunityItem['sourceKind'];
  fallbackIcon?: string;
}) {
  const [broken, setBroken] = useState(false);
  const src = resolveHtmlCoverSrc({ id, coverUrl: coverUrl ?? null, sourceKind: sourceKind ?? 'user-published' });
  return (
    <span className="om-html-hot-thumb" data-category={category}>
      {src && !broken ? (
        <img src={src} alt={title} loading="lazy" onError={() => setBroken(true)} />
      ) : (
        <CreatorAvatar authorId={id} authorName={title} size="md" />
      )}
    </span>
  );
}

const HTML_FEED_PAGE_SIZE = 21;
const INITIAL_SKELETON_COUNT = 6;
const APPEND_SKELETON_COUNT = 3;

function HtmlCardSkeleton() {
  return (
    <article className="om-html-card om-html-card-skeleton" aria-hidden="true">
      <div className="om-html-thumb-stage">
        <Skeleton className="om-html-skeleton-thumb" />
      </div>
      <div className="om-html-card-body">
        <Skeleton className="om-html-skeleton-title" />
        <Skeleton className="om-html-skeleton-desc" />
        <div className="om-html-skeleton-chips">
          <Skeleton className="om-html-skeleton-chip" />
          <Skeleton className="om-html-skeleton-chip" />
        </div>
        <div className="om-html-skeleton-actions">
          <div className="om-html-skeleton-meta-author">
            <Skeleton className="om-html-skeleton-avatar" />
            <Skeleton className="om-html-skeleton-author" />
          </div>
          <Skeleton className="om-html-skeleton-btn" />
        </div>
      </div>
    </article>
  );
}

const REASON_META: Partial<Record<HtmlRecommendReason, { label: string; icon: string }>> = {
  followed_category: { label: 'Followed category', icon: 'apps-2-line' },
  followed_topic: { label: 'Topic match', icon: 'fire-line' },
  followed_author: { label: 'Followed creator', icon: 'user-3-line' },
  similar_to_remixed: { label: 'Similar to your remixes', icon: 'sparkling-fill' },
  similar_to_liked: { label: 'Based on your likes', icon: 'thumb-up-line' },
  similar_to_viewed: { label: 'Based on your recent views', icon: 'eye-line' },
};

export function HtmlCommunityPage({
  initialItemId,
  onItemRouteChange,
  onRemixItem,
  onOpenProfile,
  onOpenMcp,
  onNotify,
}: {
  initialItemId?: string | null;
  onItemRouteChange?: (itemId: string | null) => void;
  onRemixItem: (item: HtmlCommunityItem) => void;
  onOpenProfile: () => void;
  onOpenMcp: () => void;
  onNotify?: (message: string, variant?: 'info' | 'error') => void;
}) {
  const { t, locale } = useI18n();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [sort, setSort] = useState<HtmlCommunitySortMode>('for_you');
  const [category, setCategory] = useState<HtmlCommunityCategory | 'all'>('all');
  const [topic, setTopic] = useState<string>('');
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [feed, setFeed] = useState<HtmlCommunityFeedResponse | null>(null);
  const [items, setItems] = useState<HtmlCommunityItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState(false);
  const [hotWindow, setHotWindow] = useState<'7d' | '30d'>('7d');
  const [uploadOpen, setUploadOpen] = useState(false);
  const [droppedFiles, setDroppedFiles] = useState<File[] | null>(null);
  const [pastedHtml, setPastedHtml] = useState<string | null>(null);
  const [pageDragging, setPageDragging] = useState(false);
  const [draggingHero, setDraggingHero] = useState(false);
  const [detailId, setDetailIdState] = useState<string | null>(initialItemId ?? null);
  const setDetailId = useCallback((nextId: string | null) => {
    setDetailIdState(nextId);
    onItemRouteChange?.(nextId);
  }, [onItemRouteChange]);
  const [mcpModalOpen, setMcpModalOpen] = useState(false);
  const [mcpTab, setMcpTab] = useState<HtmlMcpTabId>('prompt');
  const [copiedMcp, setCopiedMcp] = useState(false);
  const [copiedEndpoint, setCopiedEndpoint] = useState(false);
  const [mcpStatus, setMcpStatus] = useState<McpHttpStatus | null>(null);
  const { info: integrationInfo } = useIntegrationInfo();
  const dragDepthRef = useRef(0);
  const requestSeqRef = useRef(0);
  const loadingMoreRef = useRef(false);
  const inFlightCursorRef = useRef<string | null>(null);
  const loadMoreSentinelRef = useRef<HTMLDivElement | null>(null);
  const [feedSessionSeed] = useState(() => createHtmlFeedSessionSeed());

  useEffect(() => {
    setDetailIdState(initialItemId ?? null);
  }, [initialItemId]);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(query.trim()), 200);
    return () => clearTimeout(timer);
  }, [query]);

  const loadFeed = useCallback(async (cursor?: string | null, options?: { silent?: boolean }) => {
    const append = Boolean(cursor);
    const silent = Boolean(options?.silent);
    if (append) {
      if (loadingMoreRef.current || inFlightCursorRef.current === cursor) return;
      loadingMoreRef.current = true;
      inFlightCursorRef.current = cursor ?? null;
      setLoadingMore(true);
      setLoadMoreError(false);
    } else {
      requestSeqRef.current += 1;
      loadingMoreRef.current = false;
      inFlightCursorRef.current = null;
      if (!silent) {
        setLoading(true);
      }
      setLoadingMore(false);
      setLoadError(false);
      setLoadMoreError(false);
    }
    const seq = requestSeqRef.current;

    try {
      const res = await htmlCommunityClient.fetchFeed({
        sort,
        category,
        topic: topic || undefined,
        query: debouncedQuery || undefined,
        limit: HTML_FEED_PAGE_SIZE,
        cursor,
        seed: feedSessionSeed,
      });
      if (requestSeqRef.current !== seq) return;
      setFeed(res);
      setItems(prev => {
        if (!append) return res.items;
        const seen = new Set(prev.map(entry => entry.id));
        const incoming = res.items.filter(entry => !seen.has(entry.id));
        return incoming.length > 0 ? [...prev, ...incoming] : prev;
      });
    } catch {
      if (requestSeqRef.current !== seq) return;
      if (append) setLoadMoreError(true);
      else if (!silent) setLoadError(true);
    } finally {
      if (requestSeqRef.current === seq) {
        setLoading(false);
        setLoadingMore(false);
        loadingMoreRef.current = false;
        inFlightCursorRef.current = null;
      }
    }
  }, [sort, category, topic, debouncedQuery, feedSessionSeed]);

  useEffect(() => {
    void loadFeed(null);
  }, [loadFeed]);

  const handleLoadMore = useCallback(() => {
    const cursor = feed?.nextCursor;
    if (!cursor || loading || loadingMoreRef.current || loadMoreError) return;
    void loadFeed(cursor);
  }, [feed?.nextCursor, loadFeed, loadMoreError, loading]);

  // Automatically prefetch the next feed page relative to the scrolling pane height before reaching the bottom.
  useEffect(() => {
    const nextCursor = feed?.nextCursor;
    if (!nextCursor || loading || loadingMore || loadMoreError) return;
    const pane = scrollRef.current;
    const computeLookaheadPx = () => {
      const paneHeight = pane?.clientHeight || (typeof window !== 'undefined' ? window.innerHeight : 0) || 800;
      return Math.max(480, Math.round(paneHeight * 0.9));
    };
    const lookaheadPx = computeLookaheadPx();

    const triggerIfNearBottom = () => {
      const node = loadMoreSentinelRef.current;
      if (!node || !pane) return;
      const paneRect = pane.getBoundingClientRect();
      if (paneRect.height <= 0) return;
      const nodeRect = node.getBoundingClientRect();
      if (nodeRect.top <= paneRect.bottom + computeLookaheadPx()) {
        handleLoadMore();
      }
    };

    let observer: IntersectionObserver | null = null;
    const sentinelNode = loadMoreSentinelRef.current;
    if (typeof IntersectionObserver !== 'undefined' && sentinelNode) {
      observer = new IntersectionObserver(
        entries => {
          if (!entries.some(entry => entry.isIntersecting)) return;
          observer?.disconnect();
          handleLoadMore();
        },
        { root: pane, rootMargin: `0px 0px ${lookaheadPx}px 0px`, threshold: 0 },
      );
      observer.observe(sentinelNode);
    }

    pane?.addEventListener('scroll', triggerIfNearBottom, { passive: true });
    window.addEventListener('resize', triggerIfNearBottom, { passive: true });
    const frameId = typeof window !== 'undefined' ? window.requestAnimationFrame(triggerIfNearBottom) : 0;

    return () => {
      observer?.disconnect();
      pane?.removeEventListener('scroll', triggerIfNearBottom);
      window.removeEventListener('resize', triggerIfNearBottom);
      if (frameId && typeof window !== 'undefined') window.cancelAnimationFrame(frameId);
    };
  }, [feed?.nextCursor, handleLoadMore, items.length, loadMoreError, loading, loadingMore]);

  const toggleFollowCategory = async (cat: HtmlCommunityCategory) => {
    const res = await htmlCommunityClient.updateFollows({ category: cat });
    setFeed(prev => prev ? { ...prev, viewer: { ...prev.viewer, follows: res.follows } } : prev);
    if (sort === 'for_you' || sort === 'following') void loadFeed(null, { silent: true });
  };

  const toggleFollowTopic = async (tag: string) => {
    const prevFollows = feed?.viewer.follows;
    setFeed(prev => {
      if (!prev) return prev;
      const exists = prev.viewer.follows.topics.includes(tag);
      const topics = exists
        ? prev.viewer.follows.topics.filter(t => t !== tag)
        : [...prev.viewer.follows.topics, tag];
      return { ...prev, viewer: { ...prev.viewer, follows: { ...prev.viewer.follows, topics } } };
    });
    try {
      const res = await htmlCommunityClient.updateFollows({ topic: tag });
      setFeed(prev => prev ? { ...prev, viewer: { ...prev.viewer, follows: res.follows } } : prev);
      if (sort === 'following' && items.length === 0) void loadFeed(null, { silent: true });
    } catch {
      if (prevFollows) {
        setFeed(prev => prev ? { ...prev, viewer: { ...prev.viewer, follows: prevFollows } } : prev);
      }
    }
  };

  const toggleFollowAuthor = async (authorId: string) => {
    const prevFollows = feed?.viewer.follows;
    setFeed(prev => {
      if (!prev) return prev;
      const exists = prev.viewer.follows.authors.includes(authorId);
      const authors = exists
        ? prev.viewer.follows.authors.filter(id => id !== authorId)
        : [...prev.viewer.follows.authors, authorId];
      return { ...prev, viewer: { ...prev.viewer, follows: { ...prev.viewer.follows, authors } } };
    });
    try {
      const res = await htmlCommunityClient.updateFollows({ authorId });
      setFeed(prev => prev ? { ...prev, viewer: { ...prev.viewer, follows: res.follows } } : prev);
      if (sort === 'following' && items.length === 0) void loadFeed(null, { silent: true });
    } catch {
      if (prevFollows) {
        setFeed(prev => prev ? { ...prev, viewer: { ...prev.viewer, follows: prevFollows } } : prev);
      }
    }
  };

  const mergeUpdatedItem = (entry: HtmlCommunityItem, updated: HtmlCommunityItem): HtmlCommunityItem => ({
    ...entry,
    ...updated,
    recommendReason: updated.recommendReason ?? entry.recommendReason,
  });

  const handleQuickLike = async (item: HtmlCommunityItem) => {
    const liked = feed?.viewer.likedIds.includes(item.id) ?? false;
    const res = await htmlCommunityClient.interact(item.id, { action: 'like', on: !liked }).catch(() => null);
    if (!res) return;
    setItems(prev => prev.map(entry => (entry.id === item.id ? mergeUpdatedItem(entry, res.item) : entry)));
    setFeed(prev => prev ? { ...prev, viewer: { ...prev.viewer, likedIds: res.viewer.likedIds } } : prev);
  };

  const handleQuickBookmark = async (item: HtmlCommunityItem) => {
    const saved = feed?.viewer.bookmarkedIds.includes(item.id) ?? false;
    const res = await htmlCommunityClient.interact(item.id, { action: 'bookmark', on: !saved }).catch(() => null);
    if (!res) return;
    setFeed(prev => prev ? { ...prev, viewer: { ...prev.viewer, bookmarkedIds: res.viewer.bookmarkedIds } } : prev);
  };

  const handleNotInterested = async (item: HtmlCommunityItem) => {
    await htmlCommunityClient.interact(item.id, { action: 'not_interested' }).catch(() => {});
    setItems(prev => prev.filter(entry => entry.id !== item.id));
    onNotify?.(t('Got it — showing fewer items like this.'), 'info');
  };

  const copyItemLink = async (item: HtmlCommunityItem) => {
    const full = item.shareUrl.startsWith('/') ? `${window.location.origin}${item.shareUrl}` : item.shareUrl;
    await navigator.clipboard.writeText(full).catch(() => {});
    void htmlCommunityClient.interact(item.id, { action: 'share' }).catch(() => {});
    onNotify?.(t('Share link copied'), 'info');
  };

  useEffect(() => {
    const clearDrag = () => {
      dragDepthRef.current = 0;
      setPageDragging(false);
      setDraggingHero(false);
    };
    window.addEventListener('dragend', clearDrag);
    window.addEventListener('drop', clearDrag);
    return () => {
      window.removeEventListener('dragend', clearDrag);
      window.removeEventListener('drop', clearDrag);
    };
  }, []);

  useEffect(() => {
    const onWindowPaste = (e: ClipboardEvent) => {
      if (uploadOpen || detailId || mcpModalOpen) return;
      const target = e.target instanceof HTMLElement ? e.target : document.activeElement instanceof HTMLElement ? document.activeElement : null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) {
        return;
      }
      const text = e.clipboardData?.getData('text/plain') || '';
      if (!looksLikePasteableHtml(text)) return;
      e.preventDefault();
      setDroppedFiles(null);
      setPastedHtml(text);
      setUploadOpen(true);
      onNotify?.(t('Detected HTML from clipboard — ready to publish'), 'info');
    };
    window.addEventListener('paste', onWindowPaste);
    return () => window.removeEventListener('paste', onWindowPaste);
  }, [detailId, mcpModalOpen, onNotify, t, uploadOpen]);

  const showSpotlight = category === 'all' && !topic && !debouncedQuery && sort !== 'following' && items.length >= 6;
  const { spotlightItems, feedItems } = useMemo(() => {
    if (!showSpotlight) return { spotlightItems: [] as HtmlCommunityItem[], feedItems: items };
    const picked: HtmlCommunityItem[] = [];
    const pickedIds = new Set<string>();
    const usedCategories = new Set<HtmlCommunityCategory>();
    const usedAuthors = new Set<string>();
    // Pick diverse visual highlights strictly from the first page so appended batches never shift existing cards.
    const firstPageSlice = items.slice(0, HTML_FEED_PAGE_SIZE);
    const rich = firstPageSlice.filter(hasRichHtmlVisual);
    const pool = rich.length >= 3 ? rich : firstPageSlice;

    // Pick diverse visual highlights across distinct categories and distinct creators first.
    for (const candidate of pool) {
      if (picked.length >= 3) break;
      if (candidate.moderationStatus !== 'featured' && rich.length >= 3) continue;
      if (usedCategories.has(candidate.category) || usedAuthors.has(candidate.authorId)) continue;
      picked.push(candidate);
      pickedIds.add(candidate.id);
      usedCategories.add(candidate.category);
      usedAuthors.add(candidate.authorId);
    }
    for (const candidate of pool) {
      if (picked.length >= 3) break;
      if (pickedIds.has(candidate.id) || usedAuthors.has(candidate.authorId)) continue;
      picked.push(candidate);
      pickedIds.add(candidate.id);
      usedAuthors.add(candidate.authorId);
    }
    for (const candidate of pool) {
      if (picked.length >= 3) break;
      if (pickedIds.has(candidate.id)) continue;
      picked.push(candidate);
      pickedIds.add(candidate.id);
    }
    return {
      spotlightItems: picked,
      feedItems: items.filter(item => !pickedIds.has(item.id)),
    };
  }, [items, showSpotlight]);

  const pageAvatarMap = useMemo(
    () =>
      assignUniquePixelAvatars([
        ...(feed?.suggestedAuthors ?? []).map(author => author.authorId),
        ...spotlightItems.map(item => item.authorId),
        ...feedItems.map(item => item.authorId),
      ]),
    [feed?.suggestedAuthors, feedItems, spotlightItems],
  );

  const hotBoard = hotWindow === '7d' ? (feed?.hotItems7d ?? []) : (feed?.hotItems30d ?? []);
  const followedCategories = new Set(feed?.viewer.follows.categories ?? []);
  const followedTopics = new Set(feed?.viewer.follows.topics ?? []);
  const followedAuthors = new Set(feed?.viewer.follows.authors ?? []);

  const renderCard = (item: HtmlCommunityItem, variant: 'spotlight' | 'feed') => {
    const localized = localizeHtmlItem(item, locale);
    const liked = feed?.viewer.likedIds.includes(item.id) ?? false;
    const saved = feed?.viewer.bookmarkedIds.includes(item.id) ?? false;
    const reasonMeta = sort === 'for_you' && item.recommendReason ? REASON_META[item.recommendReason] : undefined;
    const catMeta = CATEGORY_VISUAL_META[item.category];
    const relTime = formatRelativeTime(item.publishedAt || item.createdAt, locale);

    return (
      <article
        key={item.id}
        className={variant === 'spotlight' ? 'om-html-spotlight-card' : 'om-html-card'}
      >
        <div className="om-html-thumb-stage">
          <Button
            type="button"
            variant="plain"
            className="om-html-card-thumb"
            aria-label={t('Preview {title}', { title: localized.title })}
            onClick={() => setDetailId(item.id)}
          >
            <HtmlItemThumb item={item} title={localized.title} />
          </Button>
          <div className="om-html-card-thumb-overlay">
            <span className="om-html-cat-badge" data-category={item.category}>
              <span className="om-html-cat-badge-icon" aria-hidden="true">
                <RemixIcon name={catMeta.fillIcon} size={12} />
              </span>
              <span>{t(catMeta.label)}</span>
            </span>
            {item.moderationStatus === 'featured' && (
              <span className="om-html-featured-badge">
                <RemixIcon name="sparkling-fill" size={11} />
                <span>{t('Featured')}</span>
              </span>
            )}
          </div>
        </div>

        <div className="om-html-card-body">
          <Button type="button" variant="plain" className="om-html-card-head-btn" onClick={() => setDetailId(item.id)}>
            <div className="om-html-card-head">
              <h3 className="om-html-card-title" title={localized.title}>
                {localized.title}
              </h3>
              {localized.description && (
                <p className="om-html-card-desc">{localized.description}</p>
              )}
            </div>
          </Button>

          <div className="om-html-card-subline">
            <span className="om-html-card-cat-text">{t(catMeta.label)}</span>
            {reasonMeta && (
              <>
                <span className="om-html-card-subline-dot" aria-hidden="true">·</span>
                <span className="om-html-card-reason-note">{t(reasonMeta.label)}</span>
              </>
            )}
          </div>

          {item.tags.length > 0 && (
            <div className="om-html-card-tags">
              {item.tags.slice(0, 3).map(tag => (
                <Button
                  key={tag}
                  type="button"
                  variant="plain"
                  className="om-html-card-tag"
                  data-active={topic === tag || undefined}
                  aria-pressed={topic === tag}
                  onClick={() => setTopic(prev => (prev === tag ? '' : tag))}
                >
                  #{tag}
                </Button>
              ))}
            </div>
          )}

          <div className="om-html-card-meta">
            <span className="om-html-card-author">
              <CreatorAvatar
                authorId={item.authorId}
                authorName={item.authorName}
                avatarUrl={item.authorAvatar}
                avatarSpec={pageAvatarMap.get(item.authorId)}
                size="xs"
              />
              <span className="om-html-author-name" title={item.authorHandle || item.authorName}>
                {item.authorName}
              </span>
            </span>
            <span className="om-html-card-meta-right">
              <span className="om-html-view-stat" title={t('Total Views & Plays')}>
                <RemixIcon name="eye-line" size={12} />
                <span>{formatCompactMetric(item.stats.views + item.stats.plays)}</span>
              </span>
              {relTime && (
                <span className="om-html-card-date">{relTime}</span>
              )}
            </span>
          </div>

          <div className="om-html-card-actions">
            <div className="om-html-card-metrics">
              <Button
                type="button"
                variant="plain"
                className="om-html-stat-btn"
                data-kind="like"
                data-active={liked || undefined}
                aria-label={t('Like')}
                onClick={() => void handleQuickLike(item)}
              >
                <RemixIcon name={liked ? 'thumb-up-fill' : 'thumb-up-line'} size={13} />
                <span>{formatCompactMetric(item.stats.likes)}</span>
              </Button>
              <Button
                type="button"
                variant="plain"
                className="om-html-stat-btn"
                data-kind="comment"
                aria-label={t('Comments ({count})', { count: item.stats.comments })}
                onClick={() => setDetailId(item.id)}
              >
                <RemixIcon name="chat-1-line" size={13} />
                <span>{formatCompactMetric(item.stats.comments)}</span>
              </Button>
            </div>

            <span className="om-html-card-action-spacer" />

            <IconButton
              type="button"
              size="sm"
              variant="plain"
              className="om-html-bookmark-btn"
              data-active={saved || undefined}
              aria-label={t(saved ? 'Saved' : 'Save')}
              onClick={() => void handleQuickBookmark(item)}
              icon={<RemixIcon name={saved ? 'bookmark-fill' : 'bookmark-line'} size={14} />}
            />

            {item.allowRemix ? (
              <Button
                type="button"
                size="sm"
                variant="plain"
                className="om-html-card-remix-btn"
                onClick={() => {
                  void htmlCommunityClient.interact(item.id, { action: 'remix' }).catch(() => {});
                  onRemixItem(item);
                }}
              >
                <RemixIcon name="sparkling-line" size={13} />
                <span>{t('Remix')}</span>
                {item.stats.remixes > 0 && (
                  <span className="om-html-remix-count">{formatCompactMetric(item.stats.remixes)}</span>
                )}
              </Button>
            ) : (
              <Button
                type="button"
                size="sm"
                variant="plain"
                className="om-html-card-primary-btn"
                onClick={() => setDetailId(item.id)}
              >
                <RemixIcon name="play-circle-line" size={13} />
                <span>{t('Open')}</span>
              </Button>
            )}

            <Menu
              align="end"
              aria-label={t('More actions')}
              trigger={
                <IconButton
                  type="button"
                  size="sm"
                  variant="plain"
                  className="om-html-card-more-btn"
                  aria-label={t('More actions')}
                  icon={<RemixIcon name="more-line" size={14} />}
                />
              }
            >
              <MenuItem
                icon={<RemixIcon name="play-circle-line" size={14} />}
                onClick={() => setDetailId(item.id)}
              >
                {t('Open')}
              </MenuItem>
              <MenuItem
                icon={<RemixIcon name={saved ? 'bookmark-fill' : 'bookmark-line'} size={14} />}
                onClick={() => void handleQuickBookmark(item)}
              >
                {t(saved ? 'Saved' : 'Save')}
              </MenuItem>
              <MenuItem
                icon={<RemixIcon name="link" size={14} />}
                onClick={() => void copyItemLink(item)}
              >
                {t('Copy share link')}
              </MenuItem>
              <MenuItem
                icon={<RemixIcon name="user-3-line" size={14} />}
                onClick={() => void toggleFollowAuthor(item.authorId)}
              >
                {followedAuthors.has(item.authorId) ? t('Unfollow creator') : t('Follow creator')}
              </MenuItem>
              <MenuSeparator />
              <MenuItem
                icon={<RemixIcon name="eye-off-line" size={14} />}
                onClick={() => void handleNotInterested(item)}
              >
                {t('Not interested')}
              </MenuItem>
            </Menu>
          </div>
        </div>
      </article>
    );
  };

  useEffect(() => {
    if (!mcpModalOpen) return;
    let cancelled = false;
    void fetch(MCP_STATUS_API)
      .then(res => (res.ok ? res.json() : null))
      .then(data => {
        if (cancelled) return;
        if (data && typeof data.publicEndpoint === 'string') {
          setMcpStatus(data as McpHttpStatus);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [mcpModalOpen]);

  const hasModalOpen = uploadOpen || Boolean(detailId) || mcpModalOpen;
  const mcpSnippets = useMemo(
    () => buildHtmlCommunityMcpSnippets(integrationInfo, mcpStatus, locale),
    [integrationInfo, mcpStatus, locale],
  );
  const activeMcpSnippet = mcpSnippets[mcpTab];

  return (
    <div
      ref={scrollRef}
      className="om-html-scroll"
      onDragEnter={e => {
        if (hasModalOpen) return;
        const hasFiles = Array.from(e.dataTransfer?.types ?? []).includes('Files');
        if (!hasFiles) return;
        e.preventDefault();
        dragDepthRef.current += 1;
        setPageDragging(true);
      }}
      onDragOver={e => {
        if (hasModalOpen) return;
        const hasFiles = Array.from(e.dataTransfer?.types ?? []).includes('Files');
        if (!hasFiles) return;
        e.preventDefault();
      }}
      onDragLeave={e => {
        if (hasModalOpen) return;
        const hasFiles = Array.from(e.dataTransfer?.types ?? []).includes('Files');
        if (!hasFiles) return;
        dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
        if (dragDepthRef.current === 0) setPageDragging(false);
      }}
      onDrop={e => {
        if (hasModalOpen) return;
        dragDepthRef.current = 0;
        setPageDragging(false);
        setDraggingHero(false);
        const hasFiles = Array.from(e.dataTransfer?.types ?? []).includes('Files');
        if (!hasFiles) return;
        e.preventDefault();
        void extractDroppedFiles(e.dataTransfer).then(files => {
          if (files.length > 0) {
            setPastedHtml(null);
            setDroppedFiles(files);
            setUploadOpen(true);
          }
        });
      }}
    >
      {pageDragging && (
        <div className="om-html-drop-curtain" aria-hidden="true">
          <div className="om-html-drop-curtain-card">
            <span className="om-html-drop-medallion">
              <RemixIcon name="upload-2-line" size={28} />
            </span>
            <strong className="text-base font-bold text-text-0">
              {t('Drop HTML, folder, or ZIP anywhere to publish')}
            </strong>
            <span className="text-xs text-text-muted">
              {t('Instant free cloud link — no setup required')}
            </span>
          </div>
        </div>
      )}
      <section
        className="om-html-hero"
        aria-label={t('HTML Community')}
        data-dragging={draggingHero || undefined}
        onDragOver={e => { e.preventDefault(); setDraggingHero(true); }}
        onDragLeave={() => setDraggingHero(false)}
        onDrop={e => {
          e.preventDefault();
          e.stopPropagation();
          dragDepthRef.current = 0;
          setPageDragging(false);
          setDraggingHero(false);
          void extractDroppedFiles(e.dataTransfer).then(files => {
            if (files.length > 0) {
              setPastedHtml(null);
              setDroppedFiles(files);
              setUploadOpen(true);
            }
          });
        }}
      >
        <svg
          className="om-html-hero-backdrop-svg"
          viewBox="0 0 1440 420"
          preserveAspectRatio="xMidYMid slice"
          aria-hidden="true"
        >
          <g fill="none" stroke="var(--motion-yearend-arcade-orchid-bright)" strokeOpacity="0.18" strokeWidth="1">
            <path d="M 0 356 Q 720 206 1440 356" />
            <path d="M 110 420 Q 720 248 1330 420" />
            <path d="M 280 420 Q 720 288 1160 420" />
            <line x1="720" y1="210" x2="720" y2="420" />
            <line x1="720" y1="210" x2="210" y2="420" />
            <line x1="720" y1="210" x2="1230" y2="420" />
            <line x1="720" y1="210" x2="450" y2="420" />
            <line x1="720" y1="210" x2="990" y2="420" />
          </g>
          <g fill="none" stroke="var(--motion-yearend-arcade-white)" strokeOpacity="0.12" strokeWidth="1">
            <circle cx="204" cy="128" r="78" />
            <circle cx="204" cy="128" r="136" strokeOpacity="0.07" />
            <circle cx="1236" cy="116" r="88" />
            <circle cx="1236" cy="116" r="148" strokeOpacity="0.07" />
          </g>
          <g fill="var(--motion-yearend-arcade-white)">
            <circle cx="148" cy="76" r="1.6" fillOpacity="0.7" />
            <circle cx="242" cy="144" r="1.1" fillOpacity="0.45" />
            <circle cx="336" cy="58" r="1.4" fillOpacity="0.6" />
            <circle cx="468" cy="96" r="1" fillOpacity="0.38" />
            <circle cx="972" cy="82" r="1.2" fillOpacity="0.52" />
            <circle cx="1104" cy="64" r="1.6" fillOpacity="0.7" />
            <circle cx="1218" cy="138" r="1.1" fillOpacity="0.45" />
            <circle cx="1312" cy="88" r="1.5" fillOpacity="0.65" />
          </g>
          <g fill="var(--motion-yearend-arcade-orchid-bright)">
            <circle cx="204" cy="128" r="2.4" fillOpacity="0.85" />
            <circle cx="1236" cy="116" r="2.4" fillOpacity="0.85" />
            <circle cx="394" cy="184" r="1.2" fillOpacity="0.48" />
            <circle cx="1046" cy="196" r="1.2" fillOpacity="0.48" />
          </g>
        </svg>
        <div className="om-html-hero-inner">
          <div className="om-html-hero-eyebrow-row">
            <div className="om-html-hero-eyebrow">
              <span className="om-html-hero-dot" aria-hidden="true" />
              <span>{t('Vibe Creation')}</span>
            </div>
          </div>

          <h1 className="om-html-hero-title">{t('OpenDesign Vibe Creation Community')}</h1>
          <p className="om-html-hero-sub">
            {t('Explore interactive games, prototypes, slide decks, and dashboards. Upload any HTML or ZIP to get a shareable cloud link in one click.')}
          </p>

          <div className="om-html-hero-actions">
            <Button
              type="button"
              variant="plain"
              className="om-html-hero-cta"
              onClick={() => {
                setDroppedFiles(null);
                setPastedHtml(null);
                setUploadOpen(true);
              }}
            >
              <RemixIcon name="upload-2-line" size={16} />
              <span>{t('Upload & Publish HTML')}</span>
              <span className="om-html-free-badge">{t('FREE')}</span>
            </Button>
            <Button
              type="button"
              variant="plain"
              className="om-html-hero-secondary-cta"
              onClick={onOpenProfile}
            >
              <RemixIcon name="user-3-line" size={15} />
              <span>{t('My Profile & Links')}</span>
            </Button>
            <div className="om-html-hero-more-wrap">
              <Menu
                align="end"
                aria-label={t('More actions')}
                trigger={
                  <IconButton
                    type="button"
                    size="lg"
                    variant="plain"
                    className="om-html-hero-more-btn"
                    aria-label={t('More actions')}
                    icon={<RemixIcon name="more-line" size={18} />}
                  />
                }
              >
                <MenuItem
                  icon={<RemixIcon name="user-3-line" size={14} />}
                  onClick={onOpenProfile}
                >
                  {t('My Profile & Links')}
                </MenuItem>
                <MenuItem
                  icon={<RemixIcon name="plug-line" size={14} />}
                  onClick={() => setMcpModalOpen(true)}
                >
                  {t('Agent MCP & CLI')}
                </MenuItem>
              </Menu>
            </div>
          </div>

          <div className="om-html-hero-strip">
            <Button
              type="button"
              variant="plain"
              className="om-html-hero-strip-btn"
              onClick={() => {
                setDroppedFiles(null);
                setPastedHtml(null);
                setUploadOpen(true);
              }}
            >
              <RemixIcon name="upload-2-line" size={13} />
              <span>{t('Drop .html, folder, or .zip here')}</span>
            </Button>
            <span className="om-html-hero-strip-sep" aria-hidden="true" />
            <Button
              type="button"
              variant="plain"
              className="om-html-hero-strip-btn"
              onClick={() => setMcpModalOpen(true)}
            >
              <RemixIcon name="plug-line" size={13} />
              <span>{t('Agent MCP & CLI')}</span>
            </Button>
          </div>
        </div>
      </section>

      <div className="om-html-hub">

        <HtmlCommunityDock
          scrollRef={scrollRef}
          category={category}
          onSelectCategory={setCategory}
          sort={sort}
          onSelectSort={setSort}
          query={query}
          onQueryChange={setQuery}
          onOpenUpload={() => {
            setDroppedFiles(null);
            setPastedHtml(null);
            setUploadOpen(true);
          }}
        />

        <div className="om-html-layout">
          <div className="om-html-main">
            <HtmlActiveFilterBar
              category={category}
              onClearCategory={() => setCategory('all')}
              activeTopic={topic}
              onClearTopic={() => setTopic('')}
              query={query}
              onClearQuery={() => setQuery('')}
              followedCategories={followedCategories}
              onToggleFollowCategory={cat => void toggleFollowCategory(cat)}
              followedTopics={followedTopics}
              onToggleFollowTopic={tag => void toggleFollowTopic(tag)}
              totalCount={loading ? undefined : (feed?.total ?? items.length)}
              onResetAll={() => {
                setCategory('all');
                setTopic('');
                setQuery('');
                setSort('for_you');
              }}
            />
            {loading ? (
              <div
                className="grid gap-6"
                role="status"
                aria-busy="true"
                aria-label={t('Personalizing your HTML feed…')}
              >
                {category === 'all' && !topic && !debouncedQuery && sort !== 'following' && (
                  <section className="om-html-spotlight" aria-hidden="true">
                    <div className="om-html-section-head">
                      <Skeleton className="om-html-skeleton-section-title" />
                    </div>
                    <div className="om-html-spotlight-grid">
                      {Array.from({ length: 3 }, (_, idx) => (
                        <HtmlCardSkeleton key={`sk-spot-${idx}`} />
                      ))}
                    </div>
                  </section>
                )}
                <div className="om-html-grid">
                  {Array.from({ length: INITIAL_SKELETON_COUNT }, (_, idx) => (
                    <HtmlCardSkeleton key={`sk-init-${idx}`} />
                  ))}
                </div>
              </div>
            ) : loadError && items.length === 0 ? (
              <div className="om-html-feed-error" role="alert">
                <span>{t('Could not load the HTML feed.')}</span>
                <Button type="button" variant="primary" onClick={() => void loadFeed(null)}>
                  {t('Retry')}
                </Button>
              </div>
            ) : items.length === 0 ? (
              <div className="grid place-items-center gap-3 rounded-xl bg-surface p-8 text-center">
                <RemixIcon name="code-s-slash-line" size={28} />
                <div className="grid gap-1">
                  <strong className="text-sm text-text-0">{t('No matching HTML creations')}</strong>
                  <span className="text-xs text-text-muted">
                    {sort === 'following'
                      ? t('Follow categories, topics, or creators to build your Following stream.')
                      : t('Try clearing filters or upload your own HTML creation.')}
                  </span>
                </div>
                <Button
                  type="button"
                  variant="primary"
                  onClick={() => {
                    setCategory('all');
                    setTopic('');
                    setQuery('');
                    setSort('for_you');
                  }}
                >
                  {t('Reset filters')}
                </Button>
              </div>
            ) : (
              <div key={`${category}:${sort}:${topic}:${debouncedQuery}`} className="om-html-feed-stage">
                {spotlightItems.length > 0 && (
                  <section className="om-html-spotlight" aria-label={t('Community Spotlight')}>
                    <div className="om-html-section-head">
                      <h2 className="om-html-section-title">
                        <RemixIcon name="sparkling-line" size={16} />
                        <span>{t('Community Spotlight')}</span>
                      </h2>
                    </div>
                    <div className="om-html-spotlight-grid">
                      {spotlightItems.map(item => renderCard(item, 'spotlight'))}
                    </div>
                  </section>
                )}

                <div className="om-html-grid" aria-busy={loadingMore || undefined}>
                  {feedItems.map(item => renderCard(item, 'feed'))}
                  {loadingMore && Array.from({ length: APPEND_SKELETON_COUNT }, (_, idx) => (
                    <HtmlCardSkeleton key={`sk-more-${idx}`} />
                  ))}
                </div>

                {loadMoreError ? (
                  <div className="om-html-feed-error" role="alert">
                    <span>{t('Could not load more creations.')}</span>
                    <Button
                      type="button"
                      size="sm"
                      variant="plain"
                      className="om-html-tonal-btn"
                      onClick={() => {
                        setLoadMoreError(false);
                        if (feed?.nextCursor) void loadFeed(feed.nextCursor);
                      }}
                    >
                      {t('Retry')}
                    </Button>
                  </div>
                ) : loadingMore ? (
                  <div className="om-html-feed-status" role="status" aria-live="polite">
                    {t('Loading more creations…')}
                  </div>
                ) : feed?.nextCursor ? (
                  typeof IntersectionObserver === 'undefined' ? (
                    <div className="flex justify-center pt-2">
                      <Button
                        type="button"
                        size="lg"
                        variant="plain"
                        className="om-html-tonal-btn"
                        onClick={handleLoadMore}
                      >
                        {t('Load more')}
                      </Button>
                    </div>
                  ) : (
                    <div ref={loadMoreSentinelRef} className="om-html-feed-sentinel" aria-hidden="true" />
                  )
                ) : (
                  <div className="om-html-feed-status">
                    {t("You've reached the end · {count} creations", { count: items.length })}
                  </div>
                )}
              </div>
            )}
          </div>

          <aside className="om-html-rail" aria-label={t('Discovery sidebar')}>
            <section className="om-html-rail-card">
              <div className="om-html-rail-head">
                <h2 className="om-html-rail-title">
                  <RemixIcon name="fire-line" size={15} className="om-html-rail-head-icon" />
                  <span>{t('Trending Leaderboard')}</span>
                </h2>
                <div className="om-html-sort-tabs" data-active-window={hotWindow}>
                  <span className="om-html-sort-thumb" aria-hidden="true" />
                  <Button
                    type="button"
                    variant="plain"
                    className="om-html-sort-tab"
                    data-active={hotWindow === '7d' || undefined}
                    onClick={() => setHotWindow('7d')}
                  >
                    7d
                  </Button>
                  <Button
                    type="button"
                    variant="plain"
                    className="om-html-sort-tab"
                    data-active={hotWindow === '30d' || undefined}
                    onClick={() => setHotWindow('30d')}
                  >
                    30d
                  </Button>
                </div>
              </div>
              <ul
                key={loading && !feed ? 'loading' : hotWindow}
                className="om-html-hot-list"
                aria-busy={loading && !feed ? true : undefined}
              >
                {loading && !feed
                  ? Array.from({ length: 5 }, (_, idx) => (
                      <li key={`sk-hot-${idx}`} className="om-html-skeleton-hot-row" aria-hidden="true">
                        <Skeleton className="om-html-skeleton-rank" />
                        <Skeleton className="om-html-skeleton-hot-thumb" />
                        <div className="om-html-skeleton-hot-copy">
                          <Skeleton className="om-html-skeleton-hot-title" />
                          <Skeleton className="om-html-skeleton-hot-sub" />
                        </div>
                        <Skeleton className="om-html-skeleton-metric" />
                      </li>
                    ))
                  : hotBoard.map((entry, idx) => {
                  const catMeta = CATEGORY_VISUAL_META[entry.category];
                  return (
                    <li key={entry.id}>
                      <Button
                        type="button"
                        variant="plain"
                        className="om-html-hot-row"
                        onClick={() => setDetailId(entry.id)}
                      >
                        <span className="om-html-hot-rank" data-rank={idx + 1}>{idx + 1}</span>
                        <LeaderboardRowThumb
                          id={entry.id}
                          title={entry.title}
                          category={entry.category}
                          coverUrl={entry.coverUrl}
                          sourceKind={entry.sourceKind}
                          fallbackIcon={catMeta.fillIcon}
                        />
                        <span className="om-html-hot-copy">
                          <span className="om-html-hot-title">{entry.title}</span>
                          <span className="om-html-hot-sub">
                            <span className="om-html-cat-dot" data-category={entry.category} aria-hidden="true" />
                            <span className="truncate">{entry.authorName}</span>
                          </span>
                        </span>
                        <span className="om-html-hot-metric" data-rank={idx + 1}>
                          <RemixIcon name="fire-line" size={11} className="om-html-hot-metric-icon" />
                          <span>{formatCompactMetric(entry.likes)}</span>
                        </span>
                      </Button>
                    </li>
                  );
                })}
              </ul>
            </section>

            <section className="om-html-rail-card">
              <div className="om-html-rail-head">
                <h2 className="om-html-rail-title">
                  <RemixIcon name="sparkling-line" size={15} className="om-html-rail-head-icon" />
                  <span>{t('Topics to Follow')}</span>
                </h2>
              </div>
              <div className="om-html-topic-wrap" aria-busy={loading && !feed ? true : undefined}>
                {loading && !feed
                  ? Array.from({ length: 10 }, (_, idx) => (
                      <Skeleton key={`sk-topic-${idx}`} className="om-html-skeleton-topic-pill" />
                    ))
                  : (feed?.hotTopics ?? []).map(tp => {
                  const followed = followedTopics.has(tp.tag);
                  const active = topic === tp.tag;
                  return (
                    <Button
                      key={tp.tag}
                      type="button"
                      variant="plain"
                      className="om-html-topic-pill"
                      data-followed={followed || undefined}
                      data-active={active || undefined}
                      aria-pressed={active}
                      onClick={() => setTopic(prev => (prev === tp.tag ? '' : tp.tag))}
                    >
                      {followed && <RemixIcon name="check-line" size={11} />}
                      <span>#{tp.tag}</span>
                      {active && <RemixIcon name="close-line" size={11} />}
                    </Button>
                  );
                })}
              </div>
            </section>

            <section className="om-html-rail-card">
              <div className="om-html-rail-head">
                <h2 className="om-html-rail-title">
                  <RemixIcon name="group-line" size={15} className="om-html-rail-head-icon" />
                  <span>{t('Creators')}</span>
                </h2>
              </div>
              <div className="grid gap-2" aria-busy={loading && !feed ? true : undefined}>
                {loading && !feed
                  ? Array.from({ length: 5 }, (_, idx) => (
                      <div key={`sk-author-${idx}`} className="om-html-skeleton-author-row" aria-hidden="true">
                        <div className="om-html-author-left">
                          <Skeleton className="om-html-skeleton-avatar-md" />
                          <div className="om-html-skeleton-hot-copy">
                            <Skeleton className="om-html-skeleton-hot-title" />
                            <Skeleton className="om-html-skeleton-hot-sub" />
                          </div>
                        </div>
                        <Skeleton className="om-html-skeleton-follow-pill" />
                      </div>
                    ))
                  : (feed?.suggestedAuthors ?? []).map(author => {
                  const isFollowing = followedAuthors.has(author.authorId);
                  return (
                    <div key={author.authorId} className="om-html-author-row">
                      <div className="om-html-author-left">
                        <CreatorAvatar
                          authorId={author.authorId}
                          authorName={author.authorName}
                          avatarUrl={author.authorAvatar}
                          avatarSpec={pageAvatarMap.get(author.authorId)}
                          size="md"
                        />
                        <div className="grid min-w-0">
                          <span className="truncate text-xs font-semibold text-text-0">{author.authorName}</span>
                          <span className="om-html-author-meta">
                            <span className="om-html-cat-dot" data-category={author.primaryCategory} aria-hidden="true" />
                            <span className="truncate">{t('{count} works', { count: author.itemCount })} · {formatCompactMetric(author.totalLikes)} {t('likes')}</span>
                          </span>
                        </div>
                      </div>
                      <Button
                        type="button"
                        size="sm"
                        variant="plain"
                        className="om-html-follow-btn"
                        data-following={isFollowing || undefined}
                        onClick={() => void toggleFollowAuthor(author.authorId)}
                      >
                        {isFollowing ? t('Following') : t('Follow')}
                      </Button>
                    </div>
                  );
                })}
              </div>
            </section>
          </aside>
        </div>

        <HtmlCommunityUploadDialog
          open={uploadOpen}
          initialFiles={droppedFiles}
          initialHtml={pastedHtml}
          onClose={() => {
            setUploadOpen(false);
            setDroppedFiles(null);
            setPastedHtml(null);
          }}
          onUploaded={() => { void loadFeed(null, { silent: true }); }}
          onOpenProfile={onOpenProfile}
          onNotify={onNotify}
        />

        <HtmlCommunityDetailModal
          itemId={detailId}
          poolItems={items}
          onSelectItem={setDetailId}
          onLoadMore={feed?.nextCursor ? handleLoadMore : undefined}
          onClose={() => setDetailId(null)}
          onRemix={onRemixItem}
          onItemUpdated={updated => {
            setItems(prev => prev.map(entry => (entry.id === updated.id ? mergeUpdatedItem(entry, updated) : entry)));
          }}
          onSelectTopic={tTag => setTopic(tTag)}
        />

        {mcpModalOpen && (
          <Dialog.Root open onOpenChange={next => { if (!next) setMcpModalOpen(false); }}>
            <Dialog.Portal>
              <Dialog.Backdrop className="om-design-dialog-backdrop" />
              <Dialog.Popup className="om-html-mcp-dialog" aria-label={t('Agent MCP & CLI')}>
                <div className="flex shrink-0 items-center justify-between gap-2">
                  <div className="grid gap-0.5">
                    <Dialog.Title className="m-0 text-sm font-bold text-text-0">
                      {t('Agent MCP & CLI')}
                    </Dialog.Title>
                    <Dialog.Description className="m-0 text-xs text-text-muted">
                      {t('Publish HTML & folders straight from Cursor, Claude Code, or terminal')}
                    </Dialog.Description>
                  </div>
                  <IconButton
                    type="button"
                    size="sm"
                    variant="ghost"
                    aria-label={t('Close')}
                    onClick={() => setMcpModalOpen(false)}
                    icon={<RemixIcon name="close-line" size={16} />}
                  />
                </div>
                <div className="om-html-mcp-body">
                  <div className="om-html-mcp-endpoint">
                    <div className="min-w-0 flex-1 grid gap-0.5">
                      <span className="text-xs font-semibold text-text-0">
                        {t('Remote MCP (Streamable HTTP)')}
                      </span>
                      <span className="truncate text-xs text-text-muted" title={mcpSnippets.endpoint}>
                        <code>{mcpSnippets.endpoint}</code> · {t(mcpSnippets.authRequired ? 'Bearer token required' : 'Bearer or local access')}
                      </span>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="plain"
                      className="om-html-card-primary-btn shrink-0"
                      onClick={() => {
                        void navigator.clipboard.writeText(mcpSnippets.endpoint).catch(() => {});
                        setCopiedEndpoint(true);
                        setTimeout(() => setCopiedEndpoint(false), 2000);
                      }}
                    >
                      <RemixIcon name={copiedEndpoint ? 'check-line' : 'file-copy-line'} size={13} />
                      <span>{t(copiedEndpoint ? 'Copied' : 'Copy endpoint URL')}</span>
                    </Button>
                  </div>
                  <div className="om-html-mcp-tabs" role="tablist" aria-label={t('Agent integration mode')}>
                    <Button
                      type="button"
                      size="sm"
                      variant="plain"
                      className="om-html-mcp-tab"
                      data-active={mcpTab === 'prompt' || undefined}
                      onClick={() => { setMcpTab('prompt'); setCopiedMcp(false); }}
                    >
                      <RemixIcon name="sparkling-line" size={13} />
                      <span>{t('Full Agent Prompt')}</span>
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="plain"
                      className="om-html-mcp-tab"
                      data-active={mcpTab === 'remote' || undefined}
                      onClick={() => { setMcpTab('remote'); setCopiedMcp(false); }}
                    >
                      <RemixIcon name="plug-line" size={13} />
                      <span>{t('Cloud Remote MCP')}</span>
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="plain"
                      className="om-html-mcp-tab"
                      data-active={mcpTab === 'local' || undefined}
                      onClick={() => { setMcpTab('local'); setCopiedMcp(false); }}
                    >
                      <RemixIcon name="code-s-slash-line" size={13} />
                      <span>{t('Local Stdio')}</span>
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="plain"
                      className="om-html-mcp-tab"
                      data-active={mcpTab === 'cli' || undefined}
                      onClick={() => { setMcpTab('cli'); setCopiedMcp(false); }}
                    >
                      <RemixIcon name="terminal-box-line" size={13} />
                      <span>{t('CLI One-Liner')}</span>
                    </Button>
                  </div>
                  <span className="text-xs text-text-muted">
                    {mcpTab === 'prompt'
                      ? t('Paste this complete instruction into Cursor, Claude Code, or Codex to connect MCP and deploy HTML directly.')
                      : mcpTab === 'remote'
                        ? t('Connect any cloud or remote MCP client over Streamable HTTP; mint a Bearer token in MCP Settings when auth is enabled.')
                        : mcpTab === 'local'
                          ? t('Add this stdio configuration to your local AI editor MCP settings to connect directly to this workspace.')
                          : t('Deploy a single .html file, folder, or .zip archive from any terminal with automatic unused-file pruning.')}
                  </span>
                  {mcpTab === 'prompt' ? (
                    <div className="om-html-mcp-prompt-card">
                      <ul className="om-html-mcp-checklist">
                        <li>{t('Connects your Agent to the live MCP endpoint and workflow guide')}</li>
                        <li>{t('Deploys single HTML, folders, or ZIPs with automatic unused-file pruning')}</li>
                        <li>{t('Supports cloud share links, profile tracking, and community submission')}</li>
                      </ul>
                      <details className="om-html-mcp-details">
                        <summary>{t('Preview full prompt')}</summary>
                        <pre className="om-html-mcp-code om-html-mcp-code-wrap">
                          {activeMcpSnippet}
                        </pre>
                      </details>
                    </div>
                  ) : (
                    <pre className="om-html-mcp-code">
                      {activeMcpSnippet}
                    </pre>
                  )}
                </div>
                <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
                  <Button
                    type="button"
                    size="md"
                    variant="plain"
                    className="om-html-card-primary-btn"
                    onClick={() => {
                      void navigator.clipboard.writeText(activeMcpSnippet).catch(() => {});
                      setCopiedMcp(true);
                      setTimeout(() => setCopiedMcp(false), 2000);
                    }}
                  >
                    <RemixIcon name={copiedMcp ? 'check-line' : 'file-copy-line'} size={13} />
                    <span>{t(copiedMcp ? 'Copied' : mcpTab === 'prompt' ? 'Copy full prompt' : 'Copy')}</span>
                  </Button>
                  <Button
                    type="button"
                    size="md"
                    variant="plain"
                    className="om-html-card-primary-btn"
                    onClick={() => {
                      setMcpModalOpen(false);
                      onOpenMcp();
                    }}
                  >
                    <RemixIcon name="plug-line" size={13} />
                    <span>{t('Open MCP Settings')}</span>
                  </Button>
                  <Button type="button" size="md" variant="primary" onClick={() => setMcpModalOpen(false)}>
                    {t('Done')}
                  </Button>
                </div>
              </Dialog.Popup>
            </Dialog.Portal>
          </Dialog.Root>
        )}
      </div>
    </div>
  );
}
