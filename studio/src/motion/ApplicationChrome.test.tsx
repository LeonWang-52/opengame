// @vitest-environment happy-dom
import React, { act } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { renderPublicBaseMeta, resetPublicBaseCache } from '../../../shared/public-base';
import { cleanupMounted, mountHost, trackedRoot } from '../components/ui/mountHost.testHelpers';
import { ensureLocaleNamespaces, I18nProvider, LOCALE_STORAGE_KEY, translate, type Locale } from '../i18n/I18n';
import { safeSessionStorage } from '../utils/safeStorage';
import { readStudioUiPreferences } from '../utils/studioUiPreferences';
import { ApplicationAccountMenu } from './ApplicationChrome';
import { getHostedAccountState, resetAccountSummaryCacheForTest } from './AccountSettings';
import { BLACK_FRIDAY_ENDS_AT, BLACK_FRIDAY_STARTS_AT } from './campaignAttribution';
import { SettingsCenter } from './SettingsCenter';
import { resetMotionTrackingForTests } from './tracking';
import { getBrowserTrackingDeviceId } from './trackingDeviceId';
import { SOURCE_UPDATE_COMMAND, SourceUpdateNotice } from './SourceUpdateNotice';
import { gatewayRequest } from './gatewayClient';
import { reportYearEndClick, reportYearEndView, reportYearEndViewV2 } from './yearEndTracking';
import { trackV2ElementClicked, trackV2ElementViewedWithEntryId } from './trackingV2';
import { consumeExternalCheckoutPending } from './entitlementModalBus';
import { setCachedCloudDisklessMode } from '../utils/cloudRuntime';

const accountHook = vi.hoisted(() => ({
  account: null as Record<string, unknown> | null,
  syncIdentity: vi.fn(),
  resetIdentity: vi.fn(),
  refresh: vi.fn(async () => {}),
  tracertEnabled: false,
}));
vi.mock('./WorkspaceFrame', () => ({ useWorkspaceChrome: () => ({ openHome: vi.fn(), openLibrary: vi.fn(), switchingDisabled: false, navigationCollapsed: false }) }));
// Keep the real module surface so header sign-out exercises the real signOutHostedAccount path,
// while the summary hook stays test-controlled.
vi.mock('./AccountSettings', async importOriginal => ({
  ...await importOriginal<typeof import('./AccountSettings')>(),
  useAccountSummary: () => ({ account: accountHook.account, refresh: accountHook.refresh }),
  AccountSettings: () => null,
  buildLoginUrl: () => '/auth/login',
}));
vi.mock('./tracertClient', () => ({
  captureTracertEvent: vi.fn(),
  configureTracert: vi.fn(),
  flushTracert: vi.fn(async () => {}),
  getTracertStatus: () => ({ configured: false, enabled: accountHook.tracertEnabled, loaded: false, pendingOps: 0 }),
  isTracertEnabled: () => accountHook.tracertEnabled,
  resetTracertForTests: vi.fn(),
  setTracertEnabled: vi.fn(),
  setTracertIdentityResetListener: vi.fn(),
  syncTracertIdentity: accountHook.syncIdentity,
  resetTracertIdentity: accountHook.resetIdentity,
}));
vi.mock('./ModelSwitcher', () => ({ ModelSwitcher: () => null }));
vi.mock('./GitHubLink', () => ({ GitHubLink: () => null }));
vi.mock('./gatewayClient', () => ({ gatewayRequest: vi.fn(async () => ({ version: 'test' })) }));
const checkoutMock = vi.hoisted(() => ({ mark: vi.fn(), hook: vi.fn() }));
vi.mock('./entitlementAttribution', async importOriginal => ({
  ...(await importOriginal<typeof import('./entitlementAttribution')>()),
  useCheckoutReturnRefresh: (...args: unknown[]) => { checkoutMock.hook(...args); return checkoutMock.mark; },
}));
// Year-End and v2 reporters keep their real behaviour; the spies only read what was reported.
vi.mock('./yearEndTracking', async importOriginal => {
  const actual = await importOriginal<typeof import('./yearEndTracking')>();
  return { ...actual, reportYearEndView: vi.fn(actual.reportYearEndView), reportYearEndClick: vi.fn(actual.reportYearEndClick), reportYearEndViewV2: vi.fn(actual.reportYearEndViewV2) };
});
vi.mock('./trackingV2', async importOriginal => {
  const actual = await importOriginal<typeof import('./trackingV2')>();
  return {
    ...actual,
    isTrackingV2Active: vi.fn(() => true),
    trackV2ElementViewedWithEntryId: vi.fn((props: { entry_id?: string }) => ({ status: 'queued' as const, entryId: props.entry_id })),
    trackV2ElementClicked: vi.fn(actual.trackV2ElementClicked),
  };
});

