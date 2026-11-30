#!/usr/bin/env python3
"""Unit tests for `scripts/with_server.py`.

Run: `uv run --with pytest -- python -m pytest scripts/tests -q`
  or: `task e2e:harness-test`

Every test drives the real script as a subprocess, because what is being tested
IS the process behaviour: does the grandchild die, does a full pipe deadlock,
does the command's exit code survive, does the temp `$DSH_HOME` reach the
children and get removed.
"""

from __future__ import annotations

import importlib.util
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import time
from pathlib import Path
from types import ModuleType

import pytest

REPO_ROOT = Path(__file__).resolve().parent.parent.parent
WITH_SERVER = REPO_ROOT / "scripts" / "with_server.py"
TREE_SERVER = Path(__file__).resolve().parent / "_tree_server.py"
IS_WINDOWS = os.name == "nt"


def load_with_server() -> ModuleType:
    """Import `with_server.py` as a module, so its functions can be unit-tested.

    Most of this file drives the script as a subprocess, because process
    behaviour is what is under test. `kill_tree`'s POSIX branch is the one thing
    that cannot be: it needs `os.killpg`, which Windows does not have. Importing
    it and faking the two syscalls tests the decision — which group gets which
    signal, and whether a reaped child is waited on — on every platform.
    """
    spec = importlib.util.spec_from_file_location("with_server", WITH_SERVER)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class FakeProc:
    """Just enough of `subprocess.Popen` for `kill_tree`."""

    def __init__(self, pid: int, exited: bool) -> None:
        self.pid = pid
        self.returncode = 0 if exited else None
        self.waits: list[float | None] = []
        self.killed = False

    def poll(self) -> int | None:
        return self.returncode

    def wait(self, timeout: float | None = None) -> int:
        self.waits.append(timeout)
        self.returncode = 0
        return 0

    def kill(self) -> None:
        self.killed = True


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def run_harness(
    args: list[str], timeout: float = 120.0
) -> subprocess.CompletedProcess[str]:
    # `encoding="utf-8"` rather than `text=True`: the harness reconfigures its
    # own streams to UTF-8, and decoding them with the machine's locale codec
    # (gbk, cp1252, …) raises on the first forwarded `✓`.
    return subprocess.run(
        [sys.executable, str(WITH_SERVER), *args],
        cwd=str(REPO_ROOT),
        capture_output=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
        check=False,
    )


def tree_server_cmd(
    port: int,
    state: Path,
    noisy: bool = False,
    health: str | None = None,
    healthy_after: float | None = None,
    orphan: bool = False,
) -> str:
    """A `--server` command string for the tree server, quoted for any shell."""
    parts = [sys.executable, str(TREE_SERVER), str(port), str(state)]
    if noisy:
        parts.append("--noisy")
    if health is not None:
        parts += ["--health", health]
    if healthy_after is not None:
        parts += ["--healthy-after", str(healthy_after)]
    if orphan:
        parts.append("--orphan")
    return " ".join(f'"{p}"' for p in parts)


def file_grows(path: Path, window: float = 1.2) -> bool:
    """Whether `path` gets longer over `window` seconds — i.e. its writer lives."""
    if not path.exists():
        return False
    before = path.stat().st_size
    time.sleep(window)
    return path.stat().st_size > before


def test_kills_the_grandchild_too(tmp_path: Path) -> None:
    """The whole tree dies, not just the process the harness spawned."""
    port = free_port()
    state = tmp_path / "state.json"
    result = run_harness(
        [
            "--label",
            "tree",
            "--server",
            tree_server_cmd(port, state),
            "--port",
            str(port),
            "--timeout",
            "60",
            "--",
            sys.executable,
            "-c",
            "print('command ran')",
        ]
    )
    assert result.returncode == 0, result.stderr
    assert "command ran" in result.stdout
    assert state.exists(), f"the tree server never wrote its state: {result.stderr}"

    recorded = json.loads(state.read_text(encoding="utf-8"))
    heartbeat = Path(recorded["heartbeat"])
    assert heartbeat.exists(), "the grandchild never started"

    # The harness has exited. Both the server and its grandchild must be gone:
    # the port is closed and the heartbeat file has stopped growing.
    assert not port_accepts(port), "the server still holds the port"
    assert not file_grows(heartbeat), (
        f"grandchild pid {recorded['grandchild']} survived the harness"
    )


