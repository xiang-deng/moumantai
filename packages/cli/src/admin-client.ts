/**
 * The CLI's half of the admin API (stage-5 contract §3).
 *
 * Everything the CLI does to a *running* host goes through here: installing an
 * app writes a loader row and an agent preset into the live process, and
 * approving a device changes an allowlist the connection gate reads — neither is
 * something a second process may do behind the host's back. So the CLI is a
 * client, and `$DSH_HOME/moumantai/admin.json` is how it finds the server the
 * host published on loopback.
 *
 * Two failure shapes, deliberately distinct:
 *  - {@link HostNotRunningError} — no `admin.json`, or nothing listening on the
 *    URL in it. Exit code 2: the user has to start the host, not fix a command.
 *  - {@link AdminApiError} — the host answered with `{ error: { code, message } }`.
 *    Exit code 1, and the host's own `code` is preserved so a command can branch
 *    on `DEVICE_CODE_AMBIGUOUS` without matching on prose.
 *
 * @module @moumantai/cli/admin-client
 */
import { readFileSync } from 'node:fs'
import { adminFile } from './paths.ts'

/** What the running host writes to `$DSH_HOME/moumantai/admin.json`. */
export interface AdminEndpoint {
  /** `http://127.0.0.1:<port>`. */
  url: string
  /** Bearer token, minted per process start. */
  token: string
  /** The host process id. */
  pid: number
  /** ISO timestamp of the listen. */
  startedAt: string
}

/** The host is not up, so there is nothing to talk to. */
export class HostNotRunningError extends Error {
  readonly code = 'HOST_NOT_RUNNING'
  constructor(readonly detail: string) {
    super('the Moumantai host is not running; start it with `moumantai start`')
    this.name = 'HostNotRunningError'
  }
}

/** The host answered, and said no. */
export class AdminApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'AdminApiError'
  }
}

/**
 * Read the endpoint the running host published.
 *
 * @param env - the environment to resolve `$DSH_HOME` from.
 * @returns the endpoint.
 * @throws {HostNotRunningError} when the file is missing or unreadable.
 */
export function readAdminEndpoint(env: Record<string, string | undefined>): AdminEndpoint {
  const file = adminFile(env)
  let raw: string
  try {
    raw = readFileSync(file, 'utf8')
  } catch (error) {
    throw new HostNotRunningError(
      `${file}: ${(error as NodeJS.ErrnoException).code ?? String(error)}`,
    )
  }
  let parsed: Partial<AdminEndpoint>
  try {
    parsed = JSON.parse(raw) as Partial<AdminEndpoint>
  } catch (error) {
    throw new HostNotRunningError(`${file} is not valid JSON (${String(error)})`)
  }
  if (typeof parsed.url !== 'string' || typeof parsed.token !== 'string') {
    throw new HostNotRunningError(`${file} carries no url/token`)
  }
  return {
    url: parsed.url,
    token: parsed.token,
    pid: typeof parsed.pid === 'number' ? parsed.pid : 0,
    startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : '',
  }
}

/** The `fetch` the client calls; injectable so a test can drive a local server. */
export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

/**
 * How long an ordinary admin call may take.
 *
 * Every route but two answers off in-memory state, so a minute is already
 * generous; the point of the deadline is that a host wedged mid-request must
 * not leave the CLI hanging forever with no output and no exit code.
 */
export const REQUEST_TIMEOUT_MS = 60_000

/**
 * How long install/update may take.
 *
 * These two spawn `pnpm` inside the host: a registry install of an app with
 * native dependencies genuinely takes minutes on a cold store, and timing it
 * out at 60 s would abort a working install. The ceiling is not ours to pick,
 * though: Node's `fetch` (undici) abandons a response whose headers take more
 * than 300 s, and used to surface that as "the host is not running". So this
 * stays under 300 s, and the host's own `dsh plugin add` deadline
 * (`DEFAULT_INSTALL_TIMEOUT_MS`, 240 s) stays under this — the install's own
 * error, naming the command that hung, is what reaches the user.
 */
export const INSTALL_TIMEOUT_MS = 290_000

/**
 * The deadline for one route.
 *
 * @param path - the request path.
 * @returns the timeout in ms.
 */
export function timeoutFor(path: string): number {
  if (path === '/admin/apps' || /^\/admin\/apps\/[^/]+\/update$/.test(path)) {
    return INSTALL_TIMEOUT_MS
  }
  return REQUEST_TIMEOUT_MS
}

/** One installed app, as the directory records it (contract §3). */
export interface InstallRecord {
  appId: string
  displayName: string
  description: string
  icon: string
  color: string
  version: string
  state: string
  source: string
  sourceKind: string
  artifactHash: string
  requestedCapabilities: string[]
  grantedCapabilities: string[]
  /**
   * Secret names the app declares. Absent on a record written before T7.10 —
   * the field is optional on the wire for exactly that reason.
   */
  secrets?: string[]
  /**
   * Computed by the host on every apps read (`GET /admin/apps`,
   * `GET /admin/apps/:id`): whether the app can actually run, and which
   * credential references are still unset. Names only — never a value.
   *
   * Spelled inline rather than as a shared interface because this file's
   * exported surface is the transport, and `admin-client-setup.ts` owns the
   * named `AppReadiness` the setup command works with.
   */
  readiness?: { state: string; missing: Array<{ secret: string; ref: string }> }
  [key: string]: unknown
}