beforeEach(() => {
  accountHook.account = null;
  accountHook.tracertEnabled = false;
  accountHook.syncIdentity.mockClear();
  accountHook.resetIdentity.mockClear();
  accountHook.refresh.mockClear();
  resetAccountSummaryCacheForTest();
  localStorage.clear();
  sessionStorage.clear();
  delete window.google;
  resetMotionTrackingForTests();
  vi.mocked(gatewayRequest).mockReset();
  vi.mocked(gatewayRequest).mockImplementation(async () => ({ version: 'test' }));
  history.replaceState(null, '', '/');
});
afterEach(() => {
  cleanupMounted();
  accountHook.account = null;
  document.querySelector('meta[name="od-public-base"]')?.remove();
  resetPublicBaseCache();
  delete document.documentElement.dataset.theme;
  delete document.documentElement.dataset.themePreference;
  delete window.google;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
const click = async (element: Element | null) => { expect(element).not.toBeNull(); act(() => (element as HTMLElement).click()); await settle(); };

it('refreshes billing on sign-in and return, not on each SPA route change', async () => {
  accountHook.account = { state: 'signed-in' };
  const container = document.createElement('div');
  document.body.append(container);
  const root = trackedRoot(container);
  const openSettings = () => {};
  const render = (trackingPage: 'explore' | 'studio') => {
    act(() => root.render(<I18nProvider initialLocale="en"><ApplicationAccountMenu settings={null} openSettings={openSettings} trackingPage={trackingPage} /></I18nProvider>));
  };
  render('explore');
  expect(accountHook.refresh.mock.calls).toEqual([[true, true]]);
  render('studio');
  expect(accountHook.refresh.mock.calls).toEqual([[true, true]]);
  await act(async () => {
    window.dispatchEvent(new Event('focus'));
    document.dispatchEvent(new Event('visibilitychange'));
  });
  // Both events request the automatic coalescing path, not an explicit read.
  expect(accountHook.refresh.mock.calls).toEqual([[true, true], [true, true], [true, true]]);
});

it('switches the shared locale from the account submenu and keeps settings in sync', async () => {
  mountHost(<I18nProvider initialLocale="en"><ApplicationAccountMenu settings="general" openSettings={() => {}} /><SettingsCenter section="general" onSection={() => {}} openConnections={() => {}} /></I18nProvider>);
  await click(document.querySelector('[aria-label="Account menu"]'));
  const language = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent?.includes('Language'))!;
  act(() => { language.focus(); language.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })); });
  await settle();
  expect(document.querySelector('[role="menu"][aria-label="Language"]')).not.toBeNull();
  await click([...document.querySelectorAll('[role="menuitemradio"]')].find(item => item.textContent === '简体中文')!);
  expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('zh-CN');
  expect(document.documentElement.lang).toBe('zh-CN');
  expect(document.querySelector('.om-preference-control')?.textContent).toContain('简体中文');
  expect(document.querySelector('.om-settings-main')?.getAttribute('aria-label')).toBe('通用');
  await click(document.querySelector('[aria-label="账户菜单"]'));
  const translatedLanguage = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent?.includes('语言'))!;
  await click(translatedLanguage);
  expect(document.querySelector('[role="menuitemradio"][aria-checked="true"]')?.textContent).toBe('简体中文');
});

it('uses the same support destinations in the account menu and settings resources with standalone fallbacks', async () => {
  mountHost(<I18nProvider initialLocale="en"><ApplicationAccountMenu settings="help" openSettings={() => {}} /><SettingsCenter section="help" onSection={() => {}} openConnections={() => {}} /></I18nProvider>);
  await settle();
  await click(document.querySelector('[aria-label="Account menu"]'));
  for (const [label, href] of [["What's new", 'https://open-design.ai/updates/'], ['Feedback', 'https://github.com/nexu-io/openmotion/issues/new/choose']]) {
    const links = [...document.querySelectorAll<HTMLAnchorElement>('a')].filter(link => link.textContent === label);
    expect(links).toHaveLength(2);
    expect(links.every(link => link.href === href && link.target === '_blank' && link.rel.includes('noopener'))).toBe(true);
    expect(links.some(link => link.getAttribute('role') === 'menuitem')).toBe(true);
    expect(links.some(link => link.closest('.om-settings-main'))).toBe(true);
  }
  const helpLink = [...document.querySelectorAll<HTMLAnchorElement>('.om-account-menu a[role="menuitem"]')].find(link => link.textContent === 'Help');
  expect(helpLink?.href).toBe('https://open-design.ai/help/');
});

it.each([
  ['header', 'en', '/updates/', '/help/'],
  ['sidebar', 'en', '/updates/', '/help/'],
  ['header', 'zh-CN', '/zh/updates/', '/zh/help/'],
  ['sidebar', 'zh-CN', '/zh/updates/', '/zh/help/'],
  ['header', 'ja', '/ja/updates/', '/ja/help/'],
  ['sidebar', 'pt-BR', '/pt-br/updates/', '/pt-br/help/'],
] as const)(
  'routes %s account menu What\'s new and Help to same-origin merged-site paths for %s (OPEND-8210)',
  async (variant, locale, updatesPath, helpPath) => {
    await ensureLocaleNamespaces(locale as Locale, ['core']);
    const mergedOrigin = 'https://merged.example.test';
    document.head.insertAdjacentHTML('beforeend', renderPublicBaseMeta({
      origin: mergedOrigin,
      pagePrefix: '/studio',
      apiPrefix: '/studio/_api/site',
      authPrefix: '/studio/_api/game',
      assetPrefix: '/studio-assets/game/build',
    }));
    resetPublicBaseCache();
    accountHook.account = {
      state: 'signed-in',
      authMode: 'oidc',
      user: { name: 'Ada', email: 'ada@example.test' },
    };
    mountHost(
      <I18nProvider initialLocale={locale as Locale}>
        <ApplicationAccountMenu variant={variant} settings={null} openSettings={() => {}} />
      </I18nProvider>,
    );
    await settle();
    await click(document.querySelector('.om-account-trigger'));
    const menuLinks = [...document.querySelectorAll<HTMLAnchorElement>('.om-account-menu a[role="menuitem"]')];
    const updatesLabel = translate(locale as Locale, "What's new");
    const helpLabel = translate(locale as Locale, 'Help');
    const updatesLink = menuLinks.find(link => link.textContent === updatesLabel);
    const helpLink = menuLinks.find(link => link.textContent === helpLabel);
    expect(updatesLink?.href).toBe(`${mergedOrigin}${updatesPath}`);
    expect(updatesLink?.target).toBe('_blank');
    expect(updatesLink?.rel).toContain('noopener');
    expect(helpLink?.href).toBe(`${mergedOrigin}${helpPath}`);
    expect(helpLink?.target).toBe('_blank');
    expect(helpLink?.rel).toContain('noopener');
    expect(menuLinks.some(link => link.href.includes('github.com/nexu-io/openmotion/releases'))).toBe(false);
  },
);

