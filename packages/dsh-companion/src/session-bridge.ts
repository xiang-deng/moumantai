/**
 * `mmt-dsh-session-bridge` — in-process bridge exposing DSH Desktop / Web's
 * live coding sessions, progress, structured questions (`ctx.userQuestions`),
 * permission approvals (`ctx.approval`), follow-up prompts, and turn cancel
 * to Moumantai mini-apps (such as `agent-deck`) on Phone, Watch, and Glasses.
 *
 * Design:
 * - Zero hard required injections: if `sessionController` is absent (e.g.
 *   standalone `moumantai start` outside DSH Desktop/Web), the bridge reports
 *   `available: false` and remains a clean no-op.
 * - Co-exists peacefully with DSH Desktop/Web's own UI: intercepts
 *   `'approval/request'` and `'user-questions/request'` waterfalls with
 *   `{ prepend: true, global: true }` and races downstream Desktop UI against
 *   remote Moumantai answers so whichever human responds first wins.
 * - Preserves fail-closed semantics in headless environments when neither a
 *   Desktop UI nor an active remote Moumantai consumer is present.
 */

import crypto from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'

export const name = 'mmt-dsh-session-bridge'
export const inject: string[] = []

export const DSH_SESSION_BRIDGE_SYMBOL = Symbol.for('moumantai.dshSessionBridge')

export interface DshBridgedQuestionOption {
  label: string
  description?: string
}

export interface DshBridgedInteraction {
  interaction_key: string
  session_id: string
  kind: 'question' | 'approval'
  title: string
  prompt: string
  options: DshBridgedQuestionOption[]
  call_id?: string
  question_id?: string
  tool_name?: string
  risk_level: 'low' | 'medium' | 'high'
  created_at: string
  source: 'live-waterfall' | 'continued-projection'
}

export interface DshBridgedStep {
  tool: string
  detail: string
  status: 'done' | 'running' | 'error'
}

export interface DshBridgedTurn {
  role: 'user' | 'agent'
  text: string
  at: string
}

export interface DshBridgedSession {
  session_id: string
  title: string
  repo_name: string
  cwd: string
  status: 'waiting_question' | 'waiting_approval' | 'running' | 'done' | 'idle'
  summary: string
  last_tool: string
  recent_steps: DshBridgedStep[]
  turns: DshBridgedTurn[]
  last_assistant_note: string | null
  last_activity_at: string
  interactions: DshBridgedInteraction[]
}

export interface DshSessionBridge {
  readonly available: boolean
  listSessions(): Promise<DshBridgedSession[]>
  answerQuestion(opts: {
    interactionKey: string
    sessionId: string
    answer: string
    custom?: string
    callId?: string
    questionId?: string
  }): Promise<{ ok: boolean; message: string }>
  decideApproval(opts: {
    interactionKey: string
    sessionId: string
    allow: boolean
    reason?: string
  }): Promise<{ ok: boolean; message: string }>
  sendFollowUp(opts: {
    sessionId: string
    prompt: string
    mode?: 'queue' | 'steer'
  }): Promise<{ ok: boolean; message: string }>
  cancelSession(opts: { sessionId: string }): Promise<{ ok: boolean; message: string }>
}

// ── Structural DSH service interfaces (avoids tight peer-dep coupling) ───────

interface DshSessionSummaryLike {
  readonly sessionId: string
  readonly updatedAt: number
  readonly running: boolean
  readonly blank?: boolean
  readonly origin?: string
  readonly cwd?: string
  readonly projections?: {
    readonly values?: Record<string, unknown>
  }
}

interface DshWireEventLike {
  readonly type: string
  readonly seq: number
  readonly time: number
  readonly data: unknown
}

