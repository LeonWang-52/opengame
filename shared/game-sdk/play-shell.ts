/**
 * Official `/play/:slug` lightweight share shell + restricted `postMessage` bridge (OPEND-6750).
 *
 * Security invariants:
 * - Only used on OpenDesign official share links (`/play/:slug`); third-party exports
 *   (Poki / Playgama / WeChat / Douyin) NEVER embed this shell or an iframe.
 * - Outer shell locks `100dvh`; inner iframe uses `sandbox="allow-scripts allow-pointer-lock"`
 *   (NO `allow-same-origin`) and `allow="autoplay; fullscreen; gamepad; clipboard-write"`.
 * - Every `postMessage` frame validates `channel`, `gameId`, and `event.origin` against the
 *   configured allowlist; main-site cookies never cross into the game iframe.
 */
import { AUTH_POPUP_MESSAGE_TYPE, AUTH_POPUP_CHANNEL_NAME } from '../auth-popup.ts';
import type {
  MergeConflictContext,
  MergeConflictResolution,
  ShellAuthBridge,
} from '../../packages/opengame-sdk/src/cloud/types.ts';

export const PLAY_SHELL_BRIDGE_CHANNEL = 'opengame-cloud-shell-v1' as const;

export type PlayShellBridgeRequest =
  | { readonly channel: typeof PLAY_SHELL_BRIDGE_CHANNEL; readonly id: string; readonly gameId: string; readonly type: 'read_local'; readonly key: string }
  | { readonly channel: typeof PLAY_SHELL_BRIDGE_CHANNEL; readonly id: string; readonly gameId: string; readonly type: 'write_local'; readonly key: string; readonly value: string }
  | { readonly channel: typeof PLAY_SHELL_BRIDGE_CHANNEL; readonly id: string; readonly gameId: string; readonly type: 'remove_local'; readonly key: string }
  | { readonly channel: typeof PLAY_SHELL_BRIDGE_CHANNEL; readonly id: string; readonly gameId: string; readonly type: 'list_local'; readonly prefix: string }
  | { readonly channel: typeof PLAY_SHELL_BRIDGE_CHANNEL; readonly id: string; readonly gameId: string; readonly type: 'request_sign_in' | 'restore_session' }
  | { readonly channel: typeof PLAY_SHELL_BRIDGE_CHANNEL; readonly id: string; readonly gameId: string; readonly type: 'request_conflict_choice'; readonly ctx: MergeConflictContext };

export interface PlayShellBridgeResponse {
  readonly channel: typeof PLAY_SHELL_BRIDGE_CHANNEL;
  readonly id: string;
  readonly gameId: string;
  readonly ok: boolean;
  readonly data?: unknown;
  readonly code?: string;
}

export interface PlayShellMessagePortLike {
  postMessage(message: unknown, targetOrigin: string): void;
  addEventListener?(type: 'message', listener: (ev: { origin: string; data: unknown; source?: unknown }) => void): void;
  removeEventListener?(type: 'message', listener: (ev: { origin: string; data: unknown; source?: unknown }) => void): void;
}

export function isValidPlayShellRequest(
  raw: unknown,
  expectedGameId: string,
): raw is PlayShellBridgeRequest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const msg = raw as Record<string, unknown>;
  if (msg.channel !== PLAY_SHELL_BRIDGE_CHANNEL) return false;
  if (typeof msg.id !== 'string' || !msg.id.trim()) return false;
  if (msg.gameId !== expectedGameId) return false;
  return (
    msg.type === 'read_local'
    || msg.type === 'write_local'
    || msg.type === 'remove_local'
    || msg.type === 'list_local'
    || msg.type === 'request_sign_in'
    || msg.type === 'restore_session'
    || msg.type === 'request_conflict_choice'
  );
}

/**
 * Host-side handler mounted in `/play/:slug` to serve restricted postMessage requests from
 * the sandboxed game iframe (`origin + gameId` checked on every call).
 */
