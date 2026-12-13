// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n/I18n';
import { V2RouteContext } from '../../router/V2RouteContext';
import { FirstExportUpsellBar, resetFirstExportUpsellDismissal } from './FirstExportUpsellBar';

const mocks = vi.hoisted(() => ({
  account: { state: 'signed-in', plan: 'free', billingUnavailable: false } as Record<string, unknown>,
  openBalanceGate: vi.fn(),
  reportEntitlementGateView: vi.fn(),
  reportEntitlementGateClick: vi.fn(),
  isTrackingV2Protocol: vi.fn(() => true),
  trackV2ElementViewedWithEntryId: vi.fn((props: { entry_id?: string }) => ({
    status: 'queued' as const,
    entryId: props.entry_id,
  })),
  trackV2ElementClicked: vi.fn(),
}));

vi.mock('../AccountSettings', () => ({
  useAccountSummary: () => ({ account: mocks.account, refresh: vi.fn() }),
}));

vi.mock('./monetizationGateBus', () => ({
  openBalanceGate: mocks.openBalanceGate,
}));

vi.mock('../pageTracking', () => ({
  reportEntitlementGateView: mocks.reportEntitlementGateView,
  reportEntitlementGateClick: mocks.reportEntitlementGateClick,
}));

vi.mock('../trackingV2', () => ({
  getV2ActivePageContext: () => null,
  isTrackingV2Protocol: mocks.isTrackingV2Protocol,
  trackV2ElementViewedWithEntryId: mocks.trackV2ElementViewedWithEntryId,
  trackV2ElementClicked: mocks.trackV2ElementClicked,
}));

