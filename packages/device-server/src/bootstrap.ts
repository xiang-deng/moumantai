/**
 * What a device is told, and in what order, the moment it connects — plus the
 * one function that pushes a single app's faces to a single connection.
 *
 * The order is a client contract, not a preference. A renderer builds its
 * pagers from the rosters and then fills them: the horizontal pager needs
 * `AppListMsg`, the vertical pager needs `FaceListMsg`, and a `FaceUpdateMsg`
 * for a face the client has never heard of is dropped. Home comes before the
 * active app because the launcher tile row is visible from every scope.
 *
 * Neighbouring apps are warmed AFTER a debounce, never in the critical path: a
 * swipe should paint from cache, but the first screen must not wait for four
 * dormant apps to mount.
 *
 * @module @moumantai/device-server/bootstrap
 */
import type { Context } from '@deepseek-ai/cordis'
import { appIdToScope, scopeToAppId } from '@moumantai/protocol'
import { AppVariant } from '@moumantai/protocol/generated/moumantai/v1'
import { HOME_APP_ID, HOME_ICON, HOME_LABEL } from '@moumantai/runtime'
import type { ChatSnapshotFrame } from '@moumantai/dsh'
import type { Conn } from './connection.ts'
import {
  appListFrame,
  chatFrame,
  faceListFrame,
  faceUpdateFrame,
  type WireAppInfo,
  type WireStamp,
} from './wire.ts'

/** How the shell stamps and reads the resources it publishes. */
export interface ShellStamps {
  /** Next revision for the app catalog. */
  catalog(): WireStamp
  /** Next revision for one face of one instance. */
  face(instance: string, faceId: string): WireStamp
}

/**
 * Which app a frame names, and which instance serves it.
 *
 * The two differ only for a connection previewing a draft: the device sees the
 * app it swiped to (`appId`, and the `app:<appId>` scope), while the faces are
 * resolved, the build is read and the stamps are counted on the draft's own
 * instance (`draft.<draftId>`). Everywhere else `instance === appId`.
 */
export interface AppTarget {
  appId: string
  instance: string
}

/**
 * What the shell knows about the drafts a connection previews. With no drafts
 * plane mounted, every app is served by itself and the catalog lists no draft.
 */
export interface ShellPreviews {
  /** The instance serving `appId` to `conn`. */
  target(conn: Conn, appId: string): AppTarget
  /**
   * Catalog entries for the new-app drafts `conn` previews; {@link pushCatalog}
   * positions them after the installed apps.
   */
  catalogDrafts(conn: Conn): Omit<WireAppInfo, 'position'>[]
}

/** A thrown value's message, for a log line or a device. */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** `home` for the home scope, else the app id. */
export function appIdOfScope(scope: string): string {
  return scope === HOME_APP_ID ? HOME_APP_ID : (scopeToAppId(scope) ?? scope)
}

/**
 * Publish the app catalog to one connection.
 *
 * Disposable: the catalog is a read of the directory, so a republish dropped
 * under backpressure is re-read on drain rather than replayed. A connection
 * previewing a new-app draft also sees that app, as a `DRAFT` entry after the
 * installed ones — unless an app of that id is installed.
 */
export function pushCatalog(
  ctx: Context,
  conn: Conn,
  stamps: ShellStamps,
  previews: ShellPreviews,
): void {
  conn.publish('catalog', () => {
    const installed = ctx.mmtDirectory.listActive()
    return appListFrame(
      [
        // Home is pinned, not installed: it has no directory record, yet every
        // client keys its chat/launcher page off this entry (v1 sent it too).
        { appId: HOME_APP_ID, label: HOME_LABEL, icon: HOME_ICON, position: 0 },
        ...installed.map((install, index) => ({
          appId: install.appId,
          label: install.displayName,
          icon: install.icon,
          position: index + 1,
          themeSeed: install.color,
        })),
        ...previews
          .catalogDrafts(conn)
          // A new-app draft whose id is installed is being promoted: between
          // the install and `PROMOTED`, the app is listed once, as itself.
          .filter((entry) => ctx.mmtDirectory.get(entry.appId) === undefined)
          .map((entry, index) => ({ ...entry, position: installed.length + index + 1 })),
      ],
      stamps.catalog(),
    )
  })
}

