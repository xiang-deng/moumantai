/**
 * The two ways a device lookup fails. Both carry the `code` the admin API
 * puts straight into its error envelope (stage-5 contract §3).
 *
 * @module @moumantai/runtime/devices/errors
 */
import { MoumantaiRuntimeError } from '../errors.ts'

/** No row matches the id or code. */
export class DeviceUnknownError extends MoumantaiRuntimeError {
  readonly code = 'DEVICE_UNKNOWN'
  constructor(readonly token: string) {
    super(`DEVICE_UNKNOWN: no device matching "${token}"`)
    this.name = 'DeviceUnknownError'
  }
}

/**
 * More than one device shares the four-character code.
 *
 * The operator has to pass the full id: with a 16-bit code space a collision is
 * unlikely but not rare enough to resolve by guessing, and guessing here would
 * approve a device nobody looked at.
 */
export class DeviceCodeAmbiguousError extends MoumantaiRuntimeError {
  readonly code = 'DEVICE_CODE_AMBIGUOUS'
  constructor(
    readonly token: string,
    readonly matches: readonly string[],
  ) {
    super(
      `DEVICE_CODE_AMBIGUOUS: ${String(matches.length)} devices share the code "${token.toUpperCase()}" ` +
        `(${matches.join(', ')}); pass the full device id`,
    )
    this.name = 'DeviceCodeAmbiguousError'
  }
}
