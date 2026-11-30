# @moumantai/dsh-kernel

**Purpose.** Standalone shared host-infrastructure Cordis patch bundle for headless Moumantai profiles (timer, console logger, LLM router + pi-ai + direct DeepSeek routes, default model, OAuth authorization, local credentials, local attachments, HMR, config editor, settings, and durable KV/domain storage). Does not layer `@deepseek-ai/dsh-base` and mounts zero session, agent, preset, or tool rows — Moumantai's mini-app agent plane lives in `@moumantai/dsh-plugin`'s dedicated child-Context `mmt-agent-realm`.

**Public API.** `dsh.bundle.patch` → `./cordis.patch.yml`. `src/index.ts` is `export {}`: the package ships a composition, not code. Default model `opencode-go` / `deepseek-v4.1-flash` (pi-ai catalog; credential `OPENCODE_API_KEY`, with a per-process `x-opencode-session` header). Two other routes stay mounted but are not the default: the pi-ai `anthropic` route, which exists so `moumantai auth anthropic` can drive its OAuth flow through `dsh-authorization` (P14), and the direct `llm-deepseek` row reading `DEEPSEEK_API_KEY`.

Shared infrastructure rows (16 rows, verified by `scripts/verify-dsh-graph.mjs`):

- `timer`, `logger-console` — core Cordis timer and console logging.
- `llm`, `deepseek-llm-api-extensions`, `llm-deepseek`, `llm-pi-ai`, `agent-default-model` — LLM routing and provider adapters.
- `authorization`, `credentials` — provider OAuth flows (`dsh-authorization`) and `$DSH_HOME/.credentials.yaml` (`dsh-credentials-local`).
- `attachment-local` — content-addressed local image store shared with chat attachments.
- `hmr`, `config-editor`, `settings` — profile-backed live settings over `.volatile()` Cordis row configs (gated on `profileContext`; `hmr` also requires `appReady`).
- `storage`, `storage-json`, `storage-domain` — durable JSON-backed storage domains under `$DSH_HOME/storages`.

**Dependencies.** Published `@deepseek-ai/dsh-*@0.2.2-rc.5`, `@deepseek-ai/cordis-plugin-timer@1.2.0`, `@deepseek-ai/cordis-plugin-logger-console@1.1.0`; `@deepseek-ai/cordis` (`^4.1.0`) is a **peer** (every upstream row package peers it so consumers never resolve a second `Context`/`Service` class).

**Constraints.** Forbidden coding-agent families stay out of this YAML (`scripts/verify-dsh-composition.ts` fails `--dump-config` otherwise). Zero session/agent/tool/preset rows belong here so `@moumantai/dsh-plugin` composes identically over EITHER this kernel (standalone headless) OR `dsh-base` + `dsh-web-app` (DSH Desktop / Web).

**Example.** `initProfile(dir, ['@moumantai/dsh-kernel', '@moumantai/dsh-plugin'])`.
