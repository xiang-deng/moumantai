/**
 * Registry target → the pnpm specifier `dsh plugin add` forwards unchanged.
 *
 * v2 keeps no git cache (D5): a catalogued entry is turned into a pnpm git
 * specifier and pnpm does the fetching, the same way it would for a spec the
 * user typed. That makes the *shape* of the specifier the fact the whole
 * registry rests on, and it has three parts that were each verified against
 * pnpm 11.3.0 and `dsh plugin` at `@deepseek-ai/dsh@0.1.2-rc.1`:
 *
 *  1. **The subdirectory rides in the fragment**, `#path:/<subdir>`, and a ref
 *     rides beside it. pnpm splits the (URL-decoded) fragment on `&` and reads
 *     `path:` / `semver:` params, everything else being the committish.
 *
 *  2. **The `&` is percent-encoded.** `dsh plugin` forwards to pnpm with
 *     `spawnSync('pnpm', args, { shell: process.platform === 'win32' })`, and
 *     Node does not escape arguments for that shell — so on Windows a literal
 *     `&` inside the spec is `cmd.exe`'s command separator. The failure is
 *     silent and total: `dsh plugin add "git+file:///C:/repo#main&path:/apps/x"`
 *     exits 0 having installed the repository ROOT under the package name
 *     `repo#main`, with `path:/apps/x` swallowed as a second (failed) command.
 *     `%26` survives `cmd.exe` verbatim, and pnpm's parser runs
 *     `decodeURIComponent` over the fragment before splitting, so `%26` and `&`
 *     are the same specifier to pnpm on every platform.
 *
 *  3. **A Windows `file:` URL needs three slashes.** `git+file://C:/repo` parses
 *     as host `C`, and pnpm hands `git ls-remote` a `//C/repo` that is not a
 *     repository; `git+file:///C:/repo` is the absolute-path form.
 *
 * @module @moumantai/runtime/registry/source
 */
import path from 'node:path'

/**
 * The separator between a git ref and a `path:` parameter inside a pnpm
 * specifier's fragment.
 *
 * Percent-encoded, deliberately — see the module note. Changing this back to a
 * literal `&` breaks every registry install on Windows, silently.
 */
export const PNPM_PARAM_SEPARATOR = '%26'

/** A GitHub repository, as a registry URL names it. */
export interface GithubRepo {
  owner: string
  repo: string
}

/**
 * Recognise a GitHub repository URL in any of the spellings a registry may use.
 *
 * @param url - the registry or entry URL.
 * @returns owner and repo, or `undefined` when this is not GitHub.
 */
