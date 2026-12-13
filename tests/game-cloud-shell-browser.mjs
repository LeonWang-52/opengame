// Exercise the real SDK, injected bridge, sandbox, OIDC popup handoff, CSP and proxy in Chromium.
// Only the identity provider and the private Arcade upstream are fixtures.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { serve } from '@hono/node-server';
import { readCloudModule } from '../shared/game-sdk/cloud-esm.ts';
import { Hono } from 'hono';
import { chromium } from 'playwright';
import { AUTH_POPUP_MESSAGE_TYPE } from '../shared/auth-popup.ts';
import { injectWebFallbackSdkHtml } from '../shared/game-sdk/web-fallback-script.ts';
import { publicPlayShellRoutes, publicPreviewRoutes } from '../src/routes/games/publication.ts';

test('official game shell signs in, resolves a conflict, restores, and signs out inside a real opaque sandbox', { timeout: 45000 }, async t => {
  const app = new Hono();
  const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
  t.after(() => server.close());
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const cloud = { gameId: 'publication-test', authEnabled: true, cloudSaveEnabled: true, creatorUserId: 'creator' };
  let tickets = 0;
  let merge;
  let offline = false;
  const service = {
    origin,
    async getShareSnapshot(slug) {
      return { slug, gameId: 'draft-slug', title: 'Demo', status: 'active', cloud };
    },
    async readShare(_slug, name) {
      if (name !== 'index.html') return (await readCloudModule(name)).data;
      return injectWebFallbackSdkHtml('<html><body><script type="module">' +
        'import { createCloudClient } from "@opendesignai/game-sdk/cloud"; window.client = createCloudClient();</script></body></html>', {
        gameId: 'draft-slug', channel: 'web_publish',
        runtime: { gameId: cloud.gameId, runtimeOrigin: origin + '/play/demo/api', shellOrigin: origin },
      });
    },
  };
  app.route('/share/game', publicPreviewRoutes('game', service, origin, { runtimeOrigin: origin }));
  app.get('/auth/login', c => {
    const payload = { attemptId: c.req.query('popup_id'), status: 'success', type: AUTH_POPUP_MESSAGE_TYPE };
    c.header('Set-Cookie', 'fixture=ok; Path=/; HttpOnly; SameSite=Lax');
    return c.html('<script>opener.postMessage(' + JSON.stringify(payload) + ', location.origin); window.close()</script>');
  });
  app.route('/play', publicPlayShellRoutes(service, {
    appOrigin: origin, shareOrigin: origin, runtimeOrigin: 'https://arcade.invalid', internalToken: 'fixture',
    auth: async (c, next) => {
      if (!c.req.header('cookie')?.includes('fixture=ok')) return c.json({}, 401);
      c.set('auth', { authMethod: 'session_cookie', authUserId: 'verified' });
      await next();
    },
    fetchFn: async (url, init) => {
      const path = new URL(url).pathname;
      if (path === '/internal/v1/entitlements/sync') return Response.json({});
      if (path === '/internal/v1/player-ticket') {
        tickets++;
        return Response.json({ credential: 'og_ticket_test' });
      }
      if (path === '/v1/bootstrap') return Response.json({ capabilities: cloud, entitlementStatus: 'active' });
      if (path === '/v1/kv') return Response.json({ entries: {} });
      if (path === '/v1/kv/progress' && offline) return Response.json({}, { status: 503 });
      if (path === '/v1/kv/progress') return Response.json({ version: 1, updatedAt: new Date().toISOString() });
      if (path === '/v1/auth/guest') return Response.json({ player: { playerId: 'G', playerType: 'guest' }, token: 'og_rt_guest', guestSecret: 'guest-test' });
      if (path === '/v1/auth/merge-guest') {
        merge = JSON.parse(init.body).conflictStrategy;
        if (merge === 'preview') return Response.json({
          guest: { progress: { summary: 'Level 2', updatedAt: '2026-01-01' } },
          cloud: { progress: { summary: 'Level 8', updatedAt: '2026-01-02' } },
        }, { status: 409 });
      }
      if (path === '/v1/auth/exchange' || path === '/v1/auth/merge-guest') {
        assert.equal(JSON.parse(init.body).credential, 'og_ticket_test');
        return Response.json({ player: { playerId: 'A', playerType: 'registered' }, token: 'og_rt_registered' });
      }
      throw new Error('Unexpected path ' + path);
    },
  }));
  const browser = await chromium.launch({ headless: true, executablePath: process.env.HYPERFRAMES_BROWSER_PATH || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin + '/play/demo');
  const button = name => page.getByRole('button', { name, exact: true });
  const login = button('Sign in to sync progress');
  await login.waitFor();
  assert.equal(tickets, 0);
  const frame = page.frames()[1];
  assert.equal(await frame.evaluate(() => self.origin), 'null');
  assert.equal(await frame.evaluate(() => client.gameId), cloud.gameId);
  assert.equal(await frame.evaluate(async () => (await client.storage.setJson('progress', { level: 2 }, { immediate: true })).ok), true);
  await login.click();
  await button('Continue').click();
  await button('Keep cloud').waitFor();
  assert.match(await page.getByRole('dialog').innerText(), /Level 2[\s\S]*Level 8/);
  await button('Keep cloud').click();
  await button('Sign out').waitFor();
  assert.equal(merge, 'keep_cloud');
  assert.equal(tickets, 1);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.reload();
  await button('Sign out').waitFor();
  offline = true;
  await page.frames()[1].evaluate(() => client.storage.setJson('progress', { level: 9 }, { immediate: true }));
  await button('Sign out').click();
  await page.getByText('Could not sync. Try again.').waitFor();
  assert.equal(await button('Sign out').isVisible(), true);
  offline = false;
  await button('Sign out').click();
  await login.waitFor();
  assert.equal(tickets, 2);
  await page.reload();
  await login.waitFor();
  assert.equal(tickets, 2);
  assert.deepEqual(errors, []);
});

test('an opted-out share still runs its SDK import locally without cloud requests', async t => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.HYPERFRAMES_BROWSER_PATH || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const unexpected = [];
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const html = injectWebFallbackSdkHtml(`<html><head><script type="module">
    import { createCloudClient } from '@opendesignai/game-sdk/cloud';
    window.attempts = 0;
    window.client = createCloudClient({
      runtimeOrigin: 'https://stale.invalid',
      fetchFn() { window.attempts++; throw new Error('Unexpected SDK request'); }
    });
  </script></head></html>`, { localCloudModule: true });
  const origin = 'https://share.invalid';
  const app = new Hono();
  app.route('/share/game', publicPreviewRoutes('game', {
    origin,
    async readShare(_slug, name) {
      return name === 'index.html' ? html : (await readCloudModule(name)).data;
    },
  }, origin));
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin || !url.pathname.startsWith('/share/game/local/')) {
      unexpected.push(url.pathname);
      return route.abort();
    }
    const response = await app.request(url.href);
    return route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers),
      body: Buffer.from(await response.arrayBuffer()) });
  });
  await page.goto(origin + '/share/game/local/index.html');
  assert.deepEqual(errors, []);
  const state = await page.evaluate(async () => {
    const profile = await client.auth.ready();
    const save = await client.storage.setJson('progress', { level: 3 }, { immediate: true });
    const read = await client.storage.getJson('progress', null);
    const login = await client.auth.signIn();
    return [self.origin, profile.playerType, read, save.provider, login.ok, window.attempts];
  });
  assert.deepEqual(state, ['null', 'guest', { level: 3 }, 'local', false, 0]);
  assert.deepEqual(unexpected, []);
});
