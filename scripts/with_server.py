#!/usr/bin/env python3
"""Start one or more servers, wait for readiness, run a command, then shut down.

The E2E harness. Three things it has to get right, because every one of them
cost a hung CI run in v1:

  * **Drain the pipes.** A child whose stdout pipe fills up blocks forever. The
    host is chatty (one line per loader row), so every stream is pumped by its
    own thread straight to this process's terminal, prefixed with the server's
    label.
  * **Kill the whole tree.** `--server "node harness.mjs"` spawns `dsh`, which
    spawns `pnpm`. Terminating the direct child leaves the grandchildren
    holding the port and the temp `$DSH_HOME`. Windows gets
    `taskkill /T /F /PID`; POSIX gets a session kill (`os.killpg`), which is why
    every child is started with `start_new_session=True`.
  * **One `$DSH_HOME` per run.** `--temp-dsh-home` mints a fresh one, exports it
    to every child, prints it, and removes it at the end unless `--keep`.

Usage:
  python scripts/with_server.py --server "npm run dev" --port 5174 -- pytest tests/e2e
  python scripts/with_server.py --temp-dsh-home \\
      --label host --server "node harness/host.mjs" --port 3111 \\
      --label pwa  --server "npx vite preview" --port 4183 \\
      --env VITE_WS_URL=ws://127.0.0.1:3111 \\
      -- npx playwright test

Options:
  --server CMD        Server command, run through the shell (repeatable)
  --port PORT         TCP port that command listens on (one per --server)
  --label NAME        Log prefix for the matching --server (default: server-N)
  --health PATH       HTTP path that must answer 2xx before the matching
                      --server counts as ready (e.g. /healthz). One per
                      --server when given; `-` means "TCP only". See below.
  --timeout SEC       Seconds to wait for one port (default: 90)
  --env KEY=VALUE     Extra environment for every child (repeatable)
  --cwd DIR           Working directory for every child (default: repo root)
  --temp-dsh-home     Mint a temp $DSH_HOME, export it, remove it at the end
  --keep              Keep the temp $DSH_HOME (prints the path for reuse)
  --control-file PATH Where to write the control rendezvous JSON
                      (default: a temp file; always exported as
                      WITH_SERVER_CONTROL)

Readiness. An open TCP port is not the same thing as a ready host: the
Moumantai device server binds through `dsh-host-webserver` while loader rows
are still activating, so a suite that starts as soon as `connect()` succeeds
races the composition. `--health /healthz` keeps waiting until the path answers
2xx. It FALLS BACK to plain TCP readiness when the route answers 404 or 501 —
an older host that has no such route is ready, not broken — and only then, so a
5xx or a connection reset still counts as not-yet-ready.

Port conflicts. A port that is already open before the first spawn is refused,
not waited on: the alternative is a suite that silently runs against whatever
else is listening there (a host left over from the last interrupted run), which
reads as a bewildering test failure rather than as the setup mistake it is.

Control protocol (so a test can restart a server it does not own): the file
named by `WITH_SERVER_CONTROL` holds
`{"controlPort": N, "dshHome": "...", "servers": [{"index", "label", "port",
"pid"}]}`. Connect to `127.0.0.1:controlPort`, send one JSON object per line and
read one JSON object back:

  {"op": "status"}                      -> {"ok": true, "servers": [...]}
  {"op": "stop", "server": 0}           -> {"ok": true}
  {"op": "start", "server": 0}          -> {"ok": true, "pid": 1234}
  {"op": "restart", "server": 0}        -> {"ok": true, "pid": 1234}

`start` and `restart` return only once the server's port accepts connections
again, so a caller never has to poll.

Exit code: the command's own, or 1 when a server failed to become ready.
"""

from __future__ import annotations

import argparse
import http.client
import json
import os
import shlex
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

IS_WINDOWS = os.name == "nt"

#: How long to wait for a killed tree to actually go away.
KILL_GRACE_S = 10.0

#: Poll interval while waiting for a port.
POLL_S = 0.25

#: `--health` value meaning "no HTTP probe, TCP readiness is enough".
HEALTH_TCP_ONLY = "-"

#: Statuses that mean "this host has no such route", i.e. fall back to TCP.
HEALTH_ROUTE_ABSENT = (404, 501)


