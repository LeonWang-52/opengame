// @vitest-environment happy-dom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HtmlCommunityCategory, HtmlCommunityComment, HtmlCommunityItem } from '../../../../shared/html-community';
import { I18nProvider } from '../../i18n/I18n';
import { HtmlCommunityDetailModal } from './HtmlCommunityDetailModal';
import { htmlCommunityClient } from './htmlCommunityClient';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeItem(id: string, title: string, category: HtmlCommunityCategory, authorId: string): HtmlCommunityItem {
  return {
    id,
    slug: id,
    title,
    description: `${title} description`,
    category,
    tags: [category, 'interactive', 'showcase', 'webgl', 'canvas'],
    sourceKind: 'user-published',
    deploymentMode: 'cloud',
    shareUrl: `https://open-design.app/artifact/${id}`,
    previewUrl: 'about:blank',
    coverUrl: null,
    authorId,
    authorName: authorId,
    authorHandle: `@${authorId}`,
    authorAvatar: null,
    visibility: 'public',
    moderationStatus: 'approved',
    moderationReason: null,
    reviewedAt: 1_750_000_000_000,
    allowRemix: true,
    qualityScore: 84,
    createdAt: 1_750_000_000_000,
    updatedAt: 1_750_000_000_000,
    publishedAt: 1_750_000_000_000,
    stats: {
      views: 100,
      plays: 20,
      likes: 15,
      remixes: 3,
      comments: 1,
      shares: 1,
      reactions: { love: 2 },
    },
  };
}

const SAMPLE_ITEMS: HtmlCommunityItem[] = [
  makeItem('item-1', 'Orbital Synth', 'games', 'alice'),
  makeItem('item-2', 'Editorial Matrix', 'web-apps', 'bob'),
  makeItem('item-3', 'Launch Metrics Deck', 'decks-reports', 'carol'),
];

const SAMPLE_COMMENT: HtmlCommunityComment = {
  id: 'comment-1',
  itemId: 'item-1',
  authorId: 'bob',
  authorName: 'Bob',
  authorHandle: '@bob',
  body: 'Clean layout!',
  parentId: null,
  createdAt: 1_750_000_100_000,
};

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    await Promise.resolve();
  }
}

