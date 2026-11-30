#!/usr/bin/env node
/**
 * `moumantai` — the entry module, and nothing else.
 *
 * It runs unconditionally: a package manager never launches `lib/bin.js` at its
 * real path (pnpm links the package out of its store, npm's `.bin` entries are
 * symlinks on POSIX), and Node resolves the main module to its real path while
 * `process.argv[1]` keeps the link — so an "am I the entry module" comparison
 * made every such launch exit 0 having done nothing. Anything importable lives
 * in `./cli.ts`; nothing imports this file.
 *
 * @module @moumantai/cli/bin
 */
import { runCli } from './cli.ts'

void runCli(process.argv.slice(2)).then((code) => {
  process.exitCode = code
  // Explicit: a command that left a timer or a socket behind must not turn a
  // finished CLI into a hung terminal.
  process.exit(code)
})