def port_open(port: int, host: str = "127.0.0.1", timeout: float = 0.5) -> bool:
    """Whether something accepts TCP connections on `host:port` right now."""
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def health_probe(port: int, path: str, timeout: float = 2.0) -> int | None:
    """`GET http://127.0.0.1:<port><path>` — the status, or None if it failed.

    None covers every "not ready yet" shape: connection refused, reset
    mid-handshake, a half-open socket that times out. The caller keeps polling.
    """
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
    try:
        conn.request("GET", path)
        return int(conn.getresponse().status)
    except (OSError, http.client.HTTPException):
        return None
    finally:
        conn.close()


def kill_tree(
    proc: subprocess.Popen[bytes], label: str, pgid: int | None = None
) -> None:
    """Kill `proc` and every process it spawned, on every platform.

    `pgid` is the group recorded when the child was spawned, and it is what
    makes the POSIX path total. Two reasons it cannot be looked up here:
    `os.getpgid()` needs a live pid, and a direct child that has already
    exited — `sh -c` handing off to `dsh`, a crashed wrapper — leaves its
    descendants in that group holding the port and the temp `$DSH_HOME`. So
    the signals go to the stored group even when `proc.poll()` is not None.

    Windows has no equivalent: `taskkill /T` walks live parent links, so the
    tree has to be killed while the direct child is still alive. When it is
    already gone there is nothing left to walk.
    """
    alive = proc.poll() is None
    if IS_WINDOWS:
        if not alive:
            return
        # /T walks the Windows parent-child tree, /F is unconditional.
        subprocess.run(
            ["taskkill", "/T", "/F", "/PID", str(proc.pid)],
            capture_output=True,
            check=False,
        )
    else:
        group = pgid if pgid is not None else (proc.pid if alive else None)
        for sig in (signal.SIGTERM, signal.SIGKILL):
            if group is None:
                break
            try:
                os.killpg(group, sig)
            except ProcessLookupError:
                break  # the group is empty; nothing survived
            except (PermissionError, OSError):
                break
            if not alive:
                continue  # nothing to wait on; escalate to SIGKILL anyway
            try:
                proc.wait(timeout=KILL_GRACE_S / 2)
                return
            except subprocess.TimeoutExpired:
                continue
    if not alive:
        return
    try:
        proc.wait(timeout=KILL_GRACE_S)
    except subprocess.TimeoutExpired:
        print(f"with_server: [{label}] did not exit after kill", file=sys.stderr)
        proc.kill()


