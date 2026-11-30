/**
 * Post-cut feature gates.
 *
 * A capability the host does not implement yet must not render an affordance.
 * A mic button that records into a relay nobody wired, or an attach button that
 * uploads bytes the agent never sees, reads as a broken app — worse than a
 * client that simply doesn't offer the feature. Each flag flips to `true` in the
 * task that lands the host half, and this file is the only place the client
 * learns about it, so the gate can never drift between the composer and the
 * bubble.
 *
 * These are build-time constants on purpose. A gate the host advertises per
 * connection belongs on `ServerHello` instead (that is how `dev_mode_enabled`
 * works) — use one of these only while the host has no implementation at all.
 */

/**
 * Mic capture (PCM16 → STT) and TTS playback.
 *
 * On since T7.1: the `mmt-voice` row mounts the relay on the device socket, so
 * an audio frame is transcribed into a turn and a `ttsRequest` is synthesized
 * back. Gates the composer's mic button, the `VoiceIndicator`, the voice-error
 * line, and the per-bubble "Play audio" button.
 */
export const FEATURE_VOICE: boolean = true

/**
 * Image attachments on chat input.
 *
 * On since T7.8: `mmt-attachments` mounts the store, and `onChatInput` routes
 * `ChatInput.image_data` through `attachments.saveImage` into an `ImageBlock`
 * on the turn. An unsupported media type, or a model route that explicitly
 * declares no image modality, is refused before the turn rather than dropped.
 * Gates the composer's `ImagePicker`.
 */
export const FEATURE_ATTACHMENTS: boolean = true
