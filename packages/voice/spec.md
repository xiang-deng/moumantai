# `@moumantai/voice`

**Purpose.** Audio pipeline: buffers client audio, delegates STT/TTS to an `AudioService`, and emits events for the caller to forward.

**Mounted by `mmt-voice`** (T7.1) — `@moumantai/device-server/voice`, which
builds an `AudioService`, constructs the relay against the shell and attaches it
with `mmtDeviceServer.useVoice(relay)`. The row cannot live here: this package
is a leaf (`scripts/check-package-boundaries.mjs`, `voice-is-a-leaf`) and may
not import Cordis, DSH or any plane. The `openai` dependency is still declared
here rather than on the shell, but the barrel re-exports `OpenAIAudioService`
eagerly, so a host that mounts the row does load the vendor SDK. Every path
below is relative to `packages/voice/src/`.

## Public API

### `AudioService` (interface, `audio-service.ts`)

```typescript
interface AudioService {
  transcribe(audio: Buffer, codec: AudioCodec): Promise<string>
  synthesize(text: string, voice?: string): Promise<Buffer>
}
```

### `VoiceRelay` (`relay.ts`)

```typescript
constructor(audio: AudioService, options: VoiceRelayOptions)

interface VoiceRelayOptions {
  maxAudioBytes?: number
  listeningIdleTtlMs?: number     // default 30_000
  clientStore: VoiceRelayClientStore   // per-client voice-state sink (required)
  send: (sessionId, message) => void   // wire push on TTL expiry (required)
  log: (message: string) => void       // diagnostics sink (required; `ctx.logger.info`)
}
```

| Method                               | Description                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `handleAudioInput(opts)`             | Buffer incoming audio. `opts: { voiceKey, scope, data, format, sampleRate, final }`. On `final: true`, concatenate and transcribe. Every non-final chunk (re)arms the 30 s listening-idle TTL. Cross-scope guard: if a chunk's `scope` differs from the utterance's starting scope, the buffer is discarded and an error event is returned. Returns `VoiceRelayEvent[]`. |
| `synthesizeResponse(text, voiceKey)` | TTS the given text. Returns audio chunks + state events.                                                                                                                                                                                                                                                                                                                 |
| `handleInterruption(voiceKey)`       | Cancel synthesis, transition to `listening`.                                                                                                                                                                                                                                                                                                                             |
| `getState(voiceKey)`                 | Current `VoiceStateValue` for a session (`VoiceStateValue.IDLE` if unknown).                                                                                                                                                                                                                                                                                             |
| `destroyClient(clientId)`            | Drop buffers, state, synthesis and the idle timer for the given session. Called from the WS disconnect cascade.                                                                                                                                                                                                                                                          |
| `dispose()`                          | Cancel every pending idle timer (`destroyClient` for each). The owning row's teardown: it detaches before the shell closes its sockets, so the disconnect cascade no longer reaches this relay.                                                                                                                                                                          |

**Listening-idle TTL.** If no audio frame arrives for 30 s while a client is
`listening`, the relay drops the buffer, calls `clientStore.setVoiceState`
back to `VoiceStateValue.IDLE`, and pushes a `voiceState` wire message
carrying it to that one client. This prevents stuck mics / half-open streams
from pinning a client in `listening` until disconnect.

### `VoiceRelayEvent`

Discriminated union (`state` is the **numeric** `VoiceStateValue` protobuf enum, never a string literal):

- `{ type: 'voiceState', state }` -- voice state transition
- `{ type: 'audioChunk', data, format, sampleRate, final }` -- outbound TTS audio
- `{ type: 'transcript', text }` -- STT result (caller routes to session as chat input). Never empty: an empty or whitespace-only STT result is no utterance, and the relay returns `voiceState: idle` instead
- `{ type: 'error', message }` -- STT or TTS failure

### Implementations

| Class                | File              | Description                                                                                        |
| -------------------- | ----------------- | -------------------------------------------------------------------------------------------------- |
| `OpenAIAudioService` | `openai-audio.ts` | Real STT/TTS via OpenAI API (gpt-4o-mini-transcribe, gpt-4o-mini-tts)                              |
| `MockAudioService`   | `mock-audio.ts`   | Deterministic transcript via `mockTranscript(audio.length)` + 1 s of PCM16 silence for dev/testing |

### Utilities (`audio-utils.ts`)

| Function                          | Description                                    |
| --------------------------------- | ---------------------------------------------- |
| `pcmToWav(pcm, sampleRate)`       | Wrap raw PCM16 mono in 44-byte RIFF/WAV header |
| `resample(pcm, fromRate, toRate)` | Linear interpolation PCM16 mono resampler      |

## Dependencies

- `AudioService` / `AudioCodec` interfaces (`audio-service.ts`, this package)
- `VoiceStateValue`, `ServerMessage` from `@moumantai/protocol/generated/moumantai/v1` (canonical)
- `@bufbuild/protobuf` — `create()`, for the `ServerMessage` the TTL expiry pushes
- `openai` npm package (`OpenAIAudioService` only)

## Constraints

- Purely a pipeline: knows nothing about Cordis, apps, surfaces, or routing — no `ctx`, no service key, no row.
- Never writes to `console`: diagnostics go through the injected `log`.
- Per-turn state is the audio buffer and the scope the utterance started on; the relay also keeps the per-key voice state, the idle timer and the `activeSynthesis` set for the life of a session. `destroyClient` drops all of it.
- TTS audio is split into 4096-byte chunks (last chunk has `final: true`).
- Interruption cancels pending synthesis via an `activeSynthesis` set.
- STT and TTS are independent, on-demand features (no auto-TTS).
- **Voice state is per-client and lives in the relay**, in its own `voiceKey → VoiceStateValue` map — `getState(voiceKey)` reads that map, not the store. The injected `VoiceRelayClientStore` is a SINK: the relay calls `setVoiceState` on exactly one path, the listening-idle TTL expiry, so the host's own per-session state is corrected for a transition no client asked for. (`getVoiceState` is on the interface and the relay never calls it.) `DeviceServer` implements it: `Conn.voiceState` is the shell's projection, keyed through its `sessionId → Conn` index. Two devices can be in `listening` concurrently without interfering.
- **Relay keys** (`voiceKey`) are the caller-supplied WS `sessionId`. The relay treats them as opaque exact-match keys (no prefix splitting). `voiceKey` is an internal identifier — it is NOT the wire-protocol `scope`.

## Example

```typescript
// What `mmt-voice` does; the key is `MOUMANTAI_VOICE_OPENAI_API_KEY` through
// `ctx.credentials`, and `MockAudioService` is the default when it is unset.
const relay = new VoiceRelay(audio, {
  clientStore: ctx.mmtDeviceServer,
  send: (sessionId, message) => {
    ctx.mmtDeviceServer.sendToSession(sessionId, message)
  },
  log: (message) => {
    ctx.logger.info(message)
  },
})

// STT: Client sends audio → transcript
const events = await relay.handleAudioInput({
  voiceKey: 'ws-session-abc123',
  scope: 'app:spend-tracker',
  data: audioBuffer,
  format: 'pcm16',
  sampleRate: 16000,
  final: true,
}) // `scope` is required — the cross-scope guard compares it per chunk
// events: [{ type: 'voiceState', state: VoiceStateValue.THINKING }, { type: 'transcript', text: '...' }]

// TTS: On-demand playback (triggered by user clicking play)
const synthEvents = await relay.synthesizeResponse('Here are your expenses', 'ws-session-abc123')
// synthEvents: [voiceState:SPEAKING, audioChunk..., voiceState:IDLE]
```
