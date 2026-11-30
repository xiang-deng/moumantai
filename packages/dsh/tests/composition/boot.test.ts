/**
 * The test-support gate: `bootTestHost()` must boot the real composed
 * `moumantai-test` profile in-process, run one scripted agent turn with no
 * network and no key, and unwind without leaking a handle (vitest exits with no
 * `--forceExit`). Every other composition test in the repo builds on this.
 */
import { afterEach, describe, expect, it } from 'vitest'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { bootTestHost, type TestHost } from '@moumantai/test-support'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'

let host: TestHost | undefined

afterEach(async () => {
  await host?.dispose()
  host = undefined
})

/**
 * The only Moumantai rows that are legitimately off in a test boot: both are
 * gated on `MOUMANTAI_DEV`, which `bootTestHost` deletes. Every other `mmt-*`
 * row must be ACTIVE — accepting `disabled` for any row would let one silently
 * fall out of the composition and still pass.
 */
const EXPECTED_DISABLED = ['mmt-dev-watch', 'mmt-drafts']

describe('bootTestHost', () => {
  it('boots the composed moumantai-test profile with every row active', async () => {
    const started = Date.now()
    host = await bootTestHost()
    const elapsed = Date.now() - started

    const rows = [...host.ctx.loader.entries(), ...host.agentCtx.loader.entries()]
    const inactive = rows.filter((e) => !e.disabled && e.fiber?.state !== 2)
    expect(inactive.map((e) => `${String(e.options.id)} (${String(e.options.name)})`)).toEqual([])
    expect(rows.length).toBeGreaterThan(40)

    // Moumantai's own rows, held to the stricter bar: exactly the two dev rows
    // are disabled, and every other one reached the active state.
    const mmtRows = rows.filter((e) => String(e.options.id ?? '').startsWith('mmt-'))
    expect(mmtRows.length).toBeGreaterThan(10)
    expect(
      mmtRows
        .filter((e) => e.disabled)
        .map((e) => String(e.options.id))
        .sort(),
    ).toEqual([...EXPECTED_DISABLED].sort())
    const idleMmt = mmtRows.filter((e) => !e.disabled && e.fiber?.state !== 2)
    expect(idleMmt.map((e) => `${String(e.options.id)} (${String(e.options.name)})`)).toEqual([])

    // The rows T3.12 added must actually be mounted, not merely composed.
    const names = new Set(rows.map((e) => String(e.options.name)))
    for (const name of [
      '@deepseek-ai/dsh-session-checkpoint-policy',
      '@deepseek-ai/dsh-agent-preset-registry',
      '@deepseek-ai/dsh-commands',
      '@deepseek-ai/dsh-authorization',
      '@deepseek-ai/dsh-time-context',
      '@deepseek-ai/cordis-plugin-logger-console',
      '@moumantai/dsh-test-llm',
    ]) {
      expect(names).toContain(name)
    }
    // eslint-disable-next-line no-console -- the brief asks for the boot cost.
    console.log(`bootTestHost: ${String(rows.length)} rows active in ${String(elapsed)}ms`)
  }, 120_000)

  it('runs one scripted agent turn end to end', async () => {
    host = await bootTestHost({ reply: 'MOCK-REPLY-OK' })
    const { ctx, agentCtx } = host

    expect(ctx.mmtTestLlm.provider).toBe('mock')
    const sessionId = brandString<SessionId>(`mmt-test-${crypto.randomUUID()}`)
    const handle = await agentCtx.agents.create({
      sessionId,
      agentOptions: ctx.agentDefaultModel.currentSelection(),
    })
    try {
      handle.agent.followup(
        createUserMessage({
          content: [{ type: 'text', text: 'say the magic words' }],
          source: { kind: 'user' },
        }),
      )
      await handle.agent.whenIdle()

      const events = handle.agent.session.snapshotEvents()
      const assistant = events.filter((e) => e.type === 'assistant/message')
      expect(assistant).toHaveLength(1)
      const text = assistant[0]!.data.message.content
        .map((b) => (b.type === 'text' ? b.text : ''))
        .join('')
      expect(text).toBe('MOCK-REPLY-OK')
      expect(events.map((e) => e.type)).toContain('turn/end')

      // The scripted adapter saw the real assembled request.
      expect(ctx.mmtTestLlm.requests).toHaveLength(1)
      expect(ctx.mmtTestLlm.lastRequest()?.provider).toBe('mock')
    } finally {
      await handle.dispose()
    }
  }, 120_000)

  it('scripts distinct replies per model call', async () => {
    host = await bootTestHost()
    const { ctx, agentCtx } = host
    ctx.mmtTestLlm.scriptNext(['first answer'])

    const sessionId = brandString<SessionId>(`mmt-test-${crypto.randomUUID()}`)
    const handle = await agentCtx.agents.create({
      sessionId,
      agentOptions: ctx.agentDefaultModel.currentSelection(),
    })
    try {
      handle.agent.followup(
        createUserMessage({ content: [{ type: 'text', text: 'one' }], source: { kind: 'user' } }),
      )
      await handle.agent.whenIdle()
      handle.agent.followup(
        createUserMessage({ content: [{ type: 'text', text: 'two' }], source: { kind: 'user' } }),
      )
      await handle.agent.whenIdle()

      const texts = handle.agent.session
        .snapshotEvents()
        .filter((e) => e.type === 'assistant/message')
        .map((e) => e.data.message.content.map((b) => (b.type === 'text' ? b.text : '')).join(''))
      expect(texts).toEqual(['first answer', 'mock reply'])
    } finally {
      await handle.dispose()
    }
  }, 120_000)
})
