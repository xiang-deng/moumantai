/**
 * The edit world on the composed profile, `MOUMANTAI_DEV=1`: a real
 * `edit:<draftId>` agent, composed by `mmtAgentBinding` with the world
 * `mmtDrafts` publishes, driven by the scripted test LLM — so every tool call
 * below goes through the DSH registry exactly as a model's would.
 */
import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { sql } from 'drizzle-orm'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import { REPO_ROOT, fixtureAppDir, tempHome, waitFor, type TestHost } from '@moumantai/test-support'
import { editScope } from '@moumantai/protocol'
import { TodoStatus } from '@moumantai/protocol/generated/moumantai/v1'
import { instanceKey, type DraftTodosEvent } from '../src/index.ts'
import { APP_ID, SCOPE, boot, checkout, total } from './support.ts'

/**
 * Every tool an edit agent has — and nothing else: DSH's file tools from the
 * `mmt-edit` preset (`read_image` because the host mounts attachments) and the
 * edit world's own.
 */
const EDIT_TOOLS = [
  'edit',
  'generate_migration',
  'glob',
  'grep',
  'read',
  'read_image',
  'request_promote_review',
  'todo_write',
  'typecheck',
  'validate_app',
  'write',
]

let host: TestHost | undefined
const temps: string[] = []

afterEach(async () => {
  await host?.dispose()
  host = undefined
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

type Handle = Awaited<ReturnType<TestHost['ctx']['mmtAppAgents']['getOrResume']>>

/** One user turn on the edit agent, awaited to quiescence. */
async function say(handle: Handle, text: string): Promise<void> {
  handle.agent.followup(
    createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'moumantai', channel: 'chat', requestId: crypto.randomUUID() },
    }),
  )
  await handle.agent.whenIdle()
}

/** Every tool result the agent's session recorded, as `{ isError, text }`. */
function toolResults(handle: Handle): Array<{ isError: boolean; text: string }> {
  return handle.agent.session
    .snapshotEvents()
    .filter((event) => event.type === 'tool/result')
    .map((event) => {
      const msg = event.data.message
      return { isError: msg.isError === true, text: textOf(msg.content) }
    })
}

function textOf(content: readonly { type: string; text?: string }[]): string {
  return content.map((block) => block.text ?? '').join('')
}

/** One direct call through the registry, as the agent would make it. */
async function call(
  agentCtx: TestHost['agentCtx'],
  handle: Handle,
  name: string,
  args: Record<string, unknown> = {},
  signal = new AbortController().signal,
): Promise<{ isError: boolean; text: string }> {
  const batch = await agentCtx.tools.execute({
    agent: handle.agent,
    calls: [
      {
        type: 'tool-call',
        id: `call-${crypto.randomUUID()}` as ToolCallId,
        name,
        arguments: JSON.stringify(args),
      },
    ],
    signal,
  })
  const result = batch.results[0]!.result
  return { isError: result.isError === true, text: textOf(result.content) }
}

/**
 * A checkout whose `node_modules` holds a stand-in `drizzle-kit` (it writes the
 * migration drizzle-kit would) and the real TypeScript and SDK, linked from the
 * repo — so `generate_migration` and `typecheck` run for real through the
 * draft's `node_modules` link.
 */
function toolchainCheckout(): string {
  const dir = checkout(temps)
  const modules = path.join(dir, 'node_modules')
  const link = process.platform === 'win32' ? 'junction' : 'dir'
  for (const name of ['typescript', 'drizzle-orm', 'zod', '@moumantai']) {
    fs.symlinkSync(path.join(REPO_ROOT, 'node_modules', name), path.join(modules, name), link)
  }
  const kit = path.join(modules, 'drizzle-kit')
  fs.mkdirSync(kit)
  fs.writeFileSync(
    path.join(kit, 'package.json'),
    JSON.stringify({ name: 'drizzle-kit', bin: { 'drizzle-kit': './bin.mjs' } }),
    'utf8',
  )
  fs.writeFileSync(
    path.join(kit, 'bin.mjs'),
    `import fs from 'node:fs'
     import path from 'node:path'
     const out = path.join(process.cwd(), 'drizzle')
     fs.writeFileSync(path.join(out, '0001_add_pinned.sql'), 'ALTER TABLE \`notes\` ADD \`pinned\` text;')
     const journalPath = path.join(out, 'meta', '_journal.json')
     const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8'))
     journal.entries.push({ idx: 1, version: '6', when: Date.now(), tag: '0001_add_pinned', breakpoints: true })
     fs.writeFileSync(journalPath, JSON.stringify(journal, null, 2))
     console.log('[ok] Your SQL migration file: drizzle/0001_add_pinned.sql')\n`,
    'utf8',
  )
  return dir
}

