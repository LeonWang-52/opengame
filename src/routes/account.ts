import { Hono } from 'hono';
import { imageResolutionCapForModel } from '../../shared/image-resolution-cap.ts';
import { buildCloudIntegrationInfo } from '../../shared/integration.ts';
import { cloudPhase1Tools } from '../../shared/cloud-phase1-tools.ts';
import { isUuid } from '../../shared/project-validation.ts';
import { VERSION } from '../../shared/version.ts';
import { amrPilotIdentitySchema } from '../auth/amr-pilot-auth.ts';
import { getAuthContext, type AuthEnv } from '../auth/middleware.ts';
import { buildOAuth21Config } from '../auth/oauth21.ts';
import { amrPilotSessionCacheKey, DEFAULT_SESSION_TTL_SEC, sessionCacheKey } from '../auth/session.ts';
import type { AuthKeyValueCache, AuthStore } from '../auth/store.ts';
import type { Logger } from '../infra/logger.ts';
import { isCloudError } from '../contracts/errors.ts';
import { isCloudBridgeEnabled, type AppConfig } from '../infra/config.ts';
import { gatewayCallContextFromAuth, type PlatformModelGateway } from '../services/model-gateway.ts';
import { loadAccountPlan } from '../services/account-plan.ts';
import { clearMediaBalanceCircuit, type MediaBalanceCircuitRedis } from '../services/media-balance-circuit.ts';

export interface AccountRoutesDeps {
  config: AppConfig;
  authStore: AuthStore;
  gateway: PlatformModelGateway;
  cache?: AuthKeyValueCache;
  logger?: Logger;
  upgradeHandoffEnabled?: boolean;
  balanceCircuitRedis?: MediaBalanceCircuitRedis;
}

/**
 * Hono routes mounted at `/motion-api/account`.
 * Exposes cloud user identity, workspace switcher, OpenDesign billing/console link,
 * and Streamable HTTP `/mcp` integration metadata.
 */
