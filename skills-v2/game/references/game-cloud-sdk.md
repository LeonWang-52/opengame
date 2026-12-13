# Game Cloud SDK Reference (`@opendesignai/game-sdk/cloud`)

Use this reference **only** when the game needs **OpenDesign Account Sign-In**, **Cross-Device Cloud Save**, or **Custom Conversational Analytics** on OpenDesign official share channels. Do not force cloud login or saves onto lightweight single-session arcade games unless requested.

## 1. Core Guardrails (Enforced by Static Validation Gate)

1. **Zero Login Wall:** Never block the title screen or first playable frame. Boot via `await cloud.auth.ready()`, let the player play immediately as a guest, and offer sign-in on demand (HUD button, settings, or checkpoint banner).
2. **Hydration Barrier:** Always `await cloud.auth.ready()` before calling `cloud.storage.setJson(...)` so a fresh boot never overwrites newer cloud progress with empty local state.
3. **No Loop Writes (`CLD001`):** Never call `setJson()` inside `requestAnimationFrame`, `setInterval`, `update`, `tick`, or `render`. Save only at discrete checkpoints (level clear, purchase, round end, settings change).
4. **Static Slot Keys Only (`CLD002`):** Use fixed literal slot keys (`'progress'`, `'settings'`, `'inventory'`). Never dynamically construct keys from levels, timestamps, or item IDs; per-player cap is 32 keys and per-entry cap is 256 KiB.
5. **Private by Default (`CLD003`):** Omit `visibility` on saves unless intentionally publishing read-only profile data.
6. **No Password Forms (`CLD004`):** Never render `<input type="password">` or external `<form action="http...">`. Delegate all authentication UI to `cloud.auth.signIn()`.
7. **Plain-Text Summaries (`CLD005`):** Keep `summary` plain text (`<= 120` chars, no HTML tags) so merge-conflict cards render safely.
8. **Custom Metrics Cap:** Declare at most **10** structured metrics (`metricKey`, `title`, `eventName`, `chartType: 'line' | 'funnel' | 'pie'`, optional `groupByField` / `steps`).
9. **Third-Party Export Safety:** Exports to Poki, Playgama, WeChat, and Douyin automatically degrade to local/host storage with zero outbound HTTP calls.

## 2. Canonical Integration Pattern

On official shares, `createCloudClient()` reads the publication `gameId`, API origin and host bridge from `window.__OPENGAME_RUNTIME_CONFIG__`. Leave these values to the host. A project slug can differ from the published game ID.

```js
import { createCloudClient } from '@opendesignai/game-sdk/cloud';

const cloud = createCloudClient();
const emptySave = () => ({ level: 1, coins: 0 });

// Let the host ask the player when this game cannot merge two branches safely.
cloud.auth.onMergeConflict(({ cloud: remote, guest: local }) => {
  // A game with compatible data may return { strategy: 'custom_merge', entries: ... }.
  // Do not combine spendable balances or story branches without game-specific rules.
  return null;
});

async function boot() {
  await cloud.auth.ready();
  startGame(await cloud.storage.getJson('progress', emptySave()));
}

cloud.auth.onAuthChange(async (player) => {
  const next = await cloud.storage.getJson('progress', emptySave());
  if (cloud.auth.getPlayer()?.playerId === player?.playerId) applyLoadedState(next);
});

async function onLevelComplete(state) {
  const result = await cloud.storage.setJson('progress', state, {
    summary: `Level ${state.level} · ${state.coins} coins`,
    immediate: true,
  });
  if (!result.ok || result.provider !== 'opengame-runtime' || result.data?.version === undefined) {
    showSyncError(result.code);
  }
  window.OpenDesignGameSDK?.analytics?.track('level_complete', { level: state.level });
}

signInBtn.addEventListener('click', async () => {
  const result = await cloud.auth.signIn();
  if (!result.ok) showSyncError(result.code);
});
signOutBtn.addEventListener('click', async () => {
  const result = await cloud.auth.signOut();
  if (!result.ok) showSyncError(result.code);
});

void boot();
```

`UNSYNCED_PROGRESS` means sign-out failed and the current account remains active. Retry after resolving the conflict or reconnecting. Default saves are debounced. Use `immediate: true` when the game needs server acknowledgement. Dispose the client on teardown.

## 3. Declarative Custom Metrics Contract (`<= 10` per game)

When the creator asks to track gameplay questions (e.g. level drop-off, weapon pick rate, failure causes), pair `analytics.track(...)` / `analytics.trackFunnel(...)` with up to 10 structured metric declarations:

```json
[
  {
    "metricKey": "level_funnel",
    "title": "Level Progression Funnel",
    "eventName": "level_complete",
    "chartType": "funnel",
    "steps": ["level_1", "level_2", "level_3", "level_5"]
  },
  {
    "metricKey": "death_cause",
    "title": "Failure Cause Distribution",
    "eventName": "player_failed",
    "chartType": "pie",
    "groupByField": "reason"
  }
]
```

Mark `cloud: { auth, cloudSave, customAnalytics }` in `game.json` metadata when enabling these features so the Studio Preview Self-Check Bar activates automatically for the creator.
