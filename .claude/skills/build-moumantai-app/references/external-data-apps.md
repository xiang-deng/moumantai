# External-data apps (viewer-app pattern)

Apps whose data lives upstream — sports, weather, stocks, IoT mirrors, calendar viewers — follow a uniform pattern. Load this reference when the design doc says the app's primary data source is a third-party API, a hardware sensor, or any system the user doesn't directly own.

`apps/scoreboard/` is the shipped example of everything below.

## Three rules

### Rule 1 — Cache-as-DB (per-table)

Any _table_ that mirrors upstream data follows the cache-as-DB pattern: refresh tasks (or upstream-aware tools) fetch and write; **resolvers read**. User-owned tables in the same app are unaffected.

- Use the `cache_*` prefix for upstream-mirrored tables; plain names for user-owned tables.
- Example: a sports app has both `cache_games` (mirror) and `followed_teams` (user-owned).
- Data sources go behind a thin module: `apps/<id>/sources/<name>.ts` (e.g. `apps/scoreboard/sources/espn.ts`). Swapping providers becomes a one-file change.

### Rule 2 — Resolvers never block on network

A resolver **cannot** reach the network — not by discipline, by construction. `FaceResolve` receives a deliberate subset of `AppIo`: `db`, optional `kv`, `params`, `staleness` / `selfStaleness`, `context`. There is no `http`, no `cacheAsset`, no `setContext`. It is also **synchronous** — it returns `Record<string, unknown>`, not a promise, so there is no `async resolve` (Drizzle's better-sqlite3 calls are sync to match).

Network I/O lives in **tools** (user/LLM-initiated) or **refresh tasks** (clock-initiated); both write to the DB, and resolvers read it. Failure modes this prevents: slow face renders, network-dependent resolver tests, hidden quota burn on face open, N-device fan-out hits to upstream.

### Rule 3 — Coherence guarantee

All mounted clients of a scope **converge to the same state**.

- While continuously connected, deltas arrive in the same order they were generated.
- Reconnecting clients receive a snapshot reflecting current state.
- The framework does NOT throttle deltas per-client. If a future device genuinely cannot keep pace, slow the _source_ (a refresh `run` returning `{ nextRun }`) so every consumer sees fewer updates equally — never per-client batching, which causes the same scope to disagree with itself across a user's own devices.

## Cache hygiene: prune order + date bucketing

Refresh tasks that mirror upstream data into `cache_*` tables share two recurring correctness traps.

**Prune order — children before parents.** App DBs enforce foreign keys (see `references/schema.md`). A refresh that prunes old rows from a parent table (`cache_games`) while a child table (`cache_game_detail`) still references them throws `FOREIGN KEY constraint failed`. Because pruning typically runs at the TOP of the tick, that error aborts the **entire** refresh — silently freezing the cache for every league/row once data ages past the retention window. Always delete child rows first, then parents. `apps/scoreboard/refresh-tasks/refresh-games.ts` (`pruneOldGames`) is the shipped shape, including a defensive orphan sweep.

**Date bucketing — use the display timezone, end to end.** "What day does this record belong to" must be computed in the timezone the app _displays_, and the source-write and resolver-read must use the **same** timezone — otherwise records land on the wrong day.

- `startTime.toISOString().slice(0,10)` gives the **UTC** day. For any event with an evening local start (sports, shows, anything anchored to a fixed non-UTC region), the UTC day rolls past midnight and the record falls off "today." This is a _product_ bug, not just the CI flakiness in `references/testing.md`.
- If upstream organizes data by a fixed calendar (e.g. ESPN groups a scoreboard by US-Eastern match-day), bucket by THAT timezone, not UTC. Compute the bucket once at write time and filter by the same convention in the resolver.
- State the chosen timezone in the design doc's data model, and verify it against real upstream behavior (fetch a day's data with `WebFetch`, check which records land where) before coding.

## Three-tier data model

Each tier is declared on `defineApp` and stored by the host — the author never reads or writes a config file.

| Tier                                  | Declared as                                                                     | Stored in                                                                                                                                                                                   | LLM-visible?                       | Written by                                                                                                                            |
| ------------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| **settings** (technical)              | `defineApp({ settings: z.object({…}) })` — v1's `config`                        | the `moumantai_app_settings_v1` storage domain; read as `ctx.settings`                                                                                                                      | **No**                             | the host, out of band. Bump `settingsVersion` in the manifest when persisted values need re-reading                                   |
| **secrets**                           | `defineApp({ secrets: ['API_KEY'] })` + the `credentials` capability            | DSH's credential store (`$DSH_HOME/.credentials.yaml`), resolved once per activation under the name `MOUMANTAI_<APP_ID>_<NAME>` (uppercased, `-`→`_`); read as `ctx.secrets.get('API_KEY')` | **No**                             | whoever provisions the credential; rotation takes effect on the app's next activation, since `secrets.get` is synchronous by contract |
| **context** (LLM-visible preferences) | `defineApp({ context: z.object({…}) })`                                         | the `moumantai_app_context_v1` storage domain; read as `ctx.context`                                                                                                                        | **Yes** — injected into every turn | the LLM, via the synthesized `update_context` tool, or the app via `ctx.setContext(field, value)`                                     |
| **data**                              | `defineApp({ schema })` (Drizzle: `cache_*` mirrored + plain user-owned tables) | `$DSH_HOME/moumantai/apps/<id>/db.sqlite`                                                                                                                                                   | Indirect, via faces                | tools, refresh tasks                                                                                                                  |
| **kv** (small unstructured state)     | `defineApp({ kv: z.object({…}) })`                                              | the shared KV domain, per app; read/written as `ctx.kv`                                                                                                                                     | **No**                             | tools, refresh tasks                                                                                                                  |