describe('a new-app draft', () => {
  it('runs on the host’s own toolchain: generate_migration and typecheck run, and the SDK is readable', async () => {
    host = await boot(tempHome())
    const ctx = host.ctx
    const draft = await ctx.mmtDrafts.create('home')
    const dir = ctx.mmtDrafts.dir(draft.draftId)
    // The app the agent wrote: the fixture under a new id, with no migrations yet.
    fs.cpSync(fixtureAppDir, dir, { recursive: true })
    fs.rmSync(path.join(dir, 'drizzle'), { recursive: true })
    const manifest = path.join(dir, 'package.json')
    fs.writeFileSync(
      manifest,
      fs.readFileSync(manifest, 'utf8').replace('"id": "test-app"', '"id": "fresh-app"'),
      'utf8',
    )
    const handle = await ctx.mmtAppAgents.getOrResume(editScope(draft.draftId))

    const generated = await call(host.agentCtx, handle, 'generate_migration')
    expect(generated.isError).toBe(false)
    expect(generated.text).toMatch(/^Generated drizzle\/0000_\w+\.sql; the preview reloaded/)
    expect(ctx.mmtDrafts.previewable(draft.draftId)).toBe(true)
    expect(await total(ctx, instanceKey(draft.draftId))).toBe(0)

    expect(await call(host.agentCtx, handle, 'typecheck')).toEqual({
      isError: false,
      text: 'No type errors in the files you changed.',
    })
    fs.appendFileSync(
      path.join(dir, 'faces', 'notes-list.ts'),
      '\nexport const broken: number = "not a number"\n',
    )
    const typed = await call(host.agentCtx, handle, 'typecheck')
    expect(typed.isError).toBe(true)
    expect(typed.text).toMatch(/faces\/notes-list\.ts\(\d+,\d+\): error TS2322/)

    const sdk = await call(host.agentCtx, handle, 'read', {
      file_path: 'node_modules/@moumantai/app/package.json',
    })
    expect(sdk.isError).toBe(false)
    expect(sdk.text).toContain('"name": "@moumantai/app"')
  }, 300_000)
})

