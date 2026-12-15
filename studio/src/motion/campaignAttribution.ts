import { appendLandingAttribution } from '../../../tracking/browser-attribution';
import { useCallback, useEffect, useState } from 'react';
import { attributedEntryId, buildPlacementId, currentProductId, type MonetizationModality } from '../../../shared/product-identity';
import type { EntitlementHookId } from '../../../tracking/events.ts';
import { isDesktopApp } from '../utils/platformHost';
import { resolveTemplateAttribution } from './entitlementAttribution';
import { appendV2CheckoutParams } from './trackingV2';
import type { ExploreFilters } from './workspacePageRouting';

/**
 * Campaign and monetization links from Studio to the OpenDesign Pricing page.
 *
 * Each link carries the unified 4D `od_*` attribution protocol (`od_origin`, `od_entry_source`, `od_entry_id`,
 * `od_entry_at`, `od_placement_id`, plus the incoming campaign and marketing attribution, with the active campaign as a fallback).
 * Click events keep the raw UUID `entry_id`; OpenGame links add an `opengame-` prefix to `od_entry_id`, which
 * is removed when joining clicks to Pricing visits and payments. No account, installation or device data is
 * placed in the address.
 */
export const BLACK_FRIDAY_CAMPAIGN = 'black_friday_2026';
/**
 * Campaign id of the Year-End window below (`blackFridayActive`): the tracking `campaign_id` of touchpoints 02–12,
 * the Explore Year-End arcade hero and the other entries gated by that window, and the `od_campaign_id` their Pricing
 * links carry by default.
 */
export const YEAR_END_CAMPAIGN = 'year_end_2026';

/**
 * When the Year-End campaign shows: the banner, the Pricing badge, touchpoints 02–12, and the campaign fields on links
 * and events. Scheduled to launch 2026-12-10 17:00 Beijing time and end right after 2027-01-01
 * 23:59:59 Beijing time (2027-01-02 00:00:00+08:00); the end is also the countdown's end.
 * Before launch, teammates/QA can preview all touchpoints via `?preview=yearend` or
 * `localStorage.setItem('opengame.preview.yearend', '1')`.
 */
export const BLACK_FRIDAY_STARTS_AT = Date.parse('2026-12-10T17:00:00+08:00');
export const BLACK_FRIDAY_ENDS_AT = Date.parse('2027-01-02T00:00:00+08:00');
export const YEAR_END_CAMPAIGN_PREVIEW_PARAM = 'yearend';
export const YEAR_END_CAMPAIGN_PREVIEW_KEY = 'opengame.preview.yearend';

export function isYearEndCampaignPreview(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const param = new URLSearchParams(window.location.search).get('preview');
    if (param === YEAR_END_CAMPAIGN_PREVIEW_PARAM) return true;
    if (param === '0' || param === 'off' || param === 'false') return false;
  } catch {
    // Ignore malformed location search.
  }
  try {
    return localStorage.getItem(YEAR_END_CAMPAIGN_PREVIEW_KEY) === '1';
  } catch {
    return false;
  }
}

export function blackFridayActive(now?: number) {
  if (now === undefined && isYearEndCampaignPreview()) return true;
  const timestamp = now ?? Date.now();
  return timestamp >= BLACK_FRIDAY_STARTS_AT && timestamp < BLACK_FRIDAY_ENDS_AT;
}

/**
 * Legacy Explore Black Friday hero takeover window — retired now that the Black Friday promo has ended.
 * Kept exported for compatibility; always returns false so only the Year-End hero can activate.
 */
export const BLACK_FRIDAY_HERO_STARTS_AT = Date.parse('2026-11-25T20:00:00+08:00');
export const BLACK_FRIDAY_HERO_ENDS_AT = Date.parse('2026-12-12T00:00:00+08:00');
export function blackFridayHeroActive(_now = Date.now()) {
  return false;
}

/**
 * Explore Year-End purple arcade hero takeover window: launches 2026-12-10 17:00 Beijing time and ends right at
 * 2027-01-01 00:00 Beijing time. Before launch, teammates can preview it via `?preview=yearend-hero` or
 * `localStorage.setItem('opengame.preview.yearend-hero', '1')`.
 */
export const YEAR_END_HERO_STARTS_AT = Date.parse('2026-12-10T17:00:00+08:00');
export const YEAR_END_HERO_ENDS_AT = Date.parse('2027-01-01T00:00:00+08:00');
export const YEAR_END_HERO_PREVIEW_PARAM = 'yearend-hero';
export const YEAR_END_HERO_PREVIEW_KEY = 'opengame.preview.yearend-hero';