it('switches the theme from the appearance submenu without navigating to settings', async () => {
  const openSettings = vi.fn();
  mountHost(<I18nProvider initialLocale="en"><ApplicationAccountMenu settings={null} openSettings={openSettings} /></I18nProvider>);
  const avatar = document.querySelector('[aria-label="Account menu"]');
  const appearance = () => document.querySelector<HTMLElement>('.om-account-menu [role="menuitem"][aria-haspopup="menu"] .om-menu-label')!
    .closest<HTMLElement>('[role="menuitem"]')!;
  const submenu = () => document.querySelector('[role="menu"][aria-label="Appearance"]');
  const light = () => [...submenu()!.querySelectorAll('[role="menuitemradio"]')].find(item => item.textContent === 'Light')!;

  await click(avatar);
  expect(appearance().textContent).toBe('AppearanceDark');
  act(() => {
    appearance().focus();
    appearance().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  });
  await settle();
  expect(submenu()?.querySelector('[aria-checked="true"]')?.textContent).toBe('Dark');
  expect([...submenu()!.querySelectorAll('[role="menuitemradio"]')].map(item => item.textContent)).toEqual(['Light', 'Dark', 'System']);
  await click(light());

  expect(openSettings).not.toHaveBeenCalled();
  expect(document.documentElement.dataset.theme).toBe('paper');
  expect(readStudioUiPreferences().theme).toBe('light');
  await click(avatar);
  expect(appearance().textContent).toBe('AppearanceLight');
  await click(appearance());
  expect(light().getAttribute('aria-checked')).toBe('true');
});

it('checks response.ok before suppressing One Tap and broadcasting sign-out from the header menu', async () => {
  accountHook.account = {
    state: 'signed-in',
    authMode: 'oidc',
    userId: 'om_u1',
    appUserId: 'usr_app_1',
    user: { name: 'Ada', email: 'ada@example.test' },
    consoleUrl: 'https://open-design.ai/cloud',
  };
  const disableAutoSelect = vi.fn();
  window.google = {
    accounts: {
      id: {
        initialize: vi.fn(),
        prompt: vi.fn(),
        disableAutoSelect,
        cancel: vi.fn(),
      },
    },
  };
  const openSettings = vi.fn();
  const accountChanged = vi.fn();
  window.addEventListener('motion:account-changed', accountChanged);

  try {
    // 1. Failed logout (HTTP 500) must NOT suppress One Tap or dispatch motion:account-changed
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'failed' }), { status: 500 })));
    mountHost(<I18nProvider initialLocale="en"><ApplicationAccountMenu settings={null} openSettings={openSettings} /></I18nProvider>);
    await click(document.querySelector('[aria-label="Account menu"]'));
    const signOutFailed = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent?.includes('Sign out'))!;
    await click(signOutFailed);
    expect(sessionStorage.getItem('od_onetap_suppressed_once')).toBeNull();
    expect(disableAutoSelect).not.toHaveBeenCalled();
    expect(accountChanged).not.toHaveBeenCalled();
    expect(getHostedAccountState()).toBeNull();
    expect(openSettings).toHaveBeenCalledWith('account');

    // 2. Confirmed logout (HTTP 200) writes od_onetap_suppressed_once, disables auto-select, and dispatches motion:account-changed
    openSettings.mockClear();
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: true }, { status: 200 })));
    await click(document.querySelector('[aria-label="Account menu"]'));
    const signOutOk = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent?.includes('Sign out'))!;
    await click(signOutOk);
    expect(sessionStorage.getItem('od_onetap_suppressed_once')).toBe('1');
    expect(disableAutoSelect).toHaveBeenCalledTimes(1);
    // The full confirmed sign-out chain runs once: hosted account cleared, then the
    // single motion:account-changed broadcast that downstream stores listen to.
    expect(getHostedAccountState()).toBe('signed-out');
    expect(accountChanged).toHaveBeenCalledTimes(1);
    expect(openSettings).not.toHaveBeenCalled();
  } finally {
    window.removeEventListener('motion:account-changed', accountChanged);
  }
});

