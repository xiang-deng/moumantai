import { Context, Service } from '@deepseek-ai/cordis'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import { controlDomain } from './domains/index.ts'

export type ControlDomainHandle = Domain<typeof controlDomain>

declare module '@deepseek-ai/cordis' {
  interface Context {
    mmtControlStore: ControlStore
  }
}

export const name = 'mmt-control-store'
export const inject = ['storageDomain']

/** Sole owner of `controlDomain`. Async `apply` so injectors see an open handle. */
export class ControlStore extends Service {
  constructor(
    ctx: Context,
    readonly domain: ControlDomainHandle,
  ) {
    super(ctx, 'mmtControlStore')
  }
}

export async function apply(ctx: Context) {
  const domain = await ctx.storageDomain.open(controlDomain)
  new ControlStore(ctx, domain)
  // Awaited: `void domain.close()` let the fiber report unloaded while the
  // JSON backend still had the file open, and the next thing a caller does
  // after a dispose is often replace that file (P10: a leaked handle is a hard
  // EBUSY on Windows, never a transient one).
  return async () => {
    await domain.close()
  }
}
