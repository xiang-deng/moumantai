import type { Context } from '@deepseek-ai/cordis'
import type { EntryOptions } from '@deepseek-ai/cordis-plugin-loader'
import type { AgentPresetRegistry } from '@deepseek-ai/dsh-agent-preset-registry'
import { presetIdFor, presetRows } from '../presets/index.ts'
import { AppRowConfig } from './config.ts'
import AppDataPlane from './data-plane.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    mmtAgentPresets?: AgentPresetRegistry
  }
}

/**
 * One installed app = one row in `profiles/<p>/moumantai/apps.cordis.yml`.
 *
 * `apply` is pure registration: it tells the directory the app exists and
 * tells the activator how to bring it up, and it does NOT import the artifact.
 * That is the whole reason boot stays O(catalog): a hundred installed apps are
 * a hundred cheap rows, and the first `lease()` is what pays for the code.
 *
 * A config change (a new artifact hash from the installer) reaches Cordis as
 * `fiber.update()` → `restart()`, whose observed order is
 * `CHILD-DISPOSE(old)` → `apply` → `CHILD-ACTIVATE(new)` with no overlap
 * (P11). Nothing here needs to sequence that by hand.
 */
export const name = 'mmt-app'
export const inject = ['mmtDirectory', 'mmtActivator']
export const Config = AppRowConfig

export async function apply(ctx: Context, config: AppRowConfig): Promise<void> {
  // Identity only. The directory never imports the artifact either — it gates
  // the `sdk` range and publishes the catalog change.
  ctx.effect(
    () => ctx.mmtDirectory.registerRow(config),
    `mmtDirectory.registerRow(${config.appId})`,
  )

  ctx.effect(
    () =>
      ctx.mmtActivator.registerRow(config.appId, {
        config,
        // The activator calls this on the first lease. Mounting from the ROW's
        // context is what makes the data plane a child of the row, so a row
        // restart tears the generation down before `apply` runs again.
        mount: () => ctx.plugin(AppDataPlane, config),
      }),
    `mmtActivator.registerRow(${config.appId})`,
  )

  // Register the app's declarative agent preset directly with the registry
  // when mounted in a full host. Retired revisions are reclaimed by
  // `dsh-agent-preset-registry` once the last agent releases them. Draft
  // preview instances share no preset of their own (`mmt-edit` serves them).
  if (config.instance === undefined) {
    const presetFiber = ctx.inject(['mmtAgentPresets'], async (presetCtx) => {
      const registry = presetCtx.mmtAgentPresets
      if (registry === undefined) return
      await presetCtx.effect(
        async () =>
          await registry.register({
            id: presetIdFor(config.appId),
            name: config.displayName,
            description: config.description,
            plugins: presetRows(config.grants) as unknown as EntryOptions[],
          }),
        `mmtAgentPresets.register(${config.appId})`,
      )
    })
    // When `mmtAgentPresets` is already mounted (every real host), await preset
    // activation before `apply` returns so an immediate `getOrResume` after
    // install/approve never races registration. When absent (state === 0,
    // PENDING — e.g. bare runtime unit tests), do not block row activation.
    if (presetFiber.state !== 0) {
      await presetFiber
    }
  }
}
