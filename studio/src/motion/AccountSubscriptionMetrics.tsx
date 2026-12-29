import { Button } from 'open-design-ui/button';
import { activeSignupGrant, defaultSignupGrantImageModel } from '../../../shared/signup-grant';
import { RemixIcon } from '../icons/RemixIcons';
import { useI18n } from '../i18n/I18n';
import { openExternalUrl } from '../utils/platformHost';
import { buildAccountSettingsBillingUrl } from './accountOffer';
import { formatBalance } from './balanceFormat';
import type { CloudAccountSummary } from './cloudAccountTypes';
import { newTrackingId } from './reporting';
import { trackV2ElementClicked } from './trackingV2';

export function AccountSubscriptionMetrics({
  account,
  cloud,
  signedIn,
  isTeamNonOwner,
  plan,
  openFreeImages,
  onBillingError,
}: {
  account: CloudAccountSummary;
  cloud: boolean;
  signedIn: boolean;
  isTeamNonOwner: boolean;
  plan: string | null | undefined;
  openFreeImages?: (modelId: string) => void;
  onBillingError: (message: string) => void;
}) {
  const { t } = useI18n();
  const signupGrant = activeSignupGrant(account.signupGrantUsage);
  const grantImageModel = defaultSignupGrantImageModel(signupGrant);

  function openBilling(billing: 'plan' | 'recharge') {
    const entryId = newTrackingId();
    trackV2ElementClicked(
      {
        page: 'account',
        area: 'account',
        element: billing === 'plan' ? 'upgrade' : 'recharge',
        option_value: billing === 'plan' ? 'subscription_card_upgrade' : 'subscription_card_topup',
        ...(billing === 'plan' ? { nav_target: 'pricing' as const } : {}),
        hook_id: billing === 'plan' ? 'workspace_upgrade' : 'insufficient_balance_gate',
        entry_id: entryId,
      },
      { studio: 'none', workType: 'none' },
    );
    const url = buildAccountSettingsBillingUrl(billing, plan ?? undefined, account, entryId);
    void openExternalUrl(url).catch(() => onBillingError(t('Unable to open billing')));
  }

  return (
    <div className="om-account-metrics" data-stacked={cloud || undefined}>
      <div className={cloud ? 'om-card om-account-plan-card' : 'om-card'} data-testid="subscription-current-plan">
        <div className={cloud ? 'om-account-balance-main' : 'om-account-metric-summary'}>
          <div className={cloud ? 'om-account-balance-meta' : undefined}>
            <span className="om-muted">{t('Current plan')}</span>
            <h3 className="om-title">{signedIn && account.plan ? account.plan === 'free' ? t('Free plan') : account.plan : '—'}</h3>
            <p className="om-muted">{t(signedIn ? 'Managed by OpenDesign' : 'Sign in to view your plan')}</p>
          </div>
          {cloud && signedIn && !isTeamNonOwner && (account.signupGrantUsage?.enabled || Boolean(plan)) && (
            <Button
              variant="plain"
              type="button"
              className="om-button om-account-topup-btn"
              data-testid="subscription-plan-upgrade-cta"
              onClick={() => openBilling('plan')}
            >
              {t('Go to upgrade')}
              <RemixIcon name="external-link-line" size={14} />
            </Button>
          )}
        </div>
      </div>
      <div className={cloud ? 'om-card om-account-balance-card' : 'om-card'} data-testid="subscription-available-balance">
        <div className={cloud ? 'om-account-balance-main' : 'om-account-metric-summary'}>
          <div className={cloud ? 'om-account-balance-meta' : undefined}>
            <span className="om-muted">{t('Available balance')}</span>
            <h3 className="om-title om-account-balance-value">{signedIn && account.balance != null ? formatBalance(account.balance) : '—'}</h3>
            <p className="om-muted">{t(signedIn ? 'Account credits in USD' : 'Sign in to view usage')}</p>
          </div>
          {cloud && signedIn && !isTeamNonOwner && account.signupGrantUsage?.enabled && (
            <Button
              variant="plain"
              type="button"
              className="om-button om-account-topup-btn"
              onClick={() => openBilling('recharge')}
            >
              {t('Go to top up')}
              <RemixIcon name="external-link-line" size={14} />
            </Button>
          )}
        </div>
        {signedIn && signupGrant && grantImageModel && openFreeImages && (
          <Button
            type="button"
            variant="plain"
            className="om-account-bonus-strip"
            data-testid="subscription-login-bonus-cta"
            onClick={() => openFreeImages(grantImageModel.modelId ?? grantImageModel.publicModelId)}
          >
            <RemixIcon name="sparkling-fill" size={14} className="om-account-bonus-icon" />
            <span className="om-account-bonus-copy">{t('Sign-in trial credit granted,')} {formatBalance(signupGrant.balanceUsd)}</span>
            <span className="om-account-bonus-link">
              {t('Generate images for free')}
              <RemixIcon name="arrow-right-line" size={14} className="om-account-bonus-arrow" />
            </span>
          </Button>
        )}
      </div>
    </div>
  );
}