it('binds the sign-out click to the displayed account when the cookie has switched owners', async () => {
  accountHook.account = { state: 'signed-in', authMode: 'oidc', userId: 'local-a', appUserId: 'app+a', user: { name: 'A' } };
  const logout = vi.fn(async () => Response.json({ code: 'ACCOUNT_MISMATCH' }, { status: 409 }));
  vi.stubGlobal('fetch', logout);
  vi.mocked(gatewayRequest).mockResolvedValue({ authenticated: true, user: { id: 'local-b', appUserId: 'app-b' } });
  const openSettings = vi.fn();
  mountHost(<I18nProvider initialLocale="en"><ApplicationAccountMenu settings={null} openSettings={openSettings} /></I18nProvider>);
  await click(document.querySelector('[aria-label="Account menu"]'));
  await click([...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent?.includes('Sign out'))!);
  expect(logout).toHaveBeenCalledExactlyOnceWith('/auth/logout', {
    method: 'POST', credentials: 'same-origin', headers: { 'x-expected-app-user-id': 'app%2Ba' },
  });
  expect(gatewayRequest).toHaveBeenCalledWith('account/summary');
  expect(accountHook.resetIdentity).not.toHaveBeenCalled();
  expect(safeSessionStorage()!.getItem('od_onetap_suppressed_once')).toBeNull();
  expect(openSettings).not.toHaveBeenCalled();
});

it('syncs canonical appUserId and externalWorkspaceId to tracking and resets identity on sign-out', async () => {
  accountHook.account = {
    state: 'signed-in',
    userId: 'local-uuid-1',
    appUserId: 'amr-app-user-42',
    authMode: 'oidc',
    plan: 'plus',
    billingUnavailable: false,
    user: { name: 'Ada', email: 'ada@example.test' },
    activeWorkspace: {
      id: 'local-ws-1',
      slug: 'personal',
      name: 'Personal',
      role: 'owner',
      externalWorkspaceId: 'amr-ws-99',
    },
  };
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 })));

  mountHost(<I18nProvider initialLocale="en"><ApplicationAccountMenu settings={null} openSettings={() => {}} /></I18nProvider>);
  await settle();

  expect(accountHook.syncIdentity).toHaveBeenCalledWith({
    signedIn: true,
    userId: 'amr-app-user-42',
    workspaceId: 'amr-ws-99',
    workspaceRole: 'owner',
    planTier: 'plus',
  });

  await click(document.querySelector('[aria-label="Account menu"]'));
  const signOutItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent?.includes('Sign out'))!;
  await click(signOutItem);

  expect(accountHook.resetIdentity).toHaveBeenCalledTimes(1);
  vi.unstubAllGlobals();
});

it('rotates browser tracking device_id through ApplicationAccountMenu when a PostHog-only session expires', async () => {
  accountHook.tracertEnabled = false;
  const initialDeviceId = getBrowserTrackingDeviceId();
  accountHook.account = {
    state: 'signed-in',
    userId: 'local-uuid-2',
    appUserId: 'amr-app-user-expired',
    authMode: 'oidc',
    plan: 'plus',
    billingUnavailable: false,
    user: { name: 'Ada', email: 'ada@example.test' },
    activeWorkspace: {
      id: 'local-ws-2',
      slug: 'personal',
      name: 'Personal',
      role: 'owner',
      externalWorkspaceId: 'amr-ws-expired',
    },
  };

  const host = document.createElement('div');
  document.body.append(host);
  const root = trackedRoot(host);
  act(() => {
    root.render(
      <I18nProvider initialLocale="en">
        <ApplicationAccountMenu settings={null} openSettings={() => {}} />
      </I18nProvider>,
    );
  });
  await settle();
  expect(getBrowserTrackingDeviceId()).toBe(initialDeviceId);

  // Session expires without clicking Sign out (account transitions to signed-out).
  accountHook.account = {
    state: 'signed-out',
    authMode: 'oidc',
    activeWorkspace: null,
  };
  act(() => {
    root.render(
      <I18nProvider initialLocale="en">
        <ApplicationAccountMenu settings={null} openSettings={() => {}} />
      </I18nProvider>,
    );
  });
  await settle();
  host.remove();

  const rotatedDeviceId = getBrowserTrackingDeviceId();
  expect(rotatedDeviceId).toBeTruthy();
  expect(rotatedDeviceId).not.toBe(initialDeviceId);
});