describe('the edit world', () => {
  it('a scripted edit turn writes the draft, is marked ready, reloads the preview and posts its todos', async () => {
    host = await boot(tempHome())
    const ctx = host.ctx
    await ctx.mmtInstaller.install(checkout(temps), { approve: true })
    const draft = await ctx.mmtDrafts.create(SCOPE)
    const key = instanceKey(draft.draftId)
    const dir = ctx.mmtDrafts.dir(draft.draftId)
    const before = ctx.mmtActivator.generationOf(key)
    expect(await total(ctx, key)).toBe(0)
    const todos: DraftTodosEvent[] = []
    ctx.on('moumantai/draft/todos', (event) => void todos.push(event))

    const handle = await ctx.mmtAppAgents.getOrResume(editScope(draft.draftId))
    // Its session works in the draft, where DSH's file tools resolve paths.
    expect(handle.agent.session.header.cwd).toBe(dir)
    // Its preset's file tools and its own: nothing the deployment offers survives.
    expect(
      host.agentCtx.tools
        .schemas(scopeOf(handle.agent.ctx))
        .map((schema) => schema.name)
        .sort(),
    ).toEqual(EDIT_TOOLS)

    // A review whose turn is cancelled while it validates marks nothing ready.
    const cancelled = new AbortController()
    const drafts = ctx.mmtDrafts
    const validate = drafts.validate.bind(drafts)
    drafts.validate = async (id: string) => {
      await validate(id)
      cancelled.abort()
    }
    const review = await call(
      host.agentCtx,
      handle,
      'request_promote_review',
      { summary: 'x' },
      cancelled.signal,
    )
    drafts.validate = validate
    expect(review.isError).toBe(true)
    expect(ctx.mmtDrafts.get(draft.draftId)?.readyForReview).toBe(false)

    const face = path.join(dir, 'faces', 'notes-list.ts')
    const edited = fs
      .readFileSync(face, 'utf8')
      .replace('total: agg?.total ?? 0', 'total: (agg?.total ?? 0) + 42')
    // DSH's `edit` needs the file read first (fs-observation-policy).
    ctx.mmtTestLlm.scriptNext([
      {
        toolCalls: [
          {
            name: 'todo_write',
            arguments: JSON.stringify({
              todos: [
                {
                  content: 'Bump the total',
                  status: 'in_progress',
                  active_form: 'Bumping the total',
                },
              ],
            }),
          },
        ],
      },
      {
        toolCalls: [
          { name: 'read', arguments: JSON.stringify({ file_path: 'faces/notes-list.ts' }) },
        ],
      },
      {
        toolCalls: [
          {
            name: 'edit',
            arguments: JSON.stringify({
              file_path: 'faces/notes-list.ts',
              old_string: 'total: agg?.total ?? 0',
              new_string: 'total: (agg?.total ?? 0) + 42',
            }),
          },
        ],
      },
      {
        toolCalls: [
          {
            name: 'request_promote_review',
            arguments: JSON.stringify({ summary: 'The notes total now counts 42 more.' }),
          },
        ],
      },
      'Done — the total is bumped.',
    ])
    await say(handle, 'add 42 to the notes total')

    expect(toolResults(handle).map((result) => result.isError)).toEqual([
      false,
      false,
      false,
      false,
    ])
    expect(todos).toEqual([
      {
        draftId: draft.draftId,
        todos: [
          {
            content: 'Bump the total',
            status: TodoStatus.IN_PROGRESS,
            activeForm: 'Bumping the total',
          },
        ],
      },
    ])
    expect(fs.readFileSync(face, 'utf8')).toBe(edited)
    expect(ctx.mmtDrafts.get(draft.draftId)).toMatchObject({
      readyForReview: true,
      summary: 'The notes total now counts 42 more.',
    })
    // The prompt told the agent which draft it is in.
    expect(JSON.stringify(ctx.mmtTestLlm.lastRequest())).toContain(draft.draftId)

    // The turn wrote a file, so going idle reloaded the preview.
    await waitFor(() => ctx.mmtActivator.generationOf(key) !== before, 60_000)
    expect(await total(ctx, key)).toBe(42)
    expect(await total(ctx, APP_ID)).toBe(0)
  }, 300_000)

  it('generate_migration writes the draft’s drizzle/ and migrates the shadow; typecheck and edit report what to fix', async () => {
    host = await boot(tempHome())
    const ctx = host.ctx
    await ctx.mmtInstaller.install(toolchainCheckout(), { approve: true })
    const draft = await ctx.mmtDrafts.create(SCOPE)
    const key = instanceKey(draft.draftId)
    const dir = ctx.mmtDrafts.dir(draft.draftId)
    const handle = await ctx.mmtAppAgents.getOrResume(editScope(draft.draftId))

    // --- generate_migration -------------------------------------------------
    const generated = await call(host.agentCtx, handle, 'generate_migration')
    expect(generated).toEqual({
      isError: false,
      text: 'Generated drizzle/0001_add_pinned.sql; the preview reloaded and its data is migrated.',
    })
    expect(fs.existsSync(path.join(dir, 'drizzle', '0001_add_pinned.sql'))).toBe(true)
    const lease = await ctx.mmtActivator.lease(key, 'view')
    try {
      const db = lease.app.db as { all(query: unknown): Array<{ name: string }> }
      expect(db.all(sql`PRAGMA table_info(notes)`).map((column) => column.name)).toContain('pinned')
    } finally {
      lease.release()
    }
    // The live app's source and database are untouched.
    const liveDir = ctx.mmtDirectory.get(APP_ID)!.packageDir
    expect(fs.existsSync(path.join(liveDir, 'drizzle', '0001_add_pinned.sql'))).toBe(false)

    // --- typecheck ----------------------------------------------------------
    expect(await call(host.agentCtx, handle, 'typecheck')).toEqual({
      isError: false,
      text: 'No type errors in the files you changed.',
    })
    const face = path.join('faces', 'notes-list.ts')
    fs.appendFileSync(path.join(dir, face), '\nexport const broken: number = "not a number"\n')
    const typed = await call(host.agentCtx, handle, 'typecheck')
    expect(typed.isError).toBe(true)
    expect(typed.text).toMatch(/faces\/notes-list\.ts\(\d+,\d+\): error TS2322/)
    const review = await call(host.agentCtx, handle, 'request_promote_review', {
      summary: 'broken',
    })
    expect(review.isError).toBe(true)
    expect(review.text).toMatch(/Not ready — type errors in the files you changed/)
    expect(ctx.mmtDrafts.get(draft.draftId)?.readyForReview).toBe(false)

    // --- edit, through the registry -----------------------------------------
    const unread = await call(host.agentCtx, handle, 'edit', {
      file_path: face,
      old_string: 'no such text',
      new_string: 'x',
    })
    expect(unread.isError).toBe(true)
    expect(unread.text).toMatch(/file has not been read — read the file, then retry/)
    expect((await call(host.agentCtx, handle, 'read', { file_path: face })).isError).toBe(false)
    const missed = await call(host.agentCtx, handle, 'edit', {
      file_path: face,
      old_string: 'no such text',
      new_string: 'x',
    })
    expect(missed.isError).toBe(true)
    expect(missed.text).toMatch(/old_string/)
    const written = await call(host.agentCtx, handle, 'write', {
      file_path: 'node_modules/typescript/evil.js',
      content: 'x',
    })
    expect(written.isError).toBe(true)
    expect(written.text).toMatch(/outside your draft directory/)
    expect(fs.existsSync(path.join(REPO_ROOT, 'node_modules', 'typescript', 'evil.js'))).toBe(false)
  }, 300_000)
})

