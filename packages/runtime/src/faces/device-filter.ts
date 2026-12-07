/**
 * Per-device component filtering.
 *
 * A face resolves ONCE per (app, face, params). What differs per connection is
 * the size-class VARIANT and which component types the device can render at
 * all — e.g. an AR glasses HUD (monochrome waveguide + temple touchpad) renders
 * glanceable layout/list/action components but drops raster images and heavy
 * keyboard/picker inputs. The shell applies this at fan-out, per connection.
 *
 * The table is small, changes only when a component is added, and the drop
 * below is fail-closed: a component type absent from the table is not sent.
 */
import { DeviceClass } from '@moumantai/protocol/generated/moumantai/v1'
import type { ComponentDef } from '@moumantai/protocol/generated/moumantai/v1'

/**
 * `ComponentDef.component.case` (the oneof discriminator) → the PascalCase
 * wire type name the support table is keyed by.
 */
const CASE_TO_TYPE: Record<string, string> = {
  text: 'Text',
  icon: 'Icon',
  image: 'Image',
  divider: 'Divider',
  column: 'Column',
  row: 'Row',
  card: 'Card',
  box: 'Box',
  scaffold: 'Scaffold',
  topBar: 'TopBar',
  button: 'Button',
  chip: 'Chip',
  fab: 'Fab',
  textField: 'TextField',
  checkBox: 'CheckBox',
  switchToggle: 'Switch',
  slider: 'Slider',
  tabs: 'Tabs',
  select: 'Select',
  dateTimeInput: 'DateTimeInput',
  list: 'List',
  listItem: 'ListItem',
  progressRing: 'ProgressRing',
  progressBar: 'ProgressBar',
  modal: 'Modal',
}

const PHONE_WATCH_IOT = [DeviceClass.PHONE, DeviceClass.WATCH, DeviceClass.IOT_SMALL] as const
const PANEL = [...PHONE_WATCH_IOT, DeviceClass.HMI_PANEL] as const
const EVERY = [...PANEL, DeviceClass.GLASS] as const

/** Wire component type → the device classes that can render it. */
export const COMPONENT_SUPPORT: Readonly<Record<string, readonly DeviceClass[]>> = {
  // Glanceable HUD + temple-navigable components supported on every surface
  // including AR glasses (monochrome waveguide + DPAD/tap).
  Text: EVERY,
  Icon: EVERY,
  Column: EVERY,
  Row: EVERY,
  Card: EVERY,
  Box: EVERY,
  Divider: EVERY,
  Scaffold: EVERY,
  TopBar: EVERY,
  Button: EVERY,
  Chip: EVERY,
  CheckBox: EVERY,
  Switch: EVERY,
  Tabs: EVERY,
  List: EVERY,
  ListItem: EVERY,
  ProgressRing: EVERY,
  ProgressBar: EVERY,
  // Raster images & overlay/touch pickers excluded from monochrome HUD glasses.
  Image: PHONE_WATCH_IOT,
  Fab: PHONE_WATCH_IOT,
  DateTimeInput: PHONE_WATCH_IOT,
  Modal: PHONE_WATCH_IOT,
  // Free-form keyboard / drag / dropdown inputs: voice replaces them on glasses.
  TextField: PANEL,
  Slider: PANEL,
  Select: PANEL,
}

const SUPPORT_BY_DEVICE: Map<DeviceClass, Set<string>> = (() => {
  const map = new Map<DeviceClass, Set<string>>()
  for (const [type, devices] of Object.entries(COMPONENT_SUPPORT)) {
    for (const device of devices) {
      let set = map.get(device)
      if (!set) {
        set = new Set<string>()
        map.set(device, set)
      }
      set.add(type)
    }
  }
  return map
})()

/** The wire type name of a component, or `undefined` for an empty wrapper. */
export function componentTypeOf(def: ComponentDef): string | undefined {
  const caseName = def.component?.case
  return caseName ? CASE_TO_TYPE[caseName] : undefined
}

/**
 * Drop every component the device class cannot render. An unknown device
 * class renders nothing — a client that never said what it is gets no UI
 * rather than UI it will fail to parse.
 */
export function filterComponentsForDevice(
  components: readonly ComponentDef[],
  deviceClass: DeviceClass,
): ComponentDef[] {
  const supported = SUPPORT_BY_DEVICE.get(deviceClass)
  if (!supported) return []
  return components.filter((c) => {
    const type = componentTypeOf(c)
    return type !== undefined && supported.has(type)
  })
}
