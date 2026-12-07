# @moumantai/dsh-companion

**Purpose.** Additive DSH Desktop / DSH Web companion bundle that exposes live Material 3 mini-app faces, isolated per-app chat, 1-click device pairing, a docked Phone/Watch/Rokid Glasses live simulator, and native coding-agent authoring tools (`moumantai_list_apps`, `moumantai_link_app`, `moumantai_approve_app`, `moumantai_inspect_face`) + the bundled `build-moumantai-app` skill directly inside DSH Desktop and DSH Web.

**Public API.**

- `dsh.bundle.patch` → `./cordis.patch.yml` — mounts 5 companion rows on top of `@deepseek-ai/dsh-base` + `@deepseek-ai/dsh-web-app` + `@moumantai/dsh-plugin`:
  - `mmt-companion-api` (`./host-api`): registers carrier-neutral authenticated RPC (`POST /api/moumantai/rpc`) and live SSE sync (`GET /api/moumantai/events`) on `ctx.connection.fetch`, bridging `mmtDirectory`, `mmtInstaller`, `mmtRegistry`, `mmtActivator`, `mmtFaces`, `mmtDevices`, `mmtDeviceServer`, `mmtAppAgents`, `mmtChat`, and `mmtUiActions`.
  - `mmt-dsh-session-bridge` (`./session-bridge`): optional in-process bridge exposing DSH live coding sessions, progress, `ctx.userQuestions`, `ctx.approval`, follow-ups, and turn cancellation to Moumantai mini-apps (`agent-deck`) via `Symbol.for('moumantai.dshSessionBridge')`.
  - `mmt-companion-skill` (`./skill`): registers the bundled `build-moumantai-app` authoring skill on DSH's `ctx.skills`.
  - `mmt-companion-tools` (`./tools`): registers `moumantai_list_apps`, `moumantai_link_app`, `moumantai_approve_app`, and `moumantai_inspect_face` (including protobuf JSON serialization + synchronous `resolve` validation) on DSH's root `ctx.tools`.
  - `mmt-companion-ui` (`./ui`): registers the prebuilt React client bundle (`lib/client.js`, built by `scripts/build-client.mjs`) with `dsh-client-modules`, contributing the **Mini-Apps** sidebar view (Apps Hub with `+ Create Mini-App` / `Edit with Agent`, Devices pairing & live presence, Catalog & Install) and the right-sidebar **Moumantai Preview** Phone/Watch/Rokid Glasses live simulator tab.

**Dependencies.** `@moumantai/runtime`, `@moumantai/dsh`, `@moumantai/device-server`, `@moumantai/protocol`, `@moumantai/sdui-web`, `@bufbuild/protobuf`, `@deepseek-ai/dsh-client-connection`, `@deepseek-ai/dsh-client-modules`, `@deepseek-ai/dsh-skill`, `@deepseek-ai/dsh-tools`. `@deepseek-ai/cordis` (`^4.1.0`) is a peer.

**Constraints.**

- **Shared Material 3 rendering.** The client bundle renders faces through `@moumantai/sdui-web` with the canonical `@moumantai/protocol` Material 3 stylesheets and dynamic tonal palettes — never a forked renderer.
- **Carrier-neutral auth.** All RPC and SSE traffic rides `ctx.connection.fetch` under `/api/moumantai/*`, so it works identically over `dsh web` cookie auth and Electron DSH Desktop IPC with zero extra ports or tokens.
- **Build step.** `npm run build` compiles TypeScript (`tsc -b`) and bundles `src/client.tsx` into `lib/client.js` via `packages/dsh-companion/scripts/build-client.mjs`.

**Example.** Attach to a DSH Web or Desktop profile via `npx moumantai init --companion [--profile web|desktop]`, then launch `dsh web` (or restart DSH Desktop).
