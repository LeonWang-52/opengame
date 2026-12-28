import { useCallback, useEffect, useRef, useState } from 'react';
import { planMediaEntitlement } from '../../../shared/account-plan';
import { isModelRunnableOnProvider, requiresImageSignupGrant, type GatewayStatus, type Modality, type Model } from '../../../shared/gateway';
import { isUnifiedCloudGateway } from '../../../shared/monetization-gate';
import { sanitizeSnakeEnum } from '../../../tracking/v2/contract.ts';
import { RemixIcon } from '../icons/RemixIcons';
import { useAccountSummary } from '../motion/AccountSettings';
import { newCampaignEntryId } from '../motion/campaignAttribution';
import { openEntitlementModal } from '../motion/entitlementModalBus';
import { isOpenDesignProvider } from '../motion/imageMenuModels';
import { exceedsResolutionCap, imageResolutionCapForModel } from '../../../shared/image-resolution-cap';
import { activeSignupGrant, signupGrantImageModel, signupImageSizeAllowed } from '../../../shared/signup-grant';
import { useI18n } from '../i18n/I18n';
import { openBalanceGate, openResolutionGate } from '../motion/monetization/monetizationGateBus';
import {
  isTrackingV2Protocol,
  trackV2ElementClicked,
  trackV2ElementViewedWithEntryId,
} from '../motion/trackingV2';
import { normalizePlanTier } from '../motion/yearEndFlagships';
import { useV2RouteContext } from '../router/V2RouteContext';
import { useIsKnownCloudGuest } from '../utils/cloudRuntime';
import { resolvePickerStudioId } from './chatStudioId';
import type { SuperAgentCreationModeId } from './ModeResourceShowcase';

type ComposerModelTierState =
  | { kind: 'free'; label: string; locked: false }
  | { kind: 'plus' | 'upgrade'; label: string; locked: true }
  | { kind: 'none'; locked: false };

