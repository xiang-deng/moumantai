/**
 * The `sdk` compatibility gate.
 *
 * An app declares the `@moumantai/app` range it was written against
 * (`package.json#moumantai.sdk`). The directory is the enforcing gate at
 * install time (T4.5); the data plane re-checks the same fact cheaply at
 * activation so a hand-edited row cannot load an artifact the host cannot run.
 *
 * A deliberately small semver subset — `*`, `x`, exact, `^`, `~`, `>=`, `>`,
 * `<=`, `<`, and `||` alternatives. A comparator outside that subset REFUSES: a
 * typo in `sdk` must surface at install time, not silently admit every host.
 * An empty range (`''`) means "no declaration" and admits anything; an
 * unreadable installed version makes the gate abstain (nothing to compare).
 */
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'

interface SemVer {
  major: number
  minor: number
  patch: number
}

function parseVersion(value: string): SemVer | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(value.trim())
  if (!m) return null
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) }
}

function compare(a: SemVer, b: SemVer): number {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch
}

function upperBoundForCaret(v: SemVer): SemVer {
  // npm caret: the leftmost non-zero component is what stays pinned.
  if (v.major > 0) return { major: v.major + 1, minor: 0, patch: 0 }
  if (v.minor > 0) return { major: 0, minor: v.minor + 1, patch: 0 }
  return { major: 0, minor: 0, patch: v.patch + 1 }
}

function admitsComparator(comparator: string, version: SemVer): boolean {
  const raw = comparator.trim()
  if (raw === '' || raw === '*' || raw === 'x' || raw === 'X') return true

  const opMatch = /^(\^|~|>=|<=|>|<|=)?\s*(.+)$/.exec(raw)
  if (!opMatch) return false
  const op = opMatch[1] ?? '='
  const target = parseVersion(opMatch[2] ?? '')
  if (!target) return false

  switch (op) {
    case '^':
      return compare(version, target) >= 0 && compare(version, upperBoundForCaret(target)) < 0
    case '~':
      return (
        compare(version, target) >= 0 &&
        compare(version, { major: target.major, minor: target.minor + 1, patch: 0 }) < 0
      )
    case '>=':
      return compare(version, target) >= 0
    case '>':
      return compare(version, target) > 0
    case '<=':
      return compare(version, target) <= 0
    case '<':
      return compare(version, target) < 0
    default:
      return compare(version, target) === 0
  }
}

/** Does `range` admit `version`? Both are plain strings; `''` admits anything. */
export function sdkRangeAdmits(range: string, version: string): boolean {
  const v = parseVersion(version)
  if (!v) return true
  const alternatives = range.split('||')
  return alternatives.some((alt) =>
    alt
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .every((comparator) => admitsComparator(comparator, v)),
  )
}

let cached: string | undefined

/**
 * The `@moumantai/app` version this host ships. Resolved through the package's
 * own `./package.json` export, so it follows whatever the profile installed.
 * Returns `''` when the package cannot be located — the gate then abstains.
 */
export function installedSdkVersion(): string {
  if (cached !== undefined) return cached
  try {
    const require = createRequire(import.meta.url)
    const manifest = JSON.parse(
      readFileSync(require.resolve('@moumantai/app/package.json'), 'utf8'),
    ) as {
      version?: string
    }
    cached = manifest.version ?? ''
  } catch {
    cached = ''
  }
  return cached
}
