/**
 * T7.1 — voice over a real socket.
 *
 * `packages/voice/tests/relay.test.ts` covers the pipeline; these cases cover
 * the half only the shell can do, against the composed host with `mmt-voice`
 * mounted from the bundle patch: an audio envelope becomes a user turn, a
 * `ttsRequest` becomes audio frames on the way back, and neither leaks to a
 * second device on the same scope.
 *
 * No key is set, so the row mounts `MockAudioService` — which is the point:
 * every assertion here holds on a machine with no vendor account. Its
 * transcript is `mockTranscript(audio.length)` (deterministic, derived from
 * the input's byte length rather than one fixed canned line — see
 * `packages/voice/src/mock-audio.ts`), and its canned speech is one second of
 * PCM16 silence at 16 kHz (32 000 bytes → eight 4096-byte chunks).
 *
 * Ported from v1's `multidevice` integration suite, whose voice case asserted
 * the same isolation against `voiceRelay.getState()` directly.
 */
import { afterEach, describe, expect, it } from 'vitest'
import {
  AudioFormat,
  ProtocolErrorCode,
  VoiceStateValue,
} from '@moumantai/protocol/generated/moumantai/v1'
import {
  audioChunkHeader,
  decodeAudioHeader,
  encodeAudioFrame,
  parseBinaryFrame,
} from '@moumantai/protocol'
import { bootTestHost, waitFor, type TestHost } from '@moumantai/test-support'
import { mockTranscript } from '@moumantai/voice'
import type {} from '@moumantai/runtime'
import type {} from '@moumantai/dsh'
import { connect, hello, ofCase, watchHello, type Client } from './support.ts'

let host: TestHost | undefined

afterEach(async () => {
  await host?.dispose()
  host = undefined
})

/** Boot the composed profile with pairing off and a known LLM reply. */
async function boot(reply = 'here they are'): Promise<TestHost> {
  return await bootTestHost({
    reply,
    patch: [{ id: 'mmt-device-server', config: { pairingRequired: false } }],
  })
}

/** Put one PCM16 chunk on the wire, the way every shipped client does. */
function sendAudio(
  client: Client,
  opts: { scope?: string; final: boolean; bytes?: number; clientMsgId?: string },
): void {
  const frame = encodeAudioFrame(
    audioChunkHeader({
      scope: opts.scope ?? 'home',
      format: AudioFormat.PCM16,
      sampleRate: 16_000,
      final: opts.final,
      ...(opts.clientMsgId === undefined ? {} : { clientMsgId: opts.clientMsgId }),
    }),
    new Uint8Array(opts.bytes ?? 320),
  )
  client.ws.send(Buffer.from(frame))
}

/** Every voice state a device was told about, in order. */
function voiceStates(client: Client): VoiceStateValue[] {
  const out: VoiceStateValue[] = []
  for (const received of client.received) {
    if (received.msg.payload.case === 'voiceState') out.push(received.msg.payload.value.state)
  }
  return out
}

/** The texts of the newest chat window a device holds (a window replaces the last). */
function latestWindow(client: Client): string[] {
  for (const received of [...client.received].reverse()) {
    const payload = received.msg.payload
    if (payload.case !== 'projectionSnapshot' && payload.case !== 'projectionDelta') continue
    if (payload.value.payload.case !== 'chat') continue
    return payload.value.payload.value.entries.map((entry) => entry.text)
  }
  return []
}

/** Every chat row a device holds, newest window first. */
function chatText(client: Client): string[] {
  const out: string[] = []
  for (const received of client.received) {
    if (received.case !== 'projectionSnapshot' && received.case !== 'projectionDelta') continue
    const value =
      received.msg.payload.case === 'projectionSnapshot' ||
      received.msg.payload.case === 'projectionDelta'
        ? received.msg.payload.value
        : undefined
    if (value?.payload.case !== 'chat') continue
    for (const entry of value.payload.value.entries) out.push(entry.text)
  }
  return out
}

