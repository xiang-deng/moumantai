/**
 * P16, as a DSH-bump tripwire.
 *
 * `@moumantai/dsh-test-llm` is the reason every composition test in this repo
 * runs with no network, no key and no model. It rests on three chunk-protocol
 * facts that a DSH bump could move:
 *
 *  - `LlmAdapter`'s only abstract member is `stream()`, so a ~40-line subclass
 *    registered with `ctx.llm.registerAdapter([route], adapter)` completes a
 *    full turn;
 *  - the minimum text response is
 *    `block-start → text-delta → block-end → usage → finish{stop}`, and
 *    `assistant/message` carries it at `event.data.message.content`;
 *  - a tool call is scripted as `block-start(tool-call) → tool-call-delta →
 *    block-end(tool-call) → finish{tool-calls}`, and the loop then dispatches
 *    the tool and comes back for the next scripted response.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { bootTestHost, type TestHost } from '@moumantai/test-support'

let host: TestHost | undefined

afterEach(async () => {
  await host?.dispose()
  host = undefined
})

const prompt = (text: string) =>
  createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })

describe('P16 — scripted LLM', () => {
  it('completes a turn and exposes the assembled request', async () => {
    host = await bootTestHost({ reply: 'MOCK-REPLY-OK' })
    const { ctx, agentCtx } = host
    const handle = await agentCtx.agents.create({
      sessionId: brandString<SessionId>(`p16-${crypto.randomUUID()}`),
      agentOptions: ctx.agentDefaultModel.currentSelection(),
    })
    try {
      handle.agent.followup(prompt('say the magic words'))
      await handle.agent.whenIdle()

      const types = handle.agent.session.snapshotEvents().map((e) => e.type)
      expect(types).toContain('turn/start')
      expect(types).toContain('user/message')
      expect(types).toContain('assistant/message')
      expect(types).toContain('turn/end')

      const assistant = handle.agent.session
        .snapshotEvents()
        .filter((e) => e.type === 'assistant/message')
      // The payload is `event.data.message.content`, not `event.data.content`.
      expect(assistant[0]!.data.message.content).toEqual([{ type: 'text', text: 'MOCK-REPLY-OK' }])

      // `stream()` receives the whole GenerateOptions, so a test can assert on
      // the system prompt and the tool schemas a preset contributed.
      const request = ctx.mmtTestLlm.lastRequest()
      expect(request?.provider).toBe('mock')
      expect(request?.model).toBe('mock')
      // The user's prompt is in the request — but NOT last: `dsh-time-context`
      // appends its clock line after it at every pre-step.
      expect(request?.messages.flatMap((m) => m.content)).toContainEqual({
        type: 'text',
        text: 'say the magic words',
      })
      const lastMsg = request?.messages.at(-1)
      expect(lastMsg?.source?.kind).toBe('time-context')
      // A preset-less agent contributes no prompt sections, so its system
      // message carries no content blocks.
      const systemText = (request?.messages ?? [])
        .filter((m) => m.role === 'system')
        .flatMap((m) => m.content)
        .filter((b) => b.type === 'text')
        .map((b) => b.text)
        .join('')
      expect(systemText).toBe('')
    } finally {
      await handle.dispose()
    }

    // The Home agent DOES join a preset and register sections, so its request
    // carries a non-empty system prompt: the adapter sees exactly what the loop built.
    const home = await ctx.mmtAppAgents.getOrResume('home')
    home.agent.followup(prompt('and now with a preset'))
    await home.agent.whenIdle()
    const homeSystem = (ctx.mmtTestLlm.lastRequest()?.messages ?? [])
      .filter((m) => m.role === 'system')
      .flatMap((m) => m.content)
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('')
    expect(homeSystem.length).toBeGreaterThan(0)
  }, 180_000)

  it('scripts a tool call, and the loop dispatches it before the next response', async () => {
    host = await bootTestHost()
    const { ctx, agentCtx } = host
    let ran = 0
    const offTool = agentCtx.tools.register({
      name: 'p16_probe_tool',
      description: 'probe tool',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: String(value) }],
      },
      execute: async () => {
        ran += 1
        return 'tool ran'
      },
    })
    ctx.mmtTestLlm.scriptNext([
      { toolCalls: [{ name: 'p16_probe_tool' }] },
      { text: 'the tool said: tool ran' },
    ])

    const handle = await agentCtx.agents.create({
      sessionId: brandString<SessionId>(`p16-tool-${crypto.randomUUID()}`),
      agentOptions: ctx.agentDefaultModel.currentSelection(),
    })
    try {
      handle.agent.followup(prompt('use the tool'))
      await handle.agent.whenIdle()

      expect(ran).toBe(1)
      const types = handle.agent.session.snapshotEvents().map((e) => e.type)
      expect(types).toContain('tool/call')
      expect(types).toContain('tool/result')
      const texts = handle.agent.session
        .snapshotEvents()
        .filter((e) => e.type === 'assistant/message')
        .map((e) => e.data.message.content.map((b) => (b.type === 'text' ? b.text : '')).join(''))
      expect(texts.at(-1)).toBe('the tool said: tool ran')
      // Two model calls: the tool-call response and the text that followed it.
      expect(ctx.mmtTestLlm.requests).toHaveLength(2)
    } finally {
      offTool()
      await handle.dispose()
    }
  }, 180_000)

  it('falls back to the configured reply once the script is exhausted', async () => {
    host = await bootTestHost({ reply: 'fallback reply' })
    const { ctx, agentCtx } = host
    ctx.mmtTestLlm.scriptNext(['scripted once'])
    const handle = await agentCtx.agents.create({
      sessionId: brandString<SessionId>(`p16-fb-${crypto.randomUUID()}`),
      agentOptions: ctx.agentDefaultModel.currentSelection(),
    })
    try {
      handle.agent.followup(prompt('one'))
      await handle.agent.whenIdle()
      handle.agent.followup(prompt('two'))
      await handle.agent.whenIdle()
      const texts = handle.agent.session
        .snapshotEvents()
        .filter((e) => e.type === 'assistant/message')
        .map((e) => e.data.message.content.map((b) => (b.type === 'text' ? b.text : '')).join(''))
      expect(texts).toEqual(['scripted once', 'fallback reply'])
    } finally {
      await handle.dispose()
    }
  }, 180_000)
})
