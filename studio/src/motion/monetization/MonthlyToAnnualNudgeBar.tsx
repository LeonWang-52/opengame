import { useEffect, useState } from 'react';
import { useI18n } from '../../i18n/I18n';
import { mapCreativePageToV2Page } from '../../router/routeRegistry';
import { useV2RouteContext } from '../../router/V2RouteContext';
import { useAccountSummary } from '../AccountSettings';
import type { CreativePage } from '../exploreTracking';
import { getPrivateStorageEpoch, isCurrentPrivateStorageEpoch } from '../swrCache';
import { HighArpuInlineBar } from './HighArpuInlineBar';
import {
  annualNudgePlacementId,
  claimAnnualNudgeSlot,
  createAnnualNudgeMountToken,
  deliverableAnnualStudioId,
  dismissAnnualNudge,
  isAnnualNudgeBlocked,
  isAnnualNudgeSlotOwner,
  resolveAccountStorageKey,
  resolveMonthlyToAnnualPlan,
  subscribeAnnualNudgeChange,
} from './highArpuUpsell';

export interface MonthlyToAnnualNudgeBarProps {
  artifactId: string;
  artifactKind: string;
  pageName?: CreativePage;
}

/**
 * E25: Lightweight, non-blocking "Switch to Annual" inline nudge mounted at the bottom of
 * Super Agent deliverable cards exclusively for signed-in monthly paid subscribers (Go/Plus/Pro/Max/Ultra),
 * hidden for Team non-Owner members, capped at once per 7 days per account, and silenced for 7 days on dismiss.
 */
export function MonthlyToAnnualNudgeBar({
  artifactId,
  artifactKind,
  pageName = 'creative_studio',
}: MonthlyToAnnualNudgeBarProps) {
  const { t } = useI18n();
  const { account } = useAccountSummary({ eager: false });
  const currentPlan = resolveMonthlyToAnnualPlan(account);
  const accountKey = resolveAccountStorageKey(account);
  const storageEpoch = getPrivateStorageEpoch();
  const studio = deliverableAnnualStudioId(artifactKind);
  const routeCtx = useV2RouteContext({ page: mapCreativePageToV2Page(pageName) });
  const [mountToken] = useState(() => createAnnualNudgeMountToken(artifactId));
  const [allowed, setAllowed] = useState(false);

  useEffect(() => {
    if (!currentPlan || routeCtx.suppressed) {
      setAllowed(false);
      return;
    }
    const syncAllowed = () => {
      if (isAnnualNudgeBlocked(accountKey, mountToken)) {
        setAllowed(false);
        return;
      }
      setAllowed(claimAnnualNudgeSlot(accountKey, mountToken));
    };
    syncAllowed();
    return subscribeAnnualNudgeChange(() => {
      setAllowed(isAnnualNudgeSlotOwner(accountKey, mountToken));
    });
  }, [currentPlan, routeCtx.suppressed, accountKey, mountToken]);

  if (!currentPlan || routeCtx.suppressed || !allowed) return null;

  const recommendedPlan = currentPlan === 'go' ? undefined : currentPlan;

  return (
    <HighArpuInlineBar
      testId="e25-monthly-to-annual-bar"
      surface="deliverable"
      ariaLabel={t('Switch to annual billing offer')}
      copy={t('Switch to Annual · Up to 60% off, prorated credit for remaining time')}
      ctaLabel={t('Switch to Annual')}
      account={account}
      accountKey={accountKey}
      pageName={pageName}
      v2Page={mapCreativePageToV2Page(pageName)}
      v2Area="entitlement_gate"
      v2ViewElement="annual_switch_nudge"
      v2ClickOptionValue={`annual_switch_${currentPlan}`}
      v2DismissOptionValue="annual_switch_nudge"
      v2HookId="artifact_upgrade"
      v2Studio={studio}
      studioId={studio}
      v1HookId="deliverable_annual_nudge"
      v1IncludeStudio
      viewKey={`annual_switch_nudge:${studio}:${currentPlan}`}
      placementId={annualNudgePlacementId(studio)}
      recommendedPlan={recommendedPlan}
      billingCycle="yearly"
      dataAttributes={{ 'data-plan': currentPlan }}
      onDismiss={() => {
        if (isCurrentPrivateStorageEpoch(storageEpoch)) {
          dismissAnnualNudge(accountKey);
        } else {
          setAllowed(false);
        }
      }}
    />
  );
}