export function createPlayShellHostHandler(opts: {
  gameId: string;
  /** Allowed iframe origins (`'null'` is permitted ONLY for strict opaque sandbox iframes whose `event.source === iframeWindow`). */
  allowedOrigins: readonly string[];
  iframeWindow?: unknown;
  localStorage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'>;
  onRequestSignIn: () => Promise<{ ok: boolean; credential?: string; cancelled?: boolean; code?: string }>;
  onRestoreSession?: () => Promise<{ ok: boolean; credential?: string; code?: string }>;
  onRequestConflictChoice?: (ctx: MergeConflictContext) => Promise<MergeConflictResolution | null>;
}): (event: { origin: string; data: unknown; source?: unknown }) => Promise<PlayShellBridgeResponse | null> {
  const allowed = new Set(opts.allowedOrigins);
  const keyScopePrefix = `og_cloud:${opts.gameId}:`;

  function isKeyAllowed(key: string): boolean {
    return typeof key === 'string' && key.startsWith(keyScopePrefix) && key.length <= 256;
  }

  return async (event) => {
    if (opts.iframeWindow !== undefined && event.source !== opts.iframeWindow) return null;
    if (event.origin === 'null' ? !opts.iframeWindow : !allowed.has(event.origin)) return null;
    if (!isValidPlayShellRequest(event.data, opts.gameId)) return null;

    const req = event.data;
    try {
      switch (req.type) {
        case 'read_local': {
          if (!isKeyAllowed(req.key)) {
            return { channel: PLAY_SHELL_BRIDGE_CHANNEL, id: req.id, gameId: opts.gameId, ok: false, code: 'FORBIDDEN_KEY' };
          }
          return {
            channel: PLAY_SHELL_BRIDGE_CHANNEL,
            id: req.id,
            gameId: opts.gameId,
            ok: true,
            data: opts.localStorage.getItem(req.key),
          };
        }
        case 'write_local': {
          if (!isKeyAllowed(req.key) || typeof req.value !== 'string') {
            return { channel: PLAY_SHELL_BRIDGE_CHANNEL, id: req.id, gameId: opts.gameId, ok: false, code: 'FORBIDDEN_KEY' };
          }
          opts.localStorage.setItem(req.key, req.value);
          return { channel: PLAY_SHELL_BRIDGE_CHANNEL, id: req.id, gameId: opts.gameId, ok: true };
        }
        case 'remove_local': {
          if (!isKeyAllowed(req.key)) {
            return { channel: PLAY_SHELL_BRIDGE_CHANNEL, id: req.id, gameId: opts.gameId, ok: false, code: 'FORBIDDEN_KEY' };
          }
          opts.localStorage.removeItem(req.key);
          return { channel: PLAY_SHELL_BRIDGE_CHANNEL, id: req.id, gameId: opts.gameId, ok: true };
        }
        case 'list_local': {
          if (!isKeyAllowed(req.prefix)) {
            return { channel: PLAY_SHELL_BRIDGE_CHANNEL, id: req.id, gameId: opts.gameId, ok: false, code: 'FORBIDDEN_KEY' };
          }
          const matched: string[] = [];
          for (let i = 0; i < opts.localStorage.length; i += 1) {
            const k = opts.localStorage.key(i);
            if (k && k.startsWith(req.prefix)) matched.push(k);
          }
          return { channel: PLAY_SHELL_BRIDGE_CHANNEL, id: req.id, gameId: opts.gameId, ok: true, data: matched };
        }
        case 'restore_session':
        case 'request_sign_in': {
          const signInRes = req.type === 'restore_session'
            ? await opts.onRestoreSession?.() ?? { ok: false, code: 'SESSION_UNAVAILABLE' }
            : await opts.onRequestSignIn();
          return {
            channel: PLAY_SHELL_BRIDGE_CHANNEL,
            id: req.id,
            gameId: opts.gameId,
            ok: signInRes.ok,
            data: signInRes,
            code: signInRes.code,
          };
        }
        case 'request_conflict_choice': {
          const choice = opts.onRequestConflictChoice
            ? await opts.onRequestConflictChoice(req.ctx)
            : null;
          return {
            channel: PLAY_SHELL_BRIDGE_CHANNEL,
            id: req.id,
            gameId: opts.gameId,
            ok: Boolean(choice),
            data: choice,
          };
        }
      }
    } catch {
      return { channel: PLAY_SHELL_BRIDGE_CHANNEL, id: req.id, gameId: opts.gameId, ok: false, code: 'SHELL_INTERNAL_ERROR' };
    }
  };
}