export function isYearEndHeroPreview(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const param = new URLSearchParams(window.location.search).get('preview');
    if (param === YEAR_END_HERO_PREVIEW_PARAM) return true;
    if (param === '0' || param === 'off' || param === 'false') return false;
  } catch {
    // Ignore malformed location search.
  }
  try {
    return localStorage.getItem(YEAR_END_HERO_PREVIEW_KEY) === '1';
  } catch {
    return false;
  }
}

export function yearEndHeroActive(now = Date.now()): boolean {
  if (isYearEndHeroPreview()) return true;
  return now >= YEAR_END_HERO_STARTS_AT && now < YEAR_END_HERO_ENDS_AT;
}

export const COUNTDOWN_CYCLE_SECONDS = 12 * 60 * 60; // 12h rolling cycle anchored at 2026-12-10 17:00 +08:00

function readRollingCountdown(endsAt: number, now = Date.now()) {
  const remainingMs = Math.max(0, endsAt - now);
  if (remainingMs <= 0) {
    return { hours: '00', minutes: '00', seconds: '00', datetime: 'PT00H00M00S' };
  }
  const elapsedSec = Math.floor((now - BLACK_FRIDAY_STARTS_AT) / 1000);
  const inCycleSec = ((elapsedSec % COUNTDOWN_CYCLE_SECONDS) + COUNTDOWN_CYCLE_SECONDS) % COUNTDOWN_CYCLE_SECONDS;
  const cycleRemaining = COUNTDOWN_CYCLE_SECONDS - 1 - inCycleSec;
  const untilEndSec = Math.floor((remainingMs - 1) / 1000);
  const remaining = Math.min(cycleRemaining, untilEndSec);
  const hours = Math.floor(remaining / 3600);
  const minutes = Math.floor((remaining % 3600) / 60);
  const seconds = remaining % 60;
  const hh = String(hours).padStart(2, '0');
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  return {
    hours: hh,
    minutes: mm,
    seconds: ss,
    datetime: `PT${hh}H${mm}M${ss}S`,
  };
}

export function readBlackFridayCountdown(now = Date.now()) {
  return readRollingCountdown(BLACK_FRIDAY_ENDS_AT, now);
}

export function readBlackFridayHeroCountdown(now = Date.now()) {
  return readRollingCountdown(BLACK_FRIDAY_HERO_ENDS_AT, now);
}

export function readYearEndCountdown(now = Date.now()) {
  return readRollingCountdown(YEAR_END_HERO_ENDS_AT, now);
}
// A dismissed banner stays hidden for the rest of that local calendar day and returns the next day.
const DISMISSED_ON_KEY = 'openmotion.black-friday-banner.dismissed-on';
export function localDay(now: Date = new Date()) {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}
// Kept in memory as well, so a dismissal holds for the day in this page even when storage is unavailable.
let dismissedOnInPage: string | null = null;
export function bannerDismissedToday(now = new Date()) {
  const today = localDay(now);
  if (dismissedOnInPage === today) return true;
  try { return localStorage.getItem(DISMISSED_ON_KEY) === today; } catch { return false; }
}
export function dismissBannerToday(now = new Date()) {
  dismissedOnInPage = localDay(now);
  try { localStorage.setItem(DISMISSED_ON_KEY, dismissedOnInPage); } catch { /* The in-page record still applies. */ }
}
/** Test hook: forget an in-page dismissal. */
export function resetBannerDismissal() { dismissedOnInPage = null; }

/**
 * Re-reads a time-dependent condition every minute, so an open page picks up the campaign start and end and a new day
 * without reloading. React skips the update while the value is unchanged.
 */
export function useMinuteCondition(read: () => boolean) {
  const [value, setValue] = useState(read);
  useEffect(() => {
    setValue(read());
    const timer = window.setInterval(() => setValue(read()), 60_000);
    return () => window.clearInterval(timer);
  }, [read]);
  return [value, setValue] as const;
}
const readBlackFridayActive = () => blackFridayActive();
export const useBlackFridayActive = () => useMinuteCondition(readBlackFridayActive)[0];
const readYearEndHeroActive = () => yearEndHeroActive();
export function useExploreCampaign(filters: ExploreFilters) {
  const [yearEndActive, setYearEndActive] = useMinuteCondition(readYearEndHeroActive);
  const expire = useCallback(() => {
    setYearEndActive(false);
  }, [setYearEndActive]);
  const unfiltered = !filters.community && !filters.medium;
  return {
    showHero: yearEndActive && unfiltered,
    showYearEndHero: yearEndActive && unfiltered,
    expire,
  };
}
export type ExploreCampaign = ReturnType<typeof useExploreCampaign>;
export const shouldShowBlackFridayBanner = () => blackFridayActive() && !bannerDismissedToday();

