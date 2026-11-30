/**
 * Cross-plane event vocabulary — the ONLY channel out of the mini-app plane.
 *
 * `@moumantai/runtime` never imports `@moumantai/dsh` (agent plane) or
 * `@moumantai/device-server` (shell) at value level, and never `inject`s their
 * services. Everything those planes need to hear about an app's lifecycle
 * arrives as one of the events declared here.
 *
 * The declarations live in exactly one place (this file); consumers pull the
 * augmentation in with `import type {} from '@moumantai/runtime'`.
 *
 * Dispatch mode is part of the contract, not a caller choice:
 *   - `emit`     — fire-and-forget notification (`ctx.emit(name, payload)`).
 *   - `parallel` — awaited drain (`await ctx.parallel(name, payload)`); every
 *     listener runs concurrently and the emitter waits for all of them.
 *     `ctx.serial` is never used: it bails on the first non-undefined return.
 *
 * Payloads are plain data — no class instances, no handles, no `Fiber`s. An
 * `appId` is always the wire app id (kebab-case); the chat scope string for an
 * app is `appIdToScope(appId)` from `@moumantai/protocol`.
 */
import type {} from '@deepseek-ai/cordis'

/** An app's data plane finished `[Service.init]` and is fully open. */
export interface AppActivatedEvent {
  appId: string
  /** The app's build hash — see `ActiveApp.generation`. */
  generation: number
}

/** An app's data plane is being torn down; the db is still open. */
export interface AppDisposingEvent {
  appId: string
  generation: number
}

/**
 * An update is starting. Emitted with `await ctx.parallel(...)`: listeners
 * drain in-flight work (agent turns, queued taps, refresh workers) before the
 * current generation is disposed.
 */
export interface AppUpdatingEvent {
  appId: string
  /** The generation that is about to be disposed. */
  generation: number
}

/** A new generation is active. */
export interface AppUpdatedEvent {
  appId: string
  generation: number
  previousGeneration: number
}

/** The app row was removed from the catalog. */
export interface AppRemovedEvent {
  appId: string
}

/** The installed-app catalog changed (installer / directory owned). */
export interface CatalogChangedEvent {
  reason: 'installed' | 'updated' | 'removed' | 'state'
}

/**
 * A face was re-resolved and its payload is ready in `mmtFaces.resolved()`.
 * `deviceId` is present when the resolution is device-scoped by params;
 * absent means the payload is identical for every device viewing the face.
 */
export interface FaceUpdatedEvent {
  appId: string
  faceId: string
  deviceId?: string
}

/** A device changed what it is looking at. */
export interface ViewChangedEvent {
  deviceId: string
  /** `'home'` or `'app:<appId>'`. */
  scope: string
  /** Omitted when the device mounts the whole scope rather than one face. */
  faceId?: string
  /** View-state the device is carrying for `faceId`. */
  params?: Record<string, unknown>
}

/** A tool ran — from the model, a UI tap, or a delegated turn. */
export interface ToolExecutedEvent {
  appId: string
  toolName: string
  origin: 'agent' | 'ui' | 'delegate'
  /** Set when the run was bound to one device (a tap, or a param-bound tool). */
  deviceId?: string
  isError: boolean
}

/**
 * Home (or any framework face) asks the shell to switch a device to an app —
 * the launcher tap. The shell answers with a `Navigate` wire message; the
 * mini-app plane never names the device server.
 */
export interface NavigateRequestedEvent {
  deviceId: string
  appId: string
  faceId?: string
}

/** A device socket connected, disconnected, or entered pending pairing state. */
export interface DevicePresenceEvent {
  deviceId: string
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * An app's data plane is open (db, domains, capability facades, face
     * registry all built).
     * @mode emit
     */
    'moumantai/app/activated'(payload: AppActivatedEvent): void
    /**
     * An app's data plane is being disposed; emitted BEFORE the db closes.
     * @mode emit
     */
    'moumantai/app/disposing'(payload: AppDisposingEvent): void
    /**
     * An update is starting. Awaited drain — listeners must settle before the
     * live generation is disposed.
     * @mode parallel
     */
    'moumantai/app/updating'(payload: AppUpdatingEvent): void | Promise<void>
    /**
     * The new generation is active and leases resume.
     * @mode emit
     */
    'moumantai/app/updated'(payload: AppUpdatedEvent): void
    /**
     * The app row was removed; drop every handle keyed on it.
     * @mode emit
     */
    'moumantai/app/removed'(payload: AppRemovedEvent): void
    /**
     * The installed-app catalog changed.
     * @mode emit
     */
    'moumantai/catalog/changed'(payload: CatalogChangedEvent): void
    /**
     * A face resolution landed; pull it from `mmtFaces.resolved()`.
     * @mode emit
     */
    'moumantai/face/updated'(payload: FaceUpdatedEvent): void
    /**
     * A device changed scope / face / params.
     * @mode emit
     */
    'moumantai/view/changed'(payload: ViewChangedEvent): void
    /**
     * A tool run settled; face data may be stale.
     * @mode emit
     */
    'moumantai/tool/executed'(payload: ToolExecutedEvent): void
    /** A device should switch to an app (launcher tap or a model `navigate`). */
    'moumantai/navigate/requested'(payload: NavigateRequestedEvent): void
    /** A device completed its handshake and is now online. */
    'moumantai/device/connected'(payload: DevicePresenceEvent): void
    /** A connected device closed its socket and is now offline. */
    'moumantai/device/disconnected'(payload: DevicePresenceEvent): void
    /** An unpaired device presented its hello and is awaiting approval. */
    'moumantai/device/pending'(payload: DevicePresenceEvent): void
  }
}
