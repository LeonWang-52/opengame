import { NB3_FLAGSHIP_MODEL } from '../../../shared/signup-grant';
import { useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import { isModelRunnableOnProvider, modelReferenceLimit, type Model, type ProviderState } from '../../../shared/gateway';
import { isUnifiedCloudGateway } from '../../../shared/monetization-gate';
import type { AccountSummary } from '../../../shared/provider-directory';
import { rankSearchResults } from '../../../shared/fuzzy-search';
import { cn } from '../components/ui/cn';
import { FieldInput, FieldTrigger } from '../components/ui/FormField';
import { MenuPanel } from '../components/ui/MenuPanel';
import { Popover } from '../components/ui/Popover';
import { Select } from '../components/ui/Select';
import { SelectArrow } from '../components/ui/SelectArrow';
import { RemixIcon } from '../icons/RemixIcons';
import { useI18n } from '../i18n/I18n';
import { useAccountSummary } from './AccountSettings';
import { AccountOfferBadge } from './AccountOfferBadge';
import { campaignPricingHref, campaignPricingUrl, newCampaignEntryId, pricingLinkTargetProps, productCampaignSource, useBlackFridayActive } from './campaignAttribution';
import { markExternalCheckoutPending, useCloudWebMode } from './entitlementModalBus';
import { useCheckoutReturnRefresh } from './entitlementAttribution';
import { isDesktopApp, openExternalUrl } from '../utils/platformHost';
import { openPlansDialogWith, routeUpgradeClick } from './upgradeRouting';
import { normalizePlanTier } from './yearEndFlagships';
import { YearEndExposure, interactionMethod, reportYearEndClick, reportYearEndClickV2, reportYearEndView, reportYearEndViewV2, yearEndExposureKey, yearEndFields } from './yearEndTracking';
import { ModelAvatar, ProviderAvatar } from './settingsPrimitives';
import { imageModelBadge, isOpenDesignProvider, modelFamilyKey, modelFamilyLabel, openDesignImageModelTier, providerDisplayName, providerRank, providerReady } from './imageMenuModels';
import videoVfxBullet from './scene-art/video-vfx-bullet.webp';
import videoVfxBulletClip from './scene-art/video-vfx-bullet.mp4?url';
import videoVfxLiquid from './scene-art/video-vfx-liquid.webp';
import videoVfxLiquidClip from './scene-art/video-vfx-liquid.mp4?url';
import videoVfxFpv from './scene-art/video-vfx-fpv.webp';
import videoVfxFpvClip from './scene-art/video-vfx-fpv.mp4?url';

interface HeroVisualSpec {
  poster: string;
  clip: string;
  position: string;
  tag: string;
}

function videoHeroVisual(model?: Model): HeroVisualSpec {
  const token = `${model?.modelId ?? ''} ${model?.label ?? ''}`.toLowerCase();
  if (/wan|hailuo|minimax|luma/.test(token)) {
    return { poster: videoVfxLiquid, clip: videoVfxLiquidClip, position: 'center center', tag: 'ZERO-G PHYSICS' };
  }
  if (/magi|kling|veo|flash/.test(token)) {
    return { poster: videoVfxFpv, clip: videoVfxFpvClip, position: 'center 52%', tag: 'IMAX FPV ACTION' };
  }
  return { poster: videoVfxBullet, clip: videoVfxBulletClip, position: 'center 26%', tag: '360° BULLET TIME' };
}

type ModelCapFilter = 'all' | 'endframe' | 'multiref' | 'audio' | 'transparent';

function modelCapabilitySummary(model: Model) {
  const maxRefs = modelReferenceLimit(model);
  const fields = model.generationOptions?.fields ?? [];
  const durField = fields.find(f => f.key === 'duration');
  const resField = fields.find(f => f.key === 'resolution');
  const bgField = fields.find(f => f.key === 'background');
  const durRange = durField?.min !== undefined && durField?.max !== undefined
    ? `${durField.min}–${durField.max}s`
    : durField?.choices?.length
      ? durField.choices.length > 1
        ? `${durField.choices[0].value}–${durField.choices[durField.choices.length - 1].value}s`
        : `${durField.choices[0].value}s`
      : undefined;
  const maxRes = resField?.choices?.length ? resField.choices[resField.choices.length - 1].label : undefined;
  const hasAudio = model.modality === 'video' && fields.some(f => f.key === 'generate_audio' || f.key === 'audio');
  const supportsEndFrame = model.modality === 'video' && maxRefs >= 2;
  const hasMultiRef = maxRefs >= 2;
  const hasTransparent = model.modality === 'image' && Boolean(bgField?.choices?.some(choice => choice.value === 'transparent'));
  return { maxRefs, durRange, maxRes, hasAudio, supportsEndFrame, hasMultiRef, hasTransparent };
}

function modelMatchesCapFilter(model: Model, filter: ModelCapFilter): boolean {
  if (filter === 'all') return true;
  const cap = modelCapabilitySummary(model);
  if (filter === 'endframe') return cap.supportsEndFrame;
  if (filter === 'multiref') return cap.hasMultiRef;
  if (filter === 'audio') return cap.hasAudio;
  if (filter === 'transparent') return cap.hasTransparent;
  return true;
}

function HeroStageMedia({ visual, active }: { visual: HeroVisualSpec; active: boolean }) {
  const stage = useRef<HTMLDivElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => { setFailed(false); }, [visual.clip]);

  useEffect(() => {
    const element = stage.current;
    const player = video.current;
    if (!element || !player || !visual.clip || failed) return;
    const motion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    let inView = typeof IntersectionObserver === 'undefined';
    const sync = () => {
      player.defaultMuted = true;
      player.muted = true;
      const visible = active && inView && !document.hidden && !motion?.matches;
      if (visible) void player.play?.()?.catch?.(() => {});
      else player.pause?.();
    };
    const observer = typeof IntersectionObserver !== 'undefined'
      ? new IntersectionObserver(([entry]) => {
          inView = Boolean(entry?.isIntersecting);
          sync();
        })
      : undefined;
    observer?.observe(element);
    document.addEventListener('visibilitychange', sync);
    motion?.addEventListener?.('change', sync);
    player.addEventListener('loadeddata', sync);
    sync();
    return () => {
      observer?.disconnect();
      document.removeEventListener('visibilitychange', sync);
      motion?.removeEventListener?.('change', sync);
      player.removeEventListener('loadeddata', sync);
      player.pause?.();
    };
  }, [active, visual.clip, failed]);

  const mediaStyle = { objectPosition: visual.position };
  return <div ref={stage} className="om-hero-model-media">
    {visual.clip && !failed ? (
      <video
        key={visual.clip}
        ref={video}
        className="om-hero-model-art"
        style={mediaStyle}
        poster={visual.poster}
        src={visual.clip}
        muted
        loop
        playsInline
        preload="metadata"
        onError={() => setFailed(true)}
      />
    ) : (
      <img src={visual.poster} alt="" className="om-hero-model-art" style={mediaStyle} />
    )}
  </div>;
}

