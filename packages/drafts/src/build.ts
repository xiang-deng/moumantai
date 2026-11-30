/**
 * One build of a draft directory into the row config its preview mounts with.
 *
 * The installer's own pieces, in the installer's order — `readManifest`, the
 * content-hashed build, `stageValidate`, `rowConfigFor` — so a preview that
 * builds here is an app the installer would accept. Nothing is mounted and no
 * database is touched: a failure anywhere leaves the previous preview as it was.
 *
 * @module @moumantai/drafts/build
 */
import type { Context } from '@deepseek-ai/cordis'
import {
  HOME_APP_ID,
  migrationsDirOf,
  readManifest,
  rowConfigFor,
  schemaHashOf,
  stageValidate,
} from '@moumantai/runtime'
import type { PreviewConfig } from './preview-row.ts'
import { instanceKey } from './paths.ts'
import type { Draft } from './summary.ts'

/** What a successful build hands the mount step. */
export interface PreviewBuild {
  config: PreviewConfig
  /** The draft's `drizzle/`, or `undefined` for a db-less app. */
  migrations?: string
}

/**
 * Build and validate a draft directory.
 *
 * @param ctx - a context with `mmtBuilds` and `mmtDirectory`.
 * @param draft - the control row; an edit draft's `appId` is the app it edits.
 * @param dir - the draft directory.
 * @param taken - whether another draft already claims an app id.
 * @param wrote - told the artifact's hash as soon as it is on disk, so a build
 *   that fails validation after it still leaves a file its caller can remove.
 * @returns the preview config and the migrations to bring its database up with.
 * @throws when the manifest, the id rule, the build or stage validation fails.
 */
export async function buildPreview(
  ctx: Context,
  draft: Draft,
  dir: string,
  taken: (appId: string) => boolean,
  wrote: (artifactHash: string) => void,
): Promise<PreviewBuild> {
  const { manifest, packageName } = readManifest(dir)
  const appId = manifest.id
  if (draft.kind === 'edit') {
    if (appId !== draft.appId) {
      throw new Error(`the draft declares app id "${appId}"; an edit must keep "${draft.appId}"`)
    }
  } else if (appId === HOME_APP_ID || ctx.mmtDirectory.get(appId) || taken(appId)) {
    throw new Error(`app id "${appId}" is already taken; choose another in package.json`)
  }

  const built = await ctx.mmtBuilds.build(dir)
  wrote(built.artifactHash)
  await stageValidate(appId, built.artifact)

  const migrations = migrationsDirOf(dir)
  const config = rowConfigFor(
    {
      appId,
      packageName,
      packageDir: dir,
      artifact: built.artifact,
      artifactHash: built.artifactHash,
      dbSchemaHash: schemaHashOf(migrations),
      // An edit previews with what the live app was granted; a new app with
      // what it asks for — there is no one to have approved it yet.
      grantedCapabilities:
        draft.kind === 'edit' ? ctx.mmtDirectory.grants(appId) : manifest.capabilities,
      instance: instanceKey(draft.draftId),
    },
    manifest,
  ) as PreviewConfig
  return { config, ...(migrations === undefined ? {} : { migrations }) }
}
