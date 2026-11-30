import type { StagedApp } from './validate.ts'

/** Identity freeze after validate. Spec stays unloaded until activation. */
export function stageApp(staged: StagedApp): StagedApp {
  return Object.freeze({ ...staged })
}
