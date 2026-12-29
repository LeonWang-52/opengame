import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import { useRef, type ChangeEvent, type DragEvent } from 'react';
import type { Model, ProviderState } from '../../../shared/gateway';
import type { DramaAdCostEstimate, WorkflowAppRunMode } from '../../../shared/workflow-apps';
import { Checkbox } from '../components/ui/Checkbox';
import { Select, type SelectOption } from '../components/ui/Select';
import { Tab, Tabs, TabsList } from '../components/ui/Tabs';
import { Tooltip } from '../components/ui/Tooltip';
import { useUnsentContent } from '../motion/unsentContent';
import { useI18n } from '../i18n/I18n';
import { RemixIcon } from '../icons/RemixIcons';
import type { CloudAccountSummary } from '../motion/AccountSettings';
import { CreationModelPicker } from '../motion/GenerationModelPickers';
import { estimateScriptMeta, fmtUsd, type DraftScriptItem } from './dramaAdHelpers';

interface DramaAdIntakePanelProps {
  readonly drafts: readonly DraftScriptItem[];
  readonly activeDraft: DraftScriptItem | null;
  readonly selectedDraftCount: number;
  readonly runMode: WorkflowAppRunMode;
  readonly modelPresetId: string;
  readonly modelSelectOptions: readonly SelectOption[];
  readonly pickerImageModels: readonly Model[];
  readonly pickerVideoModels: readonly Model[];
  readonly liveImageModels: readonly Model[];
  readonly liveVideoModels: readonly Model[];
  readonly selectedImageModel: Model | undefined;
  readonly selectedVideoModel: Model | undefined;
  readonly previewCatalogNeeded: boolean;
  readonly catalogProviders: readonly ProviderState[];
  readonly unifiedCloudOnly: boolean;
  readonly accountPrompt: 'sign-in' | 'upgrade' | undefined;
  readonly account: CloudAccountSummary | null;
  readonly modelProvidersEnabled: boolean;
  readonly adaptationNote: string;
  readonly showNoteBox: boolean;
  readonly liveEstimate: Pick<DramaAdCostEstimate, 'stageNowUsd' | 'remainingAfterApprovalUsd'> | null;
  readonly submitting: boolean;
  readonly onAddBlankDraft: () => void;
  readonly onSelectDraft: (id: string) => void;
  readonly onToggleDraftSelected: (id: string, selected: boolean) => void;
  readonly onUpdateActiveDraft: (patch: Partial<Pick<DraftScriptItem, 'title' | 'script'>>) => void;
  readonly onRemoveActiveDraft: () => void;
  readonly onFilesSelected: (files: FileList | null) => void;
  readonly onRunModeChange: (mode: WorkflowAppRunMode) => void;
  readonly onChooseImageModel: (id: string) => void;
  readonly onChooseVideoModel: (id: string) => void;
  readonly onChooseModelPreset: (presetId: string) => void;
  readonly onLockedModelClick: (model: Model, modality: 'image' | 'video') => void;
  readonly onOpenModelSettings?: () => void;
  readonly onConfigureProvider?: (providerId: string) => void;
  readonly onOpenPricing: () => void;
  readonly onToggleNoteBox: () => void;
  readonly onAdaptationNoteChange: (value: string) => void;
  readonly onSubmitBatch: () => void;
}

