import { createPortal } from 'react-dom';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import { Suspense, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type ReactNode, type Ref } from 'react';
import { PILOT_AGENT_ID, PILOT_RUNTIME_ID, type AgentRuntimeInfo } from '../../../shared/agent-runtimes';
import { designRoutes, findDesignScenario, isDesignScenario } from '../../../shared/design-project';
import { designClient } from '../design/designClient';
import { isReadyBuiltInTemplate, type GameCard } from '../../../shared/game-contract';
import type { GatewayStatus, Model } from '../../../shared/gateway';
import type { LocalAgent } from '../../../shared/local-agents';
import {
  findChoiceCardOriginTurn,
  modeToSuperAgentIntent,
  summarizeChoiceCardSelections,
  superAgentChatPresentation,
  superAgentIntentMeta,
  type SuperAgentActionCard,
  type SuperAgentArtifact,
  type SuperAgentChat,
  type SuperAgentChatSummary,
  type SuperAgentChoiceCardResponse,
  type SuperAgentContextTag,
  type SuperAgentDesignModuleId,
  type SuperAgentEngine,
  type SuperAgentFileOperation,
  type SuperAgentFollowUpMode,
  type SuperAgentInteractionTrack,
  type SuperAgentMessage,
  type SuperAgentPermissionMode,
  type SuperAgentPromptSegment,
  type SuperAgentQueuedMessage,
  type SuperAgentResourceAttachment,
  type SuperAgentResourceCounts,
} from '../../../shared/super-agent';
import { OpenDesignLoadingMark } from '../components/ui/OpenDesignLoadingMark';
import { Popover } from '../components/ui/Popover';
import { Select } from '../components/ui/Select';
import { Tooltip } from '../components/ui/Tooltip';
import { useI18n } from '../i18n/I18n';
import { RemixIcon } from '../icons/RemixIcons';
import { GameRemixChatNote } from './GameRemixChatNote';
import type { SuperAgentChoiceCardDraft } from './ChoiceCard';
import { readV2ShareReferral, trackV2ElementClicked, trackV2ElementViewed } from '../motion/trackingV2';
import { useOptionalWorkspaceChrome } from '../motion/WorkspaceChromeContext';
import { useV2RouteContext } from '../router/V2RouteContext';
import { normalizeStudio, sanitizeSnakeEnum, sanitizeV2EntityId } from '../../../tracking/v2/contract.ts';
import { getRemixState } from '../motion/game/gameSkins';
import { DockableModeComposer, type DockableComposerHandle } from './DockableModeComposer';
import { uploadSuperAgentFile } from './superAgentClient';
import {
  ComposerMentionMenu,
  mapResourceTabToMentionCategory,
  type ComposerCommandId,
  type ComposerMentionMenuHandle,
  type ComposerMentionMenuSource,
  type MentionMenuCategory,
} from './ComposerMentionMenu';
import {
  ComposerPromptEditor,
  type ComposerMentionTrigger,
  type ComposerPromptEditorHandle,
  type ComposerSnapshot,
} from './ComposerPromptEditor';
import {
  getStudioPromptStarters,
  getStudioRandomInspirations,
  pickNextRandomInspiration,
  resolvePromptStarterStudio,
  type StudioPromptStarter,
} from './studioPromptStarters';
import guideHandUrl from '../motion/game/art/guide-hand.webp';
import {
  bundledGames,
  communityRemixPrompt,
  composeBrief,
  coverUrl,
  gameApi,
  gameRemixIntent,
  firstSendRequestId,
  isPlayableRemixDraft,
  genreLabels,
  genrePlaceholders,
  rememberInstruction,
  settingLabels,
  styleLabels,
} from '../motion/game/gameCatalog';
import {
  buildGameContextTags,
  buildGameHiddenInstructions,
  buildGameUserPrompt,
  isBuiltInTemplateCopyInstruction,
  planRemixCopySend,
  localizedGameTitle,
  matchesDefaultGameDescription,
  toGameArtifact,
  toGameResourceAttachment,
} from '../motion/game/gameSuperAgent';
import { isExternalEmbedRemixBlocked } from '../motion/game/externalPlayableGames';
import { reportGameCreate, type LeaderboardOrigin } from '../motion/game/gameTracking';
import { openGameShareFromRemix } from './GameShareGuide';
import { gatewayRequest } from '../motion/gatewayClient';
import { inspectBridgeAgent, notifyRuntimesChanged } from '../motion/useAgentRuntimes';
import { notifyAgentsChanged } from '../motion/useLocalAgents';
import { AgentLaunchDialog } from '../motion/AgentSettings';
import { WorkspaceBack } from '../motion/WorkspaceBack';
import { AgentModelPicker } from './AgentModelPicker';
import { PromptStarterCard } from './PromptStarterCard';
import { ExternalHandoffReadyPanel, ExternalMcpHandoffPanel } from './ExternalMcpHandoffPanel';
import { GameStudioEntry } from './GameStudioEntry';
import { HostAppHandoff } from './HostAppHandoff';
import { hostAppLabel } from '../../../shared/host-default-agent';
import { compactDirLabel, isInternalManagedStorageDir } from './changedFilePaths';
import type { AccountHandoffResume } from './useAccountHandoff';
import type { SuperAgentTurnFeedbackSubmit } from './ExecutionTimeline';
import { ensureActiveLocaleNamespaces } from '../i18n/messages';
import { preloadableLazyWithChunkReload } from '../utils/chunkReload';

const LazyExecutionTimeline = preloadableLazyWithChunkReload(() =>
  Promise.all([
    import('./ExecutionTimeline'),
    ensureActiveLocaleNamespaces(['assets']).catch(() => {}),
  ]).then(([module]) => ({ default: module.ExecutionTimeline })),
);
const LazyApprovalCard = preloadableLazyWithChunkReload(() =>
  Promise.all([
    import('./ExecutionTimeline'),
    ensureActiveLocaleNamespaces(['assets']).catch(() => {}),
  ]).then(([module]) => ({ default: module.ApprovalCard })),
);

function SuspenseMountSignal({ onMount }: { onMount: () => void }) {
  const onMountRef = useRef(onMount);
  onMountRef.current = onMount;
  useEffect(() => {
    onMountRef.current();
  }, []);
  return null;
}
import {
  ResourceThumbImage,
  resourceIcon,
  resourceImagePreviewUrl,
  resourceKey,
  type ResourceCategoryTab,
} from './ResourcePickerDialog';
import {
  findSuperAgentMode,
  ModeResourceShowcase,
  type PickPromptMeta,
  type SuperAgentCreationModeId,
} from './ModeResourceShowcase';
import {
  applyModeOptionPatch,
  canChoosePlayableAd,
  buildModeContextTags,
  buildModeHiddenDirective,
  DEFAULT_MODE_COMPOSER_OPTIONS,
  designReferenceUrl,
  designScenarioOptionsPatch,
  formatModePromptPrefix,
  getModeComposerPlaceholder,
  ModeComposerControls,
  ModeComposerTopBar,
  effectiveGameOrientation,
  isPlayableAd,
  withoutImplicitPlayableAd,
  researchDesignScenario,
  visualizationDesignScenario,
  type MediaPromptExtra,
  type ModeComposerOptions,
} from './ModeComposerControls';
import type { SuperAgentMotionHandoffOptions } from '../../../shared/capability-hub';
import { CreationHome } from './CreationHome';
import { getCachedCloudDisklessMode, useIsKnownCloudGuest } from '../utils/cloudRuntime';
import { startAccountLogin } from '../motion/accountLogin';
import { currentReturnToPath, matchesAuthReturnPath } from '../motion/authRecoveryStore';
import { hasEntitlementModalListeners, openEntitlementModal } from '../motion/entitlementModalBus';
import { newTrackingId, send as sendMotionReport } from '../motion/reporting';
import { hasUntouchedExample, manualDraft, type ComposerExample } from './composerExample';

// A cloud guest's draft, kept across the sign-in page round trip started from the send button (OPEND-6277 / OPEND-6439 / OPEND-6463).
const GUEST_SEND_DRAFT_KEY = 'om:sa-guest-send-draft';
type GuestSendDraft = {
  text: string;
  example: boolean;
  gameTemplate: GameCard | null;
  modeId?: SuperAgentCreationModeId | null;
  modeOptions?: ModeComposerOptions;
  appliedMoneyDefaultPortrait?: boolean;
  returnTo?: string;
  savedAt?: number;
};

const PRIMARY_PROJECT_ARTIFACT_KINDS = new Set<SuperAgentArtifact['kind']>([
  'game-project',
  'design-project',
  'motion-project',
]);

/**
 * Selects the primary deliverable for follow-up composer copy.
 * Prioritizes primary project deliverables over supporting generated media,
 * falling back to media/other deliverables when no primary project exists.
 */
export function selectPrimaryDeliverableArtifact(
  artifacts: readonly SuperAgentArtifact[],
): SuperAgentArtifact | undefined {
  for (let i = artifacts.length - 1; i >= 0; i -= 1) {
    if (PRIMARY_PROJECT_ARTIFACT_KINDS.has(artifacts[i].kind)) {
      return artifacts[i];
    }
  }
  for (let i = artifacts.length - 1; i >= 0; i -= 1) {
    const kind = artifacts[i].kind;
    if (kind !== 'workspace-file' && kind !== 'web' && kind !== 'model-catalog') {
      return artifacts[i];
    }
  }
  return undefined;
}

function mergeSeededOptionTags(
  saved: SuperAgentContextTag[] | undefined,
  current: SuperAgentContextTag[],
  edited: ReadonlySet<string>,
  editingQueue: boolean,
): SuperAgentContextTag[] | undefined {
  if (!saved?.length) return current.length ? current : undefined;
  if (!edited.size && (editingQueue || !current.length)) return saved;
  // A module/engine change can hide fields from the original turn. Its still-visible choices survive.
  const keyOf = (tag: SuperAgentContextTag) => tag.optionKey ?? (tag.kind === 'mode' ? 'mode' : undefined);
  const groupChanged = ['mode', 'designFormat', 'designScenario', 'motionEngine', 'mediaSubMode', 'audioType', 'imageModelId', 'videoModelId', 'audioModelId']
    .some(key => edited.has(key));
  const visible = new Set(current.map(keyOf));
  const retained = saved.filter(tag => {
    if (tag.kind === 'skill') return true;
    const key = keyOf(tag);
    if (key && edited.has(key)) return false;
    return !groupChanged || (tag.kind !== 'mode' && visible.has(key));
  });
  const additions = current.filter(tag => {
    const key = keyOf(tag);
    if (editingQueue && !groupChanged && !(key && edited.has(key))) return false;
    return !retained.some(savedTag => key && keyOf(savedTag) ? keyOf(savedTag) === key : savedTag.kind === tag.kind && savedTag.label === tag.label);
  });
  return [...retained, ...additions];
}

export function resolveCreationModeEntry(
  mode: SuperAgentCreationModeId | null,
  designModule?: SuperAgentDesignModuleId | null,
): { modeId: SuperAgentCreationModeId | null; optionsPatch?: Partial<ModeComposerOptions> } {
  if (mode === 'design') {
    if (designModule && isDesignScenario(designModule)) {
      return { modeId: 'design', optionsPatch: designScenarioOptionsPatch(designModule) };
    }
    return { modeId: 'design', optionsPatch: { designFormat: 'image', imageScene: 'text-to-image' } };
  }
  if (mode === 'website') {
    return { modeId: 'design', optionsPatch: designScenarioOptionsPatch('prototype') };
  }
  if (mode === 'deck') {
    return { modeId: 'design', optionsPatch: designScenarioOptionsPatch('deck') };
  }
  if (mode === 'document') {
    return { modeId: 'design', optionsPatch: designScenarioOptionsPatch('document') };
  }
  if ((mode as string) === 'poster') {
    return { modeId: 'design', optionsPatch: designScenarioOptionsPatch('poster') };
  }
  if (mode === 'image') {
    return { modeId: 'design', optionsPatch: { designFormat: 'image', imageScene: 'text-to-image' } };
  }
  if (mode === 'motion') {
    return { modeId: 'motion', optionsPatch: { motionEngine: DEFAULT_MODE_COMPOSER_OPTIONS.motionEngine } };
  }
  if (mode === 'media') {
    return { modeId: 'media', optionsPatch: { mediaSubMode: DEFAULT_MODE_COMPOSER_OPTIONS.mediaSubMode } };
  }
  if (mode === 'audio') {
    return {
      modeId: 'audio',
      optionsPatch: {
        audioType: DEFAULT_MODE_COMPOSER_OPTIONS.audioType,
        audioModelId: DEFAULT_MODE_COMPOSER_OPTIONS.audioModelId,
      },
    };
  }
  return { modeId: mode };
}

type HomeStarter = {
  label: string;
  modeId: 'game' | 'motion' | 'design';
  options: ModeComposerOptions;
  attachment?: SuperAgentResourceAttachment;
};

// A Design project starts from one template. Keep independent files and references in order.
function keepLatestDesignTemplate(items: SuperAgentResourceAttachment[]) {
  const latest = items.findLastIndex(item => item.kind === 'design-template');
  if (latest <= 0) return items;
  return items.filter((item, index) => item.kind !== 'design-template' || index === latest);
}

function gameStarterOptions(card: StudioPromptStarter) {
  if (!card.gameTemplateId) return null;
  const game = bundledGames.find(item => item.id === card.gameTemplateId && !item.multiplayer);
  if (!game) return null;
  return {
    gameTemplate: { ...game, cover: card.coverUrl || game.cover },
    gameGenre: game.genre,
    gameOrientation: game.orientation ?? 'portrait',
  } satisfies Partial<ModeComposerOptions>;
}

// A home example supplies a self-contained submission, independent of previously visited studios.
function resolveHomeStarter(card: StudioPromptStarter): HomeStarter | null {
  const game = gameStarterOptions(card);
  if (game) {
    return { label: card.label, modeId: 'game', options: { ...DEFAULT_MODE_COMPOSER_OPTIONS, ...game } };
  }
  const preview = { title: card.label, previewUrl: card.coverUrl };
  if (card.motionTemplateId) {
    return {
      label: card.label,
      modeId: 'motion',
      options: DEFAULT_MODE_COMPOSER_OPTIONS,
      attachment: { ...preview, kind: 'motion-template', id: card.motionTemplateId },
    };
  }
  if (card.designTemplate) {
    const { id, scenario } = card.designTemplate;
    return {
      label: card.label,
      modeId: 'design',
      options: { ...DEFAULT_MODE_COMPOSER_OPTIONS, ...resolveCreationModeEntry('design', scenario).optionsPatch },
      attachment: { ...preview, kind: 'design-template', id, scenario, subtitle: scenario },
    };
  }
  return null;
}

const COMPOSER_MODES = (['research', 'visualization', 'coding', 'motion', 'audio', 'media'] satisfies SuperAgentCreationModeId[])
  .map(findSuperAgentMode)
  .filter(mode => mode !== null);

export type AgentSelection = {
  runtimeId?: string;
  engine: SuperAgentEngine;
  model: string;
  reasoning: string;
};

type MinimalFsEntry = {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  file?: (success: (file: File) => void, error?: (err: unknown) => void) => void;
  createReader?: () => { readEntries: (success: (entries: MinimalFsEntry[]) => void, error?: (err: unknown) => void) => void };
};

/** A file to upload with its path inside the picked or dropped folder (its name when it was not in one). */
type PendingUpload = { file: File; path: string };
type UploadBatchItemStatus = 'uploaded' | 'failed' | 'skipped';
type UploadBatchItem = {
  key: string;
  name: string;
  status: UploadBatchItemStatus;
  reason?: string;
  upload?: PendingUpload;
};

/** Files a turn can carry at most; the server refuses more. */
const MAX_TURN_ATTACHMENTS = 30;
/** How many dropped entries are looked at to count what did not fit. */
const MAX_DROP_SCAN = 2000;

