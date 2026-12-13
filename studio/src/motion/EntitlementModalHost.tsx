import { readWorkspacePage } from './workspacePageRouting';
import { resolveNavTrackingPage, resolveV2PageArrival } from '../router/routeRegistry';
import { useEffect, useRef, useState } from 'react';
import { cancelAuthPendingIntent } from './authRecoveryStore';
import { newCampaignEntryId } from './campaignAttribution';
import {
  consumeExternalCheckoutPending,
  entitlementAttributionFields,
  setEntitlementModalOpenSignal,
  subscribeEntitlementModal,
  type EntitlementModalRequest,
} from './entitlementModalBus';
import { templateTrackingIds } from './entitlementAttribution';
import { gatewayRequest } from './gatewayClient';
import { cancelActiveAuthPopup } from './popupAuth';
import { getV2ActivePageContext, trackV2ElementViewedWithEntryId } from './trackingV2';
import { normalizeHookId } from '../../../tracking/v2/contract.ts';
import { notifyProvidersChanged } from './useProviderDirectory';

type EntitlementPromoModalComponent = typeof import('./EntitlementPromoModal').EntitlementPromoModal;

let loadedEntitlementPromoModal: EntitlementPromoModalComponent | null = null;
let entitlementPromoModalPromise: Promise<EntitlementPromoModalComponent> | null = null;

function loadEntitlementPromoModal(): Promise<EntitlementPromoModalComponent> {
  if (loadedEntitlementPromoModal) return Promise.resolve(loadedEntitlementPromoModal);
  entitlementPromoModalPromise ??= import('./EntitlementPromoModal')
    .then(mod => {
      loadedEntitlementPromoModal = mod.EntitlementPromoModal;
      return mod.EntitlementPromoModal;
    })
    .catch(error => {
      entitlementPromoModalPromise = null;
      throw error;
    });
  return entitlementPromoModalPromise;
}

/** Warms the lazy entitlement modal chunk & stylesheet off the critical path so the first click opens immediately. */
export function preloadEntitlementPromoModal(): Promise<void> {
  if (typeof window === 'undefined') return Promise.resolve();
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
  if (connection?.saveData) return Promise.resolve();
  return loadEntitlementPromoModal().then(() => undefined, () => undefined);
}

/**
 * Lightweight global host mounted in WorkspaceFrame:
 * 1. Lazily mounts U1 EntitlementPromoModal only when triggered (zero initial bundle overhead).
 * 2. Refreshes account billing & provider directory whenever the user returns to the window
 *    after clicking an external Pricing / Upgrade / Black Friday link.
 */