interface DshSessionControllerLike {
  list(
    req: Record<string, never>,
    signal: AbortSignal,
  ): Promise<{ readonly items: readonly DshSessionSummaryLike[] }>
  events(
    req: {
      readonly address: { readonly kind: 'session'; readonly sessionId: string }
      readonly maxMessages?: number
    },
    signal: AbortSignal,
  ): Promise<{
    readonly records: readonly { readonly type: string; readonly event: DshWireEventLike }[]
  }>
  projections(
    req: { readonly sessionId: string },
    signal: AbortSignal,
  ): Promise<{ readonly values?: Record<string, unknown> } | null>
  resolveAgent(
    sessionId: string,
  ): Promise<{ readonly agent: unknown } | { readonly error: unknown }>
  prompt(
    req: {
      readonly requestId: string
      readonly sessionId: string
      readonly mode: 'queue' | 'steer'
      readonly content: readonly { readonly type: 'text'; readonly text: string }[]
    },
    signal: AbortSignal,
  ): Promise<{ readonly accepted: boolean }>
  cancel(req: { readonly sessionId: string }): { readonly accepted: boolean }
}

interface DshQuestionOptionLike {
  readonly label: string
  readonly description?: string
}

interface DshQuestionItemLike {
  readonly id: string
  readonly question: string
  readonly detail?: string
  readonly header?: string
  readonly options?: readonly DshQuestionOptionLike[]
  readonly multiSelect?: boolean
  readonly intent?: {
    readonly kind: string
    readonly approve?: string
    readonly reject?: string
    readonly always?: string
  }
}

interface DshQuestionAnswerItem {
  id: string
  selected: string[]
  custom?: string
}

interface DshQuestionAnswer {
  answers: DshQuestionAnswerItem[]
}

interface DshUserQuestionServiceLike {
  answer(agent: unknown, callId: string, answer: DshQuestionAnswer): boolean
}

interface DshApprovalReqLike {
  readonly agent?: {
    readonly id?: string
    readonly session?: { readonly header?: { readonly id?: string } }
  }
  readonly toolName: string
  readonly callId?: string
  readonly reason?: string
  readonly displayReason?: { readonly en?: string }
  readonly signal?: AbortSignal
}

interface DshQuestionReqLike {
  readonly questions: readonly DshQuestionItemLike[]
  readonly agent?: {
    readonly id?: string
    readonly session?: { readonly header?: { readonly id?: string } }
  }
  readonly signal?: AbortSignal
  readonly wait?: { readonly callId?: string; readonly timed?: boolean }
}

type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'

interface PendingLiveApproval {
  interaction: DshBridgedInteraction
  resolve: (outcome: ApprovalOutcome) => void
}

interface PendingLiveQuestion {
  interaction: DshBridgedInteraction
  questions: readonly DshQuestionItemLike[]
  resolve: (answer: DshQuestionAnswer) => void
  reject: (err: unknown) => void
}

const MAX_SESSIONS = 12
const CALL_TIMEOUT_MS = 4_000
const ACTIVE_POLL_WINDOW_MS = 60_000

const HIGH_RISK_RE =
  /\b(git\s+push|git\s+reset\s+--hard|rm\s+-rf|rm\s+|sudo|drop\s+table|delete\s+from|chmod\s+777|npm\s+publish)\b|\.env(\.[a-z0-9_-]+)?\b/i
const LOW_RISK_TOOLS = new Set([
  'read',
  'read_file',
  'glob',
  'grep',
  'ls',
  'list_dir',
  'search',
  'view',
])

function ellipsize(input: string, max: number): string {
  const clean = input.replace(/\s+/g, ' ').trim()
  if (clean.length <= max) return clean
  return `${clean.slice(0, Math.max(1, max - 1))}…`
}

function repoFromCwd(cwd: string | undefined): string {
  if (!cwd) return 'DSH'
  const cleaned = cwd.replace(/[\\/]+$/, '')
  const parts = cleaned.split(/[\\/]/)
  return parts[parts.length - 1] || 'DSH'
}

function classifyApprovalRisk(toolName: string, reason: string): 'low' | 'medium' | 'high' {
  const combined = `${toolName} ${reason}`
  if (HIGH_RISK_RE.test(combined)) return 'high'
  if (LOW_RISK_TOOLS.has(toolName.toLowerCase())) return 'low'
  return 'medium'
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined
}