/**
 * What an install or update answers with.
 *
 * `warnings` rides beside the record rather than in it: they are findings about
 * the BUILD that just ran — a compact face a watch cannot fit, an image `fit`
 * the catalog does not know — not properties of the installed app, and the host
 * deliberately does not persist them. Only the person who just typed the
 * command can act on one, which is why this is the trip they take.
 *
 * Optional on the wire so an older host, which answers `{ app }` alone, still
 * parses.
 */
export interface InstallOutcome {
  app: InstallRecord
  warnings: string[]
}

/** One device, as the pairing store records it. */
export interface DeviceRecord {
  deviceId: string
  /** `state === 'approved'`, projected by the admin API for printing. */
  paired: boolean
  /** The store's one truth: `pending` | `approved` | `revoked`. */
  state: string
  label: string
  lastSeenAt: number
  [key: string]: unknown
}

/** What a prune selects (mirrors the runtime's `PruneSelector`). */
export interface PruneRequest {
  all?: boolean
  unpaired?: boolean
  olderThanDays?: number
}

/** The host's own view of itself. */
export interface HostConfig {
  profile: string
  dshHome: string
  devicePort: number
  pairingRequired: boolean
  version: string
}

/** `GET /healthz`. */
export interface HealthReport {
  ok: boolean
  pid: number
  uptimeMs: number
  devicePort: number
}

/**
 * A typed client over the admin API.
 *
 * Construct it with {@link adminClient} so the endpoint lookup and the
 * not-running diagnosis stay in one place.
 */
export class AdminClient {
  constructor(
    private readonly endpoint: AdminEndpoint,
    private readonly fetchImpl: FetchLike = fetch,
  ) {}

  /** The base URL, for messages. */
  get url(): string {
    return this.endpoint.url
  }

  /** The host process id from `admin.json`. */
  get pid(): number {
    return this.endpoint.pid
  }

  // -- apps -----------------------------------------------------------------

  async listApps(): Promise<InstallRecord[]> {
    return (await this.request<{ apps: InstallRecord[] }>('GET', '/admin/apps')).apps
  }

  async showApp(appId: string): Promise<{ app: InstallRecord; warm: boolean; generation: number }> {
    return await this.request(`GET`, `/admin/apps/${encodeURIComponent(appId)}`)
  }

  async installApp(body: {
    src: string
    approve?: boolean
    link?: boolean
  }): Promise<InstallOutcome> {
    return outcome(
      await this.request<{ app: InstallRecord; warnings?: string[] }>('POST', '/admin/apps', body),
    )
  }

  async updateApp(appId: string): Promise<InstallOutcome> {
    return outcome(
      await this.request<{ app: InstallRecord; warnings?: string[] }>(
        'POST',
        `/admin/apps/${encodeURIComponent(appId)}/update`,
        {},
      ),
    )
  }

  async approveApp(appId: string): Promise<InstallRecord> {
    return (
      await this.request<{ app: InstallRecord }>(
        'POST',
        `/admin/apps/${encodeURIComponent(appId)}/approve`,
        {},
      )
    ).app
  }

  /**
   * Uninstall one app.
   *
   * `purge` is the destructive option and it is opt-IN, which is the opposite of
   * the `keepData` flag it replaces: an uninstall that silently deleted a
   * year of a user's spend data because they did not pass a flag is not a
   * default anyone would choose deliberately.
   *
   * @param appId - the app to remove.
   * @param purge - also delete the app's database and assets.
   * @returns whether a row was removed.
   */
  async uninstallApp(appId: string, purge: boolean): Promise<boolean> {
    const query = purge ? '?purge=true' : '?purge=false'
    return (
      await this.request<{ removed: boolean }>(
        'DELETE',
        `/admin/apps/${encodeURIComponent(appId)}${query}`,
      )
    ).removed
  }

  // -- devices --------------------------------------------------------------

  async listDevices(): Promise<{
    devices: DeviceRecord[]
    pairingWindow: { until: string } | null
  }> {
    return await this.request('GET', '/admin/devices')
  }

  /**
   * Open (or, with `0`, close) the enrollment window.
   * @param minutes - the window length; omitted, the host applies its
   * `moumantai-devices.defaultWindowMinutes` setting.
   */
  async pairDevices(minutes?: number): Promise<{ until: string | null }> {
    return await this.request(
      'POST',
      '/admin/devices/pair',
      minutes === undefined ? {} : { minutes },
    )
  }

  async approveDevice(id: string, name?: string): Promise<DeviceRecord> {
    const body = name === undefined ? {} : { name }
    return (
      await this.request<{ device: DeviceRecord }>(
        'POST',
        `/admin/devices/${encodeURIComponent(id)}/approve`,
        body,
      )
    ).device
  }

