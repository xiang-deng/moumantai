/**
 * `mmtAppAgents` — one DSH agent per chat scope, with a residency policy.
 *
 * A scope (`home`, `app:<id>`, `edit:<draftId>`) is bound to exactly one DSH
 * session id, recorded in the control domain so the same conversation resumes
 * across evictions and host restarts. The agent itself is a live `AgentHandle`
 * that this service owns: it created it, so only it may dispose it.
 *
 * Residency (Config): `maxLiveAgents` live handles, `agentIdleMs` before an
 * idle one is evicted. Home is pinned — the launcher is always one message
 * away. Policy never touches a busy agent — one running a turn, or a tap's
 * command: the sweep and LRU eviction skip it (the cap is exceeded for as long
 * as the work lasts), so neither is ever cut in half and an open never waits
 * behind someone else's.
 *
 * Every lifecycle op on one scope — open, reset, forget, dispose — runs in that
 * scope's FIFO, so none of them can miss an open that is still in flight.
 *
 * Cross-plane: the mini-app plane never calls into here. It emits, and this
 * service listens (contract §2):
 *   - `moumantai/app/updating`  (awaited drain) — cancel and dispose the app's
 *     live handles BEFORE the data plane under them is swapped.
 *   - `moumantai/app/updated`   — the next lease resumes the same session, and
 *     the chat projection gets a divider marking the reload.
 *   - `moumantai/app/disposing` — the data plane under an app agent is going
 *     away (eviction, or the tail of an update); the agent goes with it,
 *     because its tools hold that plane's database.
 *   - `moumantai/app/removed`   — forget the scope entirely.
 */
import path from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { AgentHandle } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { SessionPersistenceNotFoundError } from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/cordis-plugin-timer'
import { appIdToScope, scopeToAppId } from '@moumantai/protocol'
import { createKeyedFifo } from '@moumantai/runtime'
import type { ActiveApp, BindingTarget, ControlDomainHandle } from '@moumantai/runtime'
import type {} from '@moumantai/runtime'
import '../message-source.ts'
import { settlesWithin } from '../settles-within.ts'
import { Receipts, RECEIPT_TTL_MS } from './receipts.ts'

export { Receipts, RECEIPT_TTL_MS, requestIdOf } from './receipts.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    mmtAppAgents: AppAgents
  }
}

const ConfigSchema = z
  .object({
    /** How many agents stay resident. Home does not count against eviction. */
    maxLiveAgents: z.number().int().positive().default(6),
    /** Idle time before a non-pinned agent is evicted. */
    agentIdleMs: z.number().int().nonnegative().default(300_000),
    /** How often the idle sweep runs. */
    sweepIntervalMs: z.number().int().positive().default(30_000),
    /** How long an accepted request id is kept. */
    receiptTtlMs: z.number().int().positive().default(RECEIPT_TTL_MS),
  })
  // A row with no `config:` block hands Cordis `undefined`; the whole schema
  // must therefore accept it and fall back to its own defaults.
  .prefault({})

/** Row config for `@moumantai/dsh/app-agents`. */
export type AppAgentsConfig = z.infer<typeof ConfigSchema>

/** The scope whose agent is never evicted. */
export const PINNED_SCOPE = 'home'

/**
 * How long one agent's dispose is waited for: the worst a reset, a shutdown or
 * an `app update` can be delayed per agent by a tool body that ignores its
 * signal.
 */
export const DISPOSE_GRACE_MS = 5_000

interface Live {
  handle: AgentHandle
  /** Bumped on every lease and every status change: an agent in use is never the idlest. */
  lastUsed: number
  /** The data plane an app agent's tools were composed against; absent for Home and drafts. */
  app?: ActiveApp
  /** Disposers for the chat attachment, receipt tracking and the status watch. */
  detach: Array<() => void>
}

export class AppAgents extends Service {
  static inject = [
    'agents',
    'agentDefaultModel',
    'sessionPersistence',
    'timer',
    'mmtActivator',
    'mmtAgentBinding',
    'mmtControlStore',
    'mmtChat',
  ]
  static Config = ConfigSchema

  private readonly live = new Map<string, Live>()
  private readonly control: ControlDomainHandle
  private readonly config: AppAgentsConfig
  /**
   * Each scope's lifecycle FIFO. Open, reset, forget and dispose all queue
   * here, so a reset that lands while an open is still composing runs AFTER
   * it, against the handle it produced — instead of finding nothing live,
   * rewriting the binding, and leaving the open to publish an agent on the
   * conversation the reset just left. Two concurrent opens are one open.
   */
  private readonly ops = createKeyedFifo()
  readonly receipts: Receipts