describe('the edit agent’s file tools', () => {
  it('read, write, edit and search inside the draft; a write outside it, or a read or search outside the read roots, is refused', async () => {
    host = await boot(tempHome())
    const { ctx, agentCtx } = host
    await ctx.mmtInstaller.install(checkout(temps), { approve: true })
    const draft = await ctx.mmtDrafts.create(SCOPE)
    const sibling = await ctx.mmtDrafts.create('home')
    const dir = ctx.mmtDrafts.dir(draft.draftId)
    const siblingDir = ctx.mmtDrafts.dir(sibling.draftId)
    const liveDir = ctx.mmtDirectory.get(APP_ID)!.packageDir
    const handle = await ctx.mmtAppAgents.getOrResume(editScope(draft.draftId))
    const ok = async (name: string, args: Record<string, unknown>): Promise<string> => {
      const result = await call(agentCtx, handle, name, args)
      expect(result, `${name} ${JSON.stringify(args)}`).toMatchObject({ isError: false })
      return result.text
    }
    const refused = async (name: string, args: Record<string, unknown>, why: RegExp) => {
      const result = await call(agentCtx, handle, name, args)
      expect(result, `${name} ${JSON.stringify(args)}`).toMatchObject({ isError: true })
      expect(result.text).toMatch(why)
    }
    const NOT_WRITABLE = /outside your draft directory; you may write only there/
    const NOT_READABLE =
      /outside what you may read: your draft directory, the installed apps' sources/

    // --- inside the draft ----------------------------------------------------
    await ok('write', { file_path: 'notes.md', content: 'draft notes\n' })
    await ok('edit', { file_path: 'notes.md', old_string: 'draft', new_string: 'edited' })
    expect(fs.readFileSync(path.join(dir, 'notes.md'), 'utf8')).toBe('edited notes\n')
    expect(await ok('read', { file_path: 'index.ts' })).toContain('defineApp')
    const listed = await ok('glob', { pattern: '**/package.json' })
    expect(listed).toContain('package.json')
    // The draft's `node_modules` is a link to the live app's; the walk does not follow it.
    expect(listed).not.toContain('marker')
    expect(await ok('grep', { pattern: 'defineApp', include: '*.ts' })).toContain('index.ts')

    // --- reads reach the installed apps' sources, writes do not --------------
    const liveIndex = path.join(liveDir, 'index.ts')
    expect(await ok('read', { file_path: liveIndex })).toContain('defineApp')
    expect(await ok('glob', { pattern: '*.ts', path: liveDir })).toContain('schema.ts')
    await refused('write', { file_path: liveIndex, content: 'x' }, NOT_WRITABLE)
    await refused(
      'edit',
      { file_path: liveIndex, old_string: 'defineApp', new_string: 'x' },
      NOT_WRITABLE,
    )
    // …nor through the draft's link to the live app's dependencies.
    await refused('write', { file_path: 'node_modules/marker/evil.js', content: 'x' }, NOT_WRITABLE)
    expect(fs.existsSync(path.join(liveDir, 'node_modules', 'marker', 'evil.js'))).toBe(false)

    // --- another draft, the parent, a temp directory --------------------------
    await refused(
      'write',
      { file_path: `../${sibling.draftId}/index.ts`, content: 'x' },
      NOT_WRITABLE,
    )
    await refused(
      'write',
      { file_path: path.join(siblingDir, 'index.ts'), content: 'x' },
      NOT_WRITABLE,
    )
    await refused('write', { file_path: '../escape.txt', content: 'x' }, NOT_WRITABLE)
    // `workspace-write` alone would allow the platform temp areas; the draft does not.
    const temp = path.join(os.tmpdir(), `mmt-edit-escape-${crypto.randomUUID()}.txt`)
    await refused('write', { file_path: temp, content: 'x' }, NOT_WRITABLE)
    expect(fs.existsSync(temp)).toBe(false)
    expect(fs.existsSync(path.join(siblingDir, 'index.ts'))).toBe(false)
    expect(fs.existsSync(path.join(path.dirname(dir), 'escape.txt'))).toBe(false)

    // --- the home's secrets, and searches rooted outside -----------------------
    const credentials = path.join(host.home, '.credentials.yaml')
    fs.writeFileSync(credentials, 'placeholder: not-a-real-key\n', 'utf8')
    await refused('read', { file_path: credentials }, NOT_READABLE)
    await refused('read', { file_path: '../../.credentials.yaml' }, NOT_READABLE)
    await refused('grep', { pattern: 'placeholder', path: host.home }, NOT_READABLE)
    await refused('glob', { pattern: '*', path: host.home }, NOT_READABLE)
    await refused('glob', { pattern: '*', path: '..' }, NOT_READABLE)

    // A wider sandbox is never granted: nobody answers, and the policy says no.
    ctx.mmtTestLlm.scriptNext([
      {
        toolCalls: [
          {
            name: 'write',
            arguments: JSON.stringify({
              file_path: 'wider.md',
              content: 'x',
              sandbox_permissions: 'danger-full-access',
              justification: 'test',
            }),
          },
        ],
      },
      'ok',
    ])
    await say(handle, 'write wider.md with full access')
    expect(toolResults(handle).at(-1)).toMatchObject({
      isError: true,
      text: expect.stringMatching(/rejected escalating this operation/),
    })
    expect(fs.existsSync(path.join(dir, 'wider.md'))).toBe(false)
  }, 300_000)
})
