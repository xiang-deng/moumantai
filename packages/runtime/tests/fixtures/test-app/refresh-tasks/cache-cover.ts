import { defineRefreshTask } from '@moumantai/app'
import { notes } from '../schema.ts'

/**
 * The whole `RefreshContext` in one task.
 *
 * A background worker in v1 could fetch upstream, cache what it found, write
 * rows and record what it learned for the model; this task does all four so a
 * regression in any of them fails a test rather than an app.
 *
 * `warmup: false` on purpose: most framework tests mount this fixture, and none
 * of them should acquire a background writer for free. A test that wants this
 * run invokes it (`ctx.mmtRefresh.scheduler('test-app').invoke('cache-cover')`).
 */
export default defineRefreshTask({
  id: 'cache-cover',
  every: '1h',
  mountedOnly: true,
  warmup: false,
  run: async (ctx) => {
    if (ctx.signal.aborted) return
    const url = String(ctx.settings['coverUrl'] ?? 'https://example.invalid/cover.png')
    // Absent, not denying. The fixture's manifest asks for no capabilities, so
    // the installed app refreshes with no local cover; a test that mounts the
    // row with `grants: ['http', 'assets']` gets the cached path instead.
    const cover = ctx.cacheAsset === undefined ? null : await ctx.cacheAsset(url)
    ctx.db
      .insert(notes)
      .values({ content: cover ?? 'no assets grant', category: 'cover' })
      .returning()
      .all()
    await ctx.setContext('cover', cover)
    return { nextRun: '30s' }
  },
})