export function parseGithubRepo(url: string): GithubRepo | undefined {
  const trimmed = url.trim().replace(/\/+$/, '')
  const shortcut = /^github:([^/\s]+)\/([^/\s#]+?)(?:\.git)?$/.exec(trimmed)
  if (shortcut) return { owner: shortcut[1]!, repo: shortcut[2]! }
  const web = /^(?:git\+)?https?:\/\/(?:www\.)?github\.com\/([^/\s]+)\/([^/\s#]+?)(?:\.git)?$/.exec(
    trimmed,
  )
  if (web) return { owner: web[1]!, repo: web[2]! }
  return undefined
}

/** Whether a string is a git URL pnpm would resolve (as opposed to a local path). */
export function isGitUrl(url: string): boolean {
  return /^(?:git\+|git:|ssh:\/\/|git@)/.test(url) || /\.git(?:#|$)/.test(url)
}

/**
 * Whether a registry target names a directory on this machine rather than a URL.
 *
 * Deliberately syntactic: a target is local when it carries no `<scheme>:`
 * prefix a URL parser would take (a bare Windows drive letter, `C:\apps`, is a
 * path and not a scheme), or when it is an explicit `file:` URL.
 *
 * @param target - the `--from` value or a configured registry's `url`.
 * @returns `true` when it should be read off the filesystem.
 */
export function isLocalTarget(target: string): boolean {
  const value = target.trim()
  if (value === '') return false
  if (/^file:\/\//i.test(value)) return true
  if (/^[A-Za-z]:[\\/]/.test(value)) return true
  if (value.startsWith('.') || value.startsWith('/') || value.startsWith('\\')) return true
  return !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(value)
}

/**
 * The local directory a target names.
 *
 * @param target - a path, or a `file://` URL.
 * @returns the absolute directory.
 */
export function localDirOf(target: string): string {
  const value = target.trim()
  if (/^file:\/\//i.test(value)) return path.resolve(fileUrlToPath(value))
  return path.resolve(value)
}

/** `file:///C:/x` / `file:///home/x` → a filesystem path. */
function fileUrlToPath(url: string): string {
  const withoutScheme = url.replace(/^file:\/\//i, '')
  const decoded = decodeURIComponent(withoutScheme)
  // `file:///C:/x` leaves `/C:/x`; the leading slash is the URL's empty host.
  return /^\/[A-Za-z]:/.test(decoded) ? decoded.slice(1) : decoded
}

/** What a source specifier is built from. */
export interface SourceSpecInput {
  /** The repository the app lives in — the entry's `repo`, else the registry's URL. */
  repo: string
  /** Git ref, when one applies. */
  ref?: string | undefined
  /** Path inside the repository, when the app is not at its root. */
  subdir?: string | undefined
}

/**
 * The pnpm fragment for a ref and/or a subdirectory.
 *
 * @param ref - the git ref, when there is one.
 * @param subdir - the path inside the repository, when there is one.
 * @returns `''`, `#<ref>`, `#path:/<subdir>`, or `#<ref>%26path:/<subdir>`.
 */
export function pnpmFragment(ref?: string, subdir?: string): string {
  const cleanRef = ref?.trim() ?? ''
  const cleanSubdir = subdir?.trim().replace(/^\/+/, '').replace(/\/+$/, '') ?? ''
  if (cleanRef === '' && cleanSubdir === '') return ''
  if (cleanSubdir === '') return `#${cleanRef}`
  const param = `path:/${cleanSubdir}`
  return cleanRef === '' ? `#${param}` : `#${cleanRef}${PNPM_PARAM_SEPARATOR}${param}`
}

/**
 * Build the pnpm specifier for one catalogued app.
 *
 * A GitHub repository becomes the `github:<owner>/<repo>` shortcut; anything
 * else keeps the URL it was given, which is how `git+ssh://`, `git+https://`
 * and `git+file://` registries work without this module knowing their hosts.
 *
 * @param input - repository, ref and subdirectory.
 * @returns the specifier to hand `dsh plugin add`.
 */
export function gitSpecFor(input: SourceSpecInput): string {
  const github = parseGithubRepo(input.repo)
  const base = github ? `github:${github.owner}/${github.repo}` : normalizeGitUrl(input.repo)
  return `${base}${pnpmFragment(input.ref, input.subdir)}`
}

/**
 * A git URL in the form pnpm resolves.
 *
 * The one correction made here is the Windows `file:` shape: a `file://` URL
 * whose authority is a drive letter (`file://C:/repo`) is re-spelled
 * `file:///C:/repo`, because the first is parsed as a host and fails
 * `git ls-remote`.
 *
 * @param url - the repository URL from the catalog.
 * @returns the URL, corrected.
 */
export function normalizeGitUrl(url: string): string {
  const value = url.trim().replace(/\/+$/, '')
  return value.replace(/^(git\+)?file:\/\/(?=[A-Za-z]:)/i, (match) =>
    match.startsWith('git+') ? 'git+file:///' : 'file:///',
  )
}

/**
 * The `git+file://` URL for a local directory, in the three-slash form pnpm
 * and `git ls-remote` both accept on Windows and POSIX.
 *
 * @param dir - an absolute directory that is a git repository.
 * @returns the specifier prefix (no fragment).
 */
export function gitFileUrl(dir: string): string {
  const absolute = path.resolve(dir).replace(/\\/g, '/')
  return `git+file:///${absolute.replace(/^\/+/, '')}`
}
