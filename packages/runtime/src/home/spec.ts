import { z } from 'zod'
import { defineApp, defineTool } from '@moumantai/app'
import type { AppSpec } from '@moumantai/app'
import { createLauncherFace, type LauncherEntry } from './faces/launcher.ts'

export type { LauncherEntry }

export interface HomeSpecOptions {
  /** Live view of the installed catalog; read on every face resolve. */
  listApps: () => LauncherEntry[]
  /**
   * Ask the shell to switch `deviceId` to `appId`. The mini-app plane cannot
   * name the device server, so Home's plugin turns this into a
   * `moumantai/navigate/requested` event and the shell answers it.
   */
  navigate: (deviceId: string, appId: string) => void
}

/**
 * Home's app spec.
 *
 * Home is an app in every way that matters — it has faces, tools and an agent
 * — but it has no artifact and no database, so it is built here rather than
 * imported. `db` is genuinely `undefined`, not a cast: nothing in this spec
 * reads one.
 *
 * Only the tools the mini-app plane can implement live here. `talk_to_app`
 * belongs to the agent plane (delegation is an agent-world concern) and is
 * registered on Home's agent by `@moumantai/dsh`'s binding, not by this spec.
 */
export function createHomeSpec(options: HomeSpecOptions): AppSpec {
  const listApps = defineTool({
    name: 'list_apps',
    description: 'List all available apps the user can interact with',
    input: z.object({}),
    invocation: { model: true, ui: 'forbidden' },
    execute: async () => ({ result: options.listApps() }),
  })

  const navigate = defineTool({
    name: 'navigate',
    description: 'Switch the user to a specific app',
    input: z.object({ app_id: z.string() }),
    invocation: { model: true, ui: 'direct' },
    execute: async (ctx, args) => {
      if (!ctx.originDeviceId) {
        return { result: null, error: 'navigate needs an originating device' }
      }
      options.navigate(ctx.originDeviceId, args.app_id)
      return { result: { navigated: true, appId: args.app_id } }
    },
  })

  return defineApp({
    tools: [listApps, navigate],
    faces: [createLauncherFace(options.listApps)],
    skill:
      'You are the home assistant. Route domain-specific requests to the appropriate app using talk_to_app. For general questions, respond directly.',
  })
}
