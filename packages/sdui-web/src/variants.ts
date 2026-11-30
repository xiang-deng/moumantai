import type React from 'react'
import { BodyKind } from '@moumantai/protocol/generated/moumantai/v1'
import type { VariantSpec } from '@moumantai/protocol/design-system'

/** Treatment -> CSS class suffix. Stable identifier `<kind>-<accent>`. */
export function treatmentClass(treatment: VariantSpec): string {
  return `${treatment.kind}-${treatment.accent}`
}

/**
 * Body container class name from `Scaffold.bodyKind`.
 * LIST (default): vertically scrollable; CANVAS: bounded, centered, no scroll.
 */
export function scaffoldBodyClass(bodyKind: BodyKind | undefined): string {
  return bodyKind === BodyKind.CANVAS
    ? 'moumantai-scaffold-body moumantai-scaffold-body--canvas'
    : 'moumantai-scaffold-body'
}

/** Map a catalog Image fit kind to CSS `object-fit`. */
export function fitKindToObjectFit(kind: string): React.CSSProperties['objectFit'] {
  switch (kind) {
    case 'crop':
    case 'fillHeight':
    case 'fillWidth':
      return 'cover'
    case 'fill':
      return 'fill'
    case 'none':
      return 'none'
    case 'contain':
    default:
      return 'contain'
  }
}
