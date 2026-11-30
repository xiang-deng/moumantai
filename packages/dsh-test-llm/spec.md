# @moumantai/dsh-test-llm

**Purpose.** A scripted `LlmAdapter` mounted as a Loader row, so a Moumantai composition test can run a real agent turn with no network, no API key and no model (P16).

**Public API.**
- default export `TestLlm extends Service` — row module `@moumantai/dsh-test-llm`; `static inject = ['llm']`, `static Config`. Registers one provider route and publishes `ctx.mmtTestLlm`.
- `Config` / `TestLlmConfig` — `{ provider = 'mock', reply = 'mock reply', script?: string[], delayMs = 0, inputModalities?: ('text' | 'image')[] }`. A row with no `config:` block is valid (`prefault`). `inputModalities` is what the route declares through `resolveModel`; omitted, the route's modalities are UNKNOWN (the `dsh-llm` contract), and `['text']` scripts a text-only route a caller must refuse images for.
- `ctx.mmtTestLlm.requests: readonly GenerateOptions[]` — every request the loop assembled, in order.
- `ctx.mmtTestLlm.lastRequest(): GenerateOptions | undefined` — assert on system prompt, tool schemas, history.
- `ctx.mmtTestLlm.scriptNext(entries: readonly ScriptEntry[])` — queue one response per subsequent model call. `ScriptEntry = string | ScriptedResponse`, so a bare string is `{ text }`.
- `ctx.mmtTestLlm.reset()` — drop the queue and the request log.
- `ScriptedResponse` = `{ text?: string; toolCalls?: ScriptedToolCall[]; delayMs?; error?: { message: string; code: string } }`. `error` makes `stream()` throw an `LlmError` after the delay, so the turn ends `{ kind: 'error' }`; pick a code outside the retry policy's `retryableCodes` (`RATE_LIMIT`, `SERVER`, `TIMEOUT`, `TRANSPORT`, …) or the kernel's `llm-retry` row retries it. where `ScriptedToolCall = { id?: string; name: string; arguments?: string }`. `delayMs` holds the stream open before the first chunk, which is how a test gets a turn that is genuinely IN FLIGHT — the loop blocks inside `stream()`, so `isRunning`, the UI-action FIFO and the update drain see real concurrency instead of a race. The wait settles early on `options.signal`, and the timer is `unref`'d so a forgotten turn fails an assertion rather than hanging the worker. A response with `toolCalls` finishes with `reason: { kind: 'tool-calls' }`, so the loop dispatches the tools and comes back for the next entry.
- `ScriptedAdapter extends LlmAdapter` — `new ScriptedAdapter(fallback: string, defaultDelayMs = 0, declaredModalities?: readonly ModelModality[])`, exported for a bare-Cordis test that registers the route itself.

**Dependencies.** `@deepseek-ai/dsh-llm`, `zod`; peer `@deepseek-ai/cordis`.

**Constraints.** Test-only: `private: true`, never a dependency of a shipped package, never a row in `packages/dsh-plugin/cordis.patch.yml`. It is inserted by the test overlay in `@moumantai/test-support`, together with `agent-default-model { provider: mock, model: mock }`. `stream()` is `LlmAdapter`'s only abstract member; the one base method overridden is `resolveModel`, to declare `inputModalities` (and only when configured); everything else uses the base implementation. Once the script queue is empty every call serves `config.reply`.

**Example.**
```ts
const host = await bootTestHost({ reply: 'fallback' })
host.ctx.mmtTestLlm.scriptNext([{ toolCalls: [{ name: 'add_note' }] }, 'added it'])
// → the loop dispatches `add_note`, then the assistant says "added it".
```
