// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPreviewSelfCheckBridge } from '../../../../packages/opengame-sdk/src/cloud/preview-bridge.ts';
import { CloudPreviewSelfCheckBar } from './CloudPreviewSelfCheckBar.tsx';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('CloudPreviewSelfCheckBar (PRD 5.2)', () => {
  let host: HTMLElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it('renders nothing when no Phase 1 cloud capability is enabled', async () => {
    const bridge = createPreviewSelfCheckBridge();
    await act(async () => {
      root.render(<CloudPreviewSelfCheckBar enabledCapabilities={{}} bridge={bridge} />);
    });
    expect(host.firstChild).toBeNull();
  });

  it('switches personas, simulates reopen & conflict, and streams preview-only metrics', async () => {
    const onReload = vi.fn();
    const bridge = createPreviewSelfCheckBridge({
      onMergeConflict: () => ({ strategy: 'keep_cloud' }),
    });

    await act(async () => {
      root.render(
        <CloudPreviewSelfCheckBar
          enabledCapabilities={{ auth: true, cloudSave: true, customAnalytics: true }}
          bridge={bridge}
          onReloadPreview={onReload}
        />,
      );
    });

    expect(host.querySelector('[data-testid="cloud-preview-self-check-bar"]')).toBeTruthy();

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="preview-persona-test_account_a"]')?.click();
    });
    expect(bridge.getMode()).toBe('test_account_a');
    expect(onReload).toHaveBeenCalledTimes(1);

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="preview-simulate-reopen"]')?.click();
    });
    expect(host.querySelector('[data-testid="preview-self-check-status"]')?.textContent).toContain('Simulated exit and reopen');

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="preview-simulate-conflict"]')?.click();
    });
    expect(host.querySelector('[data-testid="preview-self-check-status"]')?.textContent).toContain('keep_cloud');

    await act(async () => {
      bridge.recordPreviewMetric('level_complete', { level: 2 });
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="preview-metrics-drawer-toggle"]')?.click();
    });
    expect(host.querySelector('[data-testid="preview-metrics-drawer"]')?.textContent).toContain('level_complete');
  });

  it('offers a chooser without a game handler, and cancel preserves the active persona', async () => {
    const bridge = createPreviewSelfCheckBridge();
    bridge.setPersonaSave('progress', { level: 8 });
    const reload = vi.fn();
    await act(async () => {
      root.render(<CloudPreviewSelfCheckBar enabledCapabilities={{ cloudSave: true }} bridge={bridge} onReloadPreview={reload} />);
    });
    const simulate = () => host.querySelector<HTMLButtonElement>('[data-testid="preview-simulate-conflict"]')!.click();
    const choose = (label: string) => Array.from(host.querySelectorAll('button')).find(button => button.textContent === label)!.click();
    await act(async () => simulate());
    expect(host.querySelector('[data-testid="preview-conflict-modal"]')).toBeTruthy();
    await act(async () => choose('Cancel'));
    expect(bridge.getMode()).toBe('guest');
    expect(reload).not.toHaveBeenCalled();
    await act(async () => simulate());
    await act(async () => choose('Keep local progress'));
    expect(bridge.getMode()).toBe('test_account_a');
    expect(bridge.getPersonaSave('progress', null)).toEqual({ level: 8 });
    expect(reload).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[data-testid="preview-conflict-modal"]')).toBeNull();
  });
});
