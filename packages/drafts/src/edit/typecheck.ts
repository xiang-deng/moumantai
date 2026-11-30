/**
 * `tsc --noEmit` over a draft, scoped to the files the draft changed — v1's
 * `draft-typecheck.ts`, without the repo layout it leaned on.
 *
 * v1 generated a tsconfig whose `paths` pointed into the host repo's SDK
 * source, which a published host does not have. Here the draft's own
 * `node_modules` link (the live app's dependencies) is the whole environment:
 * `typescript` is found by Node module resolution from the draft (the way
 * `generate_migration` finds drizzle-kit, so a pnpm layout works) and
 * `@moumantai/app` resolves through it, exactly as when the author runs `tsc`
 * in the checkout. The flags are the app
 * workspace's `tsconfig.base.json`, given on the command line so no config file
 * is written into the draft (it would be promoted with it).
 *
 * Fail-soft, as v1: no `typescript` in the link, or an SDK that does not
 * resolve at all, SKIPS the check rather than failing it. Errors in files the
 * draft did not change do not block (pre-existing debt is not the agent's).
 *
 * @module @moumantai/drafts/edit/typecheck
 */
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { resolvePackageBin } from '@moumantai/app-tools'
import { walk } from '../fs.ts'

/** How a typecheck ended. `skipped` counts as passing. */
export type TypecheckResult = { ok: true; skipped?: string } | { ok: false; errors: string[] }

/** The app workspace's `tsconfig.base.json`, as flags. */
const FLAGS = [
  '--noEmit',
  '--pretty',
  'false',
  '--target',
  'ES2020',
  '--lib',
  'ES2020,DOM',
  '--module',
  'ESNext',
  '--moduleResolution',
  'bundler',
  '--allowImportingTsExtensions',
  '--isolatedModules',
  '--moduleDetection',
  'force',
  '--useDefineForClassFields',
  '--skipLibCheck',
  '--strict',
  '--noUnusedLocals',
  '--noUnusedParameters',
  '--noFallthroughCasesInSwitch',
  '--noUncheckedIndexedAccess',
  '--forceConsistentCasingInFileNames',
]

/** How long one `tsc` may run before it is killed. */
const TSC_TIMEOUT_MS = 120_000

/** Modules whose resolution failing means "no SDK here", not "the app is wrong". */
const SDK_SPECIFIERS = ['@moumantai/', 'drizzle-orm', 'zod']

/**
 * Typecheck the draft.
 *
 * @param dir - the draft directory.
 * @param baseline - the live app's source, for "what changed"; `undefined`
 *   (a new app) means every file is new.
 * @param signal - kills `tsc` when it fires.
 */
export async function typecheckDraft(
  dir: string,
  baseline: string | undefined,
  signal: AbortSignal,
): Promise<TypecheckResult> {
  const tsc = resolvePackageBin(dir, 'typescript', 'tsc')
  if (tsc === undefined) {
    return { ok: true, skipped: 'typescript does not resolve from the draft' }
  }
  const files = sources(dir)
  if (files.length === 0) return { ok: true }

  const output = await run(tsc, files, dir, signal)
  const errors = parse(output)
  if (errors.length === 0) return { ok: true }
  if (errors.every((error) => isSdkResolution(error.message))) {
    return { ok: true, skipped: 'the SDK does not resolve from the draft' }
  }
  const changed = new Set(changedFiles(dir, baseline))
  const scoped = errors.filter((error) => changed.has(error.file))
  return scoped.length === 0
    ? { ok: true }
    : { ok: false, errors: scoped.map((error) => `${error.file}(${error.at}): ${error.message}`) }
}

/**
 * The draft's `.ts` files (tests excluded) that differ from `baseline` or are
 * absent there, draft-relative with `/` separators.
 */
export function changedFiles(dir: string, baseline: string | undefined): string[] {
  return sources(dir).filter((rel) => {
    if (baseline === undefined) return true
    try {
      return (
        fs.readFileSync(path.join(dir, rel), 'utf8') !==
        fs.readFileSync(path.join(baseline, rel), 'utf8')
      )
    } catch {
      return true
    }
  })
}

/** Every `.ts` under the draft that is not a test, draft-relative. */
function sources(dir: string): string[] {
  return [...walk(dir)]
    .map((file) => path.relative(dir, file).split(path.sep).join('/'))
    .filter((rel) => rel.endsWith('.ts') && !rel.endsWith('.test.ts'))
}

/** Run `tsc` with this Node and return what it printed; a non-zero exit is expected. */
function run(tsc: string, files: string[], cwd: string, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [tsc, ...FLAGS, ...files],
      { cwd, signal, timeout: TSC_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        // Killed (abort, timeout) is a failure; exiting 2 with diagnostics is the answer.
        if (error && (signal.aborted || error.killed || typeof error.code !== 'number')) {
          reject(signal.aborted ? signal.reason : error)
          return
        }
        resolve(`${stdout}\n${stderr}`)
      },
    )
  })
}

interface TscError {
  file: string
  at: string
  message: string
}

/** `path(line,col): error TSxxxx: message`, as `--pretty false` prints it. */
function parse(output: string): TscError[] {
  const errors: TscError[] = []
  for (const line of output.split(/\r?\n/)) {
    const match = /^(.+?)\((\d+,\d+)\): (error TS\d+: .+)$/.exec(line)
    if (match) {
      errors.push({ file: match[1]!.split(path.sep).join('/'), at: match[2]!, message: match[3]! })
    }
  }
  return errors
}

function isSdkResolution(message: string): boolean {
  const module = /error TS2307: Cannot find module '([^']+)'/.exec(message)?.[1]
  return module !== undefined && SDK_SPECIFIERS.some((spec) => module.startsWith(spec))
}
