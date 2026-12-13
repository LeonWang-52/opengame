import { Component, type ReactNode } from 'react';
import { captureStudioRenderCrash, rememberStudioCrashFrame } from '@openmotion/observability/browser';
import { SettingsError } from './settingsPrimitives';
import { recordBrowserDiagnostic } from './diagnostics';

/** Settings failures must not unmount the editor or discard staged edits. */
export class SettingsSurfaceBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError(error: unknown) {
    rememberStudioCrashFrame(error);
    return { failed: true };
  }
  componentDidCatch(error: unknown) {
    const site = captureStudioRenderCrash(error, 'SettingsSurfaceBoundary');
    recordBrowserDiagnostic('settings_error', 'Settings render failed', site, 'settings_error:' + site);
  }
  render() {
    return this.state.failed ? <SettingsError retry={() => this.setState({ failed: false })} /> : this.props.children;
  }
}
