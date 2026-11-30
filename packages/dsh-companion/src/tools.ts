/**
 * `mmt-companion-tools` — registers Moumantai authoring tools on DSH's root
 * `ctx.tools` registry so DSH Desktop / Web coding sessions can inspect, link,
 * hot-reload, and validate mini-apps directly against the live runtime.
 */
import path from 'node:path'
import { toJson } from '@bufbuild/protobuf'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { ComponentDefSchema, SizeClass } from '@moumantai/protocol/generated/moumantai/v1'
import type {} from '@moumantai/runtime'

export const name = 'mmt-companion-tools'
export const inject = ['tools', 'mmtDirectory', 'mmtInstaller', 'mmtActivator', 'mmtFaces']

const JSON_OBJECT_SCHEMA = { type: 'object' as const, additionalProperties: true }

function renderJson(_args: unknown, value: JsonValue): [{ type: 'text'; text: string }] {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
}

function asArgs(args: unknown): Record<string, unknown> {
  return typeof args === 'object' && args !== null && !Array.isArray(args)
    ? (args as Record<string, unknown>)
    : {}
}

function requireArgString(args: Record<string, unknown>, key: string): string {
  const val = args[key]
  if (typeof val !== 'string' || val.trim() === '') {
    throw new Error(`Missing required string argument "${key}"`)
  }
  return val.trim()
}