/**
 * Iframe-side `ShellAuthBridge` client that talks to the trusted `/play/:slug` parent shell.
 */
export function createIframeShellBridge(opts: {
  gameId: string;
  shellOrigin: string;
  parentPort: PlayShellMessagePortLike;
  selfPort: PlayShellMessagePortLike;
  timeoutMs?: number;
}): ShellAuthBridge & { dispose(): void } {
  const timeoutMs = opts.timeoutMs ?? 180_000;
  let seq = 0;
  const pending = new Map<string, { resolve: (res: PlayShellBridgeResponse) => void; timer: ReturnType<typeof setTimeout> }>();

  const onMessage = (ev: { origin: string; data: unknown; source?: unknown }) => {
    if (ev.source !== undefined && ev.source !== opts.parentPort) return;
    if (ev.origin !== opts.shellOrigin) return;
    const raw = ev.data;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    const msg = raw as Partial<PlayShellBridgeResponse>;
    if (msg.channel !== PLAY_SHELL_BRIDGE_CHANNEL || msg.gameId !== opts.gameId || typeof msg.id !== 'string') {
      return;
    }
    const waiter = pending.get(msg.id);
    if (!waiter) return;
    clearTimeout(waiter.timer);
    pending.delete(msg.id);
    waiter.resolve(msg as PlayShellBridgeResponse);
  };

  opts.selfPort.addEventListener?.('message', onMessage);

  function call(payload: Omit<PlayShellBridgeRequest, 'channel' | 'id' | 'gameId'>): Promise<PlayShellBridgeResponse> {
    seq += 1;
    const id = `og_sh_${seq}`;
    const frame = {
      ...payload,
      channel: PLAY_SHELL_BRIDGE_CHANNEL,
      id,
      gameId: opts.gameId,
    } as PlayShellBridgeRequest;

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        resolve({
          channel: PLAY_SHELL_BRIDGE_CHANNEL,
          id,
          gameId: opts.gameId,
          ok: false,
          code: 'SHELL_TIMEOUT',
        });
      }, timeoutMs);
      (timer as { unref?: () => void }).unref?.();
      pending.set(id, { resolve, timer });
      opts.parentPort.postMessage(frame, opts.shellOrigin);
    });
  }

  return {
    async restoreSession() {
      const res = await call({ type: 'restore_session' });
      return res.ok ? res.data as { ok: boolean; credential?: string } : { ok: false, code: res.code };
    },
    async requestSignIn() {
      const res = await call({ type: 'request_sign_in' } as Omit<PlayShellBridgeRequest, 'channel' | 'id' | 'gameId'>);
      if (!res.ok) return { ok: false, code: res.code ?? 'AUTH_FAILED' };
      return (res.data as { ok: boolean; credential?: string; cancelled?: boolean; code?: string }) ?? { ok: false };
    },
    async requestConflictChoice(ctx) {
      const res = await call({ type: 'request_conflict_choice', ctx } as Omit<PlayShellBridgeRequest, 'channel' | 'id' | 'gameId'>);
      return res.ok ? ((res.data as MergeConflictResolution | null) ?? null) : null;
    },
    async readLocal(key) {
      const res = await call({ type: 'read_local', key } as Omit<PlayShellBridgeRequest, 'channel' | 'id' | 'gameId'>);
      return res.ok && typeof res.data === 'string' ? res.data : null;
    },
    async writeLocal(key, value) {
      await call({ type: 'write_local', key, value } as Omit<PlayShellBridgeRequest, 'channel' | 'id' | 'gameId'>);
    },
    async removeLocal(key) {
      await call({ type: 'remove_local', key } as Omit<PlayShellBridgeRequest, 'channel' | 'id' | 'gameId'>);
    },
    async listLocalKeys(prefix) {
      const res = await call({ type: 'list_local', prefix } as Omit<PlayShellBridgeRequest, 'channel' | 'id' | 'gameId'>);
      return res.ok && Array.isArray(res.data) ? (res.data as string[]) : [];
    },
    dispose() {
      opts.selfPort.removeEventListener?.('message', onMessage);
      for (const [, waiter] of pending) {
        clearTimeout(waiter.timer);
      }
      pending.clear();
    },
  };
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export interface BuildPlayShellHtmlOptions {
  readonly gameId: string;
  readonly gameTitle: string;
  readonly iframeSrc: string;
  readonly runtimeOrigin?: string;
  readonly authEnabled?: boolean;
  readonly cloudSaveEnabled?: boolean;
}

