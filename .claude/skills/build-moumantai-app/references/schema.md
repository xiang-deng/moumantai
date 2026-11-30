# Schema and migrations

## The idiom

```ts
import { sqliteTable, text, integer, real } from 'drizzle-orm/sqlite-core'
import { sql } from 'drizzle-orm'
import { id, timestamps } from '@moumantai/app'

export const meals = sqliteTable('meals', {
  ...id(),
  name: text('name').notNull(),
  calories: integer('calories').notNull(),
  meal_type: text('meal_type').notNull(),       // 'breakfast' | 'lunch' | 'dinner' | 'snack'
  eaten_at: text('eaten_at').default(sql`(CURRENT_TIMESTAMP)`),
  ...timestamps(),
})
```

Every meaningful table gets `...id()` and `...timestamps()` — do not reinvent them.

## What `id()` and `timestamps()` produce

From `packages/app-sdk/src/drizzle.ts`:

- `id()` → `{ id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()) }`. SQL column `id`, UUID assigned at insert.
- `timestamps()` → `createdAt` + `updatedAt`, both `text('created_at' | 'updated_at').notNull()` with a JS-side `$defaultFn(() => new Date().toISOString())` (an ISO-8601 string, **not** SQL `CURRENT_TIMESTAMP`); `updatedAt` also carries `$onUpdate(() => new Date().toISOString())`. SQL columns are snake_case (`created_at`, `updated_at`); Drizzle field names are camelCase — use those when reading/writing in TS.

## Column types

| Use | Drizzle type | SQL type |
|---|---|---|
| Short string / enum-as-string | `text('col')` | `text` |
| Integer counts | `integer('col')` | `integer` |
| Currency / decimals | `real('col')` | `real` |
| Boolean | `integer('col', { mode: 'boolean' })` | `integer` |
| JSON blob (last resort) | `text('col', { mode: 'json' }).$type<Shape>()` | `text` |

SQLite has no DATE/TIMESTAMP — use `text` with ISO-8601 strings. Enum columns: `text` + TS union on read; validate in the tool (the tool's zod `input` is the right place).

Foreign keys:

```ts
meal_id: text('meal_id').notNull().references(() => meals.id),
```

**Foreign keys ARE enforced at runtime.** The per-app DB is opened with better-sqlite3 (`drizzle({ connection })` in `packages/runtime/src/databases/index.ts`), and better-sqlite3 compiles SQLite with `SQLITE_DEFAULT_FOREIGN_KEYS=1` (`node_modules/better-sqlite3/deps/defines.gypi`), so every connection starts with `PRAGMA foreign_keys` **ON**. A `references()` column is a real constraint, not just a type hint:

- You cannot insert a child row pointing at a missing parent.
- **You cannot delete a parent row while child rows still reference it** — it throws `FOREIGN KEY constraint failed` (and, inside a refresh task, that error aborts the whole tick).

So **any multi-table delete must remove children before parents.** Cache-prune example (`cache_game_detail.game_id → cache_games.id`):

```ts
// child first
db.delete(cache_game_detail)
  .where(sql`${cache_game_detail.game_id} IN (SELECT id FROM ${cache_games} WHERE ${cache_games.date} < ${cutoff})`)
  .run()
// then parent
db.delete(cache_games).where(lt(cache_games.date, cutoff)).run()
```

Keep FK references minimal, but never assume they are unenforced — order every delete child-first. See `references/external-data-apps.md` for the full cache-prune/retention pattern, and `apps/scoreboard/refresh-tasks/refresh-games.ts` for the shipped version.

## Migration generation

After editing `schema.ts`, regenerate migrations from the app package:

```sh
npm install                          # brings in the app's own drizzle-kit
npx moumantai app migrate-gen <path> # or, inside the package: npm run migrate-gen
```

`migrate-gen` needs **no running host** — it is the one `app` subcommand that only touches the app's own source tree. It runs `drizzle-kit generate` in the package directory: an app that ships a `drizzle.config.*` has it honoured verbatim, otherwise the flags are synthesized as `--dialect sqlite --schema schema.ts --out drizzle`. `--dry-run` prints the plan.

Output (written into the app package's own `drizzle/`, and **committed**): `0000_<adjective>_<noun>.sql` with the `CREATE TABLE`s, `meta/0000_snapshot.json` for future diffs, and `meta/_journal.json` — **the file the installer reads** (`packageDir/drizzle/meta/_journal.json`). The app never declares a migrations path itself.

Two gotchas the CLI now catches for you:

- drizzle-kit is resolved from the **app's own** `node_modules/.bin` (walking up). The `npx` fallback does not actually work — drizzle-kit then resolves `drizzle-orm` from its own npx directory and fails with "Please install latest version of drizzle-orm". Keep `drizzle-kit` in the app's `devDependencies`.
- drizzle-kit exits **0** when it cannot load the schema module at all (e.g. `@moumantai/app` doesn't resolve because dependencies were never installed). `moumantai app migrate-gen` classifies that and fails instead of printing "No schema change" — only drizzle-kit's own "No schema changes" line counts as a legitimate no-op.

## When schema changes

1. Edit `schema.ts`.
2. Run `migrate-gen` again → a new `0001_*.sql` with just the delta, plus an updated `meta/`.
3. `task apps:typecheck`, then `npx moumantai app link <path>` (or `npx moumantai dev`) so the running host migrates a copy of the live DB and swaps it in.

## Don't

- Hand-edit generated `.sql`. Use `sql\`...\`` in `schema.ts` and re-run `migrate-gen`.
- Add `drizzle/` to `.gitignore` — migrations are source. Without the SQL, a fresh DB has no tables.
- Import from `drizzle-orm/migrator` inside the app — the runtime owns migrate (and runs it on a copy, then swaps).

## Source of truth

- `packages/app-sdk/src/drizzle.ts` — `id()`, `timestamps()` definitions.
- `packages/app-tools/src/migrate-gen.ts` — how the flags are derived and how a run is classified.
- `packages/cli/src/commands/migrate-gen.ts` — the `moumantai app migrate-gen` terminal around it.
- `packages/runtime/src/databases/index.ts` — how the per-app DB is opened, migrated on a copy, and swapped.
- `apps/spend-tracker/schema.ts`, `apps/spend-tracker/drizzle/` — worked example.
