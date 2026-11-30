/**
 * The converted example apps, installed and run on the REAL composed profile.
 *
 * Every other composition test drives the synthetic fixture app. This one
 * drives `apps/` — the `moumantai-apps` submodule — through the actual
 * installer: `dsh plugin add`, esbuild artifact inside the profile, stage
 * validation, migrations, directory record, preset, loader row. Then it leases
 * each app, resolves every face in both size classes, taps a `ui: 'direct'`
 * tool through the agent's command layer, and lets the model call one.
 *
 * What is real: the Loader-booted `moumantai-test` profile, the installer, the
 * app rows, the data planes, the face registries, the agent plane. What is
 * stood in for: the `dsh plugin add` launcher (a fake that links the package
 * the way pnpm's `link:` does for a local path, P5 — the real one is a network
 * install of unpublished packages, not a unit) and the LLM.
 *
 * The submodule may be absent (a clone without `--recurse-submodules`, or CI
 * before the checkout step), so the whole suite skips on a missing package.
 * Nothing here IMPORTS from `apps/` — only paths cross the boundary.
 */
import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { sql } from 'drizzle-orm'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SizeClass } from '@moumantai/protocol/generated/moumantai/v1'
import { appIdToScope } from '@moumantai/protocol'
import {
  bootTestHost,
  tempHome,
  waitFor,
  writeFakeDsh,
  REPO_ROOT,
  type TestHost,
} from '@moumantai/test-support'
import type {} from '@moumantai/runtime'
// Type-only: the agent-plane services this test drives are mounted by the
// composed profile, and the mini-app plane must never take a VALUE edge on
// them (plan §1.4, `runtime-no-agent`).
import type {} from '@moumantai/dsh'
import type {} from '@moumantai/dsh-test-llm'

/** The submodule checkout. */
const APPS_DIR = path.join(REPO_ROOT, 'apps')

/**
 * Every app id this lane converted, with its faces in `position` order.
 *
 * `mount: false` marks an app whose faces carry a refresh worker that reaches
 * OUTSIDE the process the moment a face is mounted — scoreboard fetches ESPN,
 * zellij spawns the local `zellij` binary. Those two are resolved on demand
 * instead, so the suite stays hermetic (the network is mocked or not touched,
 * never hit for real).
 */
const APPS = [
  { id: 'spend-tracker', faces: ['summary', 'categories'], mount: true },
  { id: 'diet-tracker', faces: ['today', 'history', 'goals'], mount: true },
  { id: 'todo', faces: ['today', 'upcoming', 'inbox'], mount: true },
  { id: 'scoreboard', faces: ['scoreboard', 'game', 'following'], mount: false },
  { id: 'zellij', faces: ['dashboard', 'pane'], mount: false },
] as const

const appDir = (id: string): string => path.join(APPS_DIR, id)
const installed = (id: string): boolean => fs.existsSync(path.join(appDir(id), 'package.json'))
const SUBMODULE_PRESENT = APPS.every((app) => installed(app.id))

let host: TestHost | undefined

afterEach(async () => {
  await host?.dispose()
  host = undefined
})

/**
 * Boot the composed profile with the installer pointed at the fake launcher.
 *
 * A patch REPLACES the whole `config` object of the row it names, so the
 * installer's shipped keys are restated here rather than merged.
 */
async function bootWithInstaller(options: { reply?: string } = {}): Promise<TestHost> {
  const home = tempHome()
  const dshBin = writeFakeDsh(home)
  return await bootTestHost({
    home,
    ...(options.reply === undefined ? {} : { reply: options.reply }),
    patch: [
      {
        id: 'mmt-installer',
        config: {
          presetRoot: path.join(home, 'moumantai', 'presets'),
          includeRow: 'mmt-apps-include',
          dshBin,
        },
      },
    ],
  })
}

/** Record the app/face events one install-and-lease produces. */
function events(current: TestHost): Array<{ name: string; payload: Record<string, unknown> }> {
  const log: Array<{ name: string; payload: Record<string, unknown> }> = []
  for (const name of ['moumantai/app/activated', 'moumantai/face/updated'] as const) {
    current.ctx.on(name, (payload: unknown) => {
      log.push({ name, payload: payload as Record<string, unknown> })
    })
  }
  return log
}

