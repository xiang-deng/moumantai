export interface RenderParent {
  kind: string | null
  slotIndex: number
  slotName: string | null
}

export const ROOT_PARENT: RenderParent = { kind: null, slotIndex: 0, slotName: null }

/**
 * A Column that is the immediate child of `Scaffold.body` auto-centers
 * horizontally when no explicit `horizontalAlignment` is set (shared rule
 * across Android, Wear OS, PWA, and DSH Companion).
 */
export function isBodyTopColumn(parent: RenderParent): boolean {
  return parent.kind === 'Scaffold' && parent.slotName === 'body'
}
