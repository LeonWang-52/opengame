import { setObservabilityContext } from '@openmotion/observability/browser';
import { syncMotionTrackingIdentity } from './trackingIdentity';
import { setTrackingV2IdentityPending, trackV2ElementClicked } from './trackingV2';
import { mapCreativePageToV2Page } from '../router/routeRegistry';
import { useV2RouteContext } from '../router/V2RouteContext';
import { sanitizeSnakeEnum } from '../../../tracking/v2/contract.ts';
import { usesHostedStudioAccount, useCloudFeatureEnabled } from '../utils/cloudFeatures';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import { RemixIcon } from '../icons/RemixIcons';
import { Menu, MenuItem, MenuSeparator, MenuSubmenu, MenuRadioGroup, MenuRadioItem } from '../components/ui/Menu';
import { Tooltip } from '../components/ui/Tooltip';
import { languages, useI18n, type Locale } from '../i18n/I18n';
import { setStudioTheme, useStudioThemePreference } from '../utils/studioTheme';
import { exportDesktopDiagnosticBundle, getDesktopBridge, isDesktopApp, openExternalUrl } from '../utils/platformHost';
import { useOdSilentSignInPending } from './odSilentSignIn';
import { signOutHostedAccount, useAccountSummary } from './AccountSettings';
import { clickMethod, clickOption, trackStudioClick } from './editorTracking';
import type { CreativePage } from './exploreTracking';
import { send } from './reporting';
import { GitHubMark } from '../../../packages/design-system/react/GitHubMark';
import { OPENDESIGN_GITHUB_REPOSITORY, repositorySupportLinks } from './githubRepository';
import { openDesignLocalizedUrl, routerUrl, siteOrigin } from './navigationUrls';
import type { SettingsSection } from './workspacePageRouting';
import { useRequestSignout } from './unsentContent';
import type { MenuRootActions } from '@base-ui/react/menu';
import { useEffect, useRef } from 'react';
import { useToast } from '../hooks/useToast';
import { StudioToastViewport } from '../components/StudioToastViewport';
import { isSigningOut, useSigningOut } from './hostedSignout';
import { mergedSignoutEnabled } from './odSessionChannel';
import { StartEntry } from './StartEntry';
import {
  AccountAvatar,
  BalanceMenuItem,
  UltraLowBalanceTopUpMenuItem,
  YearEndAccountMenuItem,
  planLabel,
  quotaShare,
  resolveHeaderBalanceStatus,
} from './BalanceEntry';
import balanceStyles from './BalanceEntry.module.css';
import { newCampaignEntryId, useBlackFridayActive } from './campaignAttribution';
import { useCheckoutReturnRefresh } from './entitlementAttribution';
import { markExternalCheckoutPending, useCloudWebMode } from './entitlementModalBus';
import { resolveWorkspaceBillingNotice } from './monetization/monetizationGateBus';
import { openPlansDialogWith } from './upgradeRouting';
import { isUltraPlanTier } from './yearEndFlagships';
import { notifyProvidersChanged } from './useProviderDirectory';
import { preloadWorkspacePage } from '../router/lazyPages';
import { useOptionalWorkspaceChrome } from './WorkspaceChromeContext';

const avatarSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const themeLabels = { light: 'Light', dark: 'Dark', system: 'System' } as const;
/** Plans with nothing above them: the account menu shows no upgrade for these. Legacy `go max` / `go_max` count as Max. */
const TOP_PLANS = new Set(['max', 'ultra', 'team', 'enterprise']);

export function WorkspaceUtilityActions({ openSettings }: { openSettings: (section: SettingsSection) => void }) {
  const { t } = useI18n();
  const modelProvidersEnabled = useCloudFeatureEnabled('modelProviders');
  const item = (label: string, icon: string, action: () => void) => (
    <Tooltip label={t(label)} side="top">
      <IconButton variant="ghost" className="motion-icon-button" aria-label={t(label)} onPointerEnter={() => preloadWorkspacePage('settings')} onFocus={() => preloadWorkspacePage('settings')} onClick={action} icon={<RemixIcon name={icon} size={18} />} />
    </Tooltip>
  );
  return <nav className="motion-sidebar-utilities" aria-label={t('Application navigation')}>
    {item('Settings', 'settings-3-line', () => openSettings('general'))}
    {modelProvidersEnabled && item('Model providers', 'brain-line', () => openSettings('providers'))}
    {item('Help', 'question-line', () => openSettings('help'))}
  </nav>;
}

