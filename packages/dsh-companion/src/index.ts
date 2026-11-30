/**
 * Host face of `@moumantai/dsh-companion`: registers the Cordis entry so
 * `@deepseek-ai/dsh-client-modules` discovers `dsh.client` and serves the
 * browser UI bundle (`./client`) into DSH Desktop and DSH Web.
 */
import type { Context } from '@deepseek-ai/cordis'

export const name = 'mmt-companion-ui'

export function apply(ctx: Context): void {
  ctx.logger.debug('moumantai companion UI entry active')
}