  constructor(ctx: Context, config?: Partial<AppAgentsConfig>) {
    super(ctx, 'mmtAppAgents')
    this.config = ConfigSchema.parse(config ?? {})
    this.control = ctx.mmtControlStore.domain
    this.receipts = new Receipts(ctx, this.control, this.config.receiptTtlMs)

    // Every timer callback below is a floating promise unless it carries its
    // own rejection handler: an unhandled rejection inside `ctx.interval` takes
    // the process down under Node's default policy, which would turn one failed
    // idle sweep into a host crash.
    ctx.effect(() =>
      ctx.interval(() => {
        this.sweepIdle().catch((err: unknown) => ctx.logger.error(err))
      }, this.config.sweepIntervalMs),
    )
    ctx.effect(() =>
      ctx.interval(
        () => {
          this.receipts.sweep().catch((err: unknown) => ctx.logger.error(err))
        },
        Math.max(this.config.receiptTtlMs / 24, 60_000),
      ),
    )

    // Contract §2. An update disposes the data plane under the agent, so every
    // handle for that app must be cancelled and torn down BEFORE that happens.
    ctx.on('moumantai/app/updating', async ({ appId }) => {
      await this.disposeScope(appIdToScope(appId), { cancel: true })
    })
    // Eviction disposes a data plane with no update around it, and an agent
    // left behind would run tools against a closed database. An update has
    // already disposed the agent in `updating`, so there this finds nothing.
    // Matched by build: an agent on a newer plane of the same build is only
    // reopened, never wrong.
    ctx.on('moumantai/app/disposing', ({ appId, generation }) => {
      const scope = appIdToScope(appId)
      if (this.live.get(scope)?.app?.generation !== generation) return
      this.disposeScope(scope, { cancel: true }).catch((err: unknown) => ctx.logger.error(err))
    })
    ctx.on('moumantai/app/updated', ({ appId }) => {
      // The binding row is untouched: the next lease resumes the SAME session,
      // and the divider tells the user why the assistant reloaded.
      this.ctx.mmtChat.bumpGeneration(appIdToScope(appId), 'updated')
    })
    ctx.on('moumantai/app/removed', ({ appId }) => {
      const scope = appIdToScope(appId)
      this.forget(scope)
        // The chat projection outlives the agent handle, so an uninstalled
        // app's fold has to be dropped explicitly or its scope keeps answering
        // `fetchOlder` with rows for code that no longer exists.
        .then(() => ctx.mmtChat.forget(scope))
        .catch((err: unknown) => ctx.logger.error(err))
    })

    // Owning the handles means owning their teardown. The disposer is awaited,
    // so every agent is drained and every listener removed before the services
    // below this one (the control store, the session store) unload.
    ctx.effect(() => () => this.disposeAll())
  }

  /** The live handle for a scope, without creating one. */
  peek(scope: string): AgentHandle | undefined {
    return this.live.get(scope)?.handle
  }

  /**
   * Resume the scope's agent only if it already HAS a session; never mint one.
   *
   * A device connecting to a fresh host process wants the transcript it left,
   * and the chat projection only has a window once the scope's agent is live
   * (`attach`). Looking must not create sessions, so a scope that never chatted
   * stays unbound and the caller publishes an empty window.
   *
   * @returns whether the scope is bound (live, or resumed here).
   */
  async ensureBound(scope: string): Promise<boolean> {
    if (this.live.has(scope)) return true
    if (this.control.table('scope_bindings').get(scope) === undefined) return false
    await this.getOrResume(scope)
    return true
  }

  /**
   * The scope's current conversation: its `scope_bindings` row's session id,
   * or `''` when the scope has never been bound.
   *
   * The ONE answer to "which conversation is this scope in". A reset rewrites
   * the row before any session for it exists, and `open()` runs exactly the
   * row's session — resuming it, or creating it under that same id — so this
   * never lags the conversation the next message will enter. It is what the
   * chat snapshot's `conversation_id` carries and what the stale-input door
   * check compares a claim against.
   *
   * @param scope - the chat scope.
   * @returns the conversation id, or `''`.
   */
  conversationOf(scope: string): string {
    return this.control.table('scope_bindings').get(scope)?.dshSessionId ?? ''
  }

