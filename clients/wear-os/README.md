# Moumantai Wear OS Client

Watch client written in Kotlin + Wear Compose Material 3. Same wire protocol as the phone client; the renderer is wear-specific (round-screen geometry, `TransformingLazyColumn`, `EdgeButton`).

## Tap identity

Identical to the phone client's — see
[`clients/android/README.md`](../android/README.md#tap-identity). The watch
differs only in its notice surface: transient notices are a `StateFlow` rendered
by a bespoke banner, so a recoverable answer gets its own button _beside_
dismiss (tapping the card still just dismisses), and an actionable notice stays
until it is answered instead of auto-clearing.

## Offline queue and chat history

Both behave as on the phone — see
[`clients/android/README.md`](../android/README.md#offline-queue-and-chat-history).
The watch queues text only, and fewer items (16). Each stored row carries the
schema version that wrote it and is decoded on its own, so a malformed row, one
from another layout, or a tap or voice note an older build queued is dropped on
read without costing the rest of the queue; that build's `offline-voice/` blobs
are deleted on start.

## Prebuilt APK

Download the signed `moumantai-wear-os-v0.2.1.apk` from [GitHub Releases](https://github.com/xiang-deng/moumantai/releases/latest) to sideload onto a Wear OS 3+ watch (over Wear OS Wireless Debugging) without installing Android Studio or Gradle:

```bash
adb install -r moumantai-wear-os-v0.2.1.apk
```

Note: Phone and Watch APKs share `applicationId = "com.moumantai.client"` and the same release signing certificate so Wear OS treats the pair as one app.

## Prerequisites

- **JDK 17** — provisioned by mise (`mise install` at repo root).
- **Android SDK** — same install as the phone client; set `ANDROID_HOME` in `.mise.local.toml` (copy from `.mise.local.toml.example` at the repo root). `sdk.dir` is read from that env var.
- A **round Wear AVD** (e.g. `Wear_OS_XL_Round`, 384×384) — create via Android Studio's Device Manager.

| Stack item                      | Version                                                                                   |
| ------------------------------- | ----------------------------------------------------------------------------------------- |
| Kotlin                          | 2.0.21                                                                                    |
| Wear Compose Material 3         | 1.6.1                                                                                     |
| Compose BoM (shared foundation) | 2024.01.00 (older than the phone client — pinned for Wear Compose M3 1.6 / JVM 11 compat) |
| Android Gradle Plugin           | 8.7.3                                                                                     |
| compileSdk                      | 36                                                                                        |
| targetSdk                       | 34 (Wear platform level cap)                                                              |
| minSdk                          | 30                                                                                        |

`targetSdk = 34` is intentional: the Wear platform's API level is currently capped below the phone's; bumping it to 36 would invalidate the platform-level guarantees.

## Build & install

Run from the repo root:

```bash
task wear-os:build          # assembles a debug APK
task wear-os:build-release  # assembles a release APK (reads MOUMANTAI_KEYSTORE_* env vars when signing)
task wear-os:install        # installs on a connected Wear device / running watch emulator
task wear-os:test           # JVM unit tests (wire roundtrip, layout resolution, form semantics)
task wear-os:clean          # gradle clean
```

The watch APK shares `applicationId = "com.moumantai.client"` with the phone client so that Wear OS treats the pair as one app (`com.moumantai.wear` is the namespace, but the install ID is shared). If you want both APKs side-by-side on the same physical phone, that is the only ID conflict you'll see.

## Configure the host URL

Defaults to `ws://10.0.2.2:3000` (the emulator's loopback to the machine running `npx moumantai start`). To target a physical watch on your LAN, start the host with `MOUMANTAI_HOST=<your-lan-ip> npx moumantai start` (since the default bind is `127.0.0.1:3000`, or expose it over Tailscale Serve at `wss://<host>.<tailnet>.ts.net:8443`) and edit the URL through the watch's in-app settings — the value is persisted in DataStore. The URL is the host origin (`ws://host:3000/`), not a path.

## Pairing

Pairing is on by default — the host only accepts allowlisted devices. On first connect the watch shows a **pairing code**. Pairing is two commands against the running host:

```bash
npx moumantai device pair              # opens a 5-minute enrollment window (--minutes N)
npx moumantai device approve <code>    # the 4-character code shown on the watch
```

Native clients send no `Origin` header, so the device socket's browser-origin check does not apply to them. See the root [Quick start](../../README.md#quick-start).

## Face rendering

Wear displays report a compact size class, so the host selects each app's
`kind: 'compact'` face variant — the one registered from `<face>.compact.ts`.
Every variant is its own entry in the app's `faces` array; a face with no compact
variant falls back to whatever the app registered as its default, which on a
192dp round screen usually means a phone layout with a TopBar and 16dp padding.
App authors define the variant through the
[`build-moumantai-app`](../../.claude/skills/build-moumantai-app/) skill; the
Wear renderer owns round-screen geometry, rotary scrolling, `TimeText`, and
the translation of `BodyKind.LIST` and primary actions into native Wear
components.

## See also

- [`clients/android/`](../android) — sibling phone client.
- [`clients/rokid-glasses/`](../rokid-glasses) — sibling smart glasses HUD client.
- [`shared/protocol/spec.md`](../../shared/protocol/spec.md) — wire-protocol SSOT.
- [`shared/protocol/design-system/rendering.md`](../../shared/protocol/design-system/rendering.md) — cross-client renderer contract.
