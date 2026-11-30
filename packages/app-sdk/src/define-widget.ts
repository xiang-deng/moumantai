import type { ComponentDef, SizeClass } from '@moumantai/protocol/generated/moumantai/v1'
import { idRefsOf } from './face-validation.ts'

export interface WidgetScope {
  id(local: string): string
}

type WidgetParamType = 'string' | 'number' | 'boolean' | 'pathRef'

interface WidgetParamSpec {
  type: WidgetParamType
  required?: boolean
}

export interface WidgetSpec<P> {
  id: string
  params?: { [K in keyof P]: WidgetParamSpec }
  build: (scope: WidgetScope, params: P, sizeClass?: SizeClass) => ComponentDef[]
}

export type Widget<P> = (instanceId: string, params: P, sizeClass?: SizeClass) => ComponentDef[]

const INSTANCE_ID_RE = /^[A-Za-z][A-Za-z0-9_]*$/

export function defineWidget<P>(spec: WidgetSpec<P>): Widget<P> {
  if (!spec.id) throw new Error('defineWidget: id is required')
  if (typeof spec.build !== 'function') throw new Error('defineWidget: build is required')
  return function widget(instanceId: string, params: P, sizeClass?: SizeClass): ComponentDef[] {
    if (!INSTANCE_ID_RE.test(instanceId) || instanceId.includes('__')) {
      throw new Error(`defineWidget: invalid instanceId '${instanceId}'`)
    }
    const scope: WidgetScope = { id: (local) => `${instanceId}__${local}` }
    const expansion = spec.build(scope, params, sizeClass)
    const declared = new Set(expansion.map((d) => d.id).filter(Boolean) as string[])
    for (const def of expansion) {
      for (const ref of idRefsOf(def)) {
        if (!declared.has(ref)) {
          throw new Error(`defineWidget: widget '${spec.id}' references unknown id '${ref}'`)
        }
      }
    }
    return Object.freeze(expansion) as ComponentDef[]
  }
}