class Server:
    """One managed child process, its port, and its output pumps."""

    def __init__(
        self,
        index: int,
        label: str,
        cmd: str,
        port: int,
        cwd: str,
        env: dict[str, str],
        timeout: float,
        health: str | None = None,
    ) -> None:
        self.index = index
        self.label = label
        self.cmd = cmd
        self.port = port
        self.cwd = cwd
        self.env = env
        self.timeout = timeout
        self.health = health
        self.proc: subprocess.Popen[bytes] | None = None
        self.pgid: int | None = None
        self.tail: list[str] = []
        self._lock = threading.Lock()

    # -- lifecycle ---------------------------------------------------------

    def start(self) -> None:
        """Spawn the command and start draining its pipes.

        Refuses a port someone else already holds. Silently attaching a suite
        to a stranger's server produces test failures that look like product
        bugs; this produces one sentence naming the port.
        """
        if self.proc is not None and self.proc.poll() is None:
            raise RuntimeError(f"{self.label} is already running")
        if port_open(self.port):
            raise RuntimeError(
                f"[{self.label}] port {self.port} is already in use; "
                "refusing to start (stop the process holding it, or pass a different --port)"
            )
        print(f"with_server: [{self.label}] starting: {self.cmd}", flush=True)
        kwargs: dict[str, object] = {}
        if not IS_WINDOWS:
            # Its own session, so os.killpg reaches every descendant.
            kwargs["start_new_session"] = True
        self.proc = subprocess.Popen(  # noqa: S602 - a harness runs what it is told
            self.cmd,
            shell=True,
            cwd=self.cwd,
            env=self.env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            **kwargs,  # type: ignore[arg-type]
        )
        # `start_new_session=True` makes the child its own group leader, so the
        # group id IS the pid. Recorded now because it cannot be looked up once
        # the child is reaped, and `kill_tree` still needs it then.
        self.pgid = None if IS_WINDOWS else self.proc.pid
        for stream, sink in (
            (self.proc.stdout, sys.stdout),
            (self.proc.stderr, sys.stderr),
        ):
            if stream is None:
                continue
            thread = threading.Thread(
                target=self._pump,
                args=(stream, sink),
                daemon=True,
                name=f"{self.label}-pump",
            )
            thread.start()

    def stop(self) -> None:
        """Kill the tree and forget the process."""
        if self.proc is None:
            return
        kill_tree(self.proc, self.label, self.pgid)
        self.proc = None
        self.pgid = None

    def restart(self) -> int:
        """Stop, start, and wait for the port. Returns the new pid."""
        self.stop()
        # A listener needs its port back; on Windows the close can lag the exit.
        deadline = time.monotonic() + KILL_GRACE_S
        while port_open(self.port) and time.monotonic() < deadline:
            time.sleep(POLL_S)
        self.start()
        self.wait_ready()
        assert self.proc is not None
        return self.proc.pid

    # -- readiness ---------------------------------------------------------

    def wait_ready(self) -> None:
        """Block until the server is ready: port open, then `--health` 2xx.

        Raises `RuntimeError` when the child exits first or the timeout
        elapses — with the tail of its own output attached, because a server
        that failed to bind has already said why.
        """
        deadline = time.monotonic() + self.timeout
        self._wait_port(deadline)
        if self.health is None or self.health == HEALTH_TCP_ONLY:
            return
        self._wait_health(deadline)

    def _die_if_exited(self, what: str) -> None:
        proc = self.proc
        if proc is not None and proc.poll() is not None:
            raise RuntimeError(
                f"[{self.label}] exited {proc.returncode} before {what}\n"
                + self.output_tail()
            )

    def _wait_port(self, deadline: float) -> None:
        print(
            f"with_server: [{self.label}] waiting for port {self.port}...", flush=True
        )
        while time.monotonic() < deadline:
            if port_open(self.port):
                print(f"with_server: [{self.label}] port {self.port} ready", flush=True)
                return
            self._die_if_exited(f"port {self.port} opened")
            time.sleep(POLL_S)
        raise RuntimeError(
            f"[{self.label}] port {self.port} not ready after {self.timeout:.0f}s\n"
            + self.output_tail()
        )

    def _wait_health(self, deadline: float) -> None:
        path = self.health
        assert path is not None
        print(f"with_server: [{self.label}] waiting for {path}...", flush=True)
        while time.monotonic() < deadline:
            status = health_probe(self.port, path)
            if status is not None and 200 <= status < 300:
                print(
                    f"with_server: [{self.label}] {path} answered {status}", flush=True
                )
                return
            if status in HEALTH_ROUTE_ABSENT:
                # No such route on this host. TCP readiness is all there is.
                print(
                    f"with_server: [{self.label}] {path} answered {status}; "
                    "falling back to TCP readiness",
                    flush=True,
                )
                return
            self._die_if_exited(f"{path} answered")
            time.sleep(POLL_S)
        raise RuntimeError(
            f"[{self.label}] {path} not healthy after {self.timeout:.0f}s\n"
            + self.output_tail()
        )

    # -- output ------------------------------------------------------------

    def _pump(self, stream, sink) -> None:  # type: ignore[no-untyped-def]
        """Copy one child stream to the terminal, line by line, forever.

        Nothing this loop does may abandon the pipe. `with stream:` closes the
        read end on the way out, and a closed read end is an EPIPE in the child
        on its very next write — so a pump that dies takes the server with it.
        (Cost one debugging round: vite prints `✓`, which a cp1252 stdout
        cannot encode, the `UnicodeEncodeError` killed this thread, and `vite
        build` then crashed with `EPIPE`. Hence both the broad `except` here and
        the UTF-8 reconfigure in `main`.)
        """
        prefix = f"[{self.label}] "
        with stream:
            for raw in iter(stream.readline, b""):
                line = raw.decode("utf-8", errors="replace").rstrip("\r\n")
                with self._lock:
                    self.tail.append(line)
                    if len(self.tail) > 200:
                        del self.tail[:100]
                try:
                    sink.write(prefix + line + "\n")
                    sink.flush()
                except Exception:  # noqa: BLE001 - never abandon the pipe
                    continue

    def output_tail(self, lines: int = 60) -> str:
        with self._lock:
            return "\n".join(self.tail[-lines:])

    def describe(self) -> dict[str, object]:
        proc = self.proc
        return {
            "index": self.index,
            "label": self.label,
            "port": self.port,
            "pid": None if proc is None else proc.pid,
            "running": proc is not None and proc.poll() is None,
        }