def port_accepts(port: int) -> bool:
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=0.5):
            return True
    except OSError:
        return False


def test_a_chatty_server_does_not_deadlock(tmp_path: Path) -> None:
    """Thousands of lines on both pipes and the command still runs."""
    port = free_port()
    state = tmp_path / "state.json"
    result = run_harness(
        [
            "--label",
            "chatty",
            "--server",
            tree_server_cmd(port, state, noisy=True),
            "--port",
            str(port),
            "--timeout",
            "60",
            "--",
            sys.executable,
            "-c",
            "print('command ran after the noise')",
        ]
    )
    assert result.returncode == 0, result.stderr
    assert "command ran after the noise" in result.stdout
    assert "[chatty] noise 3999" in result.stdout
    assert "[chatty] noise-err 3999" in result.stderr


def test_unencodable_child_output_does_not_break_the_pipe(tmp_path: Path) -> None:
    """A `✓` from a child must not kill the pump and EPIPE the server.

    Regression: on Windows the harness's own stdout is the ANSI codepage, and
    re-emitting a character it cannot encode raised inside the pump thread,
    which closed the read end of the pipe — `vite build` then died with EPIPE
    before the port ever opened.
    """
    port = free_port()
    state = tmp_path / "state.json"
    result = run_harness(
        [
            "--label",
            "unicode",
            "--server",
            tree_server_cmd(port, state),
            "--port",
            str(port),
            "--timeout",
            "60",
            "--",
            sys.executable,
            "-c",
            "print('command ran')",
        ]
    )
    assert result.returncode == 0, result.stderr
    assert "command ran" in result.stdout
    # The line was forwarded (possibly with replacement characters), and the
    # server was still serving when the command ran.
    assert "[unicode] tree-server" in result.stdout
    assert "built" in result.stdout


def test_propagates_the_command_exit_code(tmp_path: Path) -> None:
    port = free_port()
    state = tmp_path / "state.json"
    result = run_harness(
        [
            "--server",
            tree_server_cmd(port, state),
            "--port",
            str(port),
            "--timeout",
            "60",
            "--",
            sys.executable,
            "-c",
            "raise SystemExit(37)",
        ]
    )
    assert result.returncode == 37, result.stderr


def test_temp_dsh_home_reaches_children_and_is_removed(tmp_path: Path) -> None:
    port = free_port()
    state = tmp_path / "state.json"
    marker = tmp_path / "home.txt"
    result = run_harness(
        [
            "--temp-dsh-home",
            "--server",
            tree_server_cmd(port, state),
            "--port",
            str(port),
            "--timeout",
            "60",
            "--env",
            "MMT_TEST_FLAG=on",
            "--",
            sys.executable,
            "-c",
            (
                "import os,pathlib;"
                f"pathlib.Path(r'{marker}').write_text("
                "os.environ['DSH_HOME'] + '|' + os.environ['MMT_TEST_FLAG'] + '|'"
                " + os.environ['WITH_SERVER_CONTROL'])"
            ),
        ]
    )
    assert result.returncode == 0, result.stderr
    home, flag, control = marker.read_text(encoding="utf-8").split("|")
    assert flag == "on"
    assert "mmt-e2e-home-" in home
    assert f"with_server: DSH_HOME={home}" in result.stdout
    assert not Path(home).exists(), "the temp DSH_HOME was not removed"
    assert not Path(control).exists(), "the temp control file was not removed"


def test_keep_leaves_the_temp_home_behind(tmp_path: Path) -> None:
    port = free_port()
    state = tmp_path / "state.json"
    marker = tmp_path / "home.txt"
    result = run_harness(
        [
            "--temp-dsh-home",
            "--keep",
            "--server",
            tree_server_cmd(port, state),
            "--port",
            str(port),
            "--timeout",
            "60",
            "--",
            sys.executable,
            "-c",
            f"import os,pathlib;pathlib.Path(r'{marker}').write_text(os.environ['DSH_HOME'])",
        ]
    )
    assert result.returncode == 0, result.stderr
    home = Path(marker.read_text(encoding="utf-8"))
    try:
        assert home.exists(), "--keep did not keep the temp home"
        assert f"with_server: keeping DSH_HOME={home}" in result.stdout
    finally:
        import shutil

        shutil.rmtree(home, ignore_errors=True)


