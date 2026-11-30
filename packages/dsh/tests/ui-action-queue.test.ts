/**
 * T3.5 — the per-agent FIFO, and the tool→command name map it dispatches with.
 *
 * DSH takes no turn lock (P12, read from source at the pin): a command
 * dispatched mid-turn runs immediately and interleaves its events into the open
 * turn's log region. Every "wait, then give up" rule below is therefore
 * Moumantai's, and these cases are what pins it.
 */
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { defineFace, defineTool } from '@moumantai/app'
import { create } from '@bufbuild/protobuf'
import { ComponentDefSchema } from '@moumantai/protocol/generated/moumantai/v1'
import {
  COMMAND_NAME_RE,
  CommandNameMap,
  commandLine,
  parseCommandInputs,
  toolCommandName,
} from '../src/ui-actions/command-names.ts'
import { UiActionQueue } from '../src/ui-actions/queue.ts'
import { fakeActiveApp, withToolHost } from './support/host.ts'
import { withUiHost } from './support/ui-host.ts'

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

const addEntry = defineTool({
  name: 'addEntry',
  description: 'Add one entry.',
  input: z.object({ title: z.string().min(1) }),
  invocation: { model: true, ui: 'direct' },
  execute: async (_ctx, args) => ({ result: { title: args.title } }),
})

const face = defineFace({
  id: 'today',
  label: 'Today',
  position: 0,
  viewToolDescription: 'Change the day shown.',
  components: [
    create(ComponentDefSchema, {
      id: 'add-btn',
      component: {
        case: 'button',
        value: { text: { value: { case: 'literal', value: 'Add' } }, action: { tool: 'addEntry' } },
      },
    }),
  ],
  resolve: () => ({}),
  params: { day: { type: 'string' } },
})

const app = (ctx: Parameters<typeof fakeActiveApp>[0]) =>
  fakeActiveApp(ctx, { appId: 'spend-tracker', tools: [addEntry], faces: [face] })

const tap = (clientCommandId: string) => ({
  deviceId: 'pwa-1',
  appId: 'spend-tracker',
  faceId: 'today',
  actionId: 'add-btn',
  inputs: { title: 'coffee' },
  clientCommandId,
})

// ---------------------------------------------------------------------------

describe('tool → command name', () => {
  it('produces names DSH will accept, from every author style', () => {
    const cases: Array<[string, string]> = [
      ['add_entry', 'add_entry'],
      ['addEntry', 'add-entry'],
      ['view_today', 'view_today'],
      ['HTTPGet', 'http-get'],
      ['log meal!', 'log-meal'],
      ['9lives', 't-9lives'],
    ]
    for (const [tool, command] of cases) {
      expect([tool, toolCommandName(tool)]).toEqual([tool, command])
      expect(COMMAND_NAME_RE.test(command)).toBe(true)
    }
  })

  it('is stable, and keeps two colliding tools apart', () => {
    const names = new CommandNameMap()
    expect(names.assign('addEntry')).toBe('add-entry')
    // Same tool, same answer — a session log written yesterday still resolves.
    expect(names.assign('addEntry')).toBe('add-entry')
    // A second tool that kebabs the same way gets its own name…
    expect(names.assign('add entry')).toBe('add-entry-2')
    // …and each tool keeps its own.
    expect(names.commandFor('addEntry')).toBe('add-entry')
    expect(names.commandFor('add entry')).toBe('add-entry-2')
    expect(names.commandFor('nope')).toBeUndefined()
  })

  it('carries the payload as the raw line tail, which is how DSH parses it', () => {
    const line = commandLine('add-entry', { title: 'a b', n: 1 })
    expect(line).toBe('/add-entry {"title":"a b","n":1}')
    // DSH's parser hands the handler everything after the name, separator
    // whitespace included (P12) — so the handler trims before parsing.
    expect(parseCommandInputs(' {"title":"a b","n":1}')).toEqual({ title: 'a b', n: 1 })
    expect(parseCommandInputs('')).toEqual({})
    expect(() => parseCommandInputs('[1,2]')).toThrow(/JSON object/)
  })
})

// ---------------------------------------------------------------------------