describe('speech in', () => {
  it('buffers until `final`, then transcribes into a real user turn', async () => {
    host = await boot('here they are')
    const client = await connect(host.port, hello('phone-1'))
    await client.wait(ofCase('helloOk'), 'helloOk')

    sendAudio(client, { final: false })
    sendAudio(client, { final: false })
    sendAudio(client, { final: true })

    // Three default-sized (320 B) chunks land in one buffer before `final`.
    await waitFor(() => chatText(client).includes(mockTranscript(3 * 320)), 30_000)
    // The relay announces `thinking` when it starts the STT call; nothing
    // announces `listening`, because a buffered chunk returns no event at all.
    expect(voiceStates(client)).toContain(VoiceStateValue.THINKING)
    // A dictated message is an ordinary turn: it lands in the log the same way
    // a typed one does, and the agent answers it.
    await waitFor(() => chatText(client).includes('here they are'), 30_000)
    client.close()
  }, 120_000)

  it('a clip replayed under the same client_msg_id is one turn; a new id is another', async () => {
    host = await boot('heard you')
    const client = await connect(host.port, hello('phone-replay'))
    await client.wait(ofCase('helloOk'), 'helloOk')

    // An offline queue replays the clip it could not deliver — same bytes, same
    // id — and the first copy may or may not have landed. The id is on the
    // final chunk, which is the only one that yields a transcript.
    sendAudio(client, { final: true, clientMsgId: 'clip-1' })
    sendAudio(client, { final: true, clientMsgId: 'clip-1' })
    sendAudio(client, { final: true, clientMsgId: 'clip-2' })

    const said = mockTranscript(320)
    await waitFor(() => latestWindow(client).filter((t) => t === 'heard you').length === 2, 30_000)
    // Room for a third turn that should not exist.
    await new Promise<void>((resolve) => setTimeout(resolve, 1_500))
    const window = latestWindow(client)
    expect(window.filter((t) => t === said)).toHaveLength(2)
    expect(window.filter((t) => t === 'heard you')).toHaveLength(2)
    expect(host.ctx.mmtAppAgents.accepted('clip-1')).toBe(true)
    expect(host.ctx.mmtAppAgents.accepted('clip-2')).toBe(true)
    client.close()
  }, 120_000)

  it('keeps two devices independent — voice is per session, not per scope', async () => {
    host = await boot()
    const phone = await connect(host.port, hello('phone-2'))
    const watch = await connect(host.port, watchHello('watch-2'))
    await phone.wait(ofCase('helloOk'), 'phone helloOk')
    await watch.wait(ofCase('helloOk'), 'watch helloOk')

    // Both are listening; only the phone finishes its utterance.
    sendAudio(watch, { final: false })
    sendAudio(phone, { final: false })
    sendAudio(phone, { final: true })

    await phone.wait(ofCase('voiceState'), 'the phone going to thinking')
    expect(host.ctx.mmtDeviceServer.voiceStateOf('phone-2')).toBe(VoiceStateValue.THINKING)
    // The watch is mid-utterance and was told nothing — a second device on the
    // same scope must not see another microphone's state.
    expect(voiceStates(watch)).toEqual([])
    expect(host.ctx.mmtDeviceServer.voiceStateOf('watch-2')).toBe(VoiceStateValue.IDLE)

    // The transcript itself proves BUFFER isolation, not just state delivery.
    // The phone sent two 320 B chunks of its own — 640 B total. If the
    // relay's per-session key were collapsed to one shared key across
    // connections, the watch's still-buffered 320 B chunk (sent first, above)
    // would be concatenated into the phone's `final` too, transcribing 960 B
    // instead of the phone's own 640.
    await waitFor(() => chatText(phone).includes(mockTranscript(640)), 30_000)
    expect(chatText(phone)).not.toContain(mockTranscript(960))

    phone.close()
    watch.close()
  }, 120_000)

  it('refuses a mid-utterance scope change rather than mixing the buffers', async () => {
    host = await boot()
    const client = await connect(host.port, hello('phone-3'))
    await client.wait(ofCase('helloOk'), 'helloOk')

    sendAudio(client, { scope: 'home', final: false })
    sendAudio(client, { scope: 'app:spend-tracker', final: false })

    const error = await client.wait(ofCase('error'), 'the cross-scope error')
    if (error.msg.payload.case !== 'error') throw new Error('wrong case')
    expect(error.msg.payload.value.message).toContain('voice_scope_changed')
    expect(voiceStates(client)).toContain(VoiceStateValue.IDLE)
    expect(client.closeCode()).toBeUndefined()
    client.close()
  }, 120_000)
})

