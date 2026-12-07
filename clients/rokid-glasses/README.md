# Moumantai Rokid Glasses Client

Native smart-glasses HUD client for YodaOS-Sprite (Android 12 Go, `480×640 @ 240dpi`) written in Kotlin + Jetpack Compose. Connects to a Moumantai host over WebSocket, filters faces to glanceable monochrome green (`#40FF5E`) optical sweet-spot layouts (`DeviceClass.GLASS`, `COMPACT`), and pairs Camera2 POV snaps + 16 kHz PCM push-to-talk audio directly with the host.

![Rokid Glasses HUD showcase: Launcher, Agent Deck, Market Pulse, and Field Lens](../../docs/rokid-glasses-hud.png)

## Prebuilt APK

Download the signed `moumantai-rokid-glasses-v0.2.1.apk` from [GitHub Releases](https://github.com/xiang-deng/moumantai/releases/latest) to sideload onto Rokid Glasses without installing Android Studio or Gradle:

```bash
adb install -r moumantai-rokid-glasses-v0.2.1.apk
adb shell am start -n com.moumantai.glasses/.GlassesMainActivity --es host_url "ws://<your-lan-ip>:3000"
```

The `--es host_url` extra persists the URL to DataStore immediately. Make sure your host is started with `MOUMANTAI_HOST=<your-lan-ip>` so physical glasses on Wi-Fi can connect.

## Prerequisites

- **JDK 17** — provisioned by mise (`mise install` at repo root).
- **Android SDK** — install Android Studio or `sdkmanager` (`platform-tools`, `platforms;android-36`, `build-tools;36.0.0`).
- Set `ANDROID_HOME` in `.mise.local.toml` (copy from `.mise.local.toml.example` at repo root) and ensure `adb` is on `PATH`. Gradle reads `sdk.dir` from `ANDROID_HOME`; never commit `local.properties`.

| Stack item            | Version      |
| --------------------- | ------------ |
| Kotlin                | `2.0.21`     |
| Compose               | `2024.10.01` |
| Android Gradle Plugin | `8.7.3`      |
| compileSdk            | `36`         |
| targetSdk             | `32`         |
| minSdk                | `28`         |

## Build, install & sideload

Run from the repo root:

```bash
task rokid-glasses:build                              # default ws://10.0.2.2:3000 (emulator)
task rokid-glasses:build HOST=ws://<lan-ip>:3000      # cable-free sideload default host URL
task rokid-glasses:build-release                      # assemble release APK (reads MOUMANTAI_KEYSTORE_* env vars)
task rokid-glasses:install                            # install debug APK over USB or wireless ADB
task rokid-glasses:test                               # run JVM unit tests
task rokid-glasses:format-check                       # verify Spotless + ktlint formatting
```

For wireless ADB on the same Wi-Fi network (if port `5555` is not already open, enable USB debugging on the glasses and run `adb tcpip 5555` once over USB):

```bash
task rokid-glasses:connect IP=<glasses-ip> [PORT=5555]
task rokid-glasses:launch HOST=ws://<lan-ip>:3000
```

## Pairing

On first connect to a pairing-enabled host, the HUD displays a 4-character pairing code:

```bash
npx moumantai device pair              # opens a 5-minute enrollment window
npx moumantai device approve <code>    # approve the code shown on the glasses HUD
```

## Temple navigation & hardware controls

- **Temple swipe forward / backward**: move focus down / up across HUD cards and options.
- **Single tap / `SELECT`**: activate the focused launcher item, tool button, or choice row.
- **Double-tap `BACK`**: 2-level unwind (`Detail face → Face 0 → Launcher`).
- **In-app `[Snap POV]`** (in `field-lens`): captures a single Camera2 JPEG frame, uploads it to `app:field-lens`, and releases the camera immediately.
- **In-app `[Mic]` push-to-talk**: streams 16 kHz PCM16 audio while active with an 8s safety timeout.

## Debug HTTP server (debug builds only)

In `BuildConfig.DEBUG` builds only, while the foreground Activity is started (`onStart` → `onStop`), a local HTTP debug server binds `:8765` for cable-free inspection (`/`, `/photo.jpg`, `/screen.png`, `/set-host?url=...`). Release builds disable this server completely.
