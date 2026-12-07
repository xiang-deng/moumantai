# Security Policy

Moumantai is self-hosted: your host holds your data and your model
credentials. We take security reports seriously.

## Reporting a vulnerability

**Please do not open a public issue for security vulnerabilities.**

Instead, report privately via [GitHub Security Advisories](https://github.com/xiang-deng/moumantai/security/advisories/new),
or email **xiang.deng@neocognition.io**. Include:

- a description of the issue and its impact,
- steps to reproduce (a proof of concept if you have one),
- affected component (a host package, a client, the protocol) and version/commit.

We aim to acknowledge reports within a few days and will keep you updated on a
fix. Please give us a reasonable window to address the issue before any public
disclosure.

## Scope & expectations

This is an early-stage, self-hosted project. A few things worth knowing:

- **Credentials stay host-side.** Model credentials — and any app secret
  `moumantai app setup` stores — live in
  `$DSH_HOME/.credentials.yaml`, written by the harness's
  `dsh-credentials-local` row with mode `0600` in a `0700` directory — it
  refuses to start if the file is readable beyond its owner. Nothing writes a
  `.env`; the launcher only _reads_ `$DSH_HOME/.env` and `<cwd>/.env` for API
  keys you chose to put there. Credentials are never sent to clients or to
  plugin apps. Prompts and relevant app context do go to whichever model
  provider you configure.
- **App secrets are typed, never passed.** An app declares secret _names_; each
  resolves through the credential reference `MOUMANTAI_<APP>_<NAME>` and an app
  with an unset one reads `needs-setup` rather than starting.
  `moumantai app setup <id>` prompts for each with echo off — there is no
  `--value` flag, because `process.argv` is world-readable and lands in shell
  history. The value
  crosses one boundary, in the **body** of a POST to the loopback admin
  listener: never a path, a query string, or a log line. It is stored by
  `ctx.credentials.set` in `.credentials.yaml`; the install record keeps the
  declared names and nothing else.
- **Pairing is on by default.** The host accepts only allowlisted devices —
  `pairingRequired` is a key of the `mmt-device-server` row config (default
  `true`). An unknown device is recorded only while an enrollment window is
  open, and a window is capped at one day (`moumantai device pair --minutes N`,
  up to 1440; `--minutes 0` closes it). With pairing off, every `hello` is
  admitted — treat it as a localhost-only convenience, not a hardening knob.
- **A device id both names and authenticates a device — deliberately.** Pairing
  allowlists an id, and presenting that id is the whole credential: there is no
  per-device secret. Two consequences worth stating plainly. Revocation assumes
  you control the physical device, because un-pairing an id does not stop
  someone who still holds it from presenting it again. And `origin_device_id`
  rides on messages fanned out to every device on the same scope, so a device
  that has seen another's traffic has seen its id. That trade is deliberate for
  the deployment this is built for — one person's own devices, reached over
  their own network — and it buys not having to provision and store a secret on
  every ESP32. It is **not** suitable for a shared or multi-tenant deployment,
  and if you are building one, issue a per-device secret at pairing and require
  it at handshake.
- **The settings document holds no secrets.** Operator knobs (pairing, allowed
  origins, the pre-auth caps, the rate-limit budgets, the enrollment window) and
  the configured app registries live in the active profile's `cordis.patch.yml`
  (with one-time auto-import from legacy `$DSH_HOME/settings.yaml`), resolved
  schema default → the row's composition `base` → that file. Values there are
  configuration, not credentials: the harness keeps credential _references_
  (environment-variable names) in settings and the values in
  `.credentials.yaml`, and `describe()` — the shape `moumantai config show`
  prints and the admin API returns — is fetched with `redactSecrets: true`.
- **The device socket refuses unrecognised browser origins.** A browser
  attaches `Origin` to a WebSocket handshake, but there is no preflight and no
  same-origin policy stopping the connection, so any page on the internet could
  otherwise open a socket to a host it can reach. The upgrade is therefore
  refused unless the origin is the same host the client already reached, or
  loopback on any port; `allowedOrigins` on `mmt-device-server` overrides that
  with an exact list (`'*'` disables the check). A request with **no** `Origin`
  is a native client — the Android app, the watch, Rokid Glasses, the ESP32
  panel — and is allowed.
- **The admin API is loopback-only and token-gated.** It runs in an isolated
  Cordis realm on its own `127.0.0.1` listener with an OS-assigned port, and a
  32-byte bearer token minted per process start. Both are published in
  `$DSH_HOME/moumantai/admin.json`, written `0600` in a `0700` directory via
  write-then-rename, and removed on shutdown. Token comparison is
  constant-time. This is why `moumantai app …` / `device …` / `config show`
  need a running host.
- **Unauthenticated sockets are bounded.** Handshakes time out (5 s), the
  number of sockets mid-handshake is capped (64), a pre-handshake frame is
  capped (256 KiB) and frames pipelined behind an in-flight pairing gate are
  bounded in both count and bytes. After the handshake, every budget is keyed by
  **device id** rather than by socket — reconnecting does not reset it — over a
  30-second sliding window: 5 chat turns, 30 taps, 60 scope changes, 30 history
  fetches, 5 conversation resets.

  The mid-handshake cap is **global, not per-address**: a socket that has not
  said hello is attributable to nothing, so there is no id to key a budget by,
  and one address filling the 64 slots would deny the rest. That is a known and
  accepted limit for the deployment this targets — your own devices on your own
  network — rather than an oversight. A deployment on an untrusted network
  should put per-address accounting in front of the listener.

- **You own deployment.** There is no hosted Moumantai service — exposing your
  host to a network is your responsibility. Put it behind TLS / a trusted
  network and keep pairing enabled. The device socket is the only listener bound
  to `0.0.0.0`.
- **Plugin apps are trusted code.** Apps you install run **in-process, with no
  sandbox** — an installed app has the same privileges as the host itself
  (filesystem, network, your per-app databases). Treat installing one exactly
  like adding a code dependency: only install apps you have written or reviewed.
  A configured registry only says where an app lives — installing one by
  catalogued id is the same trust decision as installing it from a git URL.
  What an app may ask for is narrowed by its declared `capabilities`, and an app
  requesting one it has not been granted installs as `staged` and does nothing
  until you `moumantai app approve` it — but a granted app's own code is not
  constrained. The model in a normal app turn _is_ constrained: it can call only
  that app's declared tools plus whatever globals the app's granted capabilities
  bought it.
- **An app's own outbound HTTP is not egress-filtered; the model's is.** The
  `ctx.http` client an app's tools and refresh tasks receive applies timeouts,
  retries, a per-host circuit breaker and a per-app request budget — but no
  address allowlist, so it can reach any address the host can, including
  link-local and metadata endpoints. That follows from the trust model above:
  app code is trusted, and an app that legitimately talks to a device on your
  LAN needs to. The **model-facing** `web_fetch` tool that the same `http`
  grant installs is different: it comes from DSH's `dsh-web-fetch-http`
  provider, which resolves a hostname once, rejects the whole answer set unless
  every address is public unicast, and pins the connection to those addresses so
  a redirect cannot re-resolve to a private one. Don't point an app's `ctx.http`
  at untrusted input from a host with sensitive internal-network reach.
- **Tap arguments are recorded.** A UI action runs as the agent's own slash
  command with `recordInput: true`, so values typed into a form or modal are
  written to the session log under `$DSH_HOME/sessions/`. That is deliberate —
  it is the audit record of what was asked for, and what lets the agent see an
  action you took by hand — but it means the session log is as sensitive as the
  app data itself.
- **`mmt-dsh-session-bridge` shares the device-pairing trust boundary.** When
  `@moumantai/dsh-companion` runs in DSH Desktop or DSH Web,
  `mmt-dsh-session-bridge` exposes live DSH coding sessions in-process so paired
  Moumantai devices running `agent-deck` can answer prompts, approve tool calls,
  send follow-ups, and cancel turns. Keep pairing enabled whenever exposing the
  device socket beyond loopback.
- **Rokid Glasses debug HTTP server is debug-only.** The client's local HTTP
  inspection listener on `:8765` (`/`, `/photo.jpg`, `/screen.png`,
  `/set-host`) runs only in `BuildConfig.DEBUG` builds while the foreground
  Activity is active, and is disabled in release builds.

Reports that depend on disabling built-in protections (e.g. running with
pairing off, or `allowedOrigins: ['*']`, on a public network), or on a plugin
app you installed behaving maliciously, are out of scope.
