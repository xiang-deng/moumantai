/**
 * The core loop, end to end, through the real host and the real PWA.
 *
 * Nothing here is a double. `scripts/with_server.py` has already started
 *
 *   * the host — `moumantai init --profile moumantai-test` on a temp
 *     `$DSH_HOME`, then `dsh --profile moumantai-test --patch e2e.patch.yml`
 *     (see `harness/host.mjs`); the only stand-in anywhere is the LLM, which is
 *     `@moumantai/dsh-test-llm` serving one scripted reply;
 *   * the PWA — a production `vite build` served by `vite preview`.
 *
 * and this file drives the shipped `moumantai` CLI (`packages/cli/lib/bin.js`,
 * plain Node, its own process) and a Chromium browser against them. Every
 * assertion is on visible text or an accessible role, never on a store or a
 * frame: if the user cannot see it, it does not count.
 *
 * The core-loop steps are serial and share one browser context on purpose. The
 * device id lives in `localStorage`, so a fresh context would be a fresh,
 * unpaired device — and the restart step needs the SAME device to come back.
 * The standalone checks are declared first, outside that block, so a broken
 * step in the loop cannot silently skip them.
 *
 * Two tests (Home in the app list; the transcript after a host restart) began
 * as failure markers for host defects the first run exposed; both defects are
 * fixed and they are ordinary tests now. Their comments keep the repro.
 */
import { expect, test, type BrowserContext, type Page } from '@playwright/test'
import path from 'node:path'
import {
  REPO_ROOT,
  adminEndpoint,
  cli,
  cliJson,
  cliOk,
  dshHome,
  restartServer,
  waitFor,
} from './harness/cli.ts'

/** The converted example app this suite installs, from the `apps/` submodule. */
const APP_DIR = path.join(REPO_ROOT, 'apps', 'spend-tracker')

/**
 * A fixed device id, so the pairing code is known before the browser opens and
 * a reload keeps the pairing. The PWA reads it from
 * `localStorage.moumantai.deviceId` (`getOrCreateDeviceId`).
 */
const DEVICE_ID = 'e2e-pwa-device-7f3a'
/** The code the device shows: the last four characters of its id, uppercased. */
const DEVICE_CODE = '7F3A'

/** The mock model's one reply, from `harness/e2e.patch.yml`. */
const MOCK_REPLY = 'Logged it, your spending is up to date.'

/** The user turn this suite sends, asserted again after a reload and a restart. */
const USER_TURN = 'what did I spend on coffee?'

/** Shape of `moumantai app list --json`. */
interface AppListJson {
  apps: Array<{ appId: string; state: string; version: string }>
}

/** Shape of `moumantai device list --json`. */
interface DeviceListJson {
  devices: Array<{ deviceId: string; code: string; paired: boolean; state: string }>
  pairingWindow: { until: string } | null
}

test('the harness minted a temp home, not the developer s own', () => {
  // Cheap guard against a run that silently used the real `$DSH_HOME` —
  // everything below would then be installing apps into it.
  expect(dshHome()).toContain('mmt-e2e-home-')
})

test('an unknown app id fails the CLI with the host s typed error', async () => {
  const missing = await cli(['app', 'show', 'no-such-app'])
  expect(missing.status).toBe(1)
  expect(missing.stderr).toMatch(/no-such-app/)
})

