import { Dialog } from '@base-ui/react/dialog';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { HTML_COMMUNITY_BRAND_NAME } from '../../../../shared/html-community';
import { MCP_STATUS_API, type McpHttpStatus } from '../../../../shared/mcp-http';
import { FileDropPhysics } from '../../components/ui/file-drop-physics';
import { studioApiFetch } from '../../utils/studioApiFetch';
import { useI18n } from '../../i18n/I18n';
import { RemixIcon } from '../../icons/RemixIcons';
import { useIntegrationInfo } from '../useIntegrationInfo';
import heroBackdropArt from './hero-backdrop.jpg';
import { buildHtmlCommunityMcpSnippets, type HtmlMcpTabId } from './htmlCommunityMcp';
import { extractDroppedFiles } from './htmlDropIngestion';

const MCP_TABS: ReadonlyArray<{ id: HtmlMcpTabId; icon: string; label: string; hint: string }> = [
  {
    id: 'remote',
    icon: 'plug-line',
    label: 'Cloud Remote MCP',
    hint: 'Connect any cloud or remote MCP client over Streamable HTTP; mint a Bearer token in MCP Settings when auth is enabled.',
  },
  {
    id: 'prompt',
    icon: 'code-s-slash-line',
    label: 'Full Agent Prompt',
    hint: 'Connects your Agent to the live MCP endpoint and workflow guide',
  },
  {
    id: 'local',
    icon: 'code-s-slash-line',
    label: 'Local Stdio',
    hint: 'Add this stdio configuration to your local AI editor MCP settings to connect directly to this workspace.',
  },
  {
    id: 'cli',
    icon: 'terminal-box-line',
    label: 'CLI One-Liner',
    hint: 'Cloud Remote MCP',
  },
];

type HtmlCommunityHeroProps = {
  hasDetailOpen: boolean;
  dragging: boolean;
  mcpModalOpen: boolean;
  onDragOver: () => void;
  onDragLeave: () => void;
  onClearDragState?: () => void;
  onDropFiles: (dataTransfer: DataTransfer | null) => void;
  onSelectFiles: (files: File[]) => void;
  onOpenUpload: () => void;
  onOpenPasteUpload?: () => void;
  onOpenMcpModal: () => void;
  onCloseMcpModal: () => void;
  onOpenMcpSettings: () => void;
};

