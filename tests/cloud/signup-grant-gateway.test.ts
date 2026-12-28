import { serve } from '@hono/node-server';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { Hono } from 'hono';
import { InMemoryAuthStore, type AuthEnv } from '../../src/auth/index.ts';
import { createAccountRoutes } from '../../src/routes/account.ts';
import { gatewayCallContextFromAuth, normalizeGatewayErrorMessage } from '../../src/services/model-gateway.ts';
import { signupRestrictionError } from '../../src/services/amr-error.ts';
import { mediaGenerationError } from '../../tracking/tool-fields.ts';
import { classifyMediaGenerationFailure } from '../../src/workers/media-generate-failure.ts';
import { OpenDesignModelGateway } from '../../src/services/opendesign-adapter.ts';
import { makeGatewayConfig } from './gateway-config.fixture.ts';
import { classifyMonetizationGateError } from '../../shared/monetization-gate.ts';
import { accountPaths } from '../../gateway/account-paths.ts';

it('projects the public image offer and refreshes the exact workspace gift over hosted HTTP', async (t) => {
  const upstream = new Hono();
  const image = { publicModelId: 'gift-image-id', modelId: 'gift-image', requestKind: 'image_generations' };
  const text = { publicModelId: 'gift-text-id', requestKind: 'chat_completions' };
  const offer = { enabled: true, defaultImageModelId: image.publicModelId, models: [image, text] };
  let balanceUsd = '0.0050';
  let offerEnabled = true;
  const expiresAt = '2099-01-01T00:00:00.000Z';
  upstream.get('/api/v1/media/signup-grant-usage', c => {
    assert.equal(c.req.header('x-internal-token'), undefined);
    assert.equal(c.req.header('cookie'), undefined);
    return c.json({ ...offer, enabled: offerEnabled, grantId: 'gift-private' });
  });
  upstream.get('/api/internal/billing/summary/app-user', c => {
    assert.equal(c.req.header('x-internal-token'), 'test-s2s-token');
    assert.equal(c.req.header('authorization'), undefined);
    assert.equal(c.req.header('x-vela-workspace-id'), 'amr-personal');
    assert.equal(c.req.query('workspaceId'), 'amr-personal');
    return c.json({
      balanceUsd,
      imageResolutionLimits: { default: '1K', models: { 'ordinary-image': '2K' } },
      signupGrantUsage: {
        ...offer, balanceUsd, expiresAt, grantId: 'gift-private',
        status: balanceUsd === '0.0000' ? 'exhausted' : 'active',
      },
    });
  });
  upstream.get('/api/internal/billing/summary/unscoped-user', c => c.json({
    balanceUsd,
    signupGrantUsage: { ...offer, balanceUsd, expiresAt, status: 'active' },
  }));
  upstream.get('/api/v1/media/models', c => c.json({ models: [{ model: 'gift-image', kind: 'image', signup_grant_options: { image_to_image: true, max_input_images: 1 }, capabilities: { edits: false, max_input_images: 1, quality: { values: ['low', 'medium'], default: 'low' } } }] }));
  upstream.post('/api/v1/media/images/signup-grant/generations', async c => {
    assert.equal(c.req.header('x-vela-require-signup-grant'), 'true');
    assert.equal(c.req.header('idempotency-key'), 'reference-job');
    assert.deepEqual(await c.req.json(), {
      model: 'gift-image', prompt: 'Keep the flower', quality: 'low', images: ['flower-asset'],
    });
    return c.json({ task_id: 'reference-task' }, 202);
  });
  upstream.post('/api/v1/media/images/generations', async c => {
    assert.equal(c.req.header('x-internal-token'), 'test-s2s-token');
    assert.equal(c.req.header('x-workspace-team-id'), 'amr-personal');
    assert.equal(c.req.header('x-workspace-member-id'), 'amr-owner');
    assert.equal(c.req.header('x-workspace-role'), 'owner');
    assert.equal(c.req.header('authorization'), undefined);
    assert.equal(c.req.header('idempotency-key'), 'trial-job');
    assert.deepEqual(await c.req.json(), { model: 'gift-image', prompt: 'Yellow flower', quality: 'low' });
    balanceUsd = '0.0000';
    return c.json({ task_id: 'upstream-task' }, 202);
  });
  const server = serve({ fetch: upstream.fetch, hostname: '127.0.0.1', port: 0 });
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
  }));
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const serverAddress = server.address();
  assert.ok(serverAddress && typeof serverAddress !== 'string');
  const origin = `http://127.0.0.1:${serverAddress.port}`;
  const gateway = new OpenDesignModelGateway({
    apiUrl: origin, linkUrl: origin, internalToken: 'test-s2s-token', billingSyncEnabled: true,
  });
  const config = makeGatewayConfig();
  const authStore = new InMemoryAuthStore();
  const { user, workspace } = authStore.seedWorkspace({});
  const auth = {
    userId: user.id, workspaceId: workspace.id, appUserId: 'app-user',
    amrWorkspaceMemberId: 'amr-owner', amrWorkspaceRole: 'owner', externalWorkspaceId: 'amr-personal',
    role: 'owner', authMethod: 'session_cookie', authMode: 'oidc', scopes: [],
  } as const;

  const app = new Hono<AuthEnv>();
  app.use(accountPaths.summary, async (c, next) => {
    c.set('auth', auth);
    await next();
  });
  app.route(accountPaths.root, createAccountRoutes({ config, authStore, gateway }));
  const guest = await app.request(accountPaths.signupOffer);
  assert.equal(guest.status, 200);
  assert.equal(guest.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await guest.json(), { ...offer, models: [image] });
  offerEnabled = false;
  const disabled = await app.request(accountPaths.signupOffer);
  assert.deepEqual(await disabled.json(), { enabled: false, defaultImageModelId: null, models: [] });
  const unscoped = await gateway.getBillingSummary({ workspaceId: workspace.id, appUserId: 'unscoped-user' });
  assert.equal(unscoped.signupGrantUsage, undefined);

  async function readUsage(path: string) {
    const response = await app.request(path);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    const { billing } = await response.json();
    assert.deepEqual(billing.imageResolutionLimits, { default: '1K', models: { 'ordinary-image': '2K' } });
    return billing.signupGrantUsage;
  }
  assert.deepEqual(await readUsage(accountPaths.summary), {
    ...offer, status: 'active', balanceUsd: '0.0050', expiresAt,
  });
  const ctx = gatewayCallContextFromAuth(auth);
  const models = await gateway.listMediaModels(ctx);
  assert.equal(models[0]?.supportsImageReference, false);
  assert.equal(models[0]?.supportsSignupGrantReference, true);
  assert.equal(models[0]?.maxInputImages, undefined);
  await assert.rejects(gateway.submitTask(ctx, {
    jobId: 'paid-reference-job', modality: 'image', mode: 'text-to-image', modelId: 'gift-image',
    prompt: 'Keep the flower', parameters: { quality: 'low' }, inputs: [{ remoteAssetId: 'flower-asset' }],
  }), /does not support paid reference edits/);
  assert.equal((await gateway.submitTask(ctx, {
    jobId: 'reference-job', requireSignupGrant: true,
    modality: 'image', mode: 'text-to-image', modelId: 'gift-image',
    prompt: 'Keep the flower', parameters: { quality: 'low' }, inputs: [{ remoteAssetId: 'flower-asset' }],
  })).remoteTaskId, 'reference-task');
  assert.equal((await gateway.submitTask(gatewayCallContextFromAuth(auth), {
    jobId: 'trial-job', modality: 'image', mode: 'text-to-image', modelId: 'gift-image',
    prompt: 'Yellow flower', parameters: { quality: 'low' }, inputs: [],
  })).remoteTaskId, 'upstream-task');
  assert.deepEqual(await readUsage(accountPaths.refreshSummary), {
    ...offer, status: 'exhausted', balanceUsd: '0.0000', expiresAt,
  });
});

