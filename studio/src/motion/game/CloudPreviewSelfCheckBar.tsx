import { Button } from 'open-design-ui/button';
import React, { useEffect, useState } from 'react';
import type {
  MergeConflictContext,
  MergeConflictResolution,
  PreviewMetricEvent,
  PreviewSelfCheckBridge,
  PreviewSelfCheckMode,
} from '../../../../packages/opengame-sdk/src/cloud/types.ts';

export interface CloudPreviewSelfCheckBarProps {
  /** Only render the bar when at least one Phase 1 cloud capability is enabled on the game. */
  readonly enabledCapabilities: {
    readonly auth?: boolean;
    readonly cloudSave?: boolean;
    readonly customAnalytics?: boolean;
  };
  readonly bridge: PreviewSelfCheckBridge;
  /** Optional hook invoked after identity switch or reopen to reload the preview iframe. */
  readonly onReloadPreview?: () => void;
}

const PERSONA_OPTIONS: ReadonlyArray<{ mode: PreviewSelfCheckMode; label: string }> = [
  { mode: 'guest', label: 'Guest' },
  { mode: 'test_account_a', label: 'Test Account A' },
  { mode: 'test_account_b', label: 'Test Account B' },
];

/**
 * Isolated Studio Preview Self-Check Bar (OPEND-6750 PRD 5.2).
 *
 * Gives creators a 1-minute verification bar before publishing:
 * 1. Switch between Guest / Test Account A / Test Account B with isolated saves
 * 2. Simulate exit & reopen to verify cloud load restoration
 * 3. Preview the 2-slot branch merge conflict chooser
 * 4. Inspect real-time preview custom metrics (`environment: 'preview'`, never sent to prod)
 */
