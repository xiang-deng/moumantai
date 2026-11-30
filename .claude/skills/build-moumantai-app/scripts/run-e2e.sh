#!/usr/bin/env bash
# Retired. This wrapped `scripts/with_server.py --server "cd server && npm run dev"`
# around a per-app Python E2E script. There is no `server/`, the E2E suite is
# Playwright rather than Python, and `with_server.py` now owns both the host and
# the PWA (temp $DSH_HOME, process-tree teardown, mid-suite restart).

cat >&2 <<'EOF'
run-e2e.sh is retired. From the repo root:

  task e2e                       # the whole lane: install, pair, open, tap,
                                 # chat (mock LLM), restart recovery
  task e2e -- --headed           # extra args go to `npx playwright test`
  MOUMANTAI_PORT=3222 PWA_PORT=4222 task e2e     # if the default ports are busy

It is one definition of the run (root Taskfile.yml -> scripts/with_server.py ->
clients/pwa/playwright.config.ts), and it is the same command CI's e2e job runs.
There is no per-app E2E in this repo; app-specific tests belong in the apps repo.
EOF
exit 2