describe.skipIf(!SUBMODULE_PRESENT)('converted example apps on the composed profile', () => {
  for (const app of APPS) {
    it(`installs ${app.id}, activates it, and resolves every face in both size classes`, async () => {
      host = await bootWithInstaller()
      const { ctx } = host
      const log = events(host)

      const record = await ctx.mmtInstaller.install(appDir(app.id), { approve: true })
      expect(record.appId).toBe(app.id)
      expect(record.state).toBe('active')
      // The row exists and the artifact was written into the profile, but
      // nothing has imported it: installing an app must not mount its code.
      expect(ctx.mmtActivator.isInstalled(app.id)).toBe(true)
      expect(ctx.mmtActivator.peek(app.id)).toBeUndefined()
      expect(fs.existsSync(new URL(record.artifact))).toBe(true)

      const lease = await ctx.mmtActivator.lease(app.id, 'view')
      try {
        const build = ctx.mmtActivator.generationOf(app.id)
        expect(build).toBeGreaterThan(0)
        expect(log.filter((e) => e.name === 'moumantai/app/activated')).toEqual([
          { name: 'moumantai/app/activated', payload: { appId: app.id, generation: build } },
        ])
        expect(ctx.mmtFaces.list(app.id).map((face) => face.id)).toEqual([...app.faces])

        // A device looks at the app: every face resolves and is announced.
        if (app.mount) {
          ctx.emit('moumantai/view/changed', { deviceId: 'phone-1', scope: app.id })
          await waitFor(() =>
            [...app.faces].every((faceId) =>
              log.some(
                (e) => e.name === 'moumantai/face/updated' && e.payload['faceId'] === faceId,
              ),
            ),
          )
        }

        for (const faceId of app.faces) {
          const resolved = ctx.mmtFaces.resolved(app.id, faceId)
          expect(resolved, `${app.id}/${faceId} resolved`).toBeDefined()
          expect(resolved!.stamp.generation).toBe(BigInt(build))
          // Both size classes are served, and each from its OWN variant —
          // v1 found `face.expanded.ts` on disk; a v2 artifact declares the
          // variant as a second `spec.faces` entry with the same id.
          const compact = ctx.mmtFaces.componentsFor(app.id, faceId, SizeClass.COMPACT)
          const expanded = ctx.mmtFaces.componentsFor(app.id, faceId, SizeClass.EXPANDED)
          expect(compact.length).toBeGreaterThan(0)
          expect(expanded.length).toBeGreaterThan(0)
          expect(compact.map((c) => c.id)).not.toEqual(expanded.map((c) => c.id))
        }
      } finally {
        lease.release()
      }
    }, 300_000)
  }

  it('runs a tapped tool and a model-called tool against the real database', async () => {
    host = await bootWithInstaller({ reply: 'logged it' })
    const { ctx } = host
    await ctx.mmtInstaller.install(appDir('spend-tracker'), { approve: true })

    // --- a tap: the device's side of the agent, with valid inputs ----------
    const tap = await ctx.mmtUiActions.invoke({
      deviceId: 'phone-1',
      appId: 'spend-tracker',
      faceId: 'summary',
      actionId: 'add_chip',
      inputs: { amount: 12.5, description: 'coffee beans', category: 'food' },
      clientCommandId: 'tap-1',
    })
    expect(tap).toEqual({ status: 'ok', clientCommandId: 'tap-1' })

    // Read the tap's write back out of the app's real database file. Raw SQL
    // rather than the app's Drizzle table, because a test may not import from
    // `apps/` — the row is what matters, not the query builder.
    const lease = await ctx.mmtActivator.lease('spend-tracker', 'view')
    try {
      const rows = lease.app.db!.all<{ description: string; amount: number }>(
        sql`select description, amount from expenses`,
      )
      expect(rows.map((r) => r.description)).toContain('coffee beans')
      expect(rows.find((r) => r.description === 'coffee beans')?.amount).toBe(12.5)
    } finally {
      lease.release()
    }

    // --- the model calls one of the app's own tools ------------------------
    const scope = appIdToScope('spend-tracker')
    ctx.mmtTestLlm.scriptNext([
      { toolCalls: [{ name: 'expense_summary', arguments: '{}' }] },
      'you have spent $12.50',
    ])
    const handle = await ctx.mmtAppAgents.getOrResume(scope)
    handle.agent.followup(
      createUserMessage({
        content: [{ type: 'text', text: 'how much have I spent?' }],
        source: { kind: 'moumantai', channel: 'chat', requestId: 'req-1' },
      }),
    )
    await handle.agent.whenIdle()

    // The scripted tool call reached the app's own tool: the model's second
    // turn carries its result, so the loop came back for another completion.
    expect(ctx.mmtTestLlm.requests.length).toBeGreaterThanOrEqual(2)
    expect(
      ctx.mmtChat.snapshot(scope).payload.messages.map((m) => `${m.role}:${m.text}`),
    ).toContain('assistant:you have spent $12.50')
  }, 300_000)
})