function extractTextFromBlocks(content: unknown): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    const rec = asRecord(block)
    if (rec?.['type'] === 'text' && typeof rec['text'] === 'string' && rec['text'].trim()) {
      parts.push(rec['text'].trim())
    }
  }
  return parts.join('\n').trim()
}

function formatToolDetail(name: string, rawArgs: string): string {
  try {
    const parsed = asRecord(JSON.parse(rawArgs))
    if (parsed) {
      const cmd = parsed['command'] ?? parsed['cmd']
      if (typeof cmd === 'string' && cmd.trim()) return ellipsize(cmd, 64)
      const fp =
        parsed['file_path'] ??
        parsed['path'] ??
        parsed['target_file'] ??
        parsed['pattern'] ??
        parsed['query']
      if (typeof fp === 'string' && fp.trim()) {
        const short = fp.split(/[\\/]/).slice(-2).join('/')
        return ellipsize(short, 64)
      }
    }
  } catch {
    // rawArgs may be partial or non-JSON
  }
  return ellipsize(rawArgs || name, 56)
}

function sessionIdOfAgent(agent: DshApprovalReqLike['agent']): string {
  return agent?.session?.header?.id ?? agent?.id ?? 'unknown'
}

function isHumanUserMessage(data: Record<string, unknown>): boolean {
  const source = asRecord(data['source'])
  if (!source) return true
  const kind = source['kind']
  return (
    kind === 'user' || kind === 'user-rpc' || kind === 'tui' || kind === 'cli' || kind === undefined
  )
}

function parseSessionEvents(
  records: readonly { readonly type: string; readonly event: DshWireEventLike }[],
): {
  turns: DshBridgedTurn[]
  recent_steps: DshBridgedStep[]
  last_tool: string
  last_assistant_note: string | null
  summary: string
} {
  const turns: DshBridgedTurn[] = []
  const stepsByCallId = new Map<string, DshBridgedStep>()
  const stepOrder: DshBridgedStep[] = []
  let lastTool = ''
  let lastAssistantNote: string | null = null

  for (const rec of records) {
    if (rec.type !== 'event') continue
    const ev = rec.event
    const data = asRecord(ev.data)
    if (!data) continue
    const at = new Date(ev.time || Date.now()).toISOString()

    if (ev.type === 'user/message') {
      if (!isHumanUserMessage(data)) continue
      const text = extractTextFromBlocks(data['content'])
      if (!text) continue
      turns.push({ role: 'user', text: ellipsize(text, 600), at })
    } else if (ev.type === 'assistant/message') {
      const msg = asRecord(data['message'])
      const text = extractTextFromBlocks(msg?.['content'])
      if (!text) continue
      lastAssistantNote = ellipsize(text, 400)
      turns.push({ role: 'agent', text: ellipsize(text, 600), at })
    } else if (ev.type === 'tool/call') {
      const toolName = typeof data['name'] === 'string' ? data['name'] : 'tool'
      const rawArgs = typeof data['arguments'] === 'string' ? data['arguments'] : ''
      const callId = typeof data['callId'] === 'string' ? data['callId'] : `${ev.seq}`
      lastTool = toolName
      const step: DshBridgedStep = {
        tool: toolName,
        detail: formatToolDetail(toolName, rawArgs),
        status: 'running',
      }
      stepsByCallId.set(callId, step)
      stepOrder.push(step)
    } else if (ev.type === 'tool/result') {
      const msg = asRecord(data['message'])
      const callId = typeof msg?.['toolCallId'] === 'string' ? msg['toolCallId'] : undefined
      const isErr = msg?.['isError'] === true || data['error'] !== undefined
      if (callId && stepsByCallId.has(callId)) {
        stepsByCallId.get(callId)!.status = isErr ? 'error' : 'done'
      }
    }
  }

  const recentSteps = stepOrder.slice(-6)
  const recentTurns = turns.slice(-6)
  const latestStep = recentSteps[recentSteps.length - 1]
  const summary = lastAssistantNote
    ? ellipsize(lastAssistantNote, 84)
    : latestStep
      ? ellipsize(`${latestStep.tool}: ${latestStep.detail}`, 84)
      : 'Active DSH session'

  return {
    turns: recentTurns,
    recent_steps: recentSteps,
    last_tool: lastTool,
    last_assistant_note: lastAssistantNote,
    summary,
  }
}

