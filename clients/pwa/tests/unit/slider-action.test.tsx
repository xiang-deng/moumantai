import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, fireEvent } from '@testing-library/react'
import { create } from '@bufbuild/protobuf'
import {
  ComponentDefSchema,
  type AppInfo,
  type ComponentDef,
  type FaceInfo,
} from '@moumantai/protocol/generated/moumantai/v1'
import { RenderNode } from '../../src/renderer/RenderNode'
import { useAppStore } from '../../src/renderer/stores/app-store'

/**
 * A slider wired to an `action` must reach the server.
 *
 * `SliderRenderer` used to read `value`, `min`, `max`, `step` and `label` and
 * nothing else: dragging wrote the new value into surface data and the tap
 * never left the device. It did not even destructure `dispatch` from its
 * props, so an app author wiring `action` to a slider got silence — while the
 * ESP32 panel wired the same field to `LV_EVENT_VALUE_CHANGED` and Android
 * dispatched on `onValueChangeFinished`.
 *
 * The renderer-coverage gate could not see it: `input.tsx` also defines
 * `TabsRenderer`, whose own `def.action` read satisfied a file-scoped check.
 * Scoping that gate to the function body is what surfaced this.
 *
 * Commit is on RELEASE, not on every change — a drag crosses every
 * intermediate value, and dispatching each would fire one tool call per pixel.
 */
function mountFace(def: ComponentDef): void {
  useAppStore.getState().setAppList([
    {
      $typeName: 'moumantai.v1.AppInfo',
      appId: 'probe',
      label: 'Probe',
      icon: 'apps',
      position: 0,
      themeSeed: '',
    } as AppInfo,
  ])
  useAppStore.getState().setFaceList('probe', [
    {
      $typeName: 'moumantai.v1.FaceInfo',
      faceId: 'face',
      label: 'Face',
      position: 0,
    } as FaceInfo,
  ])
  useAppStore.getState().updateFace('probe', 'face', [def], {})
}

function sliderDef(withAction: boolean): ComponentDef {
  return create(ComponentDefSchema, {
    id: 'vol',
    component: {
      case: 'slider',
      value: {
        min: 0,
        max: 10,
        step: 1,
        ...(withAction ? { action: { tool: 'set_volume' } } : {}),
      },
    },
  } as never)
}

describe('SliderRenderer dispatches its action', () => {
  beforeEach(() => useAppStore.getState().reset())

  it('dispatches on release when the component carries an action', () => {
    const dispatch = vi.fn()
    mountFace(sliderDef(true))
    const { container } = render(
      <RenderNode componentId="vol" surfaceId="probe:face" dispatch={dispatch} />,
    )
    const input = container.querySelector('input[type="range"]')
    expect(input, 'slider rendered no range input').not.toBeNull()

    fireEvent.pointerUp(input!)

    expect(dispatch).toHaveBeenCalledTimes(1)
    // First argument is the Action itself; the tool is what reaches the host.
    expect(dispatch.mock.calls[0]?.[0]).toMatchObject({ tool: 'set_volume' })
    // Third argument is the component id — the tap identity since Round 2.
    expect(dispatch.mock.calls[0]?.[2]).toBe('vol')
  })

  it('does not dispatch while the value is still changing', () => {
    const dispatch = vi.fn()
    mountFace(sliderDef(true))
    const { container } = render(
      <RenderNode componentId="vol" surfaceId="probe:face" dispatch={dispatch} />,
    )
    const input = container.querySelector('input[type="range"]')!

    fireEvent.change(input, { target: { value: '7' } })

    expect(dispatch).not.toHaveBeenCalled()
  })

  it('stays silent on release when the component carries no action', () => {
    const dispatch = vi.fn()
    mountFace(sliderDef(false))
    const { container } = render(
      <RenderNode componentId="vol" surfaceId="probe:face" dispatch={dispatch} />,
    )
    fireEvent.pointerUp(container.querySelector('input[type="range"]')!)

    expect(dispatch).not.toHaveBeenCalled()
  })
})
