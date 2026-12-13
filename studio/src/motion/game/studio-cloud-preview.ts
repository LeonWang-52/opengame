import {
  STUDIO_CLOUD_CHANNEL,
  type PreviewSelfCheckController,
} from '../../../../packages/opengame-sdk/src/cloud/preview-bridge.ts';
import {
  DEFAULT_MAX_ENTRY_BYTES,
  DEFAULT_MAX_KEYS_PER_PLAYER,
  sanitizeSlotKey,
  utf8ByteLength,
} from '../../../../packages/opengame-sdk/src/cloud/sanitize.ts';

// Never identify a sandbox by origin alone. An unrelated preview can also have
// origin "null". Read the live ref so an old iframe loses access on replacement.
export function bindStudioCloudPreview(
  host: Window,
  getFrame: () => Window | null,
  gameId: string,
  bridge: PreviewSelfCheckController,
) {
  let activeId: string | null = null;
  const receive = (event: MessageEvent) => {
    const frame = getFrame();
    const msg = event.data;
    if (!frame || event.source !== frame || msg?.channel !== STUDIO_CLOUD_CHANNEL || msg.gameId !== gameId) return;
    if (msg.type === 'metric') {
      if (typeof msg.name === 'string' && /^[a-z][a-z0-9_]{0,47}$/.test(msg.name)) {
        const properties = Object.fromEntries(Object.entries(msg.properties ?? {}).slice(0, 16)
          .filter(([key, value]) => key.length <= 64 && (typeof value === 'number' ||
            typeof value === 'boolean' || (typeof value === 'string' && value.length <= 256))));
        bridge.recordPreviewMetric(msg.name, properties);
      }
      return;
    }
    if (typeof msg.id !== 'string' || !msg.id || msg.id.length > 128) return;
    if (msg.type === 'load') {
      activeId = msg.id;
      frame.postMessage({
        channel: STUDIO_CLOUD_CHANNEL, gameId, id: activeId, type: 'snapshot',
        mode: bridge.getMode(), entries: bridge.getAllPersonaSaves(),
      }, '*');
      return;
    }
    if (msg.id !== activeId || msg.mode !== bridge.getMode()) return;
    const key = sanitizeSlotKey(msg.key);
    if (!key) return;
    if (msg.type === 'remove') bridge.removePersonaSave(key);
    if (msg.type !== 'save') return;
    const entries = bridge.getAllPersonaSaves();
    if (!Object.prototype.hasOwnProperty.call(entries, key) && Object.keys(entries).length >= DEFAULT_MAX_KEYS_PER_PLAYER) return;
    try {
      const json = JSON.stringify(msg.value);
      if (typeof json === 'string' && utf8ByteLength(json) <= DEFAULT_MAX_ENTRY_BYTES) {
        bridge.setPersonaSave(key, JSON.parse(json));
      }
    } catch {
      // Game data must be JSON even when structured clone supports richer values.
    }
  };
  host.addEventListener('message', receive);
  return () => host.removeEventListener('message', receive);
}
