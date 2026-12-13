# Game Cloud SDK Reference (`@opendesignai/game-sdk/cloud`, OPEND-6750)

Use this reference ONLY when the game needs **OpenDesign Account Sign-In**, **Cross-Device Cloud Save**, or **Custom Conversational Analytics** on OpenDesign official share channels. Do NOT force cloud capabilities onto lightweight single-session games.

## Core Rules (Pre-Publish Static Gate Enforced)
- **Zero Login Wall**: Never block title screen or first playable frame. Boot via `await cloud.auth.ready()`, play immediately, and expose sign-in on demand.
- **Hydration Barrier**: Always await `cloud.auth.ready()` before calling `cloud.storage.setJson()`.
- **No Loop Writes (`CLD001`)**: Never call `setJson()` inside `requestAnimationFrame`, `setInterval`, `update`, `tick`, or `render`. Save only on checkpoints (level clear, purchase, round end).
- **Static Slot Keys Only (`CLD002`)**: Use fixed literal keys (`'progress'`, `'settings'`, `'inventory'`). Never generate dynamic keys; per-player cap is 32 keys and per-entry cap is 256 KiB.
- **Private by Default (`CLD003`)**: Omit `visibility` unless intentionally publishing public read-only profile data.
- **No Password Forms (`CLD004`)**: Never render `<input type="password">` or external `<form action="http...">`. Delegate all login UI to `cloud.auth.signIn()`.
- **Plain-Text Summaries (`CLD005`)**: Keep `summary` plain text (`<= 120` chars, no HTML).
- **Custom Metrics Cap**: Declare at most **10** structured metrics (`metricKey`, `title`, `eventName`, `chartType: 'line' | 'funnel' | 'pie'`, optional `groupByField`/`steps`).
- **Third-Party Export Safety**: Exports to Poki, Playgama, WeChat, and Douyin automatically degrade to local/host storage with zero outbound HTTP calls.

## Canonical Integration Template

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

See `packages/opengame-sdk/llms.txt` for copy-pasteable TypeScript templates covering:
1. Guest-first boot + on-demand `signIn()` + shared-device `signOut()`
2. Cross-device `setJson()` + `onMergeConflict()` for a single monotonic score
3. Custom events (`sdk.analytics.track` / `trackFunnel`) + declarative custom metric JSON (`<= 10` items)
