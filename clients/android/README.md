# Moumantai Android Client

Phone client written in Kotlin + Jetpack Compose Material 3. Connects to the Moumantai host over WebSocket and renders host-driven UI.

## Tap identity

A tap sends the **component id** of the control the user touched as
`InvokeActionMsg.action_id`, never the tool name: the host's face registry
indexes components, and the same tool wired to two controls is two taps that
only the component id tells apart. It also states the `app_build` the screen was
rendered from — `FaceUpdateMsg.stamp.generation`, retained on `FaceState` — so
the host can refuse a tap aimed at a row it has already replaced. A face that
has not yet received a stamped update states no build at all, which is distinct
from claiming zero.

Every non-OK `UiActionResult` reaches the user as a snackbar, and the
recoverable ones carry a button: `missing_inputs` offers **Ask agent**, which
re-sends the same tap with `ask = true` (the control's own `ask_agent` text is
the message when the author wrote one), and `busy` offers **Retry**. By
decision, missing inputs stay a chat redirect here rather than the PWA's
schema-built form sheet. A re-send is refused once the user has swiped to
another app — the wire message names only the face, so a tap the user can no
longer see must not run against whatever is now on screen.

## Offline queue and chat history

A chat message typed while disconnected — text, with its image if one is
attached — is persisted and replayed on reconnect; the queue holds at most 20.
A **tap** is not queued: like the PWA, the client drops it and says "You're
offline — action couldn't be sent", because a replay after the outage would run
against whatever screen and app build exist by then. Voice is not queued
either. Rows an older build queued for a tap or a voice note are dropped on
read, and the voice blobs it left under `offline-voice/` are deleted on start.

The projected chat window is only the visible tail. Rows older than the
window's first `seq` — "load older" pages, or rows that scrolled out of an
earlier window — survive window updates, and go only when the scope rebinds (a
new stamp epoch or generation: a reset, a replaced app, a restarted host). The
log holds at most 500 rows per app (the 50-row window plus nine pages); a page
that does not fit keeps its newest rows and ends paging.

## Prebuilt APK

Download the signed `moumantai-android-v0.2.1.apk` from [GitHub Releases](https://github.com/xiang-deng/moumantai/releases/latest) to try the Phone client without installing Android Studio or Gradle. Sideload it directly on Android 9+ or install via ADB:

```bash
adb install -r moumantai-android-v0.2.1.apk
```

Then configure the host URL on page 0 (leftmost page) and pair as shown below.

## Prerequisites

- **JDK 17** — provisioned by mise (`mise install` at repo root).
- **Android SDK** — install Android Studio, or use `sdkmanager` (`platform-tools`, `platforms;android-36`, `build-tools;36.0.0`).
- Set `ANDROID_HOME` to your SDK location in `.mise.local.toml` (copy from `.mise.local.toml.example` at the repo root). Gradle reads `sdk.dir` from this env var; you do not need to commit `local.properties`.

| Stack item            | Version    |
| --------------------- | ---------- |
| Kotlin                | 2.0.21     |
| Compose M3 (BoM)      | 2024.10.01 |
| Android Gradle Plugin | 8.7.3      |
| compileSdk            | 36         |
| targetSdk             | 36         |
| minSdk                | 28         |

## Build & install

Run from the repo root:

```bash
task android:build          # assembles a debug APK
task android:build-release  # assembles a release APK (reads MOUMANTAI_KEYSTORE_* env vars when signing)
task android:install        # installs on the connected device / running emulator
task android:test           # JVM unit tests — Wire (protobuf) roundtrip, layout resolution, form semantics
task android:clean          # gradle clean
```

To run the on-device E2E (`run-e2e-tests.sh`), you must have an AVD created. The default is `Small_Cover_Screen`; override cross-shell with:

```bash
task android:e2e AVD_NAME=<your-avd>
```

## Configure the host URL

The config screen is the **leftmost page** of the pager (page 0) — swipe all the way left to reach it.

| Scenario                     | Host URL                                                   | How                                                                                                  |
| ---------------------------- | ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Emulator (default)           | `ws://10.0.2.2:3000`                                       | Nothing to do — `10.0.2.2` is the emulator's loopback to your machine running `npx moumantai start`. |
| Physical device              | `ws://<host-LAN-IP>:3000` (e.g. `ws://192.168.1.100:3000`) | Swipe to the config page (page 0), enter the URL. Persisted in DataStore.                            |
| Genymotion / non-emulator VM | `ws://<host-LAN-IP>:3000`                                  | Same as physical device.                                                                             |

For physical LAN devices, start the host with `MOUMANTAI_HOST=<host-LAN-IP> npx moumantai start` (since `npx moumantai start` defaults to `127.0.0.1:3000`), or expose it over Tailscale Serve (`wss://<host>.<tailnet>.ts.net:8443`).

## Pairing

Pairing is on by default — the host only accepts allowlisted devices. On first connect the app shows a **pairing code**. Pairing is two commands against the running host:

```bash
npx moumantai device pair              # opens a 5-minute enrollment window (--minutes N)
npx moumantai device approve <code>    # the 4-character code shown on the device
```

Native clients send no `Origin` header, so the device socket's browser-origin check does not apply to them. See the root [Quick start](../../README.md#quick-start) for the full flow.

## Layout resolution + conformance

Android participates in the cross-renderer conformance corpus under `shared/protocol/fixtures/`. The full suites run from the **repo root** — they drive several clients at once, not just Android:

```bash
task test-layout-resolution    # host resolver + Android + Wear + ESP32
task test-form-semantics       # host resolver + Android + Wear (no ESP32)
```

## See also

- [`clients/wear-os/`](../wear-os) — sibling watch client; shares `applicationId` so installing both treats them as one Wear-pair app.
- [`shared/protocol/spec.md`](../../shared/protocol/spec.md) — wire-protocol SSOT.
- [`CLAUDE.md`](../../CLAUDE.md) — repo-level conventions.