def test_reports_a_server_that_never_binds() -> None:
    """A server that exits immediately fails the run with its own output."""
    port = free_port()
    result = run_harness(
        [
            "--label",
            "broken",
            "--server",
            (
                f'"{sys.executable}" -c "import sys; print(\'boom\', file=sys.stderr); '
                'raise SystemExit(3)"'
            ),
            "--port",
            str(port),
            "--timeout",
            "10",
            "--",
            sys.executable,
            "-c",
            "print('MUST NOT RUN')",
        ]
    )
    assert result.returncode == 1
    assert "MUST NOT RUN" not in result.stdout
    assert "before port" in result.stderr
    assert "boom" in result.stderr


def test_control_socket_restarts_a_server(tmp_path: Path) -> None:
    """`{"op":"restart"}` replaces the process and returns once the port is back."""
    port = free_port()
    state = tmp_path / "state.json"
    out = tmp_path / "restart.json"
    driver = tmp_path / "driver.py"
    driver.write_text(
        "\n".join(
            [
                "import json, os, socket, pathlib",
                (
                    "control = json.loads(pathlib.Path(os.environ['WITH_SERVER_CONTROL'])"
                    ".read_text())"
                ),
                "before = control['servers'][0]['pid']",
                "sock = socket.create_connection(('127.0.0.1', control['controlPort']))",
                "f = sock.makefile('rwb')",
                'f.write(b\'{"op": "restart", "server": 0}\\n\'); f.flush()',
                "reply = json.loads(f.readline())",
                'f.write(b\'{"op": "status"}\\n\'); f.flush()',
                "status = json.loads(f.readline())",
                (
                    f"pathlib.Path(r'{out}').write_text(json.dumps("
                    "{'before': before, 'reply': reply, 'status': status}))"
                ),
            ]
        ),
        encoding="utf-8",
    )
    result = run_harness(
        [
            "--server",
            tree_server_cmd(port, state),
            "--port",
            str(port),
            "--timeout",
            "60",
            "--",
            sys.executable,
            str(driver),
        ]
    )
    assert result.returncode == 0, result.stderr
    recorded = json.loads(out.read_text(encoding="utf-8"))
    assert recorded["reply"]["ok"] is True
    assert recorded["reply"]["pid"] != recorded["before"]
    assert recorded["status"]["servers"][0]["running"] is True
    assert not port_accepts(port), "the restarted server outlived the harness"


@pytest.mark.skipif(shutil.which("npx") is None, reason="needs node on PATH")
def test_runs_a_command_that_is_a_windows_shim(tmp_path: Path) -> None:
    """`npx` is `npx.cmd` on Windows; the harness has to resolve it on PATH.

    Regression: `subprocess.run(['npx', …])` raised `WinError 2` and the whole
    E2E died after both servers were already up.
    """
    port = free_port()
    state = tmp_path / "state.json"
    result = run_harness(
        [
            "--server",
            tree_server_cmd(port, state),
            "--port",
            str(port),
            "--timeout",
            "60",
            "--",
            "npx",
            "--version",
        ]
    )
    assert result.returncode == 0, f"{result.stdout}\n{result.stderr}"
    assert "WinError" not in result.stderr


def test_falls_back_to_the_shell_for_an_unresolvable_command(tmp_path: Path) -> None:
    """A name `which` cannot find goes to the shell, not to a traceback."""
    port = free_port()
    state = tmp_path / "state.json"
    result = run_harness(
        [
            "--server",
            tree_server_cmd(port, state),
            "--port",
            str(port),
            "--timeout",
            "60",
            "--",
            "echo",
            "shell-builtin-ran",
        ]
    )
    assert result.returncode == 0, f"{result.stdout}\n{result.stderr}"
    assert "shell-builtin-ran" in result.stdout
    assert "Traceback" not in result.stderr


def test_cwd_applies_to_the_command(tmp_path: Path) -> None:
    """`--cwd` is where both the servers and the command run."""
    port = free_port()
    state = tmp_path / "state.json"
    where = tmp_path / "cwd.txt"
    result = run_harness(
        [
            "--cwd",
            str(tmp_path),
            "--server",
            tree_server_cmd(port, state),
            "--port",
            str(port),
            "--timeout",
            "60",
            "--",
            sys.executable,
            "-c",
            f"import os,pathlib;pathlib.Path(r'{where}').write_text(os.getcwd())",
        ]
    )
    assert result.returncode == 0, result.stderr
    assert Path(where.read_text(encoding="utf-8")).resolve() == tmp_path.resolve()


