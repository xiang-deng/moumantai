/**
 * Moumantai's own `MessageSource` variant.
 *
 * Every `user/message` Moumantai puts in a session log carries this, and the
 * `channel` is not decoration: it is what the chat projection uses to decide
 * whether a row is something a PERSON said. Two of the four channels are
 * (`chat`, a delegated `relay`); `ui-action` and `view` are the host talking
 * to the model.
 *
 * @module @moumantai/dsh/message-source
 */
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    moumantai: {
      kind: 'moumantai'
      /**
       * Where the message came from.
       *
       * - `chat` — the user typed it, or said it (a voice transcript is chat).
       * - `relay` — a delegated turn's request, shown with its `home` origin.
       * - `ui-action` — the `[ui_action]` line an escalated tap runs on.
       *   **Model-facing only**, as in v1: the user sees the question it
       *   produces, not the line.
       * - `view` — a `[viewing]` note so the model knows what screen the user
       *   is looking at. **Model-facing only**: it is not something the user
       *   said.
       */
      channel: 'chat' | 'ui-action' | 'relay' | 'view'
      requestId: string
      deviceId?: string
      delegatedFrom?: { sessionId: string; messageId: string }
      uiAction?: { appId: string; faceId: string; actionId: string; clientCommandId: string }
    }
  }
}

export {}
