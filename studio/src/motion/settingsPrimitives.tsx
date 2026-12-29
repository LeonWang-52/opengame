import { EmptyState } from "../components/ui/EmptyState";
import { Tooltip } from "../components/ui/Tooltip";
import { useState, type ReactNode } from 'react';
import { Dialog } from '@base-ui/react/dialog';
import { providerArtwork } from './providerArtwork';
import { modelBrandId } from '../../../packages/design-system/index.js';
import type { ProviderConnection } from '../../../shared/provider-directory';
import { RemixIcon } from '../icons/RemixIcons';
import { useI18n } from '../i18n/I18n';
import { Skeleton } from '../components/ui/Skeleton';

export function SettingsLoading() {
  const { t } = useI18n();
  return <div className="om-settings-loading" role="status" aria-label={t('Loading settings…')}><Skeleton style={{ width: '40%', height: 28 }} /><Skeleton style={{ width: '100%', height: 120 }} /><Skeleton style={{ width: '100%', height: 180 }} /></div>;
}
export function SettingsError({ retry }: { retry: () => void }) {
  const { t } = useI18n();
  return (
    <EmptyState
      icon="error-warning-line"
      tone="error"
      titleAs="h2"
      title={t('Could not load settings')}
      description={t('Check your connection and try again.')}
      actions={[{ label: t('Retry'), icon: 'refresh-line', onClick: retry }]}
    />
  );
}
export function SettingsDialog({ title, headerContent, onClose, children, returnFocus, className = '' }: { title: string; headerContent?: ReactNode; onClose: () => void; children: ReactNode; returnFocus?: HTMLElement | null; className?: string }) {
  const { t } = useI18n();
  return <Dialog.Root open onOpenChange={open => { if (!open) onClose(); }}><Dialog.Portal>
    <Dialog.Backdrop forceRender className="hf-overlay-backdrop om-settings-backdrop" />
    <Dialog.Popup data-feedback-modal className={`om-dialog om-settings-dialog ${className}`} finalFocus={returnFocus ? closeType => (closeType === 'mouse' || closeType === 'touch' || closeType === 'pen' ? false : returnFocus) : undefined} onKeyDown={event => event.stopPropagation()}>
      <header className="om-settings-row"><Dialog.Title className={headerContent ? "sr-only" : "om-subtitle"}>{title}</Dialog.Title>{headerContent}<Dialog.Close className="motion-icon-button" aria-label={t('Close')}><RemixIcon name="close-line" size={20} /></Dialog.Close></header>
      {children}
    </Dialog.Popup>
  </Dialog.Portal></Dialog.Root>;
}
export function Toggle({ label, checked, disabled, onChange }: { label: string; checked: boolean; disabled?: boolean; onChange: (checked: boolean) => void }) {
  return <Tooltip label={label} wrap><button type="button" className="om-switch" role="switch" aria-label={label} aria-checked={checked} disabled={disabled} onClick={() => onChange(!checked)} /></Tooltip>;
}
type ProviderAvatarProps = {
  name: string;
  provider?: Pick<ProviderConnection, 'id' | 'custom'>;
  preferMark?: boolean;
};

export function ProviderAvatar({ name, provider, preferMark }: ProviderAvatarProps) {
  const [failed, setFailed] = useState<string>();
  const { icon, markFile, src } = providerArtwork(provider?.custom ? undefined : provider?.id, preferMark);
  const hasArtwork = Boolean(src && failed !== src);
  return <span
    className="om-avatar om-provider-avatar"
    data-provider={provider?.custom ? undefined : provider?.id}
    data-brand={hasArtwork}
    data-mark={preferMark || undefined}
    data-monochrome={(preferMark && icon?.monochrome) || undefined}
    aria-hidden="true"
  >
    {src && failed !== src ? <img src={src} alt="" draggable={false} data-padded={Boolean(markFile || icon?.padded) || undefined} onError={() => setFailed(src)} />
      : icon?.symbol ? <RemixIcon name={icon.symbol} size={preferMark ? 14 : 22} /> : name.slice(0, 2).toUpperCase()}
  </span>;
}

export function ModelAvatar({ name, modelId, provider, preferMark }: ProviderAvatarProps & { modelId: string }) {
  const brandId = modelBrandId(modelId);
  return <ProviderAvatar name={name} provider={typeof brandId === 'string' ? { id: brandId, custom: false } : provider} preferMark={preferMark} />;
}
