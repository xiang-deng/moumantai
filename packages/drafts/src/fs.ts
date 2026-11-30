/**
 * The filesystem moves a draft directory makes: copied in, linked to its
 * dependencies, mirrored out by a promote, and removed.
 *
 * @module @moumantai/drafts/fs
 */
import fs from 'node:fs'
import path from 'node:path'

/** Directory names never copied into a draft: dependencies and history. */
const NOT_COPIED = new Set(['node_modules', '.git'])

/**
 * Copy an app's source into a new draft directory, leaving out every
 * `node_modules` and `.git`. Symlinks are dereferenced (v1 parity): the agent
 * edits files, never a link back into the author's checkout.
 *
 * @param from - the live app's package directory.
 * @param to - the draft directory; created.
 */
export function copySource(from: string, to: string): void {
  fs.cpSync(from, to, {
    recursive: true,
    dereference: true,
    filter: (source) => source === from || !NOT_COPIED.has(path.basename(source)),
  })
}

/**
 * Make `to` hold what `from` holds: prune what `from` no longer has, then copy
 * every file over — a rename in the draft must not leave the old file loadable in
 * the app, which an overlay copy would. v1's `mirrorInto`; a promote writes the
 * draft into the live source with it, and its rollback writes the snapshot back
 * the same way, so files the failed promote added are removed too.
 *
 * `node_modules` and `.git` are never copied and never pruned, at any depth:
 * the draft's `node_modules` is a link to the live app's own, and the live
 * checkout's history is the author's.
 *
 * @param from - the tree to mirror.
 * @param to - the tree made to match it; created when absent.
 */
export function mirrorInto(from: string, to: string): void {
  // Both ends resolved: `cpSync` refuses a symlinked root on either side.
  const source = fs.realpathSync(from)
  fs.mkdirSync(to, { recursive: true })
  const dest = fs.realpathSync(to)
  // Pruned BEFORE the copy: a path that changed between file and directory has
  // to go first, or the copy refuses to write one over the other.
  prune(source, dest)
  fs.cpSync(source, dest, {
    recursive: true,
    force: true,
    dereference: true,
    filter: (entry) => entry === source || !NOT_COPIED.has(path.basename(entry)),
  })
}

/**
 * Remove what `dest` has and `source` does not — or has as the other kind of
 * entry — descending into directories both sides keep.
 */
function prune(source: string, dest: string): void {
  for (const name of fs.readdirSync(dest)) {
    if (NOT_COPIED.has(name)) continue
    const kept = fs.statSync(path.join(source, name), { throwIfNoEntry: false })
    const target = path.join(dest, name)
    const isDir = fs.lstatSync(target).isDirectory()
    if (!kept || kept.isDirectory() !== isDir) fs.rmSync(target, { recursive: true, force: true })
    else if (isDir) prune(path.join(source, name), target)
  }
}

/**
 * Point `<dir>/node_modules` at `target` so `tsc` and `drizzle-kit` resolve the
 * draft's imports. A junction on Windows, which needs no privilege; nothing is
 * linked when `target` does not exist.
 *
 * @param dir - the draft directory.
 * @param target - the `node_modules` the draft borrows.
 */
export function linkNodeModules(dir: string, target: string): void {
  if (!fs.existsSync(target)) return
  fs.mkdirSync(dir, { recursive: true })
  fs.symlinkSync(
    target,
    path.join(dir, 'node_modules'),
    process.platform === 'win32' ? 'junction' : 'dir',
  )
}

/**
 * Remove a draft directory — the `node_modules` link FIRST, explicitly.
 *
 * The link points at the live app's (or the host's) real dependencies. A
 * recursive remove is not trusted to stop at a Windows junction, and the cost
 * of being wrong is the live app's `node_modules`, so the link is unlinked on
 * its own before anything recurses.
 *
 * @param dir - the draft directory; absent is fine.
 */
export function removeDraftDir(dir: string): void {
  const link = path.join(dir, 'node_modules')
  if (fs.lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) fs.unlinkSync(link)
  fs.rmSync(dir, { recursive: true, force: true })
}

/**
 * Every file under `root`, depth first, never descending into `node_modules`
 * or `.git` and never following a link — so a walk stays where it started.
 *
 * @param root - the directory to walk.
 */
export function* walk(root: string): Generator<string> {
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name)
    if (entry.isDirectory()) {
      if (!NOT_COPIED.has(entry.name)) yield* walk(full)
    } else if (entry.isFile()) {
      yield full
    }
  }
}
