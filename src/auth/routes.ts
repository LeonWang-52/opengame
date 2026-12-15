import { LANDING_ATTRIBUTION_KEYS, sanitizeLandingAttributionValue } from '../../tracking/landing-attribution.ts';
import { createHmac, randomUUID } from 'node:crypto';
import { Hono, type Context } from 'hono';
import { CloudError, isCloudError } from '../contracts/errors.ts';
import { sanitizeBrowserDeviceId, sanitizeEntryId, sanitizeHookId, type CloudTrackingHandle } from '../cloud-tracking.ts';
import { V2_COOKIE_NAMES, V2_HEADER_NAMES } from '../../tracking/v2/enums.ts';
import { normalizeStudio, normalizeWorkType, sanitizeV2EntityId, sanitizeV2ShortText, sanitizeV2Uuid } from '../../tracking/v2/contract.ts';
import type { AppConfig } from '../infra/config.ts';
import { createLogger } from '../infra/logger.ts';
import type { WindowedRateLimiter } from '../infra/request-rate-limit.ts';
import { recordPilotGrantToken } from '../observability/metrics.ts';
import { isUuid } from '../../shared/project-validation.ts';
import {
  AUTH_POPUP_CHANNEL_NAME,
  AUTH_POPUP_MESSAGE_TYPE,
  AUTH_POPUP_STORAGE_KEY,
  sanitizeAuthPopupAttemptId,
  type AuthPopupStatus,
} from '../../shared/auth-popup.ts';
import { amrPilotAuthFromConfig, type AmrPilotAuthClient } from './amr-pilot-auth.ts';
import { createEmbeddedAuthRoutes, embeddedAuthConfigured, EMBEDDED_AUTH_COOKIE, revokeEmbeddedAttempt } from './embedded-auth.ts';
import { isAmrOneTapError, type AmrOneTapAttribution, type AmrOneTapError } from './amr-identity.ts';
import {
  DESKTOP_OIDC_CTX_TTL_SEC,
  DesktopOidcProvenanceStore,
  isSafeOpenDesignHandoffUrl,
  mountDesktopHandoffRoutes,
  parseDesktopStartReturnTo,
} from './desktop-handoff.ts';
import { createAuthMiddleware, getAuthContext, type AuthEnv, type AuthMiddlewareDeps } from './middleware.ts';
import {
  buildAuthorizationServerMetadata,
  buildOAuth21Config,
  buildProtectedResourceMetadata,
  exchangeOAuthToken,
  formatRedirectHostLabel,
  httpsRedirectHostname,
  isAllowedHttpsHost,
  isVerifiedOAuthRedirectUri,
  issueAuthorizationCode,
  registerOAuthClient,
  renderOAuthConsentHtml,
  revokeOAuthToken,
  validateAuthorizeRequest,
  type OAuth21Config,
} from './oauth21.ts';
import { createPat, listPats, revokePat } from './pat.ts';
import { authenticatePilotOAuthClient, isPilotOAuthClient, refreshPilotTurnTokens } from './pilot-turn-grants.ts';
import { resolvePreviewTokenSecret } from './preview-token.ts';
import {
  DEFAULT_SESSION_TTL_SEC,
  DESKTOP_OIDC_CTX_COOKIE_NAME,
  OIDC_INTENT_COOKIE_NAME,
  OIDC_TX_COOKIE_NAME,
  ONETAP_CTX_COOKIE_NAME,
  ONETAP_CTX_COOKIE_PREFIX,
  ONETAP_CTX_TTL_SEC,
  SESSION_COOKIE_NAME,
  clearCookie,
  createBrowserSession,
  hasActiveBrowserSessionToken,
  isHttpsOrigin,
  isSilentSessionCookieName,
  oidcEndSessionOnLogoutCacheKey,
  oidcIdTokenCacheKey,
  amrPilotSessionCacheKey,
  oneTapChallengeCookieName,
  oneTapRevokedBindingCacheKey,
  oneTapSessionBindingCacheKey,
  oneTapSessionProofCacheKey,
  oneTapUserLogoutEpochCacheKey,
  parseCookies,
  readBrowserSessionToken,
  resolveBrowserSession,
  resolveTrackingAttestationSecret,
  revokeBrowserSession,
  serializeCookie,
  silentSessionBinding,
  silentSessionCookieName,
  verifyCsrfOrigin,
} from './session.ts';
import { assertSafeReturnTo, randomBase64Url, sha256Hex, timingSafeStringEqual } from './store.ts';

const OAUTH_CONSENT_TTL_SEC = 600;
const ONETAP_CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const UPGRADE_ALLOWED_TARGET_PREFIXES = [
  '/dashboard',
  '/cloud/dashboard',
  '/pricing',
  '/plans',
  '/zh/pricing',
] as const;
const PUBLIC_PRICING_TARGET_PREFIXES = ['/pricing', '/plans', '/zh/pricing'] as const;
// Attribution the upgrade handoff may forward to the console. Studio's cloud subscription and plan links emit
// `od_placement_id`, so the allowlist must carry it or placement attribution survives the direct console URL only.
const UPGRADE_ATTRIBUTION_QUERY_KEYS = [
  'billing',
  'surface',
  'device_id',
  'hook_id',
  'entry_id',
  'studio',
  'work_type',
  'od_origin',
  'od_entry_source',
  'od_entry_id',
  'od_entry_at',
  'od_ref_share',
  'od_ref_work',
  'ref',
  'test_run_id',
  'od_placement_id',
  'game_id',
  'template_id',
  ...LANDING_ATTRIBUTION_KEYS,
] as const;

function sanitizeOptionalShortString(raw: unknown, maxLength = 256): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLength || ONETAP_CONTROL_CHAR_RE.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}


function sanitizeTouchAttributionRecord(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of [
    'utm_source',
    'utm_medium',
    'utm_campaign',
    'utm_content',
    'utm_term',
    'landing_path',
    'referrer_host',
    'referrer_kind',
    'utmSource',
    'utmMedium',
    'utmCampaign',
    'utmContent',
    'utmTerm',
    'landingPath',
    'referrerHost',
    'referrerKind',
  ] as const) {
    const val = sanitizeV2ShortText(typeof obj[key] === 'string' ? obj[key] : undefined, 256);
    if (val) out[key] = val;
  }
  for (const key of ['ref_share_id', 'ref_work_id', 'referral_code', 'refShareId', 'refWorkId', 'referralCode'] as const) {
    const val = sanitizeV2EntityId(typeof obj[key] === 'string' ? obj[key] : undefined);
    if (val) out[key] = val;
  }
  for (const key of ['captured_at', 'capturedAt', 'at'] as const) {
    const rawTs = sanitizeOptionalShortString(obj[key], 64);
    if (rawTs && !Number.isNaN(Date.parse(rawTs))) {
      out[key] = rawTs;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseJsonCookieRecord(rawCookieValue: string | undefined): Record<string, unknown> | undefined {
  if (!rawCookieValue) return undefined;
  try {
    const decoded = decodeURIComponent(rawCookieValue);
    const parsed = JSON.parse(decoded) as unknown;
    return sanitizeTouchAttributionRecord(parsed);
  } catch {
    // Ignore malformed cookies.
  }
  return undefined;
}

/**
 * Allowlists the landing attribution a browser may forward with a One Tap exchange.
 * Legacy unvalidated `odEntry.odDeviceId` / `odEntry.odDeviceIdConsent` fields are stripped;
 * validated v2 UUID `deviceId`, explicit boolean `odDeviceIdConsent`, `hookId`, `entryId`,
 * `refShareId`, `refWorkId`, `firstTouch`, and `lastTouch` are forwarded under the v2 handoff contract.
 */
function sanitizeOneTapAttribution(raw: unknown): AmrOneTapAttribution | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of ['utmSource', 'utmMedium', 'utmCampaign', 'utmContent', 'utmTerm', 'landingPath'] as const) {
    const val = sanitizeV2ShortText(typeof obj[key] === 'string' ? obj[key] : undefined, 256);
    if (val) out[key] = val;
  }
  const v2DeviceId = sanitizeV2Uuid(typeof obj.deviceId === 'string' ? obj.deviceId : undefined);
  if (v2DeviceId) out.deviceId = v2DeviceId;
  if (typeof obj.odDeviceIdConsent === 'boolean') {
    out.odDeviceIdConsent = obj.odDeviceIdConsent;
  }
  const v2HookId = sanitizeHookId(typeof obj.hookId === 'string' ? obj.hookId : undefined);
  if (v2HookId) out.hookId = v2HookId;
  const v2EntryId = sanitizeEntryId(typeof obj.entryId === 'string' ? obj.entryId : undefined);
  if (v2EntryId) out.entryId = v2EntryId;
  const v2RefShareId = sanitizeV2EntityId(typeof obj.refShareId === 'string' ? obj.refShareId : undefined);
  if (v2RefShareId) out.refShareId = v2RefShareId;
  const v2RefWorkId = sanitizeV2EntityId(typeof obj.refWorkId === 'string' ? obj.refWorkId : undefined);
  if (v2RefWorkId) out.refWorkId = v2RefWorkId;
  const sanitizedFirstTouch = sanitizeTouchAttributionRecord(obj.firstTouch);
  if (sanitizedFirstTouch) {
    out.firstTouch = sanitizedFirstTouch;
  }
  const sanitizedLastTouch = sanitizeTouchAttributionRecord(obj.lastTouch);
  if (sanitizedLastTouch) {
    out.lastTouch = sanitizedLastTouch;
  }
  if (obj.odEntry && typeof obj.odEntry === 'object' && !Array.isArray(obj.odEntry)) {
    const rawEntry = obj.odEntry as Record<string, unknown>;
    if (rawEntry.odDeviceIdConsent === false) {
      out.odDeviceIdConsent = false;
    }
    const sanitizedEntry: Record<string, string> = {};
    const sourceProduct = sanitizeOptionalShortString(rawEntry.sourceProduct, 64);
    const entryId = sanitizeOptionalShortString(rawEntry.entryId, 128);
    const sourceDetail = sanitizeOptionalShortString(rawEntry.sourceDetail, 128);
    const rawEntryOccurredAt = sanitizeOptionalShortString(rawEntry.entryOccurredAt, 64);
    const entryOccurredAt =
      rawEntryOccurredAt && !Number.isNaN(Date.parse(rawEntryOccurredAt))
        ? rawEntryOccurredAt
        : undefined;
    const campaignId = sanitizeOptionalShortString(rawEntry.campaignId, 128);
    const placementId = sanitizeOptionalShortString(rawEntry.placementId, 128);
    const conversionSource = sanitizeOptionalShortString(rawEntry.conversionSource, 128);
    if (sourceProduct) sanitizedEntry.sourceProduct = sourceProduct;
    if (entryId) sanitizedEntry.entryId = entryId;
    if (sourceDetail) sanitizedEntry.sourceDetail = sourceDetail;
    if (entryOccurredAt) sanitizedEntry.entryOccurredAt = entryOccurredAt;
    if (campaignId) sanitizedEntry.campaignId = campaignId;
    if (placementId) sanitizedEntry.placementId = placementId;
    if (conversionSource) sanitizedEntry.conversionSource = conversionSource;
    if (Object.keys(sanitizedEntry).length > 0) {
      out.odEntry = sanitizedEntry;
    }
  }
  return Object.keys(out).length > 0 ? (out as AmrOneTapAttribution) : undefined;
}

function isRechargeTargetPath(targetPath: string): boolean {
  try {
    return new URL(targetPath, 'https://example.invalid').searchParams.get('billing') === 'recharge';
  } catch {
    return false;
  }
}

function isPublicPricingTargetPath(targetPath: string): boolean {
  try {
    const parsed = new URL(targetPath, 'https://example.invalid');
    const normalized = parsed.pathname.replace(/\/+$/, '') || '/';
    return PUBLIC_PRICING_TARGET_PREFIXES.some(
      (prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`),
    );
  } catch {
    return false;
  }
}

function resolveGuestPricingRedirectUrl(targetPath: string, config: AppConfig): string | null {
  if (!isPublicPricingTargetPath(targetPath)) return null;
  try {
    const parsedTarget = new URL(targetPath, 'https://example.invalid');
    const baseSource = config.OPENDESIGN_PRICING_URL ?? config.OPENDESIGN_CONSOLE_URL;
    const baseUrl = new URL(baseSource);
    const pathname = parsedTarget.pathname === '/plans' ? '/pricing' : parsedTarget.pathname;
    const dest = new URL(`${pathname}${parsedTarget.search}`, baseUrl.origin);
    return isSafeOpenDesignHandoffUrl(dest.toString(), config) ? dest.toString() : null;
  } catch {
    return null;
  }
}

function sanitizeUpgradeAttributionValue(key: string, value: string | null): string | undefined {
  const landingKey = LANDING_ATTRIBUTION_KEYS.find(candidate => candidate === key);
  return landingKey ? sanitizeLandingAttributionValue(landingKey, value) : sanitizeOptionalShortString(value, 256);
}

function extractUpgradeAttributionParams(reqUrl: string): URLSearchParams {
  const params = new URLSearchParams();
  try {
    const parsed = new URL(reqUrl);
    for (const key of UPGRADE_ATTRIBUTION_QUERY_KEYS) {
      const value = sanitizeUpgradeAttributionValue(key, parsed.searchParams.get(key));
      if (value) params.set(key, value);
    }
  } catch {
    // Ignore unparseable request URL.
  }
  return params;
}

function resolveSafeUpgradeTargetPath(
  rawTargetPath: string | undefined,
  attributionParams: URLSearchParams,
): string {
  let pathname = '/dashboard';
  const merged = new URLSearchParams();

  if (
    rawTargetPath &&
    rawTargetPath.startsWith('/') &&
    !rawTargetPath.startsWith('//') &&
    !rawTargetPath.includes('\\') &&
    !ONETAP_CONTROL_CHAR_RE.test(rawTargetPath)
  ) {
    try {
      const parsed = new URL(rawTargetPath, 'https://example.invalid');
      const normalized = parsed.pathname.replace(/\/+$/, '') || '/';
      const allowed = UPGRADE_ALLOWED_TARGET_PREFIXES.some(
        (prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`),
      );
      if (allowed) {
        pathname = parsed.pathname;
        for (const [key, value] of parsed.searchParams.entries()) {
          if (
            (UPGRADE_ATTRIBUTION_QUERY_KEYS as readonly string[]).includes(key) &&
            sanitizeUpgradeAttributionValue(key, value)
          ) {
            merged.set(key, value.trim());
          }
        }
      }
    } catch {
      // Fall back to /dashboard.
    }
  }

  for (const [key, value] of attributionParams.entries()) {
    merged.set(key, value);
  }
  const qs = merged.toString();
  return qs ? `${pathname}?${qs}` : pathname;
}

function resolveFallbackUpgradeRedirectUrl(targetPath: string, config: AppConfig): string | null {
  try {
    const parsedTarget = new URL(targetPath, 'https://example.invalid');
    const isPublicPricing = isPublicPricingTargetPath(targetPath);
    const baseSource = isPublicPricing
      ? (config.OPENDESIGN_PRICING_URL ?? config.OPENDESIGN_CONSOLE_URL)
      : config.OPENDESIGN_CONSOLE_URL;
    const baseUrl = new URL(baseSource);
    const pathname = parsedTarget.pathname === '/plans' ? '/pricing' : parsedTarget.pathname;
    const basePrefix = isPublicPricing ? '' : baseUrl.pathname.replace(/\/+$/, '');
    const resolvedPathname =
      basePrefix && !pathname.startsWith(`${basePrefix}/`) && pathname !== basePrefix
        ? `${basePrefix}${pathname}`
        : pathname;
    const dest = new URL(`${resolvedPathname}${parsedTarget.search}`, baseUrl.origin);
    return isSafeOpenDesignHandoffUrl(dest.toString(), config) ? dest.toString() : null;
  } catch {
    return null;
  }
}

