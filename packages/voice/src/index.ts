/**
 * `@moumantai/voice` — the voice relay, out of the shipped device-server surface.
 *
 * Buffers client audio, delegates STT/TTS to an {@link AudioService}, and
 * returns voice-state / transcript / audio-chunk events for the caller to
 * forward. It knows nothing about Cordis, apps, surfaces or routing: the DSH
 * row that mounts it lands post-cut (plan §1.1, T7.1), which is why this
 * package is `private` and nothing imports it yet.
 *
 * The `openai` dependency lives here rather than in `@moumantai/device-server`
 * so installing the host does not pull an LLM vendor SDK it never loads.
 *
 * @module @moumantai/voice
 */
export type { AudioCodec, AudioService } from './audio-service.ts'
export { pcmToWav, resample } from './audio-utils.ts'
export { MockAudioService, mockTranscript } from './mock-audio.ts'
export { OpenAIAudioService, type OpenAIAudioConfig } from './openai-audio.ts'
export {
  VoiceRelay,
  type VoiceRelayClientStore,
  type VoiceRelayEvent,
  type VoiceRelayLog,
  type VoiceRelayOptions,
  type VoiceRelaySend,
} from './relay.ts'
