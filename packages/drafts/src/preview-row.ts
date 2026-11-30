/**
 * A draft preview as one more activator row, keyed on its instance.
 *
 * `@moumantai/runtime/app` minus `mmtDirectory.registerRow`: the preview never
 * reaches the catalog, Home's directory or delegation — it exists only for the
 * connections that opted in to it. Like that row, `apply` imports nothing; the
 * data plane is mounted by the activator on the first lease.
 *
 * @module @moumantai/drafts/preview-row
 */
import type { Context } from '@deepseek-ai/cordis'
import { AppDataPlane, AppRowConfig } from '@moumantai/runtime'

export const name = 'mmt-draft-preview'
export const inject = ['mmtActivator']
/** An app row config that names its instance. */
export const Config = AppRowConfig.required({ instance: true })
export type PreviewConfig = AppRowConfig & { instance: string }

export function apply(ctx: Context, config: PreviewConfig): void {
  ctx.effect(
    () =>
      ctx.mmtActivator.registerRow(config.instance, {
        config,
        mount: () => ctx.plugin(AppDataPlane, config),
      }),
    `mmtActivator.registerRow(${config.instance})`,
  )
}