class ControlServer:
    """A one-line-JSON control channel over loopback TCP.

    A restart has to be done by whoever owns the process, and that is this
    script — the test only knows it wants one. A socket rather than a watched
    file so the reply can carry the result *after* the port is back, which is
    the whole point: the caller does not poll.
    """

    def __init__(self, servers: list[Server]) -> None:
        self.servers = servers
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.sock.bind(("127.0.0.1", 0))
        self.sock.listen(8)
        self.port = self.sock.getsockname()[1]
        self._stop = threading.Event()
        self._thread = threading.Thread(
            target=self._serve, daemon=True, name="with-server-control"
        )

    def start(self) -> None:
        self._thread.start()

    def close(self) -> None:
        self._stop.set()
        try:
            self.sock.close()
        except OSError:
            pass

    def _serve(self) -> None:
        while not self._stop.is_set():
            try:
                conn, _ = self.sock.accept()
            except OSError:
                return
            threading.Thread(target=self._session, args=(conn,), daemon=True).start()

    def _session(self, conn: socket.socket) -> None:
        with conn, conn.makefile("rwb") as stream:
            for raw in stream:
                try:
                    request = json.loads(raw.decode("utf-8"))
                except ValueError as error:
                    reply: dict[str, object] = {
                        "ok": False,
                        "error": f"bad json: {error}",
                    }
                else:
                    reply = self._handle(request)
                stream.write((json.dumps(reply) + "\n").encode("utf-8"))
                stream.flush()

    def _handle(self, request: dict[str, object]) -> dict[str, object]:
        op = request.get("op")
        if op == "status":
            return {"ok": True, "servers": [s.describe() for s in self.servers]}
        index = request.get("server", 0)
        if not isinstance(index, int) or not 0 <= index < len(self.servers):
            return {"ok": False, "error": f"no server {index!r}"}
        server = self.servers[index]
        try:
            if op == "stop":
                server.stop()
                return {"ok": True, "servers": [s.describe() for s in self.servers]}
            if op == "start":
                server.start()
                server.wait_ready()
                return {"ok": True, "pid": server.describe()["pid"]}
            if op == "restart":
                pid = server.restart()
                return {"ok": True, "pid": pid}
        except Exception as error:  # noqa: BLE001 - report, never take the harness down
            return {"ok": False, "error": str(error)}
        return {"ok": False, "error": f"unknown op {op!r}"}


def parse_env(pairs: list[str]) -> dict[str, str]:
    """Turn repeated `KEY=VALUE` flags into a mapping."""
    out: dict[str, str] = {}
    for pair in pairs:
        key, sep, value = pair.partition("=")
        if not sep or not key:
            raise SystemExit(f"with_server: --env expects KEY=VALUE, got {pair!r}")
        out[key] = value
    return out


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Start servers, run command, shut down"
    )
    parser.add_argument(
        "--server", action="append", required=True, help="Server command"
    )
    parser.add_argument(
        "--port", action="append", type=int, required=True, help="Port to await"
    )
    parser.add_argument(
        "--label", action="append", default=None, help="Log prefix per server"
    )
    parser.add_argument(
        "--health",
        action="append",
        default=None,
        help=f"HTTP readiness path per server ({HEALTH_TCP_ONLY!r} = TCP only)",
    )
    parser.add_argument(
        "--timeout", type=float, default=90.0, help="Seconds to await one port"
    )
    parser.add_argument(
        "--env", action="append", default=[], help="KEY=VALUE for every child"
    )
    parser.add_argument("--cwd", default=None, help="Working directory for every child")
    parser.add_argument(
        "--temp-dsh-home", action="store_true", help="Mint a temp $DSH_HOME"
    )
    parser.add_argument("--keep", action="store_true", help="Keep the temp $DSH_HOME")
    parser.add_argument(
        "--control-file", default=None, help="Where to write the control JSON"
    )
    parser.add_argument("command", nargs=argparse.REMAINDER, help="Command, after --")
    return parser