it('allows a covered live Lite model with an active non-expiring signup grant only', async () => {
  const { buildGatewayStatus } = await import('../../src/services/model-gateway.ts');
  const { isModelRunnableOnProvider } = await import('../../shared/gateway.ts');
  const { buildOpenDesignPreviewModels } = await import('../../shared/opendesign-preview-catalog.ts');
  const preview = buildOpenDesignPreviewModels().find(model => model.modelId === 'nano-banana-3-lite')!;
  const lite = { ...preview, source: 'live' as const };
  const providers = buildGatewayStatus([lite], {}, {
    plan: 'free', mediaEntitlement: 'not-included',
    signupGrantUsage: {
      enabled: true, status: 'active', balanceUsd: '0.10', expiresAt: null, defaultImageModelId: 'trial',
      models: [{ publicModelId: 'trial', modelId: lite.modelId, requestKind: 'image_generations' }],
    },
  }).providers;
  const provider = providers[0]!;
  assert.equal(provider.signupGrantState, 'active');
  assert.equal(isModelRunnableOnProvider(lite, providers), true);
  assert.equal(isModelRunnableOnProvider(preview, providers), false);
  assert.equal(isModelRunnableOnProvider(lite, [{ ...provider, entitledModelIds: [] }]), false);
  assert.equal(isModelRunnableOnProvider(lite, [{ ...provider, signupGrantState: 'exhausted' }]), false);
  for (const signupGrantExpiresAt of ['2000-01-01T00:00:00Z', 'invalid', '']) {
    assert.equal(isModelRunnableOnProvider(lite, [{ ...provider, signupGrantExpiresAt }]), false);
  }
});