/**
 * Generates the official `/play/:slug` lightweight shell HTML:
 * - Locked `100dvh` viewport (zero double scrollbars)
 * - Sandboxed iframe without `allow-same-origin` (zero cookie leakage)
 * - Minimal top account bar + hosted sign-in & 2-slot conflict chooser modals
 */
export function buildPlayShellHtml(opts: BuildPlayShellHtmlOptions): string {
  const safeTitle = escapeHtml(opts.gameTitle.trim() || 'OpenDesign Game');
  const safeSrc = escapeHtml(opts.iframeSrc);
  const safeGameIdJson = JSON.stringify(opts.gameId).replace(/</g, '\\u003c');
  const showAuthBtn = opts.authEnabled !== false;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <title>${safeTitle} · OpenDesign</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; height: 100dvh; overflow: hidden; background: #0f172a; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
    .og-shell { display: flex; flex-direction: column; height: 100dvh; width: 100%; }
    .og-topbar { height: 48px; flex: 0 0 48px; background: #ffffff; border-bottom: 1px solid #e2e8f0; padding: 0 14px; display: flex; align-items: center; justify-content: space-between; gap: 12px; }
    .og-brand { display: flex; align-items: center; gap: 8px; min-width: 0; }
    .og-title { font-size: 14px; font-weight: 600; color: #0f172a; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .og-sync { font-size: 12px; color: #64748b; }
    .og-btn { border: 1px solid #e2e8f0; background: #0f172a; color: #ffffff; border-radius: 999px; padding: 6px 14px; font-size: 12px; font-weight: 600; cursor: pointer; }
    .og-stage { flex: 1 1 auto; position: relative; width: 100%; height: calc(100dvh - 48px); }
    .og-dialog { border: 0; border-radius: 14px; padding: 22px; width: min(420px, 92vw); color: #0f172a; overflow-wrap: anywhere; }
    .og-dialog::backdrop { background: #0f172a80; }
    .og-dialog h2 { margin: 0; font-size: 18px; }
    .og-dialog p { white-space: pre-line; font-size: 14px; line-height: 1.5; }
    .og-dialog .og-btn { width: 100%; min-height: 44px; margin-top: 8px; font-size: 14px; }
    .og-dialog #og-cancel { background: #fff; color: #0f172a; }
    .og-topbar .og-btn { min-height: 36px; white-space: nowrap; }
    .og-btn:disabled { opacity: .6; cursor: default; }
    .og-frame { display: block; width: 100%; height: 100%; border: 0; }
  </style>
</head>
<body>
  <div class="og-shell">
    <header class="og-topbar">
      <div class="og-brand">
        <span class="og-title">${safeTitle}</span>
        <span id="og-sync-status" class="og-sync" role="status"></span>
      </div>
      <div>
        ${showAuthBtn ? '<button id="og-auth-btn" hidden class="og-btn" type="button">Sign in to sync progress</button>' : ''}
      </div>
    </header>
    <main class="og-stage">
      <iframe
        id="og-game-frame"
        class="og-frame"
        src="${safeSrc}"
        title="${safeTitle}"
        sandbox="allow-scripts allow-pointer-lock"
        allow="autoplay; fullscreen; gamepad; clipboard-write"
      ></iframe>
    </main>
  </div>
  <dialog id="og-choice" class="og-dialog" aria-labelledby="og-choice-title">
    <h2 id="og-choice-title"></h2>
    <p id="og-choice-detail"></p>
    <button class="og-btn" id="og-first" type="button"></button>
    <button class="og-btn" id="og-second" type="button"></button>
    <button class="og-btn" id="og-cancel" type="button" autofocus>Cancel</button>
  </dialog>
  <script>
    (function () {
      var GAME_ID = ${safeGameIdJson};
      var CHANNEL = ${JSON.stringify(PLAY_SHELL_BRIDGE_CHANNEL)};
      var PREFIX = "og_cloud:" + GAME_ID + ":";
      var frame = document.getElementById("og-game-frame");
      var button = document.getElementById("og-auth-btn");
      var status = document.getElementById("og-sync-status");
      var dialog = document.getElementById("og-choice");
      var registered = false;
      var interactive = false;
      var waiting = false;
      var grant = "og_login:" + GAME_ID;
      if (button) button.onclick = function () {
        button.disabled = true;
        interactive = !registered;
        frame.contentWindow.postMessage({ channel: CHANNEL, gameId: GAME_ID, type: "auth_action", signOut: registered }, "*");
      };
      function choose(title, detail, primary, secondary, onChoice) {
        if (dialog.open) return onChoice(null);
        document.getElementById("og-choice-title").textContent = title;
        document.getElementById("og-choice-detail").textContent = detail;
        var first = document.getElementById("og-first");
        var second = document.getElementById("og-second");
        first.textContent = primary;
        second.hidden = !secondary;
        second.textContent = secondary || "";
        var timer = setTimeout(function () { finish(null); }, 120000);
        function finish(result) {
          clearTimeout(timer);
          dialog.close();
          onChoice(result);
        }
        first.onclick = function () { finish("first"); };
        second.onclick = function () { finish("second"); };
        document.getElementById("og-cancel").onclick = function () { finish(null); };
        dialog.oncancel = function (event) { event.preventDefault(); finish(null); };
        dialog.showModal();
      }
      function describe(slots) {
        var keys = Object.keys(slots || {});
        return keys.slice(0, 8).map(function (key) {
          var entry = slots[key] || {};
          var date = new Date(entry.updatedAt);
          var summary = typeof entry.summary === "string" ? entry.summary.slice(0, 120) : "";
          return [key.slice(0, 64), summary, isNaN(date.getTime()) ? "" : date.toLocaleString()].filter(Boolean).join(" · ");
        }).join("\\n") + (keys.length > 8 ? "\\n+" + (keys.length - 8) + " more" : "");
      }
      function popup(done) {
        var attempt = crypto.randomUUID();
        var url = "/auth/login?popup=1&popup_id=" + attempt + "&returnTo=" + encodeURIComponent(location.pathname);
        var child = window.open(url, "og_" + attempt, "popup,width=480,height=720");
        if (!child) return done(false);
        var bus = typeof BroadcastChannel === "function" ? new BroadcastChannel(${JSON.stringify(AUTH_POPUP_CHANNEL_NAME)}) : null;
        var timer = setTimeout(function () { finish(false); }, 120000);
        // An IdP can sever window.opener via COOP before the callback. Keep the
        // same-origin broadcast listener alive even if child.closed becomes true.
        document.getElementById("og-choice-title").textContent = "Finish signing in";
        document.getElementById("og-choice-detail").textContent = "Continue in the sign-in window, then return to the game.";
        document.getElementById("og-first").hidden = true;
        document.getElementById("og-second").hidden = true;
        document.getElementById("og-cancel").onclick = function () { finish(false); };
        dialog.oncancel = function (event) { event.preventDefault(); finish(false); };
        dialog.showModal();
        var finished = false;
        function finish(ok) {
          if (finished) return;
          finished = true;
          dialog.close();
          document.getElementById("og-first").hidden = false;
          clearTimeout(timer);
          window.removeEventListener("message", receive);
          if (bus) bus.close();
          done(ok);
        }
        function receive(ev) {
          if (ev.currentTarget !== bus && (ev.origin !== location.origin || ev.source !== child)) return;
          var result = ev.data;
          if (result && result.type === ${JSON.stringify(AUTH_POPUP_MESSAGE_TYPE)} && result.attemptId === attempt) finish(result.status === "success");
        }
        if (bus) bus.onmessage = receive;
        window.addEventListener("message", receive);
      }
      function session(silent, reply) {
        if (!button || waiting || (silent && !localStorage.getItem(grant))) return reply(false, null, "SESSION_UNAVAILABLE");
        waiting = true;
        function complete(credential) {
          waiting = false;
          interactive = false;
          if (credential) {
            try { localStorage.setItem(grant, "1"); } catch (_) {}
            reply(true, { ok: true, credential: credential });
          } else reply(false, { ok: false, cancelled: !silent }, "SESSION_UNAVAILABLE");
        }
        async function request(mayLogin) {
          try {
            var response = await fetch(location.pathname.replace(/\\/$/, "") + "/session", {
              method: "POST", credentials: "same-origin", redirect: "error", headers: { "X-OpenGame-Shell": "1" }
            });
            if (response.ok) return complete((await response.json()).credential);
            if (mayLogin && response.status === 401) {
              return choose("Sign in to sync", "Continue to OpenDesign to connect this game.", "Continue", null, function (choice) {
                if (!choice) return complete(null);
                popup(function (ok) { if (ok) request(false); else complete(null); });
              });
            }
          } catch (_) {}
          complete(null);
        }
        if (silent || interactive) return request(!silent);
        choose("Connect your account?", "Allow this game to sync your progress with OpenDesign.", "Connect", null, function (choice) {
          if (choice) request(true); else complete(null);
        });
      }
      window.addEventListener("message", function (ev) {
        if (!frame || ev.source !== frame.contentWindow || ev.origin !== "null") return;
        var msg = ev.data;
        if (!msg || typeof msg !== "object" || msg.channel !== CHANNEL || msg.gameId !== GAME_ID) return;
        if (msg.type === "auth_state" && button) {
          if (registered && !msg.registered) { try { localStorage.removeItem(grant); } catch (_) {} }
          registered = msg.registered === true;
          button.hidden = false;
          button.disabled = false;
          button.textContent = registered ? "Sign out" : "Sign in to sync progress";
          status.textContent = msg.failed ? "Could not sync. Try again." : registered ? "Signed in" : "";
          if (msg.failed) interactive = false;
          return;
        }
        if (typeof msg.id !== "string" || !msg.id) return;
        var reply = function (ok, data, code) {
          frame.contentWindow.postMessage({ channel: CHANNEL, id: msg.id, gameId: GAME_ID, ok: ok, data: data, code: code }, "*");
        };
        try {
          if (msg.type === "request_sign_in" || msg.type === "restore_session") {
            return session(msg.type === "restore_session", reply);
          }
          if (msg.type === "request_conflict_choice") {
            var detail = "On this device\\n" + describe(msg.ctx.guest) + "\\n\\nIn the cloud\\n" + describe(msg.ctx.cloud);
            return choose("Which progress do you want to keep?", detail, "Keep this device", "Keep cloud", function (choice) {
              reply(!!choice, choice ? { strategy: choice === "first" ? "keep_guest" : "keep_cloud" } : null);
            });
          }
          var key = msg.type === "list_local" ? msg.prefix : msg.key;
          if (typeof key !== "string" || key.length > 256 || key.indexOf(PREFIX) !== 0) return reply(false, null, "FORBIDDEN_KEY");
          if (msg.type === "read_local") {
            reply(true, window.localStorage.getItem(key));
          } else if (msg.type === "write_local" && typeof msg.value === "string") {
            window.localStorage.setItem(key, msg.value);
            reply(true);
          } else if (msg.type === "remove_local") {
            window.localStorage.removeItem(key);
            reply(true);
          } else if (msg.type === "list_local") {
            var keys = [];
            for (var i = 0; i < window.localStorage.length; i++) {
              var k = window.localStorage.key(i);
              if (k && k.indexOf(key) === 0) keys.push(k);
            }
            reply(true, keys);
          } else reply(false, null, "INVALID_REQUEST");
        } catch (err) {
          reply(false, null, "SHELL_STORAGE_ERROR");
        }
      });
    })();
  </script>
</body>
</html>`;
}
