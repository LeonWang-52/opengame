import type {
  V2AttachmentKind,
  V2BillingRoute,
  V2Caller,
  V2CanonicalToolName,
  V2ClientApp,
  V2CreateMode,
  V2FailureCategory,
  V2FeedbackAction,
  V2FeedbackRating,
  V2FeedbackReasonTag,
  V2FeedbackScene,
  V2GenerationFailureCode,
  V2GenerationFailureStage,
  V2Modality,
  V2Outcome,
  V2Studio,
  V2Surface,
  V2TurnFailureCode,
  V2TurnFailureStage,
  V2UsableVerification,
  V2WorkType,
  V2WorkspaceType,
} from '../tracking/v2/enums.ts';

export interface CloudTrackingBridgeActor {
  readonly accountId: string;
  readonly externalWorkspaceId: string | null;
  readonly workspaceType: V2WorkspaceType;
  readonly email?: string | null;
  readonly traceId?: string | null;
  readonly caller?: V2Caller;
  readonly clientApp?: V2ClientApp;
  readonly chatId?: string;
  readonly turnId?: string;
}

export interface CloudBridgeWorkCreatedEvent {
  readonly workId: string;
  readonly workType: V2WorkType;
  readonly studio: V2Studio;
  readonly createMode: V2CreateMode;
  readonly templateId?: string;
  readonly sourceWorkId?: string;
  readonly refShareId?: string;
  readonly chatId?: string;
  readonly caller: V2Caller;
  readonly clientApp?: V2ClientApp;
  readonly createdAt?: Date;
}

export interface CloudBridgeWorkUsableEvent {
  readonly workId: string;
  readonly workType: V2WorkType;
  readonly studio: V2Studio;
  readonly dedupKey: string;
  readonly verification: V2UsableVerification;
  readonly hasManualEdit?: boolean;
  readonly chatId?: string;
  readonly turnId?: string;
  readonly workCreatedAt?: Date | null;
}

export interface CloudBridgeTurnStartedEvent {
  /** Internal runtime discriminator only, never a Tracking v2 event property. */
  readonly isPilot?: boolean;
  readonly turnId: string;
  readonly chatId: string;
  readonly workId?: string;
  readonly workType: V2WorkType;
  readonly studio: V2Studio;
  readonly turnIndex: number;
  readonly attachmentCount: number;
  readonly attachmentKinds: readonly V2AttachmentKind[];
  readonly traceId: string;
}

export type PilotDeliveryKind = 'game' | 'motion' | 'prototype' | 'ppt' | 'design' | 'image' | 'audio' | 'video' | '3d';

export interface CloudBridgeTurnFinishedEvent {
  /** Internal ledger only. Never forward to Tracking v2 event properties or the cold archive. */
  readonly isPilot?: boolean;
  readonly declaredKinds?: readonly PilotDeliveryKind[];
  readonly savedDelivery?: {
    savedAt: Date;
    kinds: readonly PilotDeliveryKind[];
    /** Subset matched to the very same declared and successfully saved jobs. */
    confirmedKinds?: readonly PilotDeliveryKind[];
  };
  readonly turnId: string;
  readonly chatId: string;
  readonly workId?: string;
  readonly workType: V2WorkType;
  readonly studio: V2Studio;
  readonly turnIndex: number;
  readonly outcome: V2Outcome;
  readonly failureStage?: V2TurnFailureStage;
  readonly failureCode?: V2TurnFailureCode;
  readonly failureCategory?: V2FailureCategory;
  readonly isWorkModified: boolean;
  readonly isUsableAfterTurn: boolean;
  readonly isWorkUsableBeforeTurn: boolean;
  readonly durationMs: number;
  readonly firstOutputMs?: number;
  readonly toolCallCount: number;
  readonly toolFailureCount: number;
  readonly toolSequence: readonly V2CanonicalToolName[];
  readonly attachmentCount: number;
  readonly attachmentKinds: readonly V2AttachmentKind[];
  readonly modelId?: string;
  readonly inputTokens?: number;
  readonly cachedInputTokens?: number;
  readonly outputTokens?: number;
  readonly isContextCompacted?: boolean;
  readonly traceId?: string;
  readonly userText?: string;
  readonly assistantText?: string;
  readonly toolCalls?: ReadonlyArray<{
    readonly toolName: V2CanonicalToolName;
    readonly status: string;
    readonly inputText?: string;
    readonly outputText?: string;
  }>;
  readonly occurredAt?: Date;
}

