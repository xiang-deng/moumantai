/**
 * `moumantai auth <provider> [--method oauth|api-key]`.
 *
 * A thin CLI over `ctx.authorization.begin()` (P14): Moumantai owns no OAuth
 * client, no PKCE, no callback server and no token storage. The flow that knows
 * how to obtain the credential is registered by `dsh-llm-pi-ai`, and it commits
 * the record itself through `ctx.credentials`, which lands in
 * `$DSH_HOME/.credentials.yaml`.
 *
 * The tree booted here is kernel-only (see `../boot.ts`), so `auth` opens no
 * socket, mounts no app and starts no agent. It is safe to run beside a live
 * host: nothing in this tree writes a session or a Moumantai domain, and the
 * credentials store re-reads under a cross-process writer lock and hot-publishes
 * the change to whoever else has it open.
 *
 * @module @moumantai/cli/commands/auth
 */
import { credentialKey, parseCredentialKey, type CredentialKey } from '@deepseek-ai/dsh-credentials'
import type { AuthorizationInteraction } from '@deepseek-ai/dsh-authorization'
import {
  EXIT_ERROR,
  EXIT_OK,
  GLOBAL_OPTIONS,
  flag,
  optionalString,
  parse,
  profileOf,
  requirePositional,
  UsageError,
  type OptionSpec,
} from '../args.ts'
import { bootKernelOnly } from '../boot.ts'
import { terminalInteraction } from '../interaction.ts'
import type { Io } from '../io.ts'

/** The plugin scope every pi-ai provider flow is keyed under (P14). */
export const PI_AI_SCOPE = 'llm-pi-ai'

const OPTIONS: OptionSpec = {
  ...GLOBAL_OPTIONS,
  method: { type: 'string' },
  list: { type: 'boolean' },
}

/**
 * The credential key for a provider argument.
 *
 * Accepts a bare provider id (`anthropic`), which is keyed under the pi-ai
 * scope, or an explicit `<scope>/<id>` for a flow another plugin registered.
 *
 * @param provider - the argument as typed.
 * @returns the branded key.
 */
export function providerKey(provider: string): CredentialKey {
  return provider.includes('/')
    ? parseCredentialKey(provider)
    : credentialKey(PI_AI_SCOPE, provider)
}

/**
 * Run one authorization attempt.
 *
 * @param io - the terminal.
 * @param argv - arguments after the verb.
 * @param options - `interaction` overrides the terminal surface (tests).
 * @returns 0 when authorized, 1 when cancelled or refused.
 */
export async function runAuth(
  io: Io,
  argv: string[],
  options: { interaction?: AuthorizationInteraction } = {},
): Promise<number> {
  const parsed = parse(argv, OPTIONS)
  const profile = profileOf(parsed, io.env)
  const listOnly = flag(parsed, 'list')
  const provider = listOnly ? undefined : requirePositional(parsed, 0, 'provider')
  const method = optionalString(parsed, 'method')
  if (method !== undefined && method === '') throw new UsageError('--method needs a value')

  const host = await bootKernelOnly({ profile, env: io.env })
  const controller = new AbortController()
  const onInterrupt = (): void => controller.abort()
  process.on('SIGINT', onInterrupt)

  try {
    const authorization = host.ctx.authorization

    if (listOnly || provider === undefined) {
      const entries = authorization.list()
      if (flag(parsed, 'json')) {
        io.out(
          JSON.stringify(
            { flows: entries.map((e) => ({ key: e.key, label: e.label, methods: e.methods })) },
            undefined,
            2,
          ),
        )
      } else {
        io.out(`${String(entries.length)} login flow(s):`)
        for (const entry of entries) {
          io.out(
            `  ${String(entry.key).padEnd(28)} ${entry.label} [${entry.methods.map((m) => m.id).join(', ')}]`,
          )
        }
      }
      return EXIT_OK
    }

    const key = providerKey(provider)
    const entry = authorization.describe(key)
    if (!entry) {
      io.err(`no login flow for "${String(key)}".`)
      io.err('Run `moumantai auth --list` to see the providers this host can authorize.')
      return EXIT_ERROR
    }
    if (method !== undefined && !entry.methods.some((m) => m.id === method)) {
      io.err(
        `"${method}" is not a login method for ${entry.label}; it offers ${entry.methods.map((m) => m.id).join(', ')}.`,
      )
      return EXIT_ERROR
    }

    const surface = options.interaction ?? terminalInteraction(io).interaction
    io.out(
      `Authorizing ${entry.label} (${String(key)}) via ${method ?? entry.methods[0]?.id ?? 'default'}…`,
    )

    const outcome = await authorization.begin({
      key,
      ...(method === undefined ? {} : { method }),
      interaction: surface,
      signal: controller.signal,
    })

    if (outcome.status === 'authorized') {
      io.out(`Authorized. The record is stored in ${String(key)}.`)
      return EXIT_OK
    }
    io.out('Cancelled; nothing was stored.')
    return EXIT_ERROR
  } catch (error) {
    io.err(`authorization failed: ${error instanceof Error ? error.message : String(error)}`)
    return EXIT_ERROR
  } finally {
    process.off('SIGINT', onInterrupt)
    await host.dispose()
  }
}
