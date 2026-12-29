import { Button, buttonClasses } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import { Button as PromptButton } from 'open-design-ui-prompt/button';
import { Cascader } from 'open-design-ui-studio/cascader';
import { Menu } from 'open-design-ui-prompt/menu';
import { TabsSliding } from 'open-design-ui-prompt/tabs-sliding';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
  type WheelEvent,
} from 'react';
import {
  HTML_COMMUNITY_CATEGORY_META,
  type HtmlCommunityCategory,
  type HtmlCommunityHotTopic,
  type HtmlCommunitySortMode,
} from '../../../../shared/html-community';
import { localizedHtmlCommunityPath, localizedHtmlTagPath } from '../../../../shared/localized-html-community';
import { Skeleton } from '../../components/ui/Skeleton';
import { useI18n } from '../../i18n/I18n';
import { RemixIcon } from '../../icons/RemixIcons';
import { CATEGORY_VISUAL_META } from './htmlCommunityVisuals';

export const HTML_COMMUNITY_SORT_OPTIONS: ReadonlyArray<{
  id: HtmlCommunitySortMode;
  label: string;
  icon: string;
}> = [
  { id: 'for_you', label: 'For You', icon: 'sparkling-line' },
  { id: 'trending', label: 'Trending', icon: 'fire-line' },
  { id: 'latest', label: 'Latest', icon: 'time-line' },
  { id: 'following', label: 'Following', icon: 'user-3-line' },
];

export function HtmlCommunitySortTabs({
  sort,
  onSelectSort,
}: {
  sort: HtmlCommunitySortMode;
  onSelectSort: (next: HtmlCommunitySortMode) => void;
}) {
  const { t } = useI18n();
  const lastSelectedRef = useRef<HtmlCommunitySortMode>(sort);
  const [mountState, setMountState] = useState<{ key: number; initialValue: HtmlCommunitySortMode }>(() => ({
    key: 0,
    initialValue: sort,
  }));

  useEffect(() => {
    if (sort !== lastSelectedRef.current) {
      lastSelectedRef.current = sort;
      setMountState(prev => ({ key: prev.key + 1, initialValue: sort }));
    }
  }, [sort]);

  const items = useMemo(
    () =>
      HTML_COMMUNITY_SORT_OPTIONS.map(opt => ({
        value: opt.id,
        label: (
          <span className="inline-flex items-center gap-1.5">
            <RemixIcon name={opt.icon} size={14} />
            <span>{t(opt.label)}</span>
          </span>
        ),
        content: null,
      })),
    [t],
  );

  return (
    <TabsSliding
      key={mountState.key}
      label={t('Feed sort')}
      defaultValue={mountState.initialValue}
      items={items}
      className="[&_[data-slot=tabs]]:gap-0 [&_[data-slot=tabs-panel]]:hidden [&_[data-slot=tabs-trigger]]:text-step-13"
      onValueChange={next => {
        const nextSort = next as HtmlCommunitySortMode;
        lastSelectedRef.current = nextSort;
        onSelectSort(nextSort);
      }}
    />
  );
}

export function HtmlCommunityTopicsBar({
  loadingInitial,
  hotTopics,
  activeTopic,
  followedTopics,
  onToggleTopic,
}: {
  loadingInitial: boolean;
  hotTopics: readonly HtmlCommunityHotTopic[];
  activeTopic: string;
  followedTopics: ReadonlySet<string>;
  onToggleTopic: (tag: string) => void;
}) {
  const { t, locale } = useI18n();
  if (!loadingInitial && hotTopics.length === 0) return null;
  return (
    <section className="om-html-main-topics" aria-label={t('Topics to Follow')}>
      <div className="om-html-topic-wrap" aria-busy={loadingInitial ? true : undefined}>
        {loadingInitial
          ? Array.from({ length: 10 }, (_, idx) => (
              <Skeleton key={`sk-topic-${idx}`} className="om-html-skeleton-topic-pill" />
            ))
          : hotTopics.map(tp => {
              const followed = followedTopics.has(tp.tag);
              const active = activeTopic === tp.tag;
              return (
                <a
                  key={tp.tag}
                  href={localizedHtmlTagPath(locale, tp.tag)}
                  className={buttonClasses('plain', '', 'om-html-topic-pill')}
                  data-followed={followed || undefined}
                  data-active={active || undefined}
                  aria-pressed={active}
                  aria-current={active ? 'page' : undefined}
                  onClick={e => {
                    if (!e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey && e.button === 0) {
                      e.preventDefault();
                      onToggleTopic(tp.tag);
                    }
                  }}
                >
                  {followed && <RemixIcon name="check-line" size={11} />}
                  <span>#{tp.tag}</span>
                  {active && <RemixIcon name="close-line" size={11} />}
                </a>
              );
            })}
      </div>
    </section>
  );
}