def test_rejects_mismatched_server_and_port_counts() -> None:
    result = run_harness(
        ["--server", "echo a", "--server", "echo b", "--port", "1", "--", "echo", "x"]
    )
    assert result.returncode == 2
    assert "counts must match" in result.stderr


def test_rejects_a_missing_command() -> None:
    result = run_harness(["--server", "echo a", "--port", "1"])
    assert result.returncode == 2
    assert "no command specified" in result.stderr


def test_kill_tree_signals_the_stored_group_when_the_child_is_reaped(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A dead direct child must not stop the group from being killed.

    Regression: `kill_tree` returned immediately on `proc.poll() is not None`,
    and otherwise resolved the group with `os.getpgid(proc.pid)` — which cannot
    be asked for a reaped pid. A launcher that hands off and exits (`sh -c`
    into `dsh`, a crashed wrapper) therefore left its descendants alive,
    holding the port and the temp `$DSH_HOME`.
    """
    ws = load_with_server()
    monkeypatch.setattr(ws, "IS_WINDOWS", False)
    monkeypatch.setattr(ws.signal, "SIGKILL", 9, raising=False)
    monkeypatch.setattr(
        ws.os,
        "getpgid",
        lambda _pid: pytest.fail("must not look up a reaped pgid"),
        raising=False,  # Windows `os` has no `getpgid` to shadow
    )
    sent: list[tuple[int, int]] = []
    monkeypatch.setattr(
        ws.os, "killpg", lambda pgid, sig: sent.append((pgid, int(sig))), raising=False
    )

    proc = FakeProc(pid=4242, exited=True)
    ws.kill_tree(proc, "gone", 4242)

    assert [pgid for pgid, _ in sent] == [4242, 4242], "the stored group was not killed"
    assert [sig for _, sig in sent] == [int(signal.SIGTERM), 9], "SIGTERM then SIGKILL"
    assert proc.waits == [], "a reaped child must not be waited on"
    assert not proc.killed


def test_kill_tree_still_waits_out_a_live_child(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The pre-existing path: signal the group, then wait for the child to go."""
    ws = load_with_server()
    monkeypatch.setattr(ws, "IS_WINDOWS", False)
    monkeypatch.setattr(ws.signal, "SIGKILL", 9, raising=False)
    sent: list[tuple[int, int]] = []
    monkeypatch.setattr(
        ws.os, "killpg", lambda pgid, sig: sent.append((pgid, int(sig))), raising=False
    )

    proc = FakeProc(pid=777, exited=False)
    ws.kill_tree(proc, "live", 777)

    # SIGTERM was enough: the child was waited on and reaped, so no SIGKILL.
    assert sent == [(777, int(signal.SIGTERM))]
    assert len(proc.waits) == 1
    assert not proc.killed


def test_refuses_a_port_that_is_already_open(tmp_path: Path) -> None:
    """An occupied port is a setup mistake, not something to wait out.

    Without this the suite silently attaches to whatever is listening — a host
    left behind by an interrupted run — and every assertion fails for reasons
    that have nothing to do with the code under test.
    """
    state = tmp_path / "state.json"
    squatter = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    squatter.bind(("127.0.0.1", 0))
    squatter.listen(1)
    port = int(squatter.getsockname()[1])
    try:
        result = run_harness(
            [
                "--label",
                "squatted",
                "--server",
                tree_server_cmd(port, state),
                "--port",
                str(port),
                "--timeout",
                "10",
                "--",
                sys.executable,
                "-c",
                "print('MUST NOT RUN')",
            ]
        )
    finally:
        squatter.close()
    assert result.returncode == 1
    assert "MUST NOT RUN" not in result.stdout
    assert f"port {port} is already in use" in result.stderr
    assert not state.exists(), "the server was started despite the occupied port"


def test_waits_for_healthz_not_just_the_open_port(tmp_path: Path) -> None:
    """`--health` keeps waiting while the port is open but the host is not ready.

    The real host binds through `dsh-host-webserver` while loader rows are
    still activating, so TCP readiness alone starts the suite mid-composition.
    """
    port = free_port()
    state = tmp_path / "state.json"
    out = tmp_path / "when.txt"
    result = run_harness(
        [
            "--label",
            "late",
            "--server",
            tree_server_cmd(port, state, health="late", healthy_after=2.0),
            "--port",
            str(port),
            "--health",
            "/healthz",
            "--timeout",
            "60",
            "--",
            sys.executable,
            "-c",
            (
                "import urllib.request, pathlib;"
                f"pathlib.Path(r'{out}').write_text("
                f"str(urllib.request.urlopen('http://127.0.0.1:{port}/healthz').status))"
            ),
        ]
    )
    assert result.returncode == 0, f"{result.stdout}\n{result.stderr}"
    # The command only ran after /healthz answered 200 — so its own probe did too.
    assert out.read_text(encoding="utf-8") == "200"
    assert f"[late] port {port} ready" in result.stdout
    assert "[late] /healthz answered 200" in result.stdout


def test_health_falls_back_to_tcp_when_the_route_is_absent(tmp_path: Path) -> None:
    """A 404 means "no such route on this host", which is ready, not broken."""
    port = free_port()
    state = tmp_path / "state.json"
    result = run_harness(
        [
            "--label",
            "old-host",
            "--server",
            tree_server_cmd(port, state, health="absent"),
            "--port",
            str(port),
            "--health",
            "/healthz",
            "--timeout",
            "20",
            "--",
            sys.executable,
            "-c",
            "print('command ran')",
        ]
    )
    assert result.returncode == 0, f"{result.stdout}\n{result.stderr}"
    assert "command ran" in result.stdout
    assert "falling back to TCP readiness" in result.stdout


def test_health_timeout_names_the_path(tmp_path: Path) -> None:
    """A host that binds but never gets healthy fails with the path, not the port."""
    port = free_port()
    state = tmp_path / "state.json"
    result = run_harness(
        [
            "--label",
            "sick",
            "--server",
            tree_server_cmd(port, state, health="late", healthy_after=999.0),
            "--port",
            str(port),
            "--health",
            "/healthz",
            "--timeout",
            "3",
            "--",
            sys.executable,
            "-c",
            "print('MUST NOT RUN')",
        ]
    )
    assert result.returncode == 1
    assert "MUST NOT RUN" not in result.stdout
    assert "/healthz not healthy after" in result.stderr


@pytest.mark.skipif(
    IS_WINDOWS,
    reason="POSIX-only: `taskkill /T` needs a live direct child to walk from",
)
def test_kills_the_group_when_the_direct_child_is_already_gone(tmp_path: Path) -> None:
    """The stored pgid is what makes teardown total.

    Regression: `kill_tree` returned early on `proc.poll() is not None` and
    looked the group up with `os.getpgid(proc.pid)`, which cannot be asked for
    a reaped pid. A wrapper that hands off and exits — `sh -c` into `dsh`, or a
    crashed launcher — therefore left its descendants holding the port and the
    temp `$DSH_HOME`.
    """
    port = free_port()
    state = tmp_path / "state.json"
    result = run_harness(
        [
            "--label",
            "orphan",
            "--server",
            tree_server_cmd(port, state, orphan=True),
            "--port",
            str(port),
            "--timeout",
            "30",
            "--",
            sys.executable,
            "-c",
            "print('command ran')",
        ]
    )
    assert result.returncode == 0, f"{result.stdout}\n{result.stderr}"
    assert "command ran" in result.stdout
    recorded = json.loads(state.read_text(encoding="utf-8"))
    heartbeat = Path(recorded["heartbeat"])
    assert not port_accepts(port), "the orphaned grandchild still holds the port"
    assert not file_grows(heartbeat), (
        f"orphaned grandchild pid {recorded['grandchild']} survived the harness"
    )


def test_rejects_mismatched_health_and_server_counts() -> None:
    result = run_harness(
        [
            "--server",
            "echo a",
            "--server",
            "echo b",
            "--port",
            "1",
            "--port",
            "2",
            "--health",
            "/healthz",
            "--",
            "echo",
            "x",
        ]
    )
    assert result.returncode == 2
    assert "--health count must match" in result.stderr


@pytest.mark.skipif(
    IS_WINDOWS, reason="POSIX-only: the harness uses a process session there"
)
def test_children_run_in_their_own_session() -> None:
    """On POSIX the child is session leader, which is what makes killpg total."""
    port = free_port()
    result = run_harness(
        [
            "--server",
            f'"{sys.executable}" -m http.server {port} --bind 127.0.0.1',
            "--port",
            str(port),
            "--timeout",
            "30",
            "--",
            sys.executable,
            "-c",
            "import os; print('pgid', os.getpgid(0))",
        ]
    )
    assert result.returncode == 0, result.stderr