  /** Every scope with a live agent right now. */
  listLive(): string[] {
    return [...this.live.keys()]
  }

  /** Whether an agent has claimed a chat message with this request id. */
  accepted(requestId: string): boolean {
    return this.receipts.has(requestId)
  }

  /**
   * The live agent for `scope`, resuming its bound session or creating one.
   * Concurrent callers share one in-flight creation.
   * @param scope - the chat scope.
   * @returns the owned handle.
   * @throws when the agent published without joining its preset.
   */
  async getOrResume(scope: string): Promise<AgentHandle> {
    // The fast path only while nothing is queued: a handle a pending reset is
    // about to dispose is not one to hand out.
    const existing = this.live.get(scope)
    if (existing !== undefined && !this.ops.has(scope)) {
      existing.lastUsed = Date.now()
      return existing.handle
    }
    return this.ops.run(scope, async () => {
      const live = this.live.get(scope)
      if (live === undefined) return this.open(scope)
      live.lastUsed = Date.now()
      return live.handle
    })
  }

  /**
   * Start a new conversation: cancel and dispose the live turn, mint a new
   * session id in the binding table, and mark the projection.
   * @param scope - the chat scope.
   */
  async reset(scope: string): Promise<void> {
    await this.ops.run(scope, async () => {
      await this.disposeLive(scope, { cancel: true })
      await this.control
        .table('scope_bindings')
        .put(scope, { scope, dshSessionId: String(this.mintSessionId(scope)) })
      this.ctx.mmtChat.bumpGeneration(scope, 'reset')
    })
  }

  /**
   * End a scope for good: cancel and dispose its live turn, then delete its
   * `scope_bindings` row, so the next `getOrResume` starts a new conversation
   * and `conversationOf` answers `''`. The session log is NOT deleted — it
   * stays on disk as the archive. Dropping the chat projection
   * (`mmtChat.forget`) is the caller's to do.
   * @param scope - the chat scope; a scope with no agent and no row is a no-op.
   */
  async forget(scope: string): Promise<void> {
    await this.ops.run(scope, async () => {
      await this.disposeLive(scope, { cancel: true })
      await this.control.table('scope_bindings').delete(scope)
    })
  }

  /** Dispose every live handle, and every one still opening (host shutdown). */
  async disposeAll(): Promise<void> {
    for (const scope of new Set([...this.live.keys(), ...this.ops.keys()])) {
      await this.disposeScope(scope, { cancel: true })
    }
  }

  // -------------------------------------------------------------------------

  private mintSessionId(scope: string): SessionId {
    return brandString<SessionId>(
      `mmt-${scope.replace(/[^a-zA-Z0-9._:-]/g, '-')}-${crypto.randomUUID()}`,
    )
  }

  /** Compose the scope's agent; the caller holds the scope's turn. */
  private async open(scope: string): Promise<AgentHandle> {
    await this.evictIfNeeded(scope)
    const target = this.targetFor(scope)
    // An edit agent's session works in its draft: DSH's file tools resolve
    // relative paths against the session's `cwd` and fence writes to it.
    const cwd =
      target.kind === 'edit' ? this.ctx.mmtAgentBinding.editDir(target.draftId) : undefined
    const table = this.control.table('scope_bindings')
    const binding = table.get(scope)
    const agentOptions = this.ctx.agentDefaultModel.currentSelection()
    // `agents.create` and `resume` await `setup` before they publish, so every
    // handle they return is one the binding composed.
    const setup = (agentCtx: Context) => this.ctx.mmtAgentBinding.install(agentCtx, target)

    let handle: AgentHandle
    if (binding === undefined) {
      handle = await this.create(scope, setup, agentOptions, cwd)
    } else {
      const resumeSessionId = brandString<SessionId>(binding.dshSessionId)
      try {
        handle = await this.ctx.agents.resume({ resumeSessionId, setup, agentOptions })
      } catch (error) {
        // P1: the jsonl backend materializes lazily, so a session that never ran
        // a turn — every binding a `reset` writes, until its first turn — has
        // no file to resume. It is created under the binding's OWN id: the row
        // is the scope's conversation (`conversationOf`), and a device may
        // already have been told it, so minting another here would make a
        // message stamped with the announced id read as stale.
        if (!isSessionMissing(error)) throw error
        this.ctx.logger.info(
          `no persisted session for scope "${scope}" (${binding.dshSessionId}); creating it`,
        )
        handle = await this.create(scope, setup, agentOptions, cwd, resumeSessionId)
      }
      if (!sameDir(handle.agent.session.header.cwd, cwd)) {
        // A session's `cwd` is fixed at creation, and an edit session made
        // before its draft was its workspace (or under a home that has moved)
        // would have DSH's file tools resolve and fence against the wrong
        // place. Its conversation starts over, as a reset's does.
        this.ctx.logger.info(`session for "${scope}" works outside its draft; starting a new one`)
        await handle.dispose()
        handle = await this.create(scope, setup, agentOptions, cwd)
        this.ctx.mmtChat.bumpGeneration(scope, 'reset')
        if (target.kind === 'edit') await this.ctx.mmtAgentBinding.editRestarted(target.draftId)
      }
    }

    const live: Live = {
      handle,
      lastUsed: Date.now(),
      ...(target.kind === 'app' ? { app: target.app } : {}),
      detach: [],
    }
    live.detach.push(
      this.ctx.mmtChat.attach(scope, handle.agent),
      this.receipts.attach(handle.agent.ctx),
      handle.agent.ctx.on('agent/status', () => {
        live.lastUsed = Date.now()
      }),
    )
    this.live.set(scope, live)
    return handle
  }