/**
 * Rebind a scope's agent before its chat window is published.
 *
 * The chat projection has a window only for a scope whose agent is live, so on
 * a fresh host process `mmtChat.snapshot` would hand the device an empty
 * conversation although the session log is intact. Only a scope that already
 * has a conversation is resumed — looking never mints one — and a live one
 * costs nothing. An app scope holds a `chat` lease for the resume so the
 * binding sees a warm app, exactly as a chat input does. Home is pinned, and a
 * draft's dev scope (`edit:<draftId>`) has no app to keep warm, so neither
 * takes one.
 */
async function rebindChat(ctx: Context, scope: string): Promise<void> {
  const agents = ctx.mmtAppAgents
  if (agents.peek(scope) !== undefined || agents.conversationOf(scope) === '') return
  const appId = scopeToAppId(scope)
  let lease: { release(): void } | undefined
  try {
    if (appId !== null) {
      if (!ctx.mmtActivator.isInstalled(appId)) return
      lease = await ctx.mmtActivator.lease(appId, 'chat')
    }
    await agents.ensureBound(scope)
  } catch (error) {
    ctx.logger.warn('chat rebind skipped for %s: %s', scope, messageOf(error))
  } finally {
    lease?.release()
  }
}

/** Publish one app's face roster, as its serving instance declares it. */
export function pushFaceList(ctx: Context, conn: Conn, { appId, instance }: AppTarget): void {
  const faces = ctx.mmtFaces.list(instance)
  if (faces.length === 0) return
  conn.publish(`faceList:${appId}`, () =>
    faceListFrame(
      appId,
      ctx.mmtFaces
        .list(instance)
        .map((face) => ({ faceId: face.id, label: face.label, position: face.position })),
    ),
  )
}

/**
 * Publish one resolved face to one connection.
 *
 * The resolution is shared (`mmtFaces` resolves once per app/face/params); what
 * is per-connection is the size-class variant and the device-class component
 * filter. Both are applied here, on the way out, so a resolver never runs twice
 * for two devices looking at the same thing.
 *
 * The frame names the wire app; the resolution, the build and the stamp are the
 * serving instance's. Stamping by instance keeps a draft's revisions and build
 * apart from the live app's, so a client's stamp gate takes a switch either way
 * as a new generation rather than as a stale revision.
 *
 * @returns whether a frame was produced (a face with no resolution yields none).
 */
export function pushFace(
  ctx: Context,
  conn: Conn,
  { appId, instance }: AppTarget,
  faceId: string,
  stamps: ShellStamps,
): boolean {
  return conn.publish(`face:${appId}/${faceId}`, () => {
    const resolved = ctx.mmtFaces.resolved(instance, faceId, conn.deviceId)
    if (resolved === undefined) return undefined
    return faceUpdateFrame({
      scope: appIdToScope(appId),
      appId,
      faceId,
      components: ctx.mmtFaces.componentsFor(instance, faceId, conn.sizeClass, conn.deviceClass),
      data: resolved.data,
      stamp: stamps.face(instance, faceId),
      ...(instance === appId ? {} : { variant: AppVariant.DRAFT }),
    })
  })
}

/** Publish every one of an app's faces (its roster is sent separately). */
export function pushFaces(ctx: Context, conn: Conn, target: AppTarget, stamps: ShellStamps): void {
  for (const face of ctx.mmtFaces.list(target.instance)) {
    pushFace(ctx, conn, target, face.id, stamps)
  }
}

/**
 * Hold an app open long enough to read its faces, mounting it if dormant.
 *
 * That mount is what makes a bootstrap work for an app nobody has opened since
 * the host started. An app that is mid-update or failed to activate yields
 * `undefined` rather than throwing: the rest of the bootstrap is still worth
 * delivering (v1 parity).
 *
 * @param ctx - the shell context.
 * @param appId - the app (or instance) to mount.
 * @returns the lease, or `undefined` when the app cannot be viewed right now.
 */
