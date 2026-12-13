import { designScenarioToV2WorkType, type PilotDeliveryKind } from '../../../shared/cloud-tracking-bridge.ts';
import type { SuperAgentArtifact } from '../../../shared/super-agent.ts';

/** In-memory evidence only. A new presentation timestamp alone cannot prove a new delivery. */
export interface PilotDeliveryEvidence {
  committed?: Readonly<Record<string, string>>;
  candidates: Map<string, string>;
  mediaRequests?: Set<string>;
  projectAttempted?: boolean;
  savedArtifacts?: readonly SuperAgentArtifact[];
}

// Only the Motion entry is known to be rendered. Follow subsequent writes based on that exact revision.
export function isMotionContentEdit(
  result: { revision?: string; changedFiles?: unknown; replayed?: boolean },
  args: Record<string, unknown>,
  authoredRevision?: string,
): boolean {
  if (result.replayed || !result.revision || result.revision === args.expectedRevision || !Array.isArray(result.changedFiles)) return false;
  if (!result.changedFiles.includes('index.html')) return Boolean(authoredRevision && authoredRevision === args.expectedRevision);
  // Semantic edits report the changed entry without a full file payload.
  const entry = Array.isArray(args.files) && args.files.find(file => file?.path === 'index.html');
  return !entry || (typeof entry.content === 'string' && entry.content.trim().length > 0);
}

/** Match only this turn's writes to the exact cards retained after trimming and conflict resolution. */
export function savedPilotDeliveryKinds(evidence: PilotDeliveryEvidence, outputsProjectId?: string): PilotDeliveryKind[] {
  const kinds = new Set<PilotDeliveryKind>();
  for (const card of evidence.savedArtifacts ?? []) {
    const token = evidence.candidates.get(card.id);
    if (!token) continue;
    if (card.kind === 'game-project') {
      if (card.buildPhase === 'ready' && card.playableRevision === token && card.url) kinds.add('game');
    } else if (card.kind === 'design-project' && card.revision === token && card.url) {
      const type = designScenarioToV2WorkType(typeof card.scenario === 'string' ? card.scenario : undefined);
      kinds.add(type === 'ppt' || type === 'prototype' ? type : 'design');
    } else if (card.kind === 'motion-project' && card.projectId && card.revision === token) {
      kinds.add('motion');
    } else if (card.kind === 'motion-export' && card.jobId === token && card.downloadUrl) {
      kinds.add('motion');
    } else if (!evidence.projectAttempted && outputsProjectId && evidence.committed?.[outputsProjectId] && card.url === token) {
      if (card.kind === 'asset-image') kinds.add('image');
      if (card.kind === 'asset-video') kinds.add('video');
      if (card.kind === 'asset-audio') kinds.add('audio');
      if (card.kind === 'asset-3d') kinds.add('3d');
    }
  }
  return [...kinds];
}