  /**
   * Create a session, record the binding, and materialize it (P1).
   * @param cwd - the session's working directory (an edit agent's draft), or
   *   `undefined` for none.
   * @param sessionId - the id to create under; a fresh one unless the binding
   *   already names one that was never materialized.
   */
  private async create(
    scope: string,
    setup: (agentCtx: Context) => Promise<void>,
    agentOptions: ReturnType<Context['agentDefaultModel']['currentSelection']>,
    cwd: string | undefined,
    sessionId: SessionId = this.mintSessionId(scope),
  ): Promise<AgentHandle> {
    const handle = await this.ctx.agents.create({
      sessionId,
      setup,
      agentOptions,
      ...(cwd === undefined ? {} : { meta: { cwd } }),
    })
    // Without this a resume before the first turn rejects with
    // SessionPersistenceNotFoundError (P1); flush() forces materialization.
    await this.ctx.sessionPersistence.flush()
    await this.control
      .table('scope_bindings')
      .put(scope, { scope, dshSessionId: String(sessionId) })
    return handle
  }

  private targetFor(scope: string): BindingTarget {
    if (scope === PINNED_SCOPE) return { kind: 'home' }
    if (scope.startsWith('edit:')) return { kind: 'edit', draftId: scope.slice(5) }
    const appId = scopeToAppId(scope) ?? scope
    const app = this.ctx.mmtActivator.peek(appId)
    if (app === undefined) throw new Error(`app not warm for ${scope}`)
    return { kind: 'app', app }
  }

  /** Dispose the live handle for one scope, in its turn; `cancel` aborts a running turn first. */
  private disposeScope(scope: string, options: { cancel: boolean }): Promise<void> {
    return this.ops.run(scope, () => this.disposeLive(scope, options))
  }

  /**
   * Residency's dispose, which leaves an owned agent alone — a running turn,
   * or a tap's command. Checked in the scope's turn: the agent may have
   * started work since it was picked.
   * @returns whether the agent was evicted.
   */
  private evict(scope: string): Promise<boolean> {
    return this.ops.run(scope, async () => {
      const live = this.live.get(scope)
      if (live === undefined || !unowned(live)) return false
      await this.disposeLive(scope, { cancel: false })
      return true
    })
  }

