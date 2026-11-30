/**
 * `moumantai device …` — the pairing surface, over the admin API.
 *
 * Pairing is closed by default. An unknown device is recorded as `pending` only
 * while an enrollment window is open; outside one it is refused and not
 * recorded at all, so an unattended host cannot accumulate junk rows from
 * whatever is scanning the LAN.
 *
 * The short **code** is the last four hex characters of the device id,
 * uppercased. It is derived here rather than sent by the host, because it never
 * travels on the wire in either direction — the device shows it on its own
 * screen from its own id, and the user reads it across.
 *
 * @module @moumantai/cli/commands/device
 */
import {
  EXIT_ERROR,
  EXIT_OK,
  GLOBAL_OPTIONS,
  flag,
  optionalInt,
  optionalString,
  parse,
  requirePositional,
  subcommandOf,
  UsageError,
  type OptionSpec,
} from '../args.ts'
import { AdminApiError, type DeviceRecord, type PruneRequest } from '../admin-client.ts'
import { deviceCode, pruneVictims, type DeviceRow } from '@moumantai/runtime'
import { openAdmin, type AdminCommandOptions } from '../admin-command.ts'
import type { Io } from '../io.ts'

const SUBCOMMANDS = ['list', 'pair', 'approve', 'revoke', 'forget', 'rename', 'prune'] as const

const OPTIONS: OptionSpec = {
  ...GLOBAL_OPTIONS,
  minutes: { type: 'string' },
  name: { type: 'string' },
  'older-than-days': { type: 'string' },
  /** `device list --all`: include revoked rows, which are hidden by default. */
  all: { type: 'boolean' },
  /** `device prune --unpaired`: drop every un-approved row, regardless of age. */
  unpaired: { type: 'boolean' },
  /** Skip the confirmation on a destructive prune. */
  yes: { type: 'boolean' },
}

/** Longest enrollment window the host will open (mirrors `MAX_WINDOW_MINUTES`). */
export const MAX_PAIR_MINUTES = 1_440

/**
 * The four-character code a device shows on its own screen.
 *
 * Re-exported from `@moumantai/runtime` rather than re-derived: the device, the
 * host and this printer all have to agree on which four characters, and a
 * second `slice(-4)` here is a second definition that can drift from the one
 * the allowlist resolves codes with.
 */
export { deviceCode }

/**
 * Dispatch one `device` subcommand.
 *
 * @param io - the terminal.
 * @param argv - arguments after `device`.
 * @param options - admin transport overrides.
 * @returns the exit code.
 */
