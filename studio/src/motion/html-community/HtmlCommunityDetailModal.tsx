import { Dialog } from '@base-ui/react/dialog';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from 'react';
import {
  HTML_COMMUNITY_REACTIONS,
  type HtmlCommunityComment,
  type HtmlCommunityItem,
  type HtmlCommunityReactionId,
} from '../../../../shared/html-community';
import { Menu, MenuItem, MenuSeparator } from '../../components/ui/Menu';
import { OpenDesignLoadingMark } from '../../components/ui/OpenDesignLoadingMark';
import { Popover } from '../../components/ui/Popover';
import { Skeleton } from '../../components/ui/Skeleton';
import { Tooltip } from '../../components/ui/Tooltip';
import { useI18n } from '../../i18n/I18n';
import { RemixIcon } from '../../icons/RemixIcons';
import { useDeferredIframeSource } from '../../utils/useDeferredIframeSource';
import { resolveHtmlCoverSrc } from './HtmlItemThumb';
import { htmlCommunityClient, localizeHtmlItem } from './htmlCommunityClient';
import { assignUniquePixelAvatars, CATEGORY_VISUAL_META, CreatorAvatar, formatCompactMetric } from './htmlCommunityVisuals';
import { buildHtmlEmbedCode, buildShareOnXUrl } from './htmlDropIngestion';
import { useHtmlFeedNavigation } from './htmlFeedEngine';

const REACTION_EMOJI: Record<HtmlCommunityReactionId, string> = {
  love: '❤️',
  unicorn: '🦄',
  mindblown: '🤯',
  hands: '🙌',
  fire: '🔥',
  money: '💎',
};

const WHEEL_SWITCH_COOLDOWN_MS = 550;
const SWIPE_THRESHOLD_PX = 42;
const LOADER_PROGRESS_DELAY_MS = 180;
const LOADER_FADE_OUT_MS = 240;
const EXTERNAL_SLOW_LOAD_MS = 3500;
const LOCAL_SLOW_LOAD_MS = 5000;

function isRealBrowserLayout(): boolean {
  return typeof window !== 'undefined'
    && typeof document !== 'undefined'
    && typeof window.requestAnimationFrame === 'function'
    && document.documentElement.getBoundingClientRect().width > 0;
}

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