/** Library creation outside a Studio: one model list across ready providers. */
export function GenerationModelPickers({ models, preferred, modelHeading, disabled, onChoose }: {
  models: Model[]; preferred?: Model; modelHeading: ReactNode; disabled: boolean; onChoose: (id: string) => void;
}) {
  const { t } = useI18n();
  return <div className="om-generation-pickers">
    <div className="om-generation-picker">
      {modelHeading}
      <Select label={t('Generation model')} disabled={disabled} value={preferred?.id ?? ''} onCommit={onChoose}
        options={models.map(model => ({ value: model.id, label: model.label, description: model.provider + ' · ' + model.mode,
          icon: <ModelAvatar name={model.label} modelId={model.modelId} provider={{ id: model.provider, custom: model.source === 'custom' }} /> }))} />
    </div>
  </div>;
}

/**
 * Studio creation: choose the provider, then one of its models. Providers needing setup keep their configuration action.
 */
export function CreationModelPicker({ models, providers, selected, providerHeading, providerNotice, modelHeading, disabled, onChoose, onLockedModelClick, onManageProviders, onConfigureProvider, accountPrompt, account: accountProp, hideProvider = false, suppressCampaign = false, appearance = 'standard', layout = 'default', active = true, popupClassName }: {
  models: Model[]; providers: ProviderState[]; selected?: Model; providerHeading?: ReactNode; providerNotice?: ReactNode; modelHeading: ReactNode; disabled: boolean;
  accountPrompt?: 'sign-in' | 'upgrade'; account?: AccountSummary | null; hideProvider?: boolean; suppressCampaign?: boolean; onChoose: (id: string) => void; onLockedModelClick?: (model: Model) => void; onManageProviders?: () => void; onConfigureProvider?: (providerId: string) => void; appearance?: 'standard' | 'boxed'; layout?: 'default' | 'video-hero' | 'dock'; active?: boolean; popupClassName?: string;
}) {
  const { locale, t } = useI18n();
  const campaign = useBlackFridayActive() && !suppressCampaign;
  const { account: liveAccount } = useAccountSummary({ eager: false });
  const account = accountProp !== undefined ? accountProp : liveAccount;
  const [campaignEntryId, setCampaignEntryId] = useState(newCampaignEntryId);
  const boxed = appearance === 'boxed';
  const isVideoHero = layout === 'video-hero';
  const isDock = layout === 'dock';
  const monochrome = isVideoHero || isDock;
  const popoverSide = isVideoHero ? 'right' : isDock ? 'top' : 'bottom';
  const SearchInput = boxed ? FieldInput : 'input';
  const popupClass = cn('om-picker-popover', !boxed && 'om-selection-panel', monochrome && 'om-mono-popup', popupClassName);
  const menuPanel = boxed ? <MenuPanel data-form-surface="subtle" /> : undefined;
  const [open, setOpen] = useState<'model' | 'provider' | null>(null);
  const [query, setQuery] = useState('');
  const [capFilter, setCapFilter] = useState<ModelCapFilter>('all');
  const providerIds = useMemo(() => {
    const tier = (id: string) => isOpenDesignProvider(id) ? (providerReady(providers, id) ? 0 : 1) : 2;
    const rank = (id: string) => accountPrompt && id === 'account' ? -1 : providerRank(id);
    return [...new Set(models.map(model => model.provider))].sort((a, b) => (tier(a) - tier(b)) || (rank(a) - rank(b)));
  }, [models, providers, accountPrompt]);
  const currentProvider = selected?.provider ?? providerIds[0];
  const signedInAccount = Boolean(
    account?.state === 'signed-in'
    || accountPrompt === 'upgrade'
    || providers.some(provider => provider.id === 'account' && provider.available)
    || (isUnifiedCloudGateway(providers) && providers.some(provider => provider.available && Boolean(provider.plan))),
  );
  const accountProviderPlan = providers.find(provider => isOpenDesignProvider(provider.id) && provider.plan)?.plan;
  const normalizedTier = normalizePlanTier(account?.plan ?? accountProviderPlan);
  const isFreePlanUser = signedInAccount && (normalizedTier === 'free' || normalizedTier === 'go' || (!normalizedTier && accountPrompt === 'upgrade'));
  const isPlusPlanUser = signedInAccount && normalizedTier === 'plus';
  const isUltraPlanUser = signedInAccount && normalizedTier === 'ultra';
  const isProOrAbove = signedInAccount && (normalizedTier === 'pro' || normalizedTier === 'max' || normalizedTier === 'ultra');
  const rawBalance = account?.balance != null ? Number(account.balance) : null;
  const freeTrialActive = isFreePlanUser && (rawBalance == null || !Number.isFinite(rawBalance) || rawBalance > 0);

  type TierBadgeState =
    | { kind: 'free'; label: string; locked: false }
    | { kind: 'plus' | 'pro'; label: string; locked: true }
    | { kind: 'legacy-locked'; label: string; locked: true }
    | { kind: 'none'; locked: false };

  const lockedLabel = accountPrompt ? t(accountPrompt === 'sign-in' ? 'Plus and above' : 'Requires upgrade to Plus') : undefined;
  const isModelFreeEntitled = (model: Model): boolean => {
    if (!isModelRunnableOnProvider(model, providers)) return false;
    const provider = providers.find(item => item.id === model.provider);
    if (!provider) return false;
    if (provider.mediaEntitlement === 'included') return true;
    return Boolean(provider.entitledModelIds?.includes(model.id));
  };

  const modelTierState = (model?: Model): TierBadgeState => {
    if (!model) return { kind: 'none', locked: false };
    const accountBilled = model.provider === 'account' || (model.provider === 'opendesign' && isUnifiedCloudGateway(providers));
    const imageTier = accountBilled ? openDesignImageModelTier(model) : null;
    if (signedInAccount && imageTier) {
      if (isProOrAbove) return { kind: 'none', locked: false };
      if (isPlusPlanUser) {
        if (imageTier === 'pro') return { kind: 'pro', label: 'Pro / Max', locked: true };
        return { kind: 'none', locked: false };
      }
      if (isFreePlanUser) {
        const freeEntitled = isModelFreeEntitled(model);
        if (imageTier === 'free' && freeTrialActive && freeEntitled) return { kind: 'free', label: 'Free', locked: false };
        if (freeEntitled) return { kind: 'none', locked: false };
        if (imageTier === 'pro') return { kind: 'pro', label: 'Pro / Max', locked: true };
        return { kind: 'plus', label: 'Plus', locked: true };
      }
    }
    if (model.provider === 'opendesign' && model.modelId === NB3_FLAGSHIP_MODEL
      && providers.some(provider => provider.id === 'opendesign' && provider.credentialSource === 'environment' && provider.mediaEntitlement === 'not-included')) {
      return { kind: 'legacy-locked', label: t('Requires upgrade to Plus'), locked: true };
    }
    if (accountPrompt && model.provider === 'account' && !isModelRunnableOnProvider(model, providers) && lockedLabel) {
      return { kind: 'legacy-locked', label: lockedLabel, locked: true };
    }
    return { kind: 'none', locked: false };
  };

  const renderTierBadge = (state: TierBadgeState, testIdPrefix: string) => {
    if (state.kind === 'free') {
      return <span className="om-picker-free-badge" data-testid={`${testIdPrefix}-free-badge`}>{state.label}</span>;
    }
    if (state.kind === 'plus' || state.kind === 'pro') {
      return (
        <span className="om-picker-lock-badge" data-tier={state.kind} data-testid={`${testIdPrefix}-lock-${state.kind}`}>
          <RemixIcon name="lock-line" size={11} />
          <span>{state.label}</span>
        </span>
      );
    }
    if (state.kind === 'legacy-locked') {
      return <AccountOfferBadge label={state.label} appearance="compact" />;
    }
    return undefined;
  };

  const selectedTierState = modelTierState(selected);
  const accountLabel = selectedTierState.kind === 'none'
    ? (Boolean(!selected && accountPrompt && currentProvider === 'account') ? lockedLabel : undefined)
    : selectedTierState.label;
  const signInStatus = accountPrompt === 'sign-in' && currentProvider === 'account' ? t('Signed out') : undefined;
  const accountBadge = renderTierBadge(selectedTierState, 'picker')
    ?? (!selected && accountPrompt && currentProvider === 'account' && lockedLabel
      ? <AccountOfferBadge label={lockedLabel} appearance="compact" />
      : undefined);
  const providerModels = models.filter(model => model.provider === currentProvider);
  const needle = query.trim();
  const close = () => { setOpen(null); setQuery(''); setCapFilter('all'); };
  const openChange = (which: 'model' | 'provider') => (next: boolean) => { setOpen(next ? which : null); if (!next) { setQuery(''); setCapFilter('all'); } };
  const providerName = (id: string) => providerDisplayName(id, providers);
  const search = (placeholder: string, label: string) => <label className="om-field om-picker-search">
    <RemixIcon name="search-line" size={14} />
    <SearchInput {...(boxed ? { appearance: 'embedded' as const } : {})} type="search" value={query}
      onChange={event => setQuery(event.target.value)} placeholder={placeholder} aria-label={label} />
  </label>;
  const unifiedCloudOnly = isUnifiedCloudGateway(providers);
  const footer = onManageProviders && <footer className="om-picker-footer">
    <Button variant="plain" className="om-nav-item" onClick={() => { close(); onManageProviders(); }}>
      <RemixIcon name="settings-3-line" size={15} /><span>{t(unifiedCloudOnly ? 'Model gateway' : 'Manage providers & API keys')}</span>
    </Button>
  </footer>;
  const trigger = (label: string, content: ReactNode, description?: string, kind: 'model' | 'provider' = 'model') => {
    const props = {
      className: cn(
        'om-picker-trigger',
        isVideoHero && (kind === 'model' ? 'om-hero-model-trigger' : 'om-hero-provider-trigger'),
        isDock && (kind === 'model' ? 'om-dock-pill om-dock-model-pill' : 'om-dock-pill om-dock-provider-pill'),
      ),
      disabled,
      'aria-label': label,
      'aria-description': description,
      'data-form-control': boxed ? 'boxed' : undefined,
    };
    if (isVideoHero || isDock) {
      return <Button variant="plain" {...props}>
        {content}
        <RemixIcon name={kind === 'model' ? 'arrow-right-s-line' : 'arrow-down-s-line'} size={14} />
      </Button>;
    }
    return boxed ? <FieldTrigger {...props}>{content}<SelectArrow /></FieldTrigger>
      : <Button variant="plain" {...props}>{content}<RemixIcon name="arrow-down-s-line" size={15} /></Button>;
  };

  /** Switching provider keeps the same model when the new provider serves it. */
  const chooseProvider = (providerId: string) => {
    const candidates = models.filter(model => model.provider === providerId);
    const same = selected && candidates.find(model => modelFamilyKey(model) === modelFamilyKey(selected));
    const next = same ?? candidates.find(model => isModelRunnableOnProvider(model, providers)) ?? candidates[0];
    if (next && next.id !== selected?.id) onChoose(next.id);
  };
  const visibleProviders = open === 'provider' && needle
    ? rankSearchResults(providerIds, needle, id => ({ id, title: providerName(id) })).map(r => r.item)
    : providerIds;
  const currentReady = Boolean(currentProvider && providerReady(providers, currentProvider));
  const providerPicker = currentProvider && <Popover side={popoverSide} align="start" open={open === 'provider'} onOpenChange={openChange('provider')}
    aria-label={t('Provider')} tooltip={providerName(currentProvider)} className={popupClass} renderPanel={menuPanel}
    trigger={trigger(t('Provider'), <>
      <span className={monochrome ? 'om-mono-avatar' : 'contents'}>
        <ProviderAvatar name={providerName(currentProvider)} provider={{ id: currentProvider, custom: selected?.source === 'custom' }} />
      </span>
      <span className="om-picker-trigger-label" data-placeholder={!currentReady || undefined}>{providerName(currentProvider)}</span>
      {layout === 'dock' && currentReady && <span className="om-hero-ready-dot" aria-hidden="true" />}
      {signInStatus && <span className="om-badge">{signInStatus}</span>}
    </>, signInStatus, 'provider')}>
    {providerIds.length > 5 && search(t('Filter providers…'), t('Filter providers'))}
    <div className="om-picker-list" role="listbox" aria-label={t('Provider')}>
      {visibleProviders.length === 0 && <p className="om-muted om-picker-empty">{t('No matching providers')}</p>}
      {visibleProviders.map(id => {
        const providerState = providers.find(item => item.id === id);
        const ready = providerReady(providers, id), chosen = id === currentProvider;
        const unavailableReason = id === 'account'
          ? 'Sign-in required'
          : providerState?.credentialSource === 'environment'
            ? 'Unavailable'
            : 'API key required';
        return <div key={id} className="om-picker-provider-row" data-ready={ready || undefined}>
          <Button variant="plain" role="option" aria-selected={chosen} disabled={!ready && !(accountPrompt && isOpenDesignProvider(id))} className="om-nav-item om-picker-option"
            onClick={() => { close(); chooseProvider(id); }}>
            <ProviderAvatar name={providerName(id)} provider={{ id, custom: models.some(model => model.provider === id && model.source === 'custom') }} />
            <span className="om-picker-option-copy">
              <strong>{providerName(id)}</strong>
              {!ready && <small>{t(unavailableReason)}</small>}
            </span>
            {chosen && <RemixIcon name="check-line" size={15} />}
          </Button>
          {!ready && onConfigureProvider && <Button variant="plain" className="om-picker-setup" onClick={() => { close(); onConfigureProvider(id); }}>
            {t(id === 'account' ? 'Sign in' : providerState?.credentialSource === 'environment' ? 'Model gateway' : 'Setup')}
          </Button>}
        </div>;
      })}
    </div>
    {footer}
  </Popover>;

  const label = (model: Model) => modelFamilyLabel(model);
  const cloudWeb = useCloudWebMode();
  const pickerModality = selected?.modality === 'image' || selected?.modality === 'video' || selected?.modality === 'audio' ? selected.modality : 'all';
  const yearEndSource = productCampaignSource('header_pricing');
  const cloudAccount = account as { authMode?: string; appUserId?: string | null } | null | undefined;
  const yearEndHandoff = cloudWeb && !isDesktopApp() && cloudAccount?.authMode !== 'dev';
  const yearEndBinding = account?.state === 'signed-in' ? { requireAuth: true, expectedAppUserId: cloudAccount?.appUserId } : undefined;
  const yearEndPricingHref = yearEndHandoff
    ? campaignPricingHref(locale, yearEndSource, campaignEntryId, true, yearEndBinding)
    : campaignPricingUrl(locale, yearEndSource, campaignEntryId, { studioId: 'model_picker', modality: pickerModality });
  // Touchpoint 05 (media pickers): the Year-End footer and the locked Plus / Pro tier badges.
  // Before the account summary loads, fall back to the provider plan the picker already uses for its tier badges.
  const yearEnd = yearEndFields('ye_05', { account, fallbackPlan: accountProviderPlan, campaign });
  // Cloud Web has no local account refresh: the hosted checkout return is followed through markExternalCheckoutPending.
  const markYearEndCheckoutReturn = useCheckoutReturnRefresh('creative_studio', 'header_pricing', { modality: pickerModality }, { enabled: campaign && !cloudWeb });
  const pickerAttribution = { studioId: 'model_picker', ...(pickerModality !== 'all' ? { modality: pickerModality } : {}) };
  // Locked Plus / Pro rows: one entry per picker opening, shared by the badge exposure, the click and its checkout return.
  const [tierEntryId, setTierEntryId] = useState(newCampaignEntryId);
  const markTierCheckoutReturn = useCheckoutReturnRefresh('creative_studio', 'studio_generate', { modality: pickerModality }, { enabled: campaign && !cloudWeb });
  // Each picker opening is one exposure: closing it retires both Year-End entries, so reopening reports fresh ones.
  const pickerWasOpen = useRef(false);
  const modelMenuOpen = open === 'model';
  useEffect(() => {
    if (modelMenuOpen) { pickerWasOpen.current = true; return; }
    if (!pickerWasOpen.current) return;
    pickerWasOpen.current = false;
    setCampaignEntryId(newCampaignEntryId());
    setTierEntryId(newCampaignEntryId());
  }, [modelMenuOpen]);
  const openYearEndPricing = (event: MouseEvent<HTMLAnchorElement>) => {
    const clickedId = campaignEntryId;
    const method = interactionMethod(event);
    event.currentTarget.href = yearEndHandoff
      ? campaignPricingHref(locale, yearEndSource, clickedId, true, { ...yearEndBinding, persistAuthContext: true })
      : campaignPricingUrl(locale, yearEndSource, clickedId, { studioId: 'model_picker', modality: pickerModality, ...(cloudWeb ? { persistAuthContext: true } : {}) });
    if (cloudWeb) markExternalCheckoutPending('header_pricing', clickedId, pickerAttribution);
    else markYearEndCheckoutReturn(clickedId);
    reportYearEndClickV2('media_picker_footer', 'studio', clickedId);
    const report = (destination: 'amr_plans' | 'landing_pricing' | 'sign_in') => reportYearEndClick('creative_studio', 'model_picker', 'open_pricing', {
      ...yearEnd, hook_id: 'header_pricing', entry_id: clickedId, destination, interaction_method: method, modality: pickerModality,
    });
    // Cloud Web opens Pricing in a new tab from the link itself.
    if (cloudWeb) report('landing_pricing');
    else routeUpgradeClick(event, yearEndSource, clickedId, { context: { studioId: 'model_picker', modality: pickerModality }, report });
    close();
    window.setTimeout(() => setCampaignEntryId(newCampaignEntryId()), 0);
  };
  const yearEndFooter = campaign && !isUltraPlanUser ? (
    <footer className="om-picker-footer om-picker-yearend-footer">
      {modelMenuOpen && <YearEndExposure exposureKey={yearEndExposureKey(yearEnd, `footer|${campaignEntryId}`)} report={() => {
        reportYearEndView('creative_studio', 'model_picker', 'upgrade', { ...yearEnd, hook_id: 'header_pricing', entry_id: campaignEntryId, modality: pickerModality });
        reportYearEndViewV2('media_picker_footer', 'studio', campaignEntryId);
      }} />}
      <a
        className="om-picker-yearend-link"
        href={yearEndPricingHref}
        {...(cloudWeb ? { target: '_blank', rel: 'noopener noreferrer' } : pricingLinkTargetProps())}
        onClick={openYearEndPricing}
        onAuxClick={event => { if (event.button === 1) openYearEndPricing(event); }}
      >
        <RemixIcon name="flashlight-fill" size={11} />
        <span className="om-picker-yearend-copy">{t('Year-End: 10 flagships up to 365d unlimited · Up to 60% off')}</span>
        <span className="om-picker-yearend-cta">{t('Upgrade')}</span>
      </a>
    </footer>
  ) : null;
  const modelFilterOptions = useMemo(() => {
    if (providerModels.length < 2) return [] as Array<{ id: ModelCapFilter; label: string }>;
    const modality = providerModels[0]?.modality;
    const candidates: Array<{ id: ModelCapFilter; label: string }> = modality === 'video'
      ? [
          { id: 'endframe', label: 'First & end frames' },
          { id: 'multiref', label: 'Multi-ref' },
          { id: 'audio', label: 'Audio' },
        ]
      : modality === 'image'
        ? [
            { id: 'multiref', label: 'Multi-ref' },
            { id: 'transparent', label: 'Transparent' },
          ]
        : [];
    const matching = candidates.filter(opt => {
      const count = providerModels.filter(model => modelMatchesCapFilter(model, opt.id)).length;
      return count > 0 && count < providerModels.length;
    });
    return matching.length > 0 ? [{ id: 'all' as const, label: 'All' }, ...matching] : [];
  }, [providerModels]);
  const capFilteredModels = open === 'model' && capFilter !== 'all'
    ? providerModels.filter(model => modelMatchesCapFilter(model, capFilter))
    : providerModels;
  const visibleModels = open === 'model' && needle
    ? rankSearchResults(capFilteredModels, needle, model => ({ id: model.modelId, title: label(model), aliases: [model.id, model.provider] })).map(r => r.item)
    : capFilteredModels;

  const renderModelCapabilityTags = (model: Model) => {
    const cap = modelCapabilitySummary(model);
    const tags: Array<{ text: string; accent?: boolean }> = [];
    if (cap.supportsEndFrame) tags.push({ text: t('First & end frames'), accent: true });
    if (cap.hasMultiRef) tags.push({ text: t('{count} refs', { count: cap.maxRefs }) });
    if (cap.hasAudio) tags.push({ text: t('Audio') });
    if (cap.hasTransparent) tags.push({ text: t('Transparent') });
    if (cap.durRange) tags.push({ text: cap.durRange });
    if (cap.maxRes) tags.push({ text: cap.maxRes });
    if (!tags.length) return null;
    return <span className="om-picker-option-tags" aria-hidden="true">
      {tags.slice(0, 4).map(tag => (
        <span key={tag.text} className="om-picker-cap-tag" data-accent={tag.accent || undefined}>{tag.text}</span>
      ))}
    </span>;
  };

  const renderModelFilterRow = () => modelFilterOptions.length > 0 && (
    <div className="om-picker-cap-filters" role="group" aria-label={t('Filter models by capability')}>
      {modelFilterOptions.map(opt => (
        <Button
          key={opt.id}
          variant="plain"
          className="om-picker-cap-filter"
          aria-pressed={capFilter === opt.id}
          data-active={capFilter === opt.id || undefined}
          onClick={() => setCapFilter(opt.id)}
        >
          {t(opt.label)}
        </Button>
      ))}
    </div>
  );

  const renderModelListBody = () => (
    <>
      {renderModelFilterRow()}
      <div className="om-picker-list" role="listbox" aria-label={t('Generation model')}>
        {visibleModels.length === 0 && <p className="om-muted om-picker-empty">{t('No matching models')}</p>}
        {visibleModels.map(model => {
          const chosen = model.id === selected?.id;
          const badge = openDesignImageModelTier(model) && signedInAccount ? undefined : imageModelBadge(model);
          const tierState = modelTierState(model);
          const rowBadge = renderTierBadge(tierState, 'picker-option');
          return <Button key={model.id} variant="plain" role="option" aria-selected={chosen} className="om-nav-item om-picker-option" data-ready={currentReady || undefined} data-locked={tierState.locked || undefined}
            onClick={() => {
              close();
              if (tierState.locked && onLockedModelClick) {
                onLockedModelClick(model);
                return;
              }
              if (tierState.locked && (tierState.kind === 'plus' || tierState.kind === 'pro')) {
                const entryId = tierEntryId;
                if (cloudWeb) markExternalCheckoutPending('studio_generate', entryId, pickerAttribution);
                else markTierCheckoutReturn(entryId);
                window.setTimeout(() => setTierEntryId(newCampaignEntryId()), 0);
                const targetTier = tierState.kind;
                reportYearEndClickV2('media_picker_locked', 'studio', entryId);
                // Reported once the destination is known, like the other upgrade clicks.
                const reportTierClick = (destination: 'amr_plans' | 'landing_pricing') => reportYearEndClick('creative_studio', 'model_picker', 'open_upgrade', {
                  ...yearEnd, plan_tier_target: targetTier, hook_id: 'studio_generate', entry_id: entryId, destination,
                  ...(model.modality === 'image' || model.modality === 'video' || model.modality === 'audio' ? { modality: model.modality } : {}),
                });
                const fallbackUrl = campaignPricingUrl(locale, 'opengame_studio_free_gate', entryId, { studioId: 'model_picker', modality: model.modality });
                void openPlansDialogWith({ hookId: 'studio_generate', entryId, studioId: 'model_picker', modality: model.modality }).then(() => reportTierClick('amr_plans'), () => {
                  reportTierClick('landing_pricing');
                  if (pricingLinkTargetProps().target) {
                    void openExternalUrl(fallbackUrl);
                  } else {
                    window.location.assign(fallbackUrl);
                  }
                });
                return;
              }
              if (!chosen) onChoose(model.id);
            }}>
            <ModelAvatar name={label(model)} modelId={model.modelId} provider={{ id: model.provider, custom: model.source === 'custom' }} />
            <span className="om-picker-option-copy">
              <strong>{label(model)}</strong>
              {renderModelCapabilityTags(model)}
            </span>
            {rowBadge || (badge && <span className="om-image-menu-badge" data-tone={badge === 'New' ? 'new' : 'top'}>{t(badge)}</span>)}
            {chosen && <RemixIcon name="check-line" size={15} />}
          </Button>;
        })}
      </div>
      {/* Only rows this picker routes itself; a parent's onLockedModelClick opens its own gate with its own entry. */}
      {modelMenuOpen && !onLockedModelClick && visibleModels.some(model => modelTierState(model).locked) && <YearEndExposure exposureKey={yearEndExposureKey(yearEnd, `tier_badge|${tierEntryId}`)} report={() => {
        reportYearEndView('creative_studio', 'model_picker', 'tier_badge', { ...yearEnd, hook_id: 'studio_generate', entry_id: tierEntryId, modality: pickerModality });
        reportYearEndViewV2('media_picker_locked', 'studio', tierEntryId);
      }} />}
      {yearEndFooter}
    </>
  );

  const modelPicker = <Popover side={popoverSide} align="start" open={open === 'model'} onOpenChange={openChange('model')}
    aria-label={t('Generation model')} tooltip={selected ? label(selected) : undefined} className={popupClass} renderPanel={menuPanel}
    trigger={trigger(t('Generation model'), selected ? <>
      <span className={monochrome ? 'om-mono-avatar' : 'contents'}>
        <ModelAvatar name={label(selected)} modelId={selected.modelId} provider={{ id: selected.provider, custom: selected.source === 'custom' }} />
      </span>
      <span className="om-picker-trigger-label">{label(selected)}</span>{accountBadge}
    </> : <span className="om-picker-trigger-label" data-placeholder>{t('Choose model')}</span>, accountLabel, 'model')}>
    {providerModels.length > 6 && search(t('Search models…'), t('Search models'))}
    {renderModelListBody()}
  </Popover>;

  if (isVideoHero) {
    const heroModelTrigger = <Button variant="plain" className="om-picker-trigger om-hero-model-trigger" disabled={disabled}
      aria-label={t('Generation model')} aria-description={accountLabel} data-form-control={boxed ? 'boxed' : undefined}>
      {selected ? <>
        <span className="om-mono-avatar">
          <ModelAvatar name={label(selected)} modelId={selected.modelId} provider={{ id: selected.provider, custom: selected.source === 'custom' }} />
        </span>
        <span className="om-hero-row-copy" data-eyebrow={t('Model')}>
          <span className="om-hero-row-main">
            <span className="om-picker-trigger-label">{label(selected)}</span>
            {accountBadge}
          </span>
        </span>
      </> : <span className="om-picker-trigger-label" data-placeholder>{t('Choose model')}</span>}
      <RemixIcon name="arrow-right-s-line" size={15} />
    </Button>;

    const heroProviderTrigger = currentProvider && <Button variant="plain" className="om-picker-trigger om-hero-provider-trigger" disabled={disabled}
      aria-label={t('Provider')} aria-description={signInStatus} data-form-control={boxed ? 'boxed' : undefined}>
      <span className="om-mono-avatar">
        <ProviderAvatar name={providerName(currentProvider)} provider={{ id: currentProvider, custom: selected?.source === 'custom' }} />
      </span>
      <span className="om-hero-row-copy" data-eyebrow={t('Provider')}>
        <span className="om-hero-row-main">
          <span className="om-picker-trigger-label" data-placeholder={!currentReady || undefined}>{providerName(currentProvider)}</span>
          {currentReady && <span className="om-hero-ready-dot" aria-hidden="true" />}
          {signInStatus && <span className="om-badge">{signInStatus}</span>}
        </span>
      </span>
      <RemixIcon name="arrow-right-s-line" size={14} />
    </Button>;

    const heroVisual = videoHeroVisual(selected);
    return <div className="om-hero-model-wrap" data-account-guide={accountLabel ? true : undefined}>
      <div className="om-hero-model-card">
        <div className="om-hero-model-stage" aria-hidden="true">
          <HeroStageMedia visual={heroVisual} active={active} />
          <div className="om-hero-model-scrim" />
          <span className="om-hero-model-corner" data-corner="tl" />
          <span className="om-hero-model-corner" data-corner="tr" />
          <span className="om-hero-model-corner" data-corner="br" />
          <div className="om-hero-model-caption">
            <div className="om-hero-model-headline">
              <span className="om-hero-model-dot" />
              <span className="om-hero-model-title">{selected ? label(selected) : t('Choose model')}</span>
            </div>
          </div>
          <div className="om-hero-model-glow" />
        </div>
        <div className="om-hero-model-controls">
          <Popover side="right" align="start" open={open === 'model'} onOpenChange={openChange('model')}
            aria-label={t('Generation model')} tooltip={selected ? label(selected) : undefined} className={popupClass} renderPanel={menuPanel}
            trigger={heroModelTrigger}>
            {providerModels.length > 6 && search(t('Search models…'), t('Search models'))}
            {renderModelListBody()}
          </Popover>
          {!hideProvider && currentProvider && heroProviderTrigger && (
            <div className="om-hero-provider-row">
              <Popover side="right" align="start" open={open === 'provider'} onOpenChange={openChange('provider')}
                aria-label={t('Provider')} tooltip={providerName(currentProvider)} className={popupClass} renderPanel={menuPanel}
                trigger={heroProviderTrigger}>
                {providerIds.length > 5 && search(t('Filter providers…'), t('Filter providers'))}
                <div className="om-picker-list" role="listbox" aria-label={t('Provider')}>
                  {visibleProviders.length === 0 && <p className="om-muted om-picker-empty">{t('No matching providers')}</p>}
                  {visibleProviders.map(id => {
                    const providerState = providers.find(item => item.id === id);
                    const ready = providerReady(providers, id), chosen = id === currentProvider;
                    const unavailableReason = id === 'account'
                      ? 'Sign-in required'
                      : providerState?.credentialSource === 'environment'
                        ? 'Unavailable'
                        : 'API key required';
                    return <div key={id} className="om-picker-provider-row" data-ready={ready || undefined}>
                      <Button variant="plain" role="option" aria-selected={chosen} disabled={!ready && !(accountPrompt && isOpenDesignProvider(id))} className="om-nav-item om-picker-option"
                        onClick={() => { close(); chooseProvider(id); }}>
                        <ProviderAvatar name={providerName(id)} provider={{ id, custom: models.some(model => model.provider === id && model.source === 'custom') }} />
                        <span className="om-picker-option-copy">
                          <strong>{providerName(id)}</strong>
                          {!ready && <small>{t(unavailableReason)}</small>}
                        </span>
                        {chosen && <RemixIcon name="check-line" size={15} />}
                      </Button>
                      {!ready && onConfigureProvider && <Button variant="plain" className="om-picker-setup" onClick={() => { close(); onConfigureProvider(id); }}>
                        {t(id === 'account' ? 'Sign in' : providerState?.credentialSource === 'environment' ? 'Model gateway' : 'Setup')}
                      </Button>}
                    </div>;
                  })}
                </div>
                {footer}
              </Popover>
              {onManageProviders && (
                <IconButton variant="plain" className="om-hero-settings-btn" aria-label={t('Model providers')} onClick={onManageProviders} icon={<RemixIcon name="settings-3-line" size={14} />} />
              )}
            </div>
          )}
        </div>
      </div>
      {providerNotice}
    </div>;
  }

  if (isDock) {
    return <div className="om-dock-model-pickers" data-account-guide={accountLabel ? true : undefined}>
      {modelPicker}
      {!hideProvider && providerPicker}
    </div>;
  }

  return <div className="om-generation-pickers" data-paired={!hideProvider || undefined} data-account-guide={accountLabel ? true : undefined}>
    {!hideProvider && <div className="om-generation-picker">{providerHeading ?? <span className="om-eyebrow">{t('Provider')}</span>}{providerPicker}</div>}
    {providerNotice}
    <div className="om-generation-picker">{modelHeading}{modelPicker}</div>
  </div>;
}