/** Where the click happened: top banner, header Pricing, or a monetization gate/touchpoint. */
export type CampaignEntrySource =
  | 'openmotion_onetap'
  | 'openmotion_bf_banner'
  | 'openmotion_yearend_modal'
  | 'openmotion_header_pricing'
  | 'opengame_onetap'
  | 'opengame_bf_banner'
  | 'opengame_yearend_modal'
  | 'opengame_header_pricing'
  | 'opengame_balance_gate'
  | 'opengame_concurrency_gate'
  | 'opengame_resolution_gate'
  | 'opengame_studio_free_gate'
  | 'opengame_agent_upgrade'
  | 'opengame_agent_tier_upgrade'
  | 'opengame_agent_billing_attention'
  | 'opengame_publish_unlisted'
  | 'opengame_model_hub_bf_pill'
  | 'opengame_explore_bf_hero'
  | 'opengame_explore_bf_grid';

/** Product-scoped entry source for shared Studio chrome (One Tap, Black Friday banner, header Pricing). */
export function productCampaignSource(kind: 'onetap' | 'bf_banner' | 'yearend_modal' | 'header_pricing'): CampaignEntrySource {
  return `${currentProductId()}_${kind}`;
}

/** Canonical semantic touchpoint (`EntitlementHookId`) for each Pricing link source. */
const entrySourceHookId: Record<CampaignEntrySource, EntitlementHookId> = {
  openmotion_onetap: 'onetap',
  openmotion_bf_banner: 'bf_banner',
  openmotion_yearend_modal: 'yearend_modal',
  openmotion_header_pricing: 'header_pricing',
  opengame_onetap: 'onetap',
  opengame_bf_banner: 'bf_banner',
  opengame_yearend_modal: 'yearend_modal',
  opengame_header_pricing: 'header_pricing',
  opengame_balance_gate: 'balance_gate_topup',
  opengame_concurrency_gate: 'concurrency_gate_upgrade',
  opengame_resolution_gate: 'studio_res_gate',
  opengame_studio_free_gate: 'studio_free_gate',
  opengame_agent_upgrade: 'studio_free_gate',
  opengame_agent_tier_upgrade: 'failure_card_tier_upgrade',
  opengame_agent_billing_attention: 'failure_card_billing_attention',
  opengame_publish_unlisted: 'game_publish_unlisted_upgrade',
  opengame_model_hub_bf_pill: 'model_hub_bf_pill',
  opengame_explore_bf_hero: 'explore_bf_hero',
  opengame_explore_bf_grid: 'explore_bf_grid',
};

const defaultStudioForSource: Record<CampaignEntrySource, string> = {
  openmotion_onetap: 'header',
  openmotion_bf_banner: 'header',
  openmotion_yearend_modal: 'explore',
  openmotion_header_pricing: 'header',
  opengame_onetap: 'header',
  opengame_bf_banner: 'header',
  opengame_yearend_modal: 'explore',
  opengame_header_pricing: 'header',
  opengame_balance_gate: 'unknown',
  opengame_concurrency_gate: 'unknown',
  opengame_resolution_gate: 'unknown',
  opengame_studio_free_gate: 'assets',
  opengame_agent_upgrade: 'game',
  opengame_agent_tier_upgrade: 'game',
  opengame_agent_billing_attention: 'game',
  opengame_publish_unlisted: 'game',
  opengame_model_hub_bf_pill: 'model_hub',
  opengame_explore_bf_hero: 'explore',
  opengame_explore_bf_grid: 'explore',
};

export type CampaignPricingContext = {
  hookId?: EntitlementHookId;
  studioId?: string;
  modality?: MonetizationModality;
  gameId?: string;
  templateId?: string;
  recommendedPlan?: 'plus' | 'pro' | 'max';
  at?: Date;
  campaign?: boolean;
  campaignId?: string;
  persistAuthContext?: boolean;
};

export function newCampaignEntryId() {
  return crypto.randomUUID();
}