export function HtmlCommunityDetailModal({
  itemId,
  poolItems = [],
  onSelectItem,
  onLoadMore,
  onClose,
  onRemix,
  onItemUpdated,
  onSelectTopic,
}: {
  itemId: string | null;
  poolItems?: readonly HtmlCommunityItem[];
  onSelectItem?: (nextId: string) => void;
  onLoadMore?: () => void | Promise<void>;
  onClose: () => void;
  onRemix: (item: HtmlCommunityItem) => void;
  onItemUpdated: (item: HtmlCommunityItem) => void;
  onSelectTopic: (topic: string) => void;
}) {
  const { t, locale } = useI18n();
  const [internalId, setInternalId] = useState<string | null>(itemId);
  useEffect(() => {
    setInternalId(itemId);
  }, [itemId]);

  const activeId = itemId ? (onSelectItem ? itemId : (internalId ?? itemId)) : null;

  const [item, setItem] = useState<HtmlCommunityItem | null>(null);
  const [relatedItems, setRelatedItems] = useState<HtmlCommunityItem[]>([]);
  const [fallbackFeedPool, setFallbackFeedPool] = useState<HtmlCommunityItem[]>([]);
  const [comments, setComments] = useState<HtmlCommunityComment[]>([]);
  const [viewer, setViewer] = useState<{ liked: boolean; bookmarked: boolean; reactions: HtmlCommunityReactionId[] }>({
    liked: false,
    bookmarked: false,
    reactions: [],
  });
  const [loading, setLoading] = useState(false);
  const [commentBody, setCommentBody] = useState('');
  const [replyTo, setReplyTo] = useState<HtmlCommunityComment | null>(null);
  const [posting, setPosting] = useState(false);
  const [copied, setCopied] = useState(false);
  const [embedCopied, setEmbedCopied] = useState(false);
  const [downloadingHtml, setDownloadingHtml] = useState(false);
  const [iframeKey, setIframeKey] = useState(0);
  const [asideOpen, setAsideOpen] = useState(false);
  const [descExpanded, setDescExpanded] = useState(false);
  const [tagsExpanded, setTagsExpanded] = useState(false);
  const [nativeFullscreen, setNativeFullscreen] = useState(false);
  const [fallbackFullscreen, setFallbackFullscreen] = useState(false);
  const [loadedFrameIdentity, setLoadedFrameIdentity] = useState<string | null>(null);
  const [failedFrameIdentity, setFailedFrameIdentity] = useState<string | null>(null);
  const [showProgressIdentity, setShowProgressIdentity] = useState<string | null>(null);
  const [slowFrameIdentity, setSlowFrameIdentity] = useState<string | null>(null);
  const [loaderDismissedIdentity, setLoaderDismissedIdentity] = useState<string | null>(null);
  const [brokenCoverSrc, setBrokenCoverSrc] = useState<string | null>(null);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const paintRafRef = useRef<{ a: number; b: number } | null>(null);
  const openedAtRef = useRef<number>(Date.now());
  const wheelCooldownUntilRef = useRef(0);
  const fullscreenFallbackTimerRef = useRef<number | null>(null);
  const pointerSwipeRef = useRef<{ id: number; startX: number; startY: number } | null>(null);

  const isStageFullscreen = nativeFullscreen || fallbackFullscreen;

  const clearPaintRaf = useCallback(() => {
    if (!paintRafRef.current) return;
    window.cancelAnimationFrame(paintRafRef.current.a);
    window.cancelAnimationFrame(paintRafRef.current.b);
    paintRafRef.current = null;
  }, []);

  const markFrameReady = useCallback((identity: string) => {
    if (!identity) return;
    clearPaintRaf();
    if (!isRealBrowserLayout()) {
      setLoadedFrameIdentity(identity);
      return;
    }
    const a = window.requestAnimationFrame(() => {
      const b = window.requestAnimationFrame(() => {
        paintRafRef.current = null;
        setLoadedFrameIdentity(identity);
      });
      if (paintRafRef.current) paintRafRef.current.b = b;
    });
    paintRafRef.current = { a, b: 0 };
  }, [clearPaintRaf]);

  // Hydrate an ambient feed pool when opened from Profile or a deep link with <= 1 items.
  useEffect(() => {
    if (!itemId) {
      setFallbackFeedPool([]);
      setRelatedItems([]);
      setAsideOpen(false);
      setFallbackFullscreen(false);
      return;
    }
    if (poolItems.length > 1) return;
    let alive = true;
    void htmlCommunityClient.fetchFeed({ sort: 'for_you', limit: 30 })
      .then(res => {
        if (alive) setFallbackFeedPool(res.items);
      })
      .catch(() => {});
    return () => { alive = false; };
  }, [itemId, poolItems.length]);

  const effectivePool = useMemo(() => {
    const map = new Map<string, HtmlCommunityItem>();
    for (const entry of poolItems) map.set(entry.id, entry);
    for (const entry of fallbackFeedPool) {
      if (!map.has(entry.id)) map.set(entry.id, entry);
    }
    return Array.from(map.values());
  }, [fallbackFeedPool, poolItems]);

  const handleNavigate = useCallback((nextId: string) => {
    if (onSelectItem) onSelectItem(nextId);
    else setInternalId(nextId);
  }, [onSelectItem]);

  const {
    canGoPrevious,
    canSwitch,
    transitionDirection,
    cycledNotice,
    goPrevious,
    goNext,
    pickRandom,
  } = useHtmlFeedNavigation({
    activeItemId: activeId,
    poolItems: effectivePool,
    fallbackRelated: relatedItems,
    onNavigate: handleNavigate,
    onNeedMore: onLoadMore ? () => { void onLoadMore(); } : undefined,
  });

  useEffect(() => {
    if (!activeId) {
      setItem(null);
      return;
    }
    let alive = true;
    setLoading(true);
    setComments([]);
    setViewer({ liked: false, bookmarked: false, reactions: [] });
    setCommentBody('');
    setReplyTo(null);
    setCopied(false);
    setEmbedCopied(false);
    setDownloadingHtml(false);
    setIframeKey(0);
    setDescExpanded(false);
    setTagsExpanded(false);
    openedAtRef.current = Date.now();

    void htmlCommunityClient.fetchItem(activeId)
      .then(res => {
        if (!alive) return;
        setItem(res.item);
        setComments(res.comments);
        setRelatedItems(res.related);
        setViewer(res.viewer);
        void htmlCommunityClient.interact(activeId, { action: 'view' }).catch(() => {});
      })
      .finally(() => {
        if (alive) setLoading(false);
      });

    return () => {
      alive = false;
      const dwellMs = Date.now() - openedAtRef.current;
      if (dwellMs >= 3000) {
        void htmlCommunityClient.interact(activeId, { action: 'dwell', dwellMs }).catch(() => {});
      }
    };
  }, [activeId]);

  useEffect(() => {
    const onFullscreenChange = () => {
      const matched = Boolean(document.fullscreenElement && document.fullscreenElement === stageRef.current);
      if (matched) {
        if (fullscreenFallbackTimerRef.current !== null) {
          window.clearTimeout(fullscreenFallbackTimerRef.current);
          fullscreenFallbackTimerRef.current = null;
        }
        setNativeFullscreen(true);
        setFallbackFullscreen(false);
      } else {
        setNativeFullscreen(false);
      }
    };
    document.addEventListener('fullscreenchange', onFullscreenChange);
    return () => {
      document.removeEventListener('fullscreenchange', onFullscreenChange);
      if (fullscreenFallbackTimerRef.current !== null) {
        window.clearTimeout(fullscreenFallbackTimerRef.current);
        fullscreenFallbackTimerRef.current = null;
      }
    };
  }, []);

  const toggleStageFullscreen = useCallback(() => {
    if (fullscreenFallbackTimerRef.current !== null) {
      window.clearTimeout(fullscreenFallbackTimerRef.current);
      fullscreenFallbackTimerRef.current = null;
    }
    if (nativeFullscreen || (document.fullscreenElement && document.fullscreenElement === stageRef.current)) {
      void document.exitFullscreen?.();
      setFallbackFullscreen(false);
      return;
    }
    if (fallbackFullscreen) {
      setFallbackFullscreen(false);
      return;
    }
    const target = stageRef.current;
    if (target && typeof target.requestFullscreen === 'function' && document.fullscreenEnabled !== false) {
      try {
        Promise.resolve(target.requestFullscreen()).catch(() => setFallbackFullscreen(true));
      } catch {
        setFallbackFullscreen(true);
        return;
      }
      fullscreenFallbackTimerRef.current = window.setTimeout(() => {
        fullscreenFallbackTimerRef.current = null;
        if (document.fullscreenElement !== target) setFallbackFullscreen(true);
      }, 120);
      return;
    }
    setFallbackFullscreen(true);
  }, [fallbackFullscreen, nativeFullscreen]);

  // Game-feed-compatible keyboard shortcuts (Alt+ArrowUp / Alt+ArrowDown) while preserving iframe keys.
  useEffect(() => {
    if (!activeId) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (fallbackFullscreen) {
          event.stopPropagation();
          setFallbackFullscreen(false);
          return;
        }
        if (asideOpen) {
          event.stopPropagation();
          setAsideOpen(false);
          return;
        }
      }
      if (isEditableTarget(event.target)) return;
      if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
        if (event.key === 'ArrowDown') {
          event.preventDefault();
          goNext();
        } else if (event.key === 'ArrowUp') {
          event.preventDefault();
          goPrevious();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [activeId, asideOpen, fallbackFullscreen, goNext, goPrevious]);

  const handleRailWheel = useCallback((event: ReactWheelEvent<HTMLElement>) => {
    if (Math.abs(event.deltaY) < 30 || Math.abs(event.deltaY) < Math.abs(event.deltaX)) return;
    const now = Date.now();
    if (now < wheelCooldownUntilRef.current) return;
    if (event.deltaY < 0 && !canGoPrevious) return;
    wheelCooldownUntilRef.current = now + WHEEL_SWITCH_COOLDOWN_MS;
    if (event.deltaY > 0) goNext();
    else goPrevious();
  }, [canGoPrevious, goNext, goPrevious]);

  const onSwipePointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.pointerType === 'mouse') return;
    pointerSwipeRef.current = { id: event.pointerId, startX: event.clientX, startY: event.clientY };
  };

  const onSwipePointerEnd = (event: ReactPointerEvent<HTMLElement>) => {
    const drag = pointerSwipeRef.current;
    if (!drag || drag.id !== event.pointerId) return;
    pointerSwipeRef.current = null;
    const dy = event.clientY - drag.startY;
    const dx = event.clientX - drag.startX;
    if (Math.abs(dy) >= SWIPE_THRESHOLD_PX && Math.abs(dy) > Math.abs(dx) * 1.2) {
      if (dy < 0) goNext();
      else goPrevious();
    }
  };

  const poolItem = useMemo(
    () => (activeId ? effectivePool.find(entry => entry.id === activeId) ?? null : null),
    [activeId, effectivePool],
  );
  const activeItem = item?.id === activeId ? item : poolItem;

  const localized = activeItem ? localizeHtmlItem(activeItem, locale) : { title: '', description: '' };
  const embedSrc = activeItem?.previewUrl || '';
  const openTabHref = activeItem?.shareUrl || activeItem?.previewUrl || '';
  const isVideoPreview = /\.(?:mp4|webm|mov)(?:[?#]|$)/i.test(embedSrc);
  const coverSrc = activeItem ? resolveHtmlCoverSrc(activeItem) : null;
  const isExternalEmbed = /^https?:\/\//i.test(embedSrc);
  const frameIdentity = activeItem && embedSrc ? `${activeItem.id}\0${iframeKey}\0${embedSrc}` : '';
  const sourceReady = useDeferredIframeSource(
    iframeRef,
    frameIdentity,
    Boolean(activeItem && embedSrc && !isVideoPreview),
  );

  const mediaReady = Boolean(frameIdentity)
    && loadedFrameIdentity === frameIdentity
    && (!isVideoPreview ? sourceReady : true);
  const loadFailed = Boolean(frameIdentity) && failedFrameIdentity === frameIdentity;
  const showProgress = Boolean(frameIdentity)
    && showProgressIdentity === frameIdentity
    && !mediaReady
    && !loadFailed;
  const isSlowLoad = Boolean(frameIdentity) && slowFrameIdentity === frameIdentity && !mediaReady;
  const showLoaderOverlay = (!activeItem && loading) || (Boolean(embedSrc) && loaderDismissedIdentity !== frameIdentity);

  useEffect(() => {
    return () => {
      clearPaintRaf();
    };
  }, [clearPaintRaf, frameIdentity]);

  useEffect(() => {
    if (!frameIdentity || mediaReady) return;
    const progressTimer = window.setTimeout(() => setShowProgressIdentity(frameIdentity), LOADER_PROGRESS_DELAY_MS);
    const slowTimer = window.setTimeout(
      () => setSlowFrameIdentity(frameIdentity),
      isExternalEmbed ? EXTERNAL_SLOW_LOAD_MS : LOCAL_SLOW_LOAD_MS,
    );
    return () => {
      window.clearTimeout(progressTimer);
      window.clearTimeout(slowTimer);
    };
  }, [frameIdentity, isExternalEmbed, mediaReady]);

  useEffect(() => {
    if (!frameIdentity || !mediaReady) return;
    const delay = prefersReducedMotion() ? 0 : LOADER_FADE_OUT_MS;
    const timer = window.setTimeout(() => setLoaderDismissedIdentity(frameIdentity), delay);
    return () => window.clearTimeout(timer);
  }, [frameIdentity, mediaReady]);

  // Warm adjacent cover images so switching items in the modal stays smooth without white flashes.
  useEffect(() => {
    if (!activeId || typeof Image === 'undefined') return;
    const index = effectivePool.findIndex(entry => entry.id === activeId);
    if (index < 0) return;
    const candidates = [
      effectivePool[index + 1],
      effectivePool[index + 2],
      effectivePool[index - 1],
    ];
    for (const candidate of candidates) {
      if (!candidate) continue;
      const src = resolveHtmlCoverSrc(candidate);
      if (!src) continue;
      const img = new Image();
      img.decoding = 'async';
      img.src = src;
    }
  }, [activeId, effectivePool]);

  const handleRetryPreview = useCallback(() => {
    clearPaintRaf();
    setLoadedFrameIdentity(null);
    setFailedFrameIdentity(null);
    setShowProgressIdentity(null);
    setSlowFrameIdentity(null);
    setLoaderDismissedIdentity(null);
    setIframeKey(k => k + 1);
  }, [clearPaintRaf]);

  const commentAvatarMap = useMemo(
    () =>
      assignUniquePixelAvatars([
        activeItem?.authorId ?? '',
        ...comments.map(c => c.authorId || c.authorName),
      ]),
    [activeItem?.authorId, comments],
  );

  if (!activeId) return null;

  const topComments = comments.filter(c => !c.parentId);
  const repliesByParent = new Map<string, HtmlCommunityComment[]>();
  for (const c of comments) {
    if (!c.parentId) continue;
    const arr = repliesByParent.get(c.parentId) ?? [];
    arr.push(c);
    repliesByParent.set(c.parentId, arr);
  }

  const toggleLike = async () => {
    if (!activeItem) return;
    const next = !viewer.liked;
    setViewer(prev => ({ ...prev, liked: next }));
    const res = await htmlCommunityClient.interact(activeItem.id, { action: 'like', on: next }).catch(() => null);
    if (res) {
      setItem(res.item);
      onItemUpdated(res.item);
    }
  };

  const toggleBookmark = async () => {
    if (!activeItem) return;
    const next = !viewer.bookmarked;
    setViewer(prev => ({ ...prev, bookmarked: next }));
    const res = await htmlCommunityClient.interact(activeItem.id, { action: 'bookmark', on: next }).catch(() => null);
    if (res) {
      setItem(res.item);
      onItemUpdated(res.item);
    }
  };

  const toggleReaction = async (reaction: HtmlCommunityReactionId) => {
    if (!activeItem) return;
    const has = viewer.reactions.includes(reaction);
    const next = !has;
    setViewer(prev => ({
      ...prev,
      reactions: next ? [...prev.reactions, reaction] : prev.reactions.filter(r => r !== reaction),
    }));
    const res = await htmlCommunityClient.interact(activeItem.id, { action: 'reaction', reaction, on: next }).catch(() => null);
    if (res) {
      setItem(res.item);
      onItemUpdated(res.item);
    }
  };

  const submitComment = async () => {
    if (!activeItem || !commentBody.trim() || posting) return;
    setPosting(true);
    try {
      const res = await htmlCommunityClient.addComment(activeItem.id, {
        body: commentBody.trim(),
        parentId: replyTo?.id ?? null,
      });
      setComments(res.comments);
      setCommentBody('');
      setReplyTo(null);
      const updated = { ...activeItem, stats: { ...activeItem.stats, comments: res.comments.length } };
      setItem(updated);
      onItemUpdated(updated);
    } finally {
      setPosting(false);
    }
  };

  const copyShareUrl = async () => {
    if (!activeItem?.shareUrl) return;
    const full = activeItem.shareUrl.startsWith('/') ? `${window.location.origin}${activeItem.shareUrl}` : activeItem.shareUrl;
    await navigator.clipboard.writeText(full).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
    void htmlCommunityClient.interact(activeItem.id, { action: 'share' }).catch(() => {});
  };

  const fullShareUrl = activeItem?.shareUrl
    ? (activeItem.shareUrl.startsWith('/') ? `${window.location.origin}${activeItem.shareUrl}` : activeItem.shareUrl)
    : '';
  const shareOnXHref = fullShareUrl && /^https?:\/\//i.test(fullShareUrl) && activeItem
    ? buildShareOnXUrl(fullShareUrl, localized.title)
    : null;
  const canDownloadHtml = Boolean(
    activeItem?.allowRemix
    && activeItem?.previewUrl
    && activeItem.previewUrl.startsWith('/motion-api/html-community/preview/'),
  );

  const copyEmbedCode = async () => {
    if (!fullShareUrl || !activeItem) return;
    await navigator.clipboard.writeText(buildHtmlEmbedCode(fullShareUrl, localized.title)).catch(() => {});
    setEmbedCopied(true);
    setTimeout(() => setEmbedCopied(false), 2000);
    void htmlCommunityClient.interact(activeItem.id, { action: 'share' }).catch(() => {});
  };

  const downloadHtmlSource = async () => {
    if (!canDownloadHtml || !activeItem?.previewUrl || downloadingHtml) return;
    setDownloadingHtml(true);
    try {
      const response = await fetch(activeItem.previewUrl);
      if (!response.ok) return;
      const htmlText = await response.text();
      const blob = new Blob([htmlText], { type: 'text/html;charset=utf-8' });
      const blobUrl = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = blobUrl;
      anchor.download = `${(activeItem.slug || activeItem.id).replace(/[^a-z0-9_-]/gi, '-')}.html`;
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);
      URL.revokeObjectURL(blobUrl);
    } finally {
      setDownloadingHtml(false);
    }
  };

  const visibleReactions = activeItem
    ? HTML_COMMUNITY_REACTIONS.filter(
        reaction => (activeItem.stats.reactions[reaction] ?? 0) > 0 || viewer.reactions.includes(reaction),
      )
    : [];
  const allTags = activeItem ? activeItem.tags.slice(0, 8) : [];
  const visibleTags = tagsExpanded ? allTags : allTags.slice(0, 3);

  return (
    <Dialog.Root
      open={Boolean(activeId)}
      onOpenChange={open => {
        if (!open) {
          if (fallbackFullscreen) {
            setFallbackFullscreen(false);
            return;
          }
          if (asideOpen) {
            setAsideOpen(false);
            return;
          }
          onClose();
        }
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop className="om-design-dialog-backdrop" />
        <Dialog.Popup
          className="om-html-detail-popup"
          data-fullscreen-stage={isStageFullscreen || undefined}
          data-aside-open={asideOpen || undefined}
          aria-label={localized.title || t('HTML Preview')}
        >
          <div className="om-html-detail-stage-bar">
            <div className="om-html-detail-bar-left">
                <IconButton
                  type="button"
                  size="sm"
                  variant="plain"
                  className="om-html-detail-bar-btn"
                  aria-label={t('Close')}
                  onClick={onClose}
                  icon={<RemixIcon name="arrow-left-line" size={16} />}
                />
                <Button
                  type="button"
                  variant="plain"
                  className="om-html-detail-title-btn"
                  data-active={asideOpen || undefined}
                  aria-expanded={asideOpen}
                  onClick={() => setAsideOpen(prev => !prev)}
                >
                  <Dialog.Title className="om-html-detail-bar-title">
                    {localized.title || t('Loading preview…')}
                  </Dialog.Title>
                  <RemixIcon name="information-line" size={14} className="om-html-detail-title-cue" />
                </Button>
                {activeItem && (
                  <span className="om-html-detail-bar-type">
                    {t(CATEGORY_VISUAL_META[activeItem.category].label)}
                  </span>
                )}
              </div>

              <div className="om-html-detail-bar-right">
                <Menu
                  align="end"
                  aria-label={t('More actions')}
                  trigger={
                    <IconButton
                      type="button"
                      size="sm"
                      variant="plain"
                      className="om-html-detail-bar-btn"
                      aria-label={t('More actions')}
                      icon={<RemixIcon name="more-line" size={16} />}
                    />
                  }
                >
                  {embedSrc && (
                    <MenuItem
                      icon={<RemixIcon name="refresh-line" size={14} />}
                      onClick={handleRetryPreview}
                    >
                      {t('Reload preview')}
                    </MenuItem>
                  )}
                  <MenuItem
                    icon={<RemixIcon name={isStageFullscreen ? 'fullscreen-exit-line' : 'fullscreen-line'} size={14} />}
                    onClick={toggleStageFullscreen}
                  >
                    {t(isStageFullscreen ? 'Exit full screen' : 'Full screen')}
                  </MenuItem>
                  {openTabHref && (
                    <MenuItem
                      icon={<RemixIcon name="external-link-line" size={14} />}
                      onClick={() => window.open(openTabHref, '_blank', 'noopener,noreferrer')}
                    >
                      {t('Open tab')}
                    </MenuItem>
                  )}
                  <MenuSeparator />
                  {activeItem?.shareUrl && (
                    <MenuItem
                      icon={<RemixIcon name={copied ? 'check-line' : 'link'} size={14} />}
                      onClick={() => void copyShareUrl()}
                    >
                      {t(copied ? 'Copied' : 'Copy link')}
                    </MenuItem>
                  )}
                  {activeItem && (
                    <MenuItem
                      icon={<RemixIcon name={viewer.bookmarked ? 'bookmark-fill' : 'bookmark-line'} size={14} />}
                      onClick={() => void toggleBookmark()}
                    >
                      {t(viewer.bookmarked ? 'Saved' : 'Save')}
                    </MenuItem>
                  )}
                  <MenuItem
                    icon={<RemixIcon name="information-line" size={14} />}
                    onClick={() => setAsideOpen(prev => !prev)}
                  >
                    {t('Details & Comments')}
                  </MenuItem>
                </Menu>
              </div>
          </div>

          <div className="om-html-detail-workspace">
            <div ref={stageRef} className="om-html-detail-stage">
            {isStageFullscreen && (
              <Button
                type="button"
                variant="plain"
                className="om-html-detail-fs-exit"
                onClick={toggleStageFullscreen}
              >
                <RemixIcon name="fullscreen-exit-line" size={14} />
                <span>{t('Exit full screen')}</span>
              </Button>
            )}

            {cycledNotice && (
              <div className="om-html-detail-top-pill" role="status" aria-live="polite">
                <RemixIcon name="sparkling-fill" size={12} />
                <span>{t('New shuffled round')}</span>
              </div>
            )}

            <div className="om-html-detail-stage-body">
              <div
                key={activeItem ? `${activeItem.id}-${iframeKey}` : 'cold-loading'}
                className="om-html-detail-frame-wrap"
                data-entering={transitionDirection ?? undefined}
              >
                {activeItem && embedSrc ? (
                  isVideoPreview ? (
                    <video
                      className="om-html-detail-video"
                      src={embedSrc}
                      poster={coverSrc ?? undefined}
                      controls
                      autoPlay
                      loop
                      playsInline
                      data-ready={mediaReady ? 'true' : undefined}
                      onLoadedData={() => markFrameReady(frameIdentity)}
                      onCanPlay={() => markFrameReady(frameIdentity)}
                      onError={() => setFailedFrameIdentity(frameIdentity)}
                    />
                  ) : (
                    <iframe
                      ref={iframeRef}
                      className="om-html-detail-iframe"
                      {...(sourceReady ? { src: embedSrc } : {})}
                      title={localized.title}
                      sandbox="allow-scripts allow-same-origin allow-forms allow-pointer-lock allow-modals"
                      data-ready={mediaReady ? 'true' : undefined}
                      onLoad={() => {
                        if (sourceReady) markFrameReady(frameIdentity);
                      }}
                      onError={() => setFailedFrameIdentity(frameIdentity)}
                    />
                  )
                ) : activeItem ? (
                  <div className="om-html-detail-external">
                    {coverSrc && (
                      <img
                        src={coverSrc}
                        alt={localized.title}
                        className="om-html-detail-external-cover"
                      />
                    )}
                    <RemixIcon name="external-link-line" size={24} />
                    <span>{t('This external creation opens in a separate tab.')}</span>
                    {openTabHref && (
                      <a href={openTabHref} target="_blank" rel="noopener noreferrer" className="om-html-primary-btn">
                        {t('Open external link')}
                      </a>
                    )}
                  </div>
                ) : null}

                {showLoaderOverlay && (
                  <div
                    className="om-html-detail-loader"
                    data-detail-loader="true"
                    data-hidden={mediaReady ? 'true' : undefined}
                    role="status"
                    aria-live="polite"
                  >
                    {showProgress && (
                      <div className="om-html-detail-progress" aria-hidden="true">
                        <div className="om-html-detail-progress-bar" />
                      </div>
                    )}

                    {coverSrc && brokenCoverSrc !== coverSrc ? (
                      <>
                        <img
                          src={coverSrc}
                          alt=""
                          aria-hidden="true"
                          className="om-html-detail-loader-ambient"
                          onError={() => setBrokenCoverSrc(coverSrc)}
                        />
                        <div className="om-html-detail-loader-scrim" aria-hidden="true" />
                        <div className="om-html-detail-loader-card">
                          <img
                            src={coverSrc}
                            alt={localized.title}
                            className="om-html-detail-loader-cover"
                            onError={() => setBrokenCoverSrc(coverSrc)}
                          />
                        </div>
                      </>
                    ) : (
                      <div
                        className="om-html-detail-loader-fallback"
                        data-category={activeItem?.category ?? 'other'}
                      >
                        {activeItem ? (
                          <div className="om-html-detail-loader-brand">
                            <span className="om-html-detail-loader-emblem">
                              <RemixIcon name={CATEGORY_VISUAL_META[activeItem.category].fillIcon} size={22} />
                            </span>
                            <span className="om-html-detail-loader-title">{localized.title}</span>
                            <span className="om-html-detail-loader-sub">
                              {activeItem.authorName} · {t(CATEGORY_VISUAL_META[activeItem.category].label)}
                            </span>
                          </div>
                        ) : (
                          <OpenDesignLoadingMark height={28} />
                        )}
                      </div>
                    )}

                    <div
                      className="om-html-detail-loader-pill"
                      data-slow={(isSlowLoad || loadFailed) ? 'true' : undefined}
                    >
                      <span className="om-html-detail-loader-status">
                        {!loadFailed && <span className="om-html-detail-spinner" aria-hidden="true" />}
                        <span>
                          {isSlowLoad || loadFailed
                            ? t('Taking longer than expected')
                            : (localized.title ? `${localized.title} · ${t('Loading preview…')}` : t('Loading preview…'))}
                        </span>
                      </span>
                      {(isSlowLoad || loadFailed) && (
                        <div className="om-html-detail-loader-actions">
                          <Button
                            type="button"
                            size="sm"
                            variant="plain"
                            className="om-html-detail-loader-action"
                            onClick={handleRetryPreview}
                          >
                            {t('Retry')}
                          </Button>
                          {openTabHref && (
                            <Button
                              type="button"
                              size="sm"
                              variant="plain"
                              className="om-html-detail-loader-action"
                              onClick={() => window.open(openTabHref, '_blank', 'noopener,noreferrer')}
                            >
                              {t('Open tab')}
                            </Button>
                          )}
                          {canSwitch && (
                            <Button
                              type="button"
                              size="sm"
                              variant="plain"
                              className="om-html-detail-loader-action"
                              onClick={goNext}
                            >
                              {t('Next item')}
                            </Button>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>

              <div
                className="om-html-detail-swipe-strip"
                aria-hidden="true"
                onPointerDown={onSwipePointerDown}
                onPointerUp={onSwipePointerEnd}
                onPointerCancel={() => { pointerSwipeRef.current = null; }}
              />
            </div>
          </div>

          <nav
            className="om-html-detail-rail"
            aria-label={t('Feed navigation')}
            onWheel={handleRailWheel}
          >
            <div className="om-html-detail-rail-group">
              <div className="om-html-detail-rail-item" data-action="previous">
                <Tooltip label={`${t('Previous item')} (Alt+↑)`} side="left">
                  <IconButton
                    type="button"
                    variant="plain"
                    className="om-html-detail-rail-btn"
                    aria-label={t('Previous item')}
                    disabled={!canGoPrevious}
                    onClick={goPrevious}
                    icon={<RemixIcon name="arrow-down-s-line" size={18} className="om-html-chevron-up" />}
                  />
                </Tooltip>
              </div>

              <div className="om-html-detail-rail-item" data-action="next">
                <Tooltip label={`${t('Next item')} (Alt+↓)`} side="left">
                  <IconButton
                    type="button"
                    variant="plain"
                    className="om-html-detail-rail-btn"
                    data-tone="primary"
                    aria-label={t('Next item')}
                    disabled={!canSwitch}
                    onClick={goNext}
                    icon={<RemixIcon name="arrow-down-s-line" size={18} />}
                  />
                </Tooltip>
              </div>

              <div className="om-html-detail-rail-item" data-action="random">
                <Tooltip label={t('Random pick')} side="left">
                  <IconButton
                    type="button"
                    variant="plain"
                    className="om-html-detail-rail-btn"
                    aria-label={t('Random pick')}
                    disabled={!canSwitch}
                    onClick={pickRandom}
                    icon={<RemixIcon name="repeat-line" size={17} />}
                  />
                </Tooltip>
              </div>
            </div>

            <span className="om-html-detail-rail-sep" aria-hidden="true" />

            <div className="om-html-detail-rail-group">
              <div className="om-html-detail-rail-item" data-action="like">
                <Tooltip label={t(viewer.liked ? 'Liked' : 'Like')} side="left">
                  <Button
                    type="button"
                    variant="plain"
                    className="om-html-detail-rail-btn"
                    data-liked={viewer.liked || undefined}
                    aria-label={t(viewer.liked ? 'Liked' : 'Like')}
                    aria-pressed={viewer.liked}
                    disabled={!activeItem}
                    onClick={() => void toggleLike()}
                  >
                    <RemixIcon name={viewer.liked ? 'thumb-up-fill' : 'thumb-up-line'} size={17} />
                  </Button>
                </Tooltip>
                {(activeItem?.stats.likes ?? 0) > 0 && (
                  <span className="om-html-detail-rail-label" data-liked={viewer.liked || undefined}>
                    {formatCompactMetric(activeItem!.stats.likes)}
                  </span>
                )}
              </div>

              <div className="om-html-detail-rail-item" data-action="comments">
                <Tooltip label={t('Details & Comments')} side="left">
                  <Button
                    type="button"
                    variant="plain"
                    className="om-html-detail-rail-btn"
                    data-active={asideOpen || undefined}
                    aria-label={t('Details & Comments')}
                    aria-pressed={asideOpen}
                    onClick={() => setAsideOpen(prev => !prev)}
                  >
                    <RemixIcon name={asideOpen ? 'chat-1-fill' : 'chat-1-line'} size={17} />
                  </Button>
                </Tooltip>
                {comments.length > 0 && (
                  <span className="om-html-detail-rail-label" data-active={asideOpen || undefined}>
                    {formatCompactMetric(comments.length)}
                  </span>
                )}
              </div>

              {activeItem?.allowRemix && (
                <div className="om-html-detail-rail-item" data-action="remix">
                  <Tooltip label={t('Remix')} side="left">
                    <Button
                      type="button"
                      variant="plain"
                      className="om-html-detail-rail-btn"
                      data-tone="accent"
                      aria-label={t('Remix')}
                      onClick={() => {
                        void htmlCommunityClient.interact(activeItem.id, { action: 'remix' }).catch(() => {});
                        onRemix(activeItem);
                      }}
                    >
                      <RemixIcon name="sparkling-line" size={17} />
                    </Button>
                  </Tooltip>
                </div>
              )}
            </div>
          </nav>
          </div>

          {asideOpen && (
            <>
              <div
                className="om-html-detail-aside-backdrop"
                aria-hidden="true"
                onClick={() => setAsideOpen(false)}
              />
              <aside className="om-html-detail-aside" aria-label={t('Details & Comments')}>
                <div className="om-html-detail-aside-head">
                  <div className="om-html-detail-aside-title-wrap">
                    {loading && !activeItem ? (
                      <Skeleton className="om-html-detail-skeleton-title" />
                    ) : (
                      <h2 className="om-html-detail-aside-title">
                        {localized.title}
                      </h2>
                    )}
                    {activeItem && (
                      <span className="om-html-detail-aside-meta">
                        <CreatorAvatar
                          authorId={activeItem.authorId}
                          authorName={activeItem.authorName}
                          avatarUrl={activeItem.authorAvatar}
                          avatarSpec={commentAvatarMap.get(activeItem.authorId)}
                          size="xs"
                        />
                        <span className="om-html-detail-aside-meta-text">
                          {activeItem.authorName} · {t(CATEGORY_VISUAL_META[activeItem.category].label)}
                          {activeItem.webPublish?.version ? ` · v${activeItem.webPublish.version}` : ''}
                        </span>
                      </span>
                    )}
                  </div>
                  <IconButton
                    type="button"
                    size="sm"
                    variant="plain"
                    className="om-html-detail-bar-btn"
                    aria-label={t('Close')}
                    onClick={() => setAsideOpen(false)}
                    icon={<RemixIcon name="close-line" size={16} />}
                  />
                </div>

                {loading && !activeItem && (
                  <div
                    className="om-html-detail-aside-skeleton"
                    role="status"
                    aria-busy="true"
                    aria-label={t('Loading…')}
                  >
                    <div className="om-html-detail-skeleton-meta">
                      <Skeleton className="om-html-detail-skeleton-avatar" />
                      <Skeleton className="om-html-detail-skeleton-sub" />
                    </div>
                    <Skeleton className="om-html-detail-skeleton-line" />
                    <Skeleton className="om-html-detail-skeleton-line-short" />
                    <div className="om-html-detail-skeleton-actions">
                      <Skeleton className="om-html-detail-skeleton-cta" />
                      <Skeleton className="om-html-detail-skeleton-cta" />
                    </div>
                    <div className="om-html-detail-skeleton-reactions">
                      <Skeleton className="om-html-detail-skeleton-pill" />
                      <Skeleton className="om-html-detail-skeleton-pill" />
                      <Skeleton className="om-html-detail-skeleton-pill" />
                      <Skeleton className="om-html-detail-skeleton-pill" />
                    </div>
                    <div className="om-html-detail-skeleton-comment">
                      <Skeleton className="om-html-detail-skeleton-sub" />
                      <Skeleton className="om-html-detail-skeleton-line" />
                    </div>
                    <div className="om-html-detail-skeleton-comment">
                      <Skeleton className="om-html-detail-skeleton-sub" />
                      <Skeleton className="om-html-detail-skeleton-line-short" />
                    </div>
                  </div>
                )}

                {localized.description && (
                  <div className="om-html-detail-desc-wrap">
                    <p className="om-html-detail-desc" data-expanded={descExpanded || undefined}>
                      {localized.description}
                    </p>
                    {localized.description.length > 110 && (
                      <Button
                        type="button"
                        variant="plain"
                        className="om-html-detail-more-link"
                        onClick={() => setDescExpanded(prev => !prev)}
                      >
                        {t(descExpanded ? 'Show less' : 'Show more')}
                      </Button>
                    )}
                  </div>
                )}

                {activeItem && (
                  <>
                    <div className="om-html-detail-action-row">
                      {activeItem.allowRemix && (
                        <Button
                          type="button"
                          variant="plain"
                          className="om-html-detail-primary-cta"
                          onClick={() => {
                            void htmlCommunityClient.interact(activeItem.id, { action: 'remix' }).catch(() => {});
                            onRemix(activeItem);
                          }}
                        >
                          <RemixIcon name="sparkling-line" size={15} />
                          <span>{t('Remix')}</span>
                        </Button>
                      )}
                      <Tooltip label={t(viewer.liked ? 'Liked' : 'Like')}>
                        <IconButton
                          type="button"
                          size="sm"
                          variant="plain"
                          className="om-html-detail-icon-action"
                          data-liked={viewer.liked || undefined}
                          aria-label={t(viewer.liked ? 'Liked' : 'Like')}
                          aria-pressed={viewer.liked}
                          onClick={() => void toggleLike()}
                          icon={<RemixIcon name={viewer.liked ? 'thumb-up-fill' : 'thumb-up-line'} size={15} />}
                        />
                      </Tooltip>
                      <Tooltip label={t(viewer.bookmarked ? 'Saved' : 'Save')}>
                        <IconButton
                          type="button"
                          size="sm"
                          variant="plain"
                          className="om-html-detail-icon-action"
                          data-active={viewer.bookmarked || undefined}
                          aria-label={t(viewer.bookmarked ? 'Saved' : 'Save')}
                          aria-pressed={viewer.bookmarked}
                          onClick={() => void toggleBookmark()}
                          icon={<RemixIcon name={viewer.bookmarked ? 'bookmark-fill' : 'bookmark-line'} size={15} />}
                        />
                      </Tooltip>
                      <Tooltip label={t(copied ? 'Copied' : 'Copy link')}>
                        <IconButton
                          type="button"
                          size="sm"
                          variant="plain"
                          className="om-html-detail-icon-action"
                          data-active={copied || undefined}
                          aria-label={t(copied ? 'Copied' : 'Copy link')}
                          onClick={() => void copyShareUrl()}
                          icon={<RemixIcon name={copied ? 'check-line' : 'link'} size={15} />}
                        />
                      </Tooltip>
                    </div>

                    {(fullShareUrl || canDownloadHtml) && (
                      <div className="om-html-detail-share-row">
                        {fullShareUrl && (
                          <Button
                            type="button"
                            size="sm"
                            variant="plain"
                            className="om-html-detail-tool-btn"
                            onClick={() => void copyEmbedCode()}
                          >
                            <RemixIcon name={embedCopied ? 'check-line' : 'code-s-slash-line'} size={13} />
                            <span>{t(embedCopied ? 'Embed copied' : 'Copy embed code')}</span>
                          </Button>
                        )}
                        {shareOnXHref && (
                          <a
                            href={shareOnXHref}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="om-html-detail-tool-btn om-html-link-anchor"
                            onClick={() => { void htmlCommunityClient.interact(activeItem.id, { action: 'share' }).catch(() => {}); }}
                          >
                            <RemixIcon name="share-forward-line" size={13} />
                            <span>{t('Share on X')}</span>
                          </a>
                        )}
                        {canDownloadHtml && (
                          <Button
                            type="button"
                            size="sm"
                            variant="plain"
                            className="om-html-detail-tool-btn"
                            disabled={downloadingHtml}
                            onClick={() => void downloadHtmlSource()}
                          >
                            <RemixIcon name="download-2-line" size={13} />
                            <span>{t('Download HTML')}</span>
                          </Button>
                        )}
                      </div>
                    )}

                    <div className="om-html-detail-reactions">
                      {visibleReactions.map(reaction => {
                        const active = viewer.reactions.includes(reaction);
                        const count = activeItem.stats.reactions[reaction] ?? 0;
                        return (
                          <Button
                            key={reaction}
                            type="button"
                            size="sm"
                            variant="plain"
                            className="om-html-detail-react-pill"
                            data-active={active || undefined}
                            aria-pressed={active}
                            onClick={() => void toggleReaction(reaction)}
                          >
                            <span>{REACTION_EMOJI[reaction]}</span>
                            {count > 0 && <span>{count}</span>}
                          </Button>
                        );
                      })}
                      <Popover
                        side="top"
                        align="start"
                        initialFocus={false}
                        aria-label={t('Add reaction')}
                        className="om-html-detail-react-popover"
                        trigger={
                          <Button
                            type="button"
                            size="sm"
                            variant="plain"
                            className="om-html-detail-react-add"
                            aria-label={t('Add reaction')}
                          >
                            <RemixIcon name="add-line" size={13} />
                            {visibleReactions.length === 0 && <span>{t('Add reaction')}</span>}
                          </Button>
                        }
                      >
                        <div className="om-html-detail-react-grid">
                          {HTML_COMMUNITY_REACTIONS.map(reaction => {
                            const active = viewer.reactions.includes(reaction);
                            return (
                              <Button
                                key={reaction}
                                type="button"
                                size="sm"
                                variant="plain"
                                className="om-html-detail-react-option"
                                data-active={active || undefined}
                                aria-pressed={active}
                                onClick={() => void toggleReaction(reaction)}
                              >
                                <span>{REACTION_EMOJI[reaction]}</span>
                              </Button>
                            );
                          })}
                        </div>
                      </Popover>
                    </div>

                    {allTags.length > 0 && (
                      <div className="om-html-detail-tags">
                        {visibleTags.map(tag => (
                          <Button
                            key={tag}
                            type="button"
                            size="sm"
                            variant="plain"
                            className="om-html-topic-pill"
                            onClick={() => {
                              onSelectTopic(tag);
                              onClose();
                            }}
                          >
                            #{tag}
                          </Button>
                        ))}
                        {allTags.length > 3 && (
                          <Button
                            type="button"
                            size="sm"
                            variant="plain"
                            className="om-html-detail-tag-toggle"
                            onClick={() => setTagsExpanded(prev => !prev)}
                          >
                            {tagsExpanded ? t('Show less') : `+${allTags.length - 3}`}
                          </Button>
                        )}
                      </div>
                    )}

                    <div className="om-html-detail-comments">
                      <h3 className="om-html-detail-comments-title">
                        {comments.length > 0 ? t('Comments ({count})', { count: comments.length }) : t('Comments')}
                      </h3>

                      {replyTo && (
                        <div className="om-html-detail-reply-banner">
                          <span>{t('Replying to {name}', { name: replyTo.authorName })}</span>
                          <Button
                            type="button"
                            size="sm"
                            variant="plain"
                            className="om-html-detail-reply-cancel"
                            onClick={() => setReplyTo(null)}
                          >
                            {t('Cancel')}
                          </Button>
                        </div>
                      )}

                      <div className="om-html-detail-comment-box">
                        <input
                          data-panel-search-input
                          className="om-html-detail-comment-input"
                          value={commentBody}
                          onChange={e => setCommentBody(e.target.value)}
                          onKeyDown={e => {
                            if (e.key === 'Enter' && !e.shiftKey) {
                              e.preventDefault();
                              void submitComment();
                            }
                          }}
                          placeholder={t('Write a comment…')}
                        />
                        <Button
                          type="button"
                          size="sm"
                          variant="plain"
                          className="om-html-detail-comment-post"
                          disabled={posting || !commentBody.trim()}
                          onClick={() => void submitComment()}
                        >
                          {t('Post')}
                        </Button>
                      </div>

                      {topComments.length > 0 && (
                        <div className="om-html-comment-list">
                          {topComments.map(c => (
                            <div key={c.id} className="om-html-detail-comment-thread">
                              <div className="om-html-comment-item">
                                <div className="om-html-detail-comment-row">
                                  <span className="om-html-detail-comment-author">
                                    <CreatorAvatar
                                      authorId={c.authorId || c.authorName}
                                      authorName={c.authorName}
                                      avatarSpec={commentAvatarMap.get(c.authorId || c.authorName)}
                                      size="xs"
                                    />
                                    <strong className="om-html-detail-comment-name">{c.authorName}</strong>
                                  </span>
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="plain"
                                    className="om-html-detail-reply-btn"
                                    onClick={() => setReplyTo(c)}
                                  >
                                    {t('Reply')}
                                  </Button>
                                </div>
                                <p className="om-html-detail-comment-body">{c.body}</p>
                              </div>
                              {(repliesByParent.get(c.id) ?? []).map(reply => (
                                <div key={reply.id} className="om-html-comment-item om-html-comment-reply">
                                  <span className="om-html-detail-comment-author">
                                    <CreatorAvatar
                                      authorId={reply.authorId || reply.authorName}
                                      authorName={reply.authorName}
                                      avatarSpec={commentAvatarMap.get(reply.authorId || reply.authorName)}
                                      size="xs"
                                    />
                                    <strong className="om-html-detail-comment-name">{reply.authorName}</strong>
                                  </span>
                                  <p className="om-html-detail-comment-body">{reply.body}</p>
                                </div>
                              ))}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </>
                )}
              </aside>
            </>
          )}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