export function apply(ctx: Context): void {
  const listAppsTool: ToolDefinition = {
    name: 'moumantai_list_apps',
    description:
      'List all installed Moumantai mini-apps, their status (active/staged/needs-setup), capabilities, source directory, and registered faces.',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    output: {
      schema: JSON_OBJECT_SCHEMA,
      render: renderJson,
    },
    async execute() {
      const installs = ctx.mmtDirectory.list()
      const apps = await Promise.all(
        installs.map(async (install) => {
          const readiness = await ctx.mmtDirectory.readiness(install.appId)
          const faces = ctx.mmtFaces.list(install.appId).map((f) => ({
            id: f.id,
            label: f.label,
            position: f.position,
          }))
          return {
            appId: install.appId,
            displayName: install.displayName,
            description: install.description,
            state: install.state,
            readiness: readiness.state,
            missingSecrets: readiness.missing,
            requestedCapabilities: install.requestedCapabilities,
            grantedCapabilities: ctx.mmtDirectory.grants(install.appId),
            sourceKind: install.sourceKind,
            packageDir: install.packageDir ?? null,
            warm: ctx.mmtActivator.peek(install.appId) !== undefined,
            faces,
          }
        }),
      )
      return { apps }
    },
  }

  const linkAppTool: ToolDefinition = {
    name: 'moumantai_link_app',
    description:
      'Build, migrate, and link (or hot-update) a local Moumantai mini-app directory into the live runtime so it immediately renders on Desktop, PWA, Android Phone, Wear OS Watch, and ESP32.',
    parameters: {
      type: 'object',
      properties: {
        dir: {
          type: 'string',
          description: 'Absolute path to the mini-app package directory containing package.json.',
        },
        approve: {
          type: 'boolean',
          description: 'Set true only if the user explicitly approved the requested capabilities.',
        },
      },
      required: ['dir'],
      additionalProperties: false,
    },
    output: {
      schema: JSON_OBJECT_SCHEMA,
      render: renderJson,
    },
    async execute(rawArgs) {
      const args = asArgs(rawArgs)
      const absDir = path.resolve(requireArgString(args, 'dir'))
      const approve = typeof args['approve'] === 'boolean' ? args['approve'] : undefined
      const installed = await ctx.mmtInstaller.install(
        absDir,
        approve === undefined ? {} : { approve },
      )
      const readiness = await ctx.mmtDirectory.readiness(installed.appId)
      return {
        appId: installed.appId,
        displayName: installed.displayName,
        state: installed.state,
        readiness: readiness.state,
        requestedCapabilities: installed.requestedCapabilities,
        grantedCapabilities: ctx.mmtDirectory.grants(installed.appId),
        warnings: installed.warnings,
      }
    },
  }

  const approveAppTool: ToolDefinition = {
    name: 'moumantai_approve_app',
    description:
      'Approve requested capabilities on a staged Moumantai mini-app after the user confirms they trust its requested capabilities.',
    parameters: {
      type: 'object',
      properties: {
        appId: {
          type: 'string',
          description: 'The mini-app id to approve.',
        },
      },
      required: ['appId'],
      additionalProperties: false,
    },
    output: {
      schema: JSON_OBJECT_SCHEMA,
      render: renderJson,
    },
    async execute(rawArgs) {
      const args = asArgs(rawArgs)
      const appId = requireArgString(args, 'appId')
      const granted = await ctx.mmtInstaller.approve(appId)
      const rec = ctx.mmtDirectory.get(appId)
      const readiness = await ctx.mmtDirectory.readiness(appId)
      return {
        appId,
        state: rec?.state ?? 'active',
        readiness: readiness.state,
        grantedCapabilities: granted,
      }
    },
  }

  const inspectFaceTool: ToolDefinition = {
    name: 'moumantai_inspect_face',
    description:
      'Resolve a Moumantai mini-app face for both expanded (Desktop/Phone) and compact (Watch) viewports to verify data resolution and component trees.',
    parameters: {
      type: 'object',
      properties: {
        appId: {
          type: 'string',
          description: 'The installed mini-app id.',
        },
        faceId: {
          type: 'string',
          description: 'Optional face id; defaults to the primary (position 0) face.',
        },
      },
      required: ['appId'],
      additionalProperties: false,
    },
    output: {
      schema: JSON_OBJECT_SCHEMA,
      render: renderJson,
    },
    async execute(rawArgs) {
      const args = asArgs(rawArgs)
      const appId = requireArgString(args, 'appId')
      const faceId =
        typeof args['faceId'] === 'string' && args['faceId'].trim() !== ''
          ? args['faceId'].trim()
          : undefined
      const lease = await ctx.mmtActivator.lease(appId, 'view')
      try {
        const faces = lease.app.faceRegistry.list()
        if (faces.length === 0) {
          return { appId, faces: [], error: 'App declares no faces.' }
        }
        const target = faceId
          ? faces.find((f) => f.id === faceId)
          : [...faces].sort((a, b) => a.position - b.position)[0]
        if (!target) {
          return {
            appId,
            faces: faces.map((f) => ({ id: f.id, label: f.label, position: f.position })),
            error: `Face "${faceId}" not found.`,
          }
        }
        const resolved = await ctx.mmtFaces.resolved(appId, target.id)
        const expanded = ctx.mmtFaces.componentsFor(appId, target.id, SizeClass.EXPANDED)
        const compact = ctx.mmtFaces.componentsFor(appId, target.id, SizeClass.COMPACT)
        const errors: string[] = []
        if (target.resolve.constructor?.name === 'AsyncFunction') {
          errors.push(
            `face "${target.id}" resolve() is async — defineFace({ resolve }) MUST be synchronous (remove the async keyword) so data does not sanitize to {}`,
          )
        }
        for (const [slot, list] of [
          ['expanded', expanded],
          ['compact', compact],
        ] as const) {
          for (const c of list) {
            try {
              toJson(ComponentDefSchema, c, { enumAsInteger: false })
            } catch (err) {
              errors.push(
                `${slot} component "${c.id}": ${err instanceof Error ? err.message : String(err)}`,
              )
            }
          }
        }
        return {
          ok: errors.length === 0,
          appId,
          faceId: target.id,
          label: target.label,
          faces: faces.map((f) => ({ id: f.id, label: f.label, position: f.position })),
          expandedComponentCount: expanded.length,
          compactComponentCount: compact.length,
          data: resolved?.data ?? {},
          ...(errors.length > 0 ? { errors } : {}),
        }
      } finally {
        lease.release()
      }
    },
  }

  ctx.effect(() => {
    const disposers = [
      ctx.tools.register(listAppsTool),
      ctx.tools.register(linkAppTool),
      ctx.tools.register(approveAppTool),
      ctx.tools.register(inspectFaceTool),
    ]
    return () => {
      for (const dispose of disposers) dispose()
    }
  }, 'mmt-companion:tools')
}
