#!/usr/bin/env python3
"""Compile and run the ESP32 firmware's host-mode C unit tests.

Every test here exercises a piece of the firmware that is pure enough to
build without ESP-IDF — it includes or links the shipping source, never a
transcription of it. That constraint is what the tests are for: a copied
function body proves only that the copy is self-consistent, and the
reassembly cap had already drifted 64 KB / 128 KB before this task existed.

Two tests build against nanopb: `chat_ring` needs only the generated types,
`wire_clamp` also links the runtime and the generated descriptors. The
runtime comes from ESP-IDF's component manager (`managed_components/`, which
any `run_idf.py build` or `reconfigure` populates); without it those two FAIL
rather than skip, because a test that skips is a gap nobody sees.

`test_fixtures_roundtrip.c` is deliberately NOT here: it is the C leg of
`scripts/test-cross-language.py`, which builds and runs it against the
fixture corpus.

Usage:
  uv run python clients/esp32/tools/run_host_tests.py
"""

from __future__ import annotations

import os
import shlex
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ESP32 = Path(__file__).resolve().parent.parent
COMPONENTS = ESP32 / "components"

TRANSPORT_INC = COMPONENTS / "transport" / "include"
STATE_INC = COMPONENTS / "state" / "include"
CHAT_INC = COMPONENTS / "chat" / "include"
PROTO_GEN = COMPONENTS / "transport" / "generated" / "proto"

# Same candidates as `scripts/test-cross-language.py`.
NANOPB_ROOT = next(
    (
        p
        for p in (
            ESP32 / "managed_components" / "nikas-belogolov__nanopb",
            ESP32 / "managed_components" / "espressif__nanopb",
        )
        if p.is_dir()
    ),
    None,
)
NANOPB_INC = [NANOPB_ROOT, NANOPB_ROOT / "include"] if NANOPB_ROOT else []
NANOPB_SRC = (
    [NANOPB_ROOT / "pb_common.c", NANOPB_ROOT / "pb_decode.c"] if NANOPB_ROOT else []
)

# (name, [sources], [include dirs])
TESTS: list[tuple[str, list[Path], list[Path]]] = [
    (
        "display_state",
        [COMPONENTS / "state" / "test" / "test_display_state.c"],
        [STATE_INC, TRANSPORT_INC],
    ),
    (
        "offline_queue",
        [
            COMPONENTS / "transport" / "test" / "test_offline_queue.c",
            COMPONENTS / "transport" / "offline_queue.c",
        ],
        [TRANSPORT_INC],
    ),
    (
        "reassembly_cap",
        [COMPONENTS / "transport" / "test" / "test_reassembly_cap.c"],
        [TRANSPORT_INC],
    ),
    (
        "reconnect_backoff",
        [COMPONENTS / "transport" / "test" / "test_reconnect_backoff.c"],
        [TRANSPORT_INC],
    ),
    (
        "chat_ring",
        [
            COMPONENTS / "chat" / "test" / "test_chat_ring.c",
            COMPONENTS / "chat" / "chat_ring.c",
        ],
        [CHAT_INC, TRANSPORT_INC, PROTO_GEN, *NANOPB_INC],
    ),
    (
        "wire_clamp",
        [
            COMPONENTS / "transport" / "test" / "test_wire_clamp.c",
            COMPONENTS / "transport" / "wire_clamp.c",
            *sorted(PROTO_GEN.rglob("*.pb.c")),
            *NANOPB_SRC,
        ],
        [TRANSPORT_INC, PROTO_GEN, *NANOPB_INC],
    ),
]
NEEDS_NANOPB = {"chat_ring", "wire_clamp"}


def host_compiler() -> list[str] | None:
    """A compiler that emits binaries THIS machine can execute.

    Same probe as `scripts/test-cross-language.py`: not the xtensa
    cross-compiler, which would build these fine and then hand us an ELF the
    host cannot run. `zig cc` is last but is the only candidate sufficient on
    its own — it bundles a libc, where a bare LLVM on Windows targets MSVC and
    cannot find `stdio.h` unless Visual Studio is also installed.
    """
    env_cc = os.environ.get("CC", "").strip()
    if env_cc:
        parts = shlex.split(env_cc)
        if parts and shutil.which(parts[0]):
            return parts
    for cand in ("cc", "gcc", "clang"):
        if shutil.which(cand):
            return [cand]
    if shutil.which("zig"):
        return ["zig", "cc"]
    return None


def main() -> int:
    cc = host_compiler()
    if cc is None:
        print("FAIL: no host C compiler (set $CC, or install gcc/clang/zig)")
        return 1
    print(f"host compiler: {' '.join(cc)}\n")

    failures: list[str] = []
    with tempfile.TemporaryDirectory() as tmpdir:
        for name, sources, includes in TESTS:
            if name in NEEDS_NANOPB and NANOPB_ROOT is None:
                failures.append(
                    f"{name}: nanopb runtime missing under clients/esp32/managed_components/ "
                    "(run `clients/esp32/tools/run_idf.py reconfigure`)"
                )
                continue
            out = Path(tmpdir) / (f"{name}.exe" if os.name == "nt" else name)
            cmd = [
                *cc,
                "-O1",
                "-g",
                "-std=c11",
                "-Wall",
                "-Wextra",
                "-Werror",
                *(f"-I{d}" for d in includes),
                *(str(s) for s in sources),
                "-o",
                str(out),
            ]
            print(f"[{name}] build")
            if subprocess.call(cmd) != 0:
                failures.append(f"{name}: build failed")
                continue
            print(f"[{name}] run")
            if subprocess.call([str(out)]) != 0:
                failures.append(f"{name}: assertions failed")
            print()

    if failures:
        print(f"FAIL: {len(failures)} of {len(TESTS)} host test(s) failed")
        for f in failures:
            print(f"  - {f}")
        return 1
    print(f"All {len(TESTS)} host test binaries passed.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