it('shows SourceUpdateNotice when /api/update/status reports an update, applies it, copies command, and dismisses per commit', async () => {
  const onNotify = vi.fn();
  const writeText = vi.fn(async () => {});
  const originalClipboard = navigator.clipboard;
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });

  vi.mocked(gatewayRequest).mockImplementation(async (path: string, method?: string) => {
    if (path === 'update/status?automatic=1') {
      return {
        status: 'update_available',
        checked: true,
        updateAvailable: true,
        currentCommit: '1111111abcdef',
        remoteCommit: '2222222fedcba',
      };
    }
    if (path === 'update/apply' && method === 'POST') {
      return {
        status: 'updated',
        updated: true,
        restartRequired: true,
        previousCommit: '1111111abcdef',
        currentCommit: '2222222fedcba',
      };
    }
    return { version: 'test' };
  });

  try {
    mountHost(
      <I18nProvider initialLocale="en">
        <SourceUpdateNotice onNotify={onNotify} />
      </I18nProvider>,
    );
    await settle();

    expect(gatewayRequest).toHaveBeenCalledWith('update/status?automatic=1');
    const notice = document.querySelector<HTMLElement>('.om-header-update-notice');
    expect(notice).not.toBeNull();
    expect(notice?.textContent).toContain('Update available');
    // Registered ri-arrow-up-line glyph (must not fall back to ri-question-line)
    expect(notice?.querySelector('.om-header-update-icon path')?.getAttribute('d')).toContain('M13.0001 7.82843V20');

    // Copy update command button copies `npm run update`
    await click(notice!.querySelector('button[aria-label="Copy update command"]'));
    expect(writeText).toHaveBeenCalledWith(SOURCE_UPDATE_COMMAND);
    expect(onNotify).toHaveBeenCalledWith(`Copied update command: ${SOURCE_UPDATE_COMMAND}`, 'info');

    // Click Update -> calls POST update/apply and transitions to Restart to apply
    await click(notice!.querySelector('button.om-header-update-action'));
    expect(gatewayRequest).toHaveBeenCalledWith('update/apply', 'POST');
    expect(notice?.getAttribute('data-phase')).toBe('applied');
    expect(notice?.textContent).toContain('Restart to apply');
    expect(onNotify).toHaveBeenCalledTimes(1);

    // Dismissing stores remoteCommit in sessionStorage so remount stays quiet for the same commit
    await click(notice!.querySelector('button[aria-label="Dismiss"]'));
    expect(document.querySelector('.om-header-update-notice')).toBeNull();

    cleanupMounted();
    mountHost(
      <I18nProvider initialLocale="en">
        <SourceUpdateNotice onNotify={onNotify} />
      </I18nProvider>,
    );
    await settle();
    expect(document.querySelector('.om-header-update-notice')).toBeNull();
  } finally {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: originalClipboard,
    });
  }
});

it('keeps SourceUpdateNotice hidden when local checkout is already up to date or auto-update is disabled', async () => {
  vi.mocked(gatewayRequest).mockImplementation(async (path: string) => {
    if (path === 'update/status?automatic=1') {
      return { status: 'up_to_date', checked: true, updateAvailable: false };
    }
    return { version: 'test' };
  });

  mountHost(
    <I18nProvider initialLocale="en">
      <SourceUpdateNotice />
    </I18nProvider>,
  );
  await settle();
  expect(document.querySelector('.om-header-update-notice')).toBeNull();

  cleanupMounted();
  vi.mocked(gatewayRequest).mockImplementation(async (path: string) => {
    if (path === 'update/status?automatic=1') {
      return { status: 'disabled', checked: false, updateAvailable: false, reason: 'disabled_by_env' };
    }
    return { version: 'test' };
  });
  mountHost(
    <I18nProvider initialLocale="en">
      <SourceUpdateNotice />
    </I18nProvider>,
  );
  await settle();
  expect(document.querySelector('.om-header-update-notice')).toBeNull();
});

it('re-shows SourceUpdateNotice on a new session when skipped_ttl reports differing cached commits, and stays hidden when commits match', async () => {
  vi.mocked(gatewayRequest).mockImplementation(async (path: string) => {
    if (path === 'update/status?automatic=1') {
      return {
        status: 'skipped_ttl',
        checked: false,
        updateAvailable: false,
        currentCommit: 'aaaa111',
        remoteCommit: 'bbbb222',
      };
    }
    return { version: 'test' };
  });

  mountHost(
    <I18nProvider initialLocale="en">
      <SourceUpdateNotice />
    </I18nProvider>,
  );
  await settle();
  expect(document.querySelector('.om-header-update-notice')?.textContent).toContain('Update available');

  // Matching cached commits under skipped_ttl remain hidden.
  cleanupMounted();
  vi.mocked(gatewayRequest).mockImplementation(async (path: string) => {
    if (path === 'update/status?automatic=1') {
      return {
        status: 'skipped_ttl',
        checked: false,
        updateAvailable: false,
        currentCommit: 'bbbb222',
        remoteCommit: 'bbbb222',
      };
    }
    return { version: 'test' };
  });
  mountHost(
    <I18nProvider initialLocale="en">
      <SourceUpdateNotice />
    </I18nProvider>,
  );
  await settle();
  expect(document.querySelector('.om-header-update-notice')).toBeNull();
});

