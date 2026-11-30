import { defineFace } from '@moumantai/app'
import type { FaceDefinition } from '@moumantai/app'
import {
  column,
  invokeTool,
  list,
  listItem,
  pathRef,
  scaffold,
  text,
  topBar,
} from '@moumantai/app/ui'

/** One installed app as the launcher renders it. */
export interface LauncherEntry {
  appId: string
  label: string
  description: string
  /** Material Symbols name. */
  icon: string
  color: string
}

/**
 * Home's launcher face.
 *
 * Unlike a mini app's faces this one is not authored in an artifact — it is
 * built in-process against the live directory, which is why it takes a reader
 * instead of touching a database. `moumantai/catalog/changed` re-resolves it,
 * so a freshly installed app appears without recreating Home.
 */
export function createLauncherFace(listApps: () => LauncherEntry[]): FaceDefinition {
  return defineFace({
    id: 'main',
    label: 'Home',
    position: 0,
    viewToolDescription: 'Show the Moumantai launcher: every installed app the user can open.',
    components: [
      scaffold('root', { body: 'content', top_bar: 'top' }),
      topBar('top', 'Moumantai'),
      column('content', ['hint', 'apps'], { spacing: 12, padding: 16 }),
      text('hint', pathRef('/hint'), { typography: 'bodyMedium' }),
      list('apps', '/apps', 'app_row'),
      listItem('app_row', pathRef('$.label'), {
        supporting: pathRef('$.description'),
        leading_icon: pathRef('$.icon'),
        action: invokeTool('navigate', { app_id: pathRef('$.appId') }),
      }),
    ],
    resolve: () => {
      const apps = listApps()
      return {
        apps,
        hint: apps.length
          ? 'Pick an app, or just type what you want.'
          : 'No apps installed yet — `moumantai app install <path>` adds one.',
      }
    },
  })
}
