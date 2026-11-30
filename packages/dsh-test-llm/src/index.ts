/**
 * `@moumantai/dsh-test-llm` — a scripted `LlmAdapter` for Moumantai's
 * composition tests.
 *
 * Registers one provider route (default `mock`) whose every request streams a
 * scripted response, so an agent turn completes with no network, no key and no
 * real model. Mount it beside `agent-default-model { provider: mock, model: mock }`:
 *
 * ```yaml
 * - id: mmt-test-llm
 *   name: '@moumantai/dsh-test-llm'
 *   config: { provider: mock, reply: 'hello from the mock model' }
 * ```
 *
 * The row also publishes `ctx.mmtTestLlm`, so an in-process test can assert on
 * the exact `GenerateOptions` the loop built (system prompt, tool schemas,
 * history) and script the next replies — including tool calls.
 *
 * Test-only. Never list this package as a dependency of a shipped one.
 */
import { Context, Service } from '@deepseek-ai/cordis'
import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions,
  LlmResolvedModelInfo,
  ModelModality,
  StreamChunk,
  ToolCallId,
} from '@deepseek-ai/dsh-llm'
import { z } from 'zod'

declare module '@deepseek-ai/cordis' {
  interface Context {
    mmtTestLlm: TestLlm
  }
}

/** One tool call the scripted model asks for. */
export interface ScriptedToolCall {
  /** Provider-issued call id; defaults to a fresh `mock-call-<n>`. */
  id?: string
  /** Tool name, exactly as registered on the agent. */
  name: string
  /** Raw JSON argument string, exactly as a model would emit it. Defaults to `{}`. */
  arguments?: string
}

/**
 * One model response. A response with `toolCalls` finishes with
 * `reason: { kind: 'tool-calls' }`, which is what makes the agent loop dispatch
 * the tools and come back for the next scripted entry (P16).
 */
export interface ScriptedResponse {
  /** Visible assistant text streamed before any tool call. */
  text?: string
  /** Tool calls this response requests. */
  toolCalls?: ScriptedToolCall[]
  /**
   * Hold the stream open this long before the first chunk, overriding the row's
   * `delayMs`. This is how a test gets a turn that is genuinely in flight: the
   * agent loop is blocked inside `stream()`, so `isRunning`, the UI-action FIFO
   * and the update drain all see real concurrency instead of a race.
   *
   * The wait is cooperative — it settles early when `options.signal` aborts, so
   * a cancelled turn does not hold the test hostage for the full delay.
   */
  delayMs?: number
  /**
   * Fail the request instead of answering: `stream()` throws an `LlmError`
   * with this `message` and `code` after the delay, which is how a test gets a
   * turn that ends `{ kind: 'error' }`. Pick a code outside the default retry
   * policy's `retryableCodes` (`RATE_LIMIT`, `SERVER`, `TIMEOUT`, …) or the
   * kernel's `llm-retry` row retries it into the next script entry.
   */
  error?: { message: string; code: string }
}

/** A script entry: bare text, or a full response. */
export type ScriptEntry = string | ScriptedResponse

const ConfigSchema = z
  .object({
    /** Provider route this adapter answers on. */
    provider: z.string().default('mock'),
    /** Reply used once the script queue is empty. */
    reply: z.string().default('mock reply'),
    /** Initial script, one text reply per entry. */
    script: z.array(z.string()).optional(),
    /**
     * Default hold before the first chunk of every response, in ms. A script
     * entry's own `delayMs` wins. `0` (the default) streams synchronously.
     */
    delayMs: z.number().nonnegative().default(0),
    /**
     * Declared `LlmModelInfo.inputModalities` for this route, or omitted to
     * leave it unknown (the base `LlmAdapter.resolveModel` default — T7.8's
     * "absent means unknown" case). Set `['text']` to script a text-only
     * route a caller must refuse before spending a turn; set
     * `['text', 'image']` to script one that accepts images explicitly.
     */
    inputModalities: z.array(z.enum(['text', 'image'])).optional(),
  })
  // A row with no `config:` block hands Cordis `undefined`.
  .prefault({})

/** Row config for `@moumantai/dsh-test-llm`. */
export type TestLlmConfig = z.infer<typeof ConfigSchema>

function normalize(entry: ScriptEntry): ScriptedResponse {
  return typeof entry === 'string' ? { text: entry } : entry
}