it('shows Restart to apply when background update already updated disk HEAD, and shows busy toast on deferred_busy apply', async () => {
  const onNotify = vi.fn();
  vi.mocked(gatewayRequest).mockImplementation(async (path: string, method?: string) => {
    if (path === 'update/status?automatic=1') {
      return {
        status: 'up_to_date',
        checked: false,
        updateAvailable: false,
        restartRequired: true,
        runningCommit: '1111111aaaa',
        currentCommit: '2222222bbbb',
      };
    }
    return { version: 'test' };
  });

  mountHost(
    <I18nProvider initialLocale="en">
      <SourceUpdateNotice onNotify={onNotify} />
    </I18nProvider>,
  );
  await settle();
  const restartNotice = document.querySelector<HTMLElement>('.om-header-update-notice');
  expect(restartNotice).not.toBeNull();
  expect(restartNotice?.getAttribute('data-phase')).toBe('applied');
  expect(restartNotice?.textContent).toContain('Restart to apply');
  expect(restartNotice?.querySelector('button.om-header-update-action')).toBeNull();

  // Clicking Update while active work is running notifies cleanly with deferred_busy message
  cleanupMounted();
  vi.mocked(gatewayRequest).mockImplementation(async (path: string, method?: string) => {
    if (path === 'update/status?automatic=1') {
      return {
        status: 'update_available',
        checked: true,
        updateAvailable: true,
        currentCommit: '1111111aaaa',
        remoteCommit: '3333333cccc',
      };
    }
    if (path === 'update/apply' && method === 'POST') {
      return { status: 'deferred_busy', updated: false, restartRequired: false };
    }
    return { version: 'test' };
  });
  mountHost(
    <I18nProvider initialLocale="en">
      <SourceUpdateNotice onNotify={onNotify} />
    </I18nProvider>,
  );
  await settle();
  await click(document.querySelector('button.om-header-update-action'));
  expect(onNotify).toHaveBeenCalledWith(
    'An active task is still running. Wait for it to finish, then try updating again.',
    'info',
  );
  expect(document.querySelector<HTMLElement>('.om-header-update-notice')?.getAttribute('data-phase')).toBe('idle');
});

it('polls while a background source update is applying and transitions to restartRequired', async () => {
  vi.useFakeTimers();
  try {
    let calls = 0;
    const paths: string[] = [];
    vi.mocked(gatewayRequest).mockImplementation(async (path: string) => {
      if (path.startsWith('update/status?automatic=1')) {
        paths.push(path);
        calls += 1;
        if (calls === 1) {
          return {
            status: 'update_available',
            checked: true,
            updateAvailable: true,
            updating: true,
            currentCommit: '1111111aaaa',
            remoteCommit: '4444444dddd',
          };
        }
        return {
          status: 'up_to_date',
          checked: false,
          updateAvailable: false,
          updating: false,
          restartRequired: true,
          runningCommit: '1111111aaaa',
          currentCommit: '4444444dddd',
        };
      }
      return { version: 'test' };
    });

    mountHost(
      <I18nProvider initialLocale="en">
        <SourceUpdateNotice />
      </I18nProvider>,
    );
    await act(async () => { await Promise.resolve(); });
    expect(document.querySelector<HTMLElement>('.om-header-update-notice')?.getAttribute('data-phase')).toBe('applying');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_100);
    });
    const notice = document.querySelector<HTMLElement>('.om-header-update-notice');
    expect(notice?.getAttribute('data-phase')).toBe('applied');
    expect(notice?.textContent).toContain('Restart to apply');
    expect(calls).toBe(2);
    expect(paths).toEqual(['update/status?automatic=1', 'update/status?automatic=1&poll=1']);

    // Observes a background update scheduled by the initial status check even when updating starts false
    cleanupMounted();
    let observedCalls = 0;
    vi.mocked(gatewayRequest).mockImplementation(async (path: string) => {
      if (path.startsWith('update/status?automatic=1')) {
        observedCalls += 1;
        if (observedCalls === 1) {
          return {
            status: 'update_available',
            checked: true,
            updateAvailable: true,
            currentCommit: '1111111aaaa',
            remoteCommit: '6666666ffff',
          };
        }
        if (observedCalls === 2) {
          return {
            status: 'skipped_ttl',
            checked: false,
            updateAvailable: false,
            pendingApply: true,
            updating: true,
            currentCommit: '1111111aaaa',
            remoteCommit: '6666666ffff',
          };
        }
        return {
          status: 'up_to_date',
          checked: false,
          updateAvailable: false,
          updating: false,
          restartRequired: true,
          runningCommit: '1111111aaaa',
          currentCommit: '6666666ffff',
        };
      }
      return { version: 'test' };
    });
    mountHost(
      <I18nProvider initialLocale="en">
        <SourceUpdateNotice />
      </I18nProvider>,
    );
    await act(async () => { await Promise.resolve(); });
    expect(document.querySelector<HTMLElement>('.om-header-update-notice')?.getAttribute('data-phase')).toBe('idle');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_100);
    });
    expect(document.querySelector<HTMLElement>('.om-header-update-notice')?.getAttribute('data-phase')).toBe('applying');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_100);
    });
    const observedNotice = document.querySelector<HTMLElement>('.om-header-update-notice');
    expect(observedNotice?.getAttribute('data-phase')).toBe('applied');
    expect(observedNotice?.textContent).toContain('Restart to apply');
    expect(observedCalls).toBe(3);

    // Continues polling past 3 minutes (with 10s backoff) and recovers cleanly to idle when 10m budget expires
    cleanupMounted();
    let longCalls = 0;
    vi.mocked(gatewayRequest).mockImplementation(async (path: string) => {
      if (path.startsWith('update/status?automatic=1')) {
        longCalls += 1;
        return {
          status: 'update_available',
          checked: true,
          updateAvailable: true,
          updating: true,
          currentCommit: '1111111aaaa',
          remoteCommit: '5555555eeee',
        };
      }
      return { version: 'test' };
    });
    mountHost(
      <I18nProvider initialLocale="en">
        <SourceUpdateNotice />
      </I18nProvider>,
    );
    await act(async () => { await Promise.resolve(); });
    expect(document.querySelector<HTMLElement>('.om-header-update-notice')?.getAttribute('data-phase')).toBe('applying');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4 * 60_000);
    });
    expect(document.querySelector<HTMLElement>('.om-header-update-notice')?.getAttribute('data-phase')).toBe('applying');
    expect(longCalls).toBeGreaterThan(36);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(7 * 60_000);
    });
    expect(document.querySelector<HTMLElement>('.om-header-update-notice')?.getAttribute('data-phase')).toBe('idle');
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  ['free', 'Free plan', true],
  ['plus', 'Plus plan', true],
  ['max', 'Max plan', false],
  ['go_max', 'Go_max plan', false],
  ['go max', 'Go max plan', false],
  ['go_plus', 'Go_plus plan', true],
])('keeps the header avatar bare on the %s plan and offers an upgrade in the menu only below the top plan outside campaign', async (plan, label, upgrade) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(BLACK_FRIDAY_ENDS_AT + 60_000);
  try {
    accountHook.account = { state: 'signed-in', plan, user: { name: 'hui' } };
    const openSettings = vi.fn();
    mountHost(<I18nProvider initialLocale="en"><ApplicationAccountMenu settings={null} openSettings={openSettings} /></I18nProvider>);
    await settle();
    expect(document.querySelector('.om-account-trigger')?.textContent).toBe('h');
    await click(document.querySelector('[aria-label="Account menu"]'));
    expect(document.querySelector('[role="menu"]')?.textContent).toContain(label);
    const item = document.querySelector('.om-account-upgrade');
    expect(item !== null).toBe(upgrade);
    if (item) {
      vi.mocked(gatewayRequest).mockResolvedValueOnce({ opened: true } as never);
      await click(item);
      expect(gatewayRequest).toHaveBeenCalledWith(
        'settings/account/subscription',
        'POST',
        expect.objectContaining({ hookId: 'header_pricing', studioId: 'account_menu', billing: 'plan' }),
      );
      expect(openSettings).not.toHaveBeenCalled();
    }
  } finally {
    vi.useRealTimers();
  }
});