export const CloudPreviewSelfCheckBar: React.FC<CloudPreviewSelfCheckBarProps> = ({
  enabledCapabilities,
  bridge,
  onReloadPreview,
}) => {
  const hasAnyCapability = Boolean(
    enabledCapabilities.auth || enabledCapabilities.cloudSave || enabledCapabilities.customAnalytics,
  );
  const [mode, setMode] = useState<PreviewSelfCheckMode>(() => bridge.getMode());
  const [metrics, setMetrics] = useState<readonly PreviewMetricEvent[]>(() => bridge.getCapturedMetrics());
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [pendingConflict, setPendingConflict] = useState<{
    ctx: MergeConflictContext;
    resolve: (res: MergeConflictResolution | null) => void;
  } | null>(null);

  useEffect(() => {
    const off = bridge.onPreviewMetricCaptured(() => {
      setMetrics(bridge.getCapturedMetrics());
    });
    return off;
  }, [bridge]);

  useEffect(() => () => pendingConflict?.resolve(null), [pendingConflict]);

  if (!hasAnyCapability) {
    return null;
  }

  async function handleSwitchIdentity(nextMode: PreviewSelfCheckMode): Promise<void> {
    const profile = await bridge.switchIdentity(nextMode);
    setMode(nextMode);
    setStatusMessage(`Switched to "${profile.displayName}" (isolated preview)`);
    onReloadPreview?.();
  }

  async function handleSimulateReopen(): Promise<void> {
    const res = await bridge.simulateReopen();
    setStatusMessage(res.ok ? 'Simulated exit and reopen; verify progress restoration.' : 'Failed to simulate reopen.');
    onReloadPreview?.();
  }

  async function handleSimulateConflict(): Promise<void> {
    const res = await bridge.simulateMergeConflict({
      choose: ctx => new Promise(resolve => setPendingConflict({ ctx, resolve })),
    });
    if (res.ok && res.data) {
      setMode(bridge.getMode());
      setStatusMessage(`Conflict preview complete (resolved via ${res.data.mergeStrategy ?? 'selected'}).`);
      onReloadPreview?.();
    } else {
      setStatusMessage('Conflict preview cancelled.');
    }
  }

  function resolveConflictChoice(choice: MergeConflictResolution | null): void {
    if (!pendingConflict) return;
    const { resolve } = pendingConflict;
    setPendingConflict(null);
    resolve(choice);
  }

  return (
    <div
      data-testid="cloud-preview-self-check-bar"
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        padding: '8px 12px',
        background: '#f8fafc',
        borderBottom: '1px solid #e2e8f0',
        fontSize: 12,
        color: '#0f172a',
      }}
    >
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <span style={{ fontWeight: 600, color: '#0369a1' }}>Preview Self-Check</span>
          <span
            style={{
              padding: '2px 7px',
              borderRadius: 999,
              background: '#e0f2fe',
              color: '#0369a1',
              fontSize: 11,
              fontWeight: 600,
            }}
          >
            Isolated preview · No prod analytics
          </span>
          {(enabledCapabilities.auth || enabledCapabilities.cloudSave) && (
            <div style={{ display: 'inline-flex', gap: 4, background: '#e2e8f0', padding: 2, borderRadius: 8 }}>
              {PERSONA_OPTIONS.map((item) => (
                <Button
                  key={item.mode}
                  disabled={Boolean(pendingConflict)}
                  type="button"
                  data-testid={`preview-persona-${item.mode}`}
                  onClick={() => void handleSwitchIdentity(item.mode)}
                  style={{
                    border: 0,
                    borderRadius: 6,
                    padding: '4px 8px',
                    fontSize: 12,
                    cursor: 'pointer',
                    fontWeight: mode === item.mode ? 600 : 400,
                    background: mode === item.mode ? '#0f172a' : 'transparent',
                    color: mode === item.mode ? '#ffffff' : '#475569',
                  }}
                >
                  {item.label}
                </Button>
              ))}
            </div>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          {enabledCapabilities.cloudSave && (
            <>
              <Button
                type="button"
                disabled={Boolean(pendingConflict)}
                data-testid="preview-simulate-reopen"
                onClick={() => void handleSimulateReopen()}
                style={{
                  border: '1px solid #cbd5e1',
                  background: '#ffffff',
                  color: '#0f172a',
                  borderRadius: 8,
                  padding: '4px 10px',
                  fontSize: 12,
                  cursor: 'pointer',
                }}
              >
                Simulate reopen
              </Button>
              <Button
                type="button"
                disabled={Boolean(pendingConflict)}
                data-testid="preview-simulate-conflict"
                onClick={() => void handleSimulateConflict()}
                style={{
                  border: '1px solid #cbd5e1',
                  background: '#ffffff',
                  color: '#0f172a',
                  borderRadius: 8,
                  padding: '4px 10px',
                  fontSize: 12,
                  cursor: 'pointer',
                }}
              >
                Simulate conflict
              </Button>
            </>
          )}

          {enabledCapabilities.customAnalytics && (
            <Button
              type="button"
              data-testid="preview-metrics-drawer-toggle"
              onClick={() => setDrawerOpen((prev) => !prev)}
              style={{
                border: '1px solid #c7d2fe',
                background: drawerOpen ? '#4f46e5' : '#eef2ff',
                color: drawerOpen ? '#ffffff' : '#3730a3',
                borderRadius: 8,
                padding: '4px 10px',
                fontSize: 12,
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              Preview metrics ({metrics.length})
            </Button>
          )}
        </div>
      </div>

      {statusMessage && (
        <div data-testid="preview-self-check-status" style={{ fontSize: 11.5, color: '#047857' }}>
          {statusMessage}
        </div>
      )}

      {drawerOpen && enabledCapabilities.customAnalytics && (
        <div
          data-testid="preview-metrics-drawer"
          style={{
            background: '#ffffff',
            border: '1px solid #e2e8f0',
            borderRadius: 10,
            padding: '8px 10px',
            maxHeight: 160,
            overflowY: 'auto',
          }}
        >
          <div style={{ fontWeight: 600, marginBottom: 6, color: '#334155' }}>
            Live preview metrics (environment: preview)
          </div>
          {metrics.length === 0 ? (
            <div style={{ color: '#94a3b8' }}>No events captured yet. Play in preview to trigger custom events.</div>
          ) : (
            <ul style={{ margin: 0, paddingLeft: 16 }}>
              {metrics.map((m, idx) => (
                <li key={`${m.name}-${idx}`} style={{ marginBottom: 4 }}>
                  <b>{m.name}</b> · hit #{m.count}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {pendingConflict && (
        <div
          data-testid="preview-conflict-modal"
          style={{
            background: '#ffffff',
            border: '1px solid #cbd5e1',
            borderRadius: 12,
            padding: 12,
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
          }}
        >
          <div style={{ fontWeight: 600 }}>Two saves detected — choose which progress to keep</div>
          <div>Cloud · {Object.values(pendingConflict.ctx.cloud)[0]?.summary ?? Object.keys(pendingConflict.ctx.cloud).join(', ')}</div>
          <div>Guest · {Object.values(pendingConflict.ctx.guest)[0]?.summary ?? Object.keys(pendingConflict.ctx.guest).join(', ')}</div>
          <div style={{ display: 'flex', gap: 8 }}>
            <Button
              type="button"
              onClick={() => resolveConflictChoice({ strategy: 'keep_cloud' })}
              style={{ flex: 1, padding: '8px 10px', borderRadius: 8, border: '1px solid #0f172a', background: '#0f172a', color: '#fff', cursor: 'pointer' }}
            >
              Keep cloud save
            </Button>
            <Button
              type="button"
              onClick={() => resolveConflictChoice({ strategy: 'keep_guest' })}
              style={{ flex: 1, padding: '8px 10px', borderRadius: 8, border: '1px solid #cbd5e1', background: '#fff', color: '#0f172a', cursor: 'pointer' }}
            >
              Keep local progress
            </Button>
            <Button type="button" variant="plain" onClick={() => resolveConflictChoice(null)}>Cancel</Button>
          </div>
        </div>
      )}
    </div>
  );
};