function extractTitle(
  projections: Record<string, unknown> | undefined,
  fallbackRepo: string,
): string {
  const titleVal = projections?.['sessionTitle']
  if (typeof titleVal === 'string' && titleVal.trim()) return ellipsize(titleVal, 64)
  const titleObj = asRecord(titleVal)
  if (typeof titleObj?.['title'] === 'string' && titleObj['title'].trim()) {
    return ellipsize(titleObj['title'], 64)
  }
  return fallbackRepo
}

function extractContinuedQuestions(
  sessionId: string,
  projections: Record<string, unknown> | undefined,
): DshBridgedInteraction[] {
  const uq = asRecord(projections?.['userQuestions'])
  const active = uq?.['active']
  if (!Array.isArray(active)) return []

  const results: DshBridgedInteraction[] = []
  for (const rawItem of active) {
    const item = asRecord(rawItem)
    if (!item || item['state'] !== 'continued') continue
    const callId = typeof item['callId'] === 'string' ? item['callId'] : undefined
    const questions = Array.isArray(item['questions'])
      ? (item['questions'] as DshQuestionItemLike[])
      : []
    const first = questions[0]
    if (!callId || !first || typeof first.question !== 'string') continue

    const options: DshBridgedQuestionOption[] = Array.isArray(first.options)
      ? first.options.slice(0, 6).map((o) => ({
          label: ellipsize(String(o.label), 140),
          ...(typeof o.description === 'string' && o.description.trim()
            ? { description: ellipsize(o.description, 200) }
            : {}),
        }))
      : []

    const fullPrompt = first.detail?.trim()
      ? `${first.question.trim()}\n${first.detail.trim()}`
      : first.question

    results.push({
      interaction_key: `dsh:cq:${sessionId}:${callId}`,
      session_id: sessionId,
      kind: first.intent?.kind === 'approval' ? 'approval' : 'question',
      title: ellipsize(first.header || 'Question', 40),
      prompt: ellipsize(fullPrompt, 800),
      options,
      call_id: callId,
      question_id: first.id,
      risk_level: first.intent?.kind === 'approval' ? 'medium' : 'low',
      created_at: new Date().toISOString(),
      source: 'continued-projection',
    })
  }
  return results
}

function buildQuestionAnswer(
  questions: readonly DshQuestionItemLike[],
  chosen: string,
  custom?: string,
  targetQuestionId?: string,
): DshQuestionAnswer {
  const trimmedCustom = custom?.trim()
  const answers: DshQuestionAnswerItem[] = questions.map((q, idx) => {
    const isTarget = targetQuestionId ? q.id === targetQuestionId : idx === 0
    if (!isTarget) {
      const fallback = q.options?.[0]?.label
      return fallback
        ? { id: q.id, selected: [fallback] }
        : { id: q.id, selected: [], custom: trimmedCustom || chosen }
    }
    const matchingOption = q.options?.find((o) => o.label.toLowerCase() === chosen.toLowerCase())
    if (matchingOption) {
      return {
        id: q.id,
        selected: [matchingOption.label],
        ...(trimmedCustom ? { custom: trimmedCustom } : {}),
      }
    }
    return {
      id: q.id,
      selected: [],
      custom: trimmedCustom || chosen,
    }
  })
  return { answers }
}

function withTimeoutSignal(ms: number): AbortSignal {
  return AbortSignal.timeout(ms)
}

/**
 * Create and register the DSH-native session bridge on `ctx`.
 * Exported as a helper so unit tests can instantiate it against mocked Cordis contexts.
 */
