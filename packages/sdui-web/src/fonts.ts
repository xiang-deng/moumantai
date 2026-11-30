const FONT_LINKS: ReadonlyArray<{ id: string; href: string }> = [
  {
    id: 'moumantai-font-roboto-flex',
    href: 'https://fonts.googleapis.com/css2?family=Roboto+Flex:opsz,wdth,wght,GRAD@8..144,25..151,100..1000,-200..150&display=swap',
  },
  {
    id: 'moumantai-font-material-symbols-rounded',
    href: 'https://fonts.googleapis.com/css2?family=Material+Symbols+Rounded:opsz,wght,FILL,GRAD@20..48,100..700,0..1,-50..200&display=swap',
  },
  {
    id: 'moumantai-font-material-symbols-outlined',
    href: 'https://fonts.googleapis.com/css2?family=Material+Symbols+Outlined:opsz,wght,FILL,GRAD@20..48,100..700,0..1,-50..200&display=swap',
  },
]

/**
 * Idempotently attach Roboto Flex + Material Symbols stylesheets into
 * `document.head` so embedded hosts (DSH Desktop / Web) render Material
 * Symbols ligatures and M3 typography identically to the standalone PWA.
 */
export function ensureMaterialFonts(): void {
  if (typeof document === 'undefined' || !document.head) return
  for (const { id, href } of FONT_LINKS) {
    if (document.getElementById(id)) continue
    const existing = document.querySelector(`link[href="${href}"]`)
    if (existing) continue
    const link = document.createElement('link')
    link.id = id
    link.rel = 'stylesheet'
    link.href = href
    document.head.appendChild(link)
  }
}