describe('UiActionQueue', () => {
  it('runs one at a time, in arrival order', async () => {
    const queue = new UiActionQueue(5)
    const order: string[] = []
    const gate = deferred()
    const first = queue.run('s', 'a', async () => {
      order.push('first:start')
      await gate.promise
      order.push('first:end')
      return 1
    })!
    const second = queue.run('s', 'a', async () => {
      order.push('second:start')
      return 2
    })!
    await tick()
    expect(order).toEqual(['first:start'])
    gate.resolve()
    expect(await first).toBe(1)
    expect(await second).toBe(2)
    expect(order).toEqual(['first:start', 'first:end', 'second:start'])
  })

  it('refuses the tap that would exceed the depth', async () => {
    const queue = new UiActionQueue(2)
    const gate = deferred()
    const first = queue.run('s', 'a', async () => {
      await gate.promise
      return 1
    })!
    const second = queue.run('s', 'a', async () => 2)!
    expect(queue.run('s', 'a', async () => 3)).toBeUndefined()
    gate.resolve()
    await Promise.all([first, second])
    // Once they drain, the queue accepts again.
    expect(queue.run('s', 'a', async () => 4)).toBeDefined()
    await queue.drain()
  })

  it('different agents do not queue behind each other', async () => {
    const queue = new UiActionQueue(1)
    const gate = deferred()
    const held = queue.run('home', 'home', async () => {
      await gate.promise
      return 1
    })!
    expect(queue.run('app:x', 'x', async () => 2)).toBeDefined()
    gate.resolve()
    await held
    await queue.drain()
  })
})

// ---------------------------------------------------------------------------

describe('a tap while a turn is running', () => {
  it('waits for the turn, then runs', async () => {
    await withToolHost(async (tools) => {
      await withUiHost({ app: app(tools.ctx), config: { maxWaitMs: 5_000 } }, async (host) => {
        host.agent.goRunning()
        const pending = host.uiActions.invoke(tap('ccid-1'))
        await tick()
        expect(host.agent.commandEvents()).toEqual([])

        host.agent.goIdle()
        expect(await pending).toEqual({ status: 'ok', clientCommandId: 'ccid-1' })
        expect(host.agent.commandEvents().map(([type]) => type)).toEqual([
          'command/run',
          'command/done',
        ])
      })
    })
  })

  it('gives up with busy after the bounded wait, rather than interleaving', async () => {
    await withToolHost(async (tools) => {
      await withUiHost({ app: app(tools.ctx), config: { maxWaitMs: 10 } }, async (host) => {
        host.agent.goRunning()
        const result = await host.uiActions.invoke(tap('ccid-1'))
        expect(result).toEqual({ status: 'busy', clientCommandId: 'ccid-1' })
        expect(host.agent.commandEvents()).toEqual([])
        host.agent.goIdle()
      })
    })
  })

  it('refuses the tap past the queue depth with busy', async () => {
    await withToolHost(async (tools) => {
      await withUiHost(
        { app: app(tools.ctx), config: { queueDepth: 2, maxWaitMs: 5_000 } },
        async (host) => {
          host.agent.goRunning()
          const first = host.uiActions.invoke(tap('ccid-1'))
          await tick()
          const second = host.uiActions.invoke(tap('ccid-2'))
          await tick()
          const third = await host.uiActions.invoke(tap('ccid-3'))

          expect(third).toEqual({ status: 'busy', clientCommandId: 'ccid-3' })

          host.agent.goIdle()
          expect(await first).toMatchObject({ status: 'ok' })
          expect(await second).toMatchObject({ status: 'ok' })
          // Two taps ran, one was refused — three would mean the queue leaked.
          expect(
            host.agent.commandEvents().filter(([type]) => type === 'command/run'),
          ).toHaveLength(2)
        },
      )
    })
  })
})

describe('moumantai/app/updating', () => {
  it('refuses the waiting taps and waits for the one already running', async () => {
    await withToolHost(async (tools) => {
      await withUiHost({ app: app(tools.ctx), config: { maxWaitMs: 5_000 } }, async (host) => {
        host.agent.goRunning()
        const running = host.uiActions.invoke(tap('ccid-1'))
        await tick()
        const waiting = host.uiActions.invoke(tap('ccid-2'))
        await tick()

        const drained = host.ctx.parallel('moumantai/app/updating', {
          appId: 'spend-tracker',
          generation: 1,
        })
        await tick()
        host.agent.goIdle()
        await drained

        expect(await waiting).toEqual({ status: 'busy', clientCommandId: 'ccid-2' })
        expect(await running).toMatchObject({ status: 'ok' })
        // Only the committed one reached the log.
        expect(host.agent.commandEvents().filter(([type]) => type === 'command/run')).toHaveLength(
          1,
        )
      })
    })
  })

  it('leaves another app’s queue alone', async () => {
    await withToolHost(async (tools) => {
      await withUiHost({ app: app(tools.ctx), config: { maxWaitMs: 5_000 } }, async (host) => {
        host.agent.goRunning()
        const pending = host.uiActions.invoke(tap('ccid-1'))
        await tick()

        await host.ctx.parallel('moumantai/app/updating', { appId: 'diet-log', generation: 1 })
        host.agent.goIdle()

        expect(await pending).toMatchObject({ status: 'ok' })
      })
    })
  })
})

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}