export function createDshSessionBridge(ctx: Context): DshSessionBridge {
  const pendingApprovals = new Map<string, PendingLiveApproval>()
  const pendingQuestions = new Map<string, PendingLiveQuestion>()
  let lastPolledAt = 0

  const getService = <T>(key: string): T | undefined => {
    const raw = ctx as unknown as { get?: (k: string) => unknown } & Record<string, unknown>
    const viaGet = raw.get?.(key)
    return (viaGet !== undefined ? viaGet : raw[key]) as T | undefined
  }

  const getController = (): DshSessionControllerLike | undefined =>
    getService<DshSessionControllerLike>('sessionController')

  const getUserQuestions = (): DshUserQuestionServiceLike | undefined =>
    getService<DshUserQuestionServiceLike>('userQuestions')

  const hasActiveRemoteConsumer = (): boolean => {
    if (Date.now() - lastPolledAt <= ACTIVE_POLL_WINDOW_MS) return true
    const devServer = getService<{ connectedDevices?: readonly string[] }>('mmtDeviceServer')
    return Array.isArray(devServer?.connectedDevices) && devServer.connectedDevices.length > 0
  }

  // ── 1. Intercept live `approval/request` waterfall ────────────────────────
  const disposeApproval = (
    ctx as unknown as {
      on: (
        event: string,
        listener: (
          req: DshApprovalReqLike,
          next: () => Promise<ApprovalOutcome>,
        ) => Promise<ApprovalOutcome>,
        opts: { prepend: boolean; global: boolean },
      ) => () => void
    }
  ).on(
    'approval/request',
    async (req, next) => {
      const sessionId = sessionIdOfAgent(req.agent)
      const id = crypto.randomBytes(6).toString('hex')
      const interactionKey = `dsh:a:${id}`
      const reason = req.displayReason?.en || req.reason || `Run ${req.toolName}`

      let settled = false
      let resolveRemote!: (outcome: ApprovalOutcome) => void
      const remotePromise = new Promise<ApprovalOutcome>((resolve) => {
        resolveRemote = resolve
      })

      const interaction: DshBridgedInteraction = {
        interaction_key: interactionKey,
        session_id: sessionId,
        kind: 'approval',
        title: ellipsize(req.toolName || 'Approval', 32),
        prompt: ellipsize(reason, 160),
        options: [],
        ...(req.callId ? { call_id: req.callId } : {}),
        tool_name: req.toolName,
        risk_level: classifyApprovalRisk(req.toolName, reason),
        created_at: new Date().toISOString(),
        source: 'live-waterfall',
      }

      pendingApprovals.set(interactionKey, {
        interaction,
        resolve: (outcome) => {
          if (settled) return
          settled = true
          pendingApprovals.delete(interactionKey)
          resolveRemote(outcome)
        },
      })

      const cleanup = (): void => {
        pendingApprovals.delete(interactionKey)
      }

      const abortPromise = req.signal
        ? new Promise<ApprovalOutcome>((resolve) => {
            if (req.signal!.aborted) {
              resolve('cancelled')
              return
            }
            req.signal!.addEventListener('abort', () => resolve('cancelled'), { once: true })
          })
        : null

      const downstreamPromise = Promise.resolve()
        .then(() => next())
        .then((outcome): Promise<ApprovalOutcome> | ApprovalOutcome => {
          // If no Desktop browser client answered (`unavailable`), keep waiting
          // for Moumantai Phone/Watch/Glasses when a remote consumer is active.
          if (outcome === 'unavailable' && hasActiveRemoteConsumer() && !settled) {
            return new Promise<ApprovalOutcome>(() => {
              // stay pending; remotePromise or abortPromise will settle the race
            })
          }
          return outcome
        })
        .catch((): ApprovalOutcome => 'unavailable')

      try {
        const racers: Promise<ApprovalOutcome>[] = [remotePromise, downstreamPromise]
        if (abortPromise) racers.push(abortPromise)
        const winner = await Promise.race(racers)
        settled = true
        return winner
      } finally {
        cleanup()
      }
    },
    { prepend: true, global: true },
  )

  // ── 2. Intercept live `user-questions/request` waterfall ──────────────────
  const disposeQuestions = (
    ctx as unknown as {
      on: (
        event: string,
        listener: (
          req: DshQuestionReqLike,
          next: () => Promise<DshQuestionAnswer>,
        ) => Promise<DshQuestionAnswer>,
        opts: { prepend: boolean; global: boolean },
      ) => () => void
    }
  ).on(
    'user-questions/request',
    async (req, next) => {
      const first = req.questions?.[0]
      if (!first) return next()

      const sessionId = sessionIdOfAgent(req.agent)
      const id = req.wait?.callId || crypto.randomBytes(6).toString('hex')
      const interactionKey = `dsh:q:${id}`

      const options: DshBridgedQuestionOption[] = Array.isArray(first.options)
        ? first.options.slice(0, 6).map((o) => ({
            label: ellipsize(String(o.label), 140),
            ...(typeof o.description === 'string' && o.description.trim()
              ? { description: ellipsize(o.description, 200) }
              : {}),
          }))
        : []

      let settled = false
      let resolveRemote!: (ans: DshQuestionAnswer) => void
      let rejectRemote!: (err: unknown) => void
      const remotePromise = new Promise<DshQuestionAnswer>((resolve, reject) => {
        resolveRemote = resolve
        rejectRemote = reject
      })

      const isApprovalIntent = first.intent?.kind === 'approval'
      const fullPrompt = first.detail?.trim()
        ? `${first.question.trim()}\n${first.detail.trim()}`
        : first.question
      const interaction: DshBridgedInteraction = {
        interaction_key: interactionKey,
        session_id: sessionId,
        kind: isApprovalIntent ? 'approval' : 'question',
        title: ellipsize(first.header || (isApprovalIntent ? 'Approval' : 'Question'), 40),
        prompt: ellipsize(fullPrompt, 800),
        options,
        ...(req.wait?.callId ? { call_id: req.wait.callId } : {}),
        question_id: first.id,
        risk_level: isApprovalIntent ? 'medium' : 'low',
        created_at: new Date().toISOString(),
        source: 'live-waterfall',
      }

      pendingQuestions.set(interactionKey, {
        interaction,
        questions: req.questions,
        resolve: (ans) => {
          if (settled) return
          settled = true
          pendingQuestions.delete(interactionKey)
          resolveRemote(ans)
        },
        reject: (err) => {
          if (settled) return
          settled = true
          pendingQuestions.delete(interactionKey)
          rejectRemote(err)
        },
      })

      const abortPromise = req.signal
        ? new Promise<DshQuestionAnswer>((_resolve, reject) => {
            const failAbort = (): void => reject(req.signal?.reason ?? new Error('ASK_ABORTED'))
            if (req.signal!.aborted) {
              failAbort()
              return
            }
            req.signal!.addEventListener('abort', failAbort, { once: true })
          })
        : null

      const downstreamPromise = Promise.resolve()
        .then(() => next())
        .catch((err: unknown): Promise<DshQuestionAnswer> => {
          const code = asRecord(err)?.['code']
          // When no Desktop UI is connected (`NO_PROVIDER`), keep waiting for
          // Moumantai Phone/Watch/Glasses if a remote consumer is active.
          if (code === 'NO_PROVIDER' && hasActiveRemoteConsumer() && !settled) {
            return new Promise<DshQuestionAnswer>(() => {
              // remotePromise or abortPromise will settle the race
            })
          }
          return Promise.reject(err)
        })

      try {
        const racers: Promise<DshQuestionAnswer>[] = [remotePromise, downstreamPromise]
        if (abortPromise) racers.push(abortPromise)
        const answer = await Promise.race(racers)
        settled = true
        return answer
      } finally {
        pendingQuestions.delete(interactionKey)
      }
    },
    { prepend: true, global: true },
  )

  const bridge: DshSessionBridge = {
    get available(): boolean {
      return getController() !== undefined
    },

    async listSessions(): Promise<DshBridgedSession[]> {
      lastPolledAt = Date.now()
      const controller = getController()
      if (!controller) return []

      const listed = await controller.list({}, withTimeoutSignal(CALL_TIMEOUT_MS))
      const visible = listed.items
        .filter((item) => !item.blank && item.origin !== 'subagent')
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, MAX_SESSIONS)

      const sessions = await Promise.all(
        visible.map(async (item): Promise<DshBridgedSession> => {
          const repoName = repoFromCwd(item.cwd)

          const [page, proj] = await Promise.all([
            controller
              .events(
                { address: { kind: 'session', sessionId: item.sessionId }, maxMessages: 16 },
                withTimeoutSignal(CALL_TIMEOUT_MS),
              )
              .catch(() => ({
                records: [] as readonly { type: string; event: DshWireEventLike }[],
              })),
            controller
              .projections({ sessionId: item.sessionId }, withTimeoutSignal(CALL_TIMEOUT_MS))
              .catch(() => null),
          ])

          const projValues = proj?.values ?? item.projections?.values
          const parsed = parseSessionEvents(page.records)
          const title = extractTitle(projValues, repoName)

          const liveInteractions: DshBridgedInteraction[] = []
          const seenKeys = new Set<string>()

          for (const entry of pendingQuestions.values()) {
            if (entry.interaction.session_id === item.sessionId) {
              liveInteractions.push(entry.interaction)
              seenKeys.add(entry.interaction.interaction_key)
            }
          }
          for (const entry of pendingApprovals.values()) {
            if (entry.interaction.session_id === item.sessionId) {
              liveInteractions.push(entry.interaction)
              seenKeys.add(entry.interaction.interaction_key)
            }
          }
          for (const cont of extractContinuedQuestions(item.sessionId, projValues)) {
            if (!seenKeys.has(cont.interaction_key)) {
              liveInteractions.push(cont)
            }
          }

          const hasQuestion = liveInteractions.some((i) => i.kind === 'question')
          const hasApproval = liveInteractions.some((i) => i.kind === 'approval')
          const status: DshBridgedSession['status'] = hasQuestion
            ? 'waiting_question'
            : hasApproval
              ? 'waiting_approval'
              : item.running
                ? 'running'
                : parsed.turns.length > 0
                  ? 'done'
                  : 'idle'

          const firstInteraction = liveInteractions[0]
          const summary = firstInteraction ? ellipsize(firstInteraction.prompt, 84) : parsed.summary

          return {
            session_id: item.sessionId,
            title,
            repo_name: title !== repoName ? title : repoName,
            cwd: item.cwd ?? '',
            status,
            summary,
            last_tool: parsed.last_tool,
            recent_steps: parsed.recent_steps,
            turns: parsed.turns,
            last_assistant_note: parsed.last_assistant_note,
            last_activity_at: new Date(item.updatedAt || Date.now()).toISOString(),
            interactions: liveInteractions,
          }
        }),
      )

      return sessions
    },

    async answerQuestion(opts) {
      lastPolledAt = Date.now()
      // 1. Live in-flight waterfall question
      const live = pendingQuestions.get(opts.interactionKey)
      if (live) {
        const answer = buildQuestionAnswer(
          live.questions,
          opts.answer,
          opts.custom,
          opts.questionId,
        )
        live.resolve(answer)
        return {
          ok: true,
          message: `Answered "${ellipsize(opts.custom || opts.answer, 48)}" in live DSH session.`,
        }
      }

      // 2. Persisted `continued` timed question via `ctx.userQuestions.answer(...)`
      const controller = getController()
      const userQuestions = getUserQuestions()
      if (!controller || !userQuestions) {
        return {
          ok: false,
          message: 'DSH session controller or userQuestions service is unavailable.',
        }
      }

      const callId = opts.callId
      if (!callId) {
        return { ok: false, message: 'Question is no longer waiting for an answer.' }
      }

      const proj = await controller
        .projections({ sessionId: opts.sessionId }, withTimeoutSignal(CALL_TIMEOUT_MS))
        .catch(() => null)
      const uq = asRecord(proj?.values?.['userQuestions'])
      const active = Array.isArray(uq?.['active']) ? uq['active'] : []
      const match = active.find((a) => asRecord(a)?.['callId'] === callId)
      const questions = (asRecord(match)?.['questions'] as DshQuestionItemLike[] | undefined) ?? [
        { id: opts.questionId || 'q1', question: '' },
      ]

      const resolved = await controller.resolveAgent(opts.sessionId)
      if (!('agent' in resolved)) {
        return { ok: false, message: 'Could not activate live DSH agent to deliver answer.' }
      }

      const answer = buildQuestionAnswer(questions, opts.answer, opts.custom, opts.questionId)
      const accepted = userQuestions.answer(resolved.agent, callId, answer)
      return accepted
        ? {
            ok: true,
            message: `Steered answer "${ellipsize(opts.custom || opts.answer, 48)}" into DSH session.`,
          }
        : { ok: false, message: 'Question was already answered or closed in DSH.' }
    },

    async decideApproval(opts) {
      lastPolledAt = Date.now()
      // 1. Live `approval/request` waterfall entry
      const liveApproval = pendingApprovals.get(opts.interactionKey)
      if (liveApproval) {
        liveApproval.resolve(opts.allow ? 'allowed-once' : 'rejected')
        return {
          ok: true,
          message: opts.allow ? 'Approved in live DSH session.' : 'Denied in live DSH session.',
        }
      }

      // 2. Live `user-questions/request` with `intent.kind === 'approval'`
      const liveQuestion = pendingQuestions.get(opts.interactionKey)
      if (liveQuestion) {
        const first = liveQuestion.questions[0]
        const label = opts.allow
          ? first?.intent?.approve || first?.options?.[0]?.label || 'Allow'
          : first?.intent?.reject || first?.options?.[1]?.label || 'Deny'
        liveQuestion.resolve(buildQuestionAnswer(liveQuestion.questions, label))
        return {
          ok: true,
          message: opts.allow
            ? `Approved (${label}) in DSH session.`
            : `Denied (${label}) in DSH session.`,
        }
      }

      return { ok: false, message: 'Approval request is no longer pending in DSH.' }
    },

    async sendFollowUp(opts) {
      lastPolledAt = Date.now()
      const controller = getController()
      if (!controller) {
        return { ok: false, message: 'DSH session controller is unavailable.' }
      }
      const trimmed = opts.prompt.trim()
      if (!trimmed) return { ok: false, message: 'Follow-up prompt cannot be empty.' }

      await controller.prompt(
        {
          requestId: `mmt-${crypto.randomUUID()}`,
          sessionId: opts.sessionId,
          mode: opts.mode ?? 'queue',
          content: [{ type: 'text', text: trimmed }],
        },
        withTimeoutSignal(10_000),
      )
      return { ok: true, message: `Sent follow-up to DSH session.` }
    },

    async cancelSession(opts) {
      lastPolledAt = Date.now()
      const controller = getController()
      if (!controller) {
        return { ok: false, message: 'DSH session controller is unavailable.' }
      }
      // Also reject any live pending approvals for this session so nothing hangs
      for (const [key, entry] of pendingApprovals.entries()) {
        if (entry.interaction.session_id === opts.sessionId) {
          entry.resolve('cancelled')
          pendingApprovals.delete(key)
        }
      }
      controller.cancel({ sessionId: opts.sessionId })
      return { ok: true, message: 'Cancelled active DSH turn.' }
    },
  }

  const globalBag = globalThis as Record<PropertyKey, unknown>
  globalBag[DSH_SESSION_BRIDGE_SYMBOL] = bridge

  ctx.effect(() => () => {
    disposeApproval()
    disposeQuestions()
    for (const entry of pendingApprovals.values()) entry.resolve('cancelled')
    pendingApprovals.clear()
    for (const entry of pendingQuestions.values()) entry.reject(new Error('ASK_ABORTED'))
    pendingQuestions.clear()
    if (globalBag[DSH_SESSION_BRIDGE_SYMBOL] === bridge) {
      delete globalBag[DSH_SESSION_BRIDGE_SYMBOL]
    }
  })

  return bridge
}

export function apply(ctx: Context): void {
  createDshSessionBridge(ctx)
  ctx.logger?.debug?.('moumantai DSH session bridge active')
}