/**
 * Block the stream for `ms`, settling early on abort.
 *
 * `unref` is deliberate: a test that forgets to drain a delayed turn should
 * fail on its own assertion, not hang the whole vitest worker on a live timer.
 */
async function hold(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return
  await new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms)
    if (typeof timer.unref === 'function') timer.unref()
    function done(): void {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    signal?.addEventListener('abort', done, { once: true })
  })
}

/**
 * The scripted adapter: `stream()` (`LlmAdapter`'s only abstract member) plus a
 * `resolveModel` override that declares the configured `inputModalities`.
 */
export class ScriptedAdapter extends LlmAdapter {
  /** Every request this adapter saw, in order. */
  readonly requests: GenerateOptions[] = []
  private readonly queue: ScriptedResponse[] = []
  private callSeq = 0

  constructor(
    private readonly fallback: string,
    private readonly defaultDelayMs = 0,
    private readonly declaredModalities?: readonly ModelModality[],
  ) {
    super()
  }

  /**
   * Declare this route's `inputModalities`, or leave the base class's
   * "unknown" default when the row's config named none (T7.8's contract:
   * absent means unknown, not "no images").
   */
  override async resolveModel(
    provider: string,
    model: string,
    _signal?: AbortSignal,
  ): Promise<LlmResolvedModelInfo> {
    return {
      provider,
      id: model,
      name: model,
      ...(this.declaredModalities === undefined
        ? {}
        : { inputModalities: this.declaredModalities }),
    }
  }

  /** Append responses consumed one per subsequent request. */
  push(entries: readonly ScriptEntry[]): void {
    for (const entry of entries) this.queue.push(normalize(entry))
  }

  /** Drop the queue and the request log. */
  reset(): void {
    this.queue.length = 0
    this.requests.length = 0
  }

  /** Pending scripted responses. */
  get pending(): number {
    return this.queue.length
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    const response = this.queue.shift() ?? { text: this.fallback }
    await hold(response.delayMs ?? this.defaultDelayMs, options.signal)
    if (response.error)
      throw LlmError.fromFailure({ message: response.error.message, code: response.error.code })
    let index = 0
    const text = response.text ?? (response.toolCalls?.length ? '' : this.fallback)
    if (text !== '') {
      yield { type: 'block-start', index, blockType: 'text' }
      yield { type: 'text-delta', index, text }
      yield { type: 'block-end', index, block: { type: 'text', text } }
      index += 1
    }
    for (const call of response.toolCalls ?? []) {
      this.callSeq += 1
      const id = (call.id ?? `mock-call-${String(this.callSeq)}`) as ToolCallId
      const args = call.arguments ?? '{}'
      yield { type: 'block-start', index, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index, id, name: call.name, argumentsDelta: args }
      yield {
        type: 'block-end',
        index,
        block: { type: 'tool-call', id, name: call.name, arguments: args },
      }
      index += 1
    }
    yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
    yield {
      type: 'finish',
      reason: response.toolCalls?.length ? { kind: 'tool-calls' } : { kind: 'stop' },
    }
  }
}

/**
 * `ctx.mmtTestLlm` — the scripted route plus its assertion surface.
 */
export class TestLlm extends Service {
  static inject = ['llm']
  static Config = ConfigSchema

  readonly adapter: ScriptedAdapter
  readonly provider: string

  constructor(ctx: Context, config: TestLlmConfig) {
    super(ctx, 'mmtTestLlm')
    const resolved = ConfigSchema.parse(config ?? {})
    this.provider = resolved.provider
    this.adapter = new ScriptedAdapter(resolved.reply, resolved.delayMs, resolved.inputModalities)
    if (resolved.script) this.adapter.push(resolved.script)
    ctx.effect(() => ctx.llm.registerAdapter([resolved.provider], this.adapter))
  }

  /** Every request the loop sent to the mock route, in order. */
  get requests(): readonly GenerateOptions[] {
    return this.adapter.requests
  }

  /** The most recent request, for assertions on prompt and tool schemas. */
  lastRequest(): GenerateOptions | undefined {
    return this.adapter.requests.at(-1)
  }

  /** Queue responses consumed one per subsequent model call. */
  scriptNext(entries: readonly ScriptEntry[]): void {
    this.adapter.push(entries)
  }

  /** Drop the queue and the request log (between phases of one test). */
  reset(): void {
    this.adapter.reset()
  }
}

export const Config = ConfigSchema
export default TestLlm