describe('FirstExportUpsellBar', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
    mocks.isTrackingV2Protocol.mockReturnValue(true);
    mocks.trackV2ElementViewedWithEntryId.mockImplementation((props: { entry_id?: string }) => ({
      status: 'queued' as const,
      entryId: props.entry_id,
    }));
    resetFirstExportUpsellDismissal();
    mocks.account = { state: 'signed-in', appUserId: 'user-a', plan: 'free', billingUnavailable: false };
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    host.remove();
  });

  it('renders for Free accounts, emits V2 exposure, and opens Plus gate on click', async () => {
    await act(async () => {
      root.render(
        <I18nProvider>
          <FirstExportUpsellBar studioId="motion" pageName="studio" />
        </I18nProvider>,
      );
    });

    const bar = host.querySelector('[data-testid="first-export-upsell-bar"]');
    expect(bar).not.toBeNull();
    expect(mocks.trackV2ElementViewedWithEntryId).toHaveBeenCalledWith(
      expect.objectContaining({
        page: 'studio',
        area: 'entitlement_gate',
        element: 'gate',
        hook_id: 'artifact_upgrade',
      }),
      { studio: 'motion', viewKey: 'first_export_upsell_bar:motion' },
    );

    const upgradeBtn = Array.from(bar!.querySelectorAll('button')).find(b => /Upgrade to Plus/i.test(b.textContent ?? ''));
    expect(upgradeBtn).toBeTruthy();
    await act(async () => { upgradeBtn!.click(); });

    expect(mocks.trackV2ElementClicked).toHaveBeenCalledWith(
      expect.objectContaining({
        page: 'studio',
        area: 'entitlement_gate',
        element: 'upgrade',
        hook_id: 'artifact_upgrade',
      }),
      { studio: 'motion' },
    );
    expect(mocks.openBalanceGate).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: 'plan_not_included',
        hookId: 'export_done_upsell',
        studioId: 'motion',
      }),
    );
  });

  it('stays hidden for Plus and above accounts', async () => {
    mocks.account = { state: 'signed-in', plan: 'plus', billingUnavailable: false };
    await act(async () => {
      root.render(
        <I18nProvider>
          <FirstExportUpsellBar studioId="game" pageName="creative_studio" />
        </I18nProvider>,
      );
    });

    expect(host.querySelector('[data-testid="first-export-upsell-bar"]')).toBeNull();
    expect(mocks.trackV2ElementViewedWithEntryId).not.toHaveBeenCalled();
  });

  it('dismisses permanently once closed and tracks V2 dismiss', async () => {
    await act(async () => {
      root.render(
        <I18nProvider>
          <FirstExportUpsellBar studioId="game" pageName="creative_studio" />
        </I18nProvider>,
      );
    });

    const dismissBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Dismiss"]');
    expect(dismissBtn).not.toBeNull();
    await act(async () => { dismissBtn!.click(); });

    expect(host.querySelector('[data-testid="first-export-upsell-bar"]')).toBeNull();
    expect(mocks.trackV2ElementClicked).toHaveBeenCalledWith(
      expect.objectContaining({
        area: 'entitlement_gate',
        element: 'dismiss',
        hook_id: 'artifact_upgrade',
      }),
      { studio: 'game' },
    );

    await act(async () => { root.unmount(); });
    root = createRoot(host);
    await act(async () => {
      root.render(
        <I18nProvider>
          <FirstExportUpsellBar studioId="game" pageName="creative_studio" />
        </I18nProvider>,
      );
    });
    expect(host.querySelector('[data-testid="first-export-upsell-bar"]')).toBeNull();
  });

  it('syncs dismissal across multiple mounted bars and isolates dismissal per account', async () => {
    await act(async () => {
      root.render(
        <I18nProvider>
          <div>
            <FirstExportUpsellBar studioId="motion" pageName="studio" />
            <FirstExportUpsellBar studioId="motion" pageName="studio" />
          </div>
        </I18nProvider>,
      );
    });

    expect(host.querySelectorAll('[data-testid="first-export-upsell-bar"]').length).toBe(2);

    const firstDismiss = host.querySelector<HTMLButtonElement>('button[aria-label="Dismiss"]');
    expect(firstDismiss).not.toBeNull();
    await act(async () => { firstDismiss!.click(); });

    // Both mounted instances hide immediately for user-a
    expect(host.querySelectorAll('[data-testid="first-export-upsell-bar"]').length).toBe(0);

    // Switching to another Free account in the same browser shows the upsell bar again
    mocks.account = { state: 'signed-in', appUserId: 'user-b', plan: 'free', billingUnavailable: false };
    await act(async () => {
      root.render(
        <I18nProvider>
          <FirstExportUpsellBar studioId="motion" pageName="studio" />
        </I18nProvider>,
      );
    });

    expect(host.querySelector('[data-testid="first-export-upsell-bar"]')).not.toBeNull();
  });

  it('adopts duplicate entry_id on remount, preserves entry_id across repeat clicks under v2, and suppresses views when route is suppressed', async () => {
    const adoptedId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    mocks.trackV2ElementViewedWithEntryId.mockReturnValueOnce({
      status: 'duplicate',
      entryId: adoptedId,
    });

    await act(async () => {
      root.render(
        <I18nProvider>
          <V2RouteContext.Provider
            value={{
              arrival: { arrivalKey: 'studio:motion', page: 'studio', scene: 'video', studio: 'motion', workType: 'motion' },
              suppressed: false,
            }}
          >
            <FirstExportUpsellBar studioId="motion" pageName="studio" />
          </V2RouteContext.Provider>
        </I18nProvider>,
      );
    });

    const upgradeBtn = Array.from(host.querySelectorAll('button')).find(b => /Upgrade to Plus/i.test(b.textContent ?? ''))!;
    await act(async () => { upgradeBtn.click(); });
    await act(async () => { upgradeBtn.click(); });

    expect(mocks.trackV2ElementClicked).toHaveBeenCalledTimes(2);
    for (const [props] of mocks.trackV2ElementClicked.mock.calls) {
      expect(props).toMatchObject({
        page: 'studio',
        scene: 'video',
        area: 'entitlement_gate',
        element: 'upgrade',
        hook_id: 'artifact_upgrade',
        entry_id: adoptedId,
      });
    }

    // Suppressed route context must emit zero views.
    mocks.trackV2ElementViewedWithEntryId.mockClear();
    await act(async () => { root.unmount(); });
    root = createRoot(host);
    await act(async () => {
      root.render(
        <I18nProvider>
          <V2RouteContext.Provider value={{ arrival: null, suppressed: true }}>
            <FirstExportUpsellBar studioId="motion" pageName="studio" />
          </V2RouteContext.Provider>
        </I18nProvider>,
      );
    });
    expect(mocks.trackV2ElementViewedWithEntryId).not.toHaveBeenCalled();
  });
});
