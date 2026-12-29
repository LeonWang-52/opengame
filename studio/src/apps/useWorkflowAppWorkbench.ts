import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { isModelRunnableOnProvider } from '../../../shared/gateway';
import {
  BUILTIN_WORKFLOW_APPS,
  estimateDramaAdCost,
  findDramaAdModelPreset,
  isWorkflowAppRunTerminal,
  type WorkflowAppBootstrapInfo,
  type WorkflowAppDefinition,
  type WorkflowAppQueueScope,
  type WorkflowAppRunMode,
  type WorkflowAppRunRecord,
} from '../../../shared/workflow-apps';
import { useToast } from '../hooks/useToast';
import { useVisibilityPolling } from '../hooks/useVisibilityPolling';
import { useI18n } from '../i18n/I18n';
import { useAccountSummary } from '../motion/AccountSettings';
import { useOptionalWorkspaceChrome } from '../motion/WorkspaceFrame';
import { startAccountLogin } from '../motion/accountLogin';
import { useCloudWebMode } from '../motion/entitlementModalBus';
import { newTrackingId } from '../motion/reporting';
import { isPrivateAccountSignOutDispatch, subscribePrivateAccountChanged } from '../motion/swrCache';
import { useCloudFeatureEnabled } from '../utils/cloudFeatures';
import { isCloudSignOutDispatch } from '../utils/cloudRuntime';
import {
  CLONE_PERSONA_POOL,
  CLONE_SCENE_POOL,
  DEFAULT_SLUG,
  type DraftScriptItem,
  type DramaAdDeliverMode,
  type DramaAdQueueFilter,
  type DramaAdStageTab,
} from './dramaAdHelpers';
import { useDramaAdModels } from './useDramaAdModels';
import { useWorkflowAppSessionOwners } from './useWorkflowAppSessionOwners';
import {
  approveWorkflowAppRunsBatch,
  cancelWorkflowAppRun,
  cloneWorkflowAppVariants,
  confirmWorkflowAppRun,
  getWorkflowAppBootstrap,
  getWorkflowAppSessionMismatch,
  isWorkflowAppAuthError,
  listWorkflowAppRuns,
  listWorkflowApps,
  parseScriptFileLocally,
  rerollWorkflowAppCast,
  rerollWorkflowAppShot,
  retryWorkflowAppStitch,
  submitWorkflowAppBatch,
} from './workflowAppsClient';

