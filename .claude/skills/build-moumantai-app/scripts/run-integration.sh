#!/usr/bin/env bash
# Retired. This ran `cd server && npm test -- --run tests/integration/<app>.test.ts`.
# There is no `server/`, and per-app integration tests no longer live in the host
# repo: host tests must not import from `apps/`.

cat >&2 <<'EOF'
run-integration.sh is retired.

Host-side gates (from the repo root):
  task apps:typecheck    # every app in apps/ against the current @moumantai/app
  task host:test         # the host suite, incl.
                         #   packages/runtime/tests/composition/real-apps.test.ts
                         #   which builds a real app out of the submodule and
                         #   composes it on a booted host

App-specific tests belong in the apps repo (moumantai-apps), not here —
`packages/**/tests` must never import from `apps/`, and its synthetic fixture is
packages/runtime/tests/fixtures/test-app/.
EOF
exit 2
