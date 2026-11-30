/**
 * Tap idempotency and quiescent teardown — the two ways a tap can go wrong
 * that no assertion about a single happy tap can catch.
 *
 * Both are v1 behaviours the port dropped. The write path a tap reaches is the
 * same one a model call reaches, so "the client resent the id" and "the service
 * unloaded mid-tap" are the two moments an app's database can get a second copy
 * of a row, or half of one.
 */
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { defineFace, defineTool } from '@moumantai/app'
import { create } from '@bufbuild/protobuf'
import { ComponentDefSchema } from '@moumantai/protocol/generated/moumantai/v1'
import type { ComponentDef } from '@moumantai/protocol/generated/moumantai/v1'
import { TapLedger, TAP_LEDGER_CAPACITY } from '../src/ui-actions/ledger.ts'
import type { UiActionResult } from '../src/ui-actions/types.ts'
import { fakeActiveApp, withToolHost } from './support/host.ts'
import { withUiHost } from './support/ui-host.ts'

/** Every call is counted, so a second execution is visible. */
let runs: string[] = []

const addEntry = defineTool({
  name: 'addEntry',
  description: 'Add one entry.',
  input: z.object({ title: z.string().min(1) }),
  invocation: { model: true, ui: 'direct' },
  execute: async (_ctx, args) => {
    runs.push(args.title)
    return args.title === 'boom'
      ? { result: null, error: 'the ledger is closed' }
      : { result: { title: args.title } }
  },
})

/** Blocks until the test lets it finish, so a tap can be caught in flight. */
let release: (() => void) | undefined
const slowEntry = defineTool({
  name: 'slowEntry',
  description: 'Add one entry, slowly.',
  input: z.object({ title: z.string().min(1) }),
  invocation: { model: true, ui: 'direct' },
  execute: async (_ctx, args) => {
    runs.push(args.title)
    await new Promise<void>((resolve) => {
      release = resolve
    })
    return { result: { title: args.title } }
  },
})

function button(id: string, tool: string): ComponentDef {
  return create(ComponentDefSchema, {
    id,
    component: {
      case: 'button',
      value: { text: { value: { case: 'literal', value: 'Add' } }, action: { tool } },
    },
  })
}

const face = (components: ComponentDef[]) =>
  defineFace({
    id: 'today',
    label: 'Today',
    position: 0,
    viewToolDescription: 'Change the day shown.',
    components,
    resolve: () => ({}),
  })

function appWith(components: ComponentDef[], tools = [addEntry, slowEntry]) {
  return (ctx: Parameters<typeof fakeActiveApp>[0]) =>
    fakeActiveApp(ctx, { appId: 'spend-tracker', tools, faces: [face(components)] })
}

const tap = (overrides: Record<string, unknown> = {}) => ({
  deviceId: 'pwa-1',
  appId: 'spend-tracker',
  faceId: 'today',
  actionId: 'add-btn',
  inputs: { title: 'coffee' },
  clientCommandId: 'ccid-1',
  ...overrides,
})

const ok = (id: string): UiActionResult => ({ status: 'ok', clientCommandId: id })