function escapeHtmlText(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/** Same-origin design-system entry for upgrade notice pages; its `@font-face` fonts load from the same origin. */
const UPGRADE_NOTICE_STYLESHEET_PATH = '/design-system/ui.css';
/**
 * Notice pages render no script, image or frame; they may only load the design-system stylesheet and
 * its fonts from this origin, plus the page-local layout `<style>`.
 */
const UPGRADE_NOTICE_CSP = "default-src 'none'; style-src 'self' 'unsafe-inline'; font-src 'self'";

function renderUpgradeHandoffNoticeHtml(options: {
  title: string;
  heading: string;
  message: string;
  primaryHref: string;
  primaryLabel: string;
  secondaryHref?: string;
  secondaryLabel?: string;
}): string {
  const secondaryAction =
    options.secondaryHref && options.secondaryLabel
      ? `<a class="ui-button" href="${escapeHtmlText(options.secondaryHref)}">${escapeHtmlText(options.secondaryLabel)}</a>`
      : '';
  // Appearance comes from the shared design system (same-origin `/design-system/ui.css`); without a
  // data-theme attribute it follows the system light/dark preference. Local rules are layout only.
  return `<!doctype html>
<html lang="en" data-motion-ui>
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${escapeHtmlText(options.title)}</title>
    <link rel="stylesheet" href="${UPGRADE_NOTICE_STYLESHEET_PATH}" />
    <style>
      body { display: grid; place-items: center; min-height: 100vh; min-height: 100dvh; padding: var(--motion-space-24) var(--motion-space-16); background: var(--motion-shell); }
      main { width: 100%; max-width: 440px; padding: var(--motion-space-28) var(--motion-space-32); border: 1px solid var(--motion-border); border-radius: var(--motion-radius-lg); background: var(--motion-raised); box-shadow: var(--motion-shadow-md); text-align: center; }
      h1 { margin-bottom: var(--motion-space-10); color: var(--motion-strong); font-size: var(--motion-text-heading); font-weight: var(--motion-weight-semibold); }
      p { margin-bottom: var(--motion-space-20); color: var(--motion-muted); }
      .actions { display: flex; flex-wrap: wrap; justify-content: center; gap: var(--motion-space-8); }
    </style>
  </head>
  <body>
    <main>
      <h1>${escapeHtmlText(options.heading)}</h1>
      <p>${escapeHtmlText(options.message)}</p>
      <div class="actions">
        <a class="ui-button ui-button--primary" href="${escapeHtmlText(options.primaryHref)}">${escapeHtmlText(options.primaryLabel)}</a>
        ${secondaryAction}
      </div>
    </main>
  </body>
</html>`;
}

function htmlNoticeResponse(status: number, html: string, headers?: Headers): Response {
  const responseHeaders = new Headers(headers);
  responseHeaders.set('content-type', 'text/html; charset=utf-8');
  responseHeaders.set('cache-control', 'no-store');
  responseHeaders.set('pragma', 'no-cache');
  responseHeaders.set('content-security-policy', UPGRADE_NOTICE_CSP);
  responseHeaders.set('x-content-type-options', 'nosniff');
  return new Response(html, { status, headers: responseHeaders });
}

/** Browser navigations ask for HTML; API clients and tests that ask for JSON keep the JSON error body. */
function prefersHtmlResponse(acceptHeader: string | undefined): boolean {
  const accept = (acceptHeader ?? '').toLowerCase();
  return accept.includes('text/html') && !accept.includes('application/json');
}

/**
 * Shown when an interactive sign-in callback fails, so the browser never lands on a raw JSON error with no way back.
 * - Server errors ask to try again.
 * - An unverified attempt (its state expired, was already used, or was replaced by a newer attempt) asks to sign in
 *   again.
 * - A verified attempt that still failed (AMR rejected the account, or the identity provider refused the code) asks to
 *   sign in again with `prompt=login`: the identity provider shows its sign-in page, so the retry cannot silently return
 *   to the same rejection, the user may pick another account there, and the current session is not revoked.
 */
function renderSignInFailedHtml(options: { status: number; verified: boolean; returnTo?: string }): string {
  const kind = options.status >= 500 ? 'retry' : options.verified ? 'rejected' : 'expired';
  const params = new URLSearchParams();
  if (kind === 'rejected') params.set('prompt', 'login');
  params.set('returnTo', assertSafeReturnTo(options.returnTo));
  return renderUpgradeHandoffNoticeHtml({
    title: 'Sign in to OpenDesign',
    heading: 'Sign-in did not finish',
    message: {
      retry: 'We could not complete sign-in right now. Please try again in a moment.',
      rejected: 'We could not sign you in. Sign in again, or use another account.',
      expired: 'This sign-in link has expired or was already used. Sign in again to continue.',
    }[kind],
    primaryHref: `/auth/login?${params.toString()}`,
    primaryLabel: { retry: 'Try again', rejected: 'Sign in again', expired: 'Sign in again' }[kind],
    secondaryHref: '/',
    secondaryLabel: 'Back to Studio',
  });
}

function renderUpgradeHandoffUnavailableHtml(retryPath: string): string {
  return renderUpgradeHandoffNoticeHtml({
    title: 'OpenDesign Account Verification Required',
    heading: 'Unable to verify billing handoff',
    message: 'We could not bind your current OpenDesign account for checkout. To avoid billing the wrong account, please retry in a moment.',
    primaryHref: retryPath,
    primaryLabel: 'Retry',
  });
}

/**
 * AMR handoff-ticket rejections that retrying with the same Motion session cannot fix: the stored
 * session proof is invalid, expired or no longer matches the account (401 SESSION_PROOF_INVALID), or
 * the proof's account no longer exists (404 USER_NOT_FOUND).
 */
function isTerminalSessionProofRejection(error: AmrOneTapError): boolean {
  return (
    (error.status === 401 && error.code === 'SESSION_PROOF_INVALID') ||
    (error.status === 404 && error.code === 'USER_NOT_FOUND')
  );
}

function parseBasicClientAuth(header: string | undefined): { clientId: string; clientSecret: string } | null {
  if (!header || !header.startsWith('Basic ')) return null;
  try {
    const decoded = Buffer.from(header.slice(6).trim(), 'base64').toString('utf8');
    const sep = decoded.indexOf(':');
    if (sep <= 0) return null;
    return {
      clientId: decodeURIComponent(decoded.slice(0, sep)),
      clientSecret: decodeURIComponent(decoded.slice(sep + 1)),
    };
  } catch {
    return null;
  }
}

/**
 * The fields of a `POST /oauth/token` request and the client it names (HTTP Basic or body credentials).
 * Hono caches the body, so the request can be read again by a later handler.
 */
export async function readOAuthTokenRequest(c: Context): Promise<{
  body: Record<string, string>;
  clientId?: string;
  clientSecret?: string;
}> {
  const contentType = c.req.header('content-type') ?? '';
  const body: Record<string, string> = {};
  if (contentType.includes('application/json')) {
    const raw = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === 'string') body[k] = v;
    }
  } else {
    const params = new URLSearchParams(await c.req.text());
    for (const [k, v] of params.entries()) body[k] = v;
  }
  const basic = parseBasicClientAuth(c.req.header('authorization'));
  return { body, clientId: basic?.clientId ?? body.client_id, clientSecret: basic?.clientSecret ?? body.client_secret };
}

export interface AuthRoutesDeps extends AuthMiddlewareDeps {
  amrPilotAuth?: AmrPilotAuthClient;
  authRateLimiter?: WindowedRateLimiter;
  oauth21?: OAuth21Config;
  cloudTracking?: CloudTrackingHandle;
  onBrowserLogout?: (sessionKey: string) => Promise<void>;
  onPatRevoked?: (tokenId: string) => Promise<void>;
}

const AUTH_ATTR_COOKIE_NAME = 'om_auth_attr';
/**
 * Silent sign-in: a `prompt=none` attempt started by Studio to adopt an existing OpenDesign session without
 * interaction. It runs automatically on ordinary page loads, so it must never disturb an interactive sign-in that
 * is in flight in another tab:
 *
 * - its OIDC `state` carries {@link SILENT_SIGNIN_STATE_PREFIX}, so the callback classifies the attempt from the
 *   query alone (even after its cookie expired);
 * - its transaction secret, return path and attribution live in a cookie named after that state, never in the
 *   shared `om_oidc_tx` / `om_auth_attr` cookies, and the callback clears only that cookie.
 */
const SILENT_SIGNIN_STATE_PREFIX = 's.';
const SILENT_SIGNIN_COOKIE_PREFIX = 'om_oidc_silent_';
const SILENT_SIGNIN_COOKIE_MAX_AGE_SEC = 120;
/** Lightweight same-origin landing page for Studio's hidden sync frame. */
const SILENT_SIGNIN_COMPLETE_PATH = '/auth/silent-complete';
/** Query flag Studio reads after a silent sign-in found no usable OpenDesign session. */
export const SILENT_SIGNIN_MISS_QUERY_PARAM = 'od_sso';

function isSilentSignInState(state: string): boolean {
  return state.startsWith(SILENT_SIGNIN_STATE_PREFIX);
}

function silentSignInCookieName(state: string): string {
  return `${SILENT_SIGNIN_COOKIE_PREFIX}${sha256Hex(state).slice(0, 16)}`;
}

interface SilentSignInAttempt {
  txCookieValue: string | null;
  returnTo: string;
  attribution: ReturnType<typeof parseAuthAttributionCookie>;
}

function parseSilentSignInAttempt(raw: string | undefined): SilentSignInAttempt {
  const fallback: SilentSignInAttempt = { txCookieValue: null, returnTo: SILENT_SIGNIN_COMPLETE_PATH, attribution: {} };
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(decodeURIComponent(raw)) as { tx?: unknown; returnTo?: unknown };
    return {
      txCookieValue: typeof parsed.tx === 'string' && parsed.tx ? parsed.tx : null,
      returnTo: assertSafeReturnTo(typeof parsed.returnTo === 'string' ? parsed.returnTo : null),
      attribution: parseAuthAttributionCookie(raw),
    };
  } catch {
    return fallback;
  }
}

function silentSignInMissLocation(returnTo: string): string {
  const target = new URL(assertSafeReturnTo(returnTo), 'http://local.invalid');
  target.searchParams.set(SILENT_SIGNIN_MISS_QUERY_PARAM, 'miss');
  return `${target.pathname}${target.search}${target.hash}`;
}

/** Redirect hosts (never full URIs) for DCR audit logs; input may be unvalidated request JSON. */
function describeRedirectHosts(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .slice(0, 10)
    .map((uri) => (typeof uri === 'string' ? formatRedirectHostLabel(uri).slice(0, 200) : typeof uri));
}

function parseAuthAttributionCookie(raw: string | undefined): {
  hookId?: string;
  entryId?: string;
  deviceId?: string;
  startedAt?: number;
} {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(decodeURIComponent(raw)) as {
      hookId?: unknown;
      entryId?: unknown;
      deviceId?: unknown;
      startedAt?: unknown;
    };
    return {
      hookId: typeof parsed.hookId === 'string' ? sanitizeHookId(parsed.hookId) : undefined,
      entryId: typeof parsed.entryId === 'string' ? sanitizeEntryId(parsed.entryId) : undefined,
      deviceId: typeof parsed.deviceId === 'string' ? sanitizeBrowserDeviceId(parsed.deviceId) : undefined,
      startedAt: typeof parsed.startedAt === 'number' && Number.isFinite(parsed.startedAt) ? parsed.startedAt : undefined,
    };
  } catch {
    return {};
  }
}

/**
 * Mounts:
 * - `/auth/login`, `/auth/callback`, `/auth/logout`, `/auth/me`
 * - `/auth/desktop/start`, `/auth/desktop/exchange`
 * - `/.well-known/oauth-protected-resource`, `/.well-known/oauth-protected-resource/mcp`
 * - `/.well-known/oauth-authorization-server`
 * - `/oauth/register`, `/oauth/authorize` (GET/POST), `/oauth/token`, `/oauth/revoke`
 * - `/motion-api/tokens` (GET/POST), `/motion-api/tokens/:id` (DELETE)
 */