There is no `secretField()` zod brand and no `config.json` / `.env` per app — secrets are declared by name, not by schema brand. Platform-level **profile** state (cross-app: locale, timezone, accessibility) is not implemented.

## SDK additions for viewer apps

| Surface                                                                                              | What                                                                                                                                                                                                                                                                                                                                                                                             |
| ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `capabilities: ['http', 'assets']` in `package.json#moumantai`                                       | The only way to ask for any of this. Closed set: `http`, `assets`, `credentials`, `notifications`, `background`. An app that requests one lands in `staged` until `moumantai app approve <id>`                                                                                                                                                                                                   |
| `upstream: { maxRequestsPerMinute }` on `defineApp`                                                  | The app's own budget. Defaults to 60 when unset                                                                                                                                                                                                                                                                                                                                                  |
| `defineRefreshTask({ id, every, mountedOnly?, warmup?, run })`                                       | App-level clock task. `every` matches `/^\d+(s\|m\|h)$/`. `run` may return `{ nextRun }` for adaptive cadence. `mountedOnly` defaults **true** (ticks only while at least one client is mounted in the app's scope); `warmup` defaults to whatever `mountedOnly` is, and runs once at app boot regardless of mount                                                                               |
| `defineFace({ refresh: { every, warmup?, run } })`                                                   | Face-bound refresh, parameterized by the face's params and lifecycle-bound to mounts. Workers are keyed `<faceId>:<paramsKey>`, so **two devices viewing the same `(face, params)` share one worker** and different params get their own                                                                                                                                                         |
| `ctx.http.fetch(url, opts?)`                                                                         | 10s default timeout, 3 retries with 250/500/1000ms backoff on 5xx + network errors, per-host circuit breaker (5 consecutive failures → open 60s, then one half-open probe), per-app token-bucket budget. Overflow queues up to 10 callers, then throws `BudgetExceededError`. `opts` takes `method`, `headers`, `body`, `timeoutMs`, `retries`, `signal` — pass `ctx.signal`                     |
| `ctx.cacheAsset(url): Promise<string>`                                                               | Fetch once through the same budget/breaker and store at `$DSH_HOME/moumantai/apps/<id>/assets/<sha256-of-url-prefix>.<ext>`; returns the web path `/assets/<id>/<file>` that clients fetch. **URL-keyed, not content-addressed**: the same image at two URLs is cached twice, a changed image at one URL serves stale, and there is no automatic eviction. Requires **both** `assets` and `http` |
| `ctx.settings` / `ctx.context` / `ctx.setContext(field, value)` / `ctx.kv` / `ctx.secrets.get(name)` | The tiers above, on tool and refresh-task contexts                                                                                                                                                                                                                                                                                                                                               |
| resolver `staleness(taskId)` / `selfStaleness()`                                                     | `{ fetchedAt, isFailing, lastError, refresh }`, for composing a freshness chip. **These are on the RESOLVER context, not on `ctx` in a tool** — `staleness(taskId)` names an app-level task, `selfStaleness()` is the face's own bound worker. `apps/scoreboard/lib/staleness.ts` turns either into a chip and tolerates the pre-mount `undefined`                                               |

## CLI

`npx moumantai app approve <id>` grants the capabilities the manifest asked for (a `staged` app becomes `active`); `app show <id>` prints state, requested vs granted capabilities and generation; `app link <path>` installs from a checkout, and `moumantai dev` hot-swaps it on source change.

`npx moumantai app cache-clear <id>` empties that assets directory — it previews the count, then asks (`--yes` skips the question; `--json` alone only previews) — and the next refresh repopulates it. `npx moumantai app configure <id>` edits the `defineApp({ settings })` section your tools read through `ctx.settings`; `npx moumantai app setup <id>` fills in each `secrets` name your app declared (an app with an unset one reads `needs-setup` and will not activate).

## What we considered and rejected

- **Per-client cadence cap** (delta throttling per device) — causes drift between a user's own devices for marginal battery savings the OS already provides.
- **Reactive face dependency tracking** — too much infra for this scale; a coarse `mmtFaces.invalidate(appId)` re-resolve is sub-millisecond.
- **Per-table staleness API** — ambiguous failure attribution when multiple tasks write the same table; per-task is the unambiguous primitive.
- **Webhook ingress** (`defineWebhookHandler`) — deferred until we add a webhook-driven app.
- **Single config schema with a `.preference()` marker** — conflates storage routing and LLM exposure; the tier model is honest about the distinction.
- **Soft budget cap (warn-only)** — vestigial within weeks; ESPN bans us silently. Hard cap with visible failure beats theater.
