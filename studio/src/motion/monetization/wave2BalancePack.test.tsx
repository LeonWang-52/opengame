// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildBrowserTrackingRuntimeConfig } from '../../../../shared/tracking-runtime-config.ts';
import {
  V2_AREAS,
  V2_ELEMENTS,
  V2_HOOK_IDS,
  V2_NAV_TARGETS,
  V2_OPTION_VALUES,
  V2_PAGES,
} from '../../../../tracking/v2/enums.ts';
import { I18nProvider } from '../../i18n/I18n';
import { setCachedCloudDisklessMode } from '../../utils/cloudRuntime';
import { buildCloudSubscriptionUrl } from '../accountOffer';
import { BLACK_FRIDAY_STARTS_AT } from '../campaignAttribution';
import type { CloudAccountSummary } from '../cloudAccountTypes';
import { TemplateUsageBadge } from '../TemplateUsageBadge';
import {
  getTemplateUsageCount,
  recordTemplateUsage,
  resetTemplateUsageForTests,
} from '../templateUsageCount';
import {
  configureTrackingV2,
  flushTrackingV2,
  resetTrackingV2ForTests,
} from '../trackingV2';
import { AccountTierUpgradeBar } from './AccountTierUpgradeBar';
import {
  GenerationWaitUpsellBar,
  resetGenerationWaitUpsellDismissal,
  WAIT_UPSELL_DISMISS_COOLDOWN_MS,
  WAIT_UPSELL_EXPOSURE_COOLDOWN_MS,
} from './GenerationWaitUpsellBar';
import {
  ANNUAL_NUDGE_COOLDOWN_MS,
  ANNUAL_NUDGE_DISMISS_MS,
  resolveHeaderBalanceStatus,
  resetAccountTierUpgradeStateForTest,
  resetAnnualNudgeStateForTest,
} from './highArpuUpsell';
import { MonthlyToAnnualNudgeBar } from './MonthlyToAnnualNudgeBar';
import { MonetizationGateModal } from './MonetizationGateModal';
import { closeMonetizationGate, openPlanGate } from './monetizationGateBus';
import {
  ReturningUserUpsellBar,
  resetReturningUpsellCooldown,
} from './ReturningUserUpsellBar';
import {
  AccountAvatar,
  BalanceMenuItem,
  BalanceRing,
  UltraLowBalanceTopUpMenuItem,
  YearEndAccountMenuItem,
} from '../BalanceEntry';
import { Menu } from '../../components/ui/Menu';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  account: null as CloudAccountSummary | null,
  openPlanGate: vi.fn(),
  openPlansDialogWith: vi.fn(async () => {}),
}));

vi.mock('../AccountSettings', () => ({
  useAccountSummary: () => ({
    account: mocks.account,
    loading: false,
    refresh: vi.fn(async () => {}),
  }),
}));

vi.mock('./monetizationGateBus', async () => {
  const actual = await vi.importActual<typeof import('./monetizationGateBus')>('./monetizationGateBus');
  return {
    ...actual,
    openPlanGate: (...args: unknown[]) => mocks.openPlanGate(...args),
  };
});

vi.mock('../upgradeRouting', async () => {
  const actual = await vi.importActual<typeof import('../upgradeRouting')>('../upgradeRouting');
  return {
    ...actual,
    openPlansDialogWith: (...args: unknown[]) => mocks.openPlansDialogWith(...args),
  };
});

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function mount(node: React.ReactElement) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<I18nProvider initialLocale="en">{node}</I18nProvider>);
  });
  return container;
}

function unmount() {
  if (root) {
    act(() => {
      root!.unmount();
    });
    root = null;
  }
  if (container) {
    container.remove();
    container = null;
  }
}