export function HtmlCommunitySearchInput({
  query,
  onQueryChange,
  titles,
  horizontal = false,
}: {
  query: string;
  onQueryChange: (next: string) => void;
  titles: readonly string[];
  horizontal?: boolean;
}) {
  const { t } = useI18n();
  const searchRef = useRef<HTMLDivElement>(null);
  const [compact, setCompact] = useState(false);

  // Cascader sets its initial expansion on mount. Only switch variants while idle.
  useLayoutEffect(() => {
    const shell = searchRef.current;
    const dock = shell?.parentElement;
    if (!horizontal || !shell || !dock || query) return;
    const sync = () => {
      if (!shell.contains(document.activeElement)) {
        setCompact(dock.clientWidth > 0 && dock.clientWidth < 640);
      }
    };
    sync();
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(sync) : null;
    observer?.observe(dock);
    shell.addEventListener('focusout', sync);
    return () => {
      observer?.disconnect();
      shell.removeEventListener('focusout', sync);
    };
  }, [horizontal, query]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return;
      const target = e.target;
      if (target instanceof HTMLElement && (target.matches('input, textarea') || target.isContentEditable)) return;
      const input = searchRef.current?.querySelector('input');
      if (!input) return;
      e.preventDefault();
      if (input.hidden) searchRef.current?.querySelector('button')?.click();
      else input.focus();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, []);

  const label = t('Search HTML works');
  return (
    <div
      ref={searchRef}
      className="om-html-search-shell"
      data-odui-surface=""
      onKeyDown={e => {
        if (e.key !== 'Escape' || e.nativeEvent.isComposing) return;
        if (query) onQueryChange('');
        else e.currentTarget.querySelector('input')?.blur();
      }}
    >
      <Cascader
        key={compact ? 'compact' : 'search'}
        mode={query ? 'clear' : compact ? 'compact' : 'search'}
        label={label}
        labels={{ search: label, expand: label, clear: t('Clear search'), suggestions: label }}
        placeholder={t('Search HTML works…')}
        value={query}
        onValueChange={onQueryChange}
        suggestions={text => {
          const term = text.trim().toLowerCase();
          return titles.filter(title => {
            const name = title.toLowerCase();
            return name !== term && name.includes(term);
          }).slice(0, 5);
        }}
      />
    </div>
  );
}

type HtmlCommunityDockProps = {
  scrollRef: RefObject<HTMLDivElement | null>;
  mode?: 'vertical' | 'horizontal';
  category: HtmlCommunityCategory | 'all';
  onSelectCategory: (next: HtmlCommunityCategory | 'all') => void;
  query?: string;
  searchTitles?: readonly string[];
  onQueryChange?: (next: string) => void;
  onOpenUpload?: () => void;
};