def run_command(command: list[str], cwd: str, env: dict[str, str]) -> int:
    """Run the `--` command in the foreground and return its exit code.

    The first element has to be resolved on `PATH` before `CreateProcess` sees
    it: the E2E's command is `npx playwright test`, and on Windows `npx` is
    `npx.cmd`, which raw `CreateProcess` cannot find (`WinError 2`). `which`
    finds it, and a full path to a `.cmd` does start. A name that resolves to
    nothing falls back to the shell, which is what a caller passing a shell
    builtin or an alias expects.
    """
    resolved = shutil.which(command[0], path=env.get("PATH"))
    if resolved is None:
        joined = (
            subprocess.list2cmdline(command)
            if IS_WINDOWS
            else " ".join(shlex.quote(part) for part in command)
        )
        return subprocess.run(  # noqa: S602 - a harness runs what it is told
            joined, shell=True, cwd=cwd, env=env, check=False
        ).returncode
    return subprocess.run(
        [resolved, *command[1:]], cwd=cwd, env=env, check=False
    ).returncode


def use_utf8_output() -> None:
    """Make this process's own streams UTF-8, replacing what they cannot encode.

    Child output is arbitrary text — vite's `✓`, the CLI's em dashes — and on
    Windows Python's stdout defaults to the ANSI codepage, where re-emitting it
    raises. Replacement characters in a log are fine; a raise is not.
    """
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is None:
            continue
        try:
            reconfigure(encoding="utf-8", errors="replace")
        except (ValueError, OSError):
            pass


def main(argv: list[str] | None = None) -> int:
    use_utf8_output()
    args = build_parser().parse_args(argv)

    command = list(args.command)
    if command and command[0] == "--":
        command = command[1:]
    if not command:
        print("with_server: no command specified after --", file=sys.stderr)
        return 2
    if len(args.server) != len(args.port):
        print("with_server: --server and --port counts must match", file=sys.stderr)
        return 2
    labels = args.label or []
    if labels and len(labels) != len(args.server):
        print("with_server: --label count must match --server", file=sys.stderr)
        return 2
    healths = args.health or []
    if healths and len(healths) != len(args.server):
        print("with_server: --health count must match --server", file=sys.stderr)
        return 2

    cwd = (
        str(Path(args.cwd).resolve())
        if args.cwd
        else str(Path(__file__).resolve().parent.parent)
    )

    env = dict(os.environ)
    temp_home: str | None = None
    if args.temp_dsh_home:
        temp_home = tempfile.mkdtemp(prefix="mmt-e2e-home-")
        env["DSH_HOME"] = temp_home
        print(f"with_server: DSH_HOME={temp_home}", flush=True)
    # Explicit --env wins, so a caller can point DSH_HOME at a kept home.
    env.update(parse_env(args.env))

    servers = [
        Server(
            index=i,
            label=labels[i] if labels else f"server-{i}",
            cmd=cmd,
            port=args.port[i],
            cwd=cwd,
            env=env,
            timeout=args.timeout,
            health=healths[i] if healths else None,
        )
        for i, cmd in enumerate(args.server)
    ]

    control = ControlServer(servers)
    control.start()

    own_control_file = args.control_file is None
    control_file = Path(
        args.control_file
        or Path(tempfile.mkdtemp(prefix="mmt-e2e-control-"))
        / "with_server.control.json"
    ).resolve()
    control_file.parent.mkdir(parents=True, exist_ok=True)
    env["WITH_SERVER_CONTROL"] = str(control_file)

    code = 1
    try:
        for server in servers:
            server.start()
        for server in servers:
            server.wait_ready()

        control_file.write_text(
            json.dumps(
                {
                    "controlPort": control.port,
                    "dshHome": env.get("DSH_HOME"),
                    "servers": [s.describe() for s in servers],
                },
                indent=2,
            ),
            encoding="utf-8",
        )
        print(f"with_server: control {control_file} (port {control.port})", flush=True)

        print(f"with_server: running: {' '.join(command)}", flush=True)
        code = run_command(command, cwd, env)
    except RuntimeError as error:
        print(f"with_server: {error}", file=sys.stderr, flush=True)
        code = 1
    except KeyboardInterrupt:
        code = 130
    finally:
        control.close()
        for server in reversed(servers):
            server.stop()
        if own_control_file:
            shutil.rmtree(control_file.parent, ignore_errors=True)
        if temp_home is not None:
            if args.keep:
                print(f"with_server: keeping DSH_HOME={temp_home}", flush=True)
            else:
                shutil.rmtree(temp_home, ignore_errors=True)
                print(f"with_server: removed DSH_HOME={temp_home}", flush=True)
    return code


if __name__ == "__main__":
    sys.exit(main())