export function EntitlementModalHost() {
  const [active, setActive] = useState<{ id: number; callerEntryId?: string; request: EntitlementModalRequest } | null>(null);
  const nextIdRef = useRef(0);
  const viewedOpenIdRef = useRef<number | null>(null);
  const activeRef = useRef<{ id: number; callerEntryId?: string; request: EntitlementModalRequest } | null>(null);
  activeRef.current = active;
  const [loadedModal, setLoadedModal] = useState<EntitlementPromoModalComponent | null>(() => loadedEntitlementPromoModal);

  useEffect(() => {
    return subscribeEntitlementModal(next => {
      const prev = activeRef.current;
      if (prev) {
        cancelActiveAuthPopup();
        if (prev.request.mode === 'guest') {
          prev.request.onAuthCancel?.();
        }
      }
      const id = ++nextIdRef.current;
      const callerEntryId = next.entryId;
      const effectiveEntryId = callerEntryId ?? newCampaignEntryId();
      setActive({ id, callerEntryId, request: { ...next, entryId: effectiveEntryId } });
    });
  }, []);

  useEffect(() => {
    setEntitlementModalOpenSignal(Boolean(active));
    if (!active) {
      viewedOpenIdRef.current = null;
      return () => setEntitlementModalOpenSignal(false);
    }
    if (viewedOpenIdRef.current !== active.id && typeof window !== 'undefined') {
      viewedOpenIdRef.current = active.id;
      // Section 7.1 Rule 3: outer modal host owns the single `element_viewed` exposure;
      // inner `EntitlementPromoModal` MUST NOT emit duplicate exposure events.
      const activeCtx = getV2ActivePageContext();
      const fallbackArrival = activeCtx
        ? null
        : (() => {
            const route = readWorkspacePage(location.search, location.hash, location.pathname);
            return resolveV2PageArrival(route, {
              templatesPage: route.templates,
              standaloneMcp: route.settings === 'mcp' && !route.mcpInSettings,
              pathname: location.pathname,
            });
          })();
      const resolvedPage = activeCtx?.page ?? fallbackArrival?.page ?? 'explore';
      const resolvedScene = activeCtx?.scene ?? fallbackArrival?.scene;
      const viewKey = active.callerEntryId
        ? `entitlement_promo_modal:${active.callerEntryId}`
        : `entitlement_promo_modal:${active.request.mode}:${active.request.hookId}`;
      const result = trackV2ElementViewedWithEntryId(
        {
          page: resolvedPage,
          ...(resolvedScene ? { scene: resolvedScene } : {}),
          area: 'entitlement_gate',
          element: 'gate',
          hook_id: normalizeHookId(active.request.hookId),
          entry_id: active.request.entryId,
          ...templateTrackingIds(active.request.attribution),
        },
        {
          studio: active.request.attribution?.studioId ?? activeCtx?.studio ?? fallbackArrival?.studio,
          workType: active.request.attribution?.modality === 'video' ? 'motion' : undefined,
          viewKey,
        },
      );
      if (result.status === 'duplicate' && result.entryId && result.entryId !== active.request.entryId) {
        const adoptedEntryId = result.entryId;
        setActive(current =>
          current && current.id === active.id
            ? { ...current, request: { ...current.request, entryId: adoptedEntryId } }
            : current,
        );
      }
    }
    return () => setEntitlementModalOpenSignal(false);
  }, [active]);

  // Resolve the modal chunk without <Suspense> so preloaded opens commit synchronously and cold opens avoid React's 300ms Suspense reveal throttle.
  const Modal = loadedEntitlementPromoModal ?? loadedModal;
  useEffect(() => {
    if (!active || Modal) return;
    const activeId = active.id;
    const activeRequest = active.request;
    let cancelled = false;
    void loadEntitlementPromoModal()
      .then(component => {
        if (!cancelled) setLoadedModal(() => component);
      })
      .catch(() => {
        if (!cancelled) {
          if (activeRequest.mode === 'guest') {
            cancelAuthPendingIntent();
            activeRequest.onAuthCancel?.();
          }
          setActive(current => (current?.id === activeId ? null : current));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [active, Modal]);

  // Warm the modal JS/CSS chunk during browser idle after initial page load so first open avoids a cold network round-trip.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    let idleId: number | null = null;
    let timerId: number | null = null;
    const scheduleWarmup = () => {
      const win = window as Window & {
        requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
        cancelIdleCallback?: (id: number) => void;
      };
      if (typeof win.requestIdleCallback === 'function') {
        idleId = win.requestIdleCallback(() => {
          idleId = null;
          preloadEntitlementPromoModal();
        }, { timeout: 2500 });
      } else {
        timerId = window.setTimeout(() => {
          timerId = null;
          preloadEntitlementPromoModal();
        }, 1200);
      }
    };
    if (document.readyState === 'complete') {
      scheduleWarmup();
      return () => {
        const win = window as Window & { cancelIdleCallback?: (id: number) => void };
        if (idleId !== null) win.cancelIdleCallback?.(idleId);
        if (timerId !== null) window.clearTimeout(timerId);
      };
    }
    window.addEventListener('load', scheduleWarmup, { once: true });
    return () => {
      window.removeEventListener('load', scheduleWarmup);
      const win = window as Window & { cancelIdleCallback?: (id: number) => void };
      if (idleId !== null) win.cancelIdleCallback?.(idleId);
      if (timerId !== null) window.clearTimeout(timerId);
    };
  }, []);

  useEffect(() => {
    const onReturn = () => {
      if (document.visibilityState !== 'visible') return;
      const pending = consumeExternalCheckoutPending();
      if (!pending) return;
      void (async () => {
        const reportRefresh = (outcome: 'success' | 'failure', planAfter?: string) => {
          if (typeof window === 'undefined') return;
          const attr = entitlementAttributionFields(pending.attribution);
          const route = readWorkspacePage(location.search, location.hash, location.pathname);
          const pageName = resolveNavTrackingPage(route, { templatesPage: route.templates, standaloneMcp: route.settings === 'mcp' && !route.mcpInSettings });
          void import('./tracking').then(({ trackMotion }) => trackMotion('entitlement_refresh_result', {
            page_name: pageName,
            plan_changed: Boolean(attr.user_plan && planAfter && attr.user_plan !== planAfter),
            outcome,
            ...(pending.hookId ? { hook_id: pending.hookId } : {}),
            ...(pending.entryId ? { entry_id: pending.entryId } : {}),
            ...(attr.studio_id ? { studio_id: attr.studio_id } : {}),
            ...(attr.modality ? { modality: attr.modality } : {}),
          }));
        };
        try {
          const summary = await gatewayRequest<{
            plan?: string | null;
            billingUnavailable?: boolean;
            billing?: { plan?: string | null; unavailable?: boolean } | null;
          }>('account/summary?refresh=true');
          notifyProvidersChanged();
          window.dispatchEvent(new Event('motion:account-changed'));
          const unavailable = Boolean(summary?.billing?.unavailable || summary?.billingUnavailable);
          const rawPlan = summary?.plan ?? summary?.billing?.plan;
          const normalized = typeof rawPlan === 'string' && rawPlan.trim()
            ? rawPlan.trim().toLowerCase().replace(/\s+/g, '_')
            : undefined;
          const isPlaceholder = !normalized || normalized === 'cloud' || normalized === 'unknown';
          if (unavailable || isPlaceholder) {
            reportRefresh('failure');
          } else {
            reportRefresh('success', normalized);
          }
        } catch {
          reportRefresh('failure');
        }
      })();
    };
    window.addEventListener('focus', onReturn);
    document.addEventListener('visibilitychange', onReturn);
    return () => {
      window.removeEventListener('focus', onReturn);
      document.removeEventListener('visibilitychange', onReturn);
    };
  }, []);

  if (!active || !Modal) return null;

  const { id, request } = active;
  const clearIfCurrent = () => setActive(current => (current?.id === id ? null : current));

  return (
    <Modal
      key={id}
      open
      mode={request.mode}
      hookId={request.hookId}
      entryId={request.entryId}
      attribution={request.attribution}
      returnTo={request.returnTo}
      preferPopup={request.preferPopup}
      draftPreserved={request.draftPreserved}
      pendingRedirectDraft={request.pendingRedirectDraft}
      onBeforeAuthRedirect={request.onBeforeAuthRedirect}
      onAuthSuccess={request.onAuthSuccess}
      onCompleted={clearIfCurrent}
      onClose={() => {
        // Dismissing the guest sign-in prompt cancels the login intent saved by the click.
        if (request.mode === 'guest') {
          cancelAuthPendingIntent();
          request.onAuthCancel?.();
        }
        clearIfCurrent();
      }}
    />
  );
}
