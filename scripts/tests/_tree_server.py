#!/usr/bin/env python3
"""A test "server" that listens on a port and spawns a grandchild.

Stands in for the real host, which spawns `dsh`, which spawns `pnpm`: the point
of the harness's tree kill is that killing the direct child is not enough.

Usage: _tree_server.py <port> <state-json> [--noisy] [--health MODE]
                       [--healthy-after SECONDS] [--orphan]

`--noisy` and `--orphan` do not combine: the noise is written before the exit.

`--health` decides what `GET /healthz` answers, which is what exercises the
harness's readiness ladder:

  none    (default) no HTTP at all — connections are accepted and closed
  late    503 until `--healthy-after` seconds have passed, then 200
  absent  404 forever (an older host with no such route)

`--orphan` makes this process `exec` away into the grandchild's session and
exit, leaving the grandchild running: the shape `kill_tree` has to survive
without a live direct child.

Writes `{"server": <pid>, "grandchild": <pid>, "heartbeat": "<path>"}` to
`<state-json>` once both processes are up, then blocks forever.
"""

from __future__ import annotations

import json
import os
import socket
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent


def flag_value(argv: list[str], name: str, default: str) -> str:
    """The value after `--name`, or `default`."""
    if name in argv:
        index = argv.index(name)
        if index + 1 < len(argv):
            return argv[index + 1]
    return default


def http_reply(status: int, body: str) -> bytes:
    payload = body.encode("utf-8")
    reason = {200: "OK", 404: "Not Found", 503: "Service Unavailable"}[status]
    head = (
        f"HTTP/1.1 {status} {reason}\r\n"
        "Content-Type: text/plain\r\n"
        f"Content-Length: {len(payload)}\r\n"
        "Connection: close\r\n\r\n"
    )
    return head.encode("ascii") + payload


def main() -> int:
    port = int(sys.argv[1])
    state_path = Path(sys.argv[2])
    rest = sys.argv[3:]
    noisy = "--noisy" in rest
    health = flag_value(rest, "--health", "none")
    healthy_after = float(flag_value(rest, "--healthy-after", "1.5"))
    orphan = "--orphan" in rest

    heartbeat = state_path.with_suffix(".heartbeat")
    listener: socket.socket | None = None
    if not orphan:
        listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        listener.bind(("127.0.0.1", port))
        listener.listen(8)

    grandchild = subprocess.Popen(
        [
            sys.executable,
            str(HERE / "_grandchild.py"),
            str(heartbeat),
            *([str(port)] if orphan else []),
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )

    state_path.write_text(
        json.dumps(
            {
                "server": os.getpid(),
                "grandchild": grandchild.pid,
                "heartbeat": str(heartbeat),
            }
        ),
        encoding="utf-8",
    )
    print(f"tree-server listening on {port}", flush=True)
    # Non-ANSI-codepage characters, which is what vite's build report prints.
    # If the harness cannot re-emit them it must still not break this pipe.
    sys.stdout.buffer.write("tree-server ✓ built — ok\n".encode("utf-8"))
    sys.stdout.buffer.flush()

    # A chatty server: the harness must drain both pipes or this blocks and the
    # port never gets accepted from again. 4000 lines is well past a pipe buffer.
    if noisy:
        for i in range(4000):
            print(f"noise {i} " + "x" * 200, flush=False)
            print(f"noise-err {i} " + "y" * 200, file=sys.stderr, flush=False)
        sys.stdout.flush()
        sys.stderr.flush()
        print("tree-server done being noisy", flush=True)

    if orphan:
        # The grandchild owns the port. Exiting here leaves the harness with a
        # dead direct child and a live descendant still holding the socket —
        # `os.getpgid(proc.pid)` cannot be asked at that point, which is why
        # `kill_tree` signals the group it recorded at spawn time instead.
        os._exit(0)

    assert listener is not None
    started = time.monotonic()
    while True:
        try:
            conn, _ = listener.accept()
        except OSError:
            time.sleep(0.05)
            continue
        if health == "none":
            conn.close()
            continue
        try:
            conn.settimeout(1.0)
            request = conn.recv(4096).decode("utf-8", errors="replace")
            if not request.startswith("GET /healthz"):
                conn.sendall(http_reply(404, "no route"))
            elif health == "absent":
                conn.sendall(http_reply(404, "no route"))
            elif time.monotonic() - started >= healthy_after:
                conn.sendall(http_reply(200, "ok"))
            else:
                conn.sendall(http_reply(503, "still composing"))
        except OSError:
            pass
        finally:
            conn.close()


if __name__ == "__main__":
    sys.exit(main())