it('checks explicit image settings before applying signup defaults', async () => {
  const { signupImageParameters } = await import('../../shared/signup-grant.ts');
  const rule = {
    requestKind: 'image_generations' as const, publicModelId: 'image',
    parameters: {
      quality: { defaultValue: 'medium', allowedValues: ['low', 'medium'] },
      size: { defaultValue: '1K', allowedValues: ['1K'] },
    },
  };
  assert.deepEqual(signupImageParameters(rule, {}, false), { quality: 'medium', size: '1K' });
  assert.deepEqual(signupImageParameters(rule, { quality: 'low' }, true), { quality: 'low', resolution: '1K' });
  assert.deepEqual(signupImageParameters(rule, { output: { resolution: '1k' } }, true), { output: { resolution: '1k' }, quality: 'medium' });
  for (const input of [{ quality: 'high' }, { size: '2K' }, { output: { resolution: '2K' } }, { images: ['ref'] }]) {
    assert.equal(signupImageParameters(rule, input, false), undefined);
  }
});

it('classifies queued signup payment failures as balance gates', () => {
  assert.match(normalizeGatewayErrorMessage('signup_grant_insufficient', 402), /signup gift.*not enough.*pricing/i);
  for (const code of ['signup_grant_exhausted', 'signup_grant_expired', 'signup_grant_insufficient']) {
    assert.deepEqual(classifyMonetizationGateError({ code }, { provider: 'opendesign' }),
      { kind: 'balance', reason: 'insufficient_balance' });
  }
});

it('classifies signup restrictions on generation and estimate responses as user entitlements', () => {
  const issues = [{ path: 'quality', message: 'quality is not available for signup credit' }];
  const quality = { field: 'quality', value: 'high', allowed: ['low', 'medium'], defaultValue: 'medium', retryable: false };
  const size = { field: 'size', value: '2K', allowed: ['1K'], defaultValue: '1K', retryable: false };
  for (const body of [
    { error: 'invalid_request', issues },
    { error: 'signup_grant_restricted', issues, details: quality },
    { error: 'signup_grant_restricted', issues: [{ path: 'size', message: 'size is not available for signup credit' }], details: size },
    { error: 'signup_grant_restricted', details: quality },
  ]) {
    const error = signupRestrictionError(403, body);
    assert.equal(error?.code, 'signup_grant_restricted');
    assert.equal(error.retryable, false);
    assert.equal(mediaGenerationError(error, 'submitting'), 'PLAN_NOT_ENTITLED');
    assert.equal(classifyMonetizationGateError(error, { provider: 'opendesign' })?.kind, 'plan');
    assert.deepEqual(classifyMediaGenerationFailure(error.code), {
      failureStage: 'upstream', failureCode: 'entitlement_required', failureCategory: 'user',
    });
    if (body.details) assert.ok(error.message.includes(body.details.allowed.join(', ') + ' (default: ' + body.details.defaultValue + ')'));
  }
  assert.equal(signupRestrictionError(400, { error: 'invalid_request', issues }), undefined);
  assert.equal(signupRestrictionError(403, { error: 'invalid_request' }), undefined);
  assert.equal(signupRestrictionError(403, { error: 'tier_model_not_entitled', issues }), undefined);
  assert.equal(signupRestrictionError(402, { error: 'signup_grant_insufficient' }), undefined);
});

