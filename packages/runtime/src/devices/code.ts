/**
 * The short pairing code, and how `:id` in the admin API resolves.
 *
 * The code is the last four characters of the device id, uppercased. It never
 * travels on the wire in either direction: the device derives it from its own
 * persisted id and shows it on its screen, the operator reads it across, and
 * the host derives it again from the row. Nothing has to be transmitted, so
 * nothing can be intercepted or spoofed by a device that does not already know
 * the id it is claiming.
 *
 * @module @moumantai/runtime/devices/code
 */

/** How many trailing characters of the device id the code shows. */
export const DEVICE_CODE_LENGTH = 4

/**
 * The four-character code a device shows on its own screen.
 *
 * @param deviceId - the full device id.
 * @returns the last four characters, uppercased.
 */
export function deviceCode(deviceId: string): string {
  return deviceId.slice(-DEVICE_CODE_LENGTH).toUpperCase()
}

/**
 * Every row a `<code|device-id>` token could mean.
 *
 * A full-id match wins outright and returns exactly one row, so a device whose
 * id happens to end in another device's code is still addressable. Otherwise
 * the token is treated as a code, and MORE than one match is an error the
 * caller must surface rather than resolve — picking one would approve a device
 * the operator did not look at.
 *
 * @param ids - every known device id.
 * @param token - a full device id or a four-character code (any case).
 * @returns the matching ids; `[]` for none, more than one for an ambiguous code.
 */
export function matchDevice(ids: Iterable<string>, token: string): string[] {
  const all = [...ids]
  const exact = all.find((id) => id === token)
  if (exact !== undefined) return [exact]
  const code = token.toUpperCase()
  return all.filter((id) => deviceCode(id) === code)
}
