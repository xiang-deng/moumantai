package com.moumantai.client

/**
 * Post-cut feature gates.
 *
 * A capability the host does not implement yet must not render an affordance.
 * An attach button that uploads bytes the agent never sees reads as a broken
 * app — worse than a client that simply doesn't offer the feature. Mirrors
 * `clients/pwa/src/features.ts`; keep the two in sync.
 *
 * These are build-time constants on purpose, same rationale as the PWA file:
 * a gate the host advertises per connection belongs on `ServerHello` instead.
 */
object Features {
    /**
     * Image attachments on chat input.
     *
     * On since T7.8: the host mounts `mmt-attachments` and `onChatInput`
     * routes `ChatInput.image_data` through `attachments.saveImage` into an
     * `ImageBlock` on the turn, so a photo taken here now reaches the model.
     * An unsupported media type, or a model route that explicitly declares no
     * image modality, is refused before the turn instead of being dropped.
     */
    const val FEATURE_ATTACHMENTS: Boolean = true
}