export async function runDevice(
  io: Io,
  argv: string[],
  options: AdminCommandOptions = {},
): Promise<number> {
  const [sub, ...rest] = argv
  if (sub === undefined) throw new UsageError(`usage: moumantai device ${SUBCOMMANDS.join('|')}`)

  const verb = subcommandOf('device', sub, SUBCOMMANDS)
  const parsed = parse(rest, OPTIONS)
  const json = flag(parsed, 'json')
  const client = await openAdmin(io, parsed, options)

  switch (verb) {
    case 'list': {
      const all = flag(parsed, 'all')
      const { devices: rows, pairingWindow } = await client.listDevices()
      // Revoked rows are hidden by default: they exist so a revocation is not
      // undone by the device reconnecting, not because the operator wants to
      // read them every time. `--all` shows them (v1's flag).
      const devices = all ? rows : rows.filter((device) => device.state !== 'revoked')
      const hidden = rows.length - devices.length
      if (json) {
        io.out(JSON.stringify({ devices, pairingWindow }, undefined, 2))
        return EXIT_OK
      }
      if (devices.length === 0) {
        io.out('No devices.')
      } else {
        const codes = new Map<string, number>()
        for (const device of devices)
          codes.set(deviceCode(device.deviceId), (codes.get(deviceCode(device.deviceId)) ?? 0) + 1)
        io.out(
          `${'STATUS'.padEnd(8)} ${'CODE'.padEnd(6)} ${'NAME'.padEnd(20)} ${'LAST SEEN'.padEnd(22)} DEVICE ID`,
        )
        for (const device of devices) {
          const code = deviceCode(device.deviceId)
          const shared = (codes.get(code) ?? 0) > 1 ? '*' : ' '
          io.out(
            `${statusOf(device).padEnd(8)} ${(code + shared).padEnd(6)} ${String(device.label || '—').padEnd(20)} ${lastSeen(device).padEnd(22)} ${device.deviceId}`,
          )
        }
        if ([...codes.values()].some((n) => n > 1)) {
          io.out('')
          io.out('* code shared by more than one device — pass the full device id.')
        }
        const pending = devices.filter((d) => d.state === 'pending')
        if (pending.length) {
          io.out('')
          io.out(`${String(pending.length)} pending. Approve with: moumantai device approve <code>`)
        }
        if (hidden > 0) {
          io.out('')
          io.out(`${String(hidden)} revoked row(s) hidden; show them with --all.`)
        }
      }
      io.out(
        pairingWindow
          ? `Enrollment window open until ${pairingWindow.until}.`
          : 'Enrollment window closed.',
      )
      return EXIT_OK
    }

    case 'pair': {
      // No CLI-side default: an omitted --minutes lets the host apply its
      // `moumantai-devices.defaultWindowMinutes` setting (v1's 5 unless edited).
      const minutes = optionalInt(parsed, 'minutes')
      if (minutes !== undefined && minutes < 0) {
        throw new UsageError(
          '--minutes must be >= 0 (0 closes the window). ' +
            'A negative value needs to be attached anyway: --minutes=-5.',
        )
      }
      if (minutes !== undefined && minutes > MAX_PAIR_MINUTES) {
        throw new UsageError(
          `--minutes must be at most ${String(MAX_PAIR_MINUTES)} (one day); ` +
            'a longer window is just leaving pairing open.',
        )
      }
      const { until } = await client.pairDevices(minutes)
      if (json) {
        io.out(JSON.stringify({ minutes: minutes ?? null, until }, undefined, 2))
      } else if (minutes === 0 || until === null) {
        io.out('Enrollment window closed.')
      } else {
        io.out(
          minutes === undefined
            ? `Enrollment window open until ${until} (the host's default length).`
            : `Enrollment window open for ${String(minutes)} min (until ${until}).`,
        )
        io.out('Power on the device, then read the code off its screen and run:')
        io.out('  moumantai device approve <code>')
      }
      return EXIT_OK
    }

    case 'approve': {
      const token = requirePositional(parsed, 0, 'code|device-id')
      const name = optionalString(parsed, 'name')
      try {
        const device = await client.approveDevice(token, name)
        if (json) io.out(JSON.stringify({ device }, undefined, 2))
        else
          io.out(
            `Paired: ${deviceCode(device.deviceId)} (${device.deviceId})${device.label ? ` — "${device.label}"` : ''}`,
          )
        return EXIT_OK
      } catch (error) {
        if (error instanceof AdminApiError && error.code === 'DEVICE_CODE_AMBIGUOUS') {
          io.err(`Ambiguous code "${token}": ${error.message}`)
          io.err('Re-run with the full device id (see `moumantai device list`).')
          return EXIT_ERROR
        }
        throw error
      }
    }

    case 'revoke': {
      const device = await client.revokeDevice(requirePositional(parsed, 0, 'code|device-id'))
      if (json) io.out(JSON.stringify({ device }, undefined, 2))
      else {
        io.out(`Revoked: ${deviceCode(device.deviceId)} (${device.deviceId}).`)
        io.out('  The row is kept (see `device list --all`); it takes effect on the next connect.')
      }
      return EXIT_OK
    }

    case 'forget': {
      const token = requirePositional(parsed, 0, 'code|device-id')
      const removed = await client.forgetDevice(token)
      if (json) io.out(JSON.stringify({ removed }, undefined, 2))
      else if (removed)
        io.out(`Forgotten (row deleted): ${token}. It returns as pending if it reconnects.`)
      else io.out(`No device matching "${token}".`)
      return removed ? EXIT_OK : EXIT_ERROR
    }

    case 'rename': {
      const token = requirePositional(parsed, 0, 'code|device-id')
      const name = optionalString(parsed, 'name') ?? parsed.positionals.slice(1).join(' ')
      if (name === '') throw new UsageError('rename needs --name <label> (or a trailing name)')
      const device = await client.renameDevice(token, name)
      if (json) io.out(JSON.stringify({ device }, undefined, 2))
      else
        io.out(`Renamed ${deviceCode(device.deviceId)} (${device.deviceId}) → "${device.label}".`)
      return EXIT_OK
    }

    case 'prune': {
      const olderThanDays = optionalInt(parsed, 'older-than-days')
      const selector: PruneRequest = {
        ...(flag(parsed, 'all') ? { all: true } : {}),
        ...(flag(parsed, 'unpaired') ? { unpaired: true } : {}),
        ...(olderThanDays === undefined ? {} : { olderThanDays }),
      }
      if (Object.keys(selector).length === 0) {
        throw new UsageError(
          'say what to prune: --older-than-days <N> (not seen in N days), ' +
            '--unpaired (every un-approved row), or --all (wipe the allowlist). ' +
            'Add --yes to skip the confirmation.',
        )
      }
      if (olderThanDays !== undefined && olderThanDays < 1) {
        throw new UsageError('--older-than-days must be at least 1')
      }

      // Preview with the SAME predicate the host deletes with (it lives in
      // `@moumantai/runtime`), so the number in the question is the number of
      // rows that go.
      const { devices } = await client.listDevices()
      const victims = pruneVictims(devices as unknown as DeviceRow[], selector)
      const confirmed = flag(parsed, 'yes')
      if (victims.length === 0) {
        if (json) io.out(JSON.stringify({ removed: 0, selector, confirmed }, undefined, 2))
        else io.out('Nothing to prune.')
        return EXIT_OK
      }
      const approved = victims.filter((row) => row.state === 'approved').length
      if (!confirmed && json) {
        // `--json` is an output flag, never an authorisation (the same rule as
        // `db prune` and `app cache-clear`): a script that forgot `--yes` gets the
        // preview and deletes nothing.
        io.out(
          JSON.stringify(
            { removed: 0, wouldRemove: victims.length, approved, selector, confirmed: false },
            undefined,
            2,
          ),
        )
        return EXIT_OK
      }
      if (!confirmed) {
        io.out(
          `Delete ${String(victims.length)} device row(s)` +
            (approved > 0
              ? ` — including ${String(approved)} PAIRED, which will need re-approval`
              : '') +
            ':',
        )
        for (const row of victims) io.out(`  ${deviceCode(row.deviceId)}  ${row.deviceId}`)
        const answer = (await io.readLine({ prompt: 'Continue? [y/N] ' })).trim().toLowerCase()
        if (answer !== 'y' && answer !== 'yes') {
          io.out('Aborted.')
          return EXIT_OK
        }
      }
      const removed = await client.pruneDevices(selector)
      if (json) io.out(JSON.stringify({ removed, selector, confirmed: true }, undefined, 2))
      else io.out(removed === 0 ? 'Nothing to prune.' : `Pruned ${String(removed)} device row(s).`)
      return EXIT_OK
    }
  }
}

/** PAIRED / PENDING / REVOKED, from the store's one truth. */
function statusOf(device: DeviceRecord): string {
  if (device.state === 'approved') return 'PAIRED'
  if (device.state === 'revoked') return 'REVOKED'
  return 'PENDING'
}

function lastSeen(device: DeviceRecord): string {
  if (typeof device.lastSeenAt !== 'number' || device.lastSeenAt === 0) return '—'
  return new Date(device.lastSeenAt).toISOString().replace('T', ' ').slice(0, 19)
}