describe('TapLedger', () => {
  it('remembers an executed tap and answers a repeat from the record', async () => {
    const ledger = new TapLedger(4)
    const first = ledger.remember('app:x', 'c1', Promise.resolve(ok('c1')))
    expect(await first).toEqual(ok('c1'))
    // Settled and remembered: the same id resolves without running anything.
    await Promise.resolve()
    expect(await ledger.lookup('app:x', 'c1')).toEqual(ok('c1'))
  })

  it('joins a duplicate that arrives while the first is still in flight', async () => {
    const ledger = new TapLedger(4)
    let settle!: (r: UiActionResult) => void
    const work = new Promise<UiActionResult>((resolve) => {
      settle = resolve
    })
    ledger.remember('app:x', 'c1', work)
    const joined = ledger.lookup('app:x', 'c1')
    expect(joined).toBeDefined()
    settle(ok('c1'))
    expect(await joined).toEqual(ok('c1'))
  })

  it('forgets the three retryable outcomes, so the client can send the id again', async () => {
    const ledger = new TapLedger(4)
    for (const status of ['busy', 'missing_inputs', 'escalated'] as const) {
      const result = { status, clientCommandId: 'c1', fields: [], jsonSchema: '{}' }
      await ledger.remember('app:x', 'c1', Promise.resolve(result as UiActionResult))
      await Promise.resolve()
      expect(ledger.lookup('app:x', 'c1'), status).toBeUndefined()
    }
  })

  it('remembers an error — the tool ran and failed, and a retry would run it twice', async () => {
    const ledger = new TapLedger(4)
    const failed: UiActionResult = { status: 'error', clientCommandId: 'c1', message: 'nope' }
    await ledger.remember('app:x', 'c1', Promise.resolve(failed))
    await Promise.resolve()
    expect(await ledger.lookup('app:x', 'c1')).toEqual(failed)
  })

  it('evicts the oldest entry past capacity, and a hit refreshes recency', async () => {
    const ledger = new TapLedger(2)
    await ledger.remember('app:x', 'a', Promise.resolve(ok('a')))
    await ledger.remember('app:x', 'b', Promise.resolve(ok('b')))
    await Promise.resolve()
    // Touch `a` so `b` becomes the coldest.
    expect(await ledger.lookup('app:x', 'a')).toEqual(ok('a'))
    await ledger.remember('app:x', 'c', Promise.resolve(ok('c')))
    await Promise.resolve()
    expect(ledger.size('app:x')).toBe(2)
    expect(ledger.lookup('app:x', 'b')).toBeUndefined()
    expect(await ledger.lookup('app:x', 'a')).toEqual(ok('a'))
    expect(await ledger.lookup('app:x', 'c')).toEqual(ok('c'))
  })

  it('scopes the window per agent, so a chatty app cannot evict another one', async () => {
    const ledger = new TapLedger(1)
    await ledger.remember('app:x', 'a', Promise.resolve(ok('a')))
    await ledger.remember('app:y', 'a', Promise.resolve(ok('a')))
    await Promise.resolve()
    expect(ledger.size('app:x')).toBe(1)
    expect(ledger.size('app:y')).toBe(1)
  })

  it('once() runs an id once, and a rejected run may run again', async () => {
    const ledger = new TapLedger(4)
    let runs = 0
    const run = async (): Promise<UiActionResult> => {
      runs += 1
      return await Promise.resolve(ok('c1'))
    }
    const [first, joined] = [ledger.once('app:x', 'c1', run), ledger.once('app:x', 'c1', run)]
    expect([await first, await joined]).toEqual([ok('c1'), ok('c1')])
    expect(await ledger.once('app:x', 'c1', run)).toEqual(ok('c1'))
    expect(runs).toBe(1)

    const boom = async (): Promise<UiActionResult> => {
      runs += 1
      await Promise.resolve()
      throw new Error('the plane said no')
    }
    await expect(ledger.once('app:x', 'c2', boom)).rejects.toThrow('the plane said no')
    await expect(ledger.once('app:x', 'c2', boom)).rejects.toThrow('the plane said no')
    expect(runs).toBe(3)
  })

  it('does not key on an empty id', async () => {
    const ledger = new TapLedger(4)
    await ledger.remember('app:x', '', Promise.resolve(ok('')))
    await Promise.resolve()
    expect(ledger.lookup('app:x', '')).toBeUndefined()
    expect(ledger.size('app:x')).toBe(0)
  })

  it('defaults to one agent-sized window', () => {
    expect(TAP_LEDGER_CAPACITY).toBe(64)
  })
})

