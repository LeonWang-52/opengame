// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { createCloudClient } from '../../../../packages/opengame-sdk/src/cloud/cloud-client.ts';
import { createPreviewSelfCheckBridge, STUDIO_CLOUD_CHANNEL } from '../../../../packages/opengame-sdk/src/cloud/preview-bridge.ts';
import { bindStudioCloudPreview } from './studio-cloud-preview';

it('uses the live preview iframe only, restores persona saves and never calls production services', async () => {
  const bridge = createPreviewSelfCheckBridge();
  const fetchFn = vi.fn();
  const gameId = 'studio-game';
  const host = new EventTarget() as Window;
  let frame: Window;
  const detach = bindStudioCloudPreview(host, () => frame, gameId, bridge);
  const send = (target: Window, source: Window, data: unknown) => {
    target.dispatchEvent(new MessageEvent('message', { source, data }));
  };
  function open() {
    const child = new EventTarget() as Window;
    frame = child;
    host.postMessage = data => send(host, child, data);
    child.postMessage = data => send(child, host, data);
    return createCloudClient({
      gameId: 'wrong-slug', runtimeOrigin: 'https://example.invalid', environment: 'prod', fetchFn,
      globalScope: {
        __OPENGAME_RUNTIME_CONFIG__: { gameId, environment: 'preview', studioPreview: true },
        parent: host, addEventListener: child.addEventListener.bind(child), removeEventListener: child.removeEventListener.bind(child),
      },
    });
  }
  const first = open();
  expect((await first.auth.ready()).playerType).toBe('guest');
  await first.storage.setJson('progress', { level: 7 });
  expect(bridge.getPersonaSave('progress', null)).toEqual({ level: 7 });
  const old = frame!;
  await bridge.switchIdentity('test_account_b');
  await first.storage.setJson('progress', { level: 99 });
  expect(bridge.getPersonaSave('progress', null)).toBeNull();
  first.dispose();

  const second = open();
  expect((await second.auth.ready()).playerId).toBe('preview_user_b');
  expect(await second.storage.getJson('progress', null)).toBeNull();
  await second.storage.setJson('progress', 'account');
  const metric = { channel: STUDIO_CLOUD_CHANNEL, gameId, type: 'metric', name: 'level_clear' };
  send(host, old, metric);
  send(host, frame!, { ...metric, gameId: 'another-game' });
  send(host, frame!, { ...metric, channel: 'unrelated' });
  expect(bridge.getCapturedMetrics()).toHaveLength(0);
  send(host, frame!, metric);
  expect(bridge.getCapturedMetrics()).toHaveLength(1);
  second.dispose();

  await bridge.simulateReopen();
  const third = open();
  expect(await third.storage.getJson('progress', null)).toBe('account');
  await third.storage.remove('progress');
  expect(bridge.getPersonaSave('progress', null)).toBeNull();
  third.dispose();
  await bridge.switchIdentity('guest');
  const fourth = open();
  expect(await fourth.storage.getJson('progress', null)).toEqual({ level: 7 });
  fourth.dispose();
  detach();
  send(host, frame!, metric);
  expect(bridge.getCapturedMetrics()).toHaveLength(1);
  expect(fetchFn).not.toHaveBeenCalled();
});