export function ApplicationAccountMenu({
  settings,
  openSettings,
  trackingPage,
  sessionLinks = false,
  variant = 'header',
}: {
  settings: SettingsSection | null;
  openSettings: (section: SettingsSection) => void;
  trackingPage?: CreativePage;
  sessionLinks?: boolean;
  variant?: 'header' | 'sidebar';
}) {
  const { t, locale, setLocale } = useI18n();
  const routerHref = sessionLinks ? routerUrl(locale) : null;
  const brandKitEnabled = useCloudFeatureEnabled('brandKit');
  const desktopApp = isDesktopApp();
  const chrome = useOptionalWorkspaceChrome();
  const silentSignInPending = useOdSilentSignInPending();
  const { account, refresh } = useAccountSummary();
  const cloudWeb = useCloudWebMode();
  const showGuestAvatar = usesHostedStudioAccount(cloudWeb) && account?.state === 'signed-out';
  useEffect(() => {
    if (!account?.authMode) {
      setTrackingV2IdentityPending(true);
      return;
    }
    setObservabilityContext({
      userId: account.state === 'signed-in' ? (account.userId ?? null) : null,
      workspaceId: account.activeWorkspace?.id ?? null,
      workspaceRole: account.activeWorkspace?.role ?? null,
      authMode: account.authMode ?? null,
    });
    syncMotionTrackingIdentity({
      signedIn: account.state === 'signed-in',
      userId: account.state === 'signed-in' ? (account.appUserId ?? account.userId ?? null) : null,
      workspaceId: account.activeWorkspace?.externalWorkspaceId ?? account.activeWorkspace?.id ?? null,
      workspaceRole: account.activeWorkspace?.role ?? null,
      planTier: account.state === 'signed-in' && !account.billingUnavailable ? (account.plan ?? null) : null,
    });
  }, [account]);
  const theme = useStudioThemePreference();
  const accountState = account?.state, previousState = useRef<string | undefined>(undefined);
  // A header sign-in finishes in the browser: announce it here, since Settings > Account is not open to do so.
  useEffect(() => {
    if (previousState.current === 'authorizing' && accountState === 'signed-in') { notifyProvidersChanged(); window.dispatchEvent(new Event('motion:account-changed')); }
    // A header sign-in that fails in the background shows its reason and recovery on Settings > Account.
    if (previousState.current === 'authorizing' && accountState !== 'signed-in' && account?.errorCode && trackingPage) openSettings('account');
    previousState.current = accountState;
  }, [accountState, account?.errorCode, trackingPage, openSettings]);
  // Plan and balance load once per sign-in, not again on every SPA route.
  const showAccountBilling = Boolean(trackingPage);
  useEffect(() => { if (showAccountBilling && accountState === 'signed-in') void refresh(true, true); }, [showAccountBilling, accountState, refresh]);
  // Top-ups happen in the browser: read the balance again when the visitor comes back to Studio.
  useEffect(() => {
    if (!showAccountBilling || accountState !== 'signed-in') return;
    const onReturn = () => { if (document.visibilityState === 'visible') void refresh(true, true); };
    window.addEventListener('focus', onReturn); document.addEventListener('visibilitychange', onReturn);
    return () => { window.removeEventListener('focus', onReturn); document.removeEventListener('visibilitychange', onReturn); };
  }, [showAccountBilling, accountState, refresh]);
  const userName = account?.user?.name?.trim() || account?.user?.email?.trim() || t('Account');
  const avatarInitial = avatarSegmenter.segment(userName)[Symbol.iterator]().next().value?.segment;
  const merged = mergedSignoutEnabled();
  const signingOut = useSigningOut();
  const toast = useToast();
  const requestSignout = useRequestSignout();
  const avatar = useRef<HTMLButtonElement>(null);
  const menu = useRef<MenuRootActions>(null);
  async function signOut() {
    if (isSigningOut()) return;
    try {
      await signOutHostedAccount({ account });
    } catch {
      if (merged) toast.showToast(t('Sign-out failed. Please try again.'), 'error');
      else openSettings('account');
    }
  }

  const signedIn = account?.state === 'signed-in';
  const balance = signedIn && !account.billingUnavailable && account.balance != null ? account.balance : null;
  const quota = signedIn ? account.quota : undefined, share = quotaShare(quota);
  const balanceStatus = signedIn && !account.billingUnavailable
    ? resolveHeaderBalanceStatus({ balance, quota, plan: account.plan })
    : null;
  const planText = signedIn && account.plan && !account.billingUnavailable ? planLabel(account.plan, t) : null;
  const campaignActive = useBlackFridayActive();
  const billingAvailable = signedIn && !account.billingUnavailable;
  const isTeamNonOwner = resolveWorkspaceBillingNotice(account).isTeamNonOwner;
  const isUltra = billingAvailable && isUltraPlanTier(account.plan);
  const lowBalanceUrgency = Boolean(balanceStatus?.low);
  const showYearEndMenuItem = billingAvailable && !isUltra && !isTeamNonOwner && (campaignActive || lowBalanceUrgency);
  const showUltraLowTopUp = isUltra && lowBalanceUrgency && !isTeamNonOwner;
  // Touchpoint 06 outcome: the menu row is gone by the time the visitor returns from checkout, so the chrome listens.
  // Cloud Web has no local account refresh: the hosted checkout return is followed through markExternalCheckoutPending.
  const markYearEndCheckoutReturn = useCheckoutReturnRefresh(trackingPage ?? 'explore', 'header_pricing',
    { modality: 'all' }, { enabled: Boolean(trackingPage) && showYearEndMenuItem && !cloudWeb });
  // A known plan below the top tier gets a plain Upgrade row outside campaigns; during campaigns YearEndAccountMenuItem owns the offer.
  const canUpgrade = !showYearEndMenuItem && !isTeamNonOwner && planText !== null && !TOP_PLANS.has(account!.plan!.trim().toLowerCase().replace(/^go[ _]/, ''));

  const routeCtx = useV2RouteContext({ page: mapCreativePageToV2Page(trackingPage) });
  const v2RouteFields = {
    page: routeCtx.page,
    ...(routeCtx.scene ? { scene: routeCtx.scene } : {}),
  };
  const menuBody = (
    <>
      <MenuItem onClick={() => {
        trackV2ElementClicked({ ...v2RouteFields, area: 'user_menu', element: 'manage_subscription', nav_target: 'account' });
        if (trackingPage) send('ui_click', { page_name: trackingPage, area: 'header', element: 'open_subscription' });
        openSettings('subscription');
      }}><span className="om-menu-label"><RemixIcon name="user-3-line" size={16} /><span className={balanceStyles.identity}><strong data-clarity-mask="true">{userName}</strong>{planText && <span className={balanceStyles.plan}>{planText}</span>}</span><RemixIcon className="om-menu-external" name="arrow-right-s-line" size={14} /></span></MenuItem>
      {chrome?.openProfile && (
        <MenuItem onClick={() => { chrome.openProfile?.('links'); }}>
          <span className="om-menu-label"><RemixIcon name="link" size={16} />{t('My Profile & Links')}</span>
        </MenuItem>
      )}
      {canUpgrade && <MenuItem className="om-account-upgrade" onClick={() => {
        const entryId = newCampaignEntryId();
        trackV2ElementClicked({ ...v2RouteFields, area: 'user_menu', element: 'upgrade', hook_id: 'plan_tier_gate', nav_target: 'pricing', entry_id: entryId });
        if (trackingPage) send('ui_click', { page_name: trackingPage, area: 'header', element: 'open_upgrade', entry_id: entryId });
        if (cloudWeb) markExternalCheckoutPending('header_pricing', entryId, { studioId: 'account_menu' });
        void openPlansDialogWith({ hookId: 'header_pricing', entryId, studioId: 'account_menu', modality: 'all', billing: 'plan' })
          .catch(() => openSettings('subscription'));
      }}><span className="om-menu-label"><RemixIcon name="sparkling-line" size={16} />{t('Upgrade')}</span></MenuItem>}
      {(balance !== null || share !== null) && <BalanceMenuItem balance={balance} quota={quota} plan={account?.plan} trackingPage={trackingPage} openUsage={() => openSettings('subscription')} />}
      {showYearEndMenuItem && <YearEndAccountMenuItem plan={account.plan} billingInterval={account.billingInterval} share={share} balance={balance} trackingPage={trackingPage} onCheckout={markYearEndCheckoutReturn} />}
      {showUltraLowTopUp && <UltraLowBalanceTopUpMenuItem trackingPage={trackingPage} />}
      <MenuSeparator />
      <MenuItem
        render={<a href={`${siteOrigin()}/cloud/api-keys`} target="_blank" rel="noopener noreferrer" />}
        onClick={() => trackV2ElementClicked({ ...v2RouteFields, area: 'user_menu', element: 'nav_item', nav_target: 'api_keys' })}
      ><span className="om-menu-label"><RemixIcon name="code-s-slash-line" size={16} />{t('Get API')}<RemixIcon className="om-menu-external" name="external-link-line" size={14} /></span></MenuItem>
      <MenuItem
        render={<a href={`${siteOrigin()}/cloud/dashboard`} target="_blank" rel="noopener noreferrer" />}
        onClick={() => trackV2ElementClicked({ ...v2RouteFields, area: 'user_menu', element: 'nav_item', nav_target: 'console' })}
      ><span className="om-menu-label"><RemixIcon name="computer-line" size={16} />{t('Console')}<RemixIcon className="om-menu-external" name="external-link-line" size={14} /></span></MenuItem>
      <MenuItem
        render={<a href={openDesignLocalizedUrl(locale, '/affiliates/')} target="_blank" rel="noopener noreferrer" />}
        onClick={() => trackV2ElementClicked({ ...v2RouteFields, area: 'user_menu', element: 'nav_item', nav_target: 'affiliates' })}
      ><span className="om-menu-label"><RemixIcon name="group-line" size={16} />{t('Affiliate Program')}<RemixIcon className="om-menu-external" name="external-link-line" size={14} /></span></MenuItem>
      {brandKitEnabled && <MenuItem onClick={() => openSettings('brand-kit')}><span className="om-menu-label"><RemixIcon name="palette-line" size={16} />{t('Brand Kit')}</span></MenuItem>}
      <MenuSeparator />
      <MenuItem onClick={() => openSettings('general')}><span className="om-menu-label"><RemixIcon name="settings-3-line" size={16} />{t('Settings')}</span></MenuItem>
      <MenuSubmenu aria-label={t('Appearance')} className="om-selection-panel om-menu-panel" label={<span className="om-menu-label"><RemixIcon name="sun-line" size={16} />{t('Appearance')}</span>} detail={t(themeLabels[theme])}>
        <MenuRadioGroup value={theme}>
          {(['light', 'dark', 'system'] as const).map(value => (
            <MenuRadioItem key={value} value={value} closeOnClick onClick={event => {
              if (theme === value) return;
              trackV2ElementClicked({ ...v2RouteFields, area: 'user_menu', element: 'toggle_theme', option_value: sanitizeSnakeEnum(value) });
              trackStudioClick('settings', 'theme_toggle', undefined, clickMethod(event), clickOption(value));
              setStudioTheme(value);
            }}>
              {t(themeLabels[value])}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuSubmenu>
      <MenuSubmenu aria-label={t('Language')} className="om-selection-panel om-menu-panel" label={<span className="om-menu-label"><RemixIcon name="global-line" size={16} />{t('Language')}</span>} detail={languages.find(language => language.locale === locale)?.label}>
        <MenuRadioGroup value={locale} onValueChange={value => setLocale(value as Locale)}>{languages.map(language => <MenuRadioItem key={language.locale} value={language.locale} closeOnClick>{language.label}</MenuRadioItem>)}</MenuRadioGroup>
      </MenuSubmenu>
      <MenuSeparator />
      {routerHref && <MenuItem
        render={<a href={routerHref} target="_blank" rel="noopener noreferrer" />}
        onClick={event => {
          trackV2ElementClicked({ ...v2RouteFields, area: 'user_menu', element: 'nav_item', nav_target: 'router' });
          if (desktopApp) {
            event.preventDefault();
            void openExternalUrl(routerHref);
          }
        }}
      ><span className="om-menu-label">{t('Router')}<RemixIcon className="om-menu-external" name="external-link-line" size={14} /></span></MenuItem>}
      {sessionLinks && <MenuItem
        render={<a href={OPENDESIGN_GITHUB_REPOSITORY} target="_blank" rel="noopener noreferrer" />}
        onClick={() => trackV2ElementClicked({ ...v2RouteFields, area: 'user_menu', element: 'github_link', nav_target: 'external' })}
      ><span className="om-menu-label"><GitHubMark />GitHub<RemixIcon className="om-menu-external" name="external-link-line" size={14} /></span></MenuItem>}
      <MenuItem
        render={<a href={openDesignLocalizedUrl(locale, '/updates/')} target="_blank" rel="noopener noreferrer" />}
      ><span className="om-menu-label"><RemixIcon name="history-line" size={16} />{t("What's new")}<RemixIcon className="om-menu-external" name="external-link-line" size={14} /></span></MenuItem>
      {repositorySupportLinks.map(link => <MenuItem key={link.href} render={<a href={link.href} target="_blank" rel="noopener noreferrer" />}><span className="om-menu-label"><RemixIcon name={link.icon} size={16} />{t(link.label)}<RemixIcon className="om-menu-external" name="external-link-line" size={14} /></span></MenuItem>)}
      <MenuItem
        render={<a href={openDesignLocalizedUrl(locale, '/help/')} target="_blank" rel="noopener noreferrer" />}
        onClick={() => trackV2ElementClicked({ ...v2RouteFields, area: 'user_menu', element: 'nav_item', nav_target: 'help' })}
      ><span className="om-menu-label"><RemixIcon name="question-line" size={16} />{t('Help')}<RemixIcon className="om-menu-external" name="external-link-line" size={14} /></span></MenuItem>
      {desktopApp && (
        <>
          <MenuItem onClick={() => { void getDesktopBridge()?.checkForUpdates(); openSettings('about'); }}>
            <span className="om-menu-label"><RemixIcon name="refresh-line" size={16} />{t('Check for updates')}</span>
          </MenuItem>
          <MenuItem onClick={() => { void exportDesktopDiagnosticBundle(); }}>
            <span className="om-menu-label"><RemixIcon name="download-2-line" size={16} />{t('Export diagnostic logs')}</span>
          </MenuItem>
        </>
      )}
      {account?.authMode === 'oidc' && signedIn && (
        <>
          <MenuSeparator />
          <MenuItem closeOnClick={!merged} disabled={signingOut} aria-busy={signingOut} onClick={() => requestSignout(avatar.current, signOut, () => menu.current?.close())}>
            <span className="om-menu-label"><RemixIcon name="login-box-line" mirrored size={16} />{signingOut ? t('Signing out…') : t('Sign out')}</span>
          </MenuItem>
        </>
      )}
    </>
  );

  const avatarGlyph = signedIn ? (
    <AccountAvatar
      initial={avatarInitial}
      share={balanceStatus ? balanceStatus.ringShare : share}
      low={balanceStatus?.low}
      depleted={balanceStatus?.depleted}
    />
  ) : silentSignInPending ? (
    <span className="ui-skeleton om-avatar-skeleton" data-testid="od-silent-signin-avatar" />
  ) : (
    <>
      <RemixIcon className="om-default-avatar-icon om-default-avatar-icon-outline" name="user-3-line" size={14} />
      <svg className="om-default-avatar-icon om-default-avatar-icon-solid" width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M20 22H4V20C4 17.2386 6.23858 15 9 15H15C17.7614 15 20 17.2386 20 20V22ZM12 13C8.68629 13 6 10.3137 6 7C6 3.68629 8.68629 1 12 1C15.3137 1 18 3.68629 18 7C18 10.3137 15.3137 13 12 13Z" /></svg>
    </>
  );

  if (variant === 'sidebar') {
    if (trackingPage && account && account.state !== 'signed-in' && !silentSignInPending && !showGuestAvatar) {
      return (
        <div className="om-app-sidebar-auth-row">
          <div className="om-app-sidebar-start-wrap">
            <StartEntry account={account} trackingPage={trackingPage} openAccount={() => openSettings('account')} />
          </div>
          <Menu
            tooltip={t('Account menu')}
            modal={false}
            side="top"
            align="end"
            aria-label={t('Account menu')}
            className="om-account-menu om-selection-panel om-menu-panel"
            trigger={
              <IconButton
                variant="ghost"
                type="button"
                className="om-app-sidebar-account-more"
                aria-label={t('Account menu')}
                onPointerEnter={() => preloadWorkspacePage('settings')}
                onFocus={() => preloadWorkspacePage('settings')}
                icon={<RemixIcon name="settings-3-line" size={16} />}
              />
            }
          >
            {menuBody}
          </Menu>
        </div>
      );
    }

    return (<>
      <StudioToastViewport {...toast} />
      <Menu
        actionsRef={menu}
        modal={false}
        side="top"
        align="start"
        aria-label={t('Account menu')}
        className="om-account-menu om-selection-panel om-menu-panel"
        trigger={
          <Button
            ref={avatar}
            variant="plain"
            type="button"
            className={showGuestAvatar ? "om-nav-item om-account-trigger om-app-sidebar-guest-btn" : "om-nav-item om-account-trigger om-app-sidebar-account-btn"}
            aria-current={settings === 'account' || settings === 'subscription' ? 'page' : undefined}
            aria-label={t('Account menu')}
            onPointerEnter={() => preloadWorkspacePage('settings')}
            onFocus={() => preloadWorkspacePage('settings')}
          >
            <span className="om-avatar" aria-hidden="true" data-round={signedIn || silentSignInPending || undefined}>
              {avatarGlyph}
            </span>
            {!showGuestAvatar && <span className="om-app-sidebar-account-copy">
              <strong data-clarity-mask="true">{userName}</strong>
              {planText && <small>{planText}</small>}
            </span>}
            {!showGuestAvatar && <RemixIcon name="more-2-line" size={14} className="om-app-sidebar-account-chevron" />}
          </Button>
        }
      >
        {menuBody}
      </Menu>
    </>);
  }

  // Not signed in: the avatar becomes the sign-in call to action. While the account loads the avatar stays, so it never flashes.
  if (trackingPage && account && account.state !== 'signed-in' && !silentSignInPending) return <StartEntry account={account} trackingPage={trackingPage} openAccount={() => openSettings('account')} />;
  return <>
    <StudioToastViewport {...toast} />
    <Menu
      actionsRef={menu}
      openOnHover={signedIn}
      hoverDelay={110}
      closeDelay={180}
      modal={false}
      side="bottom"
      align="end"
      aria-label={t('Account menu')}
      className="om-account-menu om-selection-panel om-menu-panel"
      trigger={
        <Button
          ref={avatar}
          variant="plain"
          type="button"
          className="om-nav-item om-account-trigger"
          data-low={balanceStatus?.low ? 'true' : undefined}
          aria-current={settings === 'account' || settings === 'subscription' ? 'page' : undefined}
          aria-label={t('Account menu')}
          onPointerEnter={() => preloadWorkspacePage('settings')}
          onFocus={() => preloadWorkspacePage('settings')}
        >
          <span className="om-avatar" aria-hidden="true" data-round={signedIn || silentSignInPending || undefined}>{avatarGlyph}</span>
        </Button>
      }
    >
      {menuBody}
    </Menu>
  </>;
}
