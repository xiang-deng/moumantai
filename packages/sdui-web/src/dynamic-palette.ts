// M3 Expressive dynamic-palette runtime.
//
// Derives a full M3 palette from a seed hex (`DynamicScheme` + `Variant.TONAL_SPOT`
// + `SPEC_2025`) and applies it as `--md-sys-color-*` custom properties on any
// target element (`:root` in the PWA, or a scoped `.moumantai-m3-surface` in
// DSH Companion so each preview frame carries its own per-app palette without
// touching the host chrome).

import {
  argbFromHex,
  DynamicScheme,
  Hct,
  hexFromArgb,
  MaterialDynamicColors,
  Variant,
} from '@material/material-color-utilities'

export const DEFAULT_SEED_HEX = '#4255cb'

const ROLES = [
  'primary',
  'onPrimary',
  'primaryContainer',
  'onPrimaryContainer',
  'secondary',
  'onSecondary',
  'secondaryContainer',
  'onSecondaryContainer',
  'tertiary',
  'onTertiary',
  'tertiaryContainer',
  'onTertiaryContainer',
  'error',
  'onError',
  'errorContainer',
  'onErrorContainer',
  'background',
  'onBackground',
  'surface',
  'onSurface',
  'surfaceVariant',
  'onSurfaceVariant',
  'surfaceDim',
  'surfaceBright',
  'surfaceContainerLowest',
  'surfaceContainerLow',
  'surfaceContainer',
  'surfaceContainerHigh',
  'surfaceContainerHighest',
  'outline',
  'outlineVariant',
  'inverseSurface',
  'inverseOnSurface',
  'inversePrimary',
  'shadow',
  'scrim',
  'surfaceTint',
] as const

type Role = (typeof ROLES)[number]

const COLORS = new MaterialDynamicColors() as unknown as Record<
  Role,
  () => { getArgb(scheme: DynamicScheme): number }
>

function kebab(s: string): string {
  return s.replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase()
}

function normalizeSeed(seedHex: string | undefined): string {
  if (!seedHex) return DEFAULT_SEED_HEX
  const trimmed = seedHex.trim()
  return /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(trimmed) ? trimmed : DEFAULT_SEED_HEX
}

/**
 * Register `--md-sys-color-*` CSS custom properties for smooth transitions on
 * `:root` (used by the standalone PWA on app swipes). Idempotent.
 */
export function setupPaletteTransitions(): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return

  if (typeof CSS !== 'undefined' && typeof CSS.registerProperty === 'function') {
    for (const role of ROLES) {
      const name = `--md-sys-color-${kebab(role)}`
      try {
        CSS.registerProperty({
          name,
          syntax: '<color>',
          inherits: true,
          initialValue: '#000000',
        })
      } catch {
        // Already registered (HMR or duplicate import) — fine.
      }
    }
  }

  const styleId = 'moumantai-palette-transitions'
  if (document.getElementById(styleId)) return
  const easing = 'cubic-bezier(0.05, 0.7, 0.1, 1)'
  const duration = '500ms'
  const transitions = ROLES.map((r) => `--md-sys-color-${kebab(r)} ${duration} ${easing}`).join(
    ',\n              ',
  )
  const style = document.createElement('style')
  style.id = styleId
  style.textContent = `:root {
  transition: ${transitions};
}
@media (prefers-reduced-motion: reduce) {
  :root { transition: none; }
}`
  document.head.appendChild(style)
}

/**
 * Compute an M3 palette as a map of `--md-sys-color-<role>` -> `#rrggbb`.
 */
export function computePalette(
  seedHex: string | undefined,
  isDark: boolean,
): Record<string, string> {
  const safeSeed = normalizeSeed(seedHex)
  const scheme = new DynamicScheme({
    sourceColorHct: Hct.fromInt(argbFromHex(safeSeed)),
    variant: Variant.TONAL_SPOT,
    contrastLevel: 0,
    isDark,
    specVersion: '2025',
  })
  const tokens: Record<string, string> = {}
  for (const role of ROLES) {
    const dynamicColor = COLORS[role]()
    tokens[`--md-sys-color-${kebab(role)}`] = hexFromArgb(dynamicColor.getArgb(scheme))
  }
  return tokens
}

/**
 * Compute an M3 palette from a seed and write it as `--md-sys-color-<role>`
 * custom properties on the target element.
 */
export function applyPalette(
  seedHex: string,
  isDark: boolean,
  target: HTMLElement = document.documentElement,
): void {
  const tokens = computePalette(seedHex, isDark)
  for (const [prop, hex] of Object.entries(tokens)) {
    target.style.setProperty(prop, hex)
  }
}

/**
 * Read the current theme from the `data-theme` attribute on the target element.
 */
export function isDarkTheme(target: HTMLElement = document.documentElement): boolean {
  return target.dataset.theme === 'dark'
}