describe('mmtUiActions dedup', () => {
  it('runs the tool ONCE for a resent clientCommandId', async () => {
    runs = []
    await withToolHost(async (tools) => {
      await withUiHost(
        { app: appWith([button('add-btn', 'addEntry')])(tools.ctx) },
        async (host) => {
          const first = await host.uiActions.invoke(tap())
          const resent = await host.uiActions.invoke(tap())
          expect(first).toEqual(ok('ccid-1'))
          expect(resent).toEqual(first)
          expect(runs).toEqual(['coffee'])
          // One durable pair, not two.
          expect(host.agent.commandEvents().map(([type]) => type)).toEqual([
            'command/run',
            'command/done',
          ])
        },
      )
    })
  })

  it('collapses two concurrent taps carrying the same id into one execution', async () => {
    runs = []
    release = undefined
    await withToolHost(async (tools) => {
      await withUiHost(
        { app: appWith([button('add-btn', 'slowEntry')])(tools.ctx) },
        async (host) => {
          const a = host.uiActions.invoke(tap({ actionId: 'add-btn' }))
          const b = host.uiActions.invoke(tap({ actionId: 'add-btn' }))
          // Let the first reach the tool body before releasing it.
          await vi.waitFor(() => expect(release).toBeDefined(), { timeout: 20_000 })
          release?.()
          expect(await a).toEqual(ok('ccid-1'))
          expect(await b).toEqual(await a)
          expect(runs).toEqual(['coffee'])
        },
      )
    })
  })

  it('a DIFFERENT id runs again — dedup is idempotency, not rate limiting', async () => {
    runs = []
    await withToolHost(async (tools) => {
      await withUiHost(
        { app: appWith([button('add-btn', 'addEntry')])(tools.ctx) },
        async (host) => {
          await host.uiActions.invoke(tap({ clientCommandId: 'ccid-1' }))
          await host.uiActions.invoke(tap({ clientCommandId: 'ccid-2', inputs: { title: 'tea' } }))
          expect(runs).toEqual(['coffee', 'tea'])
        },
      )
    })
  })

  it('a missing_inputs answer is NOT remembered: the modal resends the same id', async () => {
    runs = []
    await withToolHost(async (tools) => {
      await withUiHost(
        { app: appWith([button('add-btn', 'addEntry')])(tools.ctx) },
        async (host) => {
          const gate = await host.uiActions.invoke(tap({ inputs: {} }))
          expect(gate.status).toBe('missing_inputs')
          expect(runs).toEqual([])
          // Same id, now with the value the modal collected.
          const done = await host.uiActions.invoke(tap({ inputs: { title: 'coffee' } }))
          expect(done).toEqual(ok('ccid-1'))
          expect(runs).toEqual(['coffee'])
        },
      )
    })
  })
})

describe('mmtUiActions teardown', () => {
  it('drains the queue before the service unloads', async () => {
    runs = []
    release = undefined
    let settled = false
    await withToolHost(async (tools) => {
      await withUiHost(
        { app: appWith([button('add-btn', 'slowEntry')])(tools.ctx) },
        async (host) => {
          // A SECOND `MmtUiActions` on a child fiber. Disposing the child runs
          // exactly this service's disposers while the tool and command
          // registries it dispatches through stay up — which is the real
          // shutdown order too (`mmt-ui-actions` unloads above the kernel rows)
          // and the only way to observe the drain rather than a teardown race.
          const { service, dispose } = await host.mountChild()

          const inFlight = service.invoke(tap()).then((r) => {
            settled = true
            return r
          })
          await vi.waitFor(() => expect(release).toBeDefined(), { timeout: 20_000 })

          // Unload while the tap is mid-tool. The disposer must wait for it.
          const disposing = dispose()
          await Promise.resolve()
          expect(settled, 'disposed before the in-flight tap settled').toBe(false)
          release?.()
          await disposing
          expect(settled).toBe(true)
          expect(await inFlight).toEqual(ok('ccid-1'))
        },
      )
    })
  })
})
