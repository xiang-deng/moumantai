import { APP_CAPABILITIES } from '@moumantai/app'
import type { BuiltApp } from './build.ts'
import type { AppSpec } from '@moumantai/app'
import { artifactFileUrl } from './build.ts'

const CAP_SET = new Set<string>(APP_CAPABILITIES)

export interface StagedApp extends BuiltApp {
  spec?: AppSpec
}

export function validateApp(built: BuiltApp): StagedApp {
  for (const cap of built.identity.capabilities) {
    if (!CAP_SET.has(cap)) throw new Error(`validate: unknown capability '${cap}'`)
  }
  return { ...built }
}

export async function loadSpec(artifactPath: string): Promise<AppSpec> {
  const mod = (await import(artifactFileUrl(artifactPath))) as { default?: AppSpec }
  const spec = mod.default
  if (!spec || !Array.isArray(spec.tools) || !Array.isArray(spec.faces)) {
    throw new Error(`artifact ${artifactPath} did not export defineApp() result`)
  }
  for (const tool of spec.tools) {
    if (tool.name.startsWith('view_')) {
      throw new Error(`reserved tool prefix view_: ${tool.name}`)
    }
    // `defineTool` refuses this name too, and earlier, but a tool is only an
    // object with the right fields — an artifact can put one in `tools` without
    // ever calling `defineTool`. This is the check the host cannot be talked
    // out of. Without it the app installs cleanly and then throws
    // `already registered in this scope` inside `setup()`, which kills that
    // app's chat permanently rather than refusing the install.
    if (tool.name === 'update_context') {
      throw new Error(
        `reserved tool name update_context: ${tool.name} — the framework registers it on every ` +
          'agent; rename this tool',
      )
    }
  }
  return spec
}