export function HtmlCommunityHero({
  hasDetailOpen,
  dragging,
  mcpModalOpen,
  onDragOver,
  onDragLeave,
  onClearDragState,
  onDropFiles,
  onSelectFiles,
  onOpenUpload,
  onOpenPasteUpload,
  onOpenMcpModal,
  onCloseMcpModal,
  onOpenMcpSettings,
}: HtmlCommunityHeroProps) {
  const { t } = useI18n();
  const [mcpTab, setMcpTab] = useState<HtmlMcpTabId>('remote');
  const [copiedMcp, setCopiedMcp] = useState(false);
  const [copiedEndpoint, setCopiedEndpoint] = useState(false);
  const [mcpStatus, setMcpStatus] = useState<McpHttpStatus | null>(null);
  const { info: integrationInfo } = useIntegrationInfo();

  const handleBatchComplete = useCallback((files: File[]) => {
    onClearDragState?.();
    onSelectFiles(files);
  }, [onClearDragState, onSelectFiles]);

  const dropLabels = useMemo(() => ({
    dropIdle: t('Drop .html, folder, or .zip here'),
    dropActive: t('Drop to upload'),
    chooseFilesAria: t('Choose HTML or ZIP files to upload'),
    upToFiles: (max: number) => t('Up to {max} files', { max }),
    doneProgress: (done: number, total: number) => t('{done} of {total} done', { done, total }),
    uploaded: t('Ready'),
    uploading: t('Parsing'),
    failed: t('Could not read this file. Click to retry.'),
    skipped: (count: number, maxMb: number) => t('{count} files skipped (unsupported type or over {maxMb} MB)', { count, maxMb }),
    maxFilesReached: (max: number) => t('Only {max} files at a time', { max }),
    retryAria: (name: string) => t('Retry {name}', { name }),
    removeAria: (name: string) => t('Remove {name}', { name }),
  }), [t]);

  useEffect(() => {
    if (!mcpModalOpen) return;
    let cancelled = false;
    void studioApiFetch(MCP_STATUS_API)
      .then(res => (res.ok ? res.json() : null))
      .then(data => {
        if (!cancelled && data && typeof data.publicEndpoint === 'string') {
          setMcpStatus(data as McpHttpStatus);
        }
      })
      .catch(() => {
        // fail-open: MCP status endpoint is optional; fall back to default endpoint config
        return null;
      });
    return () => { cancelled = true; };
  }, [mcpModalOpen]);

  const mcpSnippets = useMemo(
    () => buildHtmlCommunityMcpSnippets(integrationInfo, mcpStatus),
    [integrationInfo, mcpStatus],
  );
  const activeMcpSnippet = mcpSnippets[mcpTab];
  const activeTabMeta = MCP_TABS.find(tab => tab.id === mcpTab) ?? MCP_TABS[0]!;

  return (
    <>
      <section
        className="om-html-hero"
        aria-label={HTML_COMMUNITY_BRAND_NAME}
        data-dragging={dragging || undefined}
        onDragOver={e => { e.preventDefault(); onDragOver(); }}
        onDragLeave={onDragLeave}
        onDrop={e => {
          e.preventDefault();
          e.stopPropagation();
          onDropFiles(e.dataTransfer);
        }}
      >
        <img src={heroBackdropArt} alt="" aria-hidden="true" className="om-html-hero-backdrop-img" />
        <div className="om-html-hero-inner">
          <div className="om-html-hero-copy">
            {hasDetailOpen
              ? <div className="om-html-hero-title">{t('Free HTML Hosting & Interactive Creation Community')}</div>
              : <h1 className="om-html-hero-title">{t('Free HTML Hosting & Interactive Creation Community')}</h1>}
            <p className="om-html-hero-sub">
              {t('Explore open-source HTML works, games, prototypes, slide decks, and dashboards')}
            </p>
          </div>

          <div className="om-html-hero-drop-wrap">
            <FileDropPhysics
              title={t('Upload & Publish HTML')}
              badge={t('FREE')}
              hint={t('Supports a single .html file, a folder, or a .zip bundle')}
              accept=".html,.htm,.zip,text/html,application/zip"
              maxFiles={6}
              maxSizeMb={25}
              labels={dropLabels}
              extractDroppedFiles={extractDroppedFiles}
              onDragStateChange={isOver => {
                if (isOver) onDragOver();
                else onDragLeave();
              }}
              immediateHandoff
              onBatchComplete={handleBatchComplete}
              footer={(
                <div className="om-html-hero-strip">
                  <Button type="button" variant="plain" className="om-html-hero-strip-btn" onClick={onOpenPasteUpload ?? onOpenUpload}>
                    <RemixIcon name="code-s-slash-line" size={14} />
                    <span>{t('Paste HTML')}</span>
                  </Button>
                  <span className="om-html-hero-strip-sep" aria-hidden="true" />
                  <Button type="button" variant="plain" className="om-html-hero-strip-btn" onClick={onOpenMcpModal}>
                    <RemixIcon name="plug-line" size={14} />
                    <span>{t('Agent MCP & CLI')}</span>
                  </Button>
                </div>
              )}
            />
          </div>
        </div>
      </section>

      {mcpModalOpen && (
        <Dialog.Root open onOpenChange={next => { if (!next) onCloseMcpModal(); }}>
          <Dialog.Portal>
            <Dialog.Backdrop className="om-design-dialog-backdrop" />
            <Dialog.Popup className="om-html-mcp-dialog" aria-label={t('Agent MCP & CLI')}>
              <div className="flex shrink-0 items-center justify-between gap-2">
                <div className="grid gap-0.5">
                  <Dialog.Title className="m-0 text-sm font-bold text-text-0">{t('Agent MCP & CLI')}</Dialog.Title>
                  <Dialog.Description className="m-0 text-xs text-text-muted">
                    {t('Cloud Remote MCP')}
                  </Dialog.Description>
                </div>
                <IconButton
                  type="button"
                  size="sm"
                  variant="ghost"
                  aria-label={t('Close')}
                  onClick={onCloseMcpModal}
                  icon={<RemixIcon name="close-line" size={16} />}
                />
              </div>
              <div className="om-html-mcp-body">
                <div className="om-html-mcp-endpoint">
                  <div className="min-w-0 flex-1 grid gap-0.5">
                    <span className="text-xs font-semibold text-text-0">{t('Remote MCP (Streamable HTTP)')}</span>
                    <span className="truncate text-xs text-text-muted" title={mcpSnippets.endpoint}>
                      <code>{mcpSnippets.endpoint}</code> · {t(mcpSnippets.authRequired ? 'Bearer token required' : 'Bearer or local access')}
                    </span>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="plain"
                    className="om-html-card-primary-btn shrink-0"
                    onClick={() => {
                      // fail-open: clipboard write may be denied outside secure context
                      void navigator.clipboard.writeText(mcpSnippets.endpoint).catch(() => {});
                      setCopiedEndpoint(true);
                      setTimeout(() => setCopiedEndpoint(false), 2000);
                    }}
                  >
                    <RemixIcon name={copiedEndpoint ? 'check-line' : 'file-copy-line'} size={13} />
                    <span>{t(copiedEndpoint ? 'Copied' : 'Copy endpoint URL')}</span>
                  </Button>
                </div>
                <div className="om-html-mcp-tabs" role="tablist" aria-label={t('Agent integration mode')}>
                  {MCP_TABS.filter(tab => mcpSnippets[tab.id]).map(tab => (
                    <Button
                      key={tab.id}
                      type="button"
                      size="sm"
                      variant="plain"
                      className="om-html-mcp-tab"
                      data-active={mcpTab === tab.id || undefined}
                      onClick={() => { setMcpTab(tab.id); setCopiedMcp(false); }}
                    >
                      <RemixIcon name={tab.icon} size={13} />
                      <span>{t(tab.label)}</span>
                    </Button>
                  ))}
                </div>
                <span className="text-xs text-text-muted">{t(activeTabMeta.hint)}</span>
                <pre className="om-html-mcp-code">{activeMcpSnippet}</pre>
              </div>
              <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
                <Button
                  type="button"
                  size="md"
                  variant="plain"
                  className="om-html-card-primary-btn"
                  onClick={() => {
                    // fail-open: clipboard write may be denied outside secure context
                    void navigator.clipboard.writeText(activeMcpSnippet).catch(() => {});
                    setCopiedMcp(true);
                    setTimeout(() => setCopiedMcp(false), 2000);
                  }}
                >
                  <RemixIcon name={copiedMcp ? 'check-line' : 'file-copy-line'} size={13} />
                  <span>{t(copiedMcp ? 'Copied' : 'Copy')}</span>
                </Button>
                <Button
                  type="button"
                  size="md"
                  variant="plain"
                  className="om-html-card-primary-btn"
                  onClick={() => {
                    onCloseMcpModal();
                    onOpenMcpSettings();
                  }}
                >
                  <RemixIcon name="plug-line" size={13} />
                  <span>{t('Open MCP Settings')}</span>
                </Button>
                <Button type="button" size="md" variant="primary" onClick={onCloseMcpModal}>
                  {t('Done')}
                </Button>
              </div>
            </Dialog.Popup>
          </Dialog.Portal>
        </Dialog.Root>
      )}
    </>
  );
}