test.describe('the core loop', () => {
  test.describe.configure({ mode: 'serial' })

  let context: BrowserContext
  let page: Page

  /** The `.moumantai-textfield` whose own label is `label`, and its input. */
  const textField = (label: string) =>
    page.locator('.moumantai-textfield').filter({ hasText: label }).locator('input')

  /** Open the mini-app chat sheet if it is not already showing a composer. */
  const openChat = async () => {
    if (await page.getByPlaceholder('Message…').isVisible()) return
    await page.getByRole('button', { name: /Open chat/ }).click()
    await page.getByPlaceholder('Message…').waitFor({ timeout: 30_000 })
  }

  test.beforeAll(async ({ browser }) => {
    context = await browser.newContext({ viewport: { width: 414, height: 896 } })
    await context.addInitScript(
      ([deviceId, wsUrl]) => {
        // `localStorage.moumantai.serverUrl` is the PWA's documented,
        // top-priority server override (`resolveDefaultServerUrl`), so the
        // suite does not depend on the build having baked in `VITE_WS_URL`.
        window.localStorage.setItem('moumantai.serverUrl', wsUrl!)
        window.localStorage.setItem('moumantai.deviceId', deviceId!)
      },
      [DEVICE_ID, `ws://127.0.0.1:${process.env.MOUMANTAI_PORT ?? '3000'}`] as const,
    )
    page = await context.newPage()
    page.on('pageerror', (error) => {
      console.log(`[pwa pageerror] ${error.message}`)
    })
  })

  test.afterAll(async () => {
    await context?.close()
  })

  test('the CLI installs the converted spend-tracker app into the running host', async () => {
    // `app install` runs the real `dsh plugin add`, which is pnpm resolving the
    // app's dependency tree (drizzle-orm, better-sqlite3's prebuild, esbuild).
    // Seconds against a warm store, minutes against a cold CI one.
    test.setTimeout(600_000)

    // The very first CLI call of the suite races the host's listen: `with_server`
    // waits for the port, but `admin.json` is published by a different row.
    // `waitFor` swallows the exit-2 "not running" until it answers.
    const health = await waitFor(async () => {
      const run = await cli(['healthz'])
      return run.status === 0 && run.stdout.includes('ok           yes') ? run : undefined
    }, 'healthz to answer')
    expect(health.stdout).toContain('ok           yes')
    expect(health.stdout).toContain(`device port  ${process.env.MOUMANTAI_PORT ?? ''}`)

    const before = await cliJson<AppListJson>(['app', 'list'])
    expect(before.apps.map((a) => a.appId)).not.toContain('spend-tracker')

    const install = await cliOk(['app', 'install', APP_DIR, '--approve'])
    expect(install.stdout).toContain('Installed "spend-tracker"')

    const after = await cliJson<AppListJson>(['app', 'list'])
    const record = after.apps.find((a) => a.appId === 'spend-tracker')
    expect(record, `app list: ${install.stdout}`).toBeDefined()
    expect(record!.state).toBe('active')
  })

  test('an unpaired PWA shows its own pairing code and the command that approves it', async () => {
    await page.goto('/')
    const banner = page.getByText(/Pairing required/)
    await banner.waitFor({ timeout: 60_000 })
    // The code is derived on the device from its own id and never travels on
    // the wire; this asserts the client's derivation matches the CLI's.
    await expect(banner).toHaveText(`Pairing required — code ${DEVICE_CODE}`)
    await expect(page.getByText(`moumantai device approve ${DEVICE_CODE}`)).toBeVisible()

    // Pairing is closed by default, so nothing has been recorded yet.
    const closed = await cliJson<DeviceListJson>(['device', 'list'])
    expect(closed.pairingWindow).toBeNull()
    expect(closed.devices.map((d) => d.deviceId)).not.toContain(DEVICE_ID)
  })

  test('device pair + device approve connects the PWA and shows the installed app', async () => {
    const opened = await cliOk(['device', 'pair', '--minutes', '5'])
    expect(opened.stdout).toContain('Enrollment window open for 5 min')

    // The PWA retries every few seconds while it is visible; the open window is
    // what lets the host record it as pending at all.
    const pending = await waitFor(
      async () => {
        const list = await cliJson<DeviceListJson>(['device', 'list'])
        return list.devices.find((d) => d.deviceId === DEVICE_ID)
      },
      'the PWA to register as pending',
      90_000,
    )
    expect(pending.state).toBe('pending')
    expect(pending.code).toBe(DEVICE_CODE)

    const approved = await cliOk(['device', 'approve', DEVICE_CODE, '--name', 'e2e phone'])
    expect(approved.stdout).toContain(`Paired: ${DEVICE_CODE} (${DEVICE_ID})`)

    // The next retry succeeds: header connected, and the app's own face on screen.
    await expect(page.getByLabel('Connected')).toBeVisible({ timeout: 60_000 })
    await expect(page.getByText('Spend Tracker').first()).toBeVisible()
  })

  /**
   * DEFECT (host, `packages/device-server/src/bootstrap.ts` `pushCatalog`):
   * `AppListMsg` is built from `ctx.mmtDirectory.listActive()`, which holds only
   * INSTALLED apps — Home has no install record, so `home` never reaches the
   * client. The PWA keys its Home page off `appId === 'home'` (`App.tsx`), so:
   *
   *   * Home's full-screen `ChatScreen`, and the launcher face whose `faceList`
   *     and `faceUpdate` the host DOES push, never render;
   *   * a host with no app installed leaves `appOrder` empty, so a device that
   *     paired successfully has nothing to tap and nothing to type into.
   *
   * Repro (measured): boot the host with an empty catalog, pair the PWA — the
   * connected screen's whole text is `wifi / dark_mode / settings`, i.e. the
   * status header over the empty `<Skeleton/>` branch, and
   * `document.querySelectorAll('[data-app-index]')` is empty. Fix: have
   * `pushCatalog` prepend a synthetic Home entry (`appId: HOME_APP_ID`,
   * `position: 0`) ahead of the directory's rows.
   */
  test('the app list includes Home, so the PWA has a chat/launcher page', async () => {
    // Home's page is the only surface with an always-visible composer; on a
    // mini-app page the composer lives behind the chat FAB.
    await expect(page.getByPlaceholder('Message…')).toBeVisible({ timeout: 15_000 })
  })

  test('swiping to the app page makes the device view spend-tracker', async () => {
    // Home is the first page (full-screen chat on the PWA; the launcher face is
    // for clients without a pager), so the device is *viewing* Home and a tap
    // resolves against the viewed scope, exactly as a finger would. The pager is
    // native scroll-snap: scrolling the app page into view is the swipe, and the
    // shell's scroll listener turns it into `viewing` for the host.
    // `data-app-index` is the app pager's own attribute — FacePager's pages
    // carry `data-face-index`, so this cannot match a face by accident.
    await page.locator('[data-app-index="1"]').scrollIntoViewIfNeeded()
    await expect(page.getByRole('banner').getByText('Spend Tracker')).toBeVisible({
      timeout: 30_000,
    })
  })

  test('both spend-tracker faces render from the artifact', async () => {
    // Summary (position 0) — top bar, the primary-action chip, the widget body.
    await expect(page.getByText('Add expense', { exact: true })).toBeVisible()
    await expect(page.getByText('Total Spent')).toBeVisible()
    await expect(page.getByText('$0.00').first()).toBeVisible()
    // Categories (position 1) — the face pager mounts both pages of the app.
    await expect(page.getByText('Categories')).toBeVisible()
    await expect(page.getByText('Top category')).toBeVisible()
    await expect(page.getByText('30 days')).toBeVisible()
  })

  test('a tap with no inputs comes back as missing_inputs and raises the sheet', async () => {
    await page.getByText('Add expense', { exact: true }).click()
    // Nothing ran server-side: the tool's own JSON Schema came back with the
    // names the tap did not carry, and the client built the form from it.
    await expect(page.getByText('A bit more detail')).toBeVisible({ timeout: 60_000 })
    await expect(textField('Amount')).toBeVisible()
    await expect(textField('Description')).toBeVisible()
    // The `describe()` text from the tool's zod schema becomes the helper text.
    await expect(page.getByText('Amount in dollars')).toBeVisible()
    await expect(page.getByText('What was purchased')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Ask the agent' })).toBeVisible()
    // Nothing ran: the total is still zero, which is the only assertion that
    // distinguishes "the gate refused the tap" from "the tool ran with empty
    // arguments and the sheet is cosmetic".
    await expect(page.getByText('$0.00').first()).toBeVisible()
  })

  test('filling the sheet runs the tool and the face refreshes with the new total', async () => {
    await textField('Amount').fill('12.50')
    await textField('Description').fill('coffee beans')
    await page.getByRole('button', { name: 'Done' }).click()

    await expect(page.getByText('A bit more detail')).toBeHidden({ timeout: 60_000 })
    // The tool wrote a row; `moumantai/tool/executed` invalidated the app's
    // mounted faces and the shell pushed the new resolution.
    await expect(page.getByText('$12.50').first()).toBeVisible({ timeout: 60_000 })
    await expect(page.getByText('coffee beans')).toBeVisible()
  })

  test('a chat message reaches the agent and the model reply appears', async () => {
    await openChat()
    await page.getByPlaceholder('Message…').fill(USER_TURN)
    await page.getByRole('button', { name: 'Send' }).click()

    await expect(page.getByText(USER_TURN)).toBeVisible()
    await expect(page.getByText(MOCK_REPLY)).toBeVisible({ timeout: 90_000 })
  })

  test('/healthz answers on the admin realm, and /admin needs the token', async ({ request }) => {
    const endpoint = adminEndpoint()
    expect(endpoint.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    const response = await request.get(`${endpoint.url}/healthz`)
    expect(response.status()).toBe(200)
    const body = (await response.json()) as { ok: boolean; devicePort: number; pid: number }
    expect(body.ok).toBe(true)
    expect(body.devicePort).toBe(Number(process.env.MOUMANTAI_PORT))

    const unauthorized = await request.get(`${endpoint.url}/admin/apps`)
    expect(unauthorized.status()).toBe(401)
  })

  test('a reload gets the whole transcript back from the host', async () => {
    // The client keeps nothing across a reload, so every row below arrived in
    // the bootstrap's `ProjectionSnapshot` — from the live agent handle, which
    // is still warm (`mmt-app-agents.agentIdleMs`).
    await page.reload()
    await expect(page.getByLabel('Connected')).toBeVisible({ timeout: 60_000 })
    await openChat()
    await expect(page.getByText(USER_TURN)).toBeVisible({ timeout: 60_000 })
    await expect(page.getByText(MOCK_REPLY)).toBeVisible()
  })

  test('the host restarts and the PWA reconnects with its data', async () => {
    const before = adminEndpoint()

    const pid = await restartServer('host')
    expect(pid).toBeGreaterThan(0)

    // A new process mints a new admin token and rewrites the rendezvous file.
    const after = await waitFor(
      () => {
        const current = adminEndpoint()
        return current.startedAt !== before.startedAt ? current : undefined
      },
      'a fresh admin.json from the restarted host',
      120_000,
    )
    expect(after.token).not.toBe(before.token)

    // The device is still paired and the app is still a loader row: both were
    // written to `$DSH_HOME`, not held in memory.
    const devices = await cliJson<DeviceListJson>(['device', 'list'])
    expect(devices.devices.find((d) => d.deviceId === DEVICE_ID)?.paired).toBe(true)
    const apps = await cliJson<AppListJson>(['app', 'list'])
    expect(apps.apps.map((a) => a.appId)).toContain('spend-tracker')

    // Reload, so nothing the client still had in memory can pass for recovery:
    // every frame below came from the restarted host.
    await page.reload()
    await expect(page.getByLabel('Connected')).toBeVisible({ timeout: 120_000 })
    await expect(page.getByText('$12.50').first()).toBeVisible({ timeout: 60_000 })
    await expect(page.getByText('coffee beans')).toBeVisible()
  })

  /**
   * DEFECT (host, `packages/device-server/src/bootstrap.ts` step 6 +
   * `packages/dsh/src/chat-projection/index.ts` `snapshot`): the bootstrap
   * publishes `mmtChat.snapshot(scope)`, but a scope only has a window once an
   * agent handle has been leased and `attach()`ed. On a FRESH host process no
   * handle is live, `snapshot` takes its unbound branch, and the device is sent
   * an empty window with `throughSessionSeq: -1`. The transcript is on disk the
   * whole time (see the next test).
   *
   * Repro: chat, restart the host, reconnect — the chat sheet is empty until
   * the user sends another message. Fix: the bootstrap takes a `chat` lease for
   * `conn.viewScope` before step 6 (`ctx.mmtAppAgents.lease`/`getOrResume`, the
   * same path `onChatInput` uses), or `mmtChat.snapshot` folds the persisted
   * session for a bound-but-not-live scope.
   */
  test('the transcript survives a host restart without another turn', async () => {
    await openChat()
    await expect(page.getByText(USER_TURN)).toBeVisible({ timeout: 20_000 })
  })

  test('one more turn rebinds the session and the pre-restart transcript returns', async () => {
    // Proof that the restart lost nothing durable: sending a turn leases an
    // agent for the scope, `resume` reads the persisted session, and the whole
    // conversation — including the turn from before the restart — comes back.
    await openChat()
    await page.getByPlaceholder('Message…').fill('and after the restart?')
    await page.getByRole('button', { name: 'Send' }).click()

    await expect(page.getByText('and after the restart?')).toBeVisible({ timeout: 90_000 })
    await expect(page.getByText(USER_TURN)).toBeVisible({ timeout: 90_000 })
    await expect(page.getByText(MOCK_REPLY).first()).toBeVisible()
  })
})
