# @moumantai/dsh-plugin

**Purpose.** Composable Moumantai runtime bundle that layers cleanly onto EITHER `@moumantai/dsh-kernel` (standalone headless server) OR `@deepseek-ai/dsh-base` + `@deepseek-ai/dsh-web-app` (DSH Desktop / Web companion) with three structurally isolated realms: a dedicated child-Context mini-app agent/session realm (`mmt-agent-realm`), an isolated device WebSocket listener (`mmt-device-listener`), and an isolated loopback CLI admin listener (`mmt-admin`).

**Public API.**

- `dsh.bundle.patch` → `./cordis.patch.yml` (22 outer rows, including `mmt-agent-realm`, `mmt-device-listener`, and `mmt-admin`).
- `./agent-realm` (`src/agent-realm.ts`) — Cordis plugin `mmt-agent-realm` that boots `./agent-realm.cordis.yml` (27 inner rows) inside a **dedicated child Cordis `Context`** with its own private `Events` bus and `$DSH_HOME/moumantai/sessions` JSONL root, bridging shared outer host services (`llm`, `agentDefaultModel`, `credentials`, `authorization`, `storage`, `storageDomain`, `attachments`, and `mmt*` data-plane services) and typed `moumantai/*` events, then re-publishing `mmtAgentRealm`, `mmtAgentPresets`, `mmtUiActions`, `mmtAppAgents`, `mmtAgentBinding`, `mmtDelegation`, and `mmtChat` onto the outer host context.
- `./agent-realm.cordis.yml` — declarative patch document for the 27 isolated mini-app agent-plane rows (`mmt-timer`, `mmt-session`, `mmt-sessions`, `mmt-session-projection`, `mmt-session-checkpoint-policy`, `mmt-system-prompt`, `mmt-tools`, `mmt-tool-executor-native`, `mmt-timeout-policy`, `mmt-agent`, `mmt-agent-loop`, `mmt-llm-retry`, `mmt-agent-presets`, `mmt-preset-home`, `mmt-preset-edit`, `mmt-commands`, `mmt-time-context`, `mmt-token-meter`, `mmt-spill-local`, `mmt-compaction-basic`, `mmt-tool-result-pruner`, `mmt-image-offload`, `mmt-ui-actions`, `mmt-app-agents`, `mmt-agent-binding`, `mmt-delegation`, `mmt-chat`).

**Dependencies.** `@moumantai/runtime`, `@moumantai/dsh`, `@moumantai/device-server`, `@moumantai/drafts`, `@deepseek-ai/dsh-app-boot`, `@deepseek-ai/dsh-host-webserver`, `@deepseek-ai/dsh-session*`, `@deepseek-ai/dsh-agent*`, `@deepseek-ai/dsh-tools`, `@deepseek-ai/dsh-compaction*`, the `mmt-edit` sandboxed file-stack rows, and the `http`-capability preset rows. `@deepseek-ai/cordis` (`^4.1.0`) is a peer.

**Constraints.**

- **True event-bus isolation via child `Context`.** Cordis `cordis:group` `isolate:` isolates service lookups, NOT the shared `Events` bus. Booting `agent-realm.cordis.yml` in a dedicated child `Context` guarantees DSH Desktop/Web's global listeners (`dsh-session-checkpoint-policy`, `dsh-session-title`, `dsh-compaction-basic`) never collide with Moumantai's mini-app sessions and vice versa.
- **Rooted inside the profile directory.** `mmt-agent-realm` places its empty root config (`moumantai/agent-realm.root.yml`) under `outerCtx.baseUrl` so nested preset plugins (`mmt-preset-edit`, per-app `http` capability presets) resolve through DSH's runtime module router.
- **Two isolated web listeners.** `mmt-device-listener` (`isolate: { webServer: true }`) binds `MOUMANTAI_HOST || '127.0.0.1'` on `MOUMANTAI_PORT || 3000` (never colliding with `dsh-web-app`'s root `webServer`); `mmt-admin` (`isolate: { webServer: true }`) binds `127.0.0.1:MOUMANTAI_ADMIN_PORT || 0` for the loopback CLI admin surface (P13).
- **Per-app presets stay private.** `AppRow` registers `mmt-<appId>` presets onto `mmtAgentPresets` inside the isolated realm so mini-app presets never appear in DSH Desktop/Web's coding preset picker.
- `mmt-dev-watch` and `mmt-drafts` are `disabled` unless `MOUMANTAI_DEV=1`.
- `mmt-voice` (`@moumantai/device-server/voice`) is always mounted: it uses DSH's `speechToText` service when available, else `MOUMANTAI_VOICE_OPENAI_API_KEY`, else the keyless mock fallback.

**Example.** Verified across all three composition legs (`default`, `dev`, and `companion` over `dsh-base` + `dsh-web-app`) by `scripts/verify-dsh-composition.ts`.