export function createAccountRoutes(deps: AccountRoutesDeps): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();
  const consoleUrl = deps.config.OPENDESIGN_CONSOLE_URL;
  const oauthCfg = buildOAuth21Config(deps.config);

  app.get('/signup-grant-usage', async (c) => {
    c.header('Cache-Control', 'no-store');
    const offer = await deps.gateway.getSignupGrantOffer?.(c.req.raw.signal);
    return c.json(offer ?? { enabled: false, defaultImageModelId: null, models: [] });
  });

  app.get('/summary', async (c) => {
    try {
      const auth = getAuthContext(c);
      c.header('Cache-Control', 'private, no-store');
      c.header('Vary', 'Cookie, Authorization');
      const refresh = c.req.query('refresh') === 'true';
      const gatewayCtx = gatewayCallContextFromAuth(auth, { signal: c.req.raw.signal });
      const [{ user, billing, planTier }, activeWorkspace, workspaces, availableModels] = await Promise.all([
        loadAccountPlan(auth, deps, { signal: c.req.raw.signal, refresh }),
        deps.authStore.findWorkspaceById(auth.workspaceId),
        deps.authStore.listUserWorkspaces(auth.userId),
        deps.gateway.listMediaModels(gatewayCtx, { refresh }).catch(() => null),
      ]);

      if (billing && !billing.unavailable && billing.hasBalance === true) {
        await clearMediaBalanceCircuit(auth.workspaceId, { redis: deps.balanceCircuitRedis });
      }

      return c.json({
        authenticated: true,
        authMode: auth.authMode,
        authMethod: auth.authMethod,
        upgradeHandoffEnabled: Boolean(deps.upgradeHandoffEnabled),
        patAuthEnabled: Boolean(deps.config.PAT_AUTH_ENABLED),
        consoleUrl,
        user: {
          id: auth.userId,
          appUserId: user?.appUserId ?? auth.appUserId ?? null,
          email: user?.email ?? auth.email ?? null,
          displayName: user?.displayName ?? auth.displayName ?? 'User',
          avatarUrl: user?.avatarUrl ?? null,
          planTier,
        },
        activeWorkspace: activeWorkspace
          ? {
              id: activeWorkspace.id,
              slug: activeWorkspace.slug,
              name: activeWorkspace.name,
              role: auth.role,
              workspaceType: activeWorkspace.workspaceType ?? auth.workspaceType ?? 'personal',
              externalWorkspaceId: activeWorkspace.externalWorkspaceId,
            }
          : {
              id: auth.workspaceId,
              slug: 'workspace',
              name: 'Workspace',
              role: auth.role,
              workspaceType: auth.workspaceType ?? 'personal',
              externalWorkspaceId: auth.externalWorkspaceId ?? null,
            },
        workspaces,
        billing: billing ?? {
          plan: 'cloud',
          mediaEntitlement: 'unknown',
          unavailable: true,
        },
        ...(billing?.errorStatus ? { billingError: { status: billing.errorStatus } } : {}),
        modelGateway: {
          provider: deps.gateway.providerId,
          mode: deps.gateway.mode,
          ...(availableModels !== null ? { availableModelCount: availableModels.length } : {}),
        },
      });
    } catch (error) {
      if (isCloudError(error)) {
        return c.json(error.toJSON(), error.status as 400 | 401 | 403 | 404 | 500);
      }
      throw error;
    }
  });

  app.get('/resolution-cap', async (c) => {
    const auth = getAuthContext(c);
    const ctx = gatewayCallContextFromAuth(auth, { signal: c.req.raw.signal });
    // fail-open: return null cap when billing summary lookup fails
    const billing = await deps.gateway.getBillingSummary?.(ctx).catch(() => {
      deps.logger?.warn('Billing unavailable for account resolution cap');
      return null;
    });
    const cap = billing && !billing.unavailable
      ? imageResolutionCapForModel(billing.imageResolutionLimits, c.req.query('modelId'))
      : undefined;
    c.header('Cache-Control', 'private, no-store');
    c.header('Vary', 'Cookie, Authorization');
    return c.json({ cap: cap ?? null });
  });

  app.get('/workspaces', async (c) => {
    const auth = getAuthContext(c);
    const workspaces = await deps.authStore.listUserWorkspaces(auth.userId);
    return c.json({
      activeWorkspaceId: auth.workspaceId,
      workspaces,
    });
  });

  app.post('/workspaces/switch', async (c) => {
    const auth = getAuthContext(c);
    if (auth.authMethod !== 'session_cookie' || !auth.sessionId) {
      return c.json(
        {
          code: 'FORBIDDEN',
          error: 'Workspace switching requires an interactive browser cookie session.',
        },
        403,
      );
    }

    const body = (await c.req.json().catch(() => null)) as { workspaceId?: unknown } | null;
    const workspaceId = typeof body?.workspaceId === 'string' ? body.workspaceId : '';
    if (!isUuid(workspaceId)) {
      return c.json({ code: 'INVALID_ARGUMENT', error: 'workspaceId must be a valid UUID' }, 400);
    }

    const membership = await deps.authStore.findMembership(workspaceId, auth.userId);
    if (!membership) {
      return c.json(
        { code: 'WORKSPACE_FORBIDDEN', error: 'You do not belong to the requested workspace.' },
        403,
      );
    }

    await deps.authStore.updateSessionWorkspace(auth.sessionId, workspaceId);
    const sessionTokenHash = c.get('sessionTokenHash');
    if (deps.cache && sessionTokenHash) {
      await deps.cache.del(sessionCacheKey(sessionTokenHash));
      const pilotCacheKey = amrPilotSessionCacheKey(sessionTokenHash);
      if (!membership.workspace.externalWorkspaceId) {
        await deps.cache.del(pilotCacheKey).catch(() => {
          // fail-open: best-effort cache cleanup when switching to an unlinked workspace
        });
      } else {
        const cachedPilotRaw = await deps.cache.get(pilotCacheKey).catch(() => {
          // fail-open: cache read failure during workspace switch falls back to live DB workspace resolution
          return null;
        });
        if (cachedPilotRaw) {
          try {
            const parsed = amrPilotIdentitySchema.parse(JSON.parse(cachedPilotRaw));
            await deps.cache.set(
              pilotCacheKey,
              JSON.stringify({ ...parsed, workspace: membership.workspace.externalWorkspaceId }),
              DEFAULT_SESSION_TTL_SEC,
            );
          } catch {
            // fail-open: malformed cached AMR identity is cleared on best-effort basis
            await deps.cache.del(pilotCacheKey).catch(() => {
              // fail-open: best-effort cache cleanup
            });
          }
        }
      }
    }

    return c.json({
      ok: true,
      activeWorkspace: {
        id: membership.workspace.id,
        slug: membership.workspace.slug,
        name: membership.workspace.name,
        role: membership.role,
        externalWorkspaceId: membership.workspace.externalWorkspaceId ?? null,
      },
    });
  });

  app.get('/integration', (c) => {
    const auth = getAuthContext(c);
    const info = buildCloudIntegrationInfo({
      product: deps.config.APP_PRODUCT,
      publicOrigin: deps.config.APP_PUBLIC_ORIGIN,
      version: VERSION,
      workspaceId: auth.workspaceId,
      authMode: deps.config.AUTH_MODE,
      oauth2Enabled: true,
      patEnabled: deps.config.PAT_AUTH_ENABLED,
      authorizationServerUrl: oauthCfg.issuer,
      resourceMetadataUrl: oauthCfg.resourceMetadataUrl,
      tools: cloudPhase1Tools(deps.config.APP_PUBLIC_ORIGIN, isCloudBridgeEnabled(deps.config)).map(tool => ({ name: tool.name, description: tool.description })),
    });
    return c.json(info);
  });

  return app;
}
