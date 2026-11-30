/**
 * Mock AudioService for development and testing. Deterministic transcript —
 * derived from the input's byte length, not the vendor-shaped mock reply
 * text a caller passes for the LLM — and 1 second of PCM16 silence at
 * 16 kHz mono.
 *
 * The transcript reflects `audio.length` rather than being one fixed string
 * so that two sessions whose audio buffers get mixed together (e.g. a
 * `voiceKey` wiring bug that collapses per-session isolation) produce a
 * visibly wrong byte count instead of the same canned line either way. It
 * stays a pure function of its input — no wall clock, no randomness — so the
 * keyless default the host boots with is still deterministic.
 */

import type { AudioService, AudioCodec } from './audio-service.ts'

/** The transcript {@link MockAudioService.transcribe} returns for `byteLength` bytes of audio. */
export function mockTranscript(byteLength: number): string {
  return `show my expenses (${String(byteLength)}b)`
}

export class MockAudioService implements AudioService {
  async transcribe(audio: Buffer, _codec: AudioCodec): Promise<string> {
    return mockTranscript(audio.length)
  }

  async synthesize(_text: string, _voice?: string): Promise<Buffer> {
    return Buffer.alloc(16000 * 2)
  }
}