it('keeps ordinary live image access independent of the scoped grant and expires only matching grant rows', async () => {
  const { buildGatewayStatus } = await import('../../src/services/model-gateway.ts');
  const { isModelRunnableOnProvider } = await import('../../shared/gateway.ts');
  const gateway = new OpenDesignModelGateway({
    apiUrl: 'https://amr.test', linkUrl: 'https://link.test',
    fetcher: async () => Response.json({ models: [
      { model: 'ordinary', kind: 'image', image_access: 'catalog' },
      { model: 'gift', kind: 'image', image_access: 'grant' },
      { model: 'uncovered', kind: 'image', signup_grant_only: true },
      { model: 'legacy', kind: 'image' },
    ] }),
  });
  const models = await gateway.listMediaModels({ workspaceId: 'ws', appUserId: 'actor' });
  const [ordinary, gift, uncovered, legacy] = models;
  assert.deepEqual(models.map(model => model.imageAccess), ['catalog', 'grant', 'grant', undefined]);
  const billing = {
    plan: 'free', mediaEntitlement: 'not-included' as const,
    signupGrant: { status: 'active' as const, expiresAt: '2099-01-01', remainingUsd: '1', allowedModels: ['uncovered'] },
    signupGrantUsage: {
      enabled: true, status: 'active' as const, balanceUsd: '1', expiresAt: '2099-01-01', defaultImageModelId: 'gift',
      models: ['ordinary', 'gift'].map(publicModelId => ({ publicModelId, requestKind: 'image_generations' as const })),
    },
  };
  const status = buildGatewayStatus(models, { image: uncovered.id }, billing);
  const provider = status.providers[0]!;
  assert.deepEqual(provider.entitledModelIds, [ordinary.id, gift.id]);
  assert.deepEqual(provider.signupGrantOnlyModelIds, [gift.id]);
  assert.equal(status.routes.image, ordinary.id);
  assert.equal(isModelRunnableOnProvider(gift, [provider]), true);
  assert.equal(isModelRunnableOnProvider(legacy, [provider]), false);
  const expired = { ...provider, signupGrantExpiresAt: '2000-01-01' };
  assert.equal(isModelRunnableOnProvider(gift, [expired]), false);
  assert.equal(isModelRunnableOnProvider(ordinary, [expired]), true);
  assert.equal(isModelRunnableOnProvider({ ...ordinary, source: 'builtin' }, [provider]), false);
  assert.equal(isModelRunnableOnProvider(ordinary, buildGatewayStatus(models, {}, null).providers), false);
  assert.equal(isModelRunnableOnProvider({ ...ordinary, modality: 'video' }, [{ ...provider, entitledModelIds: [] }]), false);
  for (const credentialSource of ['stored', 'environment'] as const) {
    assert.equal(isModelRunnableOnProvider(legacy, [{ id: 'opendesign', available: true, credentialSource }]), true);
  }
  const inactive = buildGatewayStatus(models, {}, { ...billing, signupGrantUsage: { ...billing.signupGrantUsage, status: 'expired' } });
  assert.deepEqual(inactive.providers[0]!.entitledModelIds, [ordinary.id]);
});