describe('HtmlCommunityDetailModal', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;
  let originalInnerWidth: number;

  beforeEach(() => {
    originalInnerWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: 1440,
    });
    container = document.createElement('div');
    document.body.appendChild(container);

    vi.spyOn(htmlCommunityClient, 'fetchItem').mockImplementation(async (id: string) => {
      const found = SAMPLE_ITEMS.find(item => item.id === id) ?? SAMPLE_ITEMS[0]!;
      return {
        item: found,
        comments: found.id === 'item-1' ? [SAMPLE_COMMENT] : [],
        related: SAMPLE_ITEMS.filter(item => item.id !== found.id),
        viewer: { liked: false, bookmarked: false, reactions: [] },
      };
    });

    vi.spyOn(htmlCommunityClient, 'fetchFeed').mockResolvedValue({
      items: SAMPLE_ITEMS,
      nextCursor: null,
      totalCount: SAMPLE_ITEMS.length,
      categoryCounts: { all: 3, games: 1, 'web-apps': 1, 'decks-reports': 1, 'tools-dashboards': 0, 'motion-3d': 0, other: 0 },
      trendingTopics: [],
    });

    vi.spyOn(htmlCommunityClient, 'interact').mockImplementation(async (id: string) => {
      const found = SAMPLE_ITEMS.find(item => item.id === id) ?? SAMPLE_ITEMS[0]!;
      return {
        item: found,
        viewer: {
          userId: 'viewer-1',
          displayName: 'Viewer',
          handle: '@viewer',
          bio: '',
          avatarUrl: null,
          coverUrl: null,
          coverPreset: 'obsidian-grid',
          website: null,
          createdAt: 1_750_000_000_000,
          updatedAt: 1_750_000_000_000,
          followingCategories: [],
          followingTopics: [],
          followingAuthorIds: [],
          likedItemIds: [],
          bookmarkedItemIds: [],
          reactionsByItem: {},
          recentCategoryHistory: [],
        },
      };
    });
  });

  afterEach(async () => {
    await act(async () => {
      root?.unmount();
      root = null;
    });
    container.remove();
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: originalInnerWidth,
    });
    vi.restoreAllMocks();
  });

  it('supports up/down & random feed switching, Alt+Arrow shortcuts, wheel cooldown, and aside toggle', async () => {
    function Harness() {
      const [activeId, setActiveId] = useState<string | null>('item-1');
      return (
        <I18nProvider locale="en">
          <HtmlCommunityDetailModal
            itemId={activeId}
            poolItems={SAMPLE_ITEMS}
            onSelectItem={setActiveId}
            onClose={() => setActiveId(null)}
            onRemix={() => {}}
            onItemUpdated={() => {}}
            onSelectTopic={() => {}}
          />
        </I18nProvider>
      );
    }

    await act(async () => {
      root = createRoot(container);
      root.render(<Harness />);
      await flushMicrotasks();
    });

    expect(document.body.querySelector('.om-html-detail-popup')).not.toBeNull();
    expect(document.body.querySelector('.om-html-detail-stage')).not.toBeNull();
    expect(document.body.querySelector('.om-html-detail-rail')).not.toBeNull();
    expect(document.body.querySelector('.om-html-detail-aside')).toBeNull();

    const getTitle = () => document.body.querySelector('.om-html-detail-bar-title')?.textContent ?? '';
    const prevBtn = () => document.body.querySelector<HTMLButtonElement>('[data-action="previous"] button')!;
    const nextBtn = () => document.body.querySelector<HTMLButtonElement>('[data-action="next"] button')!;
    const randomBtn = () => document.body.querySelector<HTMLButtonElement>('[data-action="random"] button')!;
    const commentsBtn = () => document.body.querySelector<HTMLButtonElement>('[data-action="comments"] button')!;

    expect(getTitle()).toBe('Orbital Synth');
    expect(prevBtn().disabled).toBe(true);

    // Click Next item -> advances and enables Previous without forcing the drawer open.
    await act(async () => {
      nextBtn().click();
      await flushMicrotasks();
    });
    const afterNext = getTitle();
    expect(afterNext).not.toBe('Orbital Synth');
    expect(prevBtn().disabled).toBe(false);
    expect(document.body.querySelector('.om-html-detail-aside')).toBeNull();

    // Click Random pick -> navigates to a distinct item.
    await act(async () => {
      randomBtn().click();
      await flushMicrotasks();
    });
    const afterRandom = getTitle();
    expect(afterRandom).not.toBe(afterNext);

    // Click Previous item -> restores exact item before Random pick.
    await act(async () => {
      prevBtn().click();
      await flushMicrotasks();
    });
    expect(getTitle()).toBe(afterNext);

    // Plain ArrowDown must NOT switch items inside interactive preview modal.
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      await flushMicrotasks();
    });
    expect(getTitle()).toBe(afterNext);

    // Alt+ArrowDown advances forward and Alt+ArrowUp returns cleanly via capture listener.
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true }));
      await flushMicrotasks();
    });
    expect(getTitle()).toBe(afterRandom);

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', altKey: true, bubbles: true }));
      await flushMicrotasks();
    });
    expect(getTitle()).toBe(afterNext);

    // Rail wheel switching advances once, then suppresses a second rapid wheel event during cooldown.
    const rail = document.body.querySelector('.om-html-detail-rail')!;
    await act(async () => {
      rail.dispatchEvent(new WheelEvent('wheel', { deltaY: 60, bubbles: true }));
      await flushMicrotasks();
    });
    const afterWheelOnce = getTitle();
    expect(afterWheelOnce).toBe(afterRandom);

    await act(async () => {
      rail.dispatchEvent(new WheelEvent('wheel', { deltaY: 60, bubbles: true }));
      await flushMicrotasks();
    });
    expect(getTitle()).toBe(afterWheelOnce);

    // Navigate back to item-1 before verifying progressive disclosure inside the drawer.
    while (getTitle() !== 'Orbital Synth') {
      await act(async () => {
        prevBtn().click();
        await flushMicrotasks();
      });
    }

    // Clicking rail comments button opens the Details & Comments overlay sheet.
    await act(async () => {
      commentsBtn().click();
      await flushMicrotasks();
    });
    const aside = document.body.querySelector('.om-html-detail-aside');
    expect(aside).not.toBeNull();
    expect(aside?.querySelector('.om-html-detail-aside-title')?.textContent).toBe('Orbital Synth');

    // Only non-zero reactions render inline (love: 2), not all 6 reaction options.
    const inlineReactions = aside!.querySelectorAll('.om-html-detail-react-pill');
    expect(inlineReactions.length).toBe(1);
    expect(inlineReactions[0]?.textContent).toContain('2');

    // Clicking the + add-reaction button opens the popover containing all 6 reaction options.
    const addReactionBtn = aside!.querySelector<HTMLButtonElement>('.om-html-detail-react-add')!;
    await act(async () => {
      addReactionBtn.click();
      await flushMicrotasks();
    });
    expect(document.body.querySelectorAll('.om-html-detail-react-grid .om-html-detail-react-option').length).toBe(6);

    // Only 3 tags show initially with a +2 toggle that reveals all 5 tags on click.
    expect(aside!.querySelectorAll('.om-html-detail-tags .om-html-topic-pill').length).toBe(3);
    const tagToggle = aside!.querySelector<HTMLButtonElement>('.om-html-detail-tag-toggle')!;
    expect(tagToggle.textContent).toBe('+2');
    await act(async () => {
      tagToggle.click();
      await flushMicrotasks();
    });
    expect(aside!.querySelectorAll('.om-html-detail-tags .om-html-topic-pill').length).toBe(5);

    // Clicking the backdrop closes the overlay sheet without closing the modal.
    await act(async () => {
      document.body.querySelector<HTMLElement>('.om-html-detail-aside-backdrop')!.click();
      await flushMicrotasks();
    });
    expect(document.body.querySelector('.om-html-detail-aside')).toBeNull();
    expect(document.body.querySelector('.om-html-detail-popup')).not.toBeNull();

    // Clicking the bar title trigger re-opens the overlay sheet and toggles cleanly.
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('.om-html-detail-title-btn')!.click();
      await flushMicrotasks();
    });
    expect(document.body.querySelector('.om-html-detail-aside')).not.toBeNull();
  });

  it('renders cover-first and cold-loading overlays cleanly without blank flashes, and shows slow-load recovery controls', async () => {
    let resolveItem!: (val: Awaited<ReturnType<typeof htmlCommunityClient.fetchItem>>) => void;
    const itemPromise = new Promise<Awaited<ReturnType<typeof htmlCommunityClient.fetchItem>>>(res => {
      resolveItem = res;
    });
    vi.spyOn(htmlCommunityClient, 'fetchItem').mockReturnValueOnce(itemPromise);
    vi.spyOn(htmlCommunityClient, 'fetchFeed').mockResolvedValueOnce({
      items: [],
      nextCursor: null,
      totalCount: 0,
      categoryCounts: { all: 0, games: 0, 'web-apps': 0, 'decks-reports': 0, 'tools-dashboards': 0, 'motion-3d': 0, other: 0 },
      trendingTopics: [],
    });

    // 1. Cold deep link (empty pool) shows branded stage loader + aside skeleton without a blank screen.
    await act(async () => {
      root = createRoot(container);
      root.render(
        <I18nProvider locale="en">
          <HtmlCommunityDetailModal
            itemId="item-1"
            poolItems={[]}
            onClose={() => {}}
            onRemix={() => {}}
            onItemUpdated={() => {}}
            onSelectTopic={() => {}}
          />
        </I18nProvider>,
      );
      await flushMicrotasks();
    });

    expect(document.body.querySelector('.om-html-detail-loader[data-detail-loader="true"]')).not.toBeNull();

    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-action="comments"] button')!.click();
      await flushMicrotasks();
    });
    expect(document.body.querySelector('.om-html-detail-aside-skeleton[aria-busy="true"]')).not.toBeNull();

    const loadedItem = { ...SAMPLE_ITEMS[0]!, previewUrl: 'https://example.com/demo.html' };
    await act(async () => {
      resolveItem({
        item: loadedItem,
        comments: [SAMPLE_COMMENT],
        related: SAMPLE_ITEMS.slice(1),
        viewer: { liked: false, bookmarked: false, reactions: [] },
      });
      await flushMicrotasks();
    });

    expect(document.body.querySelector('.om-html-detail-aside-skeleton')).toBeNull();
    expect(document.body.querySelector('.om-html-detail-loader[data-detail-loader="true"]')).not.toBeNull();

    const iframe = document.body.querySelector<HTMLIFrameElement>('iframe.om-html-detail-iframe')!;
    expect(iframe).not.toBeNull();
    expect(iframe.getAttribute('data-ready')).toBeNull();

    await act(async () => {
      iframe.dispatchEvent(new Event('load'));
      await flushMicrotasks();
    });
    expect(iframe.getAttribute('data-ready')).toBe('true');
    expect(document.body.querySelector('.om-html-detail-loader')?.getAttribute('data-hidden')).toBe('true');

    await act(async () => {
      root?.unmount();
      root = null;
    });

    // 2. Warm pool open with coverUrl renders optimistic cover + slow-load recovery before fetchItem finishes.
    vi.useFakeTimers();
    const slowPromise = new Promise<Awaited<ReturnType<typeof htmlCommunityClient.fetchItem>>>(() => {});
    vi.spyOn(htmlCommunityClient, 'fetchItem').mockReturnValueOnce(slowPromise);
    const coveredPool = [
      { ...SAMPLE_ITEMS[0]!, previewUrl: 'https://example.com/game.html', coverUrl: '/motion-api/games/tower-stack-3d/play/cover.webp' },
      ...SAMPLE_ITEMS.slice(1),
    ];

    await act(async () => {
      root = createRoot(container);
      root.render(
        <I18nProvider locale="en">
          <HtmlCommunityDetailModal
            itemId="item-1"
            poolItems={coveredPool}
            onClose={() => {}}
            onRemix={() => {}}
            onItemUpdated={() => {}}
            onSelectTopic={() => {}}
          />
        </I18nProvider>,
      );
      await flushMicrotasks();
    });

    const coverImg = document.body.querySelector<HTMLImageElement>('img.om-html-detail-loader-cover');
    expect(coverImg).not.toBeNull();
    expect(coverImg!.getAttribute('src')).toContain('cover.webp');
    const warmIframe = document.body.querySelector<HTMLIFrameElement>('iframe.om-html-detail-iframe')!;
    expect(warmIframe).not.toBeNull();
    expect(warmIframe.getAttribute('data-ready')).toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(5200);
    });
    const pill = document.body.querySelector('.om-html-detail-loader-pill[data-slow="true"]');
    expect(pill).not.toBeNull();
    expect(pill!.textContent).toContain('Taking longer than expected');
    const actionButtons = Array.from(pill!.querySelectorAll<HTMLButtonElement>('.om-html-detail-loader-action'));
    expect(actionButtons.map(b => b.textContent)).toEqual(['Retry', 'Open tab', 'Next item']);

    await act(async () => {
      actionButtons[0]!.click();
    });
    expect(document.body.querySelector('.om-html-detail-loader-pill[data-slow="true"]')).toBeNull();

    vi.useRealTimers();
  });
});