  async revokeDevice(id: string): Promise<DeviceRecord> {
    return (
      await this.request<{ device: DeviceRecord }>(
        'POST',
        `/admin/devices/${encodeURIComponent(id)}/revoke`,
        {},
      )
    ).device
  }

  async forgetDevice(id: string): Promise<boolean> {
    return (
      await this.request<{ removed: boolean }>(
        'POST',
        `/admin/devices/${encodeURIComponent(id)}/forget`,
        {},
      )
    ).removed
  }

  async renameDevice(id: string, name: string): Promise<DeviceRecord> {
    return (
      await this.request<{ device: DeviceRecord }>(
        'POST',
        `/admin/devices/${encodeURIComponent(id)}/rename`,
        { name },
      )
    ).device
  }

  async pruneDevices(selector: PruneRequest = {}): Promise<number> {
    return (await this.request<{ removed: number }>('POST', '/admin/devices/prune', selector))
      .removed
  }

  // -- host -----------------------------------------------------------------

  async config(): Promise<HostConfig> {
    return await this.request('GET', '/admin/config')
  }

  async healthz(): Promise<HealthReport> {
    return await this.request('GET', '/healthz', undefined, { auth: false })
  }

  /**
   * One admin call.
   *
   * @param method - the HTTP verb.
   * @param path - the route, starting with `/`.
   * @param body - JSON body for a write.
   * @param options - `auth: false` for the two unauthenticated routes.
   * @returns the parsed JSON body.
   * @remarks Public so the per-feature clients (`admin-client-*.ts`) build on
   * the same transport, deadline and error mapping.
   * @throws {HostNotRunningError} when the socket refuses.
   * @throws {AdminApiError} when the host answers 4xx/5xx.
   */
  async request<T>(
    method: string,
    path: string,
    body?: unknown,
    options: { auth?: boolean } = {},
  ): Promise<T> {
    const headers: Record<string, string> = { accept: 'application/json' }
    if (options.auth !== false) headers['authorization'] = `Bearer ${this.endpoint.token}`
    const timeoutMs = timeoutFor(path)
    // Per-route deadline: install/update spawn `pnpm` inside the host and take
    // minutes; everything else answers off in-memory state. Without one, a host
    // wedged mid-request hangs the terminal with no output and no exit code.
    const init: RequestInit = { method, headers, signal: AbortSignal.timeout(timeoutMs) }
    if (body !== undefined) {
      headers['content-type'] = 'application/json'
      init.body = JSON.stringify(body)
    }

    let response: Response
    try {
      response = await this.fetchImpl(`${this.endpoint.url}${path}`, init)
    } catch (error) {
      if (isTimeout(error)) {
        throw new AdminApiError(
          504,
          'REQUEST_TIMEOUT',
          `${method} ${path} did not answer within ${String(Math.round(timeoutMs / 1000))}s`,
        )
      }
      // A refused or reset socket means the host published `admin.json` and then
      // went away — the same user-facing situation as a missing file.
      throw new HostNotRunningError(`${method} ${this.endpoint.url}${path}: ${describe(error)}`)
    }

    const text = await response.text()
    const parsed: unknown = text.length ? safeJson(text) : {}
    if (!response.ok) {
      const err = (parsed as { error?: { code?: string; message?: string } }).error
      throw new AdminApiError(
        response.status,
        err?.code ?? `HTTP_${String(response.status)}`,
        err?.message ?? `${method} ${path} failed with ${String(response.status)}`,
      )
    }
    return parsed as T
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return { error: { code: 'BAD_RESPONSE', message: text.slice(0, 500) } }
  }
}

/**
 * Normalize an install/update body into an {@link InstallOutcome}.
 *
 * A host older than this field answers `{ app }` with no `warnings`, which is
 * "nothing to say" and not "unknown" — so it becomes an empty list here rather
 * than an `undefined` every caller would have to defend against.
 */
function outcome(body: { app: InstallRecord; warnings?: string[] }): InstallOutcome {
  return { app: body.app, warnings: body.warnings ?? [] }
}

/**
 * Whether a `fetch` rejection is a deadline rather than a dead socket: our own
 * signal, or undici's response-headers timeout (the host accepted the request
 * and is still working on it).
 */
function isTimeout(error: unknown): boolean {
  const name = (error as { name?: unknown } | null)?.name
  const cause = (error as { cause?: { code?: unknown } } | null)?.cause?.code
  return name === 'TimeoutError' || name === 'AbortError' || cause === 'UND_ERR_HEADERS_TIMEOUT'
}

function describe(error: unknown): string {
  const cause = (error as { cause?: { code?: string; message?: string } }).cause
  return cause?.code ?? cause?.message ?? (error instanceof Error ? error.message : String(error))
}

/**
 * The client for the host this `$DSH_HOME` belongs to.
 *
 * @param env - the environment to resolve `$DSH_HOME` from.
 * @param fetchImpl - override for tests.
 * @returns the client.
 * @throws {HostNotRunningError} when no endpoint is published.
 */
export function adminClient(
  env: Record<string, string | undefined>,
  fetchImpl: FetchLike = fetch,
): AdminClient {
  return new AdminClient(readAdminEndpoint(env), fetchImpl)
}