export function createAuthRoutes(deps: AuthRoutesDeps): Hono<AuthEnv> {
  const amrPilotAuth = deps.amrPilotAuth ?? amrPilotAuthFromConfig(deps.config);
  const app = new Hono<AuthEnv>();
  const oauthCfg = deps.oauth21 ?? buildOAuth21Config(deps.config);
  const oauthLog = createLogger({ bindings: { component: 'oauth' } });
  const secureCookie = isHttpsOrigin(deps.config.APP_PUBLIC_ORIGIN);
  const authMiddleware = createAuthMiddleware({ ...deps, oauth21: oauthCfg });
  const desktopOidcProvenanceStore = new DesktopOidcProvenanceStore(deps.cache);
  const trackingAttestationSecret = resolveTrackingAttestationSecret(deps.config);

  // Server-side AMR Motion sessionProof store (keyed by session tokenHash) required by
  // AMR /api/internal/auth/one-tap/handoff-ticket so Motion proves AMR actually authenticated
  // this user (via One Tap exchange or OIDC id_token claim) before minting a billing handoff ticket.
  const SESSION_PROOF_TTL_SEC = DEFAULT_SESSION_TTL_SEC;
  // AMR advertises when a proof stops verifying; never keep it past that or past the Motion session.
  // An unparseable expiry falls back to the session lifetime (AMR still rejects an expired proof,
  // which the upgrade handoff turns into a fresh sign-in); a past expiry yields 0 so nothing is stored.
  const resolveSessionProofTtlSec = (expiresAt: string | undefined): number => {
    const expiresAtMs = expiresAt ? Date.parse(expiresAt) : Number.NaN;
    if (!Number.isFinite(expiresAtMs)) return SESSION_PROOF_TTL_SEC;
    return Math.max(0, Math.min(SESSION_PROOF_TTL_SEC, Math.floor((expiresAtMs - Date.now()) / 1000)));
  };
  const localSessionProofs = new Map<string, { proof: string; expiresAt: number }>();
  const saveSessionProof = async (tokenHash: string, proof: string, ttlSec = SESSION_PROOF_TTL_SEC): Promise<void> => {
    const trimmed = proof.trim();
    if (!trimmed) return;
    if (deps.cache) {
      await deps.cache.set(oneTapSessionProofCacheKey(tokenHash), trimmed, ttlSec);
      return;
    }
    localSessionProofs.set(tokenHash, { proof: trimmed, expiresAt: Date.now() + ttlSec * 1000 });
  };
  const readSessionProof = async (tokenHash: string): Promise<string | null> => {
    if (deps.cache) {
      return (await deps.cache.get(oneTapSessionProofCacheKey(tokenHash))) ?? null;
    }
    const entry = localSessionProofs.get(tokenHash);
    if (!entry || entry.expiresAt <= Date.now()) {
      localSessionProofs.delete(tokenHash);
      return null;
    }
    return entry.proof;
  };
  const deleteSessionProof = async (tokenHash: string): Promise<void> => {
    localSessionProofs.delete(tokenHash);
    if (deps.cache) {
      await deps.cache.del(oneTapSessionProofCacheKey(tokenHash));
    }
  };

  function rotateSignInIntent(headers: Headers, cookies: Record<string, string>) {
    headers.append('Set-Cookie', serializeCookie(OIDC_INTENT_COOKIE_NAME, randomBase64Url(18), {
      secure: secureCookie, maxAgeSec: DEFAULT_SESSION_TTL_SEC + SILENT_SIGNIN_COOKIE_MAX_AGE_SEC,
    }));
    for (const name of Object.keys(cookies)) {
      if (isSilentSessionCookieName(name)) {
        headers.append('Set-Cookie', clearCookie(name, secureCookie, '/'));
      }
    }
  }

  async function discardSilentSession(token: string) {
    await revokeBrowserSession(deps.store, { rawToken: token }, deps.cache);
    await deleteSessionProof(sha256Hex(token));
    await deps.cache?.del(oidcIdTokenCacheKey(token));
  }

  async function cancelPendingSilentSignIns(cookies: Record<string, string>) {
    for (const [name, value] of Object.entries(cookies)) {
      if (!name.startsWith(SILENT_SIGNIN_COOKIE_PREFIX)) continue;
      const { txCookieValue } = parseSilentSignInAttempt(value);
      if (!txCookieValue) continue;
      const grant = await deps.oidc?.readSilentSession(txCookieValue, true);
      if (grant) await discardSilentSession(grant.token);
    }
  }

  // Server-side logout revocation barrier: prevents in-flight One Tap exchanges from issuing
  // an om_session after a concurrent /auth/logout completes in another tab.
  let barrierSeq = 0;
  const nextBarrierEpoch = (): number => {
    barrierSeq += 1;
    return Date.now() * 1000 + (barrierSeq % 1000);
  };
  const localRevokedBindings = new Map<string, number>();
  const localUserLogoutEpochs = new Map<string, number>();
  const loginBarrierTtlSec = embeddedAuthConfigured(deps.config) ? Math.max(600, ONETAP_CTX_TTL_SEC) : ONETAP_CTX_TTL_SEC;
  const revokedBindingCacheKey = oneTapRevokedBindingCacheKey;
  const userLogoutEpochCacheKey = oneTapUserLogoutEpochCacheKey;

  const revokeOneTapBinding = async (bindingHash: string): Promise<void> => {
    const expiresAt = Date.now() + DEFAULT_SESSION_TTL_SEC * 1000;
    if (deps.cache) {
      await deps.cache.set(revokedBindingCacheKey(bindingHash), String(expiresAt), DEFAULT_SESSION_TTL_SEC);
    } else {
      localRevokedBindings.set(bindingHash, expiresAt);
    }
  };
  const isOneTapBindingRevoked = async (bindingHash: string): Promise<boolean> => {
    if (deps.cache) {
      const val = await deps.cache.get(revokedBindingCacheKey(bindingHash));
      return Boolean(val);
    }
    const expiresAt = localRevokedBindings.get(bindingHash);
    if (!expiresAt) return false;
    if (expiresAt <= Date.now()) {
      localRevokedBindings.delete(bindingHash);
      return false;
    }
    return true;
  };
  const recordUserLogoutBarrier = async (userId: string): Promise<void> => {
    const epoch = nextBarrierEpoch();
    if (deps.cache) {
      await deps.cache.set(userLogoutEpochCacheKey(userId), String(epoch), loginBarrierTtlSec);
      return;
    }
    const cutoffEpoch = (Date.now() - loginBarrierTtlSec * 1000) * 1000;
    for (const [key, recordedEpoch] of localUserLogoutEpochs.entries()) {
      if (recordedEpoch < cutoffEpoch) {
        localUserLogoutEpochs.delete(key);
      }
    }
    localUserLogoutEpochs.set(userId, epoch);
  };
  const hasUserLoggedOutSince = async (userId: string, startedEpoch: number): Promise<boolean> => {
    if (deps.cache) {
      const raw = await deps.cache.get(userLogoutEpochCacheKey(userId));
      const parsed = raw ? Number(raw) : NaN;
      return Number.isFinite(parsed) && parsed > startedEpoch;
    }
    const localEpoch = localUserLogoutEpochs.get(userId);
    if (localEpoch === undefined) return false;
    const cutoffEpoch = (Date.now() - loginBarrierTtlSec * 1000) * 1000;
    if (localEpoch < cutoffEpoch) {
      localUserLogoutEpochs.delete(userId);
      return false;
    }
    return localEpoch > startedEpoch;
  };

  if (embeddedAuthConfigured(deps.config) && deps.cache?.getdel && deps.amrIdentity && amrPilotAuth) {
    app.route('/auth/embedded', createEmbeddedAuthRoutes({
      config: deps.config, cache: deps.cache, store: deps.store, identity: deps.amrIdentity, pilot: amrPilotAuth, limiter: deps.authRateLimiter,
      cancelSilent: async cookies => {
        await cancelPendingSilentSignIns(cookies);
        for (const [name, value] of Object.entries(cookies)) {
          if (name === ONETAP_CTX_COOKIE_NAME || name.startsWith(ONETAP_CTX_COOKIE_PREFIX)) {
            await revokeOneTapBinding(sha256Hex(value));
          }
        }
      }, rotateIntent: rotateSignInIntent,
      nextEpoch: nextBarrierEpoch, loggedOut: hasUserLoggedOutSince,
    }));
  }

  // -------------------------------------------------------------------------
  // RFC 9728 & RFC 8414 Well-Known Metadata
  // -------------------------------------------------------------------------

  const serveProtectedResourceMetadata = (c: { json: (data: unknown, status?: 200) => Response; header: (k: string, v: string) => void }) => {
    c.header('Cache-Control', 'public, max-age=300');
    return c.json(buildProtectedResourceMetadata(oauthCfg), 200);
  };

  app.get('/.well-known/oauth-protected-resource', (c) => serveProtectedResourceMetadata(c));
  app.get('/.well-known/oauth-protected-resource/mcp', (c) => serveProtectedResourceMetadata(c));

  app.get('/.well-known/oauth-authorization-server', (c) => {
    if (oauthCfg.mode !== 'proxy') {
      return c.json(
        {
          code: 'NOT_FOUND',
          error: 'Authorization server metadata is delegated to the external OIDC issuer',
          issuer: oauthCfg.issuer,
        },
        404,
      );
    }
    c.header('Cache-Control', 'public, max-age=300');
    return c.json(buildAuthorizationServerMetadata(oauthCfg), 200);
  });

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function serializeScriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

function renderAuthPopupCallbackResponse(options: {
  readonly status: AuthPopupStatus;
  readonly attemptId?: string;
  readonly targetOrigin: string;
  readonly returnTo: string;
  readonly httpStatus?: number;
  readonly headers?: Headers;
}): Response {
  const safeReturnTo = assertSafeReturnTo(options.returnTo);
  const safeAttemptId = sanitizeAuthPopupAttemptId(options.attemptId);
  const nonce = randomBase64Url(18);
  const title =
    options.status === 'success'
      ? 'Sign-in complete'
      : options.status === 'cancelled'
        ? 'Sign-in cancelled'
        : 'Sign-in failed';
  const copy =
    options.status === 'success'
      ? 'You are signed in. This window will close automatically.'
      : options.status === 'cancelled'
        ? 'Sign-in was cancelled. You can close this window.'
        : 'We could not complete sign-in. You can close this window and try again.';

  const attemptField = safeAttemptId ? `, attemptId: ${serializeScriptJson(safeAttemptId)}` : '';
  const scriptBody = `(() => {
  const payload = { type: ${serializeScriptJson(AUTH_POPUP_MESSAGE_TYPE)}, status: ${serializeScriptJson(options.status)}${attemptField}, ts: Date.now() };
  const targetOrigin = ${serializeScriptJson(options.targetOrigin)};
  let deliveredToOpener = false;
  try {
    if (window.opener && !window.opener.closed) {
      window.opener.postMessage(payload, targetOrigin);
      deliveredToOpener = true;
    }
  } catch {}
  try {
    if (typeof BroadcastChannel === 'function') {
      const channel = new BroadcastChannel(${serializeScriptJson(AUTH_POPUP_CHANNEL_NAME)});
      channel.postMessage(payload);
      channel.close();
    }
  } catch {}
  try {
    window.localStorage.setItem(${serializeScriptJson(AUTH_POPUP_STORAGE_KEY)}, JSON.stringify(payload));
    window.localStorage.removeItem(${serializeScriptJson(AUTH_POPUP_STORAGE_KEY)});
  } catch {}
  try { window.close(); } catch {}
  if (!deliveredToOpener && ${serializeScriptJson(options.status === 'success')}) {
    window.setTimeout(() => {
      if (!window.closed) {
        const link = document.getElementById('om-popup-continue');
        if (link) link.style.display = 'inline-block';
      }
    }, 350);
  }
})();`;

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="referrer" content="no-referrer">
  <title>${escapeHtmlAttr(title)}</title>
  <style>
    :root { color-scheme: dark light; font-family: system-ui, -apple-system, sans-serif; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; background: #111214; color: #f3f4f6; }
    main { max-width: 360px; text-align: center; }
    h1 { margin: 0 0 8px; font-size: 18px; font-weight: 600; }
    p { margin: 0 0 16px; font-size: 14px; opacity: 0.78; line-height: 1.5; }
    a { display: none; padding: 8px 16px; border-radius: 999px; background: #f3f4f6; color: #111214; text-decoration: none; font-size: 13px; font-weight: 600; }
  </style>
</head>
<body>
  <main>
    <h1>${escapeHtmlAttr(title)}</h1>
    <p>${escapeHtmlAttr(copy)}</p>
    <a id="om-popup-continue" href="${escapeHtmlAttr(safeReturnTo)}">Continue to OpenDesign</a>
  </main>
  <script nonce="${nonce}">${scriptBody}</script>
</body>
</html>`;

  const headers = options.headers ?? new Headers();
  headers.set('Content-Type', 'text/html; charset=utf-8');
  headers.set('Cache-Control', 'no-store');
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('X-Frame-Options', 'DENY');
  // Keep COOP unsafe-none on the callback page so returning from a cross-origin
  // IdP with default COOP does not trigger a BCG switch that severs window.opener.
  headers.set('Cross-Origin-Opener-Policy', 'unsafe-none');
  headers.set(
    'Content-Security-Policy',
    `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`,
  );
  return new Response(html, { status: options.httpStatus ?? 200, headers });
}

  // -------------------------------------------------------------------------
  // Browser OIDC Login / Callback / Logout / Me
  // -------------------------------------------------------------------------

  app.get('/auth/login', async (c) => {
    const returnTo = assertSafeReturnTo(c.req.query('returnTo'));
    const cookies = parseCookies(c.req.header('cookie'));
    const hookId = sanitizeHookId(c.req.query('hook_id') ?? c.req.header(V2_HEADER_NAMES.hookId));
    const entryId =
      sanitizeEntryId(c.req.query('entry_id') ?? c.req.header(V2_HEADER_NAMES.entryId)) ??
      (hookId ? randomUUID() : undefined);
    const traceId =
      sanitizeV2EntityId(c.req.query('trace_id') ?? c.req.header(V2_HEADER_NAMES.traceId) ?? c.req.header('x-request-id'));
    const dntSuppressed = c.req.header('dnt') === '1' || c.req.header('sec-gpc') === '1';
    const deviceId = dntSuppressed
      ? undefined
      : (sanitizeBrowserDeviceId(c.req.query('device_id')) ??
        sanitizeBrowserDeviceId(c.req.header(V2_HEADER_NAMES.deviceId)) ??
        sanitizeBrowserDeviceId(cookies[V2_COOKIE_NAMES.deviceId]));
    const switchAccount = c.req.query('switch') === '1';
    const prompt = c.req.query('prompt') ?? (switchAccount ? 'login' : null);
    const popup = c.req.query('popup') === '1' && !parseDesktopStartReturnTo(returnTo);
    const popupAttemptId = popup ? sanitizeAuthPopupAttemptId(c.req.query('popup_id')) : undefined;
    const silent = prompt === 'none' && !switchAccount && !popup && !parseDesktopStartReturnTo(returnTo);

    // Build Tracking v2 login handoff parameters forwarded to AMR (AMR owns `signin_finished`).
    const v2Handoff: Record<string, string> = { surface: 'cloud_web' };
    if (deviceId) v2Handoff.device_id = deviceId;
    if (hookId) v2Handoff.hook_id = hookId;
    if (entryId) v2Handoff.entry_id = entryId;
    if (traceId) v2Handoff.trace_id = traceId;
    const rawStudio = c.req.query('studio') ?? c.req.header(V2_HEADER_NAMES.studio);
    if (rawStudio) v2Handoff.studio = normalizeStudio(rawStudio);
    const rawWorkType = c.req.query('work_type') ?? c.req.header(V2_HEADER_NAMES.workType);
    if (rawWorkType) v2Handoff.work_type = normalizeWorkType(rawWorkType);
    if (!dntSuppressed) {
      for (const key of ['od_ref_share', 'od_ref_work', 'ref'] as const) {
        const val = sanitizeV2EntityId(c.req.query(key));
        if (val) v2Handoff[key] = val;
      }
      for (const key of ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'] as const) {
        const val = sanitizeV2ShortText(c.req.query(key), 256);
        if (val) v2Handoff[key] = val;
      }
    }
    const testRunId =
      sanitizeV2Uuid(c.req.query('test_run_id')) ??
      sanitizeV2Uuid(c.req.header(V2_HEADER_NAMES.testRunId)) ??
      sanitizeV2Uuid(cookies[V2_COOKIE_NAMES.testRunId]);
    if (testRunId) v2Handoff.test_run_id = testRunId;

    if (switchAccount) {
      const rawSession = readBrowserSessionToken(cookies);
      if (rawSession) {
        await revokeBrowserSession(deps.store, { rawToken: rawSession }, deps.cache);
        await deps.cache?.del(oidcIdTokenCacheKey(rawSession)).catch(() => {});
      }
    }

    if (deps.config.AUTH_MODE === 'dev') {
      if (popup) {
        const devOrigin = new URL(c.req.url).origin;
        return renderAuthPopupCallbackResponse({
          status: 'success',
          attemptId: popupAttemptId,
          targetOrigin: devOrigin,
          returnTo,
        });
      }
      return c.redirect(returnTo, 302);
    }
    if (!deps.oidc) {
      return c.json({ code: 'SERVICE_UNAVAILABLE', error: 'OIDC service is not configured' }, 503);
    }
    if (silent && embeddedAuthConfigured(deps.config) && cookies[EMBEDDED_AUTH_COOKIE]) {
      return c.redirect(silentSignInMissLocation(returnTo), 302);
    }
    if (!silent) {
      await revokeEmbeddedAttempt(deps.cache, cookies);
      await cancelPendingSilentSignIns(cookies);
      if (embeddedAuthConfigured(deps.config)) {
        for (const [name, value] of Object.entries(cookies)) {
          if (name === ONETAP_CTX_COOKIE_NAME || name.startsWith(ONETAP_CTX_COOKIE_PREFIX)) await revokeOneTapBinding(sha256Hex(value));
        }
      }
    }
    const { authorizationUrl, txCookieValue, state } = await deps.oidc.startLogin(returnTo, {
      popup, popupAttemptId,
      prompt: switchAccount ? 'login' : prompt,
      ...(silent ? { statePrefix: SILENT_SIGNIN_STATE_PREFIX } : { v2Handoff }),
    });
    const headers = new Headers();
    if (silent) {
      await deps.oidc.prepareSilentSession(txCookieValue, silentSessionBinding(cookies), SILENT_SIGNIN_COOKIE_MAX_AGE_SEC);
      // Never write (or clear) the shared interactive cookies: another tab may be mid sign-in.
      headers.append(
        'Set-Cookie',
        serializeCookie(
          silentSignInCookieName(state),
          encodeURIComponent(JSON.stringify({ tx: txCookieValue, returnTo })),
          {
            httpOnly: true,
            secure: secureCookie,
            sameSite: 'Lax',
            path: '/auth',
            maxAgeSec: SILENT_SIGNIN_COOKIE_MAX_AGE_SEC,
          },
        ),
      );
      headers.set('Location', authorizationUrl);
      return new Response(null, { status: 302, headers });
    }
    // Keep an established silent session usable if ordinary interactive login is cancelled.
    if (switchAccount || readBrowserSessionToken(cookies) === cookies[SESSION_COOKIE_NAME]) {
      rotateSignInIntent(headers, cookies);
    }
    if (switchAccount) {
      headers.append('Set-Cookie', clearCookie(SESSION_COOKIE_NAME, secureCookie, '/'));
    }
    headers.append(
      'Set-Cookie',
      serializeCookie(OIDC_TX_COOKIE_NAME, txCookieValue, {
        httpOnly: true,
        secure: secureCookie,
        sameSite: 'Lax',
        path: '/auth',
        maxAgeSec: 600,
      }),
    );
    if (hookId || entryId || deviceId) {
      headers.append(
        'Set-Cookie',
        serializeCookie(
          AUTH_ATTR_COOKIE_NAME,
          encodeURIComponent(JSON.stringify({ hookId, entryId, deviceId, startedAt: Date.now() })),
          {
            httpOnly: true,
            secure: secureCookie,
            sameSite: 'Lax',
            path: '/auth',
            maxAgeSec: 600,
          },
        ),
      );
    } else {
      headers.append('Set-Cookie', clearCookie(AUTH_ATTR_COOKIE_NAME, secureCookie, '/auth'));
    }
    headers.set('Location', authorizationUrl);
    return new Response(null, { status: 302, headers });
  });

  // Landing page for Studio's hidden-frame OpenDesign session sync. The callback has already set (or not set)
  // the session cookie; Studio only waits for this frame to load and then reads the account again.
  app.get(SILENT_SIGNIN_COMPLETE_PATH, () => new Response('<!doctype html><meta charset="utf-8"><title></title>', {
    status: 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy': "default-src 'none'; frame-ancestors 'self'",
      'x-frame-options': 'SAMEORIGIN',
      'referrer-policy': 'no-referrer',
    },
  }));

  app.get('/auth/callback', async (c) => {
    if (deps.config.AUTH_MODE === 'dev') {
      return c.redirect('/', 302);
    }
    if (!deps.oidc) {
      return c.json({ code: 'SERVICE_UNAVAILABLE', error: 'OIDC service is not configured' }, 503);
    }
    const code = c.req.query('code') ?? '';
    const state = c.req.query('state') ?? '';
    const iss = c.req.query('iss') ?? null;
    const oauthError = c.req.query('error') ?? null;
    const cookies = parseCookies(c.req.header('cookie'));
    // A silent attempt reads and clears only its own state-named cookie; interactive cookies stay untouched.
    const silentSignIn = isSilentSignInState(state) ? parseSilentSignInAttempt(cookies[silentSignInCookieName(state)]) : null;
    const txCookieValue = silentSignIn ? silentSignIn.txCookieValue : (cookies[OIDC_TX_COOKIE_NAME] ?? null);
    const authAttribution = silentSignIn
      ? silentSignIn.attribution
      : parseAuthAttributionCookie(cookies[AUTH_ATTR_COOKIE_NAME]);
    const clearAttemptCookies = (headers: Headers) => {
      if (silentSignIn) {
        headers.append('Set-Cookie', clearCookie(silentSignInCookieName(state), secureCookie, '/auth'));
        return;
      }
      headers.append('Set-Cookie', clearCookie(OIDC_TX_COOKIE_NAME, secureCookie, '/auth'));
      headers.append('Set-Cookie', clearCookie(AUTH_ATTR_COOKIE_NAME, secureCookie, '/auth'));
    };
    const canonicalAppOrigin = new URL(deps.config.APP_PUBLIC_ORIGIN).origin;
    let verifiedPopupMeta: { popup: boolean; popupAttemptId?: string; returnTo: string } | null = null;

    try {
      if (oauthError) {
        const { returnTo, verified, popup, popupAttemptId } = await deps.oidc.resolveCancelledCallback({
          state,
          txCookieValue,
          iss,
          error: oauthError,
          onTransactionVerified: (meta) => {
            verifiedPopupMeta = meta;
          },
        });
        if (silentSignIn) {
          // No usable OpenDesign session (or the IdP needs interaction): return quietly so Studio shows its normal
          // signed-out state. AMR owns `signin_finished` reporting.
          const headers = new Headers();
          clearAttemptCookies(headers);
          headers.set('Location', silentSignInMissLocation(verified ? returnTo : silentSignIn.returnTo));
          return new Response(null, { status: 302, headers });
        }
        const headers = new Headers();
        if (verified) {
          headers.append('Set-Cookie', clearCookie(OIDC_TX_COOKIE_NAME, secureCookie, '/auth'));
          headers.append('Set-Cookie', clearCookie(AUTH_ATTR_COOKIE_NAME, secureCookie, '/auth'));
        }
        if (verified && popup) {
          return renderAuthPopupCallbackResponse({
            status: 'cancelled',
            attemptId: popupAttemptId,
            targetOrigin: canonicalAppOrigin,
            returnTo,
            headers,
          });
        }
        const redirectTarget = new URL(assertSafeReturnTo(returnTo), 'http://local.invalid');
        redirectTarget.searchParams.set('auth_cancelled', '1');
        const location = `${redirectTarget.pathname}${redirectTarget.search}${redirectTarget.hash}`;
        headers.set('Location', location);
        return new Response(null, { status: 302, headers });
      }

      const { membership, returnTo, popup, popupAttemptId, oneTapVerified, idToken, motionSessionProof, amrPilotIdentity } = await deps.oidc.completeCallback(deps.store, {
        code,
        state,
        txCookieValue,
        iss,
        error: oauthError,
        amrIdentity: deps.amrIdentity,
        amrPilotAuth,
        onTransactionVerified: (meta) => {
          verifiedPopupMeta = meta;
        },
      });

      const headers = new Headers();
      clearAttemptCookies(headers);
      let silentToken: string | undefined;
      if (silentSignIn) {
        const existing = readBrowserSessionToken(cookies);
        const active = existing && await resolveBrowserSession(deps.store, existing, {
          authMode: deps.config.AUTH_MODE, cache: deps.cache,
        });
        if (active) {
          headers.set('Location', active.auth.userId === membership.user.id ? returnTo : silentSignInMissLocation(returnTo));
          return new Response(null, { status: 302, headers });
        }
        const grant = await deps.oidc.readSilentSession(txCookieValue!);
        if (!grant || grant.binding !== silentSessionBinding(cookies) || cookies[OIDC_TX_COOKIE_NAME]) {
          headers.set('Location', silentSignInMissLocation(returnTo));
          return new Response(null, { status: 302, headers });
        }
        silentToken = grant.token;
      } else {
        await cancelPendingSilentSignIns(cookies);
      }
      if (amrPilotIdentity && !deps.cache) {
        throw new CloudError('AUTH_UNAVAILABLE', 'Unable to save your AMR session.', { status: 503 });
      }
      const session = await createBrowserSession(deps.store, {
        userId: membership.user.id,
        workspaceId: membership.workspace.id,
        ttlSec: DEFAULT_SESSION_TTL_SEC,
        token: silentToken,
      });
      if (amrPilotIdentity) {
        try {
          await deps.cache!.set(amrPilotSessionCacheKey(session.tokenHash), JSON.stringify(amrPilotIdentity), DEFAULT_SESSION_TTL_SEC);
        } catch {
          await revokeBrowserSession(deps.store, { sessionId: session.sessionId });
          throw new CloudError('AUTH_UNAVAILABLE', 'Unable to save your AMR session.', { status: 503 });
        }
      }
      await deps.cache?.set(oidcIdTokenCacheKey(session.token), idToken, DEFAULT_SESSION_TTL_SEC).catch(() => {});
      if (motionSessionProof) {
        await saveSessionProof(session.tokenHash, motionSessionProof, SESSION_PROOF_TTL_SEC);
      }

      if (silentSignIn && !await deps.oidc.readSilentSession(txCookieValue!)) {
        await discardSilentSession(session.token);
        headers.set('Location', silentSignInMissLocation(returnTo));
        return new Response(null, { status: 302, headers });
      }
      if (!silentSignIn) {
        const existing = readBrowserSessionToken(cookies);
        if (existing && existing !== cookies[SESSION_COOKIE_NAME]) await discardSilentSession(existing);
        rotateSignInIntent(headers, cookies);
      }

      headers.append(
        'Set-Cookie',
        serializeCookie(silentSignIn ? silentSessionCookieName(cookies) : SESSION_COOKIE_NAME, session.token, {
          httpOnly: true,
          secure: secureCookie,
          sameSite: 'Lax',
          path: '/',
          maxAgeSec: DEFAULT_SESSION_TTL_SEC,
        }),
      );
      const desktopTarget = parseDesktopStartReturnTo(returnTo);
      if (desktopTarget) {
        const oidcCtxToken = randomBase64Url(24);
        await desktopOidcProvenanceStore.save(sha256Hex(oidcCtxToken), {
          userId: membership.user.id,
          codeChallenge: desktopTarget.codeChallenge,
          redirectUri: desktopTarget.redirectUri,
          oneTapVerified,
          sessionProof: motionSessionProof,
        });
        headers.append(
          'Set-Cookie',
          serializeCookie(DESKTOP_OIDC_CTX_COOKIE_NAME, oidcCtxToken, {
            httpOnly: true,
            secure: secureCookie,
            sameSite: 'Lax',
            path: '/auth/desktop',
            maxAgeSec: DESKTOP_OIDC_CTX_TTL_SEC,
          }),
        );
      }
      if (popup && !desktopTarget) {
        return renderAuthPopupCallbackResponse({
          status: 'success',
          attemptId: popupAttemptId,
          targetOrigin: canonicalAppOrigin,
          returnTo,
          headers,
        });
      }
      headers.set('Location', returnTo);
      return new Response(null, { status: 302, headers });
    } catch (error) {
      const verifiedPopup = verifiedPopupMeta as { popup: boolean; popupAttemptId?: string; returnTo: string } | null;
      if (verifiedPopup?.popup) {
        const clearHeaders = new Headers();
        clearHeaders.append('Set-Cookie', clearCookie(OIDC_TX_COOKIE_NAME, secureCookie, '/auth'));
        clearHeaders.append('Set-Cookie', clearCookie(AUTH_ATTR_COOKIE_NAME, secureCookie, '/auth'));
        if (!isCloudError(error)) {
          oauthLog.error('Unhandled error during verified popup OIDC callback', { error });
        }
        return renderAuthPopupCallbackResponse({
          status: 'error',
          attemptId: verifiedPopup.popupAttemptId,
          targetOrigin: canonicalAppOrigin,
          returnTo: verifiedPopup.returnTo,
          httpStatus: isCloudError(error) ? (error.status as 400 | 401 | 403 | 500 | 502 | 503) : 500,
          headers: clearHeaders,
        });
      }
      if (silentSignIn) {
        // A silent attempt must never strand the user on an error page; interactive sign-in still reports errors.
        const headers = new Headers();
        clearAttemptCookies(headers);
        headers.set('Location', silentSignInMissLocation(silentSignIn.returnTo));
        return new Response(null, { status: 302, headers });
      }
      if (prefersHtmlResponse(c.req.header('accept'))) {
        // A browser never lands on a raw error body: it gets a page with a way back into the app.
        const headers = new Headers();
        if (verifiedPopup) {
          // Only clear OIDC cookies when the transaction cookie was verified (avoid unauthenticated Login DoS).
          headers.append('Set-Cookie', clearCookie(OIDC_TX_COOKIE_NAME, secureCookie, '/auth'));
          headers.append('Set-Cookie', clearCookie(AUTH_ATTR_COOKIE_NAME, secureCookie, '/auth'));
        } else {
          // Unverified means the sign-in state is missing, already used or replaced by a newer attempt. A browser that
          // already holds a session (for example a repeated callback after sign-in succeeded) simply continues.
          const existing = readBrowserSessionToken(cookies);
          const active = existing && await resolveBrowserSession(deps.store, existing, {
            authMode: deps.config.AUTH_MODE, cache: deps.cache,
          }).catch(() => null);
          if (active) {
            headers.set('Location', '/');
            return new Response(null, { status: 302, headers });
          }
        }
        if (!isCloudError(error)) {
          oauthLog.error('Unhandled error during interactive OIDC callback', { error });
        }
        const status = isCloudError(error) ? error.status : 500;
        return htmlNoticeResponse(
          status,
          renderSignInFailedHtml({ status, verified: Boolean(verifiedPopup), returnTo: verifiedPopup?.returnTo }),
          headers,
        );
      }
      if (isCloudError(error)) {
        // Only clear OIDC cookies when the transaction cookie was verified (avoid unauthenticated Login DoS).
        if (verifiedPopup) {
          c.header('Set-Cookie', clearCookie(OIDC_TX_COOKIE_NAME, secureCookie, '/auth'), { append: true });
          c.header('Set-Cookie', clearCookie(AUTH_ATTR_COOKIE_NAME, secureCookie, '/auth'), { append: true });
        }
        return c.json(error.toJSON(), error.status as 400 | 401 | 403 | 500 | 502 | 503);
      }
      throw error;
    }
  });

  app.post('/auth/logout', async (c) => {
    const cookies = parseCookies(c.req.header('cookie'));
    const rawSession = readBrowserSessionToken(cookies);
    const oneTapCookieEntries = Object.entries(cookies).filter(
      ([name, value]) =>
        Boolean(value) && (name === ONETAP_CTX_COOKIE_NAME || name.startsWith(ONETAP_CTX_COOKIE_PREFIX)),
    );

    if (rawSession || oneTapCookieEntries.length > 0 || deps.config.AUTH_MODE === 'oidc') {
      if (!verifyCsrfOrigin(c.req.raw, deps.config.APP_PUBLIC_ORIGIN)) {
        return c.json({ code: 'FORBIDDEN', error: 'CSRF Origin check failed on logout' }, 403);
      }
    }

    await revokeEmbeddedAttempt(deps.cache, cookies);
    await cancelPendingSilentSignIns(cookies);
    let cachedIdToken: string | null = null;
    if (rawSession) {
      const tokenHash = sha256Hex(rawSession);
      const resolved = await resolveBrowserSession(deps.store, rawSession, {
        authMode: deps.config.AUTH_MODE,
        cache: deps.cache,
      }).catch(() => null);
      await deleteSessionProof(tokenHash);
      await revokeBrowserSession(deps.store, { rawToken: rawSession }, deps.cache);
      if (deps.onBrowserLogout) {
        await deps.onBrowserLogout(tokenHash).catch(() => {
          console.warn('[auth] Failed to clean up active Pilot turns on logout');
        });
      }
      const idTokenKey = oidcIdTokenCacheKey(rawSession);
      const endSessionKey = oidcEndSessionOnLogoutCacheKey(rawSession);
      // Only desktop-client sessions end the upstream OpenDesign session; a hosted Studio sign-out keeps the
      // OpenDesign website signed in.
      const endsIdpSession = (await deps.cache?.get(endSessionKey).catch(() => null)) === '1';
      cachedIdToken = endsIdpSession ? ((await deps.cache?.get(idTokenKey).catch(() => null)) ?? null) : null;
      await deps.cache?.del(idTokenKey).catch(() => {});
      await deps.cache?.del(endSessionKey).catch(() => {});
      if (resolved?.auth.userId) {
        await recordUserLogoutBarrier(resolved.auth.userId);
      }
    }

    const headers = new Headers({
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    });
    headers.append('Set-Cookie', clearCookie(SESSION_COOKIE_NAME, secureCookie, '/'));
    if (deps.config.AUTH_MODE === 'oidc') rotateSignInIntent(headers, cookies);
    headers.append('Set-Cookie', clearCookie(ONETAP_CTX_COOKIE_NAME, secureCookie, '/auth/one-tap'));
    headers.append('Set-Cookie', clearCookie(ONETAP_CTX_COOKIE_NAME, secureCookie, '/auth'));
    for (const [cookieName, cookieValue] of oneTapCookieEntries) {
      await revokeOneTapBinding(sha256Hex(cookieValue));
      if (cookieName.startsWith(ONETAP_CTX_COOKIE_PREFIX)) {
        headers.append('Set-Cookie', clearCookie(cookieName, secureCookie, '/auth'));
      }
    }

    if (cachedIdToken && deps.config.AUTH_MODE === 'oidc' && deps.oidc) {
      await deps.oidc.endSession(cachedIdToken);
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
  });

  /**
   * Lightweight guest-safe browser session probe.
   * Always returns HTTP 200 with a boolean `authenticated` flag so popup-close
   * checks never generate console 401 noise when a visitor cancels sign-in.
   */
  app.get('/auth/session', async (c) => {
    c.header('Cache-Control', 'private, no-store');
    c.header('Vary', 'Cookie, Authorization');
    if (deps.config.AUTH_MODE === 'dev') {
      return c.json({ authenticated: true, authMode: deps.config.AUTH_MODE }, 200);
    }
    const rawSession = readBrowserSessionToken(parseCookies(c.req.header('cookie')));
    const authenticated = rawSession
      ? await hasActiveBrowserSessionToken(deps.store, rawSession, {
          authMode: deps.config.AUTH_MODE,
          cache: deps.cache,
        })
      : false;
    return c.json({ authenticated, authMode: deps.config.AUTH_MODE }, 200);
  });

  app.get('/auth/me', authMiddleware, async (c) => {
    const auth = getAuthContext(c);
    const workspaces = await deps.store.listUserWorkspaces(auth.userId);
    return c.json({
      authenticated: true,
      authMode: auth.authMode,
      authMethod: auth.authMethod,
      user: {
        id: auth.userId,
        appUserId: auth.appUserId ?? null,
        email: auth.email ?? null,
        displayName: auth.displayName ?? 'User',
      },
      activeWorkspaceId: auth.workspaceId,
      role: auth.role,
      scopes: [...auth.scopes],
      workspaces,
    });
  });

  // -------------------------------------------------------------------------
  // Same-Origin Google One Tap & Upgrade Handoff (OIDC + configured One Tap S2S)
  // -------------------------------------------------------------------------

  if (deps.config.AUTH_MODE === 'oidc' && deps.amrIdentity?.isOneTapConfigured()) {
    const amrIdentity = deps.amrIdentity;
    const expectedOrigin = new URL(deps.config.APP_PUBLIC_ORIGIN).origin;
    const explicitChallengeKey = (bindingHash: string) => `om:onetap:explicit:${bindingHash}`;

    app.post('/auth/one-tap/cancel', async (c) => {
      c.header('Cache-Control', 'no-store');
      if (c.req.header('origin') !== expectedOrigin) return c.json({ code: 'ORIGIN_NOT_ALLOWED' }, 403);
      const challengeId = sanitizeOptionalShortString(c.req.header('x-one-tap-challenge'), 256);
      if (!challengeId || !deps.cache) return c.body(null, 204);
      const cookieName = oneTapChallengeCookieName(challengeId);
      const value = parseCookies(c.req.header('cookie'))[cookieName];
      if (value && await deps.cache.get(explicitChallengeKey(sha256Hex(value)))) {
        await revokeOneTapBinding(sha256Hex(value));
        await deps.cache.del(explicitChallengeKey(sha256Hex(value)));
        c.header('Set-Cookie', clearCookie(cookieName, secureCookie, '/auth'));
      }
      return c.body(null, 204);
    });

    app.post('/auth/one-tap/finish', async (c) => {
      c.header('Cache-Control', 'no-store');
      if (c.req.header('origin') !== expectedOrigin) return c.json({ code: 'ORIGIN_NOT_ALLOWED' }, 403);
      const challengeId = sanitizeOptionalShortString(c.req.header('x-one-tap-challenge'), 256);
      const cookies = parseCookies(c.req.header('cookie'));
      const token = readBrowserSessionToken(cookies);
      if (!challengeId || !token || !deps.cache) return c.body(null, 204);
      const cookieName = oneTapChallengeCookieName(challengeId);
      const value = cookies[cookieName];
      if (value) {
        const hash = sha256Hex(value);
        const binding = await deps.cache.get(oneTapSessionBindingCacheKey(sha256Hex(token)));
        if (binding && JSON.parse(binding).bindingHash === hash && !await isOneTapBindingRevoked(hash)) {
          await deps.cache.del(explicitChallengeKey(hash));
          c.header('Set-Cookie', clearCookie(cookieName, secureCookie, '/auth'));
        }
      }
      return c.body(null, 204);
    });

    app.post('/auth/one-tap/challenge', async (c) => {
      c.header('Cache-Control', 'no-store');
      c.header('Pragma', 'no-cache');

      if (!verifyCsrfOrigin(c.req.raw, deps.config.APP_PUBLIC_ORIGIN)) {
        return c.json(
          {
            code: 'ORIGIN_NOT_ALLOWED',
            error: 'Origin check failed for One Tap challenge',
            message: 'Origin check failed for One Tap challenge',
          },
          403,
        );
      }

      let rawBody: Record<string, unknown> = {};
      const contentType = c.req.header('content-type') ?? '';
      if (contentType.includes('application/json')) {
        try {
          const parsed = await c.req.json();
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return c.json(
              { code: 'INVALID_ARGUMENT', error: 'Invalid JSON body', message: 'Invalid JSON body' },
              400,
            );
          }
          rawBody = parsed as Record<string, unknown>;
        } catch {
          return c.json(
            { code: 'INVALID_ARGUMENT', error: 'Invalid JSON body', message: 'Invalid JSON body' },
            400,
          );
        }
      }

      let attemptId: string;
      if (rawBody.attemptId === undefined) {
        attemptId = randomUUID();
      } else {
        const sanitized = sanitizeOptionalShortString(rawBody.attemptId, 128);
        if (!sanitized) {
          return c.json(
            {
              code: 'INVALID_ARGUMENT',
              error: 'attemptId must be a non-empty string up to 128 characters',
              message: 'attemptId must be a non-empty string up to 128 characters',
            },
            400,
          );
        }
        attemptId = sanitized;
      }

      const explicit = rawBody.explicit === true && embeddedAuthConfigured(deps.config) && Boolean(deps.cache);
      const embeddedCookie = parseCookies(c.req.header('cookie'))[EMBEDDED_AUTH_COOKIE];
      if (embeddedAuthConfigured(deps.config) && embeddedCookie && !explicit) {
        return c.json({ code: 'CHALLENGE_INVALID', message: 'An explicit sign-in is already in progress.' }, 409);
      }

      // Issue an isolated per-challenge binding cookie (Path=/auth) so concurrent cookieless tabs
      // never overwrite each other's challenge bindings, while /auth/logout can revoke all active bindings.
      const ctxToken = randomBase64Url(32);
      const browserBindingHash = sha256Hex(ctxToken);

      try {
        const challenge = await amrIdentity.requestOneTapChallenge({
          expectedOrigin,
          surface: 'motion_web',
          attemptId,
          browserBindingHash,
        });

        if (explicit) await deps.cache!.set(explicitChallengeKey(browserBindingHash), '1', ONETAP_CTX_TTL_SEC);
        const cookieName = oneTapChallengeCookieName(challenge.challengeId);
        const headers = new Headers({
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          pragma: 'no-cache',
        });
        headers.append(
          'Set-Cookie',
          serializeCookie(cookieName, ctxToken, {
            httpOnly: true,
            secure: secureCookie,
            sameSite: 'Lax',
            path: '/auth',
            maxAgeSec: ONETAP_CTX_TTL_SEC,
          }),
        );
        return new Response(
          JSON.stringify({
            challengeId: challenge.challengeId,
            nonce: challenge.nonce,
            clientId: challenge.clientId,
            expiresAt: challenge.expiresAt,
          }),
          { status: 200, headers },
        );
      } catch (error) {
        if (isAmrOneTapError(error)) {
          return c.json(error.toJSON(), error.status);
        }
        if (isCloudError(error)) {
          return c.json(error.toJSON(), error.status as 400 | 401 | 403 | 409 | 500 | 503);
        }
        throw error;
      }
    });

    app.post('/auth/one-tap', async (c) => {
      c.header('Cache-Control', 'no-store');
      c.header('Pragma', 'no-cache');

      if (!verifyCsrfOrigin(c.req.raw, deps.config.APP_PUBLIC_ORIGIN)) {
        return c.json(
          {
            code: 'ORIGIN_NOT_ALLOWED',
            error: 'Origin check failed for One Tap login',
            message: 'Origin check failed for One Tap login',
          },
          403,
        );
      }

      let rawBody: Record<string, unknown>;
      try {
        const parsed = await c.req.json();
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return c.json(
            { code: 'INVALID_ARGUMENT', error: 'Invalid JSON body', message: 'Invalid JSON body' },
            400,
          );
        }
        rawBody = parsed as Record<string, unknown>;
      } catch {
        return c.json(
          { code: 'INVALID_ARGUMENT', error: 'Invalid JSON body', message: 'Invalid JSON body' },
          400,
        );
      }

      const challengeId = sanitizeOptionalShortString(rawBody.challengeId, 256);
      const idToken = sanitizeOptionalShortString(rawBody.idToken, 16_384);
      if (!challengeId || !idToken) {
        return c.json(
          {
            code: 'INVALID_ARGUMENT',
            error: 'challengeId and idToken are required',
            message: 'challengeId and idToken are required',
          },
          400,
        );
      }

      const cookies = parseCookies(c.req.header('cookie'));
      const challengeCookieName = oneTapChallengeCookieName(challengeId);
      const perChallengeToken = cookies[challengeCookieName];
      const legacyToken = cookies[ONETAP_CTX_COOKIE_NAME];
      const ctxToken = perChallengeToken || legacyToken;
      const matchedCookieName = perChallengeToken ? challengeCookieName : ONETAP_CTX_COOKIE_NAME;
      const matchedCookiePath = perChallengeToken ? '/auth' : '/auth/one-tap';
      if (!ctxToken || !ctxToken.trim()) {
        c.header('Set-Cookie', clearCookie(challengeCookieName, secureCookie, '/auth'));
        return c.json(
          {
            code: 'CHALLENGE_INVALID',
            error: 'Missing One Tap browser challenge binding cookie',
            message: 'Missing One Tap browser challenge binding cookie',
          },
          400,
        );
      }

      const exchangeStartedEpoch = nextBarrierEpoch();
      const browserBindingHash = sha256Hex(ctxToken);
      const explicit = Boolean(await deps.cache?.get(explicitChallengeKey(browserBindingHash)));
      if (embeddedAuthConfigured(deps.config) && cookies[EMBEDDED_AUTH_COOKIE] && !explicit) {
        c.header('Set-Cookie', clearCookie(matchedCookieName, secureCookie, matchedCookiePath));
        return c.json({ code: 'CHALLENGE_INVALID', message: 'An explicit sign-in is already in progress.' }, 409);
      }
      if (await isOneTapBindingRevoked(browserBindingHash)) {
        c.header('Set-Cookie', clearCookie(matchedCookieName, secureCookie, matchedCookiePath));
        return c.json(
          {
            code: 'CHALLENGE_INVALID',
            error: 'One Tap sign-in was canceled after logout.',
            message: 'One Tap sign-in was canceled after logout.',
          },
          409,
        );
      }

      const dntSuppressed = c.req.header('dnt') === '1' || c.req.header('sec-gpc') === '1';
      const baseAttribution = sanitizeOneTapAttribution(rawBody.attribution);
      const explicitDeviceIdConsent =
        baseAttribution?.odDeviceIdConsent === false || rawBody.odDeviceIdConsent === false
          ? false
          : typeof baseAttribution?.odDeviceIdConsent === 'boolean'
            ? baseAttribution.odDeviceIdConsent
            : typeof rawBody.odDeviceIdConsent === 'boolean'
              ? rawBody.odDeviceIdConsent
              : undefined;
      const effectiveDeviceIdConsent =
        explicitDeviceIdConsent === false
          ? false
          : dntSuppressed
            ? (explicitDeviceIdConsent !== undefined ? false : undefined)
            : explicitDeviceIdConsent;
      const deviceIdSuppressed = dntSuppressed || explicitDeviceIdConsent === false;
      if (baseAttribution) {
        const mutableBase = baseAttribution as Record<string, unknown>;
        if (deviceIdSuppressed) {
          delete mutableBase.deviceId;
        }
        if (dntSuppressed) {
          delete mutableBase.utmSource;
          delete mutableBase.utmMedium;
          delete mutableBase.utmCampaign;
          delete mutableBase.utmContent;
          delete mutableBase.utmTerm;
          delete mutableBase.refShareId;
          delete mutableBase.refWorkId;
          delete mutableBase.firstTouch;
          delete mutableBase.lastTouch;
        }
        if (effectiveDeviceIdConsent !== undefined) {
          mutableBase.odDeviceIdConsent = effectiveDeviceIdConsent;
        }
      }
      const referralCode = dntSuppressed
        ? undefined
        : sanitizeV2EntityId(typeof rawBody.referralCode === 'string' ? rawBody.referralCode : undefined);
      const v2DeviceId = deviceIdSuppressed
        ? undefined
        : (baseAttribution?.deviceId ??
          sanitizeBrowserDeviceId(rawBody.deviceId) ??
          sanitizeBrowserDeviceId(c.req.header(V2_HEADER_NAMES.deviceId)) ??
          sanitizeBrowserDeviceId(cookies[V2_COOKIE_NAMES.deviceId]));
      const explicitV2HookId =
        baseAttribution?.hookId ??
        sanitizeHookId(typeof rawBody.hookId === 'string' ? rawBody.hookId : undefined) ??
        sanitizeHookId(c.req.header(V2_HEADER_NAMES.hookId));
      const v2HookId = explicitV2HookId ?? 'onetap_prompt';
      const explicitV2EntryId =
        baseAttribution?.entryId ??
        sanitizeEntryId(typeof rawBody.entryId === 'string' ? rawBody.entryId : undefined) ??
        sanitizeEntryId(c.req.header(V2_HEADER_NAMES.entryId));
      // AMR's v2 signin_finished validator strictly requires `entry_id` whenever `hook_id` is sent.
      const v2EntryId = explicitV2EntryId ?? (v2HookId ? randomUUID() : undefined);
      const v2AttemptId =
        sanitizeV2EntityId(typeof rawBody.attemptId === 'string' ? rawBody.attemptId : undefined) ??
        sanitizeV2EntityId(c.req.header(V2_HEADER_NAMES.attemptId));
      const v2Studio = c.req.header(V2_HEADER_NAMES.studio)
        ? normalizeStudio(c.req.header(V2_HEADER_NAMES.studio))
        : undefined;
      const v2WorkType = c.req.header(V2_HEADER_NAMES.workType)
        ? normalizeWorkType(c.req.header(V2_HEADER_NAMES.workType))
        : undefined;
      const v2TestRunId =
        sanitizeV2Uuid(c.req.header(V2_HEADER_NAMES.testRunId)) ??
        sanitizeV2Uuid(cookies[V2_COOKIE_NAMES.testRunId]);
      const v2TraceId =
        sanitizeV2EntityId(c.req.header(V2_HEADER_NAMES.traceId)) ??
        sanitizeV2EntityId(c.req.header('x-request-id'));
      const rawFirstTouch = !dntSuppressed ? sanitizeTouchAttributionRecord(rawBody.firstTouch) : undefined;
      const rawLastTouch = !dntSuppressed ? sanitizeTouchAttributionRecord(rawBody.lastTouch) : undefined;
      const firstTouch = dntSuppressed
        ? undefined
        : (baseAttribution?.firstTouch ??
          rawFirstTouch ??
          parseJsonCookieRecord(cookies[V2_COOKIE_NAMES.firstTouch]));
      const lastTouch = dntSuppressed
        ? undefined
        : (baseAttribution?.lastTouch ??
          rawLastTouch ??
          parseJsonCookieRecord(cookies[V2_COOKIE_NAMES.lastTouch]));

      const enrichedAttribution: AmrOneTapAttribution = {
        ...(baseAttribution ?? {}),
        ...(v2DeviceId ? { deviceId: v2DeviceId } : {}),
        ...(effectiveDeviceIdConsent !== undefined ? { odDeviceIdConsent: effectiveDeviceIdConsent } : {}),
        ...(explicitV2HookId ? { hookId: explicitV2HookId } : {}),
        ...(explicitV2EntryId ? { entryId: explicitV2EntryId } : {}),
        ...(firstTouch ? { firstTouch } : {}),
        ...(lastTouch ? { lastTouch } : {}),
      };
      const attribution = Object.keys(enrichedAttribution).length > 0 ? enrichedAttribution : undefined;
      const v2Headers: Record<string, string> = {
        [V2_HEADER_NAMES.surface]: 'cloud_web',
        ...(v2DeviceId ? { [V2_HEADER_NAMES.deviceId]: v2DeviceId } : {}),
        ...(v2HookId ? { [V2_HEADER_NAMES.hookId]: v2HookId } : {}),
        ...(v2EntryId ? { [V2_HEADER_NAMES.entryId]: v2EntryId } : {}),
        ...(v2AttemptId ? { [V2_HEADER_NAMES.attemptId]: v2AttemptId } : {}),
        ...(v2Studio ? { [V2_HEADER_NAMES.studio]: v2Studio } : {}),
        ...(v2WorkType ? { [V2_HEADER_NAMES.workType]: v2WorkType } : {}),
        ...(v2TestRunId ? { [V2_HEADER_NAMES.testRunId]: v2TestRunId } : {}),
        ...(v2TraceId ? { [V2_HEADER_NAMES.traceId]: v2TraceId } : {}),
      };

      try {
        const exchanged = await amrIdentity.exchangeOneTapCredential({
          challengeId,
          idToken,
          expectedOrigin,
          surface: 'motion_web',
          browserBindingHash,
          attribution,
          ...(referralCode ? { referralCode } : {}),
          v2Headers,
        });

        const pilotIdentity = await amrPilotAuth?.resolveIdentity(exchanged.authUserId);
        if (pilotIdentity && !deps.cache) throw new CloudError('AUTH_UNAVAILABLE', 'Unable to save your AMR session.', { status: 503 });
        const { membership } = await amrIdentity.resolveAndProjectLogin(deps.store, {
          authUserId: exchanged.authUserId,
          email: exchanged.email,
          displayName: exchanged.name || exchanged.email || 'User',
          avatarUrl: exchanged.image,
        });

        // Re-check logout revocation barriers right before creating om_session so a slow in-flight
        // exchange can never resurrect a session after another tab completed /auth/logout.
        const bindingRevokedDuringExchange = await isOneTapBindingRevoked(browserBindingHash);
        const userLoggedOutDuringExchange = await hasUserLoggedOutSince(
          membership.user.id,
          exchangeStartedEpoch,
        );
        if (bindingRevokedDuringExchange || userLoggedOutDuringExchange) {
          c.header('Set-Cookie', clearCookie(matchedCookieName, secureCookie, matchedCookiePath));
          return c.json(
            {
              code: 'CHALLENGE_INVALID',
              error: 'One Tap sign-in was canceled because you signed out in another tab.',
              message: 'One Tap sign-in was canceled because you signed out in another tab.',
            },
            409,
          );
        }

        await cancelPendingSilentSignIns(cookies);
        const session = await createBrowserSession(deps.store, {
          userId: membership.user.id,
          workspaceId: membership.workspace.id,
          ttlSec: DEFAULT_SESSION_TTL_SEC,
        });

        if (pilotIdentity) {
          try {
            await deps.cache!.set(amrPilotSessionCacheKey(session.tokenHash), JSON.stringify(pilotIdentity), DEFAULT_SESSION_TTL_SEC);
          } catch {
            await revokeBrowserSession(deps.store, { sessionId: session.sessionId });
            throw new CloudError('AUTH_UNAVAILABLE', 'Unable to save your AMR session.', { status: 503 });
          }
        }

        // Close the TOCTOU window across both DB session commit AND Redis sessionProof save:
        // check after commit, persist sessionProof, then run a final logout barrier check
        // right before returning Set-Cookie.
        const bindingRevokedAfterCommit = await isOneTapBindingRevoked(browserBindingHash);
        const userLoggedOutAfterCommit = await hasUserLoggedOutSince(
          membership.user.id,
          exchangeStartedEpoch,
        );
        if (bindingRevokedAfterCommit || userLoggedOutAfterCommit) {
          await revokeBrowserSession(deps.store, { rawToken: session.token }, deps.cache).catch(() => {});
          c.header('Set-Cookie', clearCookie(matchedCookieName, secureCookie, matchedCookiePath));
          return c.json(
            {
              code: 'CHALLENGE_INVALID',
              error: 'One Tap sign-in was canceled because you signed out in another tab.',
              message: 'One Tap sign-in was canceled because you signed out in another tab.',
            },
            409,
          );
        }

        if (deps.cache) {
          await deps.cache.set(
            oneTapSessionBindingCacheKey(session.tokenHash),
            JSON.stringify({
              bindingHash: browserBindingHash,
              userId: membership.user.id,
              startedEpoch: exchangeStartedEpoch,
            }),
            DEFAULT_SESSION_TTL_SEC,
          );
        }

        const sessionProofTtlSec = resolveSessionProofTtlSec(exchanged.sessionProofExpiresAt);
        if (exchanged.sessionProof && sessionProofTtlSec > 0) {
          await saveSessionProof(session.tokenHash, exchanged.sessionProof, sessionProofTtlSec);
          const bindingRevokedAfterProof = await isOneTapBindingRevoked(browserBindingHash);
          const userLoggedOutAfterProof = await hasUserLoggedOutSince(
            membership.user.id,
            exchangeStartedEpoch,
          );
          if (bindingRevokedAfterProof || userLoggedOutAfterProof) {
            await deleteSessionProof(session.tokenHash).catch(() => {});
            await revokeBrowserSession(deps.store, { rawToken: session.token }, deps.cache).catch(() => {});
            c.header('Set-Cookie', clearCookie(matchedCookieName, secureCookie, matchedCookiePath));
            return c.json(
              {
                code: 'CHALLENGE_INVALID',
                error: 'One Tap sign-in was canceled because you signed out in another tab.',
                message: 'One Tap sign-in was canceled because you signed out in another tab.',
              },
              409,
            );
          }
        }

        const headers = new Headers({
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          pragma: 'no-cache',
        });
        rotateSignInIntent(headers, cookies);
        headers.append(
          'Set-Cookie',
          serializeCookie(SESSION_COOKIE_NAME, session.token, {
            httpOnly: true,
            secure: secureCookie,
            sameSite: 'Lax',
            path: '/',
            maxAgeSec: DEFAULT_SESSION_TTL_SEC,
          }),
        );
        if (explicit) {
          try {
            await revokeEmbeddedAttempt(deps.cache, cookies);
            // The original challenge may be near expiry. Keep the binding through account
            // confirmation so a cancellation after the response still invalidates the session.
            await deps.cache!.set(explicitChallengeKey(browserBindingHash), '1', ONETAP_CTX_TTL_SEC);
            if (await isOneTapBindingRevoked(browserBindingHash)) {
              await revokeBrowserSession(deps.store, { sessionId: session.sessionId });
              return c.json({ code: 'CHALLENGE_INVALID', message: 'Sign-in was canceled.' }, 409);
            }
            headers.append('Set-Cookie', serializeCookie(matchedCookieName, ctxToken, {
              httpOnly: true, secure: secureCookie, sameSite: 'Lax', path: matchedCookiePath, maxAgeSec: ONETAP_CTX_TTL_SEC,
            }));
            headers.append('Set-Cookie', clearCookie(EMBEDDED_AUTH_COOKIE, secureCookie, '/auth'));
          } catch {
            await revokeBrowserSession(deps.store, { sessionId: session.sessionId });
            throw new CloudError('AUTH_UNAVAILABLE', 'Unable to save your AMR session.', { status: 503 });
          }
        } else {
          headers.append('Set-Cookie', clearCookie(matchedCookieName, secureCookie, matchedCookiePath));
        }

        return new Response(
          JSON.stringify({
            authenticated: true,
            user: {
              id: membership.user.id,
              appUserId: exchanged.appUserId,
              email: membership.user.email,
              displayName: membership.user.displayName,
            },
            activeWorkspaceId: membership.workspace.id,
            isNewUser: exchanged.isNewUser,
            planTier: exchanged.planTier,
          }),
          { status: 200, headers },
        );
      } catch (error) {
        if (isAmrOneTapError(error)) {
          return c.json(error.toJSON(), error.status);
        }
        if (isCloudError(error)) {
          return c.json(error.toJSON(), error.status as 400 | 401 | 403 | 409 | 500 | 503);
        }
        throw error;
      }
    });

    app.get('/auth/upgrade-handoff', async (c) => {
      c.header('Cache-Control', 'no-store');
      c.header('Pragma', 'no-cache');

      // Non-session Bearer/PAT credentials must never mint browser upgrade handoff tickets.
      if (c.req.header('authorization')) {
        return c.json(
          {
            code: 'FORBIDDEN',
            error: 'Upgrade handoff requires an interactive browser cookie session.',
          },
          403,
        );
      }

      const prefersHtml = prefersHtmlResponse(c.req.header('accept'));
      const attributionParams = extractUpgradeAttributionParams(c.req.url);
      const targetPath = resolveSafeUpgradeTargetPath(c.req.query('targetPath'), attributionParams);
      const parsedReqUrl = new URL(c.req.url);
      const expectedAppUserIdParam = c.req.query('expectedAppUserId')?.trim() || null;
      const expectedSessionParam = c.req.query('expectedSession')?.trim() || null;
      const expectedWorkspaceParam =
        c.req.query('expectedExternalWorkspaceId')?.trim() ||
        c.req.query('expectedWorkspaceId')?.trim() ||
        null;
      const rechargeTarget = isRechargeTargetPath(targetPath);
      const requireAuth =
        rechargeTarget ||
        c.req.query('requireAuth') === '1' ||
        Boolean(expectedAppUserIdParam) ||
        Boolean(expectedSessionParam) ||
        Boolean(expectedWorkspaceParam);
      const consoleTarget = !isPublicPricingTargetPath(targetPath);
      let externalWorkspaceId: string | null = null;

      const cookies = parseCookies(c.req.header('cookie'));
      const rawSession = readBrowserSessionToken(cookies);
      const isUnavailableView = c.req.query('unavailable') === '1';
      const isReauthReturn = c.req.query('reauth') === '1';
      const requestsFreshSignIn = c.req.query('prompt') === 'login';
      const cancelledFreshSignIn = requestsFreshSignIn && c.req.query('auth_cancelled') === '1';
      const signUpgradeSessionBinding = (sessionToken: string): string =>
        createHmac('sha256', trackingAttestationSecret)
          .update(`upgrade-retry:${sha256Hex(sessionToken)}`)
          .digest('base64url')
          .slice(0, 32);
      const buildBoundRetryPath = (
        boundAppUserId?: string | null,
        options?: { unavailable?: boolean },
      ): string => {
        const retryUrl = new URL(parsedReqUrl.toString());
        retryUrl.searchParams.set('requireAuth', '1');
        const effectiveSessionSig =
          expectedSessionParam || (rawSession ? signUpgradeSessionBinding(rawSession) : null);
        if (effectiveSessionSig) {
          retryUrl.searchParams.set('expectedSession', effectiveSessionSig);
        }
        const effectiveExpected = boundAppUserId?.trim() || expectedAppUserIdParam;
        if (effectiveExpected) {
          retryUrl.searchParams.set('expectedAppUserId', effectiveExpected);
        }
        const workspaceExpectation = expectedWorkspaceParam || externalWorkspaceId;
        if (consoleTarget && workspaceExpectation) {
          retryUrl.searchParams.set('expectedExternalWorkspaceId', workspaceExpectation);
        }
        if (options?.unavailable) {
          retryUrl.searchParams.set('unavailable', '1');
        } else {
          retryUrl.searchParams.delete('unavailable');
        }
        return `${retryUrl.pathname}${retryUrl.search}`;
      };
      const buildReauthReturnToPath = (options?: { markReauth?: boolean }): string => {
        const reauthUrl = new URL(parsedReqUrl.toString());
        reauthUrl.searchParams.set('requireAuth', '1');
        reauthUrl.searchParams.delete('expectedSession');
        reauthUrl.searchParams.delete('expectedAppUserId');
        reauthUrl.searchParams.delete('unavailable');
        reauthUrl.searchParams.delete('expectedExternalWorkspaceId');
        if (requestsFreshSignIn) reauthUrl.searchParams.delete('auth_cancelled');
        if (options?.markReauth) {
          reauthUrl.searchParams.set('reauth', '1');
        } else {
          reauthUrl.searchParams.delete('reauth');
        }
        return `${reauthUrl.pathname}${reauthUrl.search}`;
      };
      const buildLoginHref = (options?: { promptLogin?: boolean; switchAccount?: boolean; markReauth?: boolean }): string => {
        const params = new URLSearchParams();
        if (options?.switchAccount) {
          params.set('switch', '1');
        } else if (options?.promptLogin) {
          params.set('prompt', 'login');
        }
        // A new sign-in can restore the default workspace rather than the
        // original selection. Do not automatically resume a financial intent
        // after that transition (including explicit account switches).
        const reopenSubscription = consoleTarget && (options?.switchAccount || expectedWorkspaceParam || externalWorkspaceId);
        params.set('returnTo', reopenSubscription
          ? '/settings/subscription'
          : buildReauthReturnToPath({ markReauth: options?.markReauth }));
        return `/auth/login?${params.toString()}`;
      };
      const authRequiredResponse = (code: 'UNAUTHORIZED' | 'REAUTH_REQUIRED', errorMessage: string, options?: { promptLogin?: boolean; markReauth?: boolean }) => {
        const loginHref = buildLoginHref({
          promptLogin: options?.promptLogin || requestsFreshSignIn,
          markReauth: options?.markReauth,
        });
        if (prefersHtml) {
          const mustReopenSubscription = consoleTarget && Boolean(expectedWorkspaceParam || externalWorkspaceId);
          if (deps.oidc && !mustReopenSubscription && !cancelledFreshSignIn && !(options?.markReauth && isReauthReturn)) {
            return c.redirect(loginHref, 302);
          }
          return htmlNoticeResponse(
            401,
            renderUpgradeHandoffNoticeHtml({
              title: 'Sign in to OpenDesign',
              heading: 'Sign in required to continue',
              message: mustReopenSubscription
                ? `${errorMessage} After signing in, select the intended workspace and reopen subscription management.`
                : errorMessage,
              primaryHref: loginHref,
              primaryLabel: 'Sign in',
              secondaryHref: '/',
              secondaryLabel: 'Back to Studio',
            }),
          );
        }
        return c.json(
          {
            code,
            error: errorMessage,
            ...(code === 'REAUTH_REQUIRED' ? { loginUrl: loginHref } : {}),
          },
          401,
        );
      };
      const forbiddenResponse = (errorMessage: string) => {
        if (prefersHtml) {
          return htmlNoticeResponse(
            403,
            renderUpgradeHandoffNoticeHtml({
              title: 'OpenDesign Account Verification Required',
              heading: 'Account session is no longer active',
              message: errorMessage,
              primaryHref: buildLoginHref({ switchAccount: true }),
              primaryLabel: 'Sign in again',
              secondaryHref: '/',
              secondaryLabel: 'Back to Studio',
            }),
          );
        }
        return c.json({ code: 'FORBIDDEN', error: errorMessage }, 403);
      };
      const accountMismatchResponse = (errorMessage: string) => {
        if (prefersHtml) {
          return htmlNoticeResponse(
            409,
            renderUpgradeHandoffNoticeHtml({
              title: 'OpenDesign Account Changed',
              heading: 'Signed-in account changed',
              message: errorMessage,
              primaryHref: '/',
              primaryLabel: 'Back to Studio',
              secondaryHref: buildLoginHref({ switchAccount: true }),
              secondaryLabel: 'Switch account',
            }),
          );
        }
        return c.json({ code: 'ACCOUNT_MISMATCH', error: errorMessage }, 409);
      };
      const unavailableResponse = (boundAppUserId?: string | null) => {
        // Before displaying a 503 page on an unbound URL, navigate the browser via same-origin
        // 303 to the session-bound URL so reloading the 503 page FOREVER preserves requireAuth +
        // expectedSession in the URL itself (never relying on an expiring cookie).
        if (!expectedSessionParam && rawSession) {
          const boundUnavailablePath = buildBoundRetryPath(boundAppUserId, { unavailable: true });
          return c.redirect(boundUnavailablePath, 303);
        }
        const boundRetryPath = buildBoundRetryPath(boundAppUserId, { unavailable: false });
        return htmlNoticeResponse(503, renderUpgradeHandoffUnavailableHtml(boundRetryPath));
      };

      if (cancelledFreshSignIn) {
        return authRequiredResponse(
          'UNAUTHORIZED',
          'Sign-in was cancelled. Please sign in again before upgrading.',
        );
      }
      if (!rawSession) {
        // Bound retries/reloads (requireAuth=1, expectedSession, or expectedAppUserId)
        // MUST NEVER fall back to unbound guest Pricing when the session cookie disappears.
        if (requireAuth) {
          return authRequiredResponse(
            'UNAUTHORIZED',
            'Your session is no longer present. Please sign in again before upgrading.',
          );
        }
        // Only genuine guests (no om_session cookie and not a bound retry) requesting public
        // Pricing paths via same-origin /auth/upgrade-handoff are safely forwarded to Pricing.
        const guestPricingUrl = resolveGuestPricingRedirectUrl(targetPath, deps.config);
        if (guestPricingUrl) {
          return c.redirect(guestPricingUrl, 302);
        }
        return authRequiredResponse(
          'UNAUTHORIZED',
          'Authentication is required for this upgrade handoff target.',
        );
      }

      // Enforce cryptographic binding to the originating session BEFORE touching DB/AMR so a
      // pre-enrichment 503 reload or retry can NEVER switch billing to a different Motion account.
      if (
        expectedSessionParam &&
        !timingSafeStringEqual(expectedSessionParam, signUpgradeSessionBinding(rawSession))
      ) {
        return accountMismatchResponse(
          'Your signed-in session changed before retrying upgrade. Please reopen Pricing from the active account.',
        );
      }

      // Render the bound 503 page directly on the post-303 URL without re-hitting a down DB/AMR;
      // clicking Retry strips unavailable=1 while keeping requireAuth + expectedSession.
      if (isUnavailableView && expectedSessionParam) {
        return unavailableResponse(expectedAppUserIdParam);
      }

      let authUserId: string | null = null;
      let appUserId: string | null = null;
      let sessionExternalWorkspaceId: string | null = null;

      try {
        const resolved = await resolveBrowserSession(deps.store, rawSession, {
          authMode: deps.config.AUTH_MODE,
          cache: deps.cache,
        });
        if (!resolved) {
          // A presented om_session cookie that is expired or revoked MUST fail closed
          // instead of falling through to unbound guest Pricing where a different AMR
          // browser account could be billed.
          return authRequiredResponse(
            'UNAUTHORIZED',
            'Your session has expired. Please sign in again before upgrading.',
          );
        }
        sessionExternalWorkspaceId = resolved.auth.externalWorkspaceId ?? null;
        externalWorkspaceId = sessionExternalWorkspaceId;
        const enriched = await amrIdentity.verifyAndEnrichAuthContext(deps.store, resolved.auth);
        authUserId = enriched.authUserId ?? null;
        appUserId = enriched.appUserId ?? null;
        externalWorkspaceId = enriched.externalWorkspaceId ?? null;
        if (expectedAppUserIdParam && appUserId !== expectedAppUserIdParam) {
          return accountMismatchResponse(
            'Your signed-in account changed before retrying upgrade. Please reopen Pricing from the active account.',
          );
        }
      } catch (error) {
        // NEVER downgrade a session-bearing upgrade request to unbound guest Pricing on
        // upstream 401/403 or on any DB/Redis/503 error.
        if (isCloudError(error) && (error.status === 401 || error.status === 403)) {
          if (error.status === 403) {
            return forbiddenResponse('Your session is no longer active. Please sign in again before upgrading.');
          }
          return authRequiredResponse(
            'UNAUTHORIZED',
            'Your session is no longer active. Please sign in again before upgrading.',
          );
        }
        return unavailableResponse(appUserId);
      }

      if (
        consoleTarget &&
        ((expectedWorkspaceParam && externalWorkspaceId !== expectedWorkspaceParam) ||
          (sessionExternalWorkspaceId && externalWorkspaceId !== sessionExternalWorkspaceId))
      ) {
        const message = 'Your active workspace changed before opening billing. Please reopen subscription management from the intended workspace.';
        return prefersHtml
          ? htmlNoticeResponse(409, renderUpgradeHandoffNoticeHtml({
              title: 'Workspace Changed',
              heading: 'Active workspace changed',
              message,
              primaryHref: '/',
              primaryLabel: 'Back to Studio',
            }))
          : c.json({ code: 'WORKSPACE_MISMATCH', error: message }, 409);
      }
      if (!authUserId || !appUserId) {
        return authRequiredResponse(
          'REAUTH_REQUIRED',
          'Your current session needs a fresh sign-in before opening billing so we can verify your OpenDesign account.',
          { promptLogin: true, markReauth: true },
        );
      }

      let sessionProof: string | null = null;
      try {
        sessionProof = await readSessionProof(sha256Hex(rawSession));
      } catch {
        return unavailableResponse(appUserId);
      }

      if (!sessionProof) {
        // Terminal for this session: legacy sessions created before this rollout or OIDC logins
        // without motion_session_proof cannot recover by retrying the same session cookie.
        return authRequiredResponse(
          'REAUTH_REQUIRED',
          'Your current session needs a fresh sign-in before opening billing so we can verify your OpenDesign account.',
          { promptLogin: true, markReauth: true },
        );
      }

      if (consoleTarget && !externalWorkspaceId) {
        return unavailableResponse(appUserId);
      }

      // AMR Dashboard selects workspaces by its own ID, not our local UUID.
      // Only the verified session may supply that ID; client query parameters
      // are an expectation for detecting a changed workspace, never authority.
      const ticketTarget = new URL(targetPath, 'https://example.invalid');
      if (consoleTarget && externalWorkspaceId) {
        ticketTarget.searchParams.set('workspaceId', externalWorkspaceId);
      }
      try {
        const ticket = await amrIdentity.createOneTapHandoffTicket({
          authUserId,
          appUserId,
          sessionProof,
          targetPath: ticketTarget.pathname + ticketTarget.search,
        });
        if (isSafeOpenDesignHandoffUrl(ticket.handoffUrl, deps.config)) {
          return c.redirect(ticket.handoffUrl, 302);
        }
      } catch (error) {
        if (isAmrOneTapError(error)) {
          if (isTerminalSessionProofRejection(error)) {
            // Retrying with this session's proof can never succeed; drop it and ask for a fresh sign-in.
            await deleteSessionProof(sha256Hex(rawSession)).catch(() => {});
            return authRequiredResponse(
              'REAUTH_REQUIRED',
              'Your OpenDesign sign-in verification has expired. Please sign in again before opening billing.',
              { promptLogin: true, markReauth: true },
            );
          }
          if (error.code === 'ACCOUNT_BANNED' || error.code === 'ACCOUNT_FROZEN') {
            return forbiddenResponse('Your OpenDesign account is no longer active, so billing cannot be opened.');
          }
        }
        // Transient failures (network, timeouts, 5xx, unknown errors) keep the session-bound retry page and
        // never redirect to an unbound Pricing page where another AMR browser session could be billed.
      }

      return unavailableResponse(appUserId);
    });
  } else {
    // When handoff is not configured, keep public Pricing and development
    // links working, but do not open unbound billing for hosted OIDC users.
    app.get('/auth/upgrade-handoff', (c) => {
      c.header('Cache-Control', 'no-store');
      c.header('Pragma', 'no-cache');

      if (c.req.header('authorization')) {
        return c.json(
          {
            code: 'FORBIDDEN',
            error: 'Upgrade handoff requires an interactive browser cookie session.',
          },
          403,
        );
      }

      if (c.req.query('prompt') === 'login' && c.req.query('auth_cancelled') === '1') {
        return c.redirect('/?auth_cancelled=1', 302);
      }
      const attributionParams = extractUpgradeAttributionParams(c.req.url);
      const targetPath = resolveSafeUpgradeTargetPath(c.req.query('targetPath'), attributionParams);
      const requiresBinding =
        isRechargeTargetPath(targetPath) ||
        c.req.query('requireAuth') === '1' ||
        Boolean(c.req.query('expectedAppUserId')?.trim()) ||
        Boolean(c.req.query('expectedSession')?.trim()) ||
        Boolean(c.req.query('expectedExternalWorkspaceId')?.trim()) ||
        Boolean(c.req.query('expectedWorkspaceId')?.trim()) ||
        Boolean(readBrowserSessionToken(parseCookies(c.req.header('cookie'))));
      if (deps.config.AUTH_MODE === 'oidc' && (requiresBinding || !isPublicPricingTargetPath(targetPath))) {
        const message = 'Subscription management is unavailable because this environment cannot verify your billing account and workspace.';
        return prefersHtmlResponse(c.req.header('accept'))
          ? htmlNoticeResponse(503, renderUpgradeHandoffNoticeHtml({
              title: 'Subscription Management Unavailable',
              heading: 'Unable to verify billing handoff',
              message,
              primaryHref: '/',
              primaryLabel: 'Back to Studio',
            }))
          : c.json({ code: 'SERVICE_UNAVAILABLE', error: message }, 503);
      }
      const fallbackUrl = resolveFallbackUpgradeRedirectUrl(targetPath, deps.config);
      if (fallbackUrl) {
        return c.redirect(fallbackUrl, 302);
      }
      return c.json(
        {
          code: 'SERVICE_UNAVAILABLE',
          error: 'Upgrade handoff target is not configured.',
        },
        503,
      );
    });
  }

  mountDesktopHandoffRoutes(app, deps, { oidcProvenanceStore: desktopOidcProvenanceStore });

  // -------------------------------------------------------------------------
  // OAuth 2.1 Proxy Endpoints (DCR, PKCE Authorize, Token, Revoke)
  // -------------------------------------------------------------------------

  // Per-IP sliding window counter for DCR anti-abuse.
  const localDcrHits = new Map<string, { count: number; resetAt: number }>();

  const checkDcrRateLimit = async (rawIp: string): Promise<boolean> => {
    const ip = rawIp.trim() || 'unknown';
    const limit = oauthCfg.dcrRateLimitPerMin;
    if (deps.cache) {
      const bucket = Math.floor(Date.now() / 60_000);
      const key = `om:oauth:dcr:rl:${sha256Hex(ip)}:${bucket}`;
      const currentRaw = await deps.cache.get(key);
      const current = currentRaw ? Number.parseInt(currentRaw, 10) || 0 : 0;
      if (current >= limit) return false;
      await deps.cache.set(key, String(current + 1), 65);
      return true;
    }
    const now = Date.now();
    const entry = localDcrHits.get(ip);
    if (!entry || now >= entry.resetAt) {
      localDcrHits.set(ip, { count: 1, resetAt: now + 60_000 });
      return true;
    }
    if (entry.count >= limit) return false;
    entry.count += 1;
    return true;
  };

  app.post('/oauth/register', async (c) => {
    if (oauthCfg.mode !== 'proxy') {
      return c.json({ error: 'unsupported_operation', error_description: 'DCR is delegated to external IdP' }, 404);
    }
    const clientIp =
      (deps.config.TRUST_PROXY_HOPS > 0 ? c.req.header('x-forwarded-for')?.split(',')[0]?.trim() : undefined) ||
      c.req.header('x-real-ip')?.trim() ||
      'local';
    if (!(await checkDcrRateLimit(clientIp))) {
      c.header('Retry-After', '60');
      return c.json(
        { error: 'too_many_requests', error_description: 'Dynamic client registration rate limit exceeded' },
        429,
      );
    }
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: 'invalid_client_metadata', error_description: 'Invalid JSON body' }, 400);
    }
    try {
      const registered = await registerOAuthClient(deps.store, body, {
        blockedHttpsHosts: oauthCfg.blockedHttpsHosts,
      });
      oauthLog.info('oauth dcr client registered', {
        clientId: registered.client_id,
        clientName: registered.client_name,
        redirectHosts: describeRedirectHosts(registered.redirect_uris),
        unverifiedHttpsHosts: registered.redirect_uris
          .map(httpsRedirectHostname)
          .filter((host): host is string => host !== null && !isAllowedHttpsHost(host, oauthCfg.verifiedHttpsHosts)),
      });
      return c.json(registered, 201);
    } catch (error) {
      if (isCloudError(error)) {
        oauthLog.warn('oauth dcr registration rejected', {
          reason: error.message,
          redirectHosts: describeRedirectHosts(body.redirect_uris),
        });
        return c.json({ error: 'invalid_client_metadata', error_description: error.message }, 400);
      }
      throw error;
    }
  });

  app.get('/oauth/authorize', async (c) => {
    if (oauthCfg.mode !== 'proxy') {
      return c.json({ error: 'unsupported_operation', error_description: 'OAuth is delegated' }, 404);
    }

    let validated;
    try {
      validated = await validateAuthorizeRequest(deps.store, oauthCfg, {
        clientId: c.req.query('client_id'),
        redirectUri: c.req.query('redirect_uri'),
        responseType: c.req.query('response_type'),
        codeChallenge: c.req.query('code_challenge'),
        codeChallengeMethod: c.req.query('code_challenge_method'),
        scope: c.req.query('scope'),
        state: c.req.query('state'),
        resource: c.req.query('resource'),
      });
    } catch (error) {
      if (isCloudError(error)) {
        return c.json({ error: 'invalid_request', error_description: error.message }, 400);
      }
      throw error;
    }

    // Resolve browser user session (or dev tenant in AUTH_MODE=dev).
    const cookies = parseCookies(c.req.header('cookie'));
    const rawSession = readBrowserSessionToken(cookies);
    let userId: string | null = null;
    let workspaceId: string | null = null;
    let workspaceName = 'Workspace';
    let userEmail: string | null = null;
    let userDisplayName: string | null = null;
    let userAvatarUrl: string | null = null;

    if (rawSession) {
      try {
        const resolved = await resolveBrowserSession(deps.store, rawSession, {
          authMode: deps.config.AUTH_MODE,
          cache: deps.cache,
        });
        if (resolved) {
          const auth =
            deps.config.AUTH_MODE === 'oidc' && deps.amrIdentity
              ? await deps.amrIdentity.verifyAndEnrichAuthContext(deps.store, resolved.auth)
              : resolved.auth;
          userId = auth.userId;
          workspaceId = auth.workspaceId;
          userEmail = auth.email ?? null;
          userDisplayName = auth.displayName ?? null;
          userAvatarUrl = auth.avatarUrl ?? null;
          const ws = await deps.store.findWorkspaceById(workspaceId);
          if (ws) workspaceName = ws.name;
        }
      } catch (error) {
        if (isCloudError(error) && error.status === 503) {
          return c.json(error.toJSON(), 503);
        }
        // Inactive / revoked account -> force re-login.
        userId = null;
        workspaceId = null;
      }
    } else if (deps.config.AUTH_MODE === 'dev') {
      const dev = await deps.store.ensureDevTenant({
        workspaceId: deps.config.DEV_WORKSPACE_ID,
        userId: deps.config.DEV_USER_ID,
      });
      userId = dev.user.id;
      workspaceId = dev.workspace.id;
      workspaceName = dev.workspace.name;
      userEmail = dev.user.email;
      userDisplayName = dev.user.displayName;
      userAvatarUrl = dev.user.avatarUrl;
    }

    const currentPath = new URL(c.req.url).pathname + new URL(c.req.url).search;
    if (!userId || !workspaceId) {
      return c.redirect(`/auth/login?returnTo=${encodeURIComponent(currentPath)}`, 302);
    }

    const userWorkspaces = await deps.store.listUserWorkspaces(userId);

    // Bind consent submission to a single-use CSRF token stored in cache.
    const consentToken = randomBase64Url(24);
    if (deps.cache) {
      await deps.cache.set(
        `om:oauth:consent:${sha256Hex(consentToken)}`,
        JSON.stringify({ userId, workspaceId, clientId: validated.client.clientId }),
        OAUTH_CONSENT_TTL_SEC,
      );
    }

    const html = renderOAuthConsentHtml({
      productName: deps.config.APP_PRODUCT === 'opengame' ? 'OpenGame' : 'OpenMotion',
      clientName: validated.client.clientName,
      redirectUri: validated.redirectUri,
      redirectHostVerified: isVerifiedOAuthRedirectUri(validated.redirectUri, oauthCfg.verifiedHttpsHosts),
      workspaceName,
      workspaceId,
      workspaces: userWorkspaces.map((w) => ({ id: w.id, name: w.name, role: w.role })),
      userEmail,
      userDisplayName,
      userAvatarUrl,
      switchAccountUrl: `/auth/login?switch=1&returnTo=${encodeURIComponent(currentPath)}`,
      scopes: validated.scopes,
      formAction: '/oauth/authorize',
      hiddenFields: {
        consent_token: consentToken,
        client_id: validated.client.clientId,
        redirect_uri: validated.redirectUri,
        response_type: 'code',
        code_challenge: validated.codeChallenge,
        code_challenge_method: 'S256',
        scope: validated.scope,
        ...(validated.state ? { state: validated.state } : {}),
        ...(validated.resource ? { resource: validated.resource } : {}),
      },
    });
    return c.html(html, 200);
  });

  app.post('/oauth/authorize', async (c) => {
    if (oauthCfg.mode !== 'proxy') {
      return c.json({ error: 'unsupported_operation' }, 404);
    }

    // Parse form or JSON body.
    const contentType = c.req.header('content-type') ?? '';
    let fields: Record<string, string> = {};
    if (contentType.includes('application/json')) {
      const raw = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
      for (const [k, v] of Object.entries(raw)) {
        if (typeof v === 'string') fields[k] = v;
      }
    } else {
      const text = await c.req.text();
      const params = new URLSearchParams(text);
      for (const [k, v] of params.entries()) fields[k] = v;
    }

    // Authenticate the browser session (or dev mode) + enforce CSRF Origin check on cookie sessions.
    const cookies = parseCookies(c.req.header('cookie'));
    const rawSession = readBrowserSessionToken(cookies);
    let auth;
    if (rawSession) {
      if (!verifyCsrfOrigin(c.req.raw, deps.config.APP_PUBLIC_ORIGIN)) {
        return c.json({ error: 'access_denied', error_description: 'CSRF Origin check failed' }, 403);
      }
      const requestedWs =
        fields.selected_workspace_id && isUuid(fields.selected_workspace_id)
          ? fields.selected_workspace_id
          : null;
      const resolved = await resolveBrowserSession(deps.store, rawSession, {
        authMode: deps.config.AUTH_MODE,
        requestedWorkspaceId: requestedWs,
        cache: deps.cache,
      });
      if (!resolved) {
        return c.json({ error: 'access_denied', error_description: 'Session expired' }, 401);
      }
      try {
        auth =
          deps.config.AUTH_MODE === 'oidc' && deps.amrIdentity
            ? await deps.amrIdentity.verifyAndEnrichAuthContext(deps.store, resolved.auth)
            : resolved.auth;
      } catch (error) {
        if (isCloudError(error)) {
          return c.json(error.toJSON(), error.status as 401 | 403 | 404 | 503);
        }
        throw error;
      }
    } else if (deps.config.AUTH_MODE === 'dev') {
      const dev = await deps.store.ensureDevTenant({
        workspaceId: deps.config.DEV_WORKSPACE_ID,
        userId: deps.config.DEV_USER_ID,
      });
      auth = {
        workspaceId: dev.workspace.id,
        userId: dev.user.id,
        appUserId: dev.user.appUserId ?? null,
        role: dev.role,
        scopes: [...oauthCfg.supportedScopes],
        authMode: 'dev' as const,
        authMethod: 'dev_bypass' as const,
      };
    } else {
      return c.json({ error: 'access_denied', error_description: 'Authentication required' }, 401);
    }

    // Require and verify single-use consent token whenever cache is available.
    if (deps.cache) {
      if (!fields.consent_token) {
        return c.json({ error: 'invalid_request', error_description: 'Missing consent_token' }, 400);
      }
      const key = `om:oauth:consent:${sha256Hex(fields.consent_token)}`;
      const stored = await deps.cache.get(key);
      await deps.cache.del(key);
      if (!stored) {
        return c.json(
          { error: 'invalid_request', error_description: 'Consent token expired or already used' },
          400,
        );
      }
      const parsed = JSON.parse(stored) as { userId: string; clientId: string };
      if (!timingSafeStringEqual(parsed.userId, auth.userId) || parsed.clientId !== fields.client_id) {
        return c.json({ error: 'access_denied', error_description: 'Consent token mismatch' }, 403);
      }
    }

    let validated;
    try {
      validated = await validateAuthorizeRequest(deps.store, oauthCfg, {
        clientId: fields.client_id,
        redirectUri: fields.redirect_uri,
        responseType: fields.response_type ?? 'code',
        codeChallenge: fields.code_challenge,
        codeChallengeMethod: fields.code_challenge_method ?? 'S256',
        scope: fields.scope,
        state: fields.state,
        resource: fields.resource,
      });
    } catch (error) {
      if (isCloudError(error)) {
        return c.json({ error: 'invalid_request', error_description: error.message }, 400);
      }
      throw error;
    }

    if (fields.decision === 'deny') {
      const denyUrl = new URL(validated.redirectUri);
      denyUrl.searchParams.set('error', 'access_denied');
      if (validated.state) denyUrl.searchParams.set('state', validated.state);
      if (oauthCfg.issuer) denyUrl.searchParams.set('iss', oauthCfg.issuer);
      return c.redirect(denyUrl.toString(), 302);
    }

    const { redirectUrl } = await issueAuthorizationCode(deps.store, auth, validated, {
      issuer: oauthCfg.issuer,
    });
    return c.redirect(redirectUrl, 302);
  });

  app.post('/oauth/token', async (c) => {
    const { body, clientId, clientSecret } = await readOAuthTokenRequest(c);

    const tokenError = (error: unknown) => {
      if (isCloudError(error)) {
        // A 503 (this instance shutting down) is retryable: Pilot must not drop the turn's tokens over it.
        const oauthError =
          error.status === 401
            ? 'invalid_client'
            : error.status === 503
              ? 'temporarily_unavailable'
              : error.message.startsWith('unsupported_grant_type')
                ? 'unsupported_grant_type'
                : 'invalid_grant';
        return c.json({ error: oauthError, error_description: error.message }, error.status as 400 | 401 | 503);
      }
      throw error;
    };
    c.header('Cache-Control', 'no-store');
    c.header('Pragma', 'no-cache');

    // Pilot refreshes the MCP tokens of a running turn (OPEND-6188), whatever the external Agent OAuth mode.
    if (isPilotOAuthClient(deps.config, clientId)) {
      try {
        try {
          authenticatePilotOAuthClient(deps.config, clientSecret);
          if (body.grant_type !== 'refresh_token') {
            throw new CloudError('INVALID_ARGUMENT', 'unsupported_grant_type', { status: 400 });
          }
        } catch (error) {
          recordPilotGrantToken('refresh', 'error');
          throw error;
        }
        const tokens = await refreshPilotTurnTokens(
          deps.store,
          resolvePreviewTokenSecret(deps.config),
          body.refresh_token,
          deps.isPilotTurnActive ?? (async () => false),
        );
        return c.json({
          access_token: tokens.accessToken,
          token_type: 'Bearer',
          expires_in: tokens.expiresIn,
          refresh_token: tokens.refreshToken,
        }, 200);
      } catch (error) {
        return tokenError(error);
      }
    }

    if (oauthCfg.mode !== 'proxy') {
      return c.json({ error: 'unsupported_operation' }, 404);
    }

    try {
      const tokenResponse = await exchangeOAuthToken(deps.store, oauthCfg, {
        grantType: body.grant_type ?? '',
        code: body.code,
        redirectUri: body.redirect_uri,
        codeVerifier: body.code_verifier,
        refreshToken: body.refresh_token,
        clientId,
        clientSecret,
        resource: body.resource,
      });
      return c.json(tokenResponse, 200);
    } catch (error) {
      return tokenError(error);
    }
  });

  app.post('/oauth/revoke', async (c) => {
    const contentType = c.req.header('content-type') ?? '';
    let token = '';
    if (contentType.includes('application/json')) {
      const raw = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
      if (typeof raw.token === 'string') token = raw.token;
    } else {
      const params = new URLSearchParams(await c.req.text());
      token = params.get('token') ?? '';
    }
    await revokeOAuthToken(deps.store, token);
    return c.json({ ok: true }, 200);
  });

  // -------------------------------------------------------------------------
  // Personal Access Token (PAT) Lifecycle Endpoints
  // -------------------------------------------------------------------------

  app.get('/motion-api/tokens', authMiddleware, async (c) => {
    if (!deps.config.PAT_AUTH_ENABLED) {
      return c.json({ code: 'PAT_AUTH_DISABLED', error: 'Personal access tokens are disabled on this server.' }, 403);
    }
    const auth = getAuthContext(c);
    const tokens = await listPats(deps.store, auth);
    return c.json({ tokens });
  });

  app.post('/motion-api/tokens', authMiddleware, async (c) => {
    if (!deps.config.PAT_AUTH_ENABLED) {
      return c.json({ code: 'PAT_AUTH_DISABLED', error: 'Personal access tokens are disabled on this server.' }, 403);
    }
    const auth = getAuthContext(c);
    // Restrict PAT minting to browser sessions or dev bypass (prevent PAT-minting-PAT privilege loops).
    if (auth.authMethod !== 'session_cookie' && auth.authMethod !== 'dev_bypass') {
      return c.json(
        { code: 'FORBIDDEN', error: 'Personal access tokens can only be created from an interactive browser session.' },
        403,
      );
    }
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ code: 'INVALID_ARGUMENT', error: 'Invalid JSON body' }, 400);
    }
    try {
      const created = await createPat(deps.store, auth, {
        name: typeof body.name === 'string' ? body.name : '',
        scopes: Array.isArray(body.scopes) ? (body.scopes as string[]) : undefined,
        expiresInDays:
          typeof body.expiresInDays === 'number' || body.expiresInDays === null
            ? (body.expiresInDays as number | null)
            : undefined,
      });
      return c.json(created, 201);
    } catch (error) {
      if (isCloudError(error)) {
        return c.json(error.toJSON(), error.status as 400 | 401 | 403 | 404 | 409 | 500);
      }
      throw error;
    }
  });

  app.delete('/motion-api/tokens/:id', authMiddleware, async (c) => {
    if (!deps.config.PAT_AUTH_ENABLED) {
      return c.json({ code: 'PAT_AUTH_DISABLED', error: 'Personal access tokens are disabled on this server.' }, 403);
    }
    const auth = getAuthContext(c);
    if (auth.authMethod !== 'session_cookie' && auth.authMethod !== 'dev_bypass') {
      return c.json(
        { code: 'FORBIDDEN', error: 'Personal access tokens can only be revoked from an interactive browser session.' },
        403,
      );
    }
    const tokenId = c.req.param('id');
    if (!isUuid(tokenId)) {
      return c.json({ code: 'INVALID_ARGUMENT', error: 'Invalid token ID' }, 400);
    }
    const revoked = await revokePat(deps.store, auth, tokenId);
    if (!revoked) {
      return c.json({ code: 'NOT_FOUND', error: 'Token not found or already revoked' }, 404);
    }
    if (deps.onPatRevoked) {
      await deps.onPatRevoked(tokenId).catch(() => {});
    }
    return c.json({ ok: true, id: tokenId });
  });

  // -------------------------------------------------------------------------
  // Connected OAuth Applications ("已连接的应用") Management
  // -------------------------------------------------------------------------

  app.get('/motion-api/connections', authMiddleware, async (c) => {
    const auth = getAuthContext(c);
    const apps = await deps.store.listConnectedApps(auth.userId);
    return c.json({
      connections: apps.map((item) => ({
        clientId: item.clientId,
        clientName: item.clientName,
        redirectHost: item.redirectUris[0] ? formatRedirectHostLabel(item.redirectUris[0]) : 'Unknown',
        redirectUris: item.redirectUris,
        workspaceId: item.workspaceId,
        scopes: item.scopes,
        firstAuthorizedAt: item.firstAuthorizedAt.toISOString(),
        lastUsedAt: item.lastUsedAt ? item.lastUsedAt.toISOString() : null,
        activeTokenCount: item.activeTokenCount,
      })),
    });
  });

  app.delete('/motion-api/connections/:clientId', authMiddleware, async (c) => {
    const auth = getAuthContext(c);
    if (auth.authMethod !== 'session_cookie' && auth.authMethod !== 'dev_bypass') {
      return c.json(
        { code: 'FORBIDDEN', error: 'Connected applications can only be revoked from an interactive browser session.' },
        403,
      );
    }
    const clientId = c.req.param('clientId').trim();
    if (!clientId) {
      return c.json({ code: 'INVALID_ARGUMENT', error: 'Invalid clientId' }, 400);
    }
    const revokedTokens = await deps.store.revokeOAuthClientForUser(auth.userId, clientId);
    return c.json({ ok: true, clientId, revokedTokens }, 200);
  });

  return app;
}