export function DramaAdIntakePanel({
  drafts,
  activeDraft,
  selectedDraftCount,
  runMode,
  modelPresetId,
  modelSelectOptions,
  pickerImageModels,
  pickerVideoModels,
  liveImageModels,
  liveVideoModels,
  selectedImageModel,
  selectedVideoModel,
  previewCatalogNeeded,
  catalogProviders,
  unifiedCloudOnly,
  accountPrompt,
  account,
  modelProvidersEnabled,
  adaptationNote,
  showNoteBox,
  liveEstimate,
  submitting,
  onAddBlankDraft,
  onSelectDraft,
  onToggleDraftSelected,
  onUpdateActiveDraft,
  onRemoveActiveDraft,
  onFilesSelected,
  onRunModeChange,
  onChooseImageModel,
  onChooseVideoModel,
  onChooseModelPreset,
  onLockedModelClick,
  onOpenModelSettings,
  onConfigureProvider,
  onOpenPricing,
  onToggleNoteBox,
  onAdaptationNoteChange,
  onSubmitBatch,
}: DramaAdIntakePanelProps) {
  const { t } = useI18n();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  useUnsentContent(() => Boolean(adaptationNote.trim()) || drafts.some(item => item.script.trim() || item.title.trim()));
  const noteAreaRef = useRef<HTMLTextAreaElement | null>(null);

  const activeDraftMeta = activeDraft
    ? estimateScriptMeta(activeDraft.script)
    : { roles: [], turns: 0, sec: 0 };

  const draftTitle = (draft: DraftScriptItem) =>
    draft.title.trim() || t('Script {num}', { num: drafts.indexOf(draft) + 1 });

  const renderDraftCheckbox = (draft: DraftScriptItem) => (
    <Checkbox
      checked={draft.selected}
      aria-label={t('Select script {title}', { title: draftTitle(draft) })}
      onCheckedChange={(selected) => onToggleDraftSelected(draft.id, selected)}
    />
  );

  const handleFileInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    onFilesSelected(event.target.files);
    event.target.value = '';
  };

  const handleDrop = (event: DragEvent<HTMLButtonElement>) => {
    event.preventDefault();
    onFilesSelected(event.dataTransfer.files);
  };

  return (
    <section className="od-wa-pane od-wa-intake" aria-label={t('Script Intake')}>
      <div className="od-wa-pane-head">
        <span className="od-wa-pane-title">
          <span className="od-wa-step-num od-wa-mono">1</span>
          <span className="od-wa-pane-title-text">{t('Script Intake')}</span>
        </span>
        <div className="od-wa-head-actions">
          <Button
            variant="ghost"
            size="sm"
            type="button"
            icon={<RemixIcon name="add-line" size={13} />}
            onClick={onAddBlankDraft}
          >
            {t('New script')}
          </Button>
        </div>
      </div>

      <div className="od-wa-pane-scroll">
        <input
          ref={fileInputRef}
          type="file"
          accept=".docx,.txt,.md,text/plain,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
          multiple
          className="od-wa-file-input"
          onChange={handleFileInputChange}
        />
        <Button
          variant="plain"
          type="button"
          className="od-wa-drop-strip"
          onClick={() => fileInputRef.current?.click()}
          onDragOver={(e) => e.preventDefault()}
          onDrop={handleDrop}
        >
          <RemixIcon name="upload-2-line" size={14} />
          <span>{t('Drop DOCX / TXT · Auto-split batch')}</span>
        </Button>

        {drafts.length > 1 && (
          <div className="od-wa-draft-list">
            {drafts.map((item) => {
              const meta = estimateScriptMeta(item.script);
              return (
                <div key={item.id} className="od-wa-draft-row" data-active={item.id === activeDraft?.id}>
                  {renderDraftCheckbox(item)}
                  <Button
                    variant="plain"
                    type="button"
                    className="od-wa-draft-select"
                    aria-pressed={item.id === activeDraft?.id}
                    onClick={() => onSelectDraft(item.id)}
                  >
                    <span className="od-wa-draft-name">{draftTitle(item)}</span>
                    {meta.sec > 0 && <span className="od-wa-draft-dur od-wa-mono">{`${meta.sec}s`}</span>}
                  </Button>
                </div>
              );
            })}
          </div>
        )}

        {activeDraft && (
          <div className="od-wa-editor">
            <div className="od-wa-editor-head">
              {drafts.length === 1 && renderDraftCheckbox(activeDraft)}
              <input
                type="text"
                className="od-wa-editor-title"
                value={activeDraft.title}
                onChange={(e) => onUpdateActiveDraft({ title: e.target.value })}
                aria-label={t('Script title')}
                placeholder={t('Script title')}
              />
              <Tooltip label={t('Remove')} side="left">
                <IconButton
                  variant="ghost"
                  size="sm"
                  type="button"
                  aria-label={t('Remove')}
                  icon={<RemixIcon name="delete-bin-line" size={13} />}
                  onClick={onRemoveActiveDraft}
                />
              </Tooltip>
            </div>
            <textarea
              className="od-wa-editor-body"
              value={activeDraft.script}
              onChange={(e) => onUpdateActiveDraft({ script: e.target.value })}
              aria-label={t('Script Intake')}
              placeholder={t('One line per dialogue turn: Character: Line...')}
            />
            {activeDraftMeta.turns > 0 && (
              <div className="od-wa-editor-foot">
                <span>
                  {activeDraftMeta.roles.length > 0
                    ? t('Cast: {roles}', { roles: activeDraftMeta.roles.join(', ') })
                    : t('Cast auto-detected')}
                </span>
                <span className="od-wa-mono">
                  {t('{turns} lines · ~{sec}s', { turns: activeDraftMeta.turns, sec: activeDraftMeta.sec })}
                </span>
              </div>
            )}
          </div>
        )}

        <div className="od-wa-settings">
          <div className="od-wa-field-group">
            <div className="od-wa-field-lbl">
              <span>{t('Execution mode')}</span>
              <span className="od-wa-field-dim">{t('Zero dialogue alteration')}</span>
            </div>
            <Tabs
              value={runMode}
              onValueChange={(next) => {
                if (next === 'confirm_turnaround' || next === 'auto') onRunModeChange(next);
              }}
            >
              <TabsList aria-label={t('Execution mode')} className="od-wa-tabs-list od-wa-tabs-full">
                <Tab value="confirm_turnaround" className="od-wa-tab">{t('Review cast first')}</Tab>
                <Tab value="auto" className="od-wa-tab">{t('Full auto 24h')}</Tab>
              </TabsList>
            </Tabs>
          </div>

          {pickerImageModels.length > 0 && (
            <div className="od-wa-field-group od-wa-model-picker">
              <CreationModelPicker
                models={[...pickerImageModels]}
                providers={[...catalogProviders]}
                selected={selectedImageModel}
                runnableModels={unifiedCloudOnly ? liveImageModels : undefined}
                account={account}
                appearance="boxed"
                hideProvider={unifiedCloudOnly}
                suppressCampaign
                accountPrompt={accountPrompt}
                modelHeading={
                  <div className="od-wa-field-lbl">
                    <span>{t('Turnaround image model')}</span>
                  </div>
                }
                disabled={submitting}
                onChoose={onChooseImageModel}
                onLockedModelClick={(model) => onLockedModelClick(model, 'image')}
                onManageProviders={modelProvidersEnabled ? onOpenModelSettings : undefined}
                onConfigureProvider={onConfigureProvider}
              />
            </div>
          )}

          <div className="od-wa-field-group od-wa-model-picker">
            {pickerVideoModels.length > 0 ? (
              <CreationModelPicker
                models={[...pickerVideoModels]}
                providers={[...catalogProviders]}
                selected={selectedVideoModel}
                runnableModels={previewCatalogNeeded ? [...liveVideoModels] : undefined}
                account={account}
                appearance="boxed"
                hideProvider={unifiedCloudOnly}
                suppressCampaign
                accountPrompt={accountPrompt}
                modelHeading={
                  <div className="od-wa-field-lbl">
                    <span>{t('Video model engine')}</span>
                    <Button
                      variant="plain"
                      type="button"
                      className="od-wa-link-accent"
                      onClick={onOpenPricing}
                    >
                      {t('Compare pricing')}
                    </Button>
                  </div>
                }
                disabled={submitting}
                onChoose={onChooseVideoModel}
                onLockedModelClick={(model) => onLockedModelClick(model, 'video')}
                onManageProviders={modelProvidersEnabled ? onOpenModelSettings : undefined}
                onConfigureProvider={onConfigureProvider}
              />
            ) : (
              <>
                <div className="od-wa-field-lbl">
                  <span>{t('Video model engine')}</span>
                  <Button
                    variant="plain"
                    type="button"
                    className="od-wa-link-accent"
                    onClick={onOpenPricing}
                  >
                    {t('Compare pricing')}
                  </Button>
                </div>
                <Select
                  label={t('Video model engine')}
                  value={modelPresetId}
                  options={[...modelSelectOptions]}
                  onCommit={onChooseModelPreset}
                />
              </>
            )}
          </div>
        </div>

        <div className="od-wa-note-box">
          <Button
            variant="plain"
            type="button"
            className="od-wa-note-toggle"
            aria-expanded={showNoteBox}
            onClick={() => {
              const willOpen = !showNoteBox;
              onToggleNoteBox();
              if (willOpen) {
                window.requestAnimationFrame(() => {
                  noteAreaRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                });
              }
            }}
          >
            <span>{t('Adaptation note (optional)')}</span>
            <RemixIcon name={showNoteBox ? 'arrow-down-s-line' : 'arrow-right-s-line'} size={14} />
          </Button>
          {showNoteBox && (
            <textarea
              ref={noteAreaRef}
              className="od-wa-textarea-sm"
              value={adaptationNote}
              onChange={(e) => onAdaptationNoteChange(e.target.value)}
              placeholder={t('Example: late-night convenience store, crisp warm food macro')}
            />
          )}
        </div>
      </div>

      <div className="od-wa-pane-foot">
        <div className="od-wa-est-box">
          <span className="od-wa-field-dim">
            {runMode === 'confirm_turnaround'
              ? t('Stage 1 est. (turnaround · {count})', { count: selectedDraftCount })
              : t('Full run est. (24h auto · {count})', { count: selectedDraftCount })}
          </span>
          <span className="od-wa-est-usd od-wa-mono">
            {liveEstimate ? fmtUsd(liveEstimate.stageNowUsd) : t('Estimate unavailable')}
          </span>
        </div>
        <div className="od-wa-est-sub">
          {runMode === 'confirm_turnaround'
            ? liveEstimate && t('Remaining {usd} billed after turnaround approval · Charged on success', {
                usd: fmtUsd(liveEstimate.remainingAfterApprovalUsd),
              })
            : t('Cloud persisted 24h queue · Safe to close browser · Charged on success')}
        </div>
        <Button
          variant="primary"
          size="lg"
          type="button"
          className="od-wa-cta-full"
          loading={submitting}
          icon={<RemixIcon name="sparkling-line" size={15} />}
          disabled={submitting || selectedDraftCount === 0}
          onClick={onSubmitBatch}
        >
          {submitting
            ? t('Queueing cloud batch...')
            : runMode === 'confirm_turnaround'
              ? t('Generate turnarounds & queue ({count})', { count: selectedDraftCount })
              : t('Submit to 24h auto queue ({count})', { count: selectedDraftCount })}
        </Button>
      </div>
    </section>
  );
}
