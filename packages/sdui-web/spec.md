# @moumantai/sdui-web

**Purpose.** Canonical Material 3 Expressive SDUI web renderer shared by the Moumantai PWA (`clients/pwa`) and the DSH Desktop / Web companion (`packages/dsh-companion`), guaranteeing 1:1 visual and behavioral parity across all browser surfaces.

**Public API.**

- `SduiFace` — top-level component that applies a scoped `.moumantai-m3-surface` Material 3 tonal palette (generated from an optional app brand `seedColor` and light/dark mode via `@material/material-color-utilities`), loads Material Symbols Rounded + Roboto Flex fonts, provides `SduiSurfaceProvider`, and renders a proto `ComponentDef[]` tree against a live JSON `data` model.
- `RenderNode`, `resolveDynamic`, `dynamicPath` — recursive typed protobuf-es renderer for all 25 SDUI components (`Text`, `Icon`, `Image`, `Divider`, `Column`, `Row`, `Card`, `Box`, `Scaffold`, `TopBar`, `Button`, `Chip`, `Fab`, `TextField`, `CheckBox`, `Switch`, `Slider`, `Tabs`, `Select`, `DateTimeInput`, `List`, `ListItem`, `ProgressRing`, `ProgressBar`, `Modal`).
- `SduiSurfaceProvider`, `useSduiSurface`, `writeSurfacePath` — per-surface form state (`/$form/<id>`) and action dispatch context.
- `applyDynamicPalette`, `clearDynamicPalette`, `buildDynamicPaletteStyle` — Material 3 dynamic tonal palette helpers.
- `resolvePointer`, `setAtPointer` — RFC 6901 JSON Pointer utilities.
- `resolveActionArgs`, `resolveIcon`, `resolveColor`, `ensureM3Fonts` — action argument resolution, Material Symbols mapping, semantic color resolution, and font loader.
- `./styles/m3-tokens.css` — scoped Material 3 surface token & typography CSS (paired with `@moumantai/protocol/design-system/components.base.css` and `design-system.css`).

**Dependencies.** `@moumantai/protocol`, `@material/material-color-utilities`, `react`, `react-dom`. Imports nothing from `@moumantai/runtime`, `@moumantai/dsh`, or `@deepseek-ai/*`.

**Constraints.**

- **Single source of truth for web SDUI.** Neither `clients/pwa` nor `packages/dsh-companion` may fork component renderers or M3 token definitions; all web SDUI changes land here.
- **Scoped styling.** All CSS tokens and component rules scope inside `.moumantai-m3-surface` so embedding inside host shells (such as DSH Desktop/Web) never leaks styles into host chrome.
- **No host imports.** Verified by `scripts/check-package-boundaries.mjs`.

**Example.** `<SduiFace surfaceId="spend-tracker:summary" components={protoComponents} data={data} seedColor="#4CAF50" isDark={false} size="expanded" onAction={handleAction} />`.
