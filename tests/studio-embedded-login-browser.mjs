// Run after build:studio with node --test tests/studio-embedded-login-browser.mjs.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { PILOT_RUNTIME_ID } from '../shared/agent-runtimes.ts';
import { buildStudioDocumentSecurityHeaders } from '../src/entrypoints/api.ts';

const build = new URL('../studio/build/', import.meta.url);
const designSystem = new URL('../packages/design-system/', import.meta.url);
const prompt = 'Build a canyon glider race.';
const agent = { id: 'pilot', label: 'Pilot', installed: true, auth: 'signed-in', models: [{ id: 'cloud-model', label: 'Cloud model', default: true }] };
const types = { '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.woff2': 'font/woff2', '.json': 'application/json' };

test('Embedded email sign-in and registration preserve the document and drafts; hosted provider fallback returns without sending', { timeout: 120_000 }, async () => {
  const html = await readFile(new URL('index.html', build), 'utf8');
  const browser = await chromium.launch({ executablePath: process.env.HYPERFRAMES_BROWSER_PATH || (process.platform === 'darwin'
    ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/usr/bin/google-chrome'), headless: true });
  try {
    for (const [method, routePath, theme, viewport] of [
      ['password', '/explore', 'dark', { width: 1366, height: 768 }],
      ['register', '/studios/game', 'light', { width: 390, height: 844 }],
      ['github', '/studios/game', 'dark', { width: 1366, height: 768 }],
      ['apple', '/explore', 'light', { width: 1366, height: 768 }],
    ]) {
      const context = await browser.newContext({ viewport, locale: 'en-US', serviceWorkers: 'block' });
      let signedIn = false;
      const writes = [];
      let passwordAttempts = 0, otpAttempts = 0;
      const returnTo = routePath + '?draft=login-test';
      let origin, idp;
      const product = createServer((req, res) => {
        void (async () => {
          const url = new URL(req.url, origin);
          const pathname = url.pathname;
          const send = (body, type = 'text/plain', status = 200, headers = {}) => {
            res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', ...headers });
            res.end(body);
          };
          const json = (value, status = 200) => send(JSON.stringify(value), 'application/json', status);
          const redirect = location => { res.writeHead(302, { location }); res.end(); };
          if (pathname === '/explore' || pathname === '/studios/game' || pathname === '/') {
            return send(html.replace('</head>',
              '<script>window.__OM_SOURCE_PRODUCT__="opengame"</script><meta name="openmotion-runtime" content="cloud-diskless"><meta name="openmotion-auth" content="' + (signedIn ? 'session' : 'guest') + '" data-one-tap="0" data-embedded-auth="1"><meta name="cloud-features" content="gameStudio"></head>'),
              'text/html', 200, buildStudioDocumentSecurityHeaders({ enforce: true, appOrigin: origin }));
          }
          if (pathname.startsWith('/editor-assets/') || pathname.startsWith('/design-system/')) {
            try {
              const dir = pathname.startsWith('/editor-assets/') ? build : designSystem;
              const relative = pathname.startsWith('/editor-assets/') ? '.' + pathname : pathname.slice('/design-system/'.length);
              return send(await readFile(new URL(relative, dir)), types[path.extname(pathname)] || 'application/octet-stream');
            } catch { return send('', 'text/plain', 404); }
          }
          if (pathname === '/auth/embedded/begin') return json({ providers: ['email', 'github', 'apple'], attemptId: 'fixture', embeddedEmailEnabled: true, turnstile: { enabled: false } });
          if (pathname === '/auth/embedded/start') return json({ kind: method === 'register' ? 'register' : 'password' });
          if (pathname === '/auth/embedded/resend') return json({ code: 'OTP_RATE_LIMITED', retryAfterSeconds: 60 }, 429);
          if (pathname === '/auth/embedded/verify') return ++otpAttempts === 1 ? json({ code: 'INVALID_OTP' }, 400) : json({ stage: 'profile', needsName: true });
          if (pathname === '/auth/embedded/password' && ++passwordAttempts === 1) return json({ code: 'INVALID_EMAIL_OR_PASSWORD' }, 401);
          if (pathname === '/auth/embedded/password' || pathname === '/auth/embedded/complete') {
            signedIn = true;
            return json({ authenticated: true });
          }
          if (['/auth/embedded/cancel', '/auth/embedded/finish', '/auth/one-tap/cancel', '/api/security/csp-report'].includes(pathname)) return send('', 'text/plain', 204);
          if (pathname === '/auth/login') {
            assert.equal(url.searchParams.get('returnTo'), returnTo);
            assert.equal(url.searchParams.has('popup'), false);
            return redirect(idp + '/login');
          }
          if (pathname === '/auth/callback') { signedIn = true; return redirect(origin + returnTo); }
          if (pathname === '/auth/session') return json({ authenticated: signedIn });
          if (pathname.includes('/template-catalog')) return json({ items: [], total: 0, next: null, catalogVersion: 'fixture' });
          if (req.method === 'POST' && /\/(?:games|super-agent\/chats)(?:\/.*)?$/.test(pathname)) {
            writes.push(pathname);
            return json({ error: 'Unexpected generation request' }, 409);
          }
          if (pathname.endsWith('/games') || pathname.includes('/games/')) return json({ games: [], items: [], counts: {}, total: 0, nextOffset: null });
          if (!signedIn) return json({ code: 'UNAUTHORIZED', errorCode: 'auth_required', sessionExpired: false, error: 'Authentication required' }, 401);
          if (pathname.endsWith('/account/summary')) return json({ authenticated: true, user: { id: 'fixture-user' }, activeWorkspace: { id: 'fixture-workspace' }, billing: { plan: 'free' } });
          if (pathname.endsWith('/settings/agents')) return json({ agents: [agent] });
          if (pathname.endsWith('/agent-runtimes')) return json({ deploymentMode: 'cloud', defaultRuntimeId: PILOT_RUNTIME_ID, localDirectAvailable: false, runtimes: [{ id: PILOT_RUNTIME_ID, kind: 'remote-service', name: 'Cloud', status: 'online', agents: [agent], runnableAgentIds: ['pilot'] }] });
          if (pathname.endsWith('/projects')) return json({ projects: [], sessions: [] });
          if (pathname.endsWith('/super-agent/chats')) return json({ conversations: [] });
          return json({});
        })().catch(() => { if (!res.headersSent) res.writeHead(500); res.end(); });
      });
      const identity = createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<a href="' + origin + '/auth/callback">Complete fixture login</a>');
      });
      try {
        product.listen(0, '127.0.0.1'); identity.listen(0, '127.0.0.1');
        await Promise.all([once(product, 'listening'), once(identity, 'listening')]);
        origin = 'http://127.0.0.1:' + product.address().port;
        idp = 'http://127.0.0.1:' + identity.address().port;
        await context.route('**/*', route => [origin, idp].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort());
        await context.addCookies([{ name: 'od_bf_yearend_modal_seen_cloud', value: '1', url: origin }]);
        await context.addInitScript(preference => {
          window.__documentMarker = crypto.randomUUID();
          window.__cspViolations = [];
          document.addEventListener('securitypolicyviolation', event => window.__cspViolations.push(event.effectiveDirective));
          localStorage.setItem('hf-studio-ui-preferences', JSON.stringify({ theme: preference }));
        }, theme);
        const page = await context.newPage();
        await page.goto(origin + returnTo);
        const home = routePath === '/explore';
        const homeInputSelector = '.om-home-agent-input, [data-arcade-hero="yearend-purple"] input[type="text"]';
        const input = home ? page.locator(homeInputSelector).first() : page.locator('.om-sa-composer-editor');
        await input.fill(prompt);
        const originalDocument = await page.evaluate(() => window.__documentMarker);
        const cdp = await context.newCDPSession(page);
        await cdp.send('Page.enable');
        let navigations = 0;
        cdp.on('Page.frameNavigated', event => { if (!event.frame.parentId) navigations++; });
        const submitButton = home
          ? page.locator('.om-home-agent button[aria-label="Send"], [data-arcade-hero="yearend-purple"] form button[type="submit"]').first()
          : page.getByRole('button', { name: 'Sign in to send', exact: true }).first();
        await submitButton.click();
        const modal = page.locator('dialog.om-embedded-auth');
        await modal.waitFor();
        await modal.getByRole('button', { name: 'Continue', exact: true }).waitFor();
        await page.waitForFunction(() => getComputedStyle(document.querySelector('dialog.om-embedded-auth')).opacity === '1');
        const geometry = await modal.evaluate(node => {
          const { x, y, width, height } = node.getBoundingClientRect();
          return { x, y, width, height, viewportWidth: window.innerWidth, viewportHeight: window.innerHeight, background: getComputedStyle(node).backgroundColor };
        });
        assert.ok(Math.abs(geometry.x + geometry.width / 2 - geometry.viewportWidth / 2) < 2, 'modal is horizontally centered');
        assert.ok(Math.abs(geometry.y + geometry.height / 2 - geometry.viewportHeight / 2) < 2, 'modal is vertically centered');
        assert.match(geometry.background, /^rgb\(/, 'modal uses a solid theme surface');
        const inputHeight = await modal.getByLabel('Email', { exact: true }).evaluate(node => node.getBoundingClientRect().height);
        const actionHeight = await modal.getByRole('button', { name: 'Continue', exact: true }).evaluate(node => node.getBoundingClientRect().height);
        assert.equal(inputHeight, actionHeight, 'authentication input and primary action share the auth density');
        assert.equal(actionHeight, viewport.height < 660 ? 44 : 48);

        if (process.env.EMBEDDED_AUTH_SCREENSHOT_DIR) {
          await modal.getByRole('button', { name: 'Continue', exact: true }).waitFor();
          await page.screenshot({ path: path.join(process.env.EMBEDDED_AUTH_SCREENSHOT_DIR, `embedded-auth-${method}-${theme}.png`) });
        }

        if (method === 'github' || method === 'apple') {
          const provider = method === 'github' ? 'GitHub' : 'Apple';
          assert.deepEqual(await page.evaluate(() => window.__cspViolations), [], 'initial document has no CSP violation');
          await modal.getByRole('button', { name: new RegExp(provider + '.*Opens provider page') }).click();
          await page.waitForURL(idp + '/login');
          await page.getByRole('link', { name: 'Complete fixture login' }).click();
          await page.waitForURL(origin + returnTo);
          assert.equal(navigations, 2);
        } else {
          await modal.getByLabel('Email', { exact: true }).fill('fixture@example.test');
          await modal.getByRole('button', { name: 'Continue', exact: true }).click();
          if (method === 'register') {
            await modal.getByRole('button', { name: 'Resend code' }).click();
            await modal.getByRole('alert').getByText('Please wait before requesting another code.').waitFor();
            await modal.getByLabel('Verification code').fill('000000');
            await modal.getByRole('button', { name: 'Verify', exact: true }).click();
            await modal.getByRole('alert').getByText('Incorrect verification code.').waitFor();
            await modal.getByLabel('Verification code').fill('123456');
            await modal.getByRole('button', { name: 'Verify', exact: true }).click();
            await modal.getByLabel('Your name', { exact: true }).fill('Fixture');
            await modal.getByLabel('Password', { exact: true }).fill('fixture-password');
            await modal.getByRole('button', { name: 'Create account' }).click();
          } else {
            await modal.getByLabel('Password', { exact: true }).fill('fixture-password');
            await modal.getByRole('button', { name: 'Sign in', exact: true }).click();
            await modal.getByRole('alert').getByText('Incorrect email or password.').waitFor();
            await modal.getByLabel('Password', { exact: true }).fill('fixture-password');
            await modal.getByRole('button', { name: 'Sign in', exact: true }).click();
          }
          await modal.waitFor({ state: 'hidden' });
          assert.equal(await page.evaluate(() => window.__documentMarker), originalDocument);
          assert.equal(navigations, 0);
        }
        await page.waitForFunction(({ home, homeInputSelector, prompt }) => {
          const input = document.querySelector(home ? homeInputSelector : '.om-sa-composer-editor');
          return (home ? input?.value : input?.textContent) === prompt;
        }, { home, homeInputSelector, prompt });
        assert.equal(page.url(), origin + returnTo);
        assert.equal(context.pages().length, 1);
        assert.equal(writes.length, 0);
        assert.deepEqual(await page.evaluate(() => window.__cspViolations), [], 'main fixture document has no CSP violation');
      } finally {
        await context.close();
        product.closeAllConnections(); identity.closeAllConnections();
        product.close(); identity.close();
      }
    }
  } finally { await browser.close(); }
});