export function HtmlCommunityDock({
  scrollRef,
  mode = 'vertical',
  category,
  onSelectCategory,
  query,
  searchTitles = [],
  onQueryChange,
  onOpenUpload,
}: HtmlCommunityDockProps) {
  const isHorizontal = mode === 'horizontal';
  const { t, locale } = useI18n();
  const wrapRef = useRef<HTMLElement | null>(null);
  const dockRef = useRef<HTMLDivElement | null>(null);
  const railShellRef = useRef<HTMLDivElement | null>(null);

  const [stuck, setStuck] = useState(false);
  const [overflow, setOverflow] = useState({ start: false, end: false });

  // Track scroll offset with hysteresis via coalesced rAF so Back-to-top reveals smoothly once past the Hero.
  useEffect(() => {
    const scrollEl = scrollRef.current;
    const wrapEl = wrapRef.current;
    if (!scrollEl || !wrapEl) return;

    let rafId = 0;

    const evaluateSticky = () => {
      rafId = 0;
      const top = scrollEl.scrollTop;
      const layoutTop = wrapEl.parentElement?.offsetTop ?? wrapEl.offsetTop;
      const enterAt = Math.max(120, layoutTop - 12);
      const exitAt = Math.max(80, enterAt - 24);
      setStuck(prev => (prev ? top > exitAt : top >= enterAt));
    };

    const onScroll = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(evaluateSticky);
    };

    evaluateSticky();

    const ro = typeof ResizeObserver === 'function' && wrapEl.parentElement
      ? new ResizeObserver(() => {
          if (!rafId) rafId = window.requestAnimationFrame(evaluateSticky);
        })
      : null;
    if (ro && wrapEl.parentElement) ro.observe(wrapEl.parentElement);

    scrollEl.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      ro?.disconnect();
      scrollEl.removeEventListener('scroll', onScroll);
    };
  }, [scrollRef]);

  // Track horizontal overflow on narrow layouts where the category menu switches to a horizontal rail.
  const getRailList = useCallback(
    () => railShellRef.current?.querySelector<HTMLElement>('.om-html-cat-rail') ?? null,
    [],
  );

  const syncRailMetrics = useCallback(() => {
    const rail = getRailList();
    if (!rail) return;

    const maxScroll = rail.scrollWidth - rail.clientWidth;
    const start = rail.scrollLeft > 4;
    const end = maxScroll - rail.scrollLeft > 4;
    setOverflow(prev => (prev.start === start && prev.end === end ? prev : { start, end }));
  }, [getRailList]);

  useLayoutEffect(() => {
    syncRailMetrics();
    const rail = getRailList();
    const activeEl = rail?.querySelector<HTMLElement>('.om-html-cat-chip[data-active]');
    if (rail && activeEl && typeof rail.scrollTo === 'function' && rail.scrollWidth > rail.clientWidth) {
      const elLeft = activeEl.offsetLeft;
      const elRight = elLeft + activeEl.offsetWidth;
      if (elLeft < rail.scrollLeft || elRight > rail.scrollLeft + rail.clientWidth) {
        const reduced = typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        rail.scrollTo({
          left: Math.max(0, elLeft - Math.max(0, (rail.clientWidth - activeEl.offsetWidth) / 2)),
          behavior: reduced ? 'auto' : 'smooth',
        });
      }
    }
  }, [category, stuck, locale, getRailList, syncRailMetrics]);

  useEffect(() => {
    const rail = getRailList();
    if (!rail) return;
    const onScroll = () => syncRailMetrics();
    const onResize = () => syncRailMetrics();
    rail.addEventListener('scroll', onScroll, { passive: true });
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(onResize) : null;
    ro?.observe(rail);
    return () => {
      rail.removeEventListener('scroll', onScroll);
      ro?.disconnect();
    };
  }, [getRailList, syncRailMetrics]);

  const scrollRailBy = (dir: -1 | 1) => {
    const rail = getRailList();
    if (!rail || typeof rail.scrollBy !== 'function') return;
    rail.scrollBy({ left: dir * Math.max(180, rail.clientWidth * 0.65), behavior: 'smooth' });
  };

  const handleRailWheel = (e: WheelEvent<HTMLElement>) => {
    const rail = getRailList();
    if (!rail || rail.scrollWidth <= rail.clientWidth) return;
    if (!e.ctrlKey && Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
      rail.scrollLeft += e.deltaY;
    }
  };

  function renderCategoryItem(
    id: HtmlCommunityCategory | 'all',
    label: string,
    lineIcon: string,
    fillIcon: string,
  ) {
    const selected = category === id;
    const href = id === 'all'
      ? localizedHtmlCommunityPath(locale)
      : `${localizedHtmlCommunityPath(locale)}/category/${id}`;
    return (
      <Menu.Item
        key={id}
        value={id}
        href={href}
        data-category={id}
        onClick={e => {
          if (!e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey && e.button === 0) {
            e.preventDefault();
          }
        }}
        className={`om-html-cat-chip group/row flex h-auto shrink-0 justify-start whitespace-nowrap ${
          isHorizontal ? 'w-auto gap-1.5 rounded-full px-2.5 py-2' : 'w-full gap-2.5 rounded-xl px-3 py-2'
        } text-step-13 font-medium leading-normal
          text-text-1 not-data-[disabled]:hover:text-text-0 not-data-[disabled]:active:scale-100
          data-[active]:bg-(--rail-selected) data-[active]:text-text-0
          [&_[data-slot=menu-item-icon]]:size-[18px] [&_[data-slot=menu-item-icon]>svg]:size-[18px]
          ${selected
            ? 'not-data-[disabled]:hover:bg-(--rail-selected) not-data-[disabled]:active:text-text-0'
            : 'not-data-[disabled]:hover:bg-text-1/6'}`}
        icon={selected ? <RemixIcon name={fillIcon} size={18} /> : (
          <>
            <RemixIcon name={lineIcon} size={18} className="group-hover/row:hidden" />
            <RemixIcon name={fillIcon} size={18} className="hidden group-hover/row:block" />
          </>
        )}
      >
        {label}
      </Menu.Item>
    );
  }

  return (
    <nav
      ref={wrapRef}
      className="om-html-dock-wrap"
      data-layout={mode}
      data-stuck={stuck || undefined}
      aria-label={t('Categories')}
      onTransitionEnd={e => {
        if (e.target === e.currentTarget) syncRailMetrics();
      }}
    >
      <div ref={dockRef} className="om-html-dock">
        {!isHorizontal && onQueryChange && (
          <HtmlCommunitySearchInput query={query ?? ''} onQueryChange={onQueryChange} titles={searchTitles} />
        )}

        <div
          ref={railShellRef}
          className="om-html-cat-rail-shell [--rail-selected:light-dark(var(--motion-hover),var(--motion-nav-hover))] [--od-nav-hover:color-mix(in_srgb,var(--color-text-1)_6%,transparent)]"
          data-overflow-start={overflow.start || undefined}
          data-overflow-end={overflow.end || undefined}
        >
          <div
            className="om-html-cat-arrow-shell"
            data-side="start"
            data-visible={overflow.start || undefined}
            aria-hidden={!overflow.start || undefined}
          >
            <div className="om-html-cat-arrow-clip">
              <IconButton
                type="button"
                variant="plain"
                className="om-html-cat-arrow"
                tabIndex={overflow.start ? 0 : -1}
                aria-label={t('Scroll left')}
                onClick={() => scrollRailBy(-1)}
                icon={<RemixIcon name="arrow-left-s-line" size={16} />}
              />
            </div>
          </div>

          <Menu
            aria-label={t('Categories')}
            mode={mode}
            variant="subtle"
            value={category}
            onValueChange={val => onSelectCategory(val as HtmlCommunityCategory | 'all')}
            className="om-html-cat-menu bg-transparent px-0 gap-0"
            listClassName="om-html-cat-rail gap-1"
            onWheel={handleRailWheel}
          >
            {renderCategoryItem('all', t('All'), 'apps-2-line', 'apps-2-fill')}
            {HTML_COMMUNITY_CATEGORY_META.map(cat => {
              const vis = CATEGORY_VISUAL_META[cat.id];
              return renderCategoryItem(cat.id, t(cat.label), vis.lineIcon, vis.fillIcon);
            })}
          </Menu>

          <div
            className="om-html-cat-arrow-shell"
            data-side="end"
            data-visible={overflow.end || undefined}
            aria-hidden={!overflow.end || undefined}
          >
            <div className="om-html-cat-arrow-clip">
              <IconButton
                type="button"
                variant="plain"
                className="om-html-cat-arrow"
                tabIndex={overflow.end ? 0 : -1}
                aria-label={t('Scroll right')}
                onClick={() => scrollRailBy(1)}
                icon={<RemixIcon name="arrow-right-s-line" size={16} />}
              />
            </div>
          </div>
        </div>

        {!isHorizontal && onOpenUpload && (
          <div className="om-html-dock-utils">
            <div className="om-html-dock-actions">
              <PromptButton
                type="button"
                variant="primary"
                size="lg"
                icon={<RemixIcon name="upload-2-line" size={16} />}
                className="om-html-dock-upload-btn"
                onClick={onOpenUpload}
              >
                <span>{t('Upload')}</span>
                <span className="om-html-free-badge">{t('FREE')}</span>
              </PromptButton>
            </div>
          </div>
        )}

        {isHorizontal && onQueryChange && (
          <HtmlCommunitySearchInput query={query ?? ''} onQueryChange={onQueryChange} titles={searchTitles} horizontal />
        )}
      </div>
    </nav>
  );
}

