import { Dialog } from '@base-ui/react/dialog';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import { useEffect, useState } from 'react';
import type { HtmlCommunityItem, HtmlCommunityModerationStatus } from '../../../../shared/html-community';
import { useI18n } from '../../i18n/I18n';
import { RemixIcon } from '../../icons/RemixIcons';
import { htmlCommunityClient } from './htmlCommunityClient';
import { CreatorAvatar } from './htmlCommunityVisuals';

export function HtmlCommunityModerationDrawer({
  open,
  onClose,
  onOpenPreview,
  onModerated,
}: {
  open: boolean;
  onClose: () => void;
  onOpenPreview: (id: string) => void;
  onModerated: () => void;
}) {
  const { t } = useI18n();
  const [filter, setFilter] = useState<HtmlCommunityModerationStatus | 'all'>('pending');
  const [items, setItems] = useState<HtmlCommunityItem[]>([]);
  const [pendingCount, setPendingCount] = useState(0);
  const [loading, setLoading] = useState(false);
  const [reasonById, setReasonById] = useState<Record<string, string>>({});

  const loadQueue = async (status = filter) => {
    setLoading(true);
    try {
      const res = await htmlCommunityClient.fetchModerationQueue(status);
      setItems(res.items);
      setPendingCount(res.pendingCount);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (open) void loadQueue(filter);
  }, [open, filter]);

  const decide = async (id: string, decision: 'approve' | 'feature' | 'reject') => {
    await htmlCommunityClient.reviewModeration(id, {
      decision,
      reason: decision === 'reject' ? reasonById[id]?.trim() : undefined,
    });
    await loadQueue(filter);
    onModerated();
  };

  if (!open) return null;

  return (
    <Dialog.Root open={open} onOpenChange={next => { if (!next) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Backdrop className="om-design-dialog-backdrop" />
        <Dialog.Popup className="om-html-dialog-popup" aria-label={t('Community Review Queue')}>
          <div className="flex items-center justify-between gap-3">
            <div className="grid gap-1">
              <Dialog.Title className="m-0 text-base font-bold text-text-0">
                {t('Community Review Queue')}
              </Dialog.Title>
              <Dialog.Description className="m-0 text-xs text-text-muted">
                {t('Submitted HTML pages are held in Pending until approved or featured.')}
              </Dialog.Description>
            </div>
            <IconButton
              type="button"
              variant="ghost"
              aria-label={t('Close')}
              onClick={onClose}
              icon={<RemixIcon name="close-line" size={16} />}
            />
          </div>

          <div className="om-html-sort-tabs" role="tablist">
            {(['pending', 'approved', 'featured', 'rejected', 'all'] as const).map(status => (
              <Button
                key={status}
                type="button"
                variant="plain"
                className="om-html-sort-tab"
                data-active={filter === status || undefined}
                onClick={() => setFilter(status)}
              >
                {status === 'pending' ? `${t('Pending')} (${pendingCount})` : t(status.charAt(0).toUpperCase() + status.slice(1))}
              </Button>
            ))}
          </div>

          {loading ? (
            <div className="p-4 text-center text-xs text-text-muted">{t('Loading moderation queue…')}</div>
          ) : items.length === 0 ? (
            <div className="rounded-xl bg-bg-2 p-6 text-center text-xs text-text-muted">
              {t('No submissions in this queue.')}
            </div>
          ) : (
            <div className="grid gap-3">
              {items.map(item => (
                <div key={item.id} className="grid gap-3 rounded-xl bg-bg-2 p-4">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="grid gap-1">
                      <div className="flex items-center gap-2">
                        <strong className="text-sm text-text-0">{item.title}</strong>
                        <span
                          className="om-html-status-pill"
                          data-tone={
                            item.moderationStatus === 'approved' || item.moderationStatus === 'featured'
                              ? 'success'
                              : item.moderationStatus === 'rejected'
                                ? 'danger'
                                : 'warning'
                          }
                        >
                          {item.moderationStatus}
                        </span>
                      </div>
                      <span className="flex items-center gap-1.5 text-xs text-text-muted">
                        <CreatorAvatar
                          authorId={item.authorId}
                          authorName={item.authorName}
                          avatarUrl={item.authorAvatar}
                          size="xs"
                        />
                        <span>
                          {item.authorName} · {item.category} · {item.deploymentMode}
                          {item.preflight ? ` · ${item.preflight.fileCount} ${item.preflight.fileCount === 1 ? 'file' : 'files'} (${Math.max(1, Math.round(item.preflight.totalBytes / 1024))} KB)` : ''}
                        </span>
                      </span>
                    </div>
                    <Button type="button" size="sm" variant="secondary" onClick={() => onOpenPreview(item.id)}>
                      <RemixIcon name="eye-line" size={14} />
                      <span>{t('Preview')}</span>
                    </Button>
                  </div>

                  {item.preflight && item.preflight.warnings.length > 0 && (
                    <div className="rounded-lg bg-surface p-2 text-xs text-text-0">
                      {item.preflight.warnings.join(' · ')}
                    </div>
                  )}

                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      className="om-html-input flex-1"
                      value={reasonById[item.id] ?? ''}
                      onChange={e => setReasonById(prev => ({ ...prev, [item.id]: e.target.value }))}
                      placeholder={t('Optional rejection reason…')}
                    />
                    <Button type="button" size="sm" variant="primary" onClick={() => void decide(item.id, 'approve')}>
                      <RemixIcon name="check-line" size={14} />
                      <span>{t('Approve')}</span>
                    </Button>
                    <Button type="button" size="sm" variant="secondary" onClick={() => void decide(item.id, 'feature')}>
                      <RemixIcon name="sparkling-line" size={14} />
                      <span>{t('Feature')}</span>
                    </Button>
                    <Button type="button" size="sm" variant="ghost" onClick={() => void decide(item.id, 'reject')}>
                      <RemixIcon name="close-line" size={14} />
                      <span>{t('Reject')}</span>
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