export async function viewLease(
  ctx: Context,
  appId: string,
): Promise<{ release(): void } | undefined> {
  if (!ctx.mmtActivator.isInstalled(appId)) return undefined
  try {
    return await ctx.mmtActivator.lease(appId, 'view')
  } catch (error) {
    ctx.logger.warn('view lease refused for %s: %s', appId, messageOf(error))
    return undefined
  }
}

/**
 * Publish one app's roster and every one of its faces, mounting its serving
 * instance if dormant.
 *
 * The `view` lease is released immediately after: residency past this point is
 * the activator's idle policy, not the shell's business.
 */
export async function pushApp(
  ctx: Context,
  conn: Conn,
  target: AppTarget,
  stamps: ShellStamps,
): Promise<void> {
  const lease = await viewLease(ctx, target.instance)
  if (lease === undefined) return
  try {
    if (!conn.open) return
    pushFaceList(ctx, conn, target)
    pushFaces(ctx, conn, target, stamps)
  } finally {
    lease.release()
  }
}

/**
 * Publish the authoritative chat window for one scope, naming the conversation
 * it belongs to — the id a client stamps on input it queues offline.
 *
 * The ONE way a snapshot reaches a device, and it rebinds the scope first: a
 * window pushed for a scope whose agent is not live is empty, and a device
 * told "authoritatively empty" drops the history it holds.
 */
export async function pushChatSnapshot(ctx: Context, conn: Conn, scope: string): Promise<void> {
  await rebindChat(ctx, scope)
  if (!conn.open) return
  conn.publish(`chat:${scope}`, () => {
    const frame = ctx.mmtChat.snapshot(scope)
    return chatFrame('snapshot', scope, frame, {
      hasMore: olderRowsExist(ctx, scope, frame),
      conversationId: ctx.mmtAppAgents.conversationOf(scope),
    })
  })
}

/**
 * Whether the log holds a visible row older than this window.
 *
 * Measured, not inferred from the window: `oldest.seq > 0` is wrong for a scope
 * whose oldest visible row IS seq 1, and a false `has_more` is a real round
 * trip and a spinner that never resolves. `fetchOlderPage(scope, oldest, 1)`
 * looks instead — one row is all the question needs.
 *
 * @param ctx - the shell context.
 * @param scope - the chat scope.
 * @param frame - the snapshot whose window is being described.
 * @returns whether an older page exists.
 */
export function olderRowsExist(ctx: Context, scope: string, frame: ChatSnapshotFrame): boolean {
  const oldest = frame.payload.messages[0]?.seq
  if (oldest === undefined || oldest <= 0) return false
  return ctx.mmtChat.fetchOlderPage(scope, oldest, 1).entries.length > 0
}

/** Where a device is looking: a scope, and the face inside it when one is known. */
export interface Focus {
  scope: string
  faceId?: string
}

/**
 * Where a reconnecting device should land.
 *
 * Server-SSOT: the persisted focus wins, the hello's nav intent is the
 * first-connect fallback, and `home` is the floor. A client therefore recovers
 * its screen after an offline period without having to remember it (v1's
 * `reconnect-bootstrap`). The face travels with the claim that chose the
 * scope — a face id is only meaningful inside the app it was reported for.
 *
 * @param persisted - `devices.lastActiveScope` / `lastActiveFace`.
 * @param nav - `ClientHello.current_app_id` / `current_face_id`.
 * @param isInstalled - whether an app id is still in the catalog.
 * @returns the scope, and its face when the claim that chose it named one.
 */
