import { setupPaletteTransitions } from '@moumantai/sdui-web'
export { applyPalette, computePalette, isDarkTheme } from '@moumantai/sdui-web'

// PWA registers global `:root` palette cross-fade transitions once on load.
setupPaletteTransitions()
