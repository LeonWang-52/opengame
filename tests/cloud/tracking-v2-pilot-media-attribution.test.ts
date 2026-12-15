import assert from 'node:assert/strict';
import test from 'node:test';
import {
  extractPilotMediaGenerationEvents,
  recordPilotMediaJobModels,
} from '../../gateway/cloud/pilot/media-tracking.ts';

test('Pilot conversation outputs do not inherit an earlier game card', () => {
  const [event] = extractPilotMediaGenerationEvents({
    chatId: 'chat-1',
    turnId: 'turn-image',
    callId: 'generate-tree',
    tool: 'generate_media',
    output: {
      kind: 'image',
      path: '/workspace/projects/_outputs/assets/tree.png',
      projectPath: 'assets/tree.png',
    },
    ok: true,
    durationMs: 300,
    boundProjects: [{ projectId: 'game-1', studio: 'game', access: 'ro' }],
    activeArtifacts: [{ kind: 'game-project', projectId: 'game-1' }],
  });
  assert.ok(event);
  assert.equal(event.workId, undefined);
  assert.equal(event.workType, 'none');
  assert.equal(event.studio, 'super_agent');
  assert.equal(event.turnId, 'turn-image');
});

test('Pilot wait_all preserves per-job mount attribution across project switches and repeated polls', () => {
  const model = { id: 'model', modality: '3d', state: 'completed', path: '/workspace/projects/old-game/assets/tree.glb' };
  const poll = (callId: string) => extractPilotMediaGenerationEvents({
    chatId: 'chat-1',
    callId,
    tool: 'opendesign_job_read',
    args: { action: 'wait_all', jobIds: ['model', 'poster', 'slide'] },
    output: {
      jobs: [
        model,
        { id: 'poster', modality: 'image', state: 'completed', path: '/workspace/projects/_outputs/assets/poster.png' },
        { id: 'slide', modality: 'image', state: 'completed', path: '/workspace/projects/deck-1/assets/slide.png' },
      ],
      job: model,
    },
    ok: true,
    durationMs: 100,
    boundProjects: [
      { projectId: 'deck-1', studio: 'design', scenario: 'deck', access: 'ro' },
      { projectId: 'game-2', studio: 'game', access: 'rw' },
    ],
    activeArtifacts: [],
    touchedGameIds: new Set(['game-2']),
  });
  const events = poll('wait-1');
  assert.deepEqual(events.map(event => [event.generationId, event.workType, event.workId]), [
    ['pilot:job:model', 'none', undefined],
    ['pilot:job:poster', 'none', undefined],
    ['pilot:job:slide', 'ppt', 'deck-1'],
  ]);
  assert.deepEqual(poll('wait-2').map(event => event.generationId), events.map(event => event.generationId));
});

test('an unbound explicit project ID cannot inherit the currently writable game', () => {
  const [event] = extractPilotMediaGenerationEvents({
    chatId: 'chat-1', turnId: 'turn-3', callId: 'poll-3', tool: 'opendesign_job_read',
    output: { job: { id: 'poster', projectId: 'deck-7', modality: 'image', state: 'completed', path: 'assets/hero.png' } },
    ok: true, durationMs: 300,
    boundProjects: [{ projectId: 'game-42', studio: 'game', access: 'rw' }],
    activeArtifacts: [], touchedGameIds: new Set(['game-42']),
  });
  assert.equal(event?.workType, 'none');
  assert.equal(event.workId, undefined);
});

test('Pilot counts each terminal attempt once and never infers retries from polls or tool arguments', () => {
  const first = { id: 'poster', modality: 'image', state: 'failed', errorCode: 'media_save_failed' };
  const retry = { ...first, state: 'completed', attemptNo: 2 };
  const events = extractPilotMediaGenerationEvents({
    chatId: 'chat', callId: 'batch', tool: 'opendesign_job_read',
    args: { action: 'wait_all', attemptNo: 7 },
    output: { jobs: [
      first, { ...retry, state: 'running' }, retry, first,
      ...[0, -1, 1.1, '3', null, Number.MAX_SAFE_INTEGER + 1].map(attemptNo => ({ ...first, attemptNo })),
      { ...first, id: 'sprite', errorCode: 'project_write_failed' },
    ], job: retry },
    ok: true, durationMs: 100, boundProjects: [], activeArtifacts: [],
  });
  assert.deepEqual(events.map(e => [e.generationId, e.attemptNo, e.outcome]), [
    ['pilot:job:poster', 1, 'failure'],
    ['pilot:job:poster', 2, 'success'],
    ['pilot:job:sprite', 1, 'failure'],
  ]);
  for (const event of [events[0], events[2]]) {
    assert.equal(event.failureStage, 'save');
    assert.equal(event.failureCode, 'storage_failed');
    assert.equal(event.upstreamErrorCode, undefined);
  }
});

test('OPEND-7004: Pilot preserves model_id across capability_run -> job_read and classifies reference_image_not_found / invalid_filename', () => {
  const knownModels = new Map<string, string>();
  recordPilotMediaJobModels({
    tool: 'opendesign_capability_run',
    args: { requestId: 'req-img-1', capabilityId: 'image-edit', model: 'opendesign:seedream-5.0' },
    output: { job: { id: 'job-img-1', state: 'queued' } },
    map: knownModels,
  });

  const [settledPoll] = extractPilotMediaGenerationEvents({
    chatId: 'chat-1',
    callId: 'poll-img-1',
    tool: 'opendesign_job_read',
    args: { action: 'wait_all', jobIds: ['job-img-1'] },
    output: {
      jobs: [{
        id: 'job-img-1',
        modality: 'image',
        capabilityId: 'image-edit',
        state: 'failed',
        errorCode: 'reference_image_not_found',
        error: 'Reference image assets/missing.png does not exist',
      }],
    },
    ok: true,
    durationMs: 250,
    boundProjects: [],
    activeArtifacts: [],
    knownModelsByJobId: knownModels,
  });

  assert.ok(settledPoll);
  assert.equal(settledPoll.modelId, 'seedream-5.0');
  assert.equal(settledPoll.failureStage, 'validation');
  assert.equal(settledPoll.failureCode, 'invalid_input');
  assert.equal(settledPoll.upstreamErrorCode, 'reference_image_not_found');

  const [snakeCaseFailure] = extractPilotMediaGenerationEvents({
    chatId: 'chat-1',
    callId: 'run-music-1',
    tool: 'opendesign_capability_run',
    args: { requestId: 'req-music-1', capabilityId: 'music', filename: '../bad?.mp3' },
    output: {
      jobId: 'job-music-1',
      model_id: 'elevenlabs-music-v2',
      code: 'invalid_filename',
      error: 'invalid_filename: path traversal rejected',
    },
    ok: false,
    durationMs: 40,
    boundProjects: [],
    activeArtifacts: [],
  });
  assert.ok(snakeCaseFailure);
  assert.equal(snakeCaseFailure.modelId, 'elevenlabs-music-v2');
  assert.equal(snakeCaseFailure.failureStage, 'validation');
  assert.equal(snakeCaseFailure.failureCode, 'invalid_input');
  assert.equal(snakeCaseFailure.upstreamErrorCode, 'invalid_filename');
});
