/**
 * Browser face of `@moumantai/dsh-companion` (loaded dynamically by DSH Desktop
 * and DSH Web via `@deepseek-ai/dsh-client-modules`).
 *
 * Contributes:
 *   1. Left Sidebar entry (`sidebar.panellist`) + Main Panel (`main[key='moumantai']`):
 *      the Moumantai Mini-Apps Hub (live apps, devices/pairing, catalog).
 *   2. Right Sidebar dockable tab (`ctx.sidebarRightTabs` + `sidebar.right.pane.tab`):
 *      live interactive Phone (`EXPANDED`) + Round Watch (`COMPACT`) simulator.
 *   3. Plugins page bundle config (`plugins.bundle.config[key='@moumantai/dsh-companion']`).
 */
import React from 'react'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { SidebarPanelIconOwnerProps } from '@deepseek-ai/dsh-client-ui-sidebar/client'
import { CompanionClient } from './client/api.ts'
import { BundleConfigView } from './client/BundleConfig.tsx'
import { MiniAppsPage } from './client/MiniAppsPage.tsx'
import { SimulatorTab } from './client/SimulatorTab.tsx'

const PANEL_ID = 'moumantai' as MainPanelId
const PREVIEW_TAB_ID = '@moumantai/dsh-companion/preview'
const PREVIEW_TAB_KIND = 'moumantaiPreview'
const BUNDLE_PACKAGE_NAME = '@moumantai/dsh-companion'

function MoumantaiPanelIcon({ size, active }: SidebarPanelIconOwnerProps): React.ReactElement {
  const s = size || 18
  return (
    <svg width={s} height={s} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect
        x="3"
        y="3"
        width="8"
        height="8"
        rx="2"
        fill={active ? '#2563EB' : 'currentColor'}
        fillOpacity={active ? 1 : 0.78}
      />
      <rect
        x="13"
        y="3"
        width="8"
        height="8"
        rx="4"
        fill={active ? '#10B981' : 'currentColor'}
        fillOpacity={active ? 1 : 0.55}
      />
      <rect
        x="3"
        y="13"
        width="8"
        height="8"
        rx="2"
        fill={active ? '#F59E0B' : 'currentColor'}
        fillOpacity={active ? 1 : 0.55}
      />
      <rect
        x="13"
        y="13"
        width="8"
        height="8"
        rx="2"
        fill={active ? '#6366F1' : 'currentColor'}
        fillOpacity={active ? 1 : 0.78}
      />
    </svg>
  )
}

export const inject = [
  'connection',
  'slots',
  'layout',
  'uiWorkspace',
  'sidebarRightTabs',
  'sidebarRight',
]

export function apply(ctx: ClientContext): void {
  const { connection } = ctx as ClientContext & { connection: ConnectionHandle }
  const client = new CompanionClient(connection.rpc)
  ctx.effect(
    () => () => {
      client.dispose()
    },
    'moumantai:client-dispose',
  )

  // 1. Register Right Sidebar Phone/Watch live simulator tab type.
  ctx.effect(
    () =>
      ctx.sidebarRightTabs.register({
        id: PREVIEW_TAB_ID,
        kind: PREVIEW_TAB_KIND,
        priority: 'extension',
        title: () => 'Moumantai Preview',
        guide: [
          {
            id: 'moumantai-preview',
            order: 40,
            title: () => 'Moumantai Preview',
            description: () => 'Live Phone & Wear OS simulator for installed mini-apps',
          },
        ],
      }),
    'moumantai:preview-tab-type',
  )

  ctx.effect(
    () =>
      ctx.slots.inject('sidebar.right.pane.tab', () =>
        ctx.slots.register(
          {
            name: 'sidebar.right.pane.tab',
            key: PREVIEW_TAB_ID,
            inject: () => ({ client }),
          },
          SimulatorTab,
        ),
      ),
    'moumantai:preview-tab-body',
  )

  // 2. Register Left Sidebar entry + Main Panel ("Mini-Apps").
  ctx.effect(
    () =>
      ctx.slots.inject('main', () =>
        ctx.slots.register(
          {
            name: 'main',
            key: PANEL_ID,
            inject: () => ({
              client,
              onCreateMiniApp: () => {
                ctx.layout.selectPanel('conversation' as MainPanelId)
                ctx.uiWorkspace.startSession(undefined, {
                  prompt:
                    'Use the build-moumantai-app skill to create a new Moumantai mini-app for my phone and watch: ',
                  whenDraftExists: 'append',
                })
              },
              onEditMiniApp: (appId: string, packageDir?: string) => {
                ctx.layout.selectPanel('conversation' as MainPanelId)
                const locationHint = packageDir ? ` (located at ${packageDir})` : ''
                ctx.uiWorkspace.startSession(undefined, {
                  prompt: `Use the build-moumantai-app skill to revise the "${appId}" Moumantai mini-app${locationHint} and live-reload it with moumantai_link_app: `,
                  whenDraftExists: 'append',
                })
              },
              onOpenSimulator: () => {
                ctx.layout.selectPanel('conversation' as MainPanelId)
                const openPreviewTab = (): boolean => {
                  try {
                    if (ctx.sidebarRight.mounted.getSnapshot() === undefined) return false
                    ctx.sidebarRight.openTab(PREVIEW_TAB_KIND)
                    return true
                  } catch {
                    return false
                  }
                }
                if (openPreviewTab()) return

                // No session surface is mounted yet (e.g. fresh workspace): start
                // a blank session so the right sidebar mounts, then dock the tab.
                ctx.uiWorkspace.startSession()
                let settled = false
                const unsubscribe = ctx.sidebarRight.mounted.subscribe(() => {
                  if (settled) return
                  if (ctx.sidebarRight.mounted.getSnapshot() !== undefined) {
                    settled = true
                    unsubscribe()
                    setTimeout(() => {
                      openPreviewTab()
                    }, 0)
                  }
                })
                setTimeout(() => {
                  if (settled) return
                  settled = true
                  unsubscribe()
                  openPreviewTab()
                }, 2500)
              },
            }),
          },
          MiniAppsPage,
        ),
      ),
    'moumantai:main-panel',
  )

  ctx.effect(
    () =>
      ctx.slots.inject('sidebar.panellist', () =>
        ctx.slots.register(
          {
            name: 'sidebar.panellist',
            id: PANEL_ID,
            order: 25,
            label: () => 'Mini-Apps',
          },
          MoumantaiPanelIcon,
        ),
      ),
    'moumantai:sidebar-entry',
  )

  // 3. Register Plugins page bundle configuration view.
  ctx.effect(
    () =>
      ctx.slots.inject('plugins.bundle.config', () =>
        ctx.slots.register(
          {
            name: 'plugins.bundle.config',
            key: BUNDLE_PACKAGE_NAME,
            inject: () => ({
              client,
              openMiniAppsPanel: () => {
                ctx.layout.selectPanel(PANEL_ID)
              },
            }),
          },
          BundleConfigView,
        ),
      ),
    'moumantai:bundle-config',
  )
}
