/**
 * `@moumantai/runtime/app` — the plugin module every installed app's row
 * points at. Named exports only: the loader unwraps `module.default ?? module`,
 * so a default export here would shadow the row plugin.
 */
export { name, inject, Config, apply } from './row.ts'
export { AppRowConfig, appRowId } from './config.ts'
export { default as AppDataPlane } from './data-plane.ts'
export { installedSdkVersion, sdkRangeAdmits } from './sdk-range.ts'
