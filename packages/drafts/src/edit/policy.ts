/**
 * Where the edit agent's file tools may read and write.
 *
 * The file tools are DSH's (`read`, `write`, `edit`, `glob`, `grep` from the
 * `mmt-edit` preset), and DSH confines no read by design; {@link deniedCall} is
 * the edit world's `tools.guard` that does, before any of them runs.
 *
 * Every path the model names is resolved against the draft directory and then
 * through `realpath`, so the check is made on where the bytes really are, not
 * on how the path was spelled: `..`, an absolute path and a symlink or junction
 * all land somewhere concrete, and only that place is judged. A path that does
 * not exist yet (a file about to be written) is judged by the realpath of its
 * nearest existing parent plus the missing tail.
 *
 * - **Read** (and search): the draft, or any of the read roots (the installed
 *   apps' sources, the live app's among them — v1's edit agent read all of
 *   `apps-src` — and the host's own `@moumantai/app`, the SDK a new app is
 *   written against).
 * - **Write**: the draft only, and never under a `node_modules` or `.git`
 *   segment at any depth. The draft's own `node_modules` is a link to the live
 *   app's real dependencies, so writing through it would edit the live app. The
 *   preset's own fence (`fs-sandbox`, `workspace-write` on the session's cwd)
 *   would also let a write land in a temp directory; this one does not.
 *
 * This governs the file TOOLS, and nothing else. It is not a sandbox for the
 * draft's code: that code runs in the host process whenever the draft is
 * validated or previewed (the build's stage validation imports the bundle), and
 * drizzle-kit runs its `drizzle.config.*` and `schema.ts` — as in v1. Drafts
 * are a dev-mode feature for trusted authors.
 *
 * @module @moumantai/drafts/edit/policy
 */
import fs from 'node:fs'
import path from 'node:path'

/** A path the policy refused; the message is written for the model to act on. */
export class PathDeniedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PathDeniedError'
  }
}

/** The roots one edit agent's paths are judged against. */
export interface EditRoots {
  /** The draft directory: where relative paths start, and the only place writes land. */
  draft: string
  /** Directories the agent may also read: the installed apps' sources, the SDK. */
  read: readonly string[]
}

/**
 * DSH's file tools, by the argument that names their path and whether they
 * write it. A search with no `path` runs in the session's cwd, the draft.
 */
const FILE_TOOLS: ReadonlyMap<string, { arg: string; write: boolean }> = new Map([
  ['read', { arg: 'file_path', write: false }],
  ['read_image', { arg: 'file_path', write: false }],
  ['glob', { arg: 'path', write: false }],
  ['grep', { arg: 'path', write: false }],
  ['write', { arg: 'file_path', write: true }],
  ['edit', { arg: 'file_path', write: true }],
])

/**
 * Why one file-tool call is refused, or `undefined` to let it run — the
 * edit world's `tools.guard`, checked before the tool body.
 *
 * A call with no usable path (missing, not a string, blank) is left to the
 * tool's own argument validation, and a tool that is not a file tool is not
 * this check's business.
 *
 * @param roots - the draft and the read roots.
 * @param name - the tool called.
 * @param args - its arguments, as the model sent them.
 * @returns the denial the model sees, written so it can act on it.
 */
export function deniedCall(roots: EditRoots, name: string, args: unknown): string | undefined {
  const tool = FILE_TOOLS.get(name)
  if (tool === undefined) return undefined
  const value =
    typeof args === 'object' && args !== null
      ? (args as Record<string, unknown>)[tool.arg]
      : undefined
  if (typeof value !== 'string' || value.trim().length === 0) return undefined
  try {
    if (tool.write) resolveWrite(roots, value)
    else resolveRead(roots, value)
    return undefined
  } catch (error) {
    // Anything but a refusal — an unreadable directory, say — still refuses:
    // a path that could not be judged is not let through.
    return error instanceof PathDeniedError
      ? error.message
      : `"${value}" could not be checked (${error instanceof Error ? error.message : String(error)})`
  }
}

/** Directory names a write may never pass through. */
const GUARDED = new Set(['node_modules', '.git'])

/**
 * Resolve a path the agent wants to read.
 *
 * @param roots - the draft and the read roots.
 * @param input - the path as the model gave it: relative to the draft, or absolute.
 * @returns the real absolute path.
 * @throws {PathDeniedError} when it lands outside the draft and every read root.
 */
export function resolveRead(roots: EditRoots, input: string): string {
  const target = realTarget(roots.draft, input)
  const allowed = [roots.draft, ...roots.read]
    .map(realRoot)
    .some((root) => root !== undefined && within(target, root))
  if (!allowed) {
    throw new PathDeniedError(
      `"${input}" is outside what you may read: your draft directory, the installed apps' sources and the Moumantai SDK`,
    )
  }
  return target
}

/**
 * Resolve a path the agent wants to write.
 *
 * @param roots - the draft (the read roots play no part).
 * @param input - the path as the model gave it: relative to the draft, or absolute.
 * @returns the real absolute path; its parent may not exist yet.
 * @throws {PathDeniedError} when it lands outside the draft, or under a
 * `node_modules` or `.git` directory.
 */
export function resolveWrite(roots: EditRoots, input: string): string {
  const draft = realRoot(roots.draft)
  const target = realTarget(roots.draft, input)
  if (draft === undefined || !within(target, draft)) {
    throw new PathDeniedError(
      `"${input}" is outside your draft directory; you may write only there`,
    )
  }
  const segments = path.relative(draft, target).split(path.sep).map(fold)
  if (segments.some((segment) => GUARDED.has(segment))) {
    throw new PathDeniedError(`"${input}" is under node_modules or .git, which you may not write`)
  }
  return target
}

/**
 * Whether `target` is `root` or inside it. Both must already be real paths.
 * `path.relative` compares case-insensitively on Windows, as the filesystem does.
 */
export function within(target: string, root: string): boolean {
  const rel = path.relative(root, target)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
}

/**
 * Where `input` really points: the realpath of the deepest part of it that
 * exists, with the part that does not re-appended. `lstat` finds that part, so
 * a dangling link counts as existing — and then fails `realpath` rather than
 * being written through.
 */
function realTarget(base: string, input: string): string {
  let probe = path.resolve(base, input)
  const missing: string[] = []
  while (fs.lstatSync(probe, { throwIfNoEntry: false }) === undefined) {
    const parent = path.dirname(probe)
    if (parent === probe) break
    missing.unshift(path.basename(probe))
    probe = parent
  }
  try {
    return path.join(fs.realpathSync.native(probe), ...missing)
  } catch {
    throw new PathDeniedError(`"${input}" goes through a link that points nowhere`)
  }
}

/** A root's real path, or `undefined` when it is gone (an app removed since). */
function realRoot(root: string): string | undefined {
  try {
    return fs.realpathSync.native(root)
  } catch {
    return undefined
  }
}

/** A path segment as the filesystem compares it. */
function fold(segment: string): string {
  return process.platform === 'win32' ? segment.toLowerCase() : segment
}