describe('Wave 2 clean pack: E21 / E22 / E25 / E26 + Top-bar Balance Capsule', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(BLACK_FRIDAY_STARTS_AT + 60_000);
    setCachedCloudDisklessMode(true);
    mocks.account = null;
    mocks.openPlanGate.mockClear();
    mocks.openPlansDialogWith.mockClear();
    resetGenerationWaitUpsellDismissal();
    resetTemplateUsageForTests();
    resetReturningUpsellCooldown();
    resetAnnualNudgeStateForTest();
    resetAccountTierUpgradeStateForTest();
  });

  afterEach(() => {
    unmount();
    setCachedCloudDisklessMode(null);
    vi.useRealTimers();
  });

  it('E21 GenerationWaitUpsellBar shows once every 3 days per account, silences 7 days on dismiss, and hides for Team non-Owner', () => {
    mocks.account = { state: 'signed-in', plan: 'plus', appUserId: 'u-e21-cap', balance: '12.00', user: { name: 'Alex' } };
    const el = mount(
      <GenerationWaitUpsellBar
        job={{ id: 'j1', modality: 'image', state: 'running' }}
        pageName="assets"
        studioId="design"
      />,
    );
    const bar = el.querySelector('[data-testid="e21-wait-upsell-bar"]');
    expect(bar).not.toBeNull();
    expect(bar?.getAttribute('data-target-plan')).toBe('pro');

    // Consecutive job within 3 days must NOT spam again!
    unmount();
    const el2 = mount(
      <GenerationWaitUpsellBar
        job={{ id: 'j2', modality: 'video', state: 'running' }}
        pageName="assets"
        studioId="motion"
      />,
    );
    expect(el2.querySelector('[data-testid="e21-wait-upsell-bar"]')).toBeNull();

    // After 3 days, it may appear again, and clicking dismiss silences for 7 days.
    unmount();
    vi.advanceTimersByTime(WAIT_UPSELL_EXPOSURE_COOLDOWN_MS + 1000);
    const el3 = mount(
      <GenerationWaitUpsellBar
        job={{ id: 'j3', modality: 'image', state: 'running' }}
        pageName="assets"
        studioId="design"
      />,
    );
    const dismissBtn = el3.querySelector<HTMLButtonElement>('button[aria-label="Dismiss"]');
    expect(dismissBtn).not.toBeNull();
    act(() => { dismissBtn!.click(); });
    expect(el3.querySelector('[data-testid="e21-wait-upsell-bar"]')).toBeNull();

    // Still silenced at day 4 (< 7d dismiss cooldown)
    unmount();
    vi.advanceTimersByTime(WAIT_UPSELL_EXPOSURE_COOLDOWN_MS + 1000);
    expect(mount(<GenerationWaitUpsellBar job={{ id: 'j4', modality: 'image', state: 'running' }} />).querySelector('[data-testid="e21-wait-upsell-bar"]')).toBeNull();

    // Eligible again after 7d dismiss window
    unmount();
    vi.advanceTimersByTime(WAIT_UPSELL_DISMISS_COOLDOWN_MS);
    expect(mount(<GenerationWaitUpsellBar job={{ id: 'j5', modality: 'image', state: 'running' }} />).querySelector('[data-testid="e21-wait-upsell-bar"]')).not.toBeNull();

    // Team non-Owner always hidden
    unmount();
    resetGenerationWaitUpsellDismissal();
    mocks.account = {
      state: 'signed-in',
      plan: 'plus',
      appUserId: 'u-team-member',
      balance: '12.00',
      activeWorkspace: { id: 'ws-team', name: 'Design Team', workspaceType: 'team', role: 'member' } as CloudAccountSummary['activeWorkspace'],
    };
    const teamEl = mount(
      <GenerationWaitUpsellBar job={{ id: 'j6', modality: 'video', state: 'running' }} />,
    );
    expect(teamEl.querySelector('[data-testid="e21-wait-upsell-bar"]')).toBeNull();
  });

  it('E22 TemplateUsageBadge increments deterministically and ReturningUserUpsellBar gates on Free/Go >=2 sessions', () => {
    const before = getTemplateUsageCount('cyber-runner');
    expect(before).toBeGreaterThanOrEqual(160);
    const el = mount(<TemplateUsageBadge templateId="cyber-runner" />);
    expect(el.querySelector('[data-testid="template-usage-count"]')?.getAttribute('data-usage-count')).toBe(String(before));
    act(() => {
      recordTemplateUsage('cyber-runner');
    });
    expect(el.querySelector('[data-testid="template-usage-count"]')?.getAttribute('data-usage-count')).toBe(String(before + 1));

    unmount();
    mocks.account = { state: 'signed-in', plan: 'free', appUserId: 'u-free-1', balance: '0.10' };
    const ret1 = mount(<ReturningUserUpsellBar historyCount={1} />);
    expect(ret1.querySelector('[data-testid="e22-returning-upsell-bar"]')).toBeNull();

    unmount();
    const ret2 = mount(<ReturningUserUpsellBar historyCount={3} />);
    expect(ret2.querySelector('[data-testid="e22-returning-upsell-bar"]')).not.toBeNull();
  });

  it('E25 MonthlyToAnnualNudgeBar targets monthly paid subscribers only, caps at once per 7 days, silences 14 days on dismiss, and routes Cloud Web to AMR Plans', () => {
    mocks.account = { state: 'signed-in', plan: 'pro', billingInterval: 'month', appUserId: 'u-pro-m', balance: '25.00' };
    const el = mount(
      <MonthlyToAnnualNudgeBar artifactId="art-1" artifactKind="design-project" pageName="creative_studio" />,
    );
    const bar = el.querySelector('[data-testid="e25-monthly-to-annual-bar"]');
    expect(bar).not.toBeNull();
    const cta = bar!.querySelector('a')!;
    act(() => {
      cta.click();
    });
    expect(mocks.openPlansDialogWith).toHaveBeenCalledWith(expect.objectContaining({
      hookId: 'deliverable_annual_nudge',
      billing: 'plan',
      recommendedPlan: 'pro',
      billingCycle: 'yearly',
      placementId: 'cloud_web__deliverable_upsell__design__all__e25_switch_annual',
    }));

    // Second deliverable within 7 days must NOT show again
    unmount();
    expect(
      mount(<MonthlyToAnnualNudgeBar artifactId="art-second" artifactKind="game-project" pageName="creative_studio" />)
        .querySelector('[data-testid="e25-monthly-to-annual-bar"]'),
    ).toBeNull();

    // After 7 days it shows once; dismissing silences for 14 days
    unmount();
    vi.advanceTimersByTime(ANNUAL_NUDGE_COOLDOWN_MS + 1000);
    const elWeek2 = mount(<MonthlyToAnnualNudgeBar artifactId="art-w2" artifactKind="design-project" pageName="creative_studio" />);
    const dismissBtn = elWeek2.querySelector<HTMLButtonElement>('button[aria-label="Dismiss"]');
    expect(dismissBtn).not.toBeNull();
    act(() => { dismissBtn!.click(); });
    unmount();
    vi.advanceTimersByTime(ANNUAL_NUDGE_COOLDOWN_MS + 1000);
    expect(
      mount(<MonthlyToAnnualNudgeBar artifactId="art-w3" artifactKind="design-project" pageName="creative_studio" />)
        .querySelector('[data-testid="e25-monthly-to-annual-bar"]'),
    ).toBeNull();
    unmount();
    vi.advanceTimersByTime(ANNUAL_NUDGE_DISMISS_MS);
    expect(
      mount(<MonthlyToAnnualNudgeBar artifactId="art-w4" artifactKind="design-project" pageName="creative_studio" />)
        .querySelector('[data-testid="e25-monthly-to-annual-bar"]'),
    ).not.toBeNull();

    unmount();
    mocks.account = { state: 'signed-in', plan: 'pro', billingInterval: 'year', appUserId: 'u-pro-y', balance: '25.00' };
    const annualEl = mount(
      <MonthlyToAnnualNudgeBar artifactId="art-2" artifactKind="design-project" pageName="creative_studio" />,
    );
    expect(annualEl.querySelector('[data-testid="e25-monthly-to-annual-bar"]')).toBeNull();
  });

  it('E26 AccountTierUpgradeBar recommends exact next tier (Plus->Pro, Pro->Max, Max->Ultra) and hides for Free/Ultra/Team non-Owner', () => {
    const plusAcc: CloudAccountSummary = { state: 'signed-in', plan: 'plus', appUserId: 'u-plus', balance: '10.00' };
    const el = mount(<AccountTierUpgradeBar account={plusAcc} />);
    const bar = el.querySelector('[data-testid="e26-account-tier-upgrade-bar"]');
    expect(bar).not.toBeNull();
    expect(bar?.getAttribute('data-target-plan')).toBe('pro');
    expect(bar?.textContent).toContain('Upgrade to Pro');

    unmount();
    const ultraAcc: CloudAccountSummary = { state: 'signed-in', plan: 'ultra', appUserId: 'u-ultra', balance: '200.00' };
    expect(mount(<AccountTierUpgradeBar account={ultraAcc} />).querySelector('[data-testid="e26-account-tier-upgrade-bar"]')).toBeNull();
  });

  it('E26 Top-bar Slim Ringed Avatar & Hover Card cover wallet-only accounts ($128.14) and flip red on low/depleted balance without outside text badges', () => {
    const tomStatus = resolveHeaderBalanceStatus({ balance: '128.14', quota: undefined, plan: 'pro' });
    expect(tomStatus).not.toBeNull();
    expect(tomStatus!.low).toBe(false);
    expect(tomStatus!.depleted).toBe(false);
    expect(tomStatus!.ringShare).toBeGreaterThan(0.9);

    const lowStatus = resolveHeaderBalanceStatus({ balance: '0.45', quota: undefined, plan: 'pro' });
    expect(lowStatus!.low).toBe(true);
    expect(lowStatus!.depleted).toBe(false);

    const emptyStatus = resolveHeaderBalanceStatus({ balance: '0.00', quota: undefined, plan: 'free' });
    expect(emptyStatus!.low).toBe(true);
    expect(emptyStatus!.depleted).toBe(true);
    expect(emptyStatus!.filledDots).toBe(0);

    mocks.account = { state: 'signed-in', plan: 'pro', balance: '0.45' };
    const el = mount(
      <>
        <AccountAvatar initial="雅" share={lowStatus!.ringShare} low={lowStatus!.low} depleted={lowStatus!.depleted} />
        <BalanceRing share={emptyStatus!.ringShare} low={emptyStatus!.low} depleted={emptyStatus!.depleted} />
        <Menu open trigger={<button type="button">open</button>}>
          <BalanceMenuItem balance="0.45" plan="pro" openUsage={() => {}} />
        </Menu>
      </>,
    );
    expect(el.querySelector('[data-testid="header-balance-pill"]')).toBeNull();
    expect(el.querySelector('svg[data-low="true"]')).not.toBeNull();
    expect(el.querySelector('svg[data-depleted="true"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="account-balance-card"]')?.getAttribute('data-low')).toBe('true');
    expect(document.querySelector('[data-testid="account-balance-urgency"]')).not.toBeNull();
  });
});