  /**
   * The dispose itself, bounded; the caller holds the scope's turn.
   *
   * DSH's `handle.dispose()` cancels the agent and then awaits `whenIdle()`,
   * which has no timeout and no signal — and the host's 120 s tool deadline
   * does NOT bound it: `dsh-tool-call-timeout-policy` awaits `next()` and
   * substitutes a result afterwards, so a tool body that ignores `ctx.signal`
   * runs for as long as it likes. Awaiting the dispose unconditionally would
   * hang host shutdown (`disposeAll()`), `app update` (the
   * `moumantai/app/updating` listener) and every reset on one uncooperative
   * tool.
   *
   * So the dispose gets {@link DISPOSE_GRACE_MS} and is then left to finish on
   * its own, with a warning. Walking away is safe: the cancel has already
   * cleared the inbox and aborted the turn's signal, the handle is no longer
   * listed, and the rest of DSH's teardown runs whenever the body returns.
   * What is NOT possible until then is resuming the same session — a reopen of
   * the scope (after an update, say) fails while the old one is still live.
   */
  private async disposeLive(scope: string, options: { cancel: boolean }): Promise<void> {
    const live = this.live.get(scope)
    if (live === undefined) return
    this.live.delete(scope)
    // `user`, not the `disposed` the handle would use: the turn this ends was
    // stopped on someone's behalf, and the first cause is the one recorded.
    if (options.cancel) live.handle.agent.cancel({ kind: 'user' })
    const disposed = live.handle.dispose()
    // Observed now, so a dispose that fails after we stopped waiting is a log
    // line rather than an unhandled rejection.
    disposed.catch((error: unknown) => {
      this.ctx.logger.warn('agent for %s failed to dispose: %s', scope, messageOf(error))
    })
    if (!(await settlesWithin(this.ctx, disposed, DISPOSE_GRACE_MS))) {
      this.ctx.logger.warn(
        `agent for ${scope} ignored cancel for ${String(DISPOSE_GRACE_MS)}ms; leaving it to finish`,
      )
    }
    for (const off of live.detach) off()
  }

  private async evictIfNeeded(incoming: string): Promise<void> {
    while (this.live.size >= this.config.maxLiveAgents) {
      const candidates = [...this.live.entries()]
        .filter(([scope, rec]) => scope !== PINNED_SCOPE && scope !== incoming && idle(rec))
        .sort((a, b) => a[1].lastUsed - b[1].lastUsed)
      let evicted = false
      for (const [scope] of candidates) {
        if (await this.evict(scope)) {
          evicted = true
          break
        }
      }
      // Everything else is busy: exceed the cap rather than wait on a turn or a tap.
      if (!evicted) return
    }
  }

  private async sweepIdle(): Promise<void> {
    const now = Date.now()
    for (const [scope, rec] of [...this.live.entries()]) {
      if (scope === PINNED_SCOPE || !idle(rec)) continue
      if (now - rec.lastUsed < this.config.agentIdleMs) continue
      await this.evict(scope)
    }
  }
}

/** Whether the agent is between turns — the cheap filter residency picks candidates by. */
function idle(live: Live): boolean {
  return live.handle.agent.status !== 'running'
}

/**
 * Whether nothing owns the agent: no turn and no maintenance task (a tap's
 * command runs as one). Residency's final word, asked in the scope's turn with
 * the dispose following synchronously.
 *
 * `status` alone cannot say: it reads `idle` while maintenance runs, and a
 * chat message sent during a tap waits in the inbox behind it — disposing
 * then would cut the tap and discard the message with the inbox. The test is
 * DSH's own admission rule instead: `runMaintenance` claims the idle phase and
 * throws synchronously when anything already holds it. The claim is a no-op
 * task, released on its own; the dispose that follows a `true` cancels it
 * first in any case.
 */
function unowned(live: Live): boolean {
  if (!idle(live)) return false
  try {
    void live.handle.agent.runMaintenance(async () => undefined)
    return true
  } catch {
    return false
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Whether a session's `cwd` is the one its scope wants: none for none, else
 * the same directory (`path.relative` compares case-insensitively on Windows,
 * as the filesystem does).
 */
function sameDir(actual: string | undefined, wanted: string | undefined): boolean {
  if (wanted === undefined || actual === undefined) return actual === wanted
  return path.relative(actual, wanted) === ''
}

/**
 * Whether a resume failure means "there is no such stored session".
 *
 * Typed, not text-matched. `instanceof` is the primary test; the `name` check
 * behind it covers the one case `instanceof` cannot — the loader importing
 * `dsh-session-persistence` natively while a test file gets its own copy
 * through vitest's pipeline, so the two see different class objects. Never a
 * message match: that would also swallow a corrupt-log or missing-artifact
 * failure and quietly start a NEW conversation, losing the user's history to
 * what is really a repair case.
 */
function isSessionMissing(error: unknown): boolean {
  if (error instanceof SessionPersistenceNotFoundError) return true
  return error instanceof Error && error.name === 'SessionPersistenceNotFoundError'
}

export const Config = ConfigSchema
export default AppAgents
