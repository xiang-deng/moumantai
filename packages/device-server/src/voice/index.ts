/**
 * `mmt-voice` — the audio pipeline, attached to the device socket.
 *
 * `@moumantai/voice` is a leaf on purpose: it has no `ctx`, no service key and
 * no row, because a pipeline that reached for Cordis would become a second
 * place transport state lives (`scripts/check-package-boundaries.mjs`,
 * `voice-is-a-leaf`). So the row that gives it a life cycle lives here, beside
 * the shell that owns the socket.
 *
 * **STT resolution order:**
 *   1. DSH's `ctx.speechToText` (e.g. local offline SenseVoice via
 *      `@deepseek-ai/dsh-experimental-voice-input-bundle`) whenever mounted and
 *      ready — bound reactively via `ctx.inject(['speechToText'], ...)`.
 *   2. OpenAI STT/TTS when `MOUMANTAI_VOICE_OPENAI_API_KEY` resolves in
 *      `ctx.credentials` (also supplies TTS when DSH STT handles recognition).
 *   3. Mock audio service — keyless default so every host and test boots cleanly.
 *
 * @module @moumantai/device-server/voice
 */
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type SpeechToText from '@deepseek-ai/dsh-experimental-speech-to-text'
import {
  MockAudioService,
  OpenAIAudioService,
  VoiceRelay,
  pcmToWav,
  resample,
} from '@moumantai/voice'
import type { AudioCodec, AudioService } from '@moumantai/voice'

/** Cordis row name. */
export const name = 'mmt-voice'

/**
 * Hard dependencies. `mmtDeviceServer` is the socket the relay reads and
 * writes; `credentials` is where the OpenAI key is resolved from.
 */
export const inject = ['mmtDeviceServer', 'credentials']

/** Canonical sample rate expected by DSH `speechToText` WAV inputs. */
const DSH_STT_SAMPLE_RATE = 16_000

/**
 * The credential reference the OpenAI audio service is keyed on.
 */
export const VOICE_API_KEY_REF = 'MOUMANTAI_VOICE_OPENAI_API_KEY'

/** Row config — the OpenAI model choices. Ignored by the mock. */
export const Config = z
  .object({
    /** STT model; the service's own default is `gpt-4o-mini-transcribe`. */
    sttModel: z.string().optional(),
    /** TTS model; the service's own default is `gpt-4o-mini-tts`. */
    ttsModel: z.string().optional(),
    /** TTS voice; the service's own default is `alloy`. */
    ttsVoice: z.string().optional(),
  })
  .prefault({})

/** Parsed row config. */
type VoiceConfig = z.infer<typeof Config>

/**
 * Build the base AudioService (OpenAI when key resolves, otherwise mock).
 */
async function baseAudioService(ctx: Context, config: VoiceConfig): Promise<AudioService> {
  const resolved = await ctx.credentials.resolve(credentialRef(VOICE_API_KEY_REF))
  if (resolved === undefined) {
    ctx.logger.info(
      `voice: ${VOICE_API_KEY_REF} is not set — fallback STT/TTS answers from the mock`,
    )
    return new MockAudioService()
  }
  ctx.logger.info(`voice: OpenAI STT/TTS (key from ${resolved.source})`)
  return new OpenAIAudioService({
    apiKey: resolved.value,
    ...(config.sttModel === undefined ? {} : { sttModel: config.sttModel }),
    ...(config.ttsModel === undefined ? {} : { ttsModel: config.ttsModel }),
    ...(config.ttsVoice === undefined ? {} : { ttsVoice: config.ttsVoice }),
  })
}

/**
 * Adaptive AudioService that prefers DSH's `speechToText` (e.g. local offline
 * SenseVoice) for recognition whenever mounted and ready, delegating TTS and
 * fallback recognition to the base service.
 */
function createAdaptiveAudioService(
  ctx: Context,
  fallback: AudioService,
  getDshStt: () => SpeechToText | undefined,
): AudioService {
  return {
    async transcribe(audio: Buffer, codec: AudioCodec): Promise<string> {
      const stt = getDshStt()
      if (stt !== undefined && codec.format === 'pcm16') {
        try {
          const pcm16k =
            codec.sampleRate === DSH_STT_SAMPLE_RATE
              ? audio
              : resample(audio, codec.sampleRate, DSH_STT_SAMPLE_RATE)
          const wav = pcmToWav(pcm16k, DSH_STT_SAMPLE_RATE)
          const spec = stt.resolve({
            audio: new Uint8Array(wav.buffer, wav.byteOffset, wav.byteLength),
          })
          const result = await stt.transcribe(spec, AbortSignal.timeout(30_000))
          return result.text
        } catch (err) {
          ctx.logger.warn(
            `voice: DSH speechToText failed (${err instanceof Error ? err.message : String(err)}), falling back`,
          )
        }
      }
      return fallback.transcribe(audio, codec)
    },
    synthesize(text: string, voice?: string): Promise<Buffer> {
      return fallback.synthesize(text, voice)
    },
  }
}

/**
 * Mount the relay on the device socket.
 *
 * @param ctx - the row's context.
 * @param config - row config.
 */
export async function apply(ctx: Context, config: VoiceConfig = Config.parse({})): Promise<void> {
  const fallback = await baseAudioService(ctx, config)
  let dshStt: SpeechToText | undefined

  // Tracked optional Cordis injection: binds automatically when DSH's
  // voice-input bundle (e.g. local SenseVoice) is mounted, and detaches cleanly
  // if the user disables it at runtime.
  ctx.inject(['speechToText'], (innerCtx) => {
    dshStt = innerCtx.speechToText
    innerCtx.logger.info('voice: DSH speechToText service attached for local STT')
    innerCtx.effect(() => () => {
      if (dshStt === innerCtx.speechToText) dshStt = undefined
    })
  })

  const relay = new VoiceRelay(
    createAdaptiveAudioService(ctx, fallback, () => dshStt),
    {
      clientStore: ctx.mmtDeviceServer,
      send: (sessionId, message) => {
        ctx.mmtDeviceServer.sendToSession(sessionId, message)
      },
      log: (message) => {
        ctx.logger.info(message)
      },
    },
  )
  ctx.effect(() => {
    const detach = ctx.mmtDeviceServer.useVoice(relay)
    return () => {
      detach()
      relay.dispose()
    }
  }, 'mmtVoice.relay')
}