it('renders the Year-End campaign row in the account menu during campaign, upgrades low-quota copy, and suppresses for Ultra', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(BLACK_FRIDAY_STARTS_AT + 60_000);
  try {
    accountHook.account = { state: 'signed-in', plan: 'free', balance: '15.00', quota: { remainingPercent: 75 }, user: { name: 'hui' } };
    mountHost(<I18nProvider initialLocale="en"><ApplicationAccountMenu settings={null} openSettings={() => {}} /></I18nProvider>);
    await settle();
    await click(document.querySelector('[aria-label="Account menu"]'));
    const menu = document.querySelector('[role="menu"]')!;
    const normalRow = menu.querySelector<HTMLAnchorElement>('[data-testid="account-yearend-offer"]');
    expect(normalRow).not.toBeNull();
    expect(normalRow!.textContent).toContain('Year-End · Up to 60% Off');
    expect(normalRow!.getAttribute('data-low-quota')).toBeNull();
    expect(menu.querySelector('.om-account-upgrade')).toBeNull();

    cleanupMounted();
    accountHook.account = { state: 'signed-in', plan: 'plus', balance: '3.00', quota: { remainingPercent: 15 }, user: { name: 'hui' } };
    mountHost(<I18nProvider initialLocale="en"><ApplicationAccountMenu settings={null} openSettings={() => {}} /></I18nProvider>);
    await settle();
    await click(document.querySelector('[aria-label="Account menu"]'));
    const lowMenu = document.querySelector('[role="menu"]')!;
    const lowRow = lowMenu.querySelector<HTMLAnchorElement>('[data-testid="account-yearend-offer"]');
    expect(lowRow).not.toBeNull();
    expect(lowRow!.getAttribute('data-low-quota')).toBe('true');
    expect(lowRow!.getAttribute('data-target-plan')).toBe('pro');
    expect(lowRow!.textContent).toContain('Quota running low · Upgrade to Pro');
    expect(lowMenu.querySelector('[data-low="true"]')).not.toBeNull();

    cleanupMounted();
    accountHook.account = { state: 'signed-in', plan: 'ultra', balance: '500.00', quota: { remainingPercent: 100 }, user: { name: 'hui' } };
    mountHost(<I18nProvider initialLocale="en"><ApplicationAccountMenu settings={null} openSettings={() => {}} /></I18nProvider>);
    await settle();
    await click(document.querySelector('[aria-label="Account menu"]'));
    const ultraMenu = document.querySelector('[role="menu"]')!;
    expect(ultraMenu.querySelector('a[href*="pricing"]')).toBeNull();
    expect(ultraMenu.querySelector('.om-account-upgrade')).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it('offers no upgrade while billing is unavailable', async () => {
  accountHook.account = { state: 'signed-in', plan: 'free', billingUnavailable: true, user: { name: 'hui' } };
  mountHost(<I18nProvider initialLocale="en"><ApplicationAccountMenu settings={null} openSettings={() => {}} /></I18nProvider>);
  await settle();
  await click(document.querySelector('[aria-label="Account menu"]'));
  expect(document.querySelector('.om-account-upgrade')).toBeNull();
  expect(document.querySelector('[role="menu"] a[href*="pricing"]')).toBeNull();
});

it('reports the E26 low-balance account menu exposure and click (v1 and v2) with one entry, canonical placementId, and arms the checkout return in the chrome', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(BLACK_FRIDAY_STARTS_AT + 60_000);
  try {
    checkoutMock.mark.mockClear();
    checkoutMock.hook.mockClear();
    vi.mocked(reportYearEndView).mockClear();
    vi.mocked(reportYearEndViewV2).mockClear();
    vi.mocked(reportYearEndClick).mockClear();
    vi.mocked(trackV2ElementViewedWithEntryId).mockClear();
    vi.mocked(trackV2ElementClicked).mockClear();
    accountHook.account = { state: 'signed-in', plan: 'free', billingInterval: 'month', balance: '15.00', quota: { remainingPercent: 15 }, user: { name: 'hui' } };
    mountHost(<I18nProvider initialLocale="en"><ApplicationAccountMenu settings={null} openSettings={() => {}} trackingPage="explore" /></I18nProvider>);
    await settle();
    expect(checkoutMock.hook).toHaveBeenLastCalledWith('explore', 'header_pricing', { modality: 'all' }, { enabled: true });
    await click(document.querySelector('[aria-label="Account menu"]'));
    expect(reportYearEndView).toHaveBeenCalledTimes(1);
    const [page, area, element, view] = vi.mocked(reportYearEndView).mock.calls[0]!;
    expect([page, area, element]).toEqual(['explore', 'account_menu', 'upgrade']);
    expect(view).toMatchObject({ touchpoint_id: 'ye_06', plan_tier: 'free', plan_billing_cycle: 'monthly', offer_variant: 'low_quota', hook_id: 'user_menu_low_balance_upgrade', campaign_id: 'year_end_2026' });
    expect(vi.mocked(trackV2ElementViewedWithEntryId).mock.calls.map(([props]) => props)).toContainEqual(expect.objectContaining({
      page: 'explore', area: 'user_menu', element: 'low_balance_upgrade', hook_id: 'insufficient_balance_gate', entry_id: view.entry_id,
    }));
    const row = document.querySelector<HTMLAnchorElement>('[data-testid="account-yearend-offer"]')!;
    expect(row.getAttribute('data-placement-id')).toBe('cloud_web__user_menu__header__all__e26_low_balance_upgrade_plus');
    row.addEventListener('click', event => event.preventDefault());
    await click(row);
    expect(checkoutMock.mark).toHaveBeenCalledExactlyOnceWith(view.entry_id);
    expect(vi.mocked(trackV2ElementClicked).mock.calls.map(([props]) => props)).toContainEqual(expect.objectContaining({
      page: 'explore', area: 'user_menu', element: 'upgrade', option_value: 'low_balance_upgrade_plus', hook_id: 'insufficient_balance_gate', nav_target: 'pricing', entry_id: view.entry_id,
    }));
    const checkoutParams = new URL(row.href).searchParams;
    expect(checkoutParams.get('od_entry_source')).toBe('user_menu_low_balance_upgrade');
    expect(checkoutParams.get('od_placement_id')).toBe('cloud_web__user_menu__header__all__e26_low_balance_upgrade_plus');
    expect(checkoutParams.get('plan')).toBe('plus');
    await vi.waitFor(() => expect(reportYearEndClick).toHaveBeenCalledTimes(1));
    expect(vi.mocked(reportYearEndClick).mock.calls[0]!.slice(0, 3)).toEqual(['explore', 'account_menu', 'open_pricing']);
    expect(vi.mocked(reportYearEndClick).mock.calls[0]![3]).toMatchObject({ touchpoint_id: 'ye_06', offer_variant: 'low_quota', entry_id: view.entry_id });
  } finally {
    vi.useRealTimers();
  }
});

it('follows the Year-End account row checkout as a hosted checkout under Cloud Web, without the local account refresh', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(BLACK_FRIDAY_STARTS_AT + 60_000);
  setCachedCloudDisklessMode(true);
  try {
    checkoutMock.mark.mockClear();
    checkoutMock.hook.mockClear();
    vi.mocked(reportYearEndView).mockClear();
    consumeExternalCheckoutPending();
    accountHook.account = { state: 'signed-in', plan: 'free', balance: '15.00', quota: { remainingPercent: 75 }, user: { name: 'hui' } };
    mountHost(<I18nProvider initialLocale="en"><ApplicationAccountMenu settings={null} openSettings={() => {}} trackingPage="explore" /></I18nProvider>);
    await settle();
    // The local listener stays off: Cloud has no settings/account refresh to read the outcome from.
    expect(checkoutMock.hook).toHaveBeenLastCalledWith('explore', 'header_pricing', { modality: 'all' }, { enabled: false });
    await click(document.querySelector('[aria-label="Account menu"]'));
    const entryId = vi.mocked(reportYearEndView).mock.calls[0]![3].entry_id;
    const row = document.querySelector<HTMLAnchorElement>('[data-testid="account-yearend-offer"]')!;
    row.addEventListener('click', event => event.preventDefault());
    await click(row);
    expect(checkoutMock.mark).not.toHaveBeenCalled();
    expect(consumeExternalCheckoutPending()).toEqual({ hookId: 'header_pricing', entryId, attribution: { studioId: 'account_menu' } });
  } finally {
    setCachedCloudDisklessMode(null);
    vi.useRealTimers();
  }
});