export function initialFocus(
  persisted: { scope?: string; faceId?: string },
  nav: { appId?: string; faceId?: string },
  isInstalled: (appId: string) => boolean,
): Focus {
  const claim =
    persisted.scope !== undefined
      ? { appId: appIdOfScope(persisted.scope), faceId: persisted.faceId }
      : nav.appId !== undefined && nav.appId.length > 0
        ? nav
        : undefined
  // An app that was uninstalled while the device was away must not strand it on
  // a scope that no longer exists — and its face is not Home's.
  if (claim?.appId === undefined) return { scope: HOME_APP_ID }
  if (claim.appId !== HOME_APP_ID && !isInstalled(claim.appId)) return { scope: HOME_APP_ID }
  return {
    scope: appIdToScope(claim.appId),
    ...(claim.faceId === undefined ? {} : { faceId: claim.faceId }),
  }
}

/**
 * Everything a freshly bound connection is told, in order.
 *
 * `announce` is called between the ROSTERS and the PAYLOADS, and that position
 * is the whole reason it is a parameter. Telling the planes what the device is
 * looking at makes the faces runtime resolve and announce those faces, which
 * the connection's bootstrap hold collapses into the payloads below — but a
 * held frame keeps the position of its FIRST publish, so the rosters have to be
 * in the queue before the announcement can put a face there.
 *
 * @param ctx - the shell context.
 * @param conn - the bound connection (still held).
 * @param stamps - the stamp source.
 * @param previews - which instance serves each app to this connection.
 * @param announce - emits `moumantai/view/changed` for this connection.
 * @returns the app ids already pushed, so the neighbour warm-up can skip them.
 */
export async function bootstrap(
  ctx: Context,
  conn: Conn,
  stamps: ShellStamps,
  previews: ShellPreviews,
  announce: () => void,
): Promise<Set<string>> {
  const activeAppId = appIdOfScope(conn.viewScope)
  const active = previews.target(conn, activeAppId)
  const home = previews.target(conn, HOME_APP_ID)

  // 1. The catalog — the horizontal pager's model.
  pushCatalog(ctx, conn, stamps, previews)

  // The active app is mounted first so its roster can genuinely precede
  // everything else; Home is pinned, so its lease is bookkeeping.
  const appLease = activeAppId === HOME_APP_ID ? undefined : await viewLease(ctx, active.instance)
  try {
    // 2. Rosters, current scope first.
    if (appLease !== undefined) pushFaceList(ctx, conn, active)
    const homeLease = await viewLease(ctx, home.instance)
    try {
      if (homeLease !== undefined) pushFaceList(ctx, conn, home)

      // 3. The planes learn what this device is showing.
      announce()

      // 4. Home's payloads: the launcher tile row is visible from every scope.
      if (homeLease !== undefined) pushFaces(ctx, conn, home, stamps)
      // 5. The active app's payloads.
      if (appLease !== undefined) pushFaces(ctx, conn, active, stamps)
    } finally {
      homeLease?.release()
    }
    // 6. The conversation, so the chat surface has something before the user
    //    types — a host restart replays the persisted transcript.
    await pushChatSnapshot(ctx, conn, conn.viewScope)
  } finally {
    appLease?.release()
  }

  return new Set([HOME_APP_ID, activeAppId])
}

/**
 * Warm the apps either side of the active one so the first swipe paints from
 * cache.
 *
 * @param ctx - the shell context.
 * @param conn - the target connection.
 * @param already - app ids the bootstrap already pushed.
 * @param stamps - the stamp source.
 * @param previews - which instance serves each app to this connection.
 */
export async function warmNeighbours(
  ctx: Context,
  conn: Conn,
  already: Set<string>,
  stamps: ShellStamps,
  previews: ShellPreviews,
): Promise<void> {
  const catalog = ctx.mmtDirectory.listActive().map((install) => install.appId)
  const activeAppId = appIdOfScope(conn.viewScope)
  const at = catalog.indexOf(activeAppId)
  const neighbours = at < 0 ? catalog.slice(0, 2) : [catalog[at - 1], catalog[at + 1]]
  for (const appId of neighbours) {
    if (appId === undefined || already.has(appId)) continue
    if (!conn.open) return
    already.add(appId)
    await pushApp(ctx, conn, previews.target(conn, appId), stamps)
  }
}