export interface CloudBridgeFeedbackEvent {
  readonly submissionId: string;
  readonly feedbackId: string;
  readonly feedbackScene: V2FeedbackScene;
  readonly action: V2FeedbackAction;
  readonly rating?: V2FeedbackRating;
  readonly score?: number;
  readonly reasonTags?: readonly V2FeedbackReasonTag[];
  readonly note?: string;
  readonly workId?: string;
  readonly workType: V2WorkType;
  readonly studio: V2Studio;
  readonly chatId?: string;
  readonly turnId?: string;
  readonly exportId?: string;
}

export interface CloudBridgeGenerationFinishedEvent {
  readonly generationId: string;
  readonly attemptNo: number;
  readonly modality: V2Modality;
  readonly modelId: string;
  readonly modelProvider: string;
  readonly capabilityId?: string;
  readonly billingRoute: V2BillingRoute;
  readonly caller: V2Caller;
  readonly clientApp?: V2ClientApp;
  readonly outcome: V2Outcome;
  readonly failureStage?: V2GenerationFailureStage;
  readonly failureCode?: V2GenerationFailureCode;
  readonly failureCategory?: V2FailureCategory;
  readonly upstreamErrorCode?: string;
  readonly durationMs: number;
  readonly queueMs?: number;
  readonly workId?: string;
  readonly workType: V2WorkType;
  readonly studio: V2Studio;
  readonly surface?: V2Surface;
  readonly chatId?: string;
  readonly turnId?: string;
  readonly traceId?: string;
  readonly occurredAt?: Date;
}

export interface CloudTrackingBridgeHooks {
  onWorkCreated(actor: CloudTrackingBridgeActor, event: CloudBridgeWorkCreatedEvent): Promise<void> | void;
  onWorkUsableReached(actor: CloudTrackingBridgeActor, event: CloudBridgeWorkUsableEvent): Promise<void> | void;
  onTurnStarted(
    actor: CloudTrackingBridgeActor,
    event: CloudBridgeTurnStartedEvent,
  ): Promise<{ isWorkUsableBeforeTurn: boolean }>;
  onTurnFinished(actor: CloudTrackingBridgeActor, event: CloudBridgeTurnFinishedEvent): Promise<void> | void;
  onFeedbackSubmitted(actor: CloudTrackingBridgeActor, event: CloudBridgeFeedbackEvent): Promise<void> | void;
  onGenerationFinished?(
    actor: CloudTrackingBridgeActor,
    event: CloudBridgeGenerationFinishedEvent,
  ): Promise<void> | void;
}

/** Maps a Design Studio scenario identifier to its canonical OpenDesign Tracking v2 `work_type`. */
export function designScenarioToV2WorkType(scenario: string | null | undefined): V2WorkType {
  const normalized = (scenario ?? '').trim().toLowerCase();
  if (normalized === 'deck' || normalized === 'slides' || normalized === 'ppt' || normalized === 'presentation') {
    return 'ppt';
  }
  if (normalized === 'web-clone' || normalized === 'website') {
    return 'website';
  }
  if (
    normalized === 'prototype' ||
    normalized === 'mobile-app' ||
    normalized === 'live-artifact' ||
    normalized === 'webgl'
  ) {
    return 'prototype';
  }
  return 'design';
}
