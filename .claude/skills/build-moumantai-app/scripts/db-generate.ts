#!/usr/bin/env node
/**
 * Retired. v1's per-app drizzle-kit wrapper (`cd server && npm run db:generate
 * -- <app-id>`) worked around a `server/drizzle.config.ts` hardcoded to
 * spend-tracker. There is no `server/` any more, and migration generation is a
 * first-class CLI command that reads the app package's own config.
 */

console.error(
  [
    'db-generate.ts is retired — v2 generates migrations through the CLI.',
    '',
    '  npx moumantai app migrate-gen apps/<app-id>      # from the repo root',
    '  npm run migrate-gen                              # from inside the app package',
    '',
    "It needs no running host. The SQL lands in the app package's own drizzle/",
    'directory and must be committed: the installer reads',
    'drizzle/meta/_journal.json, so an app with no committed SQL boots with no',
    'tables. Add --dry-run to see the plan without writing.',
  ].join('\n'),
)
process.exit(2)
