/**
 * Reading one `registry.json`.
 *
 * v1 kept a git cache under `<home>/cache/git/` and materialized a worktree to
 * read the file. v2 has no cache at all (D5): a local directory is read off
 * disk, and a GitHub repository is read as ONE raw file over HTTPS. That is the
 * whole reason `registry update` is gone — there is nothing to refresh.
 *
 * Only GitHub is fetched over the network in this MVP. Everything else is
 * refused by name rather than half-supported: a `git+ssh://` catalog would need
 * a clone, which is exactly the cache this design removed.
 *
 * @module @moumantai/runtime/registry/fetch
 */
import fs from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import {
  RegistryInvalidError,
  RegistryUnreachableError,
  UnsupportedRegistryUrlError,
} from './errors.ts'
import { registryDocumentSchema, registryIssues, type RegistryDocument } from './schema.ts'
import { isLocalTarget, localDirOf, parseGithubRepo } from './source.ts'

/** The file every registry is one of. */
export const REGISTRY_FILE = 'registry.json'

/** How long one catalog fetch may take before it is abandoned. */
export const REGISTRY_TIMEOUT_MS = 10_000

/** A registry to read: a URL with an optional ref, or a local directory. */
export interface RegistryTarget {
  /** GitHub URL, `github:` shortcut, or a local directory / `file://` URL. */
  url: string
  /** Branch or tag the catalog lives on; GitHub only. Default `HEAD`. */
  ref?: string | undefined
}

/** A catalog that was read, with where it came from. */
export interface FetchedRegistry {
  /** The target as configured, so a message can name what the user typed. */
  url: string
  /** The ref the catalog was read at, when the target had one. */
  ref?: string | undefined
  /** The absolute directory, when the catalog was read off the filesystem. */
  dir?: string
  /** The parsed document. */
  document: RegistryDocument
}

/** `fetch`, injectable so a test drives the GitHub path without a network. */
export type RegistryFetch = (url: string, init?: RequestInit) => Promise<Response>

/** Options for {@link fetchRegistry}. */
export interface FetchRegistryOptions {
  /** Replaces `globalThis.fetch`. */
  fetch?: RegistryFetch
  /** Deadline for the HTTPS read. */
  timeoutMs?: number
}

/**
 * The raw-content URL one GitHub catalog is read from.
 *
 * @param owner - repository owner.
 * @param repo - repository name.
 * @param ref - branch, tag or sha; `HEAD` when absent.
 * @returns the `raw.githubusercontent.com` URL of `registry.json`.
 */
export function rawGithubUrl(owner: string, repo: string, ref?: string): string {
  const at = ref === undefined || ref.trim() === '' ? 'HEAD' : ref.trim()
  return `https://raw.githubusercontent.com/${owner}/${repo}/${encodeURIComponent(at)}/${REGISTRY_FILE}`
}

/**
 * Read and validate one registry document.
 *
 * @param target - a `{ url, ref? }` pair, or a bare local path / URL string.
 * @param options - `fetch` override and deadline.
 * @returns the parsed catalog with its provenance.
 * @throws {UnsupportedRegistryUrlError} for a host this MVP does not fetch.
 * @throws {RegistryUnreachableError} when the file cannot be read.
 * @throws {RegistryInvalidError} when it is not a registry document.
 */
export async function fetchRegistry(
  target: RegistryTarget | string,
  options: FetchRegistryOptions = {},
): Promise<FetchedRegistry> {
  const resolved: RegistryTarget = typeof target === 'string' ? { url: target } : target
  const url = resolved.url.trim()
  if (url === '') throw new UnsupportedRegistryUrlError(resolved.url)

  if (isLocalTarget(url)) {
    const dir = localDirOf(url)
    return { url: resolved.url, ref: resolved.ref, dir, document: readLocal(dir, resolved.url) }
  }

  const github = parseGithubRepo(url)
  if (github === undefined) throw new UnsupportedRegistryUrlError(resolved.url)
  const raw = rawGithubUrl(github.owner, github.repo, resolved.ref)
  const text = await readOverHttps(raw, resolved.url, options)
  return { url: resolved.url, ref: resolved.ref, document: parseDocument(text, resolved.url) }
}

/** Read `<dir>/registry.json`. */
function readLocal(dir: string, label: string): RegistryDocument {
  const file = path.join(dir, REGISTRY_FILE)
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    throw new RegistryUnreachableError(
      label,
      code === 'ENOENT' ? `no ${REGISTRY_FILE} at ${dir}` : `${String(code)} reading ${file}`,
    )
  }
  return parseDocument(text, label)
}

/** GET the raw file, with a deadline and no cache. */
async function readOverHttps(
  raw: string,
  label: string,
  options: FetchRegistryOptions,
): Promise<string> {
  const impl = options.fetch ?? fetch
  // Nothing is cached (D5), so the deadline is the only bound on a hung read.
  const signal = AbortSignal.timeout(options.timeoutMs ?? REGISTRY_TIMEOUT_MS)
  let response: Response
  try {
    response = await impl(raw, { signal, headers: { accept: 'application/json' } })
  } catch (error) {
    const name = (error as { name?: string } | null)?.name
    throw new RegistryUnreachableError(
      label,
      name === 'TimeoutError' || name === 'AbortError'
        ? `no answer from ${raw} within ${String(options.timeoutMs ?? REGISTRY_TIMEOUT_MS)}ms`
        : `${raw}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (!response.ok) {
    throw new RegistryUnreachableError(
      label,
      `${raw} answered ${String(response.status)}` +
        (response.status === 404 ? ` (no ${REGISTRY_FILE} at that ref)` : ''),
    )
  }
  return await response.text()
}

/** JSON-parse and schema-check one document. */
function parseDocument(text: string, label: string): RegistryDocument {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new RegistryInvalidError(label, [
      `<root>: not valid JSON (${error instanceof Error ? error.message : String(error)})`,
    ])
  }
  const result = registryDocumentSchema.safeParse(parsed)
  if (!result.success)
    throw new RegistryInvalidError(label, registryIssues(result.error as z.ZodError))
  return result.data
}
