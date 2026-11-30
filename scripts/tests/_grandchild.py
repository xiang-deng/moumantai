#!/usr/bin/env python3
"""A grandchild that proves it is still alive by growing a file.

`os.kill(pid, 0)` is not a liveness probe on Windows (any signal value other
than the two CTRL events is a `TerminateProcess`), and PIDs are reused, so the
test reads this heartbeat instead: a file that stops growing has an owner that
stopped running.

Usage: _grandchild.py <heartbeat-file> [<port>]

With `<port>`, it also binds and accepts on it — the shape where the process
holding the port is a grandchild and the direct child has already exited, which
is what `kill_tree`'s stored process group exists for.
"""

from __future__ import annotations

import socket
import sys
import time
from pathlib import Path


def main() -> int:
    path = Path(sys.argv[1])
    port = int(sys.argv[2]) if len(sys.argv) > 2 else None
    path.write_text("", encoding="utf-8")

    listener: socket.socket | None = None
    if port is not None:
        listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        listener.bind(("127.0.0.1", port))
        listener.listen(8)
        listener.settimeout(0.1)

    while True:
        with path.open("a", encoding="utf-8") as handle:
            handle.write(f"{time.time():.3f}\n")
        if listener is None:
            time.sleep(0.1)
            continue
        try:
            conn, _ = listener.accept()
            conn.close()
        except OSError:
            pass


if __name__ == "__main__":
    sys.exit(main())
