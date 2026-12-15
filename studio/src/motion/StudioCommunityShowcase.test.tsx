// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setCachedCloudDisklessMode } from '../utils/cloudRuntime';
import { consumeExternalCheckoutPending, subscribeEntitlementModal } from './entitlementModalBus';
import { I18nProvider, ensureLocaleNamespaces, useI18n } from '../i18n/I18n';
import * as tracking from './exploreTracking';
import { StudioCommunityShowcase } from './StudioCommunityShowcase';

let account: { state: string; authMode: string; plan?: string; appUserId?: string };
vi.mock('./AccountSettings', () => ({ useAccountSummary: () => ({ account, error: false, refresh: vi.fn() }) }));

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-14T09:00:00Z'));
  setCachedCloudDisklessMode(true);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  setCachedCloudDisklessMode(null);
  vi.restoreAllMocks();
  vi.useRealTimers();
});
async function showOffer() {
  await act(async () => root.render(<StudioCommunityShowcase modality="video" selectedHubId="seedance-2-5"
    onSelectHub={() => {}} onRemix={() => {}} />));
}

it('opens hosted guest sign-in from the offer without leaving the Community tab', async () => {
  account = { state: 'signed-out', authMode: 'oidc' };
  const request = vi.fn();
  const unsubscribe = subscribeEntitlementModal(request);
  try {
    await showOffer();
    await act(async () => host.querySelector<HTMLButtonElement>('button.om-hub-promo-pill')!.click());
    expect(request).toHaveBeenCalledWith(expect.objectContaining({
      mode: 'guest', hookId: 'model_hub_bf_pill', preferPopup: true, attribution: { studioId: 'cinema', modality: 'video' },
    }));
    expect(host.querySelector('.om-studio-community')?.getAttribute('data-hub')).toBe('seedance-2-5');
  } finally {
    unsubscribe();
  }
});

it('binds hosted pricing to the signed-in Free account and opens it in a separate tab', async () => {
  account = { state: 'signed-in', authMode: 'oidc', plan: 'free', appUserId: 'user-42' };
  await showOffer();
  const link = host.querySelector<HTMLAnchorElement>('a.om-hub-promo-pill')!;
  const url = new URL(link.href);
  expect(link.target).toBe('_blank');
  expect(url.origin).toBe(location.origin);
  expect(url.pathname).toBe('/auth/upgrade-handoff');
  expect(url.searchParams.get('requireAuth')).toBe('1');
  expect(url.searchParams.get('expectedAppUserId')).toBe('user-42');
  expect(url.searchParams.get('targetPath')).toContain('/pricing');
  expect(url.searchParams.get('od_entry_source')).toBe('model_hub_bf_pill');
  link.addEventListener('click', event => event.preventDefault(), { once: true });
  await act(async () => link.click());
  expect(consumeExternalCheckoutPending()).toMatchObject({
    hookId: 'model_hub_bf_pill', attribution: { studioId: 'cinema', modality: 'video' },
  });
});

it('omits the upgrade offer for Ultra accounts', async () => {
  account = { state: 'signed-in', authMode: 'oidc', plan: 'ultra' };
  await showOffer();
  expect(host.querySelector('.om-studio-community')).not.toBeNull();
  expect(host.querySelector('.om-hub-promo-pill')).toBeNull();
});

it('keeps a selected category and its tracking key when changing languages', async () => {
  account = { state: 'signed-out', authMode: 'oidc' };
  const report = vi.spyOn(tracking, 'reportHubClick');
  function SwitchLocale() {
    const { setLocale } = useI18n();
    return <button data-switch-locale onClick={() => setLocale('zh-CN')}>Switch language</button>;
  }
  await ensureLocaleNamespaces('zh-CN', ['model-hub']);
  await act(async () => root.render(<I18nProvider initialLocale="en"><SwitchLocale />
    <StudioCommunityShowcase modality="image" selectedHubId="nano-banana-3" onSelectHub={() => {}} onRemix={() => {}} />
  </I18nProvider>));
  const category = [...host.querySelectorAll<HTMLButtonElement>('.om-hub-editorial-tabs button')].find(tab => tab.textContent === 'Architecture')!;
  await act(async () => category.click());
  expect(report).toHaveBeenCalledWith('nano-banana-3', 'hub_videos', 'category_select', expect.objectContaining({ filter: 'architecture-space' }));
  const cardIds = () => [...host.querySelectorAll<HTMLElement>('[data-template-id]')].map(card => card.dataset.templateId);
  const before = cardIds();
  expect(before.length).toBeGreaterThan(0);
  await act(async () => host.querySelector<HTMLButtonElement>('[data-switch-locale]')!.click());
  expect(host.querySelector('.om-hub-editorial-tabs [aria-selected="true"]')?.textContent).not.toBe('Architecture');
  expect(cardIds()).toEqual(before);
});

it('sends one-based card and detail positions and carries the displayed 2:3 ratio into remix', async () => {
  account = { state: 'signed-out', authMode: 'oidc' };
  const remix = vi.fn();
  const report = vi.spyOn(tracking, 'reportHubClick');
  await act(async () => root.render(<StudioCommunityShowcase modality="image" selectedHubId="nano-banana-3" onSelectHub={() => {}} onRemix={remix} />));
  const first = host.querySelector<HTMLElement>('[data-template-id]')!;
  await act(async () => first.querySelector<HTMLButtonElement>('.om-hub-showcase-cta')!.click());
  expect(remix.mock.lastCall?.[4]).toMatchObject({ position: 1, area: 'card' });
  await act(async () => first.querySelector<HTMLButtonElement>('.om-hub-showcase-media button')!.click());
  expect(report).toHaveBeenCalledWith('nano-banana-3', 'hub_videos', 'open_detail', expect.objectContaining({ position: 1 }));
  await act(async () => document.querySelector<HTMLButtonElement>('.om-hub-lightbox-cta')!.click());
  expect(remix.mock.lastCall?.[4]).toMatchObject({ position: 1, area: 'detail' });
  const portrait = host.querySelector<HTMLElement>('[data-template-id="nb3-127"]')!;
  await act(async () => portrait.querySelector<HTMLButtonElement>('.om-hub-showcase-media button')!.click());
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('2:3');
  await act(async () => document.querySelector<HTMLButtonElement>('.om-hub-lightbox-cta')!.click());
  expect(remix.mock.lastCall?.[3]).toBe('2:3');
});