export type HtmlActiveFilterBarProps = {
  activeTopic: string;
  onClearTopic: () => void;
  query: string;
  onClearQuery: () => void;
  followedTopics: ReadonlySet<string>;
  onToggleFollowTopic: (topic: string) => void;
  totalCount?: number;
  onResetAll: () => void;
};

/**
 * Renders removable condition chips and context follow controls above the feed grid.
 */
export function HtmlActiveFilterBar({
  activeTopic,
  onClearTopic,
  query,
  onClearQuery,
  followedTopics,
  onToggleFollowTopic,
  totalCount,
  onResetAll,
}: HtmlActiveFilterBarProps) {
  const { t } = useI18n();
  const trimmedQuery = query.trim();
  const hasTopic = Boolean(activeTopic);
  const hasQuery = Boolean(trimmedQuery);
  const activeConditionCount = (hasTopic ? 1 : 0) + (hasQuery ? 1 : 0);
  const hasActiveFilters = activeConditionCount > 0;

  return (
    <div
      className="om-html-active-filters-shell"
      data-open={hasActiveFilters || undefined}
      aria-hidden={!hasActiveFilters || undefined}
    >
      <div className="om-html-active-filters-clip">
        {hasActiveFilters && (
          <div className="om-html-active-filters" role="region" aria-label={t('Active filters')}>
            <div className="om-html-active-filters-chips">
              {hasTopic && (
                <div className="om-html-filter-group">
                  <span
                    className="om-html-filter-chip"
                    data-kind="topic"
                    data-followed={followedTopics.has(activeTopic) || undefined}
                  >
                    <span className="om-html-filter-chip-label">#{activeTopic}</span>
                    <IconButton
                      type="button"
                      size="sm"
                      variant="plain"
                      className="om-html-filter-chip-remove"
                      aria-label={t('Clear topic')}
                      onClick={onClearTopic}
                      icon={<RemixIcon name="close-line" size={12} />}
                    />
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="plain"
                    className="om-html-filter-pill"
                    data-kind="topic"
                    data-active={followedTopics.has(activeTopic) || undefined}
                    onClick={() => onToggleFollowTopic(activeTopic)}
                  >
                    <RemixIcon name={followedTopics.has(activeTopic) ? 'check-line' : 'add-line'} size={13} />
                    <span>
                      {followedTopics.has(activeTopic) ? t('Following topic') : t('Follow topic')}
                    </span>
                  </Button>
                </div>
              )}

              {hasQuery && (
                <span className="om-html-filter-chip" data-kind="search">
                  <RemixIcon name="search-line" size={12} />
                  <span className="om-html-filter-chip-label">“{trimmedQuery}”</span>
                  <IconButton
                    type="button"
                    size="sm"
                    variant="plain"
                    className="om-html-filter-chip-remove"
                    aria-label={t('Clear search')}
                    onClick={onClearQuery}
                    icon={<RemixIcon name="close-line" size={12} />}
                  />
                </span>
              )}
            </div>

            <div className="om-html-active-filters-meta">
              {typeof totalCount === 'number' && (
                <span className="om-html-filter-count">
                  {t('{count} works', { count: totalCount })}
                </span>
              )}
              {activeConditionCount > 1 && (
                <Button
                  type="button"
                  size="sm"
                  variant="plain"
                  className="om-html-filter-reset"
                  onClick={onResetAll}
                >
                  <RemixIcon name="refresh-line" size={12} />
                  <span>{t('Reset filters')}</span>
                </Button>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