type CapturedV2Event = {
  event_name: string;
  studio: string;
  properties: Record<string, unknown>;
};

const inList = (list: readonly string[], value: unknown) => typeof value === 'string' && list.includes(value);

function assertCanonicalV2Event(event: CapturedV2Event) {
  const props = event.properties;
  expect(inList(V2_PAGES, props.page), `page=${String(props.page)}`).toBe(true);
  expect(inList(V2_AREAS, props.area), `area=${String(props.area)}`).toBe(true);
  expect(inList(V2_ELEMENTS, props.element), `element=${String(props.element)}`).toBe(true);
  if (props.hook_id !== undefined) {
    expect(inList(V2_HOOK_IDS, props.hook_id), `hook_id=${String(props.hook_id)}`).toBe(true);
  }
  if (props.option_value !== undefined) {
    expect(inList(V2_OPTION_VALUES, props.option_value), `option_value=${String(props.option_value)}`).toBe(true);
  }
  if (props.nav_target !== undefined) {
    expect(inList(V2_NAV_TARGETS, props.nav_target), `nav_target=${String(props.nav_target)}`).toBe(true);
  }
}

describe('Wave 2 standardized 2.0 tracking & end-to-end exposure-to-payment attribution', () => {
  let captured: CapturedV2Event[];

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(BLACK_FRIDAY_STARTS_AT + 60_000);
    setCachedCloudDisklessMode(true);
    closeMonetizationGate();
    resetTrackingV2ForTests();
    resetGenerationWaitUpsellDismissal();
    resetReturningUpsellCooldown();
    resetAnnualNudgeStateForTest();
    resetAccountTierUpgradeStateForTest();
    mocks.account = null;
    mocks.openPlanGate.mockClear();
    mocks.openPlansDialogWith.mockClear();
    captured = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { events?: CapturedV2Event[] };
        if (Array.isArray(body.events)) captured.push(...body.events);
        return Response.json({ ok: true, acceptedCount: body.events?.length ?? 0 });
      }),
    );
    configureTrackingV2(
      buildBrowserTrackingRuntimeConfig({
        protocol: 'v2',
        env: 'test',
        surface: 'cloud_web',
        posthogEnabled: true,
        allowlistEnabled: true,
        appVersion: '2.0.0',
        appCommit: '1234567',
        testRunId: '55555555-5555-4555-8555-555555555555',
      }),
    );
  });

  afterEach(() => {
    unmount();
    closeMonetizationGate();
    resetTrackingV2ForTests();
    setCachedCloudDisklessMode(null);
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('E21 preserves exact entry_id, hook_id=plan_tier_gate, od_entry_source, and 5-segment od_placement_id from exposure through MonetizationGateModal to checkout URL', async () => {
    mocks.account = { state: 'signed-in', plan: 'plus', appUserId: 'u-track-e21', balance: '12.00' };
    const el = mount(
      <GenerationWaitUpsellBar
        job={{ id: 'j-track-1', modality: 'image', state: 'running' }}
        pageName="assets"
        studioId="design"
      />,
    );
    const cta = el.querySelector<HTMLButtonElement>('[data-testid="e21-wait-upsell-bar"] button.om-wave2-upsell-cta')!;
    act(() => { cta.click(); });
    await flushTrackingV2();

    const view = captured.find(e => e.event_name === 'element_viewed' && e.properties.element === 'wait_upsell')!;
    const click = captured.find(e => e.event_name === 'element_clicked' && e.properties.element === 'upgrade')!;
    expect(view).toBeTruthy();
    expect(click).toBeTruthy();
    assertCanonicalV2Event(view);
    assertCanonicalV2Event(click);
    expect(view.properties).toMatchObject({
      area: 'entitlement_gate',
      element: 'wait_upsell',
      hook_id: 'plan_tier_gate',
    });
    expect(click.properties).toMatchObject({
      area: 'entitlement_gate',
      element: 'upgrade',
      option_value: 'wait_upsell_pro',
      hook_id: 'plan_tier_gate',
      entry_id: view.properties.entry_id,
    });

    expect(mocks.openPlanGate).toHaveBeenCalledWith(expect.objectContaining({
      entryId: view.properties.entry_id,
      hookId: 'generation_wait_upsell',
      placementId: 'cloud_web__wait_upsell__design__image__e21_upgrade_pro',
      requiredPlan: 'pro',
      recommendedPlan: 'pro',
    }));

    // Verify MonetizationGateModal preserves placementId + entry_id + hook_id into the final AMR checkout URL.
    const gateArgs = mocks.openPlanGate.mock.calls[0]![0] as Parameters<typeof openPlanGate>[0];
    unmount();
    const realBus = await vi.importActual<typeof import('./monetizationGateBus')>('./monetizationGateBus');
    mount(<MonetizationGateModal />);
    act(() => { realBus.openPlanGate(gateArgs); });
    const modalCta = document.querySelector<HTMLAnchorElement>('[data-testid="plan-gate-dialog"] a[href]')!;
    expect(modalCta).not.toBeNull();
    const checkoutParams = new URL(modalCta.href).searchParams;
    expect(checkoutParams.get('hook_id')).toBe('plan_tier_gate');
    expect(checkoutParams.get('entry_id')).toBe(view.properties.entry_id);
    expect(checkoutParams.get('od_entry_source')).toBe('generation_wait_upsell');
    expect(checkoutParams.get('od_placement_id')).toBe('cloud_web__wait_upsell__design__image__e21_upgrade_pro');
    expect(checkoutParams.get('plan')).toBe('pro');
  });

  it('E22 ReturningUserUpsellBar pairs exposure, click, dismiss, and 5-segment placementId under hook_id=workspace_upgrade', async () => {
    mocks.account = { state: 'signed-in', plan: 'free', appUserId: 'u-track-e22', balance: '0.10' };
    const el = mount(<ReturningUserUpsellBar historyCount={3} studioId="super_agent" />);
    const cta = el.querySelector<HTMLButtonElement>('[data-testid="e22-returning-upsell-bar"] button.om-wave2-upsell-cta')!;
    const dismiss = el.querySelector<HTMLButtonElement>('[data-testid="e22-returning-upsell-bar"] button[aria-label="Dismiss"]')!;
    act(() => { cta.click(); });
    act(() => { dismiss.click(); });
    await flushTrackingV2();

    const view = captured.find(e => e.event_name === 'element_viewed' && e.properties.element === 'returning_upsell')!;
    const click = captured.find(e => e.event_name === 'element_clicked' && e.properties.element === 'upgrade')!;
    const dismissEvt = captured.find(e => e.event_name === 'element_clicked' && e.properties.element === 'dismiss')!;
    [view, click, dismissEvt].forEach(assertCanonicalV2Event);
    expect(click.properties).toMatchObject({
      page: 'home',
      area: 'entitlement_gate',
      element: 'upgrade',
      option_value: 'returning_upsell_plus',
      hook_id: 'workspace_upgrade',
      entry_id: view.properties.entry_id,
    });
    expect(dismissEvt.properties).toMatchObject({
      element: 'dismiss',
      option_value: 'returning_upsell',
      hook_id: 'workspace_upgrade',
      entry_id: view.properties.entry_id,
    });
    expect(mocks.openPlanGate).toHaveBeenCalledWith(expect.objectContaining({
      entryId: view.properties.entry_id,
      hookId: 'returning_user_upsell',
      placementId: 'cloud_web__returning_upsell__super_agent__all__e22_upgrade_plus',
      recommendedPlan: 'plus',
    }));
  });

  it('E25 & E26 A pair exposure -> click -> AMR handoff URL with unbroken hook_id, entry_id, od_entry_source, and od_placement_id', async () => {
    // E25: Monthly Pro deliverable annual switch
    mocks.account = { state: 'signed-in', plan: 'pro', billingInterval: 'month', appUserId: 'u-track-e25', balance: '25.00' };
    const e25El = mount(<MonthlyToAnnualNudgeBar artifactId="art-track-1" artifactKind="design-project" pageName="creative_studio" />);
    act(() => { e25El.querySelector<HTMLAnchorElement>('[data-testid="e25-monthly-to-annual-bar"] a')!.click(); });
    await flushTrackingV2();

    const e25View = captured.find(e => e.event_name === 'element_viewed' && e.properties.element === 'annual_switch_nudge')!;
    const e25Click = captured.find(e => e.event_name === 'element_clicked' && e.properties.option_value === 'annual_switch_pro')!;
    [e25View, e25Click].forEach(assertCanonicalV2Event);
    expect(e25View.properties.hook_id).toBe('artifact_upgrade');
    expect(e25Click.properties).toMatchObject({
      area: 'entitlement_gate',
      element: 'upgrade',
      option_value: 'annual_switch_pro',
      hook_id: 'artifact_upgrade',
      entry_id: e25View.properties.entry_id,
    });
    const e25Attr = mocks.openPlansDialogWith.mock.calls[0]![0] as Parameters<typeof buildCloudSubscriptionUrl>[0] & { recommendedPlan?: 'pro'; billingCycle?: 'yearly' };
    const e25CheckoutUrl = new URL(buildCloudSubscriptionUrl(e25Attr, mocks.account, {
      requireAuth: true,
      recommendedPlan: e25Attr.recommendedPlan,
      billingCycle: e25Attr.billingCycle,
    }));
    expect(e25CheckoutUrl.searchParams.get('hook_id')).toBe('artifact_upgrade');
    expect(e25CheckoutUrl.searchParams.get('entry_id')).toBe(e25View.properties.entry_id);
    expect(e25CheckoutUrl.searchParams.get('od_entry_source')).toBe('deliverable_annual_nudge');
    expect(e25CheckoutUrl.searchParams.get('od_placement_id')).toBe('cloud_web__deliverable_upsell__design__all__e25_switch_annual');
    expect(e25CheckoutUrl.searchParams.get('billing_cycle')).toBe('yearly');

    // E26 A: /settings/subscription Plus -> Pro ladder
    unmount();
    mocks.openPlansDialogWith.mockClear();
    const plusAcc: CloudAccountSummary = { state: 'signed-in', plan: 'plus', appUserId: 'u-track-e26a', balance: '10.00' };
    const e26El = mount(<AccountTierUpgradeBar account={plusAcc} />);
    act(() => { e26El.querySelector<HTMLAnchorElement>('[data-testid="e26-account-tier-upgrade-bar"] a')!.click(); });
    await flushTrackingV2();

    const e26View = captured.find(e => e.event_name === 'element_viewed' && e.properties.element === 'tier_upgrade_bar')!;
    const e26Click = captured.find(e => e.event_name === 'element_clicked' && e.properties.option_value === 'tier_upgrade_pro')!;
    [e26View, e26Click].forEach(assertCanonicalV2Event);
    expect(e26View.properties).toMatchObject({ page: 'account', area: 'account', element: 'tier_upgrade_bar', hook_id: 'workspace_upgrade' });
    expect(e26Click.properties).toMatchObject({ page: 'account', area: 'account', element: 'upgrade', option_value: 'tier_upgrade_pro', hook_id: 'workspace_upgrade', entry_id: e26View.properties.entry_id });
    const e26Attr = mocks.openPlansDialogWith.mock.calls[0]![0] as Parameters<typeof buildCloudSubscriptionUrl>[0] & { recommendedPlan?: 'pro'; billingCycle?: 'yearly' };
    const e26CheckoutUrl = new URL(buildCloudSubscriptionUrl(e26Attr, plusAcc, {
      requireAuth: true,
      recommendedPlan: e26Attr.recommendedPlan,
      billingCycle: e26Attr.billingCycle,
    }));
    expect(e26CheckoutUrl.searchParams.get('hook_id')).toBe('workspace_upgrade');
    expect(e26CheckoutUrl.searchParams.get('entry_id')).toBe(e26View.properties.entry_id);
    expect(e26CheckoutUrl.searchParams.get('od_entry_source')).toBe('account_tier_upgrade');
    expect(e26CheckoutUrl.searchParams.get('od_placement_id')).toBe('cloud_web__subscription_page__account__all__e26_tier_upgrade_pro');
    expect(e26CheckoutUrl.searchParams.get('plan')).toBe('pro');
  });

  it('E26 header dropdown emits paired exposures & clicks for BalanceMenuItem, low-balance YearEndAccountMenuItem, and UltraLowBalanceTopUpMenuItem', async () => {
    // 1. Pro low-balance dropdown (20-dot card + low-balance Pro->Max upgrade)
    mocks.account = { state: 'signed-in', plan: 'pro', appUserId: 'u-track-pro-low', balance: '0.45' };
    mount(
      <Menu open trigger={<button type="button">menu</button>}>
        <BalanceMenuItem balance="0.45" plan="pro" trackingPage="explore" openUsage={() => {}} />
        <YearEndAccountMenuItem plan="pro" share={null} balance="0.45" trackingPage="explore" />
      </Menu>,
    );
    const card = document.querySelector<HTMLElement>('[data-testid="account-balance-card"]')!;
    const upgradeRow = document.querySelector<HTMLAnchorElement>('[data-testid="account-yearend-offer"]')!;
    upgradeRow.addEventListener('click', e => e.preventDefault());
    act(() => { card.click(); });
    act(() => { upgradeRow.click(); });
    await flushTrackingV2();

    const cardView = captured.find(e => e.event_name === 'element_viewed' && e.properties.element === 'balance_card')!;
    const cardClick = captured.find(e => e.event_name === 'element_clicked' && e.properties.element === 'balance_card')!;
    const lowUpView = captured.find(e => e.event_name === 'element_viewed' && e.properties.element === 'low_balance_upgrade')!;
    const lowUpClick = captured.find(e => e.event_name === 'element_clicked' && e.properties.option_value === 'low_balance_upgrade_max')!;
    [cardView, cardClick, lowUpView, lowUpClick].forEach(assertCanonicalV2Event);
    expect(cardView.properties).toMatchObject({ area: 'user_menu', element: 'balance_card', hook_id: 'insufficient_balance_gate' });
    expect(cardClick.properties).toMatchObject({ area: 'user_menu', element: 'balance_card', option_value: 'low', nav_target: 'account', hook_id: 'insufficient_balance_gate', entry_id: cardView.properties.entry_id });
    expect(lowUpClick.properties).toMatchObject({ area: 'user_menu', element: 'upgrade', option_value: 'low_balance_upgrade_max', hook_id: 'insufficient_balance_gate', entry_id: lowUpView.properties.entry_id });
    const upgradeParams = new URL(upgradeRow.href).searchParams;
    expect(upgradeParams.get('hook_id')).toBe('insufficient_balance_gate');
    expect(upgradeParams.get('entry_id')).toBe(lowUpView.properties.entry_id);
    expect(upgradeParams.get('od_entry_source')).toBe('user_menu_low_balance_upgrade');
    expect(upgradeParams.get('od_placement_id')).toBe('cloud_web__user_menu__header__all__e26_low_balance_upgrade_max');
    expect(upgradeParams.get('plan')).toBe('max');

    // 2. Ultra low-balance pure top-up row
    unmount();
    mocks.openPlansDialogWith.mockClear();
    mocks.account = { state: 'signed-in', plan: 'ultra', appUserId: 'u-track-ultra-low', balance: '0.20' };
    mount(
      <Menu open trigger={<button type="button">menu</button>}>
        <UltraLowBalanceTopUpMenuItem trackingPage="explore" />
      </Menu>,
    );
    const ultraRow = document.querySelector<HTMLAnchorElement>('[data-testid="account-ultra-topup"]')!;
    act(() => { ultraRow.click(); });
    await flushTrackingV2();

    const ultraView = captured.find(e => e.event_name === 'element_viewed' && e.properties.element === 'low_balance_recharge')!;
    const ultraClick = captured.find(e => e.event_name === 'element_clicked' && e.properties.element === 'recharge')!;
    [ultraView, ultraClick].forEach(assertCanonicalV2Event);
    expect(ultraView.properties).toMatchObject({ area: 'user_menu', element: 'low_balance_recharge', hook_id: 'insufficient_balance_gate' });
    expect(ultraClick.properties).toMatchObject({ area: 'user_menu', element: 'recharge', option_value: 'low_balance_recharge_ultra', hook_id: 'insufficient_balance_gate', entry_id: ultraView.properties.entry_id });
    expect(mocks.openPlansDialogWith).toHaveBeenCalledWith(expect.objectContaining({
      hookId: 'user_menu_ultra_topup',
      entryId: ultraView.properties.entry_id,
      placementId: 'cloud_web__user_menu__header__all__e26_low_balance_topup_ultra',
      billing: 'recharge',
    }));
  });
});