function pendingUploads(input: File[] | FileList): PendingUpload[] {
  return Array.from(input).map(file => ({
    file,
    path: (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name,
  }));
}

/**
 * The files of a drop, folders walked recursively, keeping each file's folder path. Only the first
 * `MAX_TURN_ATTACHMENTS` are read; `skipped` and `skippedNames` record the rest so the user can be told.
 */
async function collectDroppedFiles(dataTransfer: DataTransfer | null): Promise<{ uploads: PendingUpload[]; skipped: number; skippedNames: string[] }> {
  if (!dataTransfer) return { uploads: [], skipped: 0, skippedNames: [] };
  const items = dataTransfer.items ? Array.from(dataTransfer.items) : [];
  const entryGetters = items
    .map(item => (typeof (item as unknown as { webkitGetAsEntry?: () => MinimalFsEntry | null }).webkitGetAsEntry === 'function'
      ? (item as unknown as { webkitGetAsEntry: () => MinimalFsEntry | null }).webkitGetAsEntry()
      : null))
    .filter((entry): entry is MinimalFsEntry => Boolean(entry));

  if (entryGetters.length > 0) {
    const collected: PendingUpload[] = [];
    const skippedNames: string[] = [];
    let skipped = 0;
    let scanned = 0;
    const readEntry = async (entry: MinimalFsEntry, prefix = ''): Promise<void> => {
      if (scanned >= MAX_DROP_SCAN) return;
      scanned += 1;
      if (entry.isFile && typeof entry.file === 'function') {
        if (collected.length >= MAX_TURN_ATTACHMENTS) {
          skipped += 1;
          skippedNames.push(prefix ? `${prefix}/${entry.name}` : entry.name);
          return;
        }
        const file = await new Promise<File | null>(resolve => {
          entry.file!(f => resolve(f), () => resolve(null));
        });
        if (file) collected.push({ file, path: prefix ? `${prefix}/${file.name}` : file.name });
        return;
      }
      if (entry.isDirectory && typeof entry.createReader === 'function') {
        const reader = entry.createReader();
        const dirPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
        while (scanned < MAX_DROP_SCAN) {
          const batch = await new Promise<MinimalFsEntry[]>(resolve => {
            reader.readEntries(entries => resolve(entries), () => resolve([]));
          });
          if (!batch.length) break;
          for (const child of batch) await readEntry(child, dirPrefix);
        }
      }
    };
    for (const entry of entryGetters) await readEntry(entry);
    if (collected.length > 0 || skipped > 0) return { uploads: collected, skipped, skippedNames };
  }

  const files = dataTransfer.files ? pendingUploads(dataTransfer.files) : [];
  const overflow = files.slice(MAX_TURN_ATTACHMENTS);
  return {
    uploads: files.slice(0, MAX_TURN_ATTACHMENTS),
    skipped: overflow.length,
    skippedNames: overflow.map(item => item.path),
  };
}

/** True when composer game parameters differ from a game's own genre, style, setting or layout. */
function gameOptionsDifferFrom(
  options: { gameGenre?: GameCard['genre'] | null; gameStyle?: GameCard['style'] | null; gameSetting?: GameCard['setting'] | null; gameOrientation?: GameCard['orientation'] | null },
  game: GameCard,
): boolean {
  return Boolean(
    (options.gameGenre && options.gameGenre !== game.genre)
    || (options.gameStyle && options.gameStyle !== game.style)
    || (options.gameSetting && options.gameSetting !== game.setting)
    || (options.gameOrientation && options.gameOrientation !== (game.orientation ?? 'landscape')),
  );
}

/**
 * True when the selected Agent runtime/engine is ready enough to pre-scaffold a workspace project
 * before starting Turn 1. When an engine is offline, uninstalled, or known signed-out, skip
 * pre-scaffolding so Studio does not create zombie empty drafts or emit false game_create_result events.
 */
export function canPreScaffoldForEngine(input: {
  runtimeOnline: boolean;
  agents: readonly Pick<LocalAgent, 'id' | 'installed' | 'auth'>[];
  engine: SuperAgentEngine;
}): boolean {
  if (!input.runtimeOnline) return false;
  if (input.agents.length === 0) return true;
  const selected = input.agents.find(item => item.id === input.engine);
  if (!selected) return false;
  if (!selected.installed) return false;
  if (selected.auth === 'signed-out') return false;
  return true;
}

const ZH_NO_CREATE_VERB = '(?:创建|新建|生成|建立|建|修改|改动|编辑)';
const ZH_NO_CREATE_QUALIFIER = '(?:任何|一个|个|空白|空|新的|新)';
const EN_NO_CREATE_VERB = '(?:create|creating|scaffold|scaffolding|make|making|build|building|modify|modifying|edit|editing)';
const EXPLICIT_NO_CREATE_ADVISORY_RE = new RegExp(
  [
    `(?:不要|别|勿|无需|不用|暂不|先不|先别|请勿)\\s*${ZH_NO_CREATE_VERB}(?:\\s*(?:或|或者|和|与|、|以及|并)\\s*${ZH_NO_CREATE_VERB})*\\s*(?:${ZH_NO_CREATE_QUALIFIER}\\s*)*(?:游戏|项目|工程|草稿|文件|模板|代码)`,
    '(?:只|仅|只要|只需|仅仅)\\s*(?:给|提供|要|做|回答|聊聊?)\\s*(?:建议|方案|思路|咨询|问答|分析|对比|选项)',
    `(?:do\\s+not|don['’]t|never|without)\\s+${EN_NO_CREATE_VERB}(?:\\s*(?:or|and|\\/)\\s*${EN_NO_CREATE_VERB})*\\s+(?:(?:a|an|any|the|new|empty|blank)\\s+)*(?:game|project|draft|repo|files?|code)\\b`,
    '\\badvice\\s+only\\b',
    '\\b(?:only|just)\\s+(?:give|provide|share)\\s+(?:advice|suggestions?|recommendations?|options?)\\b',
  ].join('|'),
  'i',
);

/**
 * True when the user's prompt explicitly asks for advice/Q&A only or explicitly instructs the
 * Agent not to create or modify a project. In that case Studio must never pre-scaffold a draft
 * or template copy before Turn 1.
 */
export function isExplicitNoCreateAdvisoryPrompt(text: string | null | undefined): boolean {
  const trimmed = typeof text === 'string' ? text.trim() : '';
  if (!trimmed) return false;
  return EXPLICIT_NO_CREATE_ADVISORY_RE.test(trimmed);
}

export function ConversationStream({
  catalogComposerRef,
  active = true,
  chat,
  routedChatId,
  composerScopeKey,
  homeVisit = 0,
  conversations = [],
  activeArtifacts = [],
  requestedMode = null,
  requestedModeExplicit = false,
  requestedDesignModule = null,
  browseGameTemplates = false,
  browseGameNews = false,
  isGameStudioRoute = false,
  playingGameId = null,
  externalMirrorGame = null,
  takingOverExternalGame = false,
  onTakeOverExternalGame,
  onOpenExternalMirrorPreview,
  loading,
  loadFailed,
  sending,
  stopping = false,
  modelSwitching = false,
  sidebarOpen,
  viewerOpen,
  activeViewerArtifactId = null,
  counts,
  attachments,
  draftSeed = null,
  gameTemplateSeed = null,
  agents,
  agentsLoaded = true,
  runtimes,
  runtimesLoading = false,
  onRefreshRuntimes,
  localDirectAvailable = true,
  launchHostAgent = null,
  onHostPromptCopied,
  selection,
  permissionMode,
  followUpBehavior = 'queue',
  onBack,
  onChangeRequestedMode,
  onPlayGame,
  onDeployGame,
  onRemixGame,
  onSendGamePrompt,
  latestRemixedGame = null,
  onSurpriseMe,
  onPreloadGameFeed,
  onRetryLoad,
  onOpenSidebar,
  onToggleViewer,
  onRenameChat,
  onChangeSelection,
  onChangePermissionMode,
  onSend,
  onUpdateQueued,
  onDeleteQueued,
  onSendQueuedNow,
  onStop,
  onApprove,
  onResourcesUploaded,
  onAttachmentsChange,
  onOpenArtifactId,
  onOpenChangedFile,
  onPreviewAttachment,
  onOpenFilePath,
  onOpenWebUrl,
  onCopyText,
  onNotify,
  onRateTurn,
  onRunCommand,
  onOpenAccountSettings,
  onTriggerActionCard,
  onResumeAfterAccount,
  onOpenActionCardSettings,
  onOpenInDesignStudio,
  onOpenInMotionStudio,
  onOpenMotionEditor,
  motionEditorDisabled = false,
  onOpenInAssets,
  onOpenInBrandKit,
  onOpenAgentSettings,
  onOpenRuntimeSettings,
  onOpenModelSettings,
  onOpenGameStudio,
  onOpenMcp,
  onError,
}: {
  active?: boolean;
  catalogComposerRef?: Ref<(conversationId: string, prompt: string) => void>;
  chat: SuperAgentChat | null;
  /** Route-selected chat ID; changes before `chat` finishes loading when switching conversations. */
  routedChatId?: string | null;
  /** Monotonic task scope key from the workspace; stays unchanged when a blank draft materializes in-place. */
  composerScopeKey?: number;
  conversations?: SuperAgentChatSummary[];
  activeArtifacts?: SuperAgentArtifact[];
  requestedMode?: SuperAgentCreationModeId | null;
  requestedModeExplicit?: boolean;
  homeVisit?: number;
  requestedDesignModule?: SuperAgentDesignModuleId | null;
  browseGameTemplates?: boolean;
  browseGameNews?: boolean;
  isGameStudioRoute?: boolean;
  playingGameId?: string | null;
  externalMirrorGame?: GameCard | null;
  takingOverExternalGame?: boolean;
  onTakeOverExternalGame?: (game: GameCard) => void;
  onOpenExternalMirrorPreview?: () => void;
  loading: boolean;
  loadFailed: boolean;
  sending: boolean;
  stopping?: boolean;
  modelSwitching?: boolean;
  sidebarOpen: boolean;
  viewerOpen: boolean;
  activeViewerArtifactId?: string | null;
  counts: SuperAgentResourceCounts | null;
  attachments: SuperAgentResourceAttachment[];
  draftSeed?: {
    id: number;
    text: string;
    requestId?: string;
    gameBriefRequestId?: string;
    remix?: boolean;
    hiddenInstructions?: string;
    contextTags?: SuperAgentContextTag[];
    mode?: SuperAgentCreationModeId;
    designModule?: SuperAgentDesignModuleId;
    motionOptions?: SuperAgentMotionHandoffOptions;
  } | null;
  gameTemplateSeed?: { id: number; game: GameCard } | null;
  agents: LocalAgent[];
  agentsLoaded?: boolean;
  runtimes?: AgentRuntimeInfo[];
  runtimesLoading?: boolean;
  onRefreshRuntimes?: () => void;
  localDirectAvailable?: boolean;
  /** The app (host_agent bucket) whose MCP call opened this page, when known. */
  launchHostAgent?: string | null;
  onHostPromptCopied?: (copied: boolean) => void;
  selection: AgentSelection;
  permissionMode: SuperAgentPermissionMode;
  followUpBehavior?: SuperAgentFollowUpMode;
  onBack?: () => void;
  onChangeRequestedMode?: (mode: SuperAgentCreationModeId | null, designModule?: SuperAgentDesignModuleId | null) => void;
  onPlayGame?: (game: GameCard, leaderboardOrigin?: LeaderboardOrigin) => void;
  onDeployGame?: (game: GameCard) => void;
  onRemixGame?: (game: GameCard) => void | Promise<GameCard | null | void>;
  /** Sends a ready-made edit request about one game, attaching that game whatever the draft holds. */
  onSendGamePrompt?: (artifact: SuperAgentArtifact, prompt: string) => Promise<boolean>;
  latestRemixedGame?: GameCard | null;
  onSurpriseMe?: () => void;
  onPreloadGameFeed?: () => void;
  onRetryLoad: () => void;
  onOpenSidebar: () => void;
  onToggleViewer: () => void;
  onRenameChat: (title: string) => Promise<void> | void;
  onChangeSelection: (next: AgentSelection) => void;
  onChangePermissionMode: (next: SuperAgentPermissionMode) => void;
  onSend: (
    text: string,
    meta?: {
      segments?: SuperAgentPromptSegment[];
      hiddenInstructions?: string;
      contextTags?: SuperAgentContextTag[];
      mode?: SuperAgentCreationModeId;
      workingDir?: string;
      overrideAttachments?: SuperAgentResourceAttachment[];
      initialArtifact?: Partial<SuperAgentArtifact>;
      followUpBehavior?: SuperAgentFollowUpMode;
      /** One ID for creating the game, the conversation and the first turn, so a resend finds all three again. */
      requestId?: string;
      keepDraftAttachments?: boolean;
      engine?: SuperAgentEngine;
      interactionTrack?: SuperAgentInteractionTrack;
      supportsChoiceCard?: boolean;
      choiceCardResponse?: SuperAgentChoiceCardResponse;
    },
  ) => Promise<boolean>;
  onUpdateQueued?: (
    queueId: string,
    patch: {
      text: string;
      segments?: SuperAgentPromptSegment[];
      attachments: SuperAgentResourceAttachment[];
      contextTags?: SuperAgentContextTag[];
      hiddenInstructions?: string;
      mode?: SuperAgentCreationModeId | null;
      workingDir?: string;
    },
  ) => Promise<boolean>;
  onDeleteQueued?: (queueId: string) => Promise<void> | void;
  onSendQueuedNow?: (queueId: string) => Promise<void> | void;
  onStop: () => void;
  onApprove: (approvalId: string, accepted: boolean, alwaysAllow?: boolean) => void;
  onResourcesUploaded?: () => void;
  onAttachmentsChange: (next: SuperAgentResourceAttachment[]) => void;
  onOpenArtifactId: (artifactId: string) => void;
  onOpenChangedFile?: (file: SuperAgentFileOperation) => void;
  onPreviewAttachment: (attachment: SuperAgentResourceAttachment) => void;
  onOpenFilePath?: (filePath: string, label?: string) => void;
  onOpenWebUrl?: (url: string) => void;
  onCopyText: (text: string) => void;
  onNotify?: (message: string, tone?: 'info' | 'error') => void;
  onRateTurn?: (input: SuperAgentTurnFeedbackSubmit) => Promise<void> | void;
  onRunCommand?: (command: ComposerCommandId) => void;
  onOpenAccountSettings?: () => void;
  onTriggerActionCard?: (card: SuperAgentActionCard) => void;
  onResumeAfterAccount?: AccountHandoffResume;
  onOpenActionCardSettings?: (card: SuperAgentActionCard, target: 'account' | 'api_key') => void;
  onOpenInDesignStudio?: (projectId: string) => void;
  onOpenInMotionStudio?: (projectId: string) => void;
  onOpenMotionEditor?: (projectId: string) => void;
  motionEditorDisabled?: boolean;
  onOpenInAssets?: (assetId: string, versionId?: string) => void;
  onOpenInBrandKit?: (kitId?: string) => void;
  onOpenAgentSettings: () => void;
  onOpenRuntimeSettings?: () => void;
  onOpenModelSettings?: () => void;
  onOpenGameStudio?: () => void;
  onOpenMcp: () => void;
  onError: (message: string) => void;
}) {
  /** Per conversation: the last game its remix note followed (see the note below the timeline). */
  const lastNoteGameRef = useRef(new Map<string, string>());
  /** Latest active unresolved Choice Card draft so typing in the bottom composer preserves dirty selections. */
  const activeChoiceCardDraftRef = useRef<SuperAgentChoiceCardDraft | null>(null);
  useEffect(() => {
    activeChoiceCardDraftRef.current = null;
  }, [chat?.id]);
  useEffect(() => {
    const tracked = activeChoiceCardDraftRef.current;
    if (!tracked) return;
    const origin = chat?.messages.length
      ? findChoiceCardOriginTurn(chat.messages, tracked.card.id)
      : {};
    if (!origin.cardMessage || !origin.isLatestTurn || origin.cardMessage.choiceCard?.submitted) {
      activeChoiceCardDraftRef.current = null;
    }
  }, [chat?.messages]);
  /** A share asked for from the remix note while its game was not in the viewer. */
  const pendingShareRef = useRef<{ chatId: string; artifactId: string; at: number } | null>(null);
  useEffect(() => {
    const pending = pendingShareRef.current;
    if (!pending) return;
    // Another conversation or another artifact took over, or it never came: drop the request.
    if (pending.chatId !== chat?.id || Date.now() - pending.at > 5000) { pendingShareRef.current = null; return; }
    if (activeViewerArtifactId !== pending.artifactId) return;
    let timer = 0;
    const tryShare = () => {
      if (pendingShareRef.current !== pending) return;
      const trigger = document.querySelector<HTMLButtonElement>('.om-sa-viewer-toolbar .om-sa-share-trigger');
      if (trigger) { pendingShareRef.current = null; openGameShareFromRemix(trigger); }
      else if (Date.now() - pending.at < 5000) timer = window.setTimeout(tryShare, 100);
      else pendingShareRef.current = null;
    };
    timer = window.setTimeout(tryShare, 50);
    return () => window.clearTimeout(timer);
  }, [activeViewerArtifactId, chat?.id]);
  const { t, locale } = useI18n();
  const cloudGuest = useIsKnownCloudGuest();
  const [text, setText] = useState('');
  const [segments, setSegments] = useState<SuperAgentPromptSegment[]>([]);
  const [inlineMentions, setInlineMentions] = useState<SuperAgentResourceAttachment[]>([]);
  const [dragging, setDragging] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadBatchItems, setUploadBatchItems] = useState<UploadBatchItem[]>([]);
  const uploadBatchItemsRef = useRef<UploadBatchItem[]>([]);
  uploadBatchItemsRef.current = uploadBatchItems;
  const mountedRef = useRef(true);
  const activeRef = useRef(active);
  activeRef.current = active;
  const uploadSessionRef = useRef(0);
  const uploadSeqRef = useRef(0);
  const activeUploadIdRef = useRef<number | null>(null);
  const uploadAbortRef = useRef<AbortController | null>(null);
  const sampleUploadAbortRef = useRef<AbortController | null>(null);
  const activeUploadChatId = (routedChatId !== undefined ? routedChatId : chat?.id) ?? undefined;
  const activeUploadChatIdRef = useRef<string | undefined>(activeUploadChatId);
  activeUploadChatIdRef.current = activeUploadChatId;
  const effectiveScopeKey = composerScopeKey !== undefined
    ? `scope:${composerScopeKey}`
    : `chat:${routedChatId !== undefined ? (routedChatId ?? '') : (chat?.id ?? '')}`;
  const effectiveScopeKeyRef = useRef<string>(effectiveScopeKey);
  effectiveScopeKeyRef.current = effectiveScopeKey;
  const [renaming, setRenaming] = useState(false);
  const [draftTitle, setDraftTitle] = useState('');
  const cancelRenameRef = useRef(false);
  const [mentionMenuOpen, setMentionMenuOpen] = useState(false);
  const [mentionMenuSource, setMentionMenuSource] = useState<ComposerMentionMenuSource>('plus');
  const [mentionQuery, setMentionQuery] = useState('');
  const [mentionCategory, setMentionCategory] = useState<MentionMenuCategory>('all');
  const mentionMenuOpenRef = useRef(mentionMenuOpen);
  mentionMenuOpenRef.current = mentionMenuOpen;
  const mentionMenuSourceRef = useRef(mentionMenuSource);
  mentionMenuSourceRef.current = mentionMenuSource;
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  const prevInlineKeysRef = useRef<Set<string>>(new Set());
  const prevChatIdRef = useRef<string | undefined>(chat?.id);
  const prevScopeKeyRef = useRef<string>(effectiveScopeKey);
  const autoFocusedHandoffRef = useRef<string | null>(null);
  useEffect(() => {
    if (!active || !chat?.id || !chat.externalHandoff || chat.messages.length > 0) return;
    setActiveModeId(null);
    if (autoFocusedHandoffRef.current === chat.id) return;
    autoFocusedHandoffRef.current = chat.id;
    requestAnimationFrame(() => composerRef.current?.focus());
  }, [active, chat?.id, chat?.externalHandoff, chat?.messages.length]);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [approvalMenuOpen, setApprovalMenuOpen] = useState(false);
  const [browsingEngine, setBrowsingEngine] = useState<SuperAgentEngine>(selection.engine);
  const [inspectingEngine, setInspectingEngine] = useState<SuperAgentEngine | null>(null);
  const inspectedEnginesRef = useRef<Set<SuperAgentEngine>>(new Set());
  const initialResolvedMode = resolveCreationModeEntry(requestedMode, requestedDesignModule);
  const [activeModeId, setActiveModeId] = useState<SuperAgentCreationModeId | null>(() => initialResolvedMode.modeId);
  const previousRequestedMode = useRef(requestedMode);
  const previousModeExplicit = useRef(requestedModeExplicit);
  const previousHomeVisit = useRef(homeVisit);
  const [modeOptions, setModeOptions] = useState<ModeComposerOptions>(() => ({
    ...DEFAULT_MODE_COMPOSER_OPTIONS,
    ...initialResolvedMode.optionsPatch,
    explicitOptionKeys: requestedModeExplicit ? ['mode'] : [],
  }));
  const [scaffoldingGame, setScaffoldingGame] = useState(false);
  const [pendingSubmission, setPendingSubmission] = useState<{
    id: string;
    text: string;
    segments?: SuperAgentPromptSegment[];
    attachments: SuperAgentResourceAttachment[];
    contextTags?: SuperAgentContextTag[];
    preparingGame?: boolean;
    startedAt: number;
  } | null>(null);
  const [previewingChipKey, setPreviewingChipKey] = useState<string | null>(null);
  const mediaModelsRef = useRef<Model[]>([]);
  const mediaRoutesRef = useRef<GatewayStatus['routes']>({});
  const mediaProvidersRef = useRef<GatewayStatus['providers']>([]);
  const sampleReferenceCacheRef = useRef<Map<string, SuperAgentResourceAttachment>>(new Map());
  const autoSampleKeyRef = useRef<string | null>(null);
  const sampleAttachSeqRef = useRef(0);
  const pendingSampleUploadRef = useRef<Promise<void> | null>(null);
  const submittingRef = useRef(false);
  /**
   * Token of the currently active game scaffold request. Bumped whenever the composer scope changes or a newer
   * scaffold starts, so a late settlement of an older scaffold cannot clear the newer scope's sending state.
   */
  const scaffoldTokenRef = useRef(0);
  /** The ID of the game conversation's first send; an identical resend reuses it (OPEND-6092). */
  const firstSendRef = useRef<{ id: string; key: string } | null>(null);
  const activeMode = findSuperAgentMode(activeModeId);
  const isExternalMirrorView = Boolean(!chat && !pendingSubmission && externalMirrorGame && !loading && !loadFailed);
  const headerPresentation = chat ? superAgentChatPresentation(chat) : {
    intent: activeMode?.id === 'design' && modeOptions.designFormat === 'image'
      ? 'image' as const
      : modeToSuperAgentIntent(activeMode?.id),
    designScenario: activeMode?.id === 'design' && modeOptions.designFormat === 'html' ? modeOptions.designScenario : undefined,
    isGeneratedVideo: (activeMode?.id === 'motion' && modeOptions.motionEngine === 'video-model')
      || (activeMode?.id === 'media' && modeOptions.mediaSubMode === 'video'),
  };
  const headerIntentMeta = superAgentIntentMeta(headerPresentation.intent, headerPresentation);
  const isGameHeader = headerPresentation.intent === 'game';
  const isMotionHeader = activeMode?.id === 'motion' || (headerPresentation.intent === 'video' && !headerPresentation.isGeneratedVideo);
  const setSidebarTriggerHost = useOptionalWorkspaceChrome()?.setSidebarTriggerHost;
  const sidebarTriggerHost = active && isMotionHeader && setSidebarTriggerHost && (
    <span ref={setSidebarTriggerHost} className="om-sa-sidebar-trigger-host" />
  );
  const headerIntentIcon = !isGameHeader && (
    <span
      className="om-sa-stream-title-icon"
      data-tone={headerIntentMeta.tone}
      title={t(headerIntentMeta.label)}
      aria-hidden="true"
    >
      <RemixIcon name={headerIntentMeta.icon} size={15} />
    </span>
  );
  const modeOptionsRef = useRef<ModeComposerOptions>(modeOptions);
  modeOptionsRef.current = modeOptions;
  const appliedMoneyDefaultPortraitRef = useRef(false);
  const selectedRemix = useRef<ReturnType<typeof gameRemixIntent> | null>(null);
  // A studio switch keeps the draft and the provenance of the last inserted prompt.
  const exampleDraftRef = useRef<ComposerExample | null>(null);
  const [selectedStarterId, setSelectedStarterId] = useState<string | null>(null);
  const [templateRevision, setTemplateRevision] = useState(0);
  const [remixBorderGlow, setRemixBorderGlow] = useState(false);
  const ignoreRemixFocusUntilRef = useRef(0);
  const triggerRemixAttention = useCallback(() => {
    // Ignore the immediate programmatic focusModeComposer() call triggered alongside Remix so
    // the flowing border stays visible until the user actually hovers, clicks, types, or focuses it.
    ignoreRemixFocusUntilRef.current = Date.now() + 300;
    setTemplateRevision(value => value + 1);
    setRemixBorderGlow(true);
  }, []);
  const handleApplyTemplate = useCallback((options?: { remix?: boolean }) => {
    if (options?.remix) {
      triggerRemixAttention();
      return;
    }
    setTemplateRevision(value => value + 1);
  }, [triggerRemixAttention]);
  const dismissRemixGlow = useCallback(() => {
    setRemixBorderGlow(prev => (prev ? false : prev));
  }, []);
  useEffect(() => {
    if (!remixBorderGlow) return;
    const timer = window.setTimeout(dismissRemixGlow, 2400);
    return () => window.clearTimeout(timer);
  }, [dismissRemixGlow, remixBorderGlow, templateRevision]);
  const handleComposerFocusCapture = useCallback(() => {
    if (Date.now() < ignoreRemixFocusUntilRef.current) return;
    dismissRemixGlow();
  }, [dismissRemixGlow]);
  const [autoSendPromptTick, setAutoSendPromptTick] = useState(0);
  // A saved/queued turn retains the options it originally carried until a control is edited.
  const editedOptionKeys = useRef(new Set<string>());
  const replaceModeOptions = useCallback((options: ModeComposerOptions) => {
    modeOptionsRef.current = options;
    setModeOptions(options);
  }, []);
  const resetModeOptions = useCallback(() => {
    editedOptionKeys.current.clear();
    appliedMoneyDefaultPortraitRef.current = false;
    replaceModeOptions(DEFAULT_MODE_COMPOSER_OPTIONS);
  }, [replaceModeOptions]);
  const updateModeOptions = useCallback((patch: Partial<ModeComposerOptions>, explicitKeys: readonly string[] = [], editing = true) => {
    const current = modeOptionsRef.current;
    if ('gameOrientation' in patch) {
      appliedMoneyDefaultPortraitRef.current = false;
    }
    if (patch.gamePlayableAd === true && !current.gamePlayableAd) {
      // Preserve an explicit screen layout (e.g., Landscape picked in Viral mode) when
      // switching to Money-making mode; only apply the portrait default when unset (OPEND-6656).
      if (!('gameOrientation' in patch) && current.gameOrientation === null) {
        appliedMoneyDefaultPortraitRef.current = true;
        patch = { gameOrientation: 'portrait', ...patch };
      }
    } else if (patch.gamePlayableAd === false && current.gamePlayableAd) {
      if (!('gameOrientation' in patch) && appliedMoneyDefaultPortraitRef.current) {
        patch = { gameOrientation: null, ...patch };
      }
      appliedMoneyDefaultPortraitRef.current = false;
    }
    if (editing) {
      for (const key of explicitKeys) editedOptionKeys.current.add(key);
    }
    replaceModeOptions(applyModeOptionPatch(current, patch, explicitKeys));
  }, [replaceModeOptions]);
  const enterMode = useCallback((
    mode: SuperAgentCreationModeId | null,
    designModule?: SuperAgentDesignModuleId | null,
    extraOptions?: Partial<ModeComposerOptions>,
    explicitKeys: readonly string[] = [],
    editing = false,
  ) => {
    const resolved = resolveCreationModeEntry(mode, designModule);
    setActiveModeId(resolved.modeId);
    if (resolved.modeId !== 'game') setRemixBorderGlow(false);
    const mergedPatch = {
      ...(resolved.optionsPatch ?? {}),
      ...(extraOptions ?? {}),
    };
    if (Object.keys(mergedPatch).length > 0 || explicitKeys.length) {
      updateModeOptions(mergedPatch, explicitKeys, editing);
    }
  }, [updateModeOptions]);
  const handleCatalogChange = useCallback((cat: {
    models: Model[];
    routes: GatewayStatus['routes'];
    providers?: GatewayStatus['providers'];
  }) => {
    mediaModelsRef.current = cat.models;
    mediaRoutesRef.current = cat.routes;
    mediaProvidersRef.current = cat.providers ?? [];
  }, []);

  useEffect(() => {
    setBrowsingEngine(selection.engine);
  }, [selection.engine]);

  const appliedDraftSeedRef = useRef<number | null>(null);
  const pendingDraftRequestIdRef = useRef<{ text: string; requestId: string } | null>(null);
  const pendingGameBrief = useRef<{ text: string; requestId: string } | null>(null);
  const pendingHiddenInstructionsRef = useRef<string | undefined>(undefined);
  const pendingContextTagsRef = useRef<SuperAgentContextTag[] | undefined>(undefined);
  // Set when a draft seed lands in this commit, so a chat switch committed alongside it (a new-chat handoff
  // leaving an open conversation) does not clear the prefill. Reset after every commit's effects.
  const seededThisCommitRef = useRef(false);
  const invalidatePendingUploads = useCallback(() => {
    uploadSessionRef.current += 1;
    sampleAttachSeqRef.current += 1;
    uploadAbortRef.current?.abort();
    uploadAbortRef.current = null;
    sampleUploadAbortRef.current?.abort();
    sampleUploadAbortRef.current = null;
    sampleReferenceCacheRef.current.clear();
    pendingSampleUploadRef.current = null;
    activeUploadIdRef.current = null;
    setUploading(false);
    setUploadBatchItems([]);
    if (uploadInputRef.current) uploadInputRef.current.value = '';
    if (folderInputRef.current) folderInputRef.current.value = '';
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      uploadSessionRef.current += 1;
      sampleAttachSeqRef.current += 1;
      uploadAbortRef.current?.abort();
      uploadAbortRef.current = null;
      sampleUploadAbortRef.current?.abort();
      sampleUploadAbortRef.current = null;
      activeUploadIdRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!draftSeed || appliedDraftSeedRef.current === draftSeed.id) return;
    appliedDraftSeedRef.current = draftSeed.id;
    invalidatePendingUploads();
    pendingDraftRequestIdRef.current = draftSeed.requestId ? { text: draftSeed.text, requestId: draftSeed.requestId } : null;
    pendingGameBrief.current = draftSeed.gameBriefRequestId ? { text: draftSeed.text, requestId: draftSeed.gameBriefRequestId } : null;
    seededThisCommitRef.current = true;
    exampleDraftRef.current = null;
    setSelectedStarterId(null);
    setText(draftSeed.text);
    setSegments([]);
    setInlineMentions([]);
    prevInlineKeysRef.current = new Set();
    composerRef.current?.setPlainText(draftSeed.text);
    pendingHiddenInstructionsRef.current = draftSeed.hiddenInstructions?.trim() || undefined;
    pendingContextTagsRef.current = draftSeed.contextTags?.length ? draftSeed.contextTags : undefined;
    resetModeOptions();
    if (draftSeed.mode && !chat?.messages.length) {
      enterMode(draftSeed.mode, draftSeed.designModule, {
        ...(draftSeed.gameBriefRequestId ? DEFAULT_MODE_COMPOSER_OPTIONS : { gameTemplate: null }),
        ...(draftSeed.motionOptions?.aspect ? { motionAspect: draftSeed.motionOptions.aspect } : {}),
        ...(draftSeed.motionOptions?.duration ? { motionDuration: draftSeed.motionOptions.duration } : {}),
      }, draftSeed.motionOptions ? draftSeed.contextTags?.flatMap(tag => tag.source === 'explicit' && tag.optionKey ? [tag.optionKey] : []) : []);
    } else if (!draftSeed.mode) {
      setActiveModeId(null);
    }
    if (draftSeed.remix) triggerRemixAttention();
    requestAnimationFrame(() => composerRef.current?.focus());
  }, [draftSeed, chat?.messages.length, enterMode, invalidatePendingUploads, resetModeOptions, triggerRemixAttention]);

  // Runs after the `draftSeed` effect so a handoff switching chats in the same commit keeps its
  // seeded prompt and attachments, while any ordinary task switch cancels in-flight uploads and
  // clears stale composer draft attachments immediately.
  useEffect(() => {
    if (prevScopeKeyRef.current === effectiveScopeKey) return;
    prevScopeKeyRef.current = effectiveScopeKey;
    invalidatePendingUploads();
    setPendingSubmission(null);
    setEditingQueuedId(null);
    // A game scaffold (`copy` / `create`) belongs to the composer scope that started it: reset its locked sending
    // state so the new scope can submit immediately instead of waiting for (or being blocked by) the old request.
    scaffoldTokenRef.current += 1;
    setScaffoldingGame(false);
    submittingRef.current = false;
    if (!seededThisCommitRef.current) {
      pendingDraftRequestIdRef.current = null;
      setText('');
      setSegments([]);
      setInlineMentions([]);
      prevInlineKeysRef.current = new Set();
      composerRef.current?.clear();
      attachmentsRef.current = [];
      onAttachmentsChange([]);
    }
  }, [effectiveScopeKey, invalidatePendingUploads, onAttachmentsChange]);

  useEffect(() => {
    if (!active) {
      invalidatePendingUploads();
      setMentionMenuOpen(false);
      setModelMenuOpen(false);
      setApprovalMenuOpen(false);
      setPreviewingChipKey(null);
    }
  }, [active, invalidatePendingUploads]);

  useEffect(() => {
    if (previewingChipKey && !attachments.some(att => resourceKey(att) === previewingChipKey)) {
      setPreviewingChipKey(null);
    }
  }, [attachments, previewingChipKey]);
  const listRef = useRef<HTMLDivElement>(null);
  const followRef = useRef(true);
  const uploadInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const mentionMenuRef = useRef<ComposerMentionMenuHandle>(null);
  const composerRef = useRef<ComposerPromptEditorHandle>(null);
  const dockRef = useRef<DockableComposerHandle>(null);
  // A single portal keeps the Lexical editor, mentions and undo history alive as its placement changes.
  const [composerHost] = useState(() => {
    const host = document.createElement('div');
    host.className = 'om-sa-composer-placement';
    return host;
  });
  const mountComposer = useCallback((node: HTMLDivElement | null) => {
    if (node) node.appendChild(composerHost);
  }, [composerHost]);
  const focusEditor = useCallback(() => composerRef.current?.focus(), []);
  const focusModeComposer = useCallback(() => {
    if (dockRef.current) dockRef.current.focus();
    else focusEditor();
  }, [focusEditor]);
  const composerShellRef = useRef<HTMLDivElement>(null);
  const attachmentTriggerRef = useRef<HTMLButtonElement>(null);
  const getGameRemixPrompt = useCallback((game: GameCard) => (
    t('Make a game based on {title}.', { title: localizedGameTitle(game, locale) })
  ), [locale, t]);
  const fillExampleDraft = useCallback((next: string, source: 'game' | 'suggestion' = 'suggestion') => {
    exampleDraftRef.current = next ? { text: next, source } : null;
    setText(next);
    composerRef.current?.setPlainText(next);
  }, []);
  const setGameExampleDraft = useCallback((next: string) => {
    const draft = composerRef.current?.getSnapshot();
    const current = draft?.text || text;
    const example = exampleDraftRef.current;
    if (draft?.mentions.length || current === next) return;
    if (current.trim() && !(example?.source === 'game' && current === example.text)) return;
    fillExampleDraft(next, 'game');
  }, [fillExampleDraft, text]);

  const applyDraftExample = useCallback((next: string, action: 'append' | 'remove' | 'remix' = 'append') => {
    const editor = composerRef.current;
    if (!editor) return '';
    const draft = editor.getSnapshot();
    const manual = manualDraft(draft, exampleDraftRef.current);
    if (action === 'remove' && manual === draft) return draft.text;
    if (!manual.text.trim() && !manual.mentions.length) {
      fillExampleDraft(next, action === 'remix' ? 'game' : 'suggestion');
      return next;
    }
    // A normal game remix keeps the user's draft as-is. Home and studio examples add a line.
    const append = action === 'append';
    if (!append && manual === draft) return draft.text;
    const addedBreak = !manual.text.endsWith('\n');
    const suffix = append ? (addedBreak ? '\n' : '') + next : '';
    const combined = manual.text + suffix;
    exampleDraftRef.current = append ? { source: 'appended', text: next, addedBreak } : null;
    setText(combined);
    editor.setStructuredContent(combined, [
      ...manual.segments,
      ...(suffix ? [{ type: 'text' as const, text: suffix }] : []),
    ], manual.mentions);
    return combined;
  }, [fillExampleDraft]);

  const clearExampleContext = useCallback(() => {
    pendingHiddenInstructionsRef.current = undefined;
    pendingContextTagsRef.current = undefined;
    // A late sample upload must not attach itself to a different example.
    sampleAttachSeqRef.current += 1;
    pendingSampleUploadRef.current = null;
    const sample = autoSampleKeyRef.current;
    autoSampleKeyRef.current = null;
    if (!sample || composerRef.current?.getSnapshot().mentions.some(item => resourceKey(item) === sample)) return;
    const current = attachmentsRef.current;
    const remaining = current.filter(att => resourceKey(att) !== sample);
    if (remaining.length !== current.length) {
      attachmentsRef.current = remaining;
      onAttachmentsChange(remaining);
    }
  }, [onAttachmentsChange]);

  const prepareGameRemix = useCallback((game: GameCard) => {
    // A draft handed off with the template may not have reached the editor snapshot yet.
    if (!seededThisCommitRef.current) clearExampleContext();
    if (seededThisCommitRef.current && draftSeed?.text.trim()) return;
    applyDraftExample(getGameRemixPrompt(game), 'remix');
    setSelectedStarterId(null);
  }, [applyDraftExample, clearExampleContext, draftSeed, getGameRemixPrompt]);

  useEffect(() => {
    if (folderInputRef.current) {
      folderInputRef.current.setAttribute('webkitdirectory', '');
      folderInputRef.current.setAttribute('directory', '');
    }
  }, []);

  const activeRuntime = useMemo(() => {
    if (!runtimes?.length) return undefined;
    return runtimes.find(rt => rt.id === selection.runtimeId)
      ?? runtimes.find(rt => rt.status === 'online')
      ?? runtimes[0];
  }, [runtimes, selection.runtimeId]);

  const cloud = activeRuntime?.id === PILOT_RUNTIME_ID || getCachedCloudDisklessMode();
  const effectiveAgents = activeRuntime ? activeRuntime.agents : agents;
  const runtimeOnline = !activeRuntime || (activeRuntime.status !== 'offline' && activeRuntime.status !== 'disabled');

  const runnableEngines = useMemo(
    () => (runtimeOnline ? effectiveAgents.filter(item => item.installed && item.auth !== 'signed-out') : []),
    [effectiveAgents, runtimeOnline],
  );
  const activeAgent = effectiveAgents.find(item => item.id === selection.engine) ?? effectiveAgents[0];
  // In the cloud there is one Agent, so the model is what tells conversations apart (OPEND-5964).
  const agentLabelFor = (engine: string, model?: string): string => {
    const agent = effectiveAgents.find(item => item.id === engine);
    if (activeRuntime?.id === PILOT_RUNTIME_ID && model) return agent?.models.find(item => item.id === model)?.label ?? model;
    return agent?.label ?? engine;
  };
  // Sign-in failure recovery: name the Agent, show its terminal sign-in command, offer ready alternatives.
  const failedAuthEngine = !cloud && chat?.state === 'failed' && chat.errorCode === 'AUTH_ERROR' ? chat.engine : undefined;
  const failedAuthAgent = failedAuthEngine ? effectiveAgents.find(item => item.id === failedAuthEngine) : undefined;
  const authRecovery = useMemo(() => {
    if (!failedAuthEngine) return undefined;
    const localAgent = failedAuthAgent as LocalAgent | undefined;
    const localDirect = !activeRuntime || activeRuntime.kind === 'local-direct';
    return {
      agentLabel: failedAuthAgent?.label ?? failedAuthEngine,
      ...(localDirect && localAgent?.bin && localAgent.loginArgs?.length
        ? { loginCommand: [localAgent.bin, ...localAgent.loginArgs].join(' ') }
        : {}),
      ...(localAgent?.loginHint ? { loginHint: localAgent.loginHint } : {}),
      alternatives: runnableEngines
        .filter(item => item.id !== failedAuthEngine)
        .map(item => ({ id: item.id, label: item.label })),
    };
  }, [activeRuntime, failedAuthAgent, failedAuthEngine, runnableEngines]);
  const signInTarget = failedAuthAgent && (!activeRuntime || activeRuntime.kind === 'local-direct') && (failedAuthAgent as LocalAgent).bin
    ? failedAuthAgent as LocalAgent
    : undefined;
  const [signInAgentId, setSignInAgentId] = useState<string | null>(null);
  const signInDialogAgent = signInAgentId ? effectiveAgents.find(item => item.id === signInAgentId) as LocalAgent | undefined : undefined;
  /** Re-run the failed request (same text and attachments), optionally on another Agent. */
  const resendFailedTurn = useCallback(async (engine?: SuperAgentEngine) => {
    const lastUser = chat ? [...chat.messages].reverse().find(message => message.role === 'user') : undefined;
    if (!lastUser?.text.trim()) return false;
    return onSend(lastUser.text, {
      ...(lastUser.segments?.length ? { segments: lastUser.segments } : {}),
      ...(lastUser.contextTags?.length ? { contextTags: lastUser.contextTags } : {}),
      ...(lastUser.hiddenInstructions?.trim() ? { hiddenInstructions: lastUser.hiddenInstructions } : {}),
      ...(lastUser.mode ? { mode: lastUser.mode } : {}),
      overrideAttachments: lastUser.attachments ?? [],
      keepDraftAttachments: true,
      ...(lastUser.interactionTrack ? { interactionTrack: lastUser.interactionTrack } : {}),
      ...(lastUser.supportsChoiceCard !== undefined ? { supportsChoiceCard: lastUser.supportsChoiceCard } : {}),
      ...(engine ? { engine } : {}),
    });
  }, [chat, onSend]);
  const [queueCollapsed, setQueueCollapsed] = useState(false);
  const [editingQueuedId, setEditingQueuedId] = useState<string | null>(null);
  const pendingApprovals = chat?.approvals ?? [];
  const hasPendingApproval = pendingApprovals.length > 0;
  useImperativeHandle(catalogComposerRef, () => (conversationId, prompt) => {
    if (chat?.id !== conversationId || loading || hasPendingApproval) return;
    focusModeComposer();
    composerRef.current?.appendPrompt(prompt);
  }, [chat?.id, loading, hasPendingApproval, focusModeComposer]);
  const approvalKey = pendingApprovals.map(item => item.id).join(',');
  const busy = chat?.state === 'running' || chat?.state === 'waiting';
  const isRunning = chat?.state === 'running' && !hasPendingApproval;
  const starterStudio = resolvePromptStarterStudio(activeMode?.id, modeOptions.audioType);
  const routeCtx = useV2RouteContext({ page: 'chat', studio: normalizeStudio(starterStudio) });
  const promptStarters = useMemo(
    () => (starterStudio ? getStudioPromptStarters(starterStudio, locale) : []),
    [starterStudio, locale],
  );
  const randomInspirations = useMemo(
    () => (starterStudio ? getStudioRandomInspirations(starterStudio, locale) : []),
    [starterStudio, locale],
  );
  const [starterPlaceholderIndex, setStarterPlaceholderIndex] = useState(-1);
  const [starterHandDismissed, setStarterHandDismissed] = useState(false);
  const isHomeComposer = !chat && starterStudio === 'default';
  const homeStarter = useMemo(() => {
    const card = isHomeComposer && promptStarters.find(item => item.id === selectedStarterId);
    return card ? resolveHomeStarter(card) : null;
  }, [isHomeComposer, promptStarters, selectedStarterId]);
  const lastRandomPromptRef = useRef<string | null>(null);
  const showPromptStarters = !chat && !isRunning && !sending && !hasPendingApproval && !editingQueuedId
    && (isHomeComposer || starterStudio === 'motion' || !modeOptions.gameTemplate) && starterStudio !== 'design';
  useEffect(() => {
    setStarterPlaceholderIndex(-1);
    setSelectedStarterId(null);
    lastRandomPromptRef.current = null;
  }, [starterStudio, chat?.id, homeVisit]);
  useEffect(() => {
    if (!active || !showPromptStarters || starterHandDismissed) return;
    const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (reduced) {
      setStarterHandDismissed(true);
      return;
    }
    const timer = window.setTimeout(() => setStarterHandDismissed(true), 5200);
    return () => window.clearTimeout(timer);
  }, [active, showPromptStarters, starterHandDismissed]);
  useEffect(() => {
    if (!active || !showPromptStarters || randomInspirations.length <= 1) return;
    const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (reduced) return;
    const timer = window.setInterval(() => {
      setStarterPlaceholderIndex(prev => (prev + 1) % randomInspirations.length);
    }, 7000);
    return () => window.clearInterval(timer);
  }, [active, showPromptStarters, randomInspirations.length]);
  useEffect(() => {
    if (!active || !showPromptStarters || promptStarters.length === 0 || routeCtx.suppressed) return;
    trackV2ElementViewed(
      {
        page: routeCtx.page,
        ...(routeCtx.scene ? { scene: routeCtx.scene } : {}),
        area: 'onboarding',
        element: 'prompt',
      },
      { viewKey: `onboarding_prompt_starters:${starterStudio}`, studio: routeCtx.studio },
    );
  }, [active, showPromptStarters, promptStarters.length, starterStudio, routeCtx.suppressed, routeCtx.page, routeCtx.scene, routeCtx.studio]);
  const preserveStudioDraft = activeMode?.id === 'motion' || activeMode?.id === 'design';
  const cancelHomeStarter = useCallback(() => {
    setSelectedStarterId(null);
    applyDraftExample('', 'remove');
    focusEditor();
  }, [applyDraftExample, focusEditor]);

  const applyHomeExample = useCallback((next: string, starterId: string | null) => {
    clearExampleContext();
    setSelectedStarterId(starterId);
    applyDraftExample(next);
    focusEditor();
  }, [applyDraftExample, clearExampleContext, focusEditor]);

  const applyStarterPrompt = useCallback((starter: StudioPromptStarter, position?: number) => {
    if (sending || scaffoldingGame || submittingRef.current) return;
    trackV2ElementClicked({
      page: routeCtx.page,
      ...(routeCtx.scene ? { scene: routeCtx.scene } : {}),
      area: 'onboarding',
      element: 'prompt',
      option_value: sanitizeSnakeEnum(starter.id) ?? 'other',
      ...(position !== undefined ? { position } : {}),
    }, { studio: routeCtx.studio });

    setStarterHandDismissed(true);
    if (isHomeComposer) {
      if (selectedStarterId === starter.id) cancelHomeStarter();
      else applyHomeExample(starter.prompt, starter.id);
      return;
    }
    setSelectedStarterId(starter.id);
    const game = gameStarterOptions(starter);
    if (game) {
      updateModeOptions(game, ['gameTemplate']);
      clearExampleContext();
      applyDraftExample(starter.prompt, 'remix');
      triggerRemixAttention();
      requestAnimationFrame(focusModeComposer);
      return;
    }
    if (starter.motionOptions) updateModeOptions(starter.motionOptions);
    if (preserveStudioDraft) applyDraftExample(starter.prompt);
    else fillExampleDraft(starter.prompt);
    composerRef.current?.focus();
  }, [applyDraftExample, applyHomeExample, cancelHomeStarter, clearExampleContext, fillExampleDraft, focusModeComposer,
    isHomeComposer, preserveStudioDraft, routeCtx.page, routeCtx.scene, routeCtx.studio, sending, scaffoldingGame, selectedStarterId, triggerRemixAttention, updateModeOptions]);
  const handlePickRandomStarter = useCallback(() => {
    if (sending || scaffoldingGame || submittingRef.current) return;
    const picked = pickNextRandomInspiration(randomInspirations, text, lastRandomPromptRef.current);
    if (!picked) return;
    trackV2ElementClicked(
      {
        page: routeCtx.page,
        ...(routeCtx.scene ? { scene: routeCtx.scene } : {}),
        area: 'prompt_starters',
        element: 'random_inspiration',
        option_value: sanitizeSnakeEnum(starterStudio ?? activeMode?.id ?? 'agent'),
      },
      { studio: routeCtx.studio === 'none' ? 'super_agent' : routeCtx.studio },
    );
    setStarterHandDismissed(true);
    lastRandomPromptRef.current = picked;
    if (isHomeComposer) {
      applyHomeExample(picked, null);
      return;
    }
    setSelectedStarterId(null);
    if (preserveStudioDraft) applyDraftExample(picked);
    else fillExampleDraft(picked);
    composerRef.current?.focus();
  }, [applyDraftExample, applyHomeExample, fillExampleDraft, isHomeComposer, preserveStudioDraft, randomInspirations, routeCtx.page, routeCtx.scene, routeCtx.studio, text, sending, scaffoldingGame]);
  const queuedMessages = chat?.queuedMessages ?? [];

  useEffect(() => {
    setEditingQueuedId(null);
  }, [chat?.id]);

  useEffect(() => {
    if (editingQueuedId && !queuedMessages.some(item => item.id === editingQueuedId)) {
      setEditingQueuedId(null);
    }
  }, [editingQueuedId, queuedMessages]);

  const hasBrowserAnnotation = attachments.some(att => att.kind === 'browser-annotation');
  const hasAttachedGameProject = attachments.some(att => att.kind === 'game-project');
  const gameBrief = activeMode?.id === 'game'
    ? composeBrief({
        prompt: text,
        genre: modeOptions.explicitOptionKeys?.includes('gameGenre') ? modeOptions.gameGenre : null,
        style: modeOptions.explicitOptionKeys?.includes('gameStyle') ? modeOptions.gameStyle : null,
        setting: modeOptions.explicitOptionKeys?.includes('gameSetting') ? modeOptions.gameSetting : null,
        multiplayer: false,
      })
    : '';
  // Picking a template or new parameters after a one-click copy starts a fresh remix, so it is sendable without text.
  const copyReplacedByOptions = Boolean(
    latestRemixedGame
    && attachments.some(att => att.kind === 'game-project' && att.id === latestRemixedGame.id)
    && (modeOptions.gameTemplate || gameOptionsDifferFrom(modeOptions, latestRemixedGame)),
  );
  const gameTemplate = activeMode?.id === 'game' ? modeOptions.gameTemplate : homeStarter?.options.gameTemplate;
  const hasGameStudioBrief = Boolean(gameTemplate)
    || (activeMode?.id === 'game' && (!hasAttachedGameProject || copyReplacedByOptions) && Boolean(gameBrief));
  const hasInlineMentions = inlineMentions.length > 0;
  // Local machine only: a Bridge or hosted runtime is not fixed by going back to the launching app.
  // The copied prompt asks for a game, so other creation modes keep the plain setup notice.
  const showHostHandoff = !cloud && Boolean(hostAppLabel(launchHostAgent))
    && (activeMode ? activeMode.id === 'game' : !chat?.messages.length || chat.intent === 'game')
    && localDirectAvailable && (!activeRuntime || activeRuntime.kind === 'local-direct');
  const cloneUrl = activeMode?.id === 'design' ? designReferenceUrl(modeOptions) : '';
  const hasDraft = Boolean(text.trim() || cloneUrl) || hasInlineMentions || hasBrowserAnnotation || hasGameStudioBrief;
  const waitingForBriefRuntime = Boolean(pendingGameBrief.current && selection.runtimeId !== PILOT_RUNTIME_ID);
  // Cloud guests can browse cloud models, so they still need to sign in before sending a turn (OPEND-6272 / OPEND-6277).
  const signInToSend = cloudGuest && !editingQueuedId;
  const canSubmit = hasDraft && !signInToSend && !waitingForBriefRuntime && !sending && !uploading && !stopping && !scaffoldingGame && !hasPendingApproval && !loading && (Boolean(editingQueuedId) || runnableEngines.length > 0);
  const [startingSignIn, setStartingSignIn] = useState(false);
  const guestSignInIntentRef = useRef<string | null>(null);
  const guestDraftIdentity = JSON.stringify([effectiveScopeKey, text, activeMode?.id, modeOptions.gameTemplate?.id, cloneUrl]);
  const guestDraftIdentityRef = useRef(guestDraftIdentity);
  guestDraftIdentityRef.current = guestDraftIdentity;
  async function startSignInToSend() {
    const hookId = 'studio_generate';
    const entryId = newTrackingId();
    const studioId = activeMode?.id === 'game' ? 'game' : undefined;
    const mediaDraft = activeMode?.id === 'image' || activeMode?.id === 'audio'
      || activeMode?.id === 'motion' || activeMode?.id === 'media'
      || (activeMode?.id === 'design' && modeOptions.designFormat === 'image');
    sendMotionReport('ui_click', {
      page_name: 'creative_studio',
      area: studioId ? 'game_composer' : 'asset_create',
      element: 'sign_in',
      hook_id: hookId,
      entry_id: entryId,
      ...(studioId ? { studio_id: studioId } : {}),
    });
    trackV2ElementClicked(
      {
        page: routeCtx.page,
        ...(routeCtx.scene ? { scene: routeCtx.scene } : {}),
        area: 'composer',
        element: 'sign_in',
        hook_id: 'onboarding_signin',
        entry_id: entryId,
      },
      {
        studio: studioId ?? 'super_agent',
        workType: studioId === 'game' ? 'game' : 'none',
      },
    );
    const draft: GuestSendDraft = {
      text,
      example: Boolean(text.trim()) && exampleDraftRef.current?.text === text,
      gameTemplate: activeMode?.id === 'game' ? modeOptions.gameTemplate : null,
      modeId: activeMode?.id ?? null,
      ...(activeMode ? { modeOptions } : {}),
      ...(appliedMoneyDefaultPortraitRef.current ? { appliedMoneyDefaultPortrait: true } : {}),
      returnTo: currentReturnToPath(),
      savedAt: Date.now(),
    };
    const hasSavedDraft = Boolean(draft.text.trim() || draft.gameTemplate || cloneUrl);
    const serializedDraft = JSON.stringify(draft);
    const saveRedirectDraft = () => {
      try {
        if (hasSavedDraft) sessionStorage.setItem(GUEST_SEND_DRAFT_KEY, serializedDraft);
      } catch { /* storage unavailable: sign in without keeping the draft */ }
    };
    if (mediaDraft || hasEntitlementModalListeners()) {
      guestSignInIntentRef.current = entryId;
      const isCurrentDraft = () => mountedRef.current && activeRef.current
        && guestSignInIntentRef.current === entryId && guestDraftIdentityRef.current === guestDraftIdentity;
      openEntitlementModal({
        mode: 'guest',
        hookId,
        entryId,
        ...(mediaDraft ? { preferPopup: true } : {}),
        returnTo: currentReturnToPath(),
        ...(studioId ? { attribution: { studioId } } : {}),
        onBeforeAuthRedirect: () => {
          if (isCurrentDraft()) saveRedirectDraft();
        },
        onAuthCancel: () => {
          if (guestSignInIntentRef.current === entryId) guestSignInIntentRef.current = null;
          try {
            if (sessionStorage.getItem(GUEST_SEND_DRAFT_KEY) === serializedDraft) sessionStorage.removeItem(GUEST_SEND_DRAFT_KEY);
          } catch { /* ignore */ }
        },
      });
      return;
    }
    saveRedirectDraft();
    setStartingSignIn(true);
    try {
      await startAccountLogin({ hookId, entryId, ...(studioId ? { studioId } : {}) });
    } catch {
      const message = t('Could not update account');
      if (onNotify) onNotify(message, 'error'); else onError(message);
    } finally {
      setStartingSignIn(false);
    }
  }

  // Coding turns run without OpenMotion media tools on every engine, so the media hint does not apply.
  const codingConversation = activeMode?.id === 'coding' || chat?.intent === 'coding';

  const engineChoices = useMemo(() => {
    if (activeRuntime?.kind === 'remote-service' || cloud) {
      if (effectiveAgents.length === 0) {
        return [{
          id: PILOT_AGENT_ID as SuperAgentEngine,
          label: t('Cloud models'),
          agent: undefined as LocalAgent | undefined,
          ready: false,
        }];
      }
      return effectiveAgents.map(agent => ({
        id: agent.id as SuperAgentEngine,
        label: agent.label,
        agent: agent as LocalAgent | undefined,
        ready: Boolean(runtimeOnline && agent.installed && agent.auth !== 'signed-out'),
      }));
    }
    const installed = effectiveAgents.filter(item => item.installed || item.id === selection.engine);
    const list = installed.length > 0
      ? installed
      : effectiveAgents.filter(item => item.id === 'codex' || item.id === 'claude');
    if (list.length === 0) {
      return [
        { id: 'codex', label: 'Codex', agent: undefined as LocalAgent | undefined, ready: false },
        { id: 'claude', label: 'Claude Code', agent: undefined as LocalAgent | undefined, ready: false },
      ];
    }
    return list.map(agent => ({
      id: agent.id as SuperAgentEngine,
      label: agent.label,
      agent: agent as LocalAgent | undefined,
      ready: Boolean(runtimeOnline && agent.installed && agent.auth !== 'signed-out'),
    }));
  }, [activeRuntime?.kind, cloud, effectiveAgents, runtimeOnline, selection.engine, t]);

  const browsingChoice = engineChoices.find(item => item.id === browsingEngine) ?? engineChoices[0];

  // Proactively prewarm installed un-inspected local agents (e.g. Antigravity, Codex, Claude)
  // in the background when Super Agent becomes active so switching agents in the picker is instant.
  useEffect(() => {
    if (!active) return;
    if (activeRuntime?.kind === 'remote-service') return;
    if (activeRuntime?.kind === 'local-bridge' && activeRuntime.status !== 'online') return;
    const runtimeKey = activeRuntime?.id ?? 'local';
    const candidates = engineChoices
      .map(item => item.agent)
      .filter((agent): agent is LocalAgent => Boolean(
        agent
        && agent.installed
        && !agent.checkedAt
        && agent.models.length === 0
        && !inspectedEnginesRef.current.has(`${runtimeKey}:${agent.id}`),
      ))
      .slice(0, 4);
    if (!candidates.length) return;
    let cancelled = false;
    for (const target of candidates) {
      inspectedEnginesRef.current.add(`${runtimeKey}:${target.id}`);
      const req = activeRuntime?.kind === 'local-bridge'
        ? inspectBridgeAgent(activeRuntime.id, target.id).then(() => { if (!cancelled) notifyRuntimesChanged(); })
        : gatewayRequest(`settings/agents/${target.id}/inspect`, 'POST', {}).then(() => { if (!cancelled) notifyAgentsChanged(); });
      void req.catch(() => { /* keep fallback default option */ });
    }
    return () => {
      cancelled = true;
    };
  }, [active, activeRuntime?.id, activeRuntime?.kind, activeRuntime?.status, engineChoices]);

  useEffect(() => {
    if (!modelMenuOpen) return;
    if (activeRuntime?.kind === 'remote-service') return;
    if (activeRuntime?.kind === 'local-bridge' && activeRuntime.status !== 'online') return;
    const target = browsingChoice?.agent;
    const inspectKey = `${activeRuntime?.id ?? 'local'}:${browsingChoice?.id ?? ''}`;
    if (!target?.installed || target.checkedAt || target.models.length > 0 || inspectedEnginesRef.current.has(inspectKey)) {
      return;
    }
    inspectedEnginesRef.current.add(inspectKey);
    setInspectingEngine(browsingChoice.id);
    let cancelled = false;
    const req = activeRuntime?.kind === 'local-bridge'
      ? inspectBridgeAgent(activeRuntime.id, target.id).then(() => { if (!cancelled) notifyRuntimesChanged(); })
      : gatewayRequest(`settings/agents/${target.id}/inspect`, 'POST', {}).then(() => { if (!cancelled) notifyAgentsChanged(); });
    void req
      .catch(() => { /* keep fallback default option */ })
      .finally(() => {
        if (!cancelled) setInspectingEngine(current => (current === browsingChoice.id ? null : current));
      });
    return () => {
      cancelled = true;
    };
  }, [modelMenuOpen, activeRuntime?.id, activeRuntime?.kind, activeRuntime?.status, browsingChoice?.id, browsingChoice?.agent]);

  useEffect(() => {
    if (!active) return;
    if (homeVisit !== previousHomeVisit.current) {
      // A new visit resets in-component mode/template state to match the requested route mode.
      invalidatePendingUploads();
      firstSendRef.current = null;
      if (!seededThisCommitRef.current) {
        pendingDraftRequestIdRef.current = null;
        pendingGameBrief.current = null;
        pendingContextTagsRef.current = undefined;
        resetModeOptions();
        enterMode(requestedMode, requestedDesignModule, undefined, requestedModeExplicit ? ['mode'] : []);
      }
    } else if (requestedMode && !chat?.messages.length && !(seededThisCommitRef.current && draftSeed?.mode)) {
      const changedRouteMode = previousRequestedMode.current !== requestedMode
        && activeModeId !== resolveCreationModeEntry(requestedMode, requestedDesignModule).modeId;
      if (changedRouteMode || (previousModeExplicit.current && !requestedModeExplicit)) {
        resetModeOptions();
        pendingContextTagsRef.current = undefined;
      }
      enterMode(requestedMode, requestedDesignModule, undefined, requestedModeExplicit ? ['mode'] : []);
    } else if (!requestedMode && previousRequestedMode.current && !chat?.id && !draftSeed?.mode) {
      setActiveModeId(null);
      pendingContextTagsRef.current = undefined;
      resetModeOptions();
    }
    previousHomeVisit.current = homeVisit;
    previousRequestedMode.current = requestedMode;
    previousModeExplicit.current = requestedModeExplicit;
  }, [active, homeVisit, requestedMode, requestedModeExplicit, requestedDesignModule, chat?.id, chat?.messages.length, draftSeed?.mode, enterMode, invalidatePendingUploads, resetModeOptions]);

  useEffect(() => {
    const prevId = prevChatIdRef.current;
    prevChatIdRef.current = chat?.id;
    setRenaming(false);
    setMentionMenuOpen(false);
    setEditingQueuedId(null);
    if (prevId && prevId !== chat?.id && !seededThisCommitRef.current) {
      setText('');
      setSegments([]);
      setInlineMentions([]);
      prevInlineKeysRef.current = new Set();
      composerRef.current?.clear();
    }
    if (requestedMode && !chat?.messages.length && !(seededThisCommitRef.current && draftSeed?.mode)) {
      enterMode(requestedMode, requestedDesignModule, undefined, requestedModeExplicit ? ['mode'] : []);
    } else if (
      (Boolean(prevId) || Boolean(chat?.messages.length))
      && (!draftSeed || appliedDraftSeedRef.current !== draftSeed.id || !draftSeed.mode)
    ) {
      setActiveModeId(null);
      pendingHiddenInstructionsRef.current = undefined;
      pendingContextTagsRef.current = undefined;
      resetModeOptions();
    }
    followRef.current = true;
  }, [chat?.id]);

  // The remix panel's "make it mine" just made a copy: it replaces a template staged by 做同款, so the next
  // send edits that copy (with its theme and numbers) instead of starting another remix from the template.
  const clearedForCopyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!latestRemixedGame || clearedForCopyRef.current === latestRemixedGame.id) return;
    clearedForCopyRef.current = latestRemixedGame.id;
    if (!modeOptionsRef.current.gameTemplate) return;
    updateModeOptions({ gameTemplate: null });
    // Clear the template prompt only if the player has left it untouched.
    setGameExampleDraft('');
    dismissRemixGlow();
  }, [dismissRemixGlow, latestRemixedGame, setGameExampleDraft, updateModeOptions]);

  const appliedGameTemplateSeedRef = useRef<number | null>(null);
  useEffect(() => {
    if (!gameTemplateSeed || appliedGameTemplateSeedRef.current === gameTemplateSeed.id) return;
    appliedGameTemplateSeedRef.current = gameTemplateSeed.id;
    const picked = gameTemplateSeed.game;
    if (picked.multiplayer) return;
    setActiveModeId('game');
    updateModeOptions({ gameTemplate: picked }, ['gameTemplate']);
    if (!chat?.messages.length) {
      firstSendRef.current = null;
      selectedRemix.current = gameRemixIntent(picked);
    }
    prepareGameRemix(picked);
    triggerRemixAttention();
    requestAnimationFrame(() => {
      focusModeComposer();
      if (!dockRef.current) composerShellRef.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    });
  }, [gameTemplateSeed, chat?.messages.length, focusModeComposer, prepareGameRemix, triggerRemixAttention, updateModeOptions]);
  useEffect(() => { seededThisCommitRef.current = false; });

  // Back from the sign-in page started by the send button: put the guest's draft back once (OPEND-6277),
  // with its picked template and, for a prefilled "make a game based on …", the same replaceable example.
  // Authentication only restores the draft. The next Send must be an explicit user action.
  useEffect(() => {
    if (!active) return;
    let saved: GuestSendDraft | null = null;
    try {
      const raw = sessionStorage.getItem(GUEST_SEND_DRAFT_KEY);
      if (raw === null) return;
      saved = JSON.parse(raw) as GuestSendDraft;
      if (!saved || (saved.returnTo && !matchesAuthReturnPath(saved.returnTo))) return;
      sessionStorage.removeItem(GUEST_SEND_DRAFT_KEY);
      if (!saved || typeof saved.text !== 'string') return;
    } catch { return; }
    // A prompt or template handed to this composer now is newer than the one saved before signing in.
    if (!saved || chat?.messages.length || draftSeed || gameTemplateSeed) return;
    if (saved.modeOptions) {
      replaceModeOptions({ ...DEFAULT_MODE_COMPOSER_OPTIONS, ...saved.modeOptions });
      appliedMoneyDefaultPortraitRef.current = saved.appliedMoneyDefaultPortrait === true;
    }
    const picked = saved.gameTemplate && !saved.gameTemplate.multiplayer ? saved.gameTemplate : null;
    if (picked) {
      setActiveModeId('game');
      updateModeOptions({ gameTemplate: picked }, ['gameTemplate']);
      firstSendRef.current = null;
      selectedRemix.current = gameRemixIntent(picked);
    } else if (saved.modeId) {
      setActiveModeId(saved.modeId);
    }
    if (saved.example) {
      // Still the prefilled example (template or genre): restore it as one, so a later pick replaces it.
      setGameExampleDraft(picked ? getGameRemixPrompt(picked) : saved.text);
    } else if (saved.text.trim()) {
      setText(saved.text);
      composerRef.current?.setPlainText(saved.text);
    }
    const restoredWorkId = picked ? sanitizeV2EntityId(picked.id) : undefined;
    if (!routeCtx.suppressed) {
      trackV2ElementViewed({
        page: routeCtx.page,
        ...(routeCtx.scene ? { scene: routeCtx.scene } : {}),
        area: 'onboarding',
        element: 'handoff',
        ...(restoredWorkId ? { work_id: restoredWorkId } : {}),
      }, { viewKey: `guest_draft_resumed:${restoredWorkId ?? saved.modeId ?? 'default'}`, studio: picked ? 'game' : routeCtx.studio });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- restore only when the originating composer is active
  }, [active]);

  const updatePickedResources = useCallback((items: SuperAgentResourceAttachment[]) => {
    // Replace before enforcing the limit so a full tray can still switch templates.
    const selected = activeModeId === 'design' ? keepLatestDesignTemplate(items) : items;
    const next = selected.slice(0, 30);
    if (activeModeId === 'design') {
      // An old inline template would otherwise be added back by the editor on Send.
      for (const mention of composerRef.current?.getSnapshot().mentions ?? []) {
        if (mention.kind === 'design-template' && !next.some(item => resourceKey(item) === resourceKey(mention))) {
          composerRef.current?.removeMentionByKey(resourceKey(mention));
        }
      }
    }
    attachmentsRef.current = next;
    onAttachmentsChange(next);
    return next;
  }, [activeModeId, onAttachmentsChange]);

  const handleComposerSnapshotChange = useCallback(
    (snap: ComposerSnapshot) => {
      if (exampleDraftRef.current && !hasUntouchedExample(snap, exampleDraftRef.current)) {
        exampleDraftRef.current = null;
      }
      setText(snap.text);
      setSegments(snap.segments);
      setInlineMentions(snap.mentions);

      const nextKeys = new Set(snap.mentions.map(resourceKey));
      const removed = new Set<string>();
      for (const k of prevInlineKeysRef.current) {
        if (!nextKeys.has(k)) removed.add(k);
      }
      prevInlineKeysRef.current = nextKeys;

      const currentAtts = attachmentsRef.current;
      const existingKeys = new Set(currentAtts.map(resourceKey));
      const added = snap.mentions.filter(item => !existingKeys.has(resourceKey(item)));
      if (removed.size > 0 || added.length > 0) {
        const filtered = currentAtts.filter(item => !removed.has(resourceKey(item)));
        updatePickedResources([...filtered, ...added]);
      }
    },
    [updatePickedResources],
  );

  const handleComposerTriggerChange = useCallback((trig: ComposerMentionTrigger) => {
    if (trig?.active) {
      setMentionQuery(trig.query);
      setMentionMenuSource(trig.kind);
      setMentionMenuOpen(prev => {
        if (!prev) setMentionCategory('all');
        return true;
      });
    } else if (
      mentionMenuOpenRef.current
      && (mentionMenuSourceRef.current === 'at' || mentionMenuSourceRef.current === 'slash')
    ) {
      setMentionMenuOpen(false);
    }
  }, []);

  const handleSelectMentionItem = useCallback(
    (item: SuperAgentResourceAttachment) => {
      const replaceTrigger = mentionMenuSourceRef.current === 'at';
      composerRef.current?.insertMention(item, { replaceTrigger });
      const key = resourceKey(item);
      if (!attachmentsRef.current.some(existing => resourceKey(existing) === key)) {
        updatePickedResources([...attachmentsRef.current, item]);
      }
      if (item.kind === 'motion-template') {
        if (activeModeId === 'motion') updateModeOptions({ motionEngine: 'motion' });
        else if (activeModeId === 'media') updateModeOptions({ mediaSubMode: 'motion' });
      }
      setMentionMenuOpen(false);
      setMentionQuery('');
      requestAnimationFrame(() => composerRef.current?.focus());
    },
    [updatePickedResources, activeModeId, updateModeOptions],
  );

  const handleMenuKey = useCallback((action: 'up' | 'down' | 'confirm' | 'escape') => {
    if (action === 'up') mentionMenuRef.current?.move(-1);
    else if (action === 'down') mentionMenuRef.current?.move(1);
    else if (action === 'confirm') mentionMenuRef.current?.confirm();
    else if (action === 'escape') {
      setMentionMenuOpen(false);
      composerRef.current?.focus();
    }
  }, []);

  const toggleResourceAttachment = (item: SuperAgentResourceAttachment) => {
    const key = resourceKey(item);
    const current = attachmentsRef.current;
    const exists = current.some(existing => resourceKey(existing) === key);
    if (exists) {
      updatePickedResources(current.filter(existing => resourceKey(existing) !== key));
      return false;
    }
    if (!updatePickedResources([...current, item]).includes(item)) return false;
    if (item.kind === 'motion-template') {
      if (activeModeId === 'motion') updateModeOptions({ motionEngine: 'motion' });
      else if (activeModeId === 'media') updateModeOptions({ mediaSubMode: 'motion' });
    }
    return true;
  };

  const scrollTimelineToBottom = useCallback(() => {
    if (followRef.current && listRef.current) {
      listRef.current.scrollTop = listRef.current.scrollHeight;
    }
  }, []);

  const scrollApprovalToBottom = useCallback(() => {
    followRef.current = true;
    window.requestAnimationFrame(() => {
      if (listRef.current) {
        listRef.current.scrollTop = listRef.current.scrollHeight;
      }
    });
  }, []);

  useEffect(() => {
    if (chat?.id || loading || pendingSubmission || hasPendingApproval) {
      void LazyExecutionTimeline.preload().catch(() => {});
    }
  }, [chat?.id, loading, pendingSubmission, hasPendingApproval]);

  useEffect(() => {
    const hasTimeline = Boolean(chat?.messages.length || chat?.approvals.length);
    if (hasTimeline) scrollTimelineToBottom();
  }, [chat?.updatedAt, chat?.messages.length, chat?.approvals.length, scrollTimelineToBottom]);

  useEffect(() => {
    if (!approvalKey) return;
    followRef.current = true;
    const raf = window.requestAnimationFrame(() => {
      if (listRef.current) {
        listRef.current.scrollTop = listRef.current.scrollHeight;
      }
    });
    return () => window.cancelAnimationFrame(raf);
  }, [approvalKey]);

  useEffect(() => {
    if (!chat?.messages.length && listRef.current) {
      listRef.current.scrollTop = 0;
    }
  }, [activeModeId, chat?.id, chat?.messages.length]);

  const focusComposerAfterModeChange = useCallback(() => {
    requestAnimationFrame(() => composerRef.current?.focus());
  }, []);

  const exitActiveMode = useCallback(() => {
    sampleAttachSeqRef.current += 1;
    sampleUploadAbortRef.current?.abort();
    sampleUploadAbortRef.current = null;
    autoSampleKeyRef.current = null;
    pendingSampleUploadRef.current = null;
    setActiveModeId(null);
    resetModeOptions();
    pendingContextTagsRef.current = undefined;
    if (requestedMode) onChangeRequestedMode?.(null);
    focusComposerAfterModeChange();
  }, [requestedMode, onChangeRequestedMode, resetModeOptions, focusComposerAfterModeChange]);

  const applyPickedPromptMeta = useCallback((meta?: PickPromptMeta) => {
    const seq = ++sampleAttachSeqRef.current;
    if (meta?.optionsPatch) {
      updateModeOptions(meta.optionsPatch);
    }
    if (meta?.clearGameAttachments && attachmentsRef.current.some(att => att.kind === 'game-project')) {
      const next = attachmentsRef.current.filter(att => att.kind !== 'game-project');
      attachmentsRef.current = next;
      onAttachmentsChange(next);
    }
    const prevAutoKey = autoSampleKeyRef.current;
    const ref = meta?.referenceImage ?? null;
    if (!ref) {
      sampleUploadAbortRef.current?.abort();
      sampleUploadAbortRef.current = null;
      pendingSampleUploadRef.current = null;
      if (prevAutoKey && attachmentsRef.current.some(att => resourceKey(att) === prevAutoKey)) {
        const next = attachmentsRef.current.filter(att => resourceKey(att) !== prevAutoKey);
        attachmentsRef.current = next;
        onAttachmentsChange(next);
      }
      autoSampleKeyRef.current = null;
      return;
    }

    const inferSampleMime = (filename: string) => {
      const lower = filename.toLowerCase();
      if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
      if (lower.endsWith('.webp')) return 'image/webp';
      return 'image/png';
    };

    const attachUploaded = (uploaded: SuperAgentResourceAttachment) => {
      if (seq !== sampleAttachSeqRef.current) return;
      const nextKey = resourceKey(uploaded);
      const base = prevAutoKey && prevAutoKey !== nextKey
        ? attachmentsRef.current.filter(att => resourceKey(att) !== prevAutoKey)
        : [...attachmentsRef.current];
      if (!base.some(att => resourceKey(att) === nextKey)) {
        base.push(uploaded);
      }
      const capped = base.slice(0, 30);
      autoSampleKeyRef.current = nextKey;
      attachmentsRef.current = capped;
      onAttachmentsChange(capped);
    };

    const sampleChatId = activeUploadChatIdRef.current;
    const sampleCacheKey = `${sampleChatId ?? ''}\0${ref.url}`;
    const cached = sampleReferenceCacheRef.current.get(sampleCacheKey);
    if (cached) {
      pendingSampleUploadRef.current = null;
      attachUploaded(cached);
      return;
    }

    sampleUploadAbortRef.current?.abort();
    const sampleController = new AbortController();
    sampleUploadAbortRef.current = sampleController;
    const uploadTask = (async () => {
      try {
        let res = await fetch(ref.url, { signal: sampleController.signal }).catch(() => null);
        if ((!res || !res.ok) && ref.fallbackUrl) {
          res = await fetch(ref.fallbackUrl, { signal: sampleController.signal }).catch(() => null);
        }
        if (!res || !res.ok) {
          throw new Error(`HTTP ${res?.status ?? 0}`);
        }
        const blob = await res.blob();
        if (!blob.size) throw new Error('Reference sample image was empty');
        const mime = blob.type && blob.type !== 'application/octet-stream' ? blob.type : inferSampleMime(ref.filename);
        const file = new File([blob], ref.filename, { type: mime });
        const uploaded = await uploadSuperAgentFile(file, undefined, {
          chatId: sampleChatId,
          signal: sampleController.signal,
        });
        const titled: SuperAgentResourceAttachment = ref.title
          ? { ...uploaded, title: uploaded.title || ref.title }
          : uploaded;
        if (seq !== sampleAttachSeqRef.current) return;
        sampleReferenceCacheRef.current.set(sampleCacheKey, titled);
        attachUploaded(titled);
        if (titled.kind === 'asset') onResourcesUploaded?.();
      } catch (error) {
        if (seq !== sampleAttachSeqRef.current) return;
        onError(error instanceof Error ? error.message : t('Could not attach reference sample'));
      } finally {
        if (sampleUploadAbortRef.current === sampleController) {
          sampleUploadAbortRef.current = null;
        }
        if (seq === sampleAttachSeqRef.current) {
          pendingSampleUploadRef.current = null;
        }
      }
    })();
    pendingSampleUploadRef.current = uploadTask;
  }, [onAttachmentsChange, onError, onResourcesUploaded, t, updateModeOptions]);

  const switchActiveMode = (value: string) => {
    const mode = findSuperAgentMode(value);
    if (!mode) return;
    if (activeModeId !== mode.id) {
      resetModeOptions();
      pendingContextTagsRef.current = undefined;
    }
    updateModeOptions({}, ['mode']);
    setActiveModeId(mode.id);
    onChangeRequestedMode?.(mode.id);
    focusComposerAfterModeChange();
  };

  const handleStartEditQueued = (item: SuperAgentQueuedMessage) => {
    setEditingQueuedId(item.id);
    setText(item.text);
    setSegments(item.segments ?? []);
    const itemAtts = item.attachments ? [...item.attachments] : [];
    onAttachmentsChange(itemAtts);
    const mentionKeys = new Set(
      (item.segments ?? []).filter(seg => seg.type === 'mention').map(seg => seg.attachmentKey),
    );
    const matchedInline = itemAtts.filter(att => mentionKeys.has(resourceKey(att)));
    setInlineMentions(matchedInline);
    prevInlineKeysRef.current = new Set(matchedInline.map(resourceKey));
    composerRef.current?.setStructuredContent(item.text, item.segments, itemAtts);
    resetModeOptions();
    pendingHiddenInstructionsRef.current = item.hiddenInstructions;
    pendingContextTagsRef.current = item.contextTags;
    if (item.mode && findSuperAgentMode(item.mode)) {
      setActiveModeId(item.mode);
      if (item.workingDir) {
        updateModeOptions({ codingWorkdir: item.workingDir });
      }
    } else {
      setActiveModeId(null);
    }
    requestAnimationFrame(() => composerRef.current?.focus());
  };

  const handleCancelEditQueued = () => {
    setEditingQueuedId(null);
    setText('');
    setSegments([]);
    setInlineMentions([]);
    prevInlineKeysRef.current = new Set();
    composerRef.current?.clear();
    onAttachmentsChange([]);
    pendingHiddenInstructionsRef.current = undefined;
    pendingContextTagsRef.current = undefined;
    setActiveModeId(null);
  };

  const clearComposerAfterSubmit = (options?: { clearAttachments?: boolean; resetMode?: boolean }) => {
    invalidatePendingUploads();
    setText('');
    setSegments([]);
    setInlineMentions([]);
    prevInlineKeysRef.current = new Set();
    composerRef.current?.clear();
    setMentionMenuOpen(false);
    setSelectedStarterId(null);
    autoSampleKeyRef.current = null;
    pendingHiddenInstructionsRef.current = undefined;
    pendingContextTagsRef.current = undefined;
    if (options?.clearAttachments) {
      attachmentsRef.current = [];
      onAttachmentsChange([]);
    }
    if (options?.resetMode) {
      setActiveModeId(null);
      resetModeOptions();
    }
  };

  const restoreComposerDraft = (snapshot: {
    scopeKey: string;
    text: string;
    segments: SuperAgentPromptSegment[];
    mentions: SuperAgentResourceAttachment[];
    attachments: SuperAgentResourceAttachment[];
    hiddenInstructions?: string;
    contextTags?: SuperAgentContextTag[];
    modeId: SuperAgentCreationModeId | null;
    modeOptions: ModeComposerOptions;
    appliedMoneyDefaultPortrait: boolean;
    editedKeys: string[];
    gameTemplate: ModeComposerOptions['gameTemplate'];
    starterId: string | null;
    example: typeof exampleDraftRef.current;
    editingQueuedId?: string | null;
  }) => {
    if (!mountedRef.current || effectiveScopeKeyRef.current !== snapshot.scopeKey) {
      return;
    }
    const currentSnap = composerRef.current?.getSnapshot();
    if (
      (currentSnap && (currentSnap.text.trim() || currentSnap.mentions.length > 0))
      || attachmentsRef.current.length > 0
    ) {
      return;
    }
    if (snapshot.editingQueuedId !== undefined) {
      setEditingQueuedId(snapshot.editingQueuedId);
    }
    setSelectedStarterId(snapshot.starterId);
    exampleDraftRef.current = snapshot.example;
    setText(snapshot.text);
    setSegments(snapshot.segments);
    setInlineMentions(snapshot.mentions);
    prevInlineKeysRef.current = new Set(snapshot.mentions.map(resourceKey));
    composerRef.current?.setStructuredContent(snapshot.text, snapshot.segments, snapshot.attachments);
    attachmentsRef.current = snapshot.attachments;
    onAttachmentsChange(snapshot.attachments);
    pendingHiddenInstructionsRef.current = snapshot.hiddenInstructions;
    pendingContextTagsRef.current = snapshot.contextTags;
    setActiveModeId(snapshot.modeId);
    replaceModeOptions(snapshot.modeOptions);
    appliedMoneyDefaultPortraitRef.current = snapshot.appliedMoneyDefaultPortrait;
    editedOptionKeys.current = new Set(snapshot.editedKeys);
  };

  const handleSubmit = async (overrideBehavior?: SuperAgentFollowUpMode) => {
    if (!canSubmit || submittingRef.current) return;
    submittingRef.current = true;
    const scopeAtStart = effectiveScopeKeyRef.current;
    const submittedDraftRequest = pendingDraftRequestIdRef.current;
    pendingDraftRequestIdRef.current = null;
    const submittedBrief = pendingGameBrief.current;
    pendingGameBrief.current = null;
    try {
      if (pendingSampleUploadRef.current) {
        await pendingSampleUploadRef.current;
        if (!mountedRef.current || effectiveScopeKeyRef.current !== scopeAtStart) return;
      }
      const submitMode = findSuperAgentMode(homeStarter?.modeId ?? activeModeId);
      const activeModeOptions = homeStarter?.options ?? modeOptionsRef.current;
      const gameFormatLabel = canChoosePlayableAd(activeModeOptions)
        ? t(activeModeOptions.gamePlayableAd ? 'Ad-revenue game' : 'Viral game')
        : undefined;
      const gameContextKeys = gameFormatLabel === undefined
        ? activeModeOptions.explicitOptionKeys?.filter(key => key !== 'gamePlayableAd')
        : activeModeOptions.explicitOptionKeys;
      const snap = composerRef.current?.getSnapshot() ?? { text, segments, mentions: inlineMentions };
      const snapText = snap.text || text;
      const snapHasMentions = snap.segments.some(seg => seg.type === 'mention');
      const outgoingSegments = snapHasMentions ? snap.segments : undefined;
      const mergedAttachments: SuperAgentResourceAttachment[] = [...attachmentsRef.current];
      for (const m of snap.mentions) {
        if (!mergedAttachments.some(existing => resourceKey(existing) === resourceKey(m))) {
          mergedAttachments.push(m);
        }
      }
      const resources = activeModeId === 'design' ? keepLatestDesignTemplate(mergedAttachments) : mergedAttachments;
      let cappedAttachments = resources.slice(0, 30);
      const draftSnapshot = {
        scopeKey: scopeAtStart,
        text: snap.text || text,
        segments: snap.segments,
        mentions: snap.mentions,
        attachments: cappedAttachments,
        hiddenInstructions: pendingHiddenInstructionsRef.current,
        contextTags: pendingContextTagsRef.current,
        modeId: activeModeId,
        modeOptions: activeModeOptions,
        appliedMoneyDefaultPortrait: appliedMoneyDefaultPortraitRef.current,
        editedKeys: [...editedOptionKeys.current],
        gameTemplate: modeOptionsRef.current.gameTemplate,
        starterId: selectedStarterId,
        example: exampleDraftRef.current,
      };
      // Keep the preset separate from user attachments until Send, including across failed sends.
      if (homeStarter?.attachment) {
        cappedAttachments = [homeStarter.attachment, ...cappedAttachments];
      }
      if (cappedAttachments.length > 30) {
        onError(t('Remove an attachment to make room for the template.'));
        return;
      }

      // A one-click remix copy is attached to the composer: the next prompt edits that playable copy in place
      // instead of scaffolding a new game, and the copy stays open in the preview while the Agent works.
      const attachedCopy = !editingQueuedId && submitMode?.id === 'game' && latestRemixedGame && !latestRemixedGame.multiplayer
        && cappedAttachments.some(att => att.kind === 'game-project' && att.id === latestRemixedGame.id)
        ? latestRemixedGame
        : null;
      // A newly picked template, or genre/style/setting/layout changes that only a fresh copy can persist,
      // replace the attached copy: those sends take the parameterized template remix path below, which only
      // runs for a new chat. In a chat that already has messages the copy stays attached: parameter changes
      // are forwarded to the in-place edit, and a newly picked template keeps the ordinary send path.
      const engineReadyForScaffold = canPreScaffoldForEngine({
        runtimeOnline,
        agents: effectiveAgents,
        engine: selection.engine,
      });
      const canScaffoldGame = !editingQueuedId && submitMode?.id === 'game' && !chat?.messages.length;
      const copyParamsDiffer = Boolean(attachedCopy && gameOptionsDifferFrom(activeModeOptions, attachedCopy));
      const copyPlan = planRemixCopySend({
        hasCopy: Boolean(attachedCopy),
        canScaffold: canScaffoldGame,
        templatePicked: Boolean(activeModeOptions.gameTemplate),
        paramsDiffer: copyParamsDiffer,
      });
      const copyNeedsFreshRemix = copyPlan === 'fresh-remix';
      const remixCopy = copyPlan === 'edit-copy' ? attachedCopy : null;
      const copyTemplate: GameCard | null = attachedCopy && copyNeedsFreshRemix && !activeModeOptions.gameTemplate && attachedCopy.remixOf
        ? { ...attachedCopy, id: attachedCopy.remixOf, source: 'template', status: 'published', remixOf: null }
        : null;
      if (attachedCopy && copyNeedsFreshRemix) {
        cappedAttachments = cappedAttachments.filter(att => !(att.kind === 'game-project' && att.id === attachedCopy.id));
      }
      if (remixCopy) {
        let instruction = '';
        try {
          instruction = (await gameApi.handoff(remixCopy.id)).agentInstruction;
          rememberInstruction(remixCopy.id, instruction);
        } catch {
          // Offline handoff lookups fall back to a plain in-place edit; the attachment still names the copy.
        }
        if (!mountedRef.current || effectiveScopeKeyRef.current !== scopeAtStart) return;
        const trimmedInput = snapText.trim();
        const hasCustomInputText = Boolean(trimmedInput) && !matchesDefaultGameDescription(remixCopy, trimmedInput);
        const displayTitle = localizedGameTitle(remixCopy, locale);
        // Parameter changes picked in a chat that already has messages cannot re-copy the template,
        // so they are forwarded to the in-place edit as requested modifications.
        const copyOverrideParts = copyParamsDiffer
          ? [
              activeModeOptions.gameGenre && activeModeOptions.gameGenre !== remixCopy.genre
                ? `Genre: ${genreLabels[activeModeOptions.gameGenre]}`
                : '',
              activeModeOptions.gameStyle && activeModeOptions.gameStyle !== remixCopy.style
                ? `Style: ${styleLabels[activeModeOptions.gameStyle]}`
                : '',
              activeModeOptions.gameSetting && activeModeOptions.gameSetting !== remixCopy.setting
                ? `Setting: ${settingLabels[activeModeOptions.gameSetting]}`
                : '',
              activeModeOptions.gameOrientation && activeModeOptions.gameOrientation !== (remixCopy.orientation ?? 'landscape')
                ? `Layout: ${activeModeOptions.gameOrientation === 'portrait' ? 'Portrait (9:16)' : 'Landscape (16:9)'}`
                : '',
            ].filter(Boolean)
          : [];
        const copyForInstructions: GameCard = copyOverrideParts.length > 0
          ? {
              ...remixCopy,
              genre: activeModeOptions.gameGenre ?? remixCopy.genre,
              style: activeModeOptions.gameStyle ?? remixCopy.style,
              setting: activeModeOptions.gameSetting ?? remixCopy.setting,
              orientation: activeModeOptions.gameOrientation ?? remixCopy.orientation,
            }
          : remixCopy;
        const builtInCopy = Boolean(instruction) && isBuiltInTemplateCopyInstruction(instruction, remixCopy.id);
        const overrideNotes = copyOverrideParts.length > 0 && !builtInCopy
          ? `Requested parameter changes for this copy: ${copyOverrideParts.join(', ')}.`
          : undefined;
        const hiddenInstructions = instruction
          ? buildGameHiddenInstructions(
              copyForInstructions,
              instruction,
              overrideNotes,
              builtInCopy
                ? {
                    builtInTemplateRemix: true,
                    hasUserPromptText: hasCustomInputText,
                    parameterOverrides: copyOverrideParts,
                    hasExtraAttachments: cappedAttachments.length > 1,
                    locale,
                  }
                : undefined,
            )
          : undefined;
        const effectiveFollowUp = isRunning ? (overrideBehavior ?? followUpBehavior) : undefined;
        clearComposerAfterSubmit({ clearAttachments: true, resetMode: true });
        followRef.current = true;
        const ok = await onSend(trimmedInput || buildGameUserPrompt(remixCopy, locale), {
          ...(outgoingSegments ? { segments: outgoingSegments } : {}),
          ...(hiddenInstructions ? { hiddenInstructions } : {}),
          contextTags: buildGameContextTags(copyForInstructions, t, gameContextKeys, gameFormatLabel),
          mode: 'game',
          overrideAttachments: cappedAttachments,
          ...(effectiveFollowUp ? { followUpBehavior: effectiveFollowUp } : {}),
          initialArtifact: toGameArtifact(remixCopy, displayTitle),
          interactionTrack: 'direct',
          supportsChoiceCard: false,
        });
        if (!ok) restoreComposerDraft(draftSnapshot);
        return;
      }

      // Other attached games stay as references when a replaced copy is remixed again from its template.
      const freshRemixOfCopy = Boolean(attachedCopy && copyNeedsFreshRemix);
      const pickedGameTemplate = activeModeOptions.gameTemplate ?? copyTemplate;
      const selectedGameTemplate = pickedGameTemplate && !pickedGameTemplate.multiplayer && !isExternalEmbedRemixBlocked(pickedGameTemplate.id)
        ? pickedGameTemplate
        : null;
      const templatePrompt = submitMode?.id === 'game' && selectedGameTemplate ? getGameRemixPrompt(selectedGameTemplate) : '';
      // Only a local template copy is made before the first turn in the cloud: the cloud Agent creates every other
      // game itself, with the composer's options in its turn context. Local agents also scaffold community remixes.
      const isLocalTemplateRemix = Boolean(selectedGameTemplate && !selectedGameTemplate.external);
      // A new game's first send keeps one request ID across retries and sign-in, so it starts one conversation.
      let gameFirstSendId: string | undefined;
      if (canScaffoldGame) {
        const firstSendKey = JSON.stringify([snapText.trim(), activeModeOptions, outgoingSegments, cappedAttachments]);
        if (submittedBrief?.text === snapText.trim()) firstSendRef.current = { key: firstSendKey, id: submittedBrief.requestId };
        gameFirstSendId = firstSendRequestId(firstSendRef, firstSendKey);
      }
      if (
        canScaffoldGame
        && !isExplicitNoCreateAdvisoryPrompt(snapText)
        && (getCachedCloudDisklessMode()
          ? isLocalTemplateRemix
          : selectedGameTemplate && (engineReadyForScaffold || isLocalTemplateRemix))
        && (freshRemixOfCopy || !cappedAttachments.some(att => att.kind === 'game-project'))
      ) {
        // The new game project also occupies an attachment slot.
        if (cappedAttachments.length === 30) {
          onError(t('Remove an attachment to make room for the template.'));
          return;
        }
        const selectedTemplate = selectedGameTemplate;
        const firstSendId = gameFirstSendId!;
        const pendingGameText = getCachedCloudDisklessMode() ? snapText.trim() || (selectedTemplate
          ? t('Remix · {title}', { title: localizedGameTitle(selectedTemplate, locale) }) : gameBrief) : '';
        if (pendingGameText) {
          setPendingSubmission({ id: firstSendId, text: pendingGameText, segments: outgoingSegments,
            attachments: cappedAttachments, startedAt: Date.now(), preparingGame: true });
          clearComposerAfterSubmit({ clearAttachments: true });
          followRef.current = true;
        }
        setScaffoldingGame(true);
        const scaffoldToken = ++scaffoldTokenRef.current;
        let gameScaffoldSent = false;
        let createdGameId: string | null = null;
        let deleteDraftOnSendFailure = false;
        const trackedCreate = {
          ...(selectedTemplate ? { source: selectedTemplate } : {}),
          brief: {
            genre: activeModeOptions.gameGenre ?? selectedTemplate?.genre ?? null,
            style: activeModeOptions.gameStyle ?? selectedTemplate?.style ?? null,
            setting: activeModeOptions.gameSetting ?? selectedTemplate?.setting ?? null,
            orientation: (
              activeModeOptions.gameOrientation
              ?? (selectedTemplate?.external
                ? (isPlayableAd(activeModeOptions) ? 'portrait' : selectedTemplate.orientation ?? 'landscape')
                : effectiveGameOrientation(activeModeOptions) ?? selectedTemplate?.orientation ?? 'landscape')
            ) as 'landscape' | 'portrait',
            multiplayer: false,
            playableAd: isPlayableAd(activeModeOptions),
            hasPrompt: Boolean(snapText.trim()),
          },
        };
        const createRoute = selectedTemplate ? 'remix' as const : 'brief' as const;
        try {
          const localRemixOverrides = selectedTemplate && !selectedTemplate.external
            ? {
                ...(activeModeOptions.gameGenre ? { genre: activeModeOptions.gameGenre } : {}),
                ...(activeModeOptions.gameStyle ? { style: activeModeOptions.gameStyle } : {}),
                ...(activeModeOptions.gameSetting ? { setting: activeModeOptions.gameSetting } : {}),
                ...(activeModeOptions.gameOrientation ? { orientation: activeModeOptions.gameOrientation } : {}),
              }
            : undefined;
          if (selectedTemplate && !selectedTemplate.external && selectedRemix.current?.game !== selectedTemplate) {
            selectedRemix.current = gameRemixIntent(selectedTemplate);
          }
          const created = selectedTemplate && !selectedTemplate.external
            ? await selectedRemix.current!.copy({ ...localRemixOverrides, requestId: firstSendId })
            : await gameApi.create(
                selectedTemplate?.external
                  ? {
                      prompt: [communityRemixPrompt(selectedTemplate), snapText.trim()].filter(Boolean).join('\n\n'),
                      genre: activeModeOptions.gameGenre ?? selectedTemplate.genre,
                      style: activeModeOptions.gameStyle ?? selectedTemplate.style,
                      setting: activeModeOptions.gameSetting ?? selectedTemplate.setting,
                      multiplayer: false,
                      // The Game Studio switch decides the format: money-making builds a portrait playable ad
                      // even from a landscape community template; the viral-game mode keeps the template's layout.
                      orientation: activeModeOptions.gameOrientation
                        ?? (isPlayableAd(activeModeOptions) ? 'portrait' : selectedTemplate.orientation ?? 'landscape'),
                      playableAd: isPlayableAd(activeModeOptions),
                      requestId: firstSendId,
                    }
                  : {
                      prompt: snapText.trim() || gameBrief,
                      genre: activeModeOptions.gameGenre,
                      style: activeModeOptions.gameStyle,
                      setting: activeModeOptions.gameSetting,
                      multiplayer: false,
                      ...(effectiveGameOrientation(activeModeOptions) ? { orientation: effectiveGameOrientation(activeModeOptions)! } : {}),
                      playableAd: isPlayableAd(activeModeOptions),
                      requestId: firstSendId,
                    },
              );
          createdGameId = created.game.id;
          rememberInstruction(created.game.id, created.agentInstruction);
          if (!mountedRef.current || effectiveScopeKeyRef.current !== scopeAtStart) return;
          const displayTitle = localizedGameTitle(created.game, locale);
          const ready = created.game.status === 'ready' || created.game.status === 'published' || isPlayableRemixDraft(created.game);
          const userVisiblePrompt = snapText.trim() || templatePrompt || buildGameUserPrompt(created.game, locale);
          const remixOverrideParts = selectedTemplate && !selectedTemplate.external
            ? [
                activeModeOptions.gameGenre && activeModeOptions.gameGenre !== selectedTemplate.genre
                  ? `Genre: ${genreLabels[activeModeOptions.gameGenre]}`
                  : '',
                activeModeOptions.gameStyle && activeModeOptions.gameStyle !== selectedTemplate.style
                  ? `Style: ${styleLabels[activeModeOptions.gameStyle]}`
                  : '',
                activeModeOptions.gameSetting && activeModeOptions.gameSetting !== selectedTemplate.setting
                  ? `Setting: ${settingLabels[activeModeOptions.gameSetting]}`
                  : '',
                activeModeOptions.gameOrientation && activeModeOptions.gameOrientation !== (selectedTemplate.orientation ?? 'landscape')
                  ? `Layout: ${activeModeOptions.gameOrientation === 'portrait' ? 'Portrait (9:16)' : 'Landscape (16:9)'}`
                  : '',
              ].filter(Boolean)
            : [];
          const isBuiltInTemplateRemix = Boolean(
            selectedTemplate && isReadyBuiltInTemplate(selectedTemplate),
          );
          const trimmedInput = snapText.trim();
          const hasCustomInputText = Boolean(trimmedInput)
            && !(selectedTemplate && (trimmedInput === templatePrompt
              || matchesDefaultGameDescription(selectedTemplate, trimmedInput)));
          const remixUserNotes = [
            remixOverrideParts.length > 0 ? `Requested remix overrides: ${remixOverrideParts.join(', ')}.` : '',
            hasCustomInputText ? trimmedInput : '',
          ].filter(Boolean).join('\n');
          const effectiveGameForInstructions = selectedTemplate && !selectedTemplate.external
            ? {
                ...created.game,
                genre: activeModeOptions.gameGenre ?? created.game.genre,
                style: activeModeOptions.gameStyle ?? created.game.style,
                setting: activeModeOptions.gameSetting ?? created.game.setting,
                orientation: activeModeOptions.gameOrientation ?? created.game.orientation,
                playableAd: (activeModeOptions.gameOrientation ?? created.game.orientation) === 'landscape'
                  ? false
                  : created.game.playableAd,
              }
            : created.game;
          const hiddenInstructions = buildGameHiddenInstructions(
            effectiveGameForInstructions,
            created.agentInstruction,
            selectedTemplate && remixUserNotes ? remixUserNotes : undefined,
            isBuiltInTemplateRemix
              ? {
                  builtInTemplateRemix: true,
                  hasUserPromptText: hasCustomInputText,
                  parameterOverrides: remixOverrideParts,
                  hasExtraAttachments: cappedAttachments.length > 0,
                  locale,
                }
              : { monetizableMiniGame: !isLocalTemplateRemix && activeModeOptions.gamePlayableAd && effectiveGameForInstructions.orientation === 'landscape' },
          );
          const contextTags: SuperAgentContextTag[] = [
            ...buildGameContextTags(
              { ...effectiveGameForInstructions, playableAd: isPlayableAd(activeModeOptions) || Boolean(effectiveGameForInstructions.playableAd) },
              t, gameContextKeys, gameFormatLabel,
            ),
            ...(selectedTemplate
              ? [{ kind: 'param' as const, optionKey: 'gameTemplate', source: activeModeOptions.explicitOptionKeys?.includes('gameTemplate') ? 'explicit' as const : 'default' as const, label: `${t('Remix', undefined, 'game')} · ${localizedGameTitle(selectedTemplate, locale)}` }]
              : []),
          ];
          const nextAttachments = [...cappedAttachments, toGameResourceAttachment(effectiveGameForInstructions, displayTitle)];
          deleteDraftOnSendFailure = !getCachedCloudDisklessMode() && !ready && !isBuiltInTemplateRemix;
          if (pendingGameText) {
            setPendingSubmission(current => current && { ...current, text: userVisiblePrompt, contextTags, preparingGame: false });
            setActiveModeId(null);
            resetModeOptions();
          } else {
            clearComposerAfterSubmit({ clearAttachments: true, resetMode: true });
          }
          followRef.current = true;
          gameScaffoldSent = true;
          const ok = await onSend(userVisiblePrompt, {
            ...(outgoingSegments ? { segments: outgoingSegments } : {}),
            hiddenInstructions,
            contextTags,
            mode: 'game',
            overrideAttachments: nextAttachments,
            // A built-in template copy is playable before the Agent starts editing it, so open it right away.
            ...(ready || isBuiltInTemplateRemix ? { initialArtifact: toGameArtifact(effectiveGameForInstructions, displayTitle) } : {}),
            requestId: firstSendId,
            interactionTrack: 'direct',
            supportsChoiceCard: false,
          });
          if (ok) {
            if (effectiveScopeKeyRef.current === scopeAtStart) firstSendRef.current = null;
            reportGameCreate(createRoute, { game: created.game, handoff: 'super_agent' }, trackedCreate);
          } else {
            restoreComposerDraft(draftSnapshot);
            if (deleteDraftOnSendFailure) {
              if (effectiveScopeKeyRef.current === scopeAtStart) firstSendRef.current = null;
              void gameApi.delete(created.game.id).catch(() => {});
            }
          }
          return;
        } catch (error) {
          if (pendingGameText || gameScaffoldSent) restoreComposerDraft(draftSnapshot);
          if (gameScaffoldSent) {
            if (createdGameId && deleteDraftOnSendFailure) {
              if (effectiveScopeKeyRef.current === scopeAtStart) firstSendRef.current = null;
              void gameApi.delete(createdGameId).catch(() => {});
            }
            return;
          }
          reportGameCreate(createRoute, { error: error instanceof TypeError ? 'service_unavailable' : 'rejected' }, trackedCreate);
          if (!mountedRef.current || effectiveScopeKeyRef.current !== scopeAtStart) return;
          if (selectedTemplate?.templatePublicationId) {
            onError(error instanceof Error ? error.message : t('Could not remix template'));
            return;
          }
          // In the cloud only a template copy reaches here; report its failure rather than sending without the copy.
          if (getCachedCloudDisklessMode()) {
            onError(t('The game could not be created: {reason}', { reason: error instanceof Error && error.message ? error.message : String(error) }));
            return;
          }
          // Fall back to prompt prefix when offline or local game service is unavailable.
        } finally {
          // Only the scaffold that still owns the composer may unlock it; a stale one must not clear a newer scope.
          if (scaffoldTokenRef.current === scaffoldToken) setScaffoldingGame(false);
          if (pendingGameText) {
            setPendingSubmission(prev => (prev?.id === firstSendId ? null : prev));
          }
        }
      }

      const attachedImageReferences = cappedAttachments
        .filter((att): att is SuperAgentResourceAttachment & { versionId: string } =>
          att.kind === 'asset' && att.modality === 'image' && Boolean(att.versionId))
        .map(att => ({ assetId: att.id, versionId: att.versionId }));
      const hasInputImage = attachedImageReferences.length > 0
        || cappedAttachments.some(att =>
          (att.kind === 'asset' && att.modality === 'image')
          || (att.kind === 'file' && (
            att.mimeType?.startsWith('image/')
            || /\.(?:png|jpe?g|webp|gif|avif|bmp)$/i.test(att.filePath ?? att.title ?? '')
          )));
      const mediaExtra: MediaPromptExtra = {
        routes: mediaRoutesRef.current,
        providers: mediaProvidersRef.current,
        hasInputImage,
        attachedImageReferences,
      };
      // The default-on playable ad only shapes a brand-new game; edits keep the attached game's format.
      const startsNewGame = submitMode?.id === 'game' && !chat?.messages.length && !cappedAttachments.some(att => att.kind === 'game-project');
      const promptModeOptions = startsNewGame ? activeModeOptions : withoutImplicitPlayableAd(activeModeOptions);
      const prefix = submitMode
        ? formatModePromptPrefix(submitMode, promptModeOptions, mediaModelsRef.current, mediaExtra)
        : '';
      const modeDirective = submitMode
        ? buildModeHiddenDirective(submitMode, promptModeOptions, mediaModelsRef.current, mediaExtra)
        : undefined;
      const annotationSummary = cappedAttachments
        .filter(att => att.kind === 'browser-annotation')
        .map(att => att.annotation?.comment?.trim() || '')
        .filter(Boolean)
        .join('\n')
        || (hasBrowserAnnotation ? t('Update the page based on the attached browser preview annotations.') : '');
      // A community game is never copied: in the cloud its remix brief goes to the Agent with the user's message.
      const communityRemix = canScaffoldGame && getCachedCloudDisklessMode() && selectedGameTemplate?.external
        ? communityRemixPrompt(selectedGameTemplate)
        : '';
      const cloudGameFirstSendId = getCachedCloudDisklessMode() ? gameFirstSendId : undefined;
      const rawBody = [snapText.trim(), communityRemix].filter(Boolean).join('\n\n')
        || annotationSummary || cloneUrl || templatePrompt || (submitMode?.id === 'game' ? gameBrief : '')
        || snap.mentions.map(item => `@${item.title}`).join(' ');
      const bodySegments = outgoingSegments && communityRemix
        ? [...outgoingSegments, { type: 'text' as const, text: `\n\n${communityRemix}` }]
        : outgoingSegments;
      let outgoingAttachments = cappedAttachments;
      let scaffoldNote = '';
      let initialArtifact: Partial<SuperAgentArtifact> | undefined;

      const deriveDraftTitle = (fallback: string) => {
        const line = snapText.trim().split(/\r?\n/, 1)[0]?.replace(/\s+/g, ' ').trim() || '';
        if (!line) return fallback;
        return line.length > 48 ? `${line.slice(0, 47).trim()}…` : line;
      };

      const scaffoldDesignScenario =
        submitMode?.id === 'design' && activeModeOptions.designFormat === 'html'
          ? activeModeOptions.designScenario
          : submitMode?.id === 'research'
            ? researchDesignScenario(activeModeOptions.researchFormat)
            : submitMode?.id === 'visualization'
              ? visualizationDesignScenario(activeModeOptions.vizType)
              : null;

      // Only pre-scaffold Design/Motion projects on Turn 1 when the user explicitly picked a template;
      // blank prompts are delegated to the Agent so Q&A/discussion turns create zero orphan projects.
      const selectedDesignTemplate = cappedAttachments.find(att => att.kind === 'design-template');
      const selectedMotionTemplate = cappedAttachments.find(att => att.kind === 'motion-template');

      if (
        !editingQueuedId
        && !chat?.messages.length
        && engineReadyForScaffold
        && !isExplicitNoCreateAdvisoryPrompt(snapText)
        && scaffoldDesignScenario
        // The cloud Agent creates the design project from the attached template itself.
        && !getCachedCloudDisklessMode()
        && selectedDesignTemplate
        && !cappedAttachments.some(att => att.kind === 'design-project')
      ) {
        try {
          const scenarioLabel = findDesignScenario(scaffoldDesignScenario)?.label || 'Design project';
          const { project } = await designClient.createProject({
            scenario: scaffoldDesignScenario,
            title: deriveDraftTitle(t(scenarioLabel)),
            templateId: selectedDesignTemplate.id,
          });
          if (project?.id) {
            initialArtifact = {
              id: `design:${project.id}`,
              kind: 'design-project',
              title: project.title,
              subtitle: project.scenario,
              projectId: project.id,
              scenario: project.scenario,
              entry: project.entry,
              revision: project.revision,
              url: `${designRoutes.raw(project.id, project.entry)}?rev=${encodeURIComponent(project.revision || '')}`,
            };
            outgoingAttachments = [
              ...cappedAttachments,
              {
                id: project.id,
                kind: 'design-project' as const,
                title: project.title,
                subtitle: project.scenario,
                scenario: project.scenario,
              },
            ].slice(0, 30);
            scaffoldNote = `An editable Design Studio project is already created and open in the right-hand editor: projectId="${project.id}" (scenario="${project.scenario}", entry="${project.entry}", revision="${project.revision}"). Edit this existing project directly with opendesign_file_write(action="write", studio="design", projectId="${project.id}") instead of creating a duplicate project.`;
          }
        } catch {
          // Fall back cleanly to Agent tool creation when offline or mocked.
        }
      } else if (
        !editingQueuedId
        && !chat?.messages.length
        && engineReadyForScaffold
        && !isExplicitNoCreateAdvisoryPrompt(snapText)
        // The cloud Agent creates the Motion project from the attached template itself.
        && !getCachedCloudDisklessMode()
        && ((submitMode?.id === 'motion' && activeModeOptions.motionEngine !== 'video-model')
          || (submitMode?.id === 'media' && activeModeOptions.mediaSubMode === 'motion'))
        && selectedMotionTemplate
        && !cappedAttachments.some(att => att.kind === 'motion-project')
      ) {
        try {
          const statusRes = await fetch('/motion-api/project/status');
          if (statusRes.ok) {
            const status = (await statusRes.json()) as { revision?: string; projectId?: string };
            if (typeof status?.revision === 'string' && /^[a-f0-9]{64}$/.test(status.revision)) {
              const createRes = await fetch('/motion-api/projects', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  expectedRevision: status.revision,
                  ...(status.projectId ? { expectedProjectId: status.projectId } : {}),
                  title: deriveDraftTitle(t('Motion Video')),
                  instruction: snapText.trim() || prefix,
                  templateId: selectedMotionTemplate.id,
                  ...readV2ShareReferral(),
                }),
              });
              if (createRes.ok) {
                const created = (await createRes.json()) as {
                  projectId?: string;
                  projectTitle?: string;
                  sessionId?: string;
                  revision?: string;
                };
                if (created?.projectId) {
                  const title = created.projectTitle || deriveDraftTitle(t('Motion Video'));
                  initialArtifact = {
                    id: `motion:${created.projectId}`,
                    kind: 'motion-project',
                    title,
                    subtitle: 'Motion Studio',
                    projectId: created.projectId,
                    ...(created.sessionId ? { sessionId: created.sessionId } : {}),
                    ...(created.revision ? { revision: created.revision } : {}),
                  };
                  outgoingAttachments = [
                    ...cappedAttachments,
                    {
                      id: created.projectId,
                      kind: 'motion-project' as const,
                      title,
                      subtitle: 'Motion Studio',
                    },
                  ].slice(0, 30);
                  scaffoldNote = `An editable Motion Studio project is already created and open in the right-hand editor: projectId="${created.projectId}". Edit this existing project directly with opendesign_file_write(action="write", studio="motion", projectId="${created.projectId}") instead of creating a duplicate project.`;
                }
              }
            }
          }
        } catch {
          // Fall back cleanly to Agent tool creation when offline, uninitialized, or mocked.
        }
      }

      const hiddenInstructions = [
        scaffoldNote,
        (prefix || modeDirective) && [
          'If this workflow matches the current user request, use its settings according to the structured option sources. An untouched setting is only a fallback.',
          prefix,
          modeDirective,
        ].filter(Boolean).join('\n'),
        pendingHiddenInstructionsRef.current,
      ].filter(Boolean).join('\n\n') || undefined;
      const builtTags = submitMode
        ? buildModeContextTags(submitMode, promptModeOptions, mediaModelsRef.current, t, locale, mediaExtra)
        : [];
      const contextTags = mergeSeededOptionTags(pendingContextTagsRef.current, builtTags, editedOptionKeys.current, Boolean(editingQueuedId));
      if (!mountedRef.current || effectiveScopeKeyRef.current !== scopeAtStart) return;
      if (editingQueuedId && onUpdateQueued) {
        const targetQueuedId = editingQueuedId;
        const patch = {
          text: rawBody,
          ...(bodySegments ? { segments: bodySegments } : { segments: [] }),
          attachments: outgoingAttachments,
          contextTags: contextTags ?? [],
          hiddenInstructions: hiddenInstructions ?? '',
          mode: submitMode?.id ?? null,
          ...(submitMode?.id === 'coding' ? { workingDir: activeModeOptions.codingWorkdir.trim() } : {}),
        };
        setEditingQueuedId(null);
        clearComposerAfterSubmit({ clearAttachments: true, resetMode: true });
        const ok = await onUpdateQueued(targetQueuedId, patch);
        if (!ok) {
          restoreComposerDraft({ ...draftSnapshot, editingQueuedId: targetQueuedId });
        }
        return;
      }

      const isFirstTurnBlankChat =
        !chat?.messages.length
        && !chat?.externalHandoff
        && !(chat?.artifacts?.length);
      const isBlankDesignMode =
        submitMode?.id === 'design'
        || submitMode?.id === 'website'
        || submitMode?.id === 'deck'
        || submitMode?.id === 'document';
      const isBlankGameMode = submitMode?.id === 'game' && !activeModeOptions.gameTemplate && !communityRemix;
      const isBlankMotionMode = submitMode?.id === 'motion' && activeModeOptions.motionEngine !== 'video-model';
      const isEligibleCreativeAlignMode =
        isBlankGameMode || isBlankDesignMode || isBlankMotionMode || submitMode === null;
      const enableCreativeAlign =
        isFirstTurnBlankChat
        && outgoingAttachments.length === 0
        && !initialArtifact
        && !communityRemix
        && !pendingHiddenInstructionsRef.current
        && isEligibleCreativeAlignMode;
      const activeCardDraft =
        !isRunning && !editingQueuedId && activeChoiceCardDraftRef.current?.isDirty
          ? activeChoiceCardDraftRef.current
          : null;
      const matchedCardOrigin = activeCardDraft && chat?.messages.length
        ? findChoiceCardOriginTurn(chat.messages, activeCardDraft.card.id)
        : {};
      const canMergeChoiceCardDraft = Boolean(
        activeCardDraft
        && matchedCardOrigin.isLatestTurn
        && matchedCardOrigin.cardMessage?.choiceCard
        && !matchedCardOrigin.cardMessage.choiceCard.submitted,
      );
      let outgoingBody = rawBody;
      let mergedChoiceCardResponse: SuperAgentChoiceCardResponse | undefined;
      let effectiveModeId = submitMode?.id;
      let effectiveContextTags = contextTags;
      let effectiveHiddenInstructions = hiddenInstructions;
      if (canMergeChoiceCardDraft && activeCardDraft) {
        const summaryLines = summarizeChoiceCardSelections(activeCardDraft.card, activeCardDraft.selections)
          .map(item => `- ${item.groupLabel}: ${item.optionLabels.join(', ')}`);
        if (summaryLines.length > 0) {
          outgoingBody = `${rawBody}\n\n${t('Proceed with these choices:')}\n${summaryLines.join('\n')}`;
        }
        mergedChoiceCardResponse = {
          cardId: activeCardDraft.card.id,
          selections: activeCardDraft.selections,
          generateConceptArt: false,
          usedDefaults: false,
        };
        if (!effectiveModeId && matchedCardOrigin.originUser?.mode) {
          effectiveModeId = matchedCardOrigin.originUser.mode;
        }
        if (!effectiveContextTags?.length && matchedCardOrigin.originUser?.contextTags?.length) {
          effectiveContextTags = matchedCardOrigin.originUser.contextTags;
        }
        if (!effectiveHiddenInstructions && matchedCardOrigin.originUser?.hiddenInstructions?.trim()) {
          effectiveHiddenInstructions = matchedCardOrigin.originUser.hiddenInstructions;
        }
        activeChoiceCardDraftRef.current = null;
      }
      const effectiveFollowUp = isRunning ? (overrideBehavior ?? followUpBehavior) : undefined;
      const isImmediateTurn = effectiveFollowUp !== 'queue';
      const optimisticId = `optimistic-${Date.now()}`;
      if (isImmediateTurn) {
        setPendingSubmission({
          id: optimisticId,
          text: outgoingBody,
          ...(bodySegments ? { segments: bodySegments } : {}),
          attachments: outgoingAttachments,
          contextTags: effectiveContextTags,
          startedAt: Date.now(),
        });
        followRef.current = true;
      }
      const matchedDraftRequestId = submittedDraftRequest && submittedDraftRequest.text.trim() === snapText.trim()
        ? submittedDraftRequest.requestId
        : undefined;
      const effectiveRequestId = cloudGameFirstSendId ?? matchedDraftRequestId;
      clearComposerAfterSubmit({ clearAttachments: true, resetMode: true });
      try {
        const ok = await onSend(outgoingBody, {
          ...(bodySegments ? { segments: bodySegments } : {}),
          overrideAttachments: outgoingAttachments,
          ...(effectiveHiddenInstructions ? { hiddenInstructions: effectiveHiddenInstructions } : {}),
          ...(effectiveContextTags?.length ? { contextTags: effectiveContextTags } : {}),
          ...(effectiveModeId ? { mode: effectiveModeId } : {}),
          ...(submitMode?.id === 'coding' && activeModeOptions.codingWorkdir.trim()
            ? { workingDir: activeModeOptions.codingWorkdir.trim() }
            : {}),
          ...(initialArtifact ? { initialArtifact } : {}),
          ...(effectiveFollowUp ? { followUpBehavior: effectiveFollowUp } : {}),
          ...(effectiveRequestId ? { requestId: effectiveRequestId } : {}),
          ...(mergedChoiceCardResponse ? { choiceCardResponse: mergedChoiceCardResponse } : {}),
          interactionTrack: enableCreativeAlign ? 'creative-align' : 'direct',
          supportsChoiceCard: enableCreativeAlign,
        });
        if (!ok) {
          if (canMergeChoiceCardDraft && activeCardDraft) {
            activeChoiceCardDraftRef.current = activeCardDraft;
          }
          if (matchedDraftRequestId && effectiveScopeKeyRef.current === scopeAtStart) {
            pendingDraftRequestIdRef.current = submittedDraftRequest;
          }
          restoreComposerDraft(draftSnapshot);
        } else if (cloudGameFirstSendId && effectiveScopeKeyRef.current === scopeAtStart) {
          firstSendRef.current = null;
        }
      } finally {
        if (isImmediateTurn) {
          setPendingSubmission(prev => (prev?.id === optimisticId ? null : prev));
        }
      }
    } finally {
      // The scope-change effect already released this flag for the new scope; a late settlement of the previous
      // scope's submit must not unlock a submit that the new scope has started since.
      if (effectiveScopeKeyRef.current === scopeAtStart) submittingRef.current = false;
    }
  };

  const handleSubmitRef = useRef<() => Promise<void>>(async () => {});
  handleSubmitRef.current = () => handleSubmit();
  useEffect(() => {
    if (!active || chat) pendingGameBrief.current = null;
    const brief = pendingGameBrief.current;
    if (!brief || text !== brief.text || activeMode?.id !== 'game') return;
    if (!canSubmit || selection.runtimeId !== PILOT_RUNTIME_ID) return;
    void handleSubmitRef.current();
  }, [draftSeed, active, chat, activeMode?.id, canSubmit, text, selection.runtimeId]);
  useEffect(() => {
    if (!autoSendPromptTick) return;
    setAutoSendPromptTick(0);
    if (!canSubmit || submittingRef.current) return;
    void handleSubmitRef.current();
  }, [autoSendPromptTick, canSubmit]);

  /**
   * Uploads picked or dropped files. Only as many as still fit the message are added, and one failed file does
   * not stop the others; the user is shown every omitted or failed file and can retry failures in place.
   */
  const handleFilesUpload = async (
    input: File[] | FileList | null,
    dropped?: { uploads: PendingUpload[]; skipped: number; skippedNames?: string[] },
  ) => {
    const all = dropped?.uploads ?? (input ? pendingUploads(input) : []);
    if ((!all.length && !(dropped?.skipped)) || activeUploadIdRef.current !== null) return;
    const sessionAtStart = uploadSessionRef.current;
    const uploadChatId = activeUploadChatIdRef.current;
    const uploadId = ++uploadSeqRef.current;
    const controller = new AbortController();
    uploadAbortRef.current = controller;
    activeUploadIdRef.current = uploadId;
    const room = Math.max(0, MAX_TURN_ATTACHMENTS - attachmentsRef.current.length);
    const batch = all.slice(0, room);
    const omittedFromBatch = all.slice(room);
    const droppedSkippedNames = dropped?.skippedNames ?? [];
    const omittedNames = [
      ...omittedFromBatch.map(item => item.path),
      ...droppedSkippedNames,
    ];
    const notAdded = omittedFromBatch.length + (dropped?.skipped ?? 0);
    const notify = (message: string, tone: 'info' | 'error') => (onNotify ? onNotify(message, tone) : onError(message));
    setUploading(true);
    try {
      const added: SuperAgentResourceAttachment[] = [];
      const failed: { name: string; reason: string }[] = [];
      const uploadedItems: UploadBatchItem[] = [];
      const failedItems: UploadBatchItem[] = [];
      let uploadedMedia = false;
      for (let idx = 0; idx < batch.length; idx += 1) {
        const entry = batch[idx];
        const { file, path } = entry;
        if (uploadSessionRef.current !== sessionAtStart) break;
        try {
          const attachment = await uploadSuperAgentFile(file, path, {
            chatId: uploadChatId,
            signal: controller.signal,
          });
          if (attachment.kind === 'asset') uploadedMedia = true;
          if (uploadSessionRef.current !== sessionAtStart) break;
          added.push(attachment);
          uploadedItems.push({
            key: `${uploadId}-ok-${idx}-${path}`,
            name: path,
            status: 'uploaded',
          });
          composerRef.current?.insertMention(attachment, { replaceTrigger: false });
        } catch (error) {
          if (uploadSessionRef.current !== sessionAtStart) break;
          const reason = t(error instanceof Error && error.message ? error.message : 'Could not upload file');
          failed.push({ name: path, reason });
          failedItems.push({
            key: `${uploadId}-fail-${idx}-${path}`,
            name: path,
            status: 'failed',
            reason,
            upload: entry,
          });
        }
      }
      if (uploadedMedia && mountedRef.current && activeRef.current) onResourcesUploaded?.();
      if (uploadSessionRef.current !== sessionAtStart) return;
      const next = [...attachmentsRef.current];
      for (const item of added) {
        if (!next.some(existing => resourceKey(existing) === resourceKey(item))) {
          next.push(item);
        }
      }
      if (added.length) onAttachmentsChange(next.slice(0, MAX_TURN_ATTACHMENTS));
      const skippedReason = t('Limit of {max} files reached', { max: MAX_TURN_ATTACHMENTS });
      const skippedItems: UploadBatchItem[] = omittedNames.map((name, idx) => ({
        key: `${uploadId}-skip-${idx}-${name}`,
        name,
        status: 'skipped',
        reason: skippedReason,
      }));
      if (failedItems.length > 0 || skippedItems.length > 0) {
        setUploadBatchItems([...failedItems, ...skippedItems, ...uploadedItems]);
      } else {
        setUploadBatchItems([]);
      }
      // These name the user's own files, so they go through the authored-feedback toast; the toast translates
      // the sentence and keeps the file names (see studio/src/i18n/systemMessages.ts).
      if (failed.length) {
        const shown = failed.map(item => `${item.name} (${item.reason})`).join('; ');
        notify(`${failed.length} files were not uploaded: ${shown}`, 'error');
      }
      if (notAdded > 0) {
        notify(
          omittedNames.length > 0
            ? `A message can carry ${MAX_TURN_ATTACHMENTS} files; ${notAdded} more were not added: ${omittedNames.join(', ')}`
            : `A message can carry ${MAX_TURN_ATTACHMENTS} files; ${notAdded} more were not added`,
          'error',
        );
      }
      if (added.length) {
        setMentionMenuOpen(false);
        requestAnimationFrame(() => composerRef.current?.focus());
      }
    } finally {
      if (uploadAbortRef.current === controller) uploadAbortRef.current = null;
      if (activeUploadIdRef.current === uploadId) {
        activeUploadIdRef.current = null;
        setUploading(false);
        if (uploadInputRef.current) uploadInputRef.current.value = '';
        if (folderInputRef.current) folderInputRef.current.value = '';
      }
    }
  };

  /** Retries all failed uploads in the current batch report, or one specific item by key. */
  const handleRetryFailedUploads = async (targetKey?: string) => {
    if (activeUploadIdRef.current !== null) return;
    const targets = uploadBatchItemsRef.current.filter(
      item => item.status === 'failed' && item.upload && (!targetKey || item.key === targetKey),
    );
    if (!targets.length) return;
    const sessionAtStart = uploadSessionRef.current;
    const uploadChatId = activeUploadChatIdRef.current;
    const uploadId = ++uploadSeqRef.current;
    const controller = new AbortController();
    uploadAbortRef.current = controller;
    activeUploadIdRef.current = uploadId;
    const room = Math.max(0, MAX_TURN_ATTACHMENTS - attachmentsRef.current.length);
    const toRetry = targets.slice(0, room);
    const overflow = targets.slice(room);
    const notify = (message: string, tone: 'info' | 'error') => (onNotify ? onNotify(message, tone) : onError(message));
    setUploading(true);
    try {
      const added: SuperAgentResourceAttachment[] = [];
      const succeededKeys = new Set<string>();
      const failedReasons = new Map<string, string>();
      const stillFailed: { name: string; reason: string }[] = [];
      let uploadedMedia = false;
      for (const item of toRetry) {
        if (uploadSessionRef.current !== sessionAtStart) break;
        const pending = item.upload!;
        try {
          const attachment = await uploadSuperAgentFile(pending.file, pending.path, {
            chatId: uploadChatId,
            signal: controller.signal,
          });
          if (attachment.kind === 'asset') uploadedMedia = true;
          if (uploadSessionRef.current !== sessionAtStart) break;
          added.push(attachment);
          succeededKeys.add(item.key);
          composerRef.current?.insertMention(attachment, { replaceTrigger: false });
        } catch (error) {
          if (uploadSessionRef.current !== sessionAtStart) break;
          const reason = t(error instanceof Error && error.message ? error.message : 'Could not upload file');
          failedReasons.set(item.key, reason);
          stillFailed.push({ name: pending.path, reason });
        }
      }
      if (uploadedMedia && mountedRef.current && activeRef.current) onResourcesUploaded?.();
      if (uploadSessionRef.current !== sessionAtStart) return;
      const next = [...attachmentsRef.current];
      for (const item of added) {
        if (!next.some(existing => resourceKey(existing) === resourceKey(item))) {
          next.push(item);
        }
      }
      if (added.length) onAttachmentsChange(next.slice(0, MAX_TURN_ATTACHMENTS));
      setUploadBatchItems(prev => {
        const updated = prev.map((item): UploadBatchItem => {
          if (succeededKeys.has(item.key)) {
            return { key: item.key, name: item.name, status: 'uploaded' };
          }
          const nextReason = failedReasons.get(item.key);
          if (nextReason !== undefined) {
            return { ...item, status: 'failed', reason: nextReason };
          }
          return item;
        });
        return updated.some(item => item.status !== 'uploaded') ? updated : [];
      });
      if (stillFailed.length) {
        const shown = stillFailed.map(item => `${item.name} (${item.reason})`).join('; ');
        notify(`${stillFailed.length} files were not uploaded: ${shown}`, 'error');
      }
      if (overflow.length) {
        const overflowNames = overflow.map(item => item.name).join(', ');
        notify(
          `A message can carry ${MAX_TURN_ATTACHMENTS} files; ${overflow.length} more were not added: ${overflowNames}`,
          'error',
        );
      }
      if (added.length) {
        requestAnimationFrame(() => composerRef.current?.focus());
      }
    } finally {
      if (uploadAbortRef.current === controller) uploadAbortRef.current = null;
      if (activeUploadIdRef.current === uploadId) {
        activeUploadIdRef.current = null;
        setUploading(false);
      }
    }
  };

  const isExternalHandoffReady = Boolean(chat && !chat.messages.length && !pendingSubmission && chat.externalHandoff && !loading && !loadFailed);
  const activeMotionArtifact = (chat?.artifacts ?? activeArtifacts ?? []).find(
    item => item.kind === 'motion-project' && Boolean(item.projectId),
  ) ?? null;
  const isMotionProjectReady = Boolean(
    chat
    && !chat.messages.length
    && !pendingSubmission
    && activeMotionArtifact
    && !loading
    && !loadFailed
    && !isExternalMirrorView
    && !isExternalHandoffReady,
  );
  const hasModeLanding = Boolean(
    activeMode
    && !chat?.messages.length
    && !pendingSubmission
    && !loading
    && !loadFailed
    && !isExternalMirrorView
    && !isExternalHandoffReady
    && !isMotionProjectReady,
  );
  const hasGameLanding = activeMode?.id === 'game' && hasModeLanding;
  const hasStudioLandingWithoutHeader = (activeMode?.id === 'design' || activeMode?.id === 'motion') && hasModeLanding;
  const hideGameLandingHeader = (hasGameLanding && (playingGameId !== null || (sidebarOpen && !chat && !viewerOpen)))
    || (hasStudioLandingWithoutHeader && sidebarOpen && !chat && !viewerOpen && !onBack);
  const changeLandingOptions = (patch: Partial<ModeComposerOptions>, explicitKeys: readonly string[] = Object.keys(patch)) => {
    const hasRemix = Boolean(modeOptionsRef.current.gameTemplate);
    updateModeOptions(patch, explicitKeys);
    if (patch.gameTemplate) {
      firstSendRef.current = null;
      selectedRemix.current = gameRemixIntent(patch.gameTemplate);
      prepareGameRemix(patch.gameTemplate);
    } else if (patch.gameTemplate === null && hasRemix) {
      firstSendRef.current = null;
      selectedRemix.current = null;
      setGameExampleDraft('');
      dismissRemixGlow();
    } else if (hasGameLanding && !hasRemix && patch.gameGenre !== undefined) {
      setGameExampleDraft(patch.gameGenre ? t(genrePlaceholders[patch.gameGenre]) : '');
    }
  };
  const sendAction = !busy && (
    <IconButton
      variant="plain"
      className="om-sa-send-btn"
      // A native hint keeps the button a direct child of the dock frame, which its layout rules expect.
      title={signInToSend ? t('Sign in to send') : undefined}
      data-ready={canSubmit || (signInToSend && hasDraft) || undefined}
      data-sending={(sending || scaffoldingGame || startingSignIn) || undefined}
      aria-label={
        signInToSend
          ? t('Sign in to send')
          : editingQueuedId
            ? t('Save queued message')
            : isRunning
              ? t(followUpBehavior === 'queue' ? 'Queue message' : 'Steer')
              : t('Send')
      }
      disabled={signInToSend ? startingSignIn : !canSubmit}
      onClick={() => void (signInToSend ? startSignInToSend() : handleSubmit())}
      icon={
        <RemixIcon
          name={
            (sending || scaffoldingGame || startingSignIn)
              ? 'loader-4-line'
              : editingQueuedId
                ? 'check-line'
                : (activeMode?.id === 'design' || activeMode?.id === 'motion')
                  ? 'arrow-up-line'
                  : 'arrow-right-line'
          }
          size={18}
        />
      }
    />
  );
  const artifactCount = chat?.artifacts.length ?? 0;


  const gameHeroOnScreen = activeMode?.id === 'game' && !chat?.messages.length && !pendingSubmission && !isExternalHandoffReady;
  const designIntegratedComposer = activeMode?.id === 'design' && !isExternalHandoffReady;
  const motionIntegratedComposer = activeMode?.id === 'motion' && !isExternalHandoffReady;
  const integratedComposer = designIntegratedComposer || motionIntegratedComposer || activeMode?.id === 'game';
  const compactAgentPicker = integratedComposer || isGameStudioRoute;
  // Inside a Game Studio conversation the composer stays plain (attach, agent, send): the game's options
  // were picked on the landing page and still travel with each message.
  const gameConversation = activeMode?.id === 'game' && !gameHeroOnScreen;
  const openTopBarResourcePicker = (category: ResourceCategoryTab) => {
    setMentionCategory(mapResourceTabToMentionCategory(category));
    setMentionMenuSource('plus');
    setMentionQuery('');
    setMentionMenuOpen(true);
  };
  const openTopBarModelSettings = () => {
    if (onOpenModelSettings) onOpenModelSettings();
    else onOpenAgentSettings();
  };
  const modeTopBar = activeMode && !isExternalHandoffReady && !designIntegratedComposer ? (
      <ModeComposerTopBar
        active={active}
        modeId={activeMode.id}
        options={modeOptions}
        attachments={attachments}
        disabled={sending || hasPendingApproval}
        // New briefs use the default game format on the landing screen.
        showPlayableAdSwitch={!gameHeroOnScreen}
        onChange={changeLandingOptions}
        onCatalogChange={handleCatalogChange}
        onOpenResourcePicker={openTopBarResourcePicker}
        onOpenModelSettings={openTopBarModelSettings}
      />
  ) : null;
  const designHeaderBar = designIntegratedComposer && !hasModeLanding ? (
    <ModeComposerTopBar
      active={active}
      modeId="design"
      designSlot="header"
      options={modeOptions}
      attachments={attachments}
      disabled={sending || hasPendingApproval}
      onChange={changeLandingOptions}
      onOpenResourcePicker={openTopBarResourcePicker}
      onOpenModelSettings={openTopBarModelSettings}
    />
  ) : null;
  const randomInspiration = !chat && promptStarters.length > 0 && (
    <Button
      type="button"
      variant="plain"
      className="om-sa-inspire-btn"
      disabled={loading || sending || scaffoldingGame || hasPendingApproval}
      onClick={handlePickRandomStarter}
    >
      <RemixIcon name="sparkling-line" size={14} />
      <span>{t('Random inspiration')}</span>
    </Button>
  );
  const agentModelPicker = (
    <AgentModelPicker
      open={modelMenuOpen}
      onOpenChange={setModelMenuOpen}
      disabled={sending || modelSwitching || (activeRuntime?.id !== PILOT_RUNTIME_ID && busy)}
      selection={selection}
      compact={compactAgentPicker}
      activeAgent={activeAgent}
      activeRuntime={activeRuntime}
      runtimes={runtimes}
      runtimeOnline={runtimeOnline}
      runtimesLoading={runtimesLoading}
      onRefreshRuntimes={onRefreshRuntimes}
      engineChoices={engineChoices}
      noRunnableAgent={!cloud && agentsLoaded && runnableEngines.length === 0}
      browsingEngine={browsingEngine}
      inspectingEngine={inspectingEngine}
      onBrowseEngine={setBrowsingEngine}
      onChangeSelection={onChangeSelection}
      onOpenRuntimeSettings={onOpenRuntimeSettings}
      onOpenAgentSettings={onOpenAgentSettings}
      mediaToolsExpected={!codingConversation}
    />
  );
  const designFooterControls = designIntegratedComposer ? (
    <ModeComposerTopBar
      active={active}
      modeId="design"
      designSlot="footer"
      options={modeOptions}
      attachments={attachments}
      disabled={sending || hasPendingApproval}
      onChange={changeLandingOptions}
      onCatalogChange={handleCatalogChange}
      onOpenResourcePicker={openTopBarResourcePicker}
      onOpenModelSettings={openTopBarModelSettings}
    />
  ) : null;

  return (
    <section
      className="om-sa-stream"
      data-mode={activeMode?.id || undefined}
      aria-label={t('Super Agent conversation')}
      onDragOver={event => {
        if (!event.dataTransfer?.types?.includes('Files')) return;
        // Always claim the file drag so dropping while uploads are disabled cannot navigate the tab away.
        event.preventDefault();
        if (loading || hasPendingApproval) {
          if (event.dataTransfer) event.dataTransfer.dropEffect = 'none';
          setDragging(false);
          return;
        }
        setDragging(true);
      }}
      onDragLeave={event => {
        if (!event.currentTarget.contains(event.relatedTarget as Node)) {
          setDragging(false);
        }
      }}
      onDrop={event => {
        event.preventDefault();
        setDragging(false);
        if (loading || hasPendingApproval) return;
        const sessionAtDrop = uploadSessionRef.current;
        void collectDroppedFiles(event.dataTransfer).then(dropped => {
          if (uploadSessionRef.current !== sessionAtDrop) return;
          void handleFilesUpload(null, dropped);
        });
      }}
    >
      {dragging && (
        <div className="om-sa-drop-overlay" aria-hidden="true">
          <RemixIcon name="upload-2-line" size={28} />
          <strong>{t('Drop files or folders to attach to this conversation')}</strong>
        </div>
      )}

      {hideGameLandingHeader && sidebarTriggerHost}
      {!hideGameLandingHeader && <header className="om-sa-stream-head">
        <div className="om-sa-stream-head-left">
          {sidebarTriggerHost}
          {onBack && <WorkspaceBack inline fallback={onBack} />}
          {!sidebarOpen && (
            <Tooltip label={t('Open sidebar')}>
              <IconButton
                variant="ghost"
                className="motion-icon-button"
                aria-label={t('Open sidebar')}
                onClick={onOpenSidebar}
                icon={<RemixIcon name="side-bar-line" size={16} />}
              />
            </Tooltip>
          )}
          {chat && renaming ? (
            <form
              className="om-sa-head-rename"
              onSubmit={event => {
                event.preventDefault();
                const next = draftTitle.trim();
                setRenaming(false);
                if (next && next !== chat.title) void onRenameChat(next);
              }}
            >
              {headerIntentIcon}
              <input
                autoFocus
                maxLength={100}
                value={draftTitle}
                aria-label={t('Conversation name')}
                onFocus={event => event.currentTarget.select()}
                onChange={event => setDraftTitle(event.target.value)}
                onBlur={() => {
                  if (cancelRenameRef.current) {
                    cancelRenameRef.current = false;
                    return;
                  }
                  const next = draftTitle.trim();
                  setRenaming(false);
                  if (next && next !== chat.title) void onRenameChat(next);
                }}
                onKeyDown={event => {
                  if (event.key === 'Escape') {
                    cancelRenameRef.current = true;
                    setRenaming(false);
                  }
                }}
              />
            </form>
          ) : chat ? (
            <Button
              variant="plain"
              type="button"
              className="om-sa-stream-title"
              title={isGameHeader ? t('Rename conversation') : undefined}
              onClick={() => {
                setDraftTitle(chat.title);
                setRenaming(true);
              }}
            >
              {headerIntentIcon}
              <span>{chat.title}</span>
              {!isGameHeader && <RemixIcon name="edit-line" size={12} />}
            </Button>
          ) : null}
          {chat && !renaming && chat.projectDir && !isInternalManagedStorageDir(chat.projectDir) && (
            chat.intent === 'coding'
            || Boolean(chat.workingDir)
            || !/^(?:games|design|projects|work)\/[0-9a-f]{8}-[0-9a-f]{4}-/i.test(compactDirLabel(chat.projectDir))
          ) && (
            <Tooltip label={t('Project directory: {path}', { path: chat.projectDir })}>
              <Button
                variant="plain"
                type="button"
                className="om-sa-head-dir-btn"
                aria-label={t('Copy project directory')}
                onClick={() => onCopyText(chat.projectDir!)}
              >
                <RemixIcon name="folder-line" size={13} />
                <span>{compactDirLabel(chat.projectDir)}</span>
              </Button>
            </Tooltip>
          )}
          {chat && (chat.state !== 'idle' || hasPendingApproval) && (() => {
            const headerState = hasPendingApproval ? 'waiting' : chat.state;
            if (headerState === 'running') return null;
            return (
              <span
                className="om-badge om-sa-head-status-badge"
                data-state={headerState}
              >
                {headerState === 'waiting' && (
                  <span className="om-sa-head-status-icon" aria-hidden="true">
                    <RemixIcon name="shield-check-line" size={12} />
                  </span>
                )}
                <span>{t(headerState === 'waiting' ? 'Approval needed' : headerState === 'failed' ? 'Stopped' : 'Cancelled')}</span>
              </span>
            );
          })()}
        </div>

        <div className="om-sa-stream-head-actions">
          <Tooltip label={artifactCount > 0 ? `${t('Artifact Viewer')} (${artifactCount})` : t('Artifact Viewer')}>
            <IconButton
              variant="plain"
              className="om-sa-head-icon-btn om-sa-viewer-toggle"
              aria-label={t('Artifact Viewer')}
              aria-pressed={viewerOpen}
              onClick={onToggleViewer}
              icon={<RemixIcon name="layout-column-line" size={16} />}
            />
          </Tooltip>
        </div>
      </header>}

      {active && isGameStudioRoute && hasGameLanding && <GameStudioEntry />}

      <div
        ref={listRef}
        className="om-sa-messages"
        onScroll={() => {
          const el = listRef.current;
          if (!el) return;
          followRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
        }}
      >
        {loading ? (
          <div className="om-sa-loading" role="status" aria-label={t('Loading conversation…')}>
            <OpenDesignLoadingMark height={26} />
            <span className="om-muted">{t('Loading conversation…')}</span>
          </div>
        ) : loadFailed ? (
          <div className="om-empty om-sa-empty-state" role="alert">
            <RemixIcon name="error-warning-line" size={28} />
            <h2>{t('Could not load conversation')}</h2>
            <Button variant="ghost" className="om-button h-auto" onClick={onRetryLoad}>
              <RemixIcon name="refresh-line" size={15} />
              <span>{t('Retry')}</span>
            </Button>
          </div>
        ) : (() => {
          const optimisticMessage: SuperAgentMessage | null = pendingSubmission
            ? {
                id: pendingSubmission.id,
                role: 'user',
                text: pendingSubmission.text,
                createdAt: pendingSubmission.startedAt,
                ...(pendingSubmission.segments?.length ? { segments: pendingSubmission.segments } : {}),
                ...(pendingSubmission.attachments.length ? { attachments: pendingSubmission.attachments } : {}),
                ...(pendingSubmission.contextTags?.length ? { contextTags: pendingSubmission.contextTags } : {}),
              }
            : null;
          const displayChat: SuperAgentChat | null = (() => {
            if (!optimisticMessage || !pendingSubmission) return chat;
            const turnActivity: SuperAgentChat['turnActivity'] = {
              ...(pendingSubmission.preparingGame
                ? { phase: 'tool', label: 'Creating game project…', activeToolName: 'openmotion_game_create' }
                : { phase: 'connecting', label: chat
                  ? agentLabelFor(chat.engine, selection.model !== 'default' ? selection.model : chat.model)
                  : activeAgent?.label ?? selection.engine }),
              startedAt: pendingSubmission.startedAt,
              updatedAt: pendingSubmission.startedAt,
            };
            if (!chat) {
              return {
                id: pendingSubmission.id,
                title: pendingSubmission.text.slice(0, 60) || t('New conversation'),
                ...(headerPresentation.intent ? { intent: headerPresentation.intent } : {}),
                engine: selection.engine,
                model: selection.model,
                permissionMode,
                createdAt: pendingSubmission.startedAt,
                updatedAt: pendingSubmission.startedAt,
                state: 'running',
                turnActivity,
                messages: [optimisticMessage],
                artifacts: [],
                approvals: [],
              };
            }
            const lastMsg = chat.messages[chat.messages.length - 1];
            const alreadyPresent = lastMsg?.role === 'user' && lastMsg.text.trim() === optimisticMessage.text.trim();
            if (alreadyPresent) return chat;
            return {
              ...chat,
              messages: [...chat.messages, optimisticMessage],
              turnActivity: chat.turnActivity ?? turnActivity,
            };
          })();
          return (
          <div key={displayChat?.id ?? (externalMirrorGame ? `external:${externalMirrorGame.id}` : (activeMode?.id ?? 'welcome'))} className="om-sa-stream-transition">
            {isExternalMirrorView && externalMirrorGame ? (
              <ExternalMcpHandoffPanel
                game={externalMirrorGame}
                viewerOpen={viewerOpen}
                takingOver={takingOverExternalGame}
                onTakeOver={game => onTakeOverExternalGame?.(game)}
                onOpenPreview={() => onOpenExternalMirrorPreview?.()}
              />
            ) : !displayChat?.messages.length ? (
              displayChat?.externalHandoff ? (
                <ExternalHandoffReadyPanel
                  handoff={displayChat.externalHandoff}
                  onPickPrompt={prompt => {
                    if (sending || scaffoldingGame || submittingRef.current) return;
                    fillExampleDraft(prompt);
                    focusEditor();
                  }}
                />
              ) : isMotionProjectReady && activeMotionArtifact ? (
                <div className="om-empty om-sa-viewer-empty">
                  <RemixIcon name="movie-line" size={24} />
                  <strong>{activeMotionArtifact.title}</strong>
                  <p>{t('Describe what you want Super Agent to change…')}</p>
                  {!viewerOpen && (
                    <Button
                      variant="ghost"
                      size="sm"
                      type="button"
                      onClick={() => onOpenArtifactId(activeMotionArtifact.id)}
                    >
                      <RemixIcon name="movie-line" size={14} />
                      <span>{t('Open Motion Editor')}</span>
                    </Button>
                  )}
                </div>
              ) : activeMode ? (
            <ModeResourceShowcase
              active={active}
              browseGameTemplates={browseGameTemplates}
              browseGameNews={browseGameNews}
              mode={activeMode}
              attachments={attachments}
              composerText={exampleDraftRef.current?.source === 'appended' ? exampleDraftRef.current.text : text}
              modeOptions={modeOptions}
              playingGameId={playingGameId}
              onChangeModeOptions={changeLandingOptions}
              onToggleAttachment={toggleResourceAttachment}
              onPlayGame={onPlayGame}
              onDeployGame={onDeployGame}
              onRemixGame={onRemixGame}
              latestRemixedGame={latestRemixedGame}
              onSurpriseMe={onSurpriseMe}
              onPreloadGameFeed={onPreloadGameFeed}
              composer={activeMode.id === 'coding'
                ? <div className="om-sa-composer-placement" ref={mountComposer} />
                : <DockableModeComposer ref={dockRef} scrollRef={listRef} mountEditor={mountComposer}
                    focusEditor={focusEditor} templateRevision={templateRevision}
                    remixGlow={remixBorderGlow && activeMode.id === 'game'}
                    onDismissRemixGlow={dismissRemixGlow}
                    onComposerFocusCapture={handleComposerFocusCapture}
                    preview={text.trim() || getModeComposerPlaceholder(activeMode, modeOptions, t)}
                    action={sendAction} />}
              designInspiration={designIntegratedComposer ? randomInspiration : null}
              onApplyTemplate={handleApplyTemplate}
              onFocusComposer={focusModeComposer}
              onPickPrompt={(prompt, meta) => {
                if (sending || scaffoldingGame || submittingRef.current) return;
                if (preserveStudioDraft) {
                  applyDraftExample(prompt);
                } else {
                  fillExampleDraft(prompt);
                }
                focusModeComposer();
                applyPickedPromptMeta(meta);
                if (meta?.autoSend && !busy) {
                  setAutoSendPromptTick(value => value + 1);
                }
              }}
              onOpenAllResources={category => {
                focusModeComposer();
                setMentionCategory(mapResourceTabToMentionCategory(category ?? 'all'));
                setMentionMenuSource('plus');
                setMentionQuery('');
                setMentionMenuOpen(true);
              }}
              onOpenGameStudio={onOpenGameStudio}
              onOpenMotionEditor={onOpenMotionEditor}
              motionEditorDisabled={motionEditorDisabled}
            />
          ) : (
            <CreationHome
              active={active}
              onEnterMode={(mode, designModule, options) => {
                resetModeOptions();
                enterMode(mode, designModule, options, [
                  'mode',
                  ...(designModule ? [designModule === 'image' ? 'designFormat' : 'designScenario'] : []),
                ], true);
                if (mode === 'game' && onOpenGameStudio) {
                  onOpenGameStudio();
                  return;
                }
                if (mode === 'design') {
                  onChangeRequestedMode?.('design', designModule ?? null);
                }
                focusEditor();
              }}
            />
          )
        ) : (
          <>
          {displayChat && (
          <Suspense fallback={<div className="om-sa-loading"><OpenDesignLoadingMark height={26} /></div>}>
            <LazyExecutionTimeline
              chat={displayChat}
              busy={busy || Boolean(pendingSubmission)}
              sending={sending || scaffoldingGame || Boolean(pendingSubmission)}
              hideApprovals
              continueDisabled={sending || scaffoldingGame || busy || hasPendingApproval || runnableEngines.length === 0}
              engineLabel={agentLabelFor(displayChat.engine, displayChat.model)}
              activeViewerArtifactId={activeViewerArtifactId}
              onOpenArtifactId={onOpenArtifactId}
              onOpenChangedFile={onOpenChangedFile}
              onPreviewAttachment={onPreviewAttachment}
              onOpenFilePath={onOpenFilePath}
              onOpenWebUrl={onOpenWebUrl}
              onCopyText={onCopyText}
              onNotify={onNotify}
              onRateTurn={onRateTurn}
              onOpenAccountSettings={onOpenAccountSettings}
              onTriggerActionCard={onTriggerActionCard}
              onResumeAfterAccount={onResumeAfterAccount}
              onOpenActionCardSettings={onOpenActionCardSettings}
              onOpenInDesignStudio={onOpenInDesignStudio}
              onOpenInMotionStudio={onOpenInMotionStudio}
              onOpenInAssets={onOpenInAssets}
              onOpenInBrandKit={onOpenInBrandKit}
              onApprove={onApprove}
              onChooseModel={() => setModelMenuOpen(true)}
              onContinue={() => void onSend(t('Continue from where you stopped and finish the task.'), {
                interactionTrack: 'direct',
                supportsChoiceCard: false,
                keepDraftAttachments: true,
              })}
              onSubmitChoiceCard={async submission => {
                const prevDraft = activeChoiceCardDraftRef.current;
                activeChoiceCardDraftRef.current = null;
                const { originUser } = findChoiceCardOriginTurn(displayChat.messages, submission.response.cardId);
                try {
                  const ok = await onSend(submission.text, {
                    ...(originUser?.mode ? { mode: originUser.mode } : {}),
                    ...(originUser?.contextTags?.length ? { contextTags: originUser.contextTags } : {}),
                    ...(originUser?.hiddenInstructions?.trim() ? { hiddenInstructions: originUser.hiddenInstructions } : {}),
                    interactionTrack: 'direct',
                    supportsChoiceCard: false,
                    choiceCardResponse: submission.response,
                    keepDraftAttachments: true,
                  });
                  if (!ok && prevDraft) {
                    activeChoiceCardDraftRef.current = prevDraft;
                  }
                  return ok;
                } catch (error) {
                  if (prevDraft) activeChoiceCardDraftRef.current = prevDraft;
                  throw error;
                }
              }}
              onChoiceCardDraftChange={draft => {
                activeChoiceCardDraftRef.current = draft;
              }}
              agentRecovery={authRecovery}
              onSignInAgent={signInTarget ? () => setSignInAgentId(signInTarget.id) : undefined}
              onSwitchAgent={engineId => void resendFailedTurn(engineId)}
              onRetryTurn={() => void resendFailedTurn()}
            />
            <SuspenseMountSignal onMount={scrollTimelineToBottom} />
          </Suspense>
          )}
          {(() => {
            // The note follows the game in the viewer; with none on screen it keeps the last game this
            // conversation showed, so a hand-off does not vanish when the viewer closes. Its buttons act
            // on that game, never on whatever else the viewer holds.
            const gameIdOf = (item?: SuperAgentArtifact) => item?.kind === 'game-project' ? item.projectId || item.id.replace(/^game:/, '').split('@')[0] : null;
            const shown = activeArtifacts?.find(item => item.id === activeViewerArtifactId);
            const chatKey = displayChat.id;
            const shownGameId = gameIdOf(shown);
            if (shownGameId) lastNoteGameRef.current.set(chatKey, shownGameId);
            // After a reload nothing is remembered yet: take the latest copy among this conversation's own
            // artifacts that has a hand-off whose request this conversation sent.
            const restoredGameId = (() => {
              const edits = getRemixState().agentEdits;
              const sent = (prompt: string) => displayChat.messages.some(message => message.role === 'user' && message.text === prompt);
              return (activeArtifacts ?? [])
                .map(item => gameIdOf(item))
                .filter((id): id is string => Boolean(id && edits[id] && sent(edits[id].prompt)))
                .sort((a, b) => edits[b].startedAt - edits[a].startedAt)[0] ?? null;
            })();
            const noteGameId = shownGameId ?? lastNoteGameRef.current.get(chatKey) ?? restoredGameId;
            if (!shownGameId && noteGameId) lastNoteGameRef.current.set(chatKey, noteGameId);
            const noteArtifact = noteGameId ? activeArtifacts?.find(item => gameIdOf(item) === noteGameId) : undefined;
            const onScreen = Boolean(shownGameId && shownGameId === noteGameId);
            return (
          <GameRemixChatNote
            onNotify={onNotify}
            gameId={noteGameId}
            busy={busy || sending}
            failed={displayChat.state === 'failed' || displayChat.state === 'cancelled'}
            wasSent={(prompt, since) => displayChat.messages.some(message => message.role === 'user' && message.text === prompt && message.createdAt >= since - 5000)}
            onSendBindsChat={Boolean(noteArtifact && onSendGamePrompt)}
            chatId={displayChat.id}
            wasQueued={prompt => queuedMessages.some(item => item.text === prompt)}
            onSend={prompt => (noteArtifact && onSendGamePrompt ? onSendGamePrompt(noteArtifact, prompt) : onSend(prompt, { followUpBehavior: 'queue' }))}
            onShare={onScreen
              ? () => openGameShareFromRemix(document.querySelector<HTMLButtonElement>('.om-sa-viewer-toolbar .om-sa-share-trigger'))
              : noteArtifact ? () => {
                // Open the game first; the share panel opens once the viewer shows that very game.
                pendingShareRef.current = { chatId: displayChat.id, artifactId: noteArtifact.id, at: Date.now() };
                onOpenArtifactId(noteArtifact.id);
              } : undefined}
            onReplay={onScreen
              ? () => document.querySelector<HTMLButtonElement>('.om-sa-viewer-toolbar [aria-label="' + t('Reload') + '"]')?.click()
              : noteArtifact ? () => onOpenArtifactId(noteArtifact.id) : undefined}
          />
            );
          })()}
          {signInDialogAgent && (
            <AgentLaunchDialog
              choice={{ agent: signInDialogAgent.id, model: 'default' }}
              agent={signInDialogAgent}
              action="login"
              onClose={() => {
                const agentId = signInDialogAgent.id;
                setSignInAgentId(null);
                void gatewayRequest(`settings/agents/${agentId}/inspect`, 'POST', {})
                  .catch(() => undefined)
                  .finally(() => notifyAgentsChanged());
              }}
            />
          )}
          </>
            )}
          </div>
          );
        })()}
      </div>

      {!hasModeLanding && !isExternalMirrorView && <div className="om-sa-composer-placement" ref={mountComposer} />}
      {createPortal(<div className="om-sa-composer-wrap">
        {hasPendingApproval && (
          <div className="om-sa-approval-dock" role="region" aria-label={t('Approval needed')}>
            <Suspense fallback={null}>
              {pendingApprovals.map(approval => (
                <LazyApprovalCard
                  key={approval.id}
                  approval={approval}
                  sending={sending || scaffoldingGame}
                  onApprove={onApprove}
                />
              ))}
              <SuspenseMountSignal onMount={scrollApprovalToBottom} />
            </Suspense>
          </div>
        )}
        {queuedMessages.length > 0 && (
          <div className="om-sa-queue-panel" role="region" aria-label={t('Queued Messages')}>
            <Button
              variant="plain"
              type="button"
              className="om-sa-queue-head"
              aria-expanded={!queueCollapsed}
              onClick={() => setQueueCollapsed(prev => !prev)}
            >
              <span className="om-sa-queue-title">{t('Queued Messages')}</span>
              <span className="om-sa-queue-count">{queuedMessages.length}</span>
              <span className="om-sa-queue-subtitle">
                {t(isRunning ? 'Sends after agent finishes working' : 'Waiting to send')}
              </span>
              <span className="om-sa-queue-chevron" data-collapsed={queueCollapsed || undefined} aria-hidden="true">
                <RemixIcon name="arrow-down-s-line" size={16} />
              </span>
            </Button>
            {!queueCollapsed && (
              <div className="om-sa-queue-list">
                {queuedMessages.map(item => {
                  const isEditingThis = editingQueuedId === item.id;
                  const hasMeta = isEditingThis || Boolean(item.contextTags?.length) || Boolean(item.attachments?.length);
                  return (
                    <div key={item.id} className="om-sa-queue-row" data-editing={isEditingThis || undefined}>
                      <div className="om-sa-queue-main">
                        <p className="om-sa-queue-text" title={item.text}>{item.text}</p>
                        {hasMeta && (
                          <div className="om-sa-queue-meta">
                            {isEditingThis && (
                              <span className="om-sa-queue-tag" data-tone="editing">
                                <RemixIcon name="edit-line" size={11} />
                                <span>{t('Editing')}</span>
                              </span>
                            )}
                            {item.contextTags?.slice(0, 3).map((tag, idx) => (
                              <span key={`${tag.label}-${idx}`} className="om-sa-queue-tag">
                                {tag.icon && <RemixIcon name={tag.icon} size={11} />}
                                <span>{tag.label}</span>
                              </span>
                            ))}
                            {(item.contextTags?.length ?? 0) > 3 && (
                              <span className="om-sa-queue-tag">+{item.contextTags!.length - 3}</span>
                            )}
                            {item.attachments?.slice(0, 2).map(att => (
                              <span key={resourceKey(att)} className="om-sa-queue-tag">
                                <RemixIcon name={resourceIcon(att)} size={11} />
                                <span>{att.title}</span>
                              </span>
                            ))}
                            {(item.attachments?.length ?? 0) > 2 && (
                              <span className="om-sa-queue-tag">+{item.attachments!.length - 2}</span>
                            )}
                          </div>
                        )}
                      </div>
                      <div className="om-sa-queue-actions">
                        <Tooltip label={t('Send Now')}>
                          <IconButton
                            variant="plain"
                            className="om-sa-queue-action-btn"
                            aria-label={t('Send Now')}
                            disabled={sending || stopping || hasPendingApproval}
                            onClick={() => {
                              if (isEditingThis) setEditingQueuedId(null);
                              void onSendQueuedNow?.(item.id);
                            }}
                            icon={<RemixIcon name="arrow-right-line" size={15} />}
                          />
                        </Tooltip>
                        <Tooltip label={t('Edit')}>
                          <IconButton
                            variant="plain"
                            className="om-sa-queue-action-btn"
                            aria-label={t('Edit')}
                            disabled={sending || stopping || hasPendingApproval}
                            onClick={() => handleStartEditQueued(item)}
                            icon={<RemixIcon name="edit-line" size={15} />}
                          />
                        </Tooltip>
                        <Tooltip label={t('Delete')}>
                          <IconButton
                            variant="plain"
                            className="om-sa-queue-action-btn"
                            data-tone="danger"
                            aria-label={t('Delete')}
                            disabled={sending || stopping}
                            onClick={() => {
                              if (isEditingThis) handleCancelEditQueued();
                              void onDeleteQueued?.(item.id);
                            }}
                            icon={<RemixIcon name="delete-bin-line" size={15} />}
                          />
                        </Tooltip>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
        {agentsLoaded && !runnableEngines.length && showHostHandoff && launchHostAgent && (
          <HostAppHandoff
            hostAgent={launchHostAgent}
            idea={gameBrief || text}
            onCopied={copied => onHostPromptCopied?.(copied)}
            onConfigure={onOpenAgentSettings}
          />
        )}
        {!cloud && agentsLoaded && !runnableEngines.length && !showHostHandoff && (
          <div className="om-sa-agent-banner">
            <RemixIcon name="plug-line" size={15} />
            <span>
              {t(
                !localDirectAvailable || (activeRuntime && activeRuntime.kind !== 'local-direct')
                  ? 'Connect a local machine via the Bridge script or add a Custom Agent Service to run Super Agent.'
                  : 'Install and sign in to Codex or Claude Code to run Super Agent.',
              )}
            </span>
            <Button
              variant="ghost"
              className="om-button h-auto"
              onClick={
                !localDirectAvailable || (activeRuntime && activeRuntime.kind !== 'local-direct')
                  ? (onOpenRuntimeSettings ?? onOpenAgentSettings)
                  : onOpenAgentSettings
              }
            >
              {t(
                !localDirectAvailable || (activeRuntime && activeRuntime.kind !== 'local-direct')
                  ? 'Connect Agent Runtime'
                  : 'Configure Local Agent',
              )}
            </Button>
          </div>
        )}

        {!integratedComposer && modeTopBar}

        <div
          ref={composerShellRef}
          className="om-sa-composer"
          data-design-integrated={designIntegratedComposer || undefined}
          data-motion-integrated={motionIntegratedComposer || undefined}
          data-approval-pending={hasPendingApproval || undefined}
          data-editing-queued={Boolean(editingQueuedId) || undefined}
          data-remix-glow={(!hasModeLanding || activeMode?.id === 'coding') && remixBorderGlow ? 'true' : undefined}
          onPointerEnter={remixBorderGlow ? dismissRemixGlow : undefined}
          onMouseEnter={remixBorderGlow ? dismissRemixGlow : undefined}
          onPointerDownCapture={remixBorderGlow ? dismissRemixGlow : undefined}
          onKeyDownCapture={remixBorderGlow ? dismissRemixGlow : undefined}
          onFocusCapture={remixBorderGlow ? handleComposerFocusCapture : undefined}
        >
          {(!hasModeLanding || activeMode?.id === 'coding') && templateRevision > 0 && (
            <span key={templateRevision} className="om-sa-template-sweep" aria-hidden="true" />
          )}
          {(!hasModeLanding || activeMode?.id === 'coding') && remixBorderGlow && (
            <span className="om-sa-remix-glow" data-testid="composer-remix-glow" aria-hidden="true" />
          )}
          {(gameHeroOnScreen || motionIntegratedComposer) && modeTopBar}
          {designHeaderBar}
          {hasPendingApproval && (
            <div className="om-sa-composer-approval-notice" role="status" aria-live="polite">
              <span className="om-sa-composer-approval-icon" aria-hidden="true">
                <RemixIcon name="error-warning-line" size={15} />
              </span>
              <span className="om-sa-composer-approval-text">
                {pendingApprovals.length === 1
                  ? t('Confirm the pending action above before sending your next message')
                  : t('Confirm {count} pending actions above before sending your next message', { count: pendingApprovals.length })}
              </span>
            </div>
          )}
          {editingQueuedId && !hasPendingApproval && (
            <div className="om-sa-composer-edit-banner" role="status">
              <span className="om-sa-composer-edit-info">
                <RemixIcon name="edit-line" size={14} />
                <span>{t('Editing queued message')}</span>
              </span>
              <Button
                variant="plain"
                type="button"
                className="om-sa-composer-edit-cancel"
                onClick={handleCancelEditQueued}
              >
                {t('Cancel')}
              </Button>
            </div>
          )}
          {(() => {
            const inlineKeySet = new Set(inlineMentions.map(resourceKey));
            const trayAttachments = attachments.filter(att => !inlineKeySet.has(resourceKey(att)));
            const template = gameTemplate ?? homeStarter?.attachment;
            const totalTrayCount = trayAttachments.length + (template ? 1 : 0);
            if (totalTrayCount === 0) {
              return null;
            }
            return (
              <div className="om-sa-composer-chips">
                {template && (() => {
                  const tplTitle = homeStarter?.label ?? (gameTemplate ? localizedGameTitle(gameTemplate, locale) : template.title);
                  return (
                    <span className={gameTemplate ? 'om-sa-attachment-chip om-sa-game-remix-chip' : 'om-sa-attachment-chip'}>
                      <ResourceThumbImage
                        className="om-sa-attachment-thumb"
                        src={gameTemplate ? coverUrl(gameTemplate) : homeStarter?.attachment?.previewUrl}
                        fallback={<RemixIcon name={homeStarter?.attachment ? resourceIcon(homeStarter.attachment) : 'gamepad-line'} size={13} />}
                      />
                      <span>{gameTemplate ? t('Remix · {title}', { title: tplTitle }) : tplTitle}</span>
                      <IconButton
                        variant="plain"
                        className="om-sa-chip-remove"
                        aria-label={t('Remove {title}', { title: tplTitle })}
                        onClick={homeStarter ? cancelHomeStarter : () => changeLandingOptions({ gameTemplate: null })}
                        icon={<RemixIcon name="close-line" size={12} />}
                      />
                    </span>
                  );
                })()}
                {trayAttachments.map(att => {
                  const key = resourceKey(att);
                  const isBrowserAnnotation = att.kind === 'browser-annotation';
                  const chipTitle = isBrowserAnnotation
                    ? (att.annotation?.comment || att.title)
                    : att.title;
                  const tooltipLabel = isBrowserAnnotation
                    ? [
                        att.annotation?.element?.componentName,
                        att.annotation?.element?.selector,
                        att.annotation?.pageUrl || att.subtitle,
                      ].filter(Boolean).join(' · ')
                    : '';
                  if (!isBrowserAnnotation) {
                    return (
                      <span key={key} className="om-sa-attachment-chip">
                        <Button
                          variant="plain"
                          type="button"
                          className="om-sa-chip-main"
                          onClick={() => onPreviewAttachment(att)}
                        >
                          <RemixIcon name={resourceIcon(att)} size={13} />
                          <span>{chipTitle}</span>
                        </Button>
                        <IconButton
                          variant="plain"
                          className="om-sa-chip-remove"
                          aria-label={t('Remove {title}', { title: chipTitle })}
                          onClick={() =>
                            onAttachmentsChange(attachments.filter(item => resourceKey(item) !== key))
                          }
                          icon={<RemixIcon name="close-line" size={12} />}
                        />
                      </span>
                    );
                  }

                  const annot = att.annotation;
                  const previewUrl = resourceImagePreviewUrl(att);
                  const sourceLoc = annot?.element?.sourceFile
                    ? `${annot.element.sourceFile}${typeof annot.element.sourceLine === 'number' ? `:${annot.element.sourceLine}` : ''}`
                    : '';
                  const chipTrigger = (
                    <Button
                      variant="plain"
                      type="button"
                      className="om-sa-chip-main"
                      aria-label={chipTitle}
                    >
                      <ResourceThumbImage
                        className="om-sa-attachment-thumb"
                        src={previewUrl}
                        fallback={<RemixIcon name={resourceIcon(att)} size={13} />}
                      />
                      <span>{chipTitle}</span>
                    </Button>
                  );

                  return (
                    <span
                      key={key}
                      className="om-sa-attachment-chip"
                      data-kind="browser-annotation"
                    >
                      <Popover
                        open={previewingChipKey === key}
                        onOpenChange={open => setPreviewingChipKey(open ? key : null)}
                        side="top"
                        align="start"
                        tooltip={tooltipLabel || undefined}
                        aria-label={chipTitle}
                        className="om-sa-annot-preview-popover"
                        trigger={chipTrigger}
                      >
                        <div className="om-sa-annot-preview-body">
                          {previewUrl && (
                            <img className="om-sa-annot-preview-img" src={previewUrl} alt={chipTitle} />
                          )}
                          <div className="om-sa-annot-preview-meta">
                            <strong>{chipTitle}</strong>
                            {(annot?.element?.componentName || annot?.element?.selector) && (
                              <code>
                                {annot.element.componentName ? `${annot.element.componentName} · ` : ''}
                                {annot.element.selector}
                              </code>
                            )}
                            {sourceLoc && <small className="om-sa-annot-preview-source">{sourceLoc}</small>}
                            {annot?.region && (
                              <small>
                                {annot.region.width}×{annot.region.height} @ {annot.region.x},{annot.region.y}
                              </small>
                            )}
                            {annot?.consoleErrors && annot.consoleErrors.length > 0 && (
                              <pre className="om-sa-annot-preview-logs">
                                {annot.consoleErrors.slice(0, 4).join('\n')}
                              </pre>
                            )}
                            {(annot?.pageUrl || att.subtitle) && (
                              <small className="om-sa-annot-preview-url">{annot?.pageUrl || att.subtitle}</small>
                            )}
                          </div>
                          <div className="om-sa-annot-preview-actions">
                            <Button
                              variant="plain"
                              type="button"
                              className="om-sa-toolbar-btn"
                              onClick={() => {
                                setPreviewingChipKey(null);
                                onPreviewAttachment(att);
                              }}
                            >
                              <RemixIcon name="eye-line" size={13} />
                              <span>{t('Preview')}</span>
                            </Button>
                          </div>
                        </div>
                      </Popover>
                      <IconButton
                        variant="plain"
                        className="om-sa-chip-remove"
                        aria-label={t('Remove {title}', { title: chipTitle })}
                        onClick={() => {
                          if (previewingChipKey === key) setPreviewingChipKey(null);
                          onAttachmentsChange(attachments.filter(item => resourceKey(item) !== key));
                        }}
                        icon={<RemixIcon name="close-line" size={12} />}
                      />
                    </span>
                  );
                })}
                {totalTrayCount > 1 && (
                <Button
                  variant="plain"
                  type="button"
                  className="om-sa-chip-clear"
                  onClick={() => {
                    for (const item of inlineMentions) {
                      composerRef.current?.removeMentionByKey(resourceKey(item));
                    }
                    onAttachmentsChange([]);
                    if (homeStarter) cancelHomeStarter();
                    else if (gameTemplate) changeLandingOptions({ gameTemplate: null });
                  }}
                >
                  {t('Clear')}
                </Button>
                )}
              </div>
            );
          })()}

          <ComposerMentionMenu
            ref={mentionMenuRef}
            open={mentionMenuOpen && !hasPendingApproval}
            source={mentionMenuSource}
            anchorRef={mentionMenuSource === 'design-attachments' ? attachmentTriggerRef : composerShellRef}
            query={mentionQuery}
            category={mentionCategory}
            currentChatId={chat?.id}
            workingDir={
              activeMode?.id === 'coding' && modeOptions.codingWorkdir.trim()
                && (!chat?.id || modeOptions.codingWorkdir.trim() !== (chat.workingDir ?? '').trim())
                ? modeOptions.codingWorkdir.trim()
                : undefined
            }
            activeArtifacts={activeArtifacts}
            conversations={conversations}
            selected={attachments}
            onQueryChange={setMentionQuery}
            onCategoryChange={setMentionCategory}
            onAttachmentViewChange={view => {
              setMentionQuery('');
              setMentionMenuSource(view);
            }}
            onSelectItem={handleSelectMentionItem}
            onUploadFiles={() => {
              if (mentionMenuSourceRef.current === 'at' || mentionMenuSourceRef.current === 'slash') {
                composerRef.current?.clearTrigger();
              }
              setMentionMenuOpen(false);
              setMentionQuery('');
              uploadInputRef.current?.click();
            }}
            onUploadFolder={() => {
              if (mentionMenuSourceRef.current === 'at' || mentionMenuSourceRef.current === 'slash') {
                composerRef.current?.clearTrigger();
              }
              setMentionMenuOpen(false);
              setMentionQuery('');
              folderInputRef.current?.click();
            }}
            onRunCommand={
              onRunCommand
                ? command => {
                    if (mentionMenuSourceRef.current === 'at' || mentionMenuSourceRef.current === 'slash') {
                      composerRef.current?.clearTrigger();
                    }
                    setMentionMenuOpen(false);
                    setMentionQuery('');
                    onRunCommand(command);
                  }
                : undefined
            }
            onClose={(refocus = true) => {
              setMentionMenuOpen(false);
              if (refocus) requestAnimationFrame(() => composerRef.current?.focus());
            }}
          />

          {uploadBatchItems.length > 0 && !hasPendingApproval && (() => {
            const failedCount = uploadBatchItems.filter(item => item.status === 'failed').length;
            const skippedCount = uploadBatchItems.filter(item => item.status === 'skipped').length;
            const uploadedCount = uploadBatchItems.filter(item => item.status === 'uploaded').length;
            const retryableCount = uploadBatchItems.filter(item => item.status === 'failed' && item.upload).length;
            const summaryParts = [
              uploadedCount > 0 ? `${t('Added')}: ${uploadedCount}` : null,
              failedCount > 0 ? `${t('Failed')}: ${failedCount}` : null,
              skippedCount > 0 ? `${t('Not added')}: ${skippedCount}` : null,
            ].filter(Boolean);
            return (
              <div className="om-sa-upload-status" role="status" aria-live="polite">
                <div className="om-sa-upload-status-head">
                  <div className="om-sa-upload-status-summary">
                    <strong>{t('Upload status')}</strong>
                    <span>{summaryParts.join(' · ')}</span>
                  </div>
                  <div className="om-sa-upload-status-actions">
                    {retryableCount > 0 && (
                      <Button
                        variant="plain"
                        type="button"
                        className="om-sa-upload-status-retry"
                        disabled={uploading}
                        onClick={() => void handleRetryFailedUploads()}
                      >
                        <RemixIcon name="refresh-line" size={12} />
                        <span>{t('Retry failed')}</span>
                      </Button>
                    )}
                    <IconButton
                      variant="plain"
                      className="om-sa-upload-status-dismiss"
                      aria-label={t('Dismiss')}
                      onClick={() => setUploadBatchItems([])}
                      icon={<RemixIcon name="close-line" size={12} />}
                    />
                  </div>
                </div>
                <ul className="om-sa-upload-status-list">
                  {uploadBatchItems.map(item => (
                    <li
                      key={item.key}
                      className="om-sa-upload-status-item"
                      data-status={item.status}
                    >
                      <span className="om-sa-upload-status-badge">
                        {item.status === 'uploaded'
                          ? t('Added')
                          : item.status === 'failed'
                            ? t('Failed')
                            : t('Not added')}
                      </span>
                      <span className="om-sa-upload-status-name" title={item.name}>
                        {item.name}
                      </span>
                      {item.reason && (
                        <span className="om-sa-upload-status-reason" title={item.reason}>
                          {item.reason}
                        </span>
                      )}
                      {item.status === 'failed' && item.upload && (
                        <Button
                          variant="plain"
                          type="button"
                          className="om-sa-upload-status-item-retry"
                          disabled={uploading}
                          onClick={() => void handleRetryFailedUploads(item.key)}
                        >
                          {t('Retry')}
                        </Button>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            );
          })()}

          {remixBorderGlow && !hasPendingApproval && (
            <div className="om-sa-remix-cue" role="status">{t('Describe what to change, or send as is.')}</div>
          )}
          <ComposerPromptEditor
            ref={composerRef}
            ariaLabel={t('Message Super Agent')}
            placeholder={(() => {
              if (hasPendingApproval) return t('Confirm or decline the pending action above to continue…');
              if (editingQueuedId) return t('Edit queued message…');
              if (modeOptions.gameTemplate || remixBorderGlow) return t('Describe what to change, or send as is.');
              if (isRunning) {
                return followUpBehavior === 'queue'
                  ? t('Queue a follow-up message…')
                  : t('Send a follow-up to steer the current run…');
              }
              if (!activeMode && chat && chat.messages.length > 0) {
                const primaryDeliverable = selectPrimaryDeliverableArtifact(chat.artifacts);
                if (primaryDeliverable) {
                  const rawLabel = (primaryDeliverable.title || chat.title || '').split('·')[0].trim();
                  const shortTitle = rawLabel.length > 18 ? `${rawLabel.slice(0, 18)}…` : rawLabel;
                  if (shortTitle) {
                    return primaryDeliverable.kind === 'game-project'
                      ? t('Continue tuning "{title}" — adjust controls, visuals, levels, or difficulty…', { title: shortTitle })
                      : t('Describe changes for "{title}", or ask a follow-up…', { title: shortTitle });
                  }
                }
              }
              if (showPromptStarters && starterPlaceholderIndex >= 0 && randomInspirations.length > 0) {
                return randomInspirations[starterPlaceholderIndex % randomInspirations.length]
                  ?? getModeComposerPlaceholder(activeMode, modeOptions, t);
              }
              return getModeComposerPlaceholder(activeMode, modeOptions, t);
            })()}
            disabled={loading || hasPendingApproval}
            mentionMenuOpen={mentionMenuOpen}
            onMenuKey={handleMenuKey}
            onChange={handleComposerSnapshotChange}
            onTriggerChange={handleComposerTriggerChange}
            onSubmit={oppositeMeta => {
              if (signInToSend) {
                if (!startingSignIn) void startSignInToSend();
                return;
              }
              const oppositeBehavior =
                oppositeMeta && isRunning && !editingQueuedId
                  ? (followUpBehavior === 'queue' ? 'steer' : 'queue')
                  : undefined;
              void handleSubmit(oppositeBehavior);
            }}
            onCancelEdit={editingQueuedId ? handleCancelEditQueued : undefined}
            onPasteFiles={files => {
              if (!loading && !hasPendingApproval) void handleFilesUpload(files);
            }}
            onRestoreMentions={restored => {
              const next = [...attachmentsRef.current];
              for (const item of restored) {
                if (!next.some(existing => resourceKey(existing) === resourceKey(item))) {
                  next.push(item);
                }
              }
              updatePickedResources(next);
            }}
            onOpenMention={item => onPreviewAttachment(item)}
          />

          <input
            ref={uploadInputRef}
            type="file"
            multiple
            hidden
            onChange={event => void handleFilesUpload(event.target.files)}
          />
          <input
            ref={folderInputRef}
            type="file"
            multiple
            hidden
            onChange={event => void handleFilesUpload(event.target.files)}
          />

          <div className="om-sa-composer-bar">
            <div className="om-sa-composer-tools">
              <IconButton
                variant="plain"
                className="om-sa-composer-icon-btn"
                ref={attachmentTriggerRef}
                data-mention-trigger="plus"
                data-active={mentionMenuOpen || undefined}
                aria-label={t('Attach workspace resources')}
                aria-expanded={mentionMenuOpen}
                disabled={uploading || loading || hasPendingApproval}
                onClick={() => {
                  if (mentionMenuOpen && mentionMenuSource !== 'at' && mentionMenuSource !== 'slash') {
                    setMentionMenuOpen(false);
                  } else {
                    setMentionMenuSource(motionIntegratedComposer ? 'motion-attachments'
                      : isGameStudioRoute ? 'attachments'
                      : designIntegratedComposer ? 'design-attachments' : 'plus');
                    setMentionQuery('');
                    setMentionCategory('all');
                    setMentionMenuOpen(true);
                  }
                }}
                icon={<RemixIcon name={uploading ? 'loader-4-line' : 'add-line'} size={18} />}
              />

              {!integratedComposer && randomInspiration}

              {active && activeMode && !isGameStudioRoute && !gameConversation
                && activeMode.id !== 'game' && activeMode.id !== 'design' && activeMode.id !== 'motion' && (
                <span className="om-sa-active-mode-pill" data-mode={activeMode.id}>
                  <Select
                    appearance="boxed"
                    modal={false}
                    label={t('Creation mode')}
                    value={activeMode.id}
                    onCommit={switchActiveMode}
                    disabled={sending || scaffoldingGame || hasPendingApproval}
                    className="om-sa-mode-select"
                    popupClassName="om-sa-creation-mode-menu"
                    options={COMPOSER_MODES.map(mode => ({
                      value: mode.id,
                      label: t(mode.label),
                      icon: <RemixIcon name={mode.icon} size={13} />,
                    }))}
                  />
                  <IconButton
                    variant="plain"
                    className="om-sa-chip-remove"
                    aria-label={t('Clear mode')}
                    onClick={exitActiveMode}
                    icon={<RemixIcon name="close-line" size={12} />}
                  />
                </span>
              )}

              {activeMode && !gameConversation && (
                <ModeComposerControls
                  active={active}
                  modeId={activeMode.id}
                  options={modeOptions}
                  disabled={sending || hasPendingApproval}
                  onChange={changeLandingOptions}
                />
              )}

              {!compactAgentPicker && agentModelPicker}
              {designFooterControls}
            </div>

            <div className="om-sa-composer-send" data-compact-agent={compactAgentPicker || undefined}>
              {compactAgentPicker && agentModelPicker}
              <Popover
                open={approvalMenuOpen}
                onOpenChange={setApprovalMenuOpen}
                side="top"
                align="end"
                tooltip={t('Approval mode')}
                aria-label={t('Agent settings')}
                className="om-agent-settings-popover om-sa-settings-popover"
                trigger={
                  <IconButton
                    variant="plain"
                    className="om-sa-composer-icon-btn om-sa-settings-trigger"
                    data-active={permissionMode === 'auto' || undefined}
                    aria-label={t('Agent settings')}
                    disabled={sending || hasPendingApproval}
                    icon={<RemixIcon name="shield-check-line" size={17} />}
                  />
                }
              >
                <div className="om-sa-popover-body">
                  <div className="om-sa-popover-field">
                    <span className="om-sa-popover-label">{t('Approval mode')}</span>
                    <div className="om-sa-popover-segment" role="group" aria-label={t('Approval mode')}>
                      <Button
                        variant="plain"
                        type="button"
                        className="om-sa-popover-seg-btn"
                        aria-pressed={permissionMode === 'on-request'}
                        data-active={permissionMode === 'on-request' || undefined}
                        onClick={() => onChangePermissionMode('on-request')}
                      >
                        <RemixIcon name="shield-check-line" size={14} />
                        <span>{t('Ask before paid/shell actions')}</span>
                      </Button>
                      <Button
                        variant="plain"
                        type="button"
                        className="om-sa-popover-seg-btn"
                        aria-pressed={permissionMode === 'auto'}
                        data-active={permissionMode === 'auto' || undefined}
                        onClick={() => onChangePermissionMode('auto')}
                      >
                        <RemixIcon name="sparkling-line" size={14} />
                        <span>{t('Auto-approve tool runs')}</span>
                      </Button>
                    </div>
                  </div>
                  {!cloud && <div className="om-sa-popover-links">
                    <Button
                      variant="plain"
                      type="button"
                      className="om-sa-popover-link-row"
                      onClick={() => {
                        setApprovalMenuOpen(false);
                        onOpenAgentSettings();
                      }}
                    >
                      <span className="om-sa-tone-icon" data-tone="agent" aria-hidden="true">
                        <RemixIcon name="robot-line" size={15} />
                      </span>
                      <span>{t('Manage Local Agents')}</span>
                      <RemixIcon name="arrow-right-up-line" size={14} />
                    </Button>
                    <Button
                      variant="plain"
                      type="button"
                      className="om-sa-popover-link-row"
                      onClick={() => {
                        setApprovalMenuOpen(false);
                        onOpenMcp();
                      }}
                    >
                      <span className="om-sa-tone-icon" data-tone="video" aria-hidden="true">
                        <RemixIcon name="plug-line" size={15} />
                      </span>
                      <span>{t('MCP guide')}</span>
                      <RemixIcon name="arrow-right-up-line" size={14} />
                    </Button>
                  </div>}
                </div>
              </Popover>

              {busy ? (
                <IconButton
                  variant="plain"
                  className="om-sa-send-btn"
                  data-stop
                  aria-label={t('Stop')}
                  aria-busy={stopping || undefined}
                  disabled={sending || stopping}
                  onClick={onStop}
                  icon={<RemixIcon name="checkbox-blank-fill" size={14} />}
                />
              ) : sendAction}
            </div>
          </div>
        </div>
        {showPromptStarters && promptStarters.length > 0 && (
          <div className="om-sa-prompt-starters" role="group" aria-label={t('Quick start prompts')}>
            {promptStarters.slice(0, 4).map((starter, index) => {
              const isStarterActive = selectedStarterId === starter.id
                && (isHomeComposer || exampleDraftRef.current?.text === starter.prompt || text.trim() === starter.prompt.trim());
              const starterRunReady = signInToSend ? !startingSignIn : canSubmit;
              const triggerStarterRun = (event: React.MouseEvent | React.KeyboardEvent) => {
                if (!isStarterActive || !starterRunReady) return;
                event.stopPropagation();
                event.preventDefault();
                void (signInToSend ? startSignInToSend() : handleSubmit());
              };
              return (
                <PromptStarterCard
                  key={starter.id}
                  coverUrl={starter.coverUrl}
                  title={starter.hint}
                  aria-pressed={isHomeComposer ? selectedStarterId === starter.id : undefined}
                  data-active={isStarterActive ? 'true' : undefined}
                  onClick={() => applyStarterPrompt(starter, index + 1)}
                >
                  <span className="om-sa-prompt-starter-title">{starter.label}</span>
                  <span
                    className="om-sa-prompt-starter-go"
                    data-ready={isStarterActive && starterRunReady ? 'true' : undefined}
                    data-disabled={isStarterActive && !starterRunReady ? 'true' : undefined}
                    role={isStarterActive && starterRunReady ? 'button' : undefined}
                    tabIndex={isStarterActive && starterRunReady ? 0 : undefined}
                    aria-label={isStarterActive && starterRunReady ? t('Click again to start now') : undefined}
                    aria-hidden={!isStarterActive || !starterRunReady ? true : undefined}
                    title={isStarterActive && starterRunReady ? t('Click again to start now') : undefined}
                    onClick={triggerStarterRun}
                    onKeyDown={event => {
                      if (event.key === 'Enter' || event.key === ' ') triggerStarterRun(event);
                    }}
                  >
                    {isStarterActive && <span>{t('Run')}</span>}
                    <RemixIcon name="arrow-up-line" size={13} />
                  </span>
                  {index === 0 && !starterHandDismissed && (
                    <span className="om-sa-starter-guide-hand" aria-hidden="true">
                      <img src={guideHandUrl} alt="" />
                    </span>
                  )}
                </PromptStarterCard>
              );
            })}
            {integratedComposer && randomInspiration}
          </div>
        )}
      </div>, composerHost)}
    </section>
  );
}