export function useComposerMonetizationGates({
  modeId,
  providers,
  models,
  openMenu,
  setOpenMenu,
}: {
  modeId: SuperAgentCreationModeId;
  providers: GatewayStatus['providers'];
  models?: Model[];
  openMenu: string | null;
  setOpenMenu: (next: null) => void;
}) {
  const { t } = useI18n();
  const { account } = useAccountSummary({ eager: false });
  const cloudGuest = useIsKnownCloudGuest();
  const pickerStudioId = resolvePickerStudioId(modeId);
  const routeCtx = useV2RouteContext({ page: 'studio', studio: pickerStudioId });
  const [pickerTierEntryId, setPickerTierEntryId] = useState<string>(newCampaignEntryId);
  const pickerTierEntryIdRef = useRef(pickerTierEntryId);
  pickerTierEntryIdRef.current = pickerTierEntryId;
  const [resGateEntryId, setResGateEntryId] = useState<string>(newCampaignEntryId);
  const resGateEntryIdRef = useRef(resGateEntryId);
  resGateEntryIdRef.current = resGateEntryId;

  const accountProviderPlan = providers.find(provider => isOpenDesignProvider(provider.id) && provider.plan)?.plan;
  const resolvedPlan = account?.plan ?? accountProviderPlan;
  const normalizedTier = normalizePlanTier(resolvedPlan);
  const signedInAccount = !cloudGuest && Boolean(
    account?.state === 'signed-in'
    || providers.some(provider => provider.id === 'account' && provider.available)
    || (isUnifiedCloudGateway(providers) && providers.some(provider => provider.available && Boolean(provider.plan))),
  );
  const planAuthorityResolved = Boolean(
    account?.state === 'signed-in'
    && !account.billingUnavailable
    && resolvedPlan?.trim(),
  );
  const isFreePlanUser = signedInAccount
    && planAuthorityResolved
    && (normalizedTier === 'free' || normalizedTier === 'go' || planMediaEntitlement(resolvedPlan) === 'not-included');
  const isPlusPlanUser = signedInAccount && planAuthorityResolved && normalizedTier === 'plus';
  const isProOrAbove = signedInAccount && planAuthorityResolved && (normalizedTier === 'pro' || normalizedTier === 'max' || normalizedTier === 'ultra');
  const unifiedCloud = isUnifiedCloudGateway(providers);
  const prevModelMenuOpenRef = useRef(false);
  const isModelMenuOpen = openMenu === 'image-model' || openMenu === 'video-model' || openMenu === 'audio-model';

  const isModelFreeEntitled = useCallback((model: Model): boolean => {
    if (!isModelRunnableOnProvider(model, providers)) return false;
    const provider = providers.find(item => item.id === model.provider);
    if (!provider) return false;
    if (provider.mediaEntitlement === 'included') return true;
    return Boolean(provider.entitledModelIds?.includes(model.id));
  }, [providers]);

  const resolveModelTierState = useCallback((model?: Model): ComposerModelTierState => {
    if (!model) return { kind: 'none', locked: false };
    const accountBilled = model.provider === 'account' || (model.provider === 'opendesign' && unifiedCloud);
    if (model.modality === 'image') {
      if (!accountBilled) return { kind: 'none', locked: false };
      const provider = providers.find(item => item.id === model.provider);
      if (cloudGuest) {
        if (unifiedCloud && provider?.mediaEntitlement === 'unknown') return { kind: 'none', locked: false };
        return { kind: 'upgrade', label: t('Sign in'), locked: true };
      }
      // The scoped catalog, including time-limited grants, is authoritative for images.
      if (!provider || account?.state !== 'signed-in' || account.billingUnavailable) return { kind: 'none', locked: false };
      if ((provider.available || provider.mediaEntitlement === 'not-included') && !isModelRunnableOnProvider(model, providers)) {
        return { kind: 'upgrade', label: t('Upgrade'), locked: true };
      }
      if (requiresImageSignupGrant(model, provider) && provider.signupGrantState === 'active' && isModelRunnableOnProvider(model, providers)) {
        return { kind: 'free', label: t('Free'), locked: false };
      }
      return { kind: 'none', locked: false };
    }
    if (cloudGuest && accountBilled) return { kind: 'plus', label: 'Plus', locked: true };
    if (signedInAccount && isFreePlanUser && accountBilled && !isModelFreeEntitled(model)) {
      return { kind: 'plus', label: 'Plus', locked: true };
    }
    return { kind: 'none', locked: false };
  }, [account?.billingUnavailable, account?.state, cloudGuest, isFreePlanUser, isModelFreeEntitled, providers, signedInAccount, t, unifiedCloud]);

  const activeModelMenuModality: Modality | null =
    openMenu === 'image-model' ? 'image'
      : openMenu === 'video-model' ? 'video'
        : openMenu === 'audio-model' ? 'audio'
          : null;
  const openMenuHasLockedModels = Boolean(
    activeModelMenuModality
      && (models
        ? models.some(item => item.modality === activeModelMenuModality && resolveModelTierState(item).locked)
        : (cloudGuest || (signedInAccount && !isProOrAbove && (isFreePlanUser || isPlusPlanUser)))),
  );

  useEffect(() => {
    if (isModelMenuOpen) {
      prevModelMenuOpenRef.current = true;
      if (openMenuHasLockedModels && !routeCtx.suppressed) {
        const result = trackV2ElementViewedWithEntryId(
          {
            page: routeCtx.page,
            ...(routeCtx.scene ? { scene: routeCtx.scene } : {}),
            area: 'composer',
            element: 'upgrade',
            hook_id: 'model_switcher_gate',
            entry_id: pickerTierEntryIdRef.current,
          },
          { studio: pickerStudioId, viewKey: `composer_model_picker:${pickerStudioId}:${openMenu}` },
        );
        if (result.status === 'duplicate' && result.entryId && result.entryId !== pickerTierEntryIdRef.current) {
          pickerTierEntryIdRef.current = result.entryId;
          setPickerTierEntryId(result.entryId);
        }
      }
      return;
    }
    if (!prevModelMenuOpenRef.current) return;
    prevModelMenuOpenRef.current = false;
    if (!isTrackingV2Protocol()) {
      setPickerTierEntryId(newCampaignEntryId());
    }
  }, [isModelMenuOpen, openMenu, openMenuHasLockedModels, pickerStudioId, routeCtx.page, routeCtx.scene, routeCtx.suppressed]);

  const notifyLockedResolutionViewed = useCallback(() => {
    if (routeCtx.suppressed) return;
    const result = trackV2ElementViewedWithEntryId(
      {
        page: routeCtx.page,
        ...(routeCtx.scene ? { scene: routeCtx.scene } : {}),
        area: 'composer',
        element: 'upgrade',
        hook_id: 'plan_tier_gate',
        entry_id: resGateEntryIdRef.current,
      },
      { studio: pickerStudioId, viewKey: `composer_res_gate:${pickerStudioId}` },
    );
    if (result.status === 'duplicate' && result.entryId && result.entryId !== resGateEntryIdRef.current) {
      resGateEntryIdRef.current = result.entryId;
      setResGateEntryId(result.entryId);
    }
  }, [pickerStudioId, routeCtx.page, routeCtx.scene, routeCtx.suppressed]);

  const renderModelTierBadge = (tier: ComposerModelTierState) => {
    if (tier.kind === 'free') {
      return <span className="om-picker-free-badge" data-testid="sa-model-picker-free-badge">{tier.label}</span>;
    }
    if (tier.locked) {
      return (
        <span className="om-picker-lock-badge" data-tier={tier.kind} data-testid={`sa-model-picker-lock-${tier.kind}`}>
          <RemixIcon name="lock-line" size={11} />
          <span>{tier.label}</span>
        </span>
      );
    }
    return undefined;
  };

  const modelTierFor = (model: Model) => {
    const state = resolveModelTierState(model);
    return { locked: state.locked, badge: renderModelTierBadge(state) };
  };

  const interceptModelSelect = (
    modality: Modality,
    list: Model[],
    onSelect: (id: string, nextModel?: Model) => void,
  ) => (id: string, nextModel?: Model) => {
    const targetModel = id === 'auto' ? undefined : (nextModel ?? list.find(item => item.id === id));
    const tier = resolveModelTierState(targetModel);
    if (targetModel && tier.locked) {
      const pickerModality = modality === 'image' || modality === 'video' || modality === 'audio' ? modality : 'all';
      const entryId = pickerTierEntryIdRef.current;
      trackV2ElementClicked(
        {
          page: routeCtx.page,
          ...(routeCtx.scene ? { scene: routeCtx.scene } : {}),
          area: 'composer',
          element: cloudGuest ? 'sign_in' : 'upgrade',
          hook_id: 'model_switcher_gate',
          entry_id: entryId,
        },
        { studio: pickerStudioId },
      );
      setOpenMenu(null);
      if (!isTrackingV2Protocol()) {
        window.setTimeout(() => setPickerTierEntryId(newCampaignEntryId()), 0);
      }
      if (cloudGuest) {
        openEntitlementModal({
          mode: 'guest',
          hookId: 'model_picker_upgrade',
          entryId,
          signInClickTracked: true,
          attribution: {
            studioId: pickerStudioId,
            modelId: targetModel.modelId,
            modelProvider: targetModel.provider,
            modality: pickerModality === 'all' ? undefined : pickerModality,
            gateReason: 'guest_signin',
          },
        });
        return;
      }
      openBalanceGate({
        reason: 'plan_not_included',
        pageName: 'creative_studio',
        studioId: pickerStudioId,
        modality: pickerModality,
        entryId,
        hookId: 'model_picker_upgrade',
        ...(tier.kind === 'plus' ? { requiredPlan: 'plus', recommendedPlan: 'plus' } as const : {}),
      });
      return;
    }
    onSelect(id, nextModel);
  };

  const isLockedHighResForModel = (model?: Model) => (value: string): boolean => {
    if (!model || !isOpenDesignProvider(model.provider)) return false;
    if (model.modality === 'image') {
      const provider = providers.find(item => item.id === model.provider);
      if (!provider || cloudGuest || account?.state !== 'signed-in' || account.billingUnavailable) return false;
      if (model.provider !== 'account' && !unifiedCloud) return false;
      if (requiresImageSignupGrant(model, provider)) {
        if (!isModelRunnableOnProvider(model, providers)) return false;
        const rule = signupGrantImageModel(activeSignupGrant(account.signupGrantUsage), model.modelId);
        return Boolean(rule && !signupImageSizeAllowed(rule, value));
      }
      const limits = model.provider === 'account' ? provider.imageResolutionLimits : account.imageResolutionLimits;
      const cap = imageResolutionCapForModel(limits, model.modelId);
      return exceedsResolutionCap(value, cap);
    }
    const lockedByPlan = cloudGuest
      || (signedInAccount && !isProOrAbove && (isFreePlanUser || isPlusPlanUser));
    if (!lockedByPlan) return false;
    return /^(2k|4k|8k|2160p|1440p)$/i.test(value.trim());
  };

  const handleLockedResolutionClick = (modality: Modality) => (value: string, labelText: string, entryId?: string) => {
    const resolvedEntryId = entryId ?? resGateEntryIdRef.current;
    const optionValue = sanitizeSnakeEnum(labelText || value);
    trackV2ElementClicked(
      {
        page: routeCtx.page,
        ...(routeCtx.scene ? { scene: routeCtx.scene } : {}),
        area: 'composer',
        element: cloudGuest ? 'sign_in' : 'upgrade',
        ...(optionValue ? { option_value: optionValue } : {}),
        hook_id: 'plan_tier_gate',
        entry_id: resolvedEntryId,
      },
      { studio: pickerStudioId },
    );
    if (cloudGuest) {
      openEntitlementModal({
        mode: 'guest',
        hookId: 'studio_res_gate',
        entryId: resolvedEntryId,
        signInClickTracked: true,
        attribution: {
          studioId: pickerStudioId,
          modality: modality === 'image' || modality === 'video' || modality === 'audio' ? modality : 'image',
          gateReason: 'resolution_locked',
        },
      });
      return;
    }
    openResolutionGate({
      resolutionLabel: labelText,
      pageName: 'creative_studio',
      studioId: pickerStudioId,
      modality: modality === 'image' || modality === 'video' || modality === 'audio' ? modality : 'all',
      entryId: resolvedEntryId,
    });
  };

  const resolutionGateProps = (modality: Modality, model?: Model) => ({
    isLockedResolution: isLockedHighResForModel(model),
    onLockedResolutionClick: handleLockedResolutionClick(modality),
    onLockedResolutionViewed: notifyLockedResolutionViewed,
  });

  return {
    modelTierFor,
    interceptModelSelect,
    isLockedHighResForModel,
    handleLockedResolutionClick,
    notifyLockedResolutionViewed,
    resolutionGateProps,
  };
}