export function useWorkflowAppWorkbench(slug?: string | null) {
  const { t } = useI18n();
  const activeSlug = slug?.trim() || DEFAULT_SLUG;
  const chrome = useOptionalWorkspaceChrome();
  const modelProvidersEnabled = useCloudFeatureEnabled('modelProviders');
  const cloudWeb = useCloudWebMode();
  const { account } = useAccountSummary({ eager: cloudWeb });

  const [apps, setApps] = useState<WorkflowAppDefinition[]>([...BUILTIN_WORKFLOW_APPS]);
  const [bootstrap, setBootstrap] = useState<WorkflowAppBootstrapInfo | null>(null);
  const models = useDramaAdModels(account, bootstrap?.modelPresets);
  const [runs, setRuns] = useState<WorkflowAppRunRecord[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [authRequired, setAuthRequired] = useState(false);
  const toast = useToast();
  const { showToast } = toast;
  const notify = useCallback((message: string) => showToast(message, 'info'), [showToast]);
  const [submitting, setSubmitting] = useState(false);

  const [drafts, setDrafts] = useState<DraftScriptItem[]>([
    { id: 'initial', title: '', script: '', selected: true },
  ]);
  const [activeDraftId, setActiveDraftId] = useState('initial');
  const [runMode, setRunMode] = useState<WorkflowAppRunMode>('confirm_turnaround');
  const [adaptationNote, setAdaptationNote] = useState('');
  const [showNoteBox, setShowNoteBox] = useState(false);

  const [queueScope, setQueueScope] = useState<WorkflowAppQueueScope>('team');
  const [queueFilter, setQueueFilter] = useState<DramaAdQueueFilter>('all');
  const [queueOpen, setQueueOpen] = useState(false);
  const [stageOpen, setStageOpen] = useState(false);
  const queueButtonRef = useRef<HTMLButtonElement>(null);
  const pendingRunIds = useRef(new Set<string>());
  // Polling the queue must not invalidate an in-flight bootstrap or app list.
  const appsVersion = useRef(0);
  const bootstrapVersion = useRef(0);
  const refreshVersion = useRef(0);
  const reloadInFlightRef = useRef<Promise<void> | null>(null);

  const [stageTab, setStageTab] = useState<DramaAdStageTab>('delivery');
  const [deliverMode, setDeliverMode] = useState<DramaAdDeliverMode>('final');
  const [castAdjustNote, setCastAdjustNote] = useState('');
  const [viewingCastVersion, setViewingCastVersion] = useState<number | null>(null);
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);

  const [cloneModalOpen, setCloneModalOpen] = useState(false);
  const [cloneCount, setCloneCount] = useState<number>(5);
  const [cloneScenes, setCloneScenes] = useState<string[]>([...CLONE_SCENE_POOL]);
  const [clonePersonas, setClonePersonas] = useState<string[]>([...CLONE_PERSONA_POOL]);

  const [exportModalOpen, setExportModalOpen] = useState(false);
  const [exportIncludes, setExportIncludes] = useState<string[]>(['clean', 'raw_clips', 'subs', 'film', 'cast']);
  const [pricingModalOpen, setPricingModalOpen] = useState(false);

  const [formTitle, setFormTitleState] = useState('');
  const [formValues, setFormValuesState] = useState<Record<string, string>>({});
  const schemaFormDirtyRef = useRef(false);
  const {
    dramaDraftSessionOwner,
    schemaFormSessionOwner,
    schemaFormOwnerRef,
    runActionSessionOwner,
    queueActionSessionOwner,
  } = useWorkflowAppSessionOwners({
    bootstrap, account, drafts, adaptationNote, stageOpen, queueOpen, schemaFormDirty: schemaFormDirtyRef.current,
  });

  const setFormTitle: typeof setFormTitleState = useCallback((next) => {
    schemaFormDirtyRef.current = true;
    setFormTitleState(next);
  }, []);

  const setFormValues: typeof setFormValuesState = useCallback((next) => {
    schemaFormDirtyRef.current = true;
    setFormValuesState(next);
  }, []);

  const activeApp = useMemo(
    () => apps.find((item) => item.slug === activeSlug) ?? BUILTIN_WORKFLOW_APPS[0],
    [apps, activeSlug],
  );
  const activeDraft = useMemo(
    () => drafts.find((item) => item.id === activeDraftId) ?? drafts[0] ?? null,
    [drafts, activeDraftId],
  );
  const selectedRun = useMemo(
    () => runs.find((r) => r.runId === selectedRunId) ?? runs[0] ?? null,
    [runs, selectedRunId],
  );

  const refreshApps = useCallback(async () => {
    const version = ++appsVersion.current;
    try {
      const list = await listWorkflowApps();
      if (version === appsVersion.current && list.length > 0) setApps(list);
    } catch (error) {
      if (version !== appsVersion.current) return;
      if (isWorkflowAppAuthError(error)) {
        setAuthRequired(true);
        return;
      }
      showToast(error instanceof Error ? error.message : String(error));
    }
  }, [showToast]);

  const refreshBootstrap = useCallback(async () => {
    const version = ++bootstrapVersion.current;
    try {
      const info = await getWorkflowAppBootstrap(activeSlug);
      if (version === bootstrapVersion.current) setBootstrap(info);
    } catch (error) {
      if (version !== bootstrapVersion.current) return;
      if (isWorkflowAppAuthError(error)) setAuthRequired(true);
    }
  }, [activeSlug]);

  const pollRuns = useCallback(async () => {
    const version = ++refreshVersion.current;
    try {
      const list = await listWorkflowAppRuns(activeSlug, { limit: 100, scope: queueScope });
      if (version !== refreshVersion.current) return;
      setAuthRequired(false);
      setRuns(list);
      setSelectedRunId((prev) => (prev && list.some((item) => item.runId === prev) ? prev : list[0]?.runId ?? null));
    } catch (error) {
      if (version !== refreshVersion.current) return;
      if (isWorkflowAppAuthError(error)) {
        setAuthRequired(true);
        return;
      }
      showToast(error instanceof Error ? error.message : String(error));
    }
  }, [activeSlug, queueScope, showToast]);

  const reloadWorkspace = useCallback(
    (force = false) => {
      if (!force && reloadInFlightRef.current) return reloadInFlightRef.current;
      const promise = Promise.all([refreshApps(), refreshBootstrap(), pollRuns()])
        .then(() => undefined)
        .finally(() => {
          if (reloadInFlightRef.current === promise) reloadInFlightRef.current = null;
        });
      reloadInFlightRef.current = promise;
      return promise;
    },
    [refreshApps, refreshBootstrap, pollRuns],
  );

  const refreshManual = useCallback(() => {
    void Promise.all([refreshBootstrap(), pollRuns()]);
  }, [refreshBootstrap, pollRuns]);

  const invalidateWorkspace = useCallback(() => {
    appsVersion.current += 1;
    bootstrapVersion.current += 1;
    refreshVersion.current += 1;
    reloadInFlightRef.current = null;
  }, []);

  useEffect(() => {
    void refreshApps();
    void refreshBootstrap();
    return invalidateWorkspace;
  }, [refreshApps, refreshBootstrap, invalidateWorkspace]);

  useEffect(() => {
    void pollRuns();
    return () => {
      refreshVersion.current += 1;
    };
  }, [pollRuns]);

  const signedInIdentity = account?.state === 'signed-in'
    ? `${account.userId ?? account.user?.email ?? 'signed-in'}:${account.activeWorkspace?.id ?? ''}`
    : null;
  const prevSignedInIdentityRef = useRef<string | null>(signedInIdentity);
  const lastAuthRecoveryIdentityRef = useRef<string | null>(null);

  useEffect(() => {
    const prev = prevSignedInIdentityRef.current;
    prevSignedInIdentityRef.current = signedInIdentity;
    if (!signedInIdentity) {
      lastAuthRecoveryIdentityRef.current = null;
      return;
    }
    const newlySignedIn = prev !== signedInIdentity;
    const recoveringBanner = authRequired && lastAuthRecoveryIdentityRef.current !== signedInIdentity;
    if (newlySignedIn || recoveringBanner) {
      lastAuthRecoveryIdentityRef.current = signedInIdentity;
      setAuthRequired(false);
      // An in-flight focus refresh may still belong to the guest.
      void reloadWorkspace(newlySignedIn);
    }
  }, [signedInIdentity, authRequired, reloadWorkspace]);

  useEffect(() => subscribePrivateAccountChanged(() => {
    if (isCloudSignOutDispatch() || isPrivateAccountSignOutDispatch()) {
      invalidateWorkspace();
      lastAuthRecoveryIdentityRef.current = null;
      setApps([...BUILTIN_WORKFLOW_APPS]);
      setRuns([]);
      setBootstrap(null);
      setAuthRequired(true);
      return;
    }
    lastAuthRecoveryIdentityRef.current = null;
    setAuthRequired(false);
    void reloadWorkspace(true);
  }), [invalidateWorkspace, reloadWorkspace]);

  useEffect(() => {
    if (!authRequired) return;
    const retryOnReturn = () => {
      if (!document.hidden) void reloadWorkspace();
    };
    window.addEventListener('focus', retryOnReturn);
    document.addEventListener('visibilitychange', retryOnReturn);
    return () => {
      window.removeEventListener('focus', retryOnReturn);
      document.removeEventListener('visibilitychange', retryOnReturn);
    };
  }, [authRequired, reloadWorkspace]);

  useEffect(() => {
    if (activeApp.uiMode !== 'schema_form') return;
    const defaults: Record<string, string> = {};
    for (const field of activeApp.config.fields ?? []) {
      defaults[field.key] = activeApp.config.sampleInput?.values?.[field.key] ?? field.defaultValue ?? '';
    }
    schemaFormDirtyRef.current = false;
    schemaFormOwnerRef.current = null;
    setFormValuesState(defaults);
    setFormTitleState(activeApp.config.sampleInput?.title ?? activeApp.name);
  }, [activeApp, schemaFormOwnerRef]);

  const hasActiveRun = useMemo(
    () => runs.some((run) => run.status === 'queued' || run.status === 'running'),
    [runs],
  );

  useVisibilityPolling(pollRuns, {
    enabled: hasActiveRun && !authRequired,
    intervalMs: 2200,
    immediate: false,
    resetKey: pollRuns,
  });

  const showRun = useCallback((run: WorkflowAppRunRecord) => {
    setSelectedRunId(run.runId);
    setViewingCastVersion(null);
    setCastAdjustNote('');
    setDeliverMode('final');
    const reviewPending =
      run.mode === 'confirm_turnaround' &&
      ['queued', 'plan', 'turnaround', 'confirm_turnaround'].includes(run.currentStep);
    if (run.status === 'succeeded') setStageTab('delivery');
    else if (run.status === 'awaiting_confirmation' || reviewPending || run.currentStep === 'turnaround') setStageTab('cast');
    else if (run.currentStep === 'shots') setStageTab('shots');
    else setStageTab('delivery');
    setStageOpen(true);
  }, []);

  useEffect(() => {
    pendingRunIds.current.clear();
    setQueueOpen(false);
    setStageOpen(false);
  }, [activeSlug]);

  useEffect(() => {
    if (activeApp.uiMode !== 'drama_ad_workbench') return;
    const pending = pendingRunIds.current;
    const ready = runs.filter((run) => {
      const final = run.state.outputs?.final;
      return pending.has(run.runId) && run.status === 'succeeded' && final?.kind === 'video' && final.url;
    });
    for (const run of runs) {
      if (isWorkflowAppRunTerminal(run.status)) pending.delete(run.runId);
      else if (run.userId === bootstrap?.userId) pending.add(run.runId);
    }
    const next = ready.find((run) => run.runId === selectedRunId) ?? ready[0];
    if (!next) return;
    if (exportModalOpen || cloneModalOpen || (stageOpen && selectedRunId !== next.runId)) {
      showToast(`${next.title} · ${t('Completed')}`, 'info');
      return;
    }
    showRun(next);
  }, [
    activeApp.uiMode, bootstrap?.userId, runs, selectedRunId, stageOpen,
    showRun, showToast, t, exportModalOpen, cloneModalOpen,
  ]);

  const applyRunChanges = (changes: WorkflowAppRunRecord[], mode: 'insert' | 'update' = 'update') => {
    refreshVersion.current += 1;
    const byId = new Map(changes.map((run) => [run.runId, run]));
    if (mode === 'insert') {
      for (const run of changes) pendingRunIds.current.add(run.runId);
      setRuns((prev) => [...changes, ...prev.filter((run) => !byId.has(run.runId))]);
    } else {
      setRuns((prev) => prev.map((run) => byId.get(run.runId) ?? run));
    }
  };

  const selectedDrafts = useMemo(() => drafts.filter((d) => d.selected && d.script.trim()), [drafts]);
  const liveEstimate = useMemo(() => {
    const preset = models.pricingRows.find(row => row.isSelected)?.preset;
    if (!preset) return null;
    const estimate = estimateDramaAdCost({ modelPresetId: preset.id, mode: runMode, count: selectedDrafts.length });
    if (estimate.unitCastUsd === preset.castUsd && estimate.unitVideoUsd === preset.videoUsd) return estimate;
    // Honor workspace-specific rates with the same batch limit as the built-in calculator.
    return {
      stageNowUsd: estimate.count * (runMode === 'confirm_turnaround' ? preset.castUsd : preset.castUsd + preset.videoUsd),
      remainingAfterApprovalUsd: estimate.count * preset.videoUsd,
    };
  }, [models.pricingRows, runMode, selectedDrafts.length]);

  const queueCounts = useMemo(() => {
    const counts = { all: runs.length, review: 0, running: 0, done: 0, error: 0 };
    for (const run of runs) {
      if (run.status === 'awaiting_confirmation') counts.review += 1;
      else if (run.status === 'queued' || run.status === 'running') counts.running += 1;
      else if (run.status === 'succeeded') counts.done += 1;
      else counts.error += 1;
    }
    return counts;
  }, [runs]);

  const activeRunCount = useMemo(() => {
    const runningInList = runs.filter((run) => run.status === 'running').length;
    if (queueScope === 'team') return runningInList;
    return bootstrap ? Math.max(runningInList, bootstrap.activeRuns) : runningInList;
  }, [runs, queueScope, bootstrap]);

  const todayCompletedCount = useMemo(() => {
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const localToday = runs.filter(
      (run) => run.status === 'succeeded' && run.updatedAtMs >= startOfToday.getTime(),
    ).length;
    return Math.max(localToday, bootstrap?.todayCompleted ?? 0);
  }, [runs, bootstrap]);

  const filteredRuns = useMemo(() => {
    if (queueFilter === 'all') return runs;
    if (queueFilter === 'review') return runs.filter((r) => r.status === 'awaiting_confirmation');
    if (queueFilter === 'running') return runs.filter((r) => r.status === 'queued' || r.status === 'running');
    if (queueFilter === 'done') return runs.filter((r) => r.status === 'succeeded');
    return runs.filter((r) => r.status === 'failed' || r.status === 'cancelled');
  }, [runs, queueFilter]);

  const draftTitle = (draft: DraftScriptItem) =>
    draft.title.trim() || t('Script {num}', { num: drafts.indexOf(draft) + 1 });

  const handleFilesSelected = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    const parsed: DraftScriptItem[] = [];
    for (const file of Array.from(files)) {
      try {
        const result = await parseScriptFileLocally(file);
        parsed.push({
          id: `draft_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          title: result.title,
          script: result.script,
          selected: true,
        });
      } catch (error) {
        showToast(error instanceof Error ? error.message : String(error));
      }
    }
    if (parsed.length > 0) {
      setDrafts((prev) => [
        ...prev.filter((draft) => draft.id !== 'initial' || draft.title || draft.script),
        ...parsed,
      ]);
      setActiveDraftId(parsed[0].id);
      notify(t('Parsed {count} script file(s) locally.', { count: parsed.length }));
    }
  };

  const addBlankDraft = () => {
    const next: DraftScriptItem = { id: `draft_${Date.now()}`, title: '', script: '', selected: true };
    setDrafts((prev) => [...prev, next]);
    setActiveDraftId(next.id);
  };

  const updateActiveDraft = (patch: Partial<Pick<DraftScriptItem, 'title' | 'script'>>) => {
    if (!activeDraft) return;
    setDrafts((prev) => prev.map((d) => (d.id === activeDraft.id ? { ...d, ...patch } : d)));
  };

  const removeActiveDraft = () => {
    if (!activeDraft) return;
    const next = drafts.filter((d) => d.id !== activeDraft.id);
    setDrafts(next);
    setActiveDraftId(next[0]?.id ?? '');
  };

  const triggerSignIn = useCallback((hookId: 'header_signin' | 'studio_generate' = 'header_signin') => {
    void startAccountLogin({ hookId, entryId: newTrackingId() }).catch((err) => {
      showToast(err instanceof Error ? err.message : String(err));
    });
  }, [showToast]);

  const reportActionError = useCallback(
    (error: unknown) => {
      const mismatch = getWorkflowAppSessionMismatch(error);
      if (mismatch) {
        if (mismatch.kind === 'workspace') {
          showToast(
            t('Your workspace changed. Refresh the page before submitting; your scripts have been kept.'),
            'error',
            'feedback',
          );
          return;
        }
        showToast(
          mismatch.label
            ? t('Account switched to {account}. Refresh the page before submitting; your scripts have been kept.', {
                account: mismatch.label,
              })
            : t('The signed-in account changed. Refresh the page before submitting; your scripts have been kept.'),
          'error',
          'feedback',
        );
        return;
      }
      showToast(error instanceof Error ? error.message : String(error));
    },
    [showToast, t],
  );

  const handleSubmitDramaBatch = async () => {
    if (authRequired) {
      triggerSignIn('studio_generate');
      return;
    }
    if (selectedDrafts.length === 0) {
      showToast(t('Select at least one script with dialogue content.'));
      return;
    }
    if (models.selectedImageModel && models.catalogProviders.length > 0 && !models.liveImageModels.some(model => model.id === models.selectedImageModel?.id)) {
      models.openLockedModelGate(models.selectedImageModel, 'image');
      return;
    }
    if (models.selectedVideoModel && models.catalogProviders.length > 0 && !isModelRunnableOnProvider(models.selectedVideoModel, models.catalogProviders)) {
      models.openLockedModelGate(models.selectedVideoModel, 'video');
      return;
    }
    setSubmitting(true);
    try {
      const imageModel = models.selectedImageModel?.modelId;
      const videoModel = models.selectedVideoModel?.modelId;
      const res = await submitWorkflowAppBatch(
        activeSlug,
        {
          mode: runMode,
          modelPresetId: models.effectivePresetId,
          ...(imageModel ? { imageModel } : {}),
          ...(videoModel ? { videoModel } : {}),
          adaptationNote: adaptationNote.trim() || undefined,
          items: selectedDrafts.map((d) => ({
            title: draftTitle(d),
            script: d.script,
            modelPresetId: models.effectivePresetId,
            ...(imageModel ? { imageModel } : {}),
            ...(videoModel ? { videoModel } : {}),
            adaptationNote: adaptationNote.trim() || undefined,
          })),
        },
        dramaDraftSessionOwner,
      );
      applyRunChanges(res.runs, 'insert');
      setQueueOpen(true);
      if (!stageOpen) setSelectedRunId(res.runs[0]?.runId ?? null);
      notify(
        t('Queued {count} script(s) into 24h cloud production ({batchId}). Safe to close this page.', {
          count: res.runs.length,
          batchId: res.batchId,
        }),
      );
    } catch (error) {
      if (isWorkflowAppAuthError(error)) {
        setAuthRequired(true);
        triggerSignIn('studio_generate');
        return;
      }
      reportActionError(error);
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmitSchemaForm = async () => {
    setSubmitting(true);
    try {
      const res = await submitWorkflowAppBatch(
        activeSlug,
        {
          mode: 'auto',
          items: [{ title: formTitle.trim() || activeApp.name, values: formValues }],
        },
        schemaFormSessionOwner,
      );
      applyRunChanges(res.runs, 'insert');
      setSelectedRunId(res.runs[0]?.runId ?? null);
      notify(t('Queued cloud run {runId}. Safe to close this page.', { runId: res.runs[0]?.runId ?? '' }));
    } catch (error) {
      reportActionError(error);
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmRun = async (run: WorkflowAppRunRecord) => {
    try {
      const updated = await confirmWorkflowAppRun(activeSlug, run.runId, castAdjustNote, runActionSessionOwner);
      setCastAdjustNote('');
      applyRunChanges([updated]);
      setStageTab('shots');
      notify(t('Locked turnaround for "{title}". Rendering 6 vertical clips in cloud.', { title: updated.title }));
    } catch (error) {
      reportActionError(error);
    }
  };

  const handleBatchApprove = async () => {
    try {
      const res = await approveWorkflowAppRunsBatch(activeSlug, undefined, queueActionSessionOwner);
      if (res.approvedCount > 0) {
        applyRunChanges(res.runs);
        notify(t('Approved {count} turnaround(s) and queued video generation.', { count: res.approvedCount }));
      }
    } catch (error) {
      reportActionError(error);
    }
  };

  const handleRerollCast = async (run: WorkflowAppRunRecord) => {
    try {
      const updated = await rerollWorkflowAppCast(activeSlug, run.runId, castAdjustNote, runActionSessionOwner);
      setViewingCastVersion(null);
      applyRunChanges([updated]);
      notify(
        t('Regenerating 3:2 turnaround V{ver} for "{title}".', {
          ver: updated.state.turnaround?.version ?? 2,
          title: updated.title,
        }),
      );
    } catch (error) {
      reportActionError(error);
    }
  };

  const handleRerollShot = async (run: WorkflowAppRunRecord, shotIndex: number, retryAllFailed = false) => {
    if (models.selectedVideoModel && models.catalogProviders.length > 0 && !isModelRunnableOnProvider(models.selectedVideoModel, models.catalogProviders)) {
      models.openLockedModelGate(models.selectedVideoModel, 'video');
      return;
    }
    const nextVideoModel = models.selectedVideoModel?.modelId;
    const modelChanged = Boolean(nextVideoModel && nextVideoModel !== run.input.videoModel);
    try {
      const updated = await rerollWorkflowAppShot(
        activeSlug,
        run.runId,
        shotIndex,
        {
          videoModel: nextVideoModel,
          retryAllFailed,
        },
        runActionSessionOwner,
      );
      applyRunChanges([updated]);
      if (retryAllFailed) {
        notify(
          modelChanged && models.selectedVideoModel
            ? t('Retrying all failed clips with {model}...', { model: models.selectedVideoModel.label })
            : t('Retrying all failed clips...'),
        );
      } else if (modelChanged && models.selectedVideoModel) {
        notify(
          t('Rerolling clip {idx} with {model} (other clips preserved; auto re-stitch on completion).', {
            idx: String(shotIndex).padStart(2, '0'),
            model: models.selectedVideoModel.label,
          }),
        );
      } else {
        notify(
          t('Rerolling clip {idx} only (other clips preserved; auto re-stitch on completion).', {
            idx: String(shotIndex).padStart(2, '0'),
          }),
        );
      }
    } catch (error) {
      reportActionError(error);
    }
  };

  const handleRetryStitch = async (run: WorkflowAppRunRecord) => {
    try {
      const updated = await retryWorkflowAppStitch(activeSlug, run.runId, runActionSessionOwner);
      applyRunChanges([updated]);
      notify(t('Retrying FFmpeg stitch (free; all clips preserved)...'));
    } catch (error) {
      reportActionError(error);
    }
  };

  const handleCloneVariants = async () => {
    if (!selectedRun) return;
    try {
      const res = await cloneWorkflowAppVariants(
        activeSlug,
        selectedRun.runId,
        {
          count: cloneCount,
          scenes: cloneScenes.length > 0 ? cloneScenes : [...CLONE_SCENE_POOL],
          personas: clonePersonas.length > 0 ? clonePersonas : [...CLONE_PERSONA_POOL],
          mode: 'auto',
        },
        runActionSessionOwner,
      );
      applyRunChanges(res.runs, 'insert');
      setSelectedRunId(res.runs[0]?.runId ?? null);
      setStageOpen(false);
      setCloneModalOpen(false);
      notify(t('Queued {count} cloned variant(s) with locked dialogue.', { count: res.runs.length }));
    } catch (error) {
      reportActionError(error);
    }
  };

  const handleCancelRun = async (run: WorkflowAppRunRecord) => {
    try {
      const updated = await cancelWorkflowAppRun(activeSlug, run.runId, runActionSessionOwner);
      applyRunChanges([updated]);
    } catch (error) {
      reportActionError(error);
    }
  };

  const handleCopyShareLink = async () => {
    const url = `${window.location.origin}/apps/${encodeURIComponent(activeApp.slug)}`;
    try {
      await navigator.clipboard.writeText(url);
      notify(t('Copied share link: {url}', { url }));
    } catch {
      notify(t('Share link: {url}', { url }));
    }
  };

  const selectedRunPreset = useMemo(
    () => findDramaAdModelPreset(selectedRun?.input.modelPresetId),
    [selectedRun?.input.modelPresetId],
  );

  return {
    ...models,
    activeSlug,
    activeApp,
    chrome,
    modelProvidersEnabled,
    account,
    toast,
    authRequired,
    submitting,
    runs,
    filteredRuns,
    selectedRun,
    selectedRunPreset,
    drafts,
    setDrafts,
    activeDraft,
    setActiveDraftId,
    selectedDraftCount: selectedDrafts.length,
    runMode,
    setRunMode,
    adaptationNote,
    setAdaptationNote,
    showNoteBox,
    setShowNoteBox,
    liveEstimate,
    queueScope,
    setQueueScope,
    queueFilter,
    setQueueFilter,
    queueCounts,
    queueOpen,
    setQueueOpen,
    stageOpen,
    setStageOpen,
    queueButtonRef,
    activeRunCount,
    todayCompletedCount,
    concurrencyLimit: bootstrap?.concurrencyLimit ?? 3,
    stageTab,
    setStageTab,
    deliverMode,
    setDeliverMode,
    castAdjustNote,
    setCastAdjustNote,
    viewingCastVersion,
    setViewingCastVersion,
    lightboxUrl,
    setLightboxUrl,
    cloneModalOpen,
    setCloneModalOpen,
    cloneCount,
    setCloneCount,
    cloneScenes,
    setCloneScenes,
    clonePersonas,
    setClonePersonas,
    exportModalOpen,
    setExportModalOpen,
    exportIncludes,
    setExportIncludes,
    pricingModalOpen,
    setPricingModalOpen,
    formTitle,
    setFormTitle,
    formValues,
    setFormValues,
    showRun,
    refreshManual,
    addBlankDraft,
    updateActiveDraft,
    removeActiveDraft,
    handleFilesSelected,
    triggerSignIn,
    handleSubmitDramaBatch,
    handleSubmitSchemaForm,
    handleConfirmRun,
    handleBatchApprove,
    handleRerollCast,
    handleRerollShot,
    handleRetryStitch,
    handleCloneVariants,
    handleCancelRun,
    handleCopyShareLink,
  };
}
