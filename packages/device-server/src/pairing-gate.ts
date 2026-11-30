/**
 * The handshake gate: decode the hello, decide the device, or close the socket.
 *
 * Ordering is load-bearing and v1 proved it with a test: a MALFORMED hello gets
 * `INVALID_HELLO`, never `PAIRING_REQUIRED`. A device that cannot even state a
 * valid identity has not been refused by the allowlist — it has not been
 * understood — and telling it "you are not paired" would send it into the
 * pairing-retry loop forever.
 *
 * @module @moumantai/device-server/pairing-gate
 */
import { fromBinary } from '@bufbuild/protobuf'
import {
  ClientMessageSchema,
  CloseCode,
  DeviceShape,
} from '@moumantai/protocol/generated/moumantai/v1'
import type { ClientHello } from '@moumantai/protocol/generated/moumantai/v1'
import type { DeviceProfileRow, GateVerdict, MmtDevices } from '@moumantai/runtime'
import { isValidHello, toBuf } from './wire.ts'

/** What the gate decided about one pre-handshake frame. */
export type GateOutcome =
  | { ok: true; hello: ClientHello; profile: DeviceProfileRow }
  | { ok: false; close: CloseCode; reason: string }

/**
 * Decode a pre-handshake frame into a hello, or say how to close the socket.
 *
 * @param raw - the frame bytes.
 * @param isBinary - whether `ws` reported a binary frame.
 * @param maxBytes - pre-handshake frame cap.
 * @returns the parsed hello and its cached profile, or a close decision.
 */
export function readHello(
  raw: ArrayBuffer | Buffer | Buffer[],
  isBinary: boolean,
  maxBytes: number,
): GateOutcome {
  // The subprotocol is binary-only; a text frame before the handshake is not a
  // protocol error we can report, because there is no session to report on.
  if (!isBinary) return { ok: false, close: CloseCode.INVALID_HELLO, reason: 'text frame' }
  const buf = toBuf(raw)
  if (buf.byteLength > maxBytes) {
    return { ok: false, close: CloseCode.FRAME_TOO_LARGE, reason: 'hello too large' }
  }
  let hello: ClientHello
  try {
    const msg = fromBinary(ClientMessageSchema, buf)
    if (msg.payload.case !== 'hello') {
      return { ok: false, close: CloseCode.INVALID_HELLO, reason: 'expected hello' }
    }
    hello = msg.payload.value
  } catch {
    return { ok: false, close: CloseCode.INVALID_HELLO, reason: 'undecodable hello' }
  }
  if (!isValidHello(hello)) {
    return { ok: false, close: CloseCode.INVALID_HELLO, reason: 'invalid hello' }
  }
  return { ok: true, hello, profile: profileOf(hello) }
}

/** What the device declared about its screen, defaulted for a terse client. */
export function profileOf(hello: ClientHello): DeviceProfileRow {
  return {
    deviceClass: hello.deviceClass,
    width: hello.deviceProfile?.width ?? 0,
    height: hello.deviceProfile?.height ?? 0,
    shape: hello.deviceProfile?.shape ?? DeviceShape.UNSPECIFIED,
  }
}

/**
 * Run the allowlist gate for a decoded hello.
 *
 * @param devices - the pairing store.
 * @param hello - the decoded hello.
 * @param profile - its cached profile.
 * @param pairingRequired - the row's config.
 * @returns the verdict; only `approved` may proceed.
 */
export async function gateHello(
  devices: MmtDevices,
  hello: ClientHello,
  profile: DeviceProfileRow,
  pairingRequired: boolean,
): Promise<GateVerdict> {
  return devices.gate({ deviceId: hello.deviceId!, profile }, pairingRequired)
}