export function campaignPricingUrl(
  locale: string | undefined,
  source: CampaignEntrySource,
  entryId: string,
  atOrContext?: Date | CampaignPricingContext,
  campaignOverride?: boolean,
  contextOverride?: Pick<CampaignPricingContext, 'studioId' | 'modality' | 'gameId' | 'templateId'>,
) {
  const isDate = atOrContext instanceof Date;
  const context: CampaignPricingContext | undefined = isDate ? contextOverride : (atOrContext ?? contextOverride);
  const at = isDate ? atOrContext : (context?.at ?? new Date());
  const campaignId = context?.campaignId ?? YEAR_END_CAMPAIGN;
  const campaign = context?.campaignId ? true : (campaignOverride ?? context?.campaign ?? blackFridayActive(at.getTime()));
  const { gameId, templateId } = resolveTemplateAttribution(context) ?? {};
  const url = new URL((locale ?? '').startsWith('zh') ? 'https://open-design.ai/zh/pricing/' : 'https://open-design.ai/pricing/');
  const searchParams = new URLSearchParams({
    od_origin: currentProductId(),
    od_entry_source: entrySourceHookId[source],
    od_entry_id: attributedEntryId(entryId),
    od_entry_at: at.toISOString(),
    od_placement_id: buildPlacementId(
      'gui',
      'studio',
      context?.studioId ?? defaultStudioForSource[source],
      context?.modality ?? 'all',
    ),
    ...(campaign ? { od_campaign_id: campaignId } : {}),
    ...(context?.recommendedPlan ? { plan: context.recommendedPlan } : {}),
    ...(gameId ? { game_id: gameId } : {}),
    ...(templateId ? { template_id: templateId } : {}),
  });
  appendLandingAttribution(searchParams);
  appendV2CheckoutParams(searchParams, {
    hookId: context?.hookId ?? entrySourceHookId[source],
    entryId,
    studio: context?.studioId ?? defaultStudioForSource[source],
    workType: context?.modality === 'video' ? 'motion' : context?.studioId === 'game' ? 'game' : undefined,
    persistAuthContext: context?.persistAuthContext,
  });
  url.search = searchParams.toString();
  return url.toString();
}

export function campaignPricingHref(
  locale: string | undefined,
  source: CampaignEntrySource,
  entryId: string,
  useUpgradeHandoff: boolean,
  signedInBinding?: { requireAuth?: boolean; expectedAppUserId?: string | null; persistAuthContext?: boolean; studioId?: string },
): string {
  const directContext: CampaignPricingContext | undefined =
    signedInBinding?.persistAuthContext || signedInBinding?.studioId
      ? {
          ...(signedInBinding.persistAuthContext ? { persistAuthContext: true } : {}),
          ...(signedInBinding.studioId ? { studioId: signedInBinding.studioId } : {}),
        }
      : undefined;
  const direct = campaignPricingUrl(
    locale,
    source,
    entryId,
    directContext,
  );
  if (!useUpgradeHandoff) return direct;
  const parsedDirect = new URL(direct);
  const params = new URLSearchParams();
  params.set('targetPath', (locale ?? '').startsWith('zh') ? '/zh/pricing' : '/pricing');
  if (signedInBinding?.requireAuth) {
    params.set('requireAuth', '1');
    if (signedInBinding.expectedAppUserId) {
      params.set('expectedAppUserId', signedInBinding.expectedAppUserId);
    }
  }
  for (const [key, value] of parsedDirect.searchParams.entries()) {
    params.set(key, value);
  }
  const relative = `/auth/upgrade-handoff?${params.toString()}`;
  const baseOrigin = typeof window !== 'undefined' && window.location?.origin ? window.location.origin : '';
  return baseOrigin ? new URL(relative, baseOrigin).href : relative;
}

/**
 * The attribution a signed-in upgrade click sends to the local `settings/account/subscription` service, which opens the
 * console plans dialog (`/dashboard?billing=plan`) with the same `od_entry_source`, `od_entry_id` (product-prefixed) and
 * `od_placement_id` this entry's Pricing link carries.
 */
export function campaignPlansAttribution(source: CampaignEntrySource, entryId: string, context?: Pick<CampaignPricingContext, 'studioId' | 'modality' | 'gameId' | 'templateId' | 'hookId'>) {
  const { gameId, templateId } = resolveTemplateAttribution(context) ?? {};
  return {
    hookId: context?.hookId ?? entrySourceHookId[source],
    entryId,
    studioId: context?.studioId ?? defaultStudioForSource[source],
    modality: context?.modality ?? 'all',
    ...(gameId ? { gameId } : {}),
    ...(templateId ? { templateId } : {}),
  };
}

/**
 * In a top-level browser tab, navigate to Pricing in the same tab so the browser Back button returns straight to
 * OpenMotion. In the Electron desktop app or an embedded iframe, open externally in a new window/tab so the app
 * shell stays intact and X-Frame-Options never blocks the Pricing page.
 */
export function pricingLinkTargetProps(): { target?: '_blank'; rel?: 'noopener noreferrer' } {
  if (typeof window === 'undefined') return {};
  if (isDesktopApp() || window.parent !== window) {
    return { target: '_blank', rel: 'noopener noreferrer' };
  }
  return {};
}