describe('speech out', () => {
  it('answers a ttsRequest with PCM16 chunks and a final flag on the last one', async () => {
    host = await boot()
    const client = await connect(host.port, hello('phone-4'))
    await client.wait(ofCase('helloOk'), 'helloOk')

    client.send({ payload: { case: 'ttsRequest', value: { text: 'here they are' } } })

    await waitFor(() => voiceStates(client).includes(VoiceStateValue.IDLE), 20_000)

    // One second of 16 kHz PCM16 is 32 000 bytes; the relay splits at 4096.
    const headers = client.binary.map((frame) => {
      const parsed = parseBinaryFrame(frame)
      if (parsed === null) throw new Error('unparseable audio frame')
      return { header: decodeAudioHeader(parsed.headerBytes), payload: parsed.payload.length }
    })
    expect(headers.length).toBe(8)
    expect(headers.every((h) => h.header.format === AudioFormat.PCM16)).toBe(true)
    expect(headers.every((h) => h.header.sampleRate === 16_000)).toBe(true)
    expect(headers.slice(0, -1).every((h) => h.header.final === false)).toBe(true)
    expect(headers[headers.length - 1]!.header.final).toBe(true)
    expect(headers.reduce((total, h) => total + h.payload, 0)).toBe(32_000)

    expect(voiceStates(client)).toEqual([VoiceStateValue.SPEAKING, VoiceStateValue.IDLE])
    client.close()
  }, 120_000)
  it('spends the tap budget: a synthesis is a vendor call a device can repeat', async () => {
    host = await bootTestHost({
      patch: [
        {
          id: 'mmt-device-server',
          config: { pairingRequired: false, rateLimit: { actionsPer30s: 1 } },
        },
      ],
    })
    const client = await connect(host.port, hello('phone-5'))
    await client.wait(ofCase('helloOk'), 'helloOk')

    client.send({ payload: { case: 'ttsRequest', value: { text: 'one' } } })
    client.send({ payload: { case: 'ttsRequest', value: { text: 'two' } } })
    const limited = await client.wait(ofCase('error'), 'the second, refused')
    if (limited.msg.payload.case !== 'error') throw new Error('wrong case')
    expect(limited.msg.payload.value.code).toBe(ProtocolErrorCode.RATE_LIMITED)
    client.close()
  }, 120_000)
})

describe('the buffer cap', () => {
  it('answers AUDIO_OVERFLOW and resets to idle rather than growing without bound', async () => {
    host = await boot()
    const client = await connect(host.port, hello('phone-5'))
    await client.wait(ofCase('helloOk'), 'helloOk')

    // The relay's default cap is 960 000 bytes — 30 s of speech. 16 chunks of
    // 64 KiB clear it without getting anywhere near the socket's `maxPayload`.
    for (let i = 0; i < 16; i += 1) sendAudio(client, { final: false, bytes: 65_536 })

    const error = await client.wait(ofCase('error'), 'the overflow error')
    if (error.msg.payload.case !== 'error') throw new Error('wrong case')
    expect(error.msg.payload.value.code).toBe(ProtocolErrorCode.AUDIO_OVERFLOW)
    expect(error.msg.payload.value.message).toContain('audio_overflow')
    expect(voiceStates(client)).toContain(VoiceStateValue.IDLE)
    expect(client.closeCode()).toBeUndefined()
    client.close()
  }, 120_000)
})
