#!/usr/bin/env python3
"""Renderer coverage lint — drift sentinel for the silent-drop bug class.

For each renderer (Phone / Wear / PWA / ESP32), statically check that:

1. **Component coverage** — every variant in `ComponentDef.component` oneof
   has a dispatch branch in the renderer.
2. **Field coverage** — every proto field on each *Component message is
   referenced in the renderer's render path (so adding a field forces a
   renderer update or an explicit allowlist entry).
3. **Modifier coverage** — every Modifier field is referenced in the
   renderer's `resolveModifier` / style-mapping helper.

This is a STATIC ANALYSIS over source — no test framework, no AVDs.
Catches the entire silent-drop class in seconds.

Runs locally as a developer tool, on demand via `task protocol:lint-coverage`
(`--strict`). Not wired as a hard PR gate.
Allowlist exceptions live in `coverage-allowlist.yaml` with a documented
reason per entry.

Usage:
  uv run python shared/protocol/scripts/lint-renderer-coverage.py
  uv run python shared/protocol/scripts/lint-renderer-coverage.py --strict
    # exit 1 on any unallowed gap
"""

from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

try:
    import yaml
except ImportError:
    print("error: PyYAML not installed (uv sync)", file=sys.stderr)
    sys.exit(1)

ROOT = Path(__file__).resolve().parents[3]
PROTO = ROOT / "shared" / "protocol" / "proto" / "moumantai" / "v1" / "components.proto"
ALLOWLIST = Path(__file__).resolve().parent / "coverage-allowlist.yaml"

# ---------------------------------------------------------------------------
# Renderer source roots
# ---------------------------------------------------------------------------

RENDERERS = {
    "phone": {
        "roots": [
            ROOT
            / "clients"
            / "android"
            / "app"
            / "src"
            / "main"
            / "java"
            / "com"
            / "moumantai"
            / "client"
            / "renderer",
        ],
        "globs": ["**/*.kt"],
        # Kotlin from Wire preserves snake_case → we look for c.font_weight style.
        "case": "snake",
        "router": "RenderNode.kt",
        "dispatch": r"def\.(\w+)\s*!=\s*null\s*->\s*(\w+)\s*\(",
        "defines": r"\bfun\s+{fn}\s*\(",
        "router_case": "snake",
    },
    "wear": {
        "roots": [
            ROOT
            / "clients"
            / "wear-os"
            / "app"
            / "src"
            / "main"
            / "java"
            / "com"
            / "moumantai"
            / "wear"
            / "renderer",
        ],
        "globs": ["**/*.kt"],
        "case": "snake",
        "router": "RenderNode.kt",
        "dispatch": r"def\.(\w+)\s*!=\s*null\s*->\s*(\w+)\s*\(",
        "defines": r"\bfun\s+{fn}\s*\(",
        "router_case": "snake",
    },
    "pwa": {
        "roots": [
            ROOT / "clients" / "pwa" / "src" / "renderer",
        ],
        "globs": ["**/*.ts", "**/*.tsx"],
        # protobuf-es generates camelCase TS names.
        "case": "camel",
        "router": "RenderNode.tsx",
        "dispatch": r"case '(\w+)':\s*return\s*<\s*(\w+)",
        "defines": r"\bfunction\s+{fn}\s*\(",
        # protobuf-es names the oneof CASE in camelCase too (`topBar`).
        "router_case": "camel",
    },
    "esp32": {
        "roots": [
            ROOT / "clients" / "esp32" / "components" / "renderer",
        ],
        "globs": ["**/*.c", "**/*.h"],
        # nanopb generates snake_case C field names.
        "case": "snake",
        "router": "render_node.c",
        "dispatch": (
            r"case moumantai_v1_ComponentDef_(\w+)_tag:\s*(?:\{)?\s*"
            r"return\s+(render_\w+)\s*\("
        ),
        # A C definition, not a call or an `extern` prototype: return type,
        # then the name, at the start of a line.
        "defines": r"^[A-Za-z_][\w \t*]*\b{fn}\s*\(",
        "router_case": "snake",
    },
}

# ---------------------------------------------------------------------------
# Proto parser (regex-based — handles components.proto's shape)
# ---------------------------------------------------------------------------


def snake_to_camel(s: str) -> str:
    parts = s.split("_")
    return parts[0] + "".join(p.capitalize() for p in parts[1:])


def parse_proto(text: str) -> dict:
    """Return {variants: [(case_name, message_name)], messages: {msg: [field, ...]}}.

    Skips field 200 (modifier) and the `id` field on ComponentDef.
    """
    # Strip line comments.
    text = re.sub(r"//.*$", "", text, flags=re.MULTILINE)

    # Find ComponentDef oneof — search directly for the oneof block since
    # nested-brace matching with regex is brittle.
    variants: list[tuple[str, str]] = []
    oneof_match = re.search(r"oneof\s+component\s*\{(.+?)\n  \}", text, re.DOTALL)
    if oneof_match:
        for m in re.finditer(r"(\w+)\s+(\w+)\s*=\s*\d+\s*;", oneof_match.group(1)):
            msg_type, case_name = m.group(1), m.group(2)
            variants.append((case_name, msg_type))

    # Find every message: field list.
    messages: dict[str, list[str]] = {}
    for m in re.finditer(r"message\s+(\w+)\s*\{(.+?)\n\}", text, re.DOTALL):
        name, body = m.group(1), m.group(2)
        fields: list[str] = []
        for f in re.finditer(
            r"(?:optional\s+|repeated\s+)?[\w.]+\s+(\w+)\s*=\s*(\d+)\s*;",
            body,
        ):
            field_name, tag = f.group(1), int(f.group(2))
            if tag == 200:
                continue  # skip Modifier field
            fields.append(field_name)
        messages[name] = fields

    return {"variants": variants, "messages": messages}


# ---------------------------------------------------------------------------
# Renderer scanner
# ---------------------------------------------------------------------------


def strip_comments(text: str) -> str:
    """Drop `//` and `/* */` comments, keeping string literals intact.

    A field named in prose is not a field the renderer reads. Before this
    stripping the lint could not fail: `interactive.c`'s comment "the
    intent-driven model (emphasis/tone) is not consumed here" was itself the
    match that made `ButtonComponent.emphasis` look covered. String literals
    stay, because the oneof case labels ride in them (`case 'text':`).
    """
    out: list[str] = []
    i, n = 0, len(text)
    quote: str | None = None
    while i < n:
        ch = text[i]
        if quote is not None:
            out.append(ch)
            if ch == "\\" and i + 1 < n:
                out.append(text[i + 1])
                i += 2
                continue
            if ch == quote:
                quote = None
            i += 1
            continue
        if ch in "\"'`":
            quote = ch
            out.append(ch)
            i += 1
            continue
        if ch == "/" and i + 1 < n and text[i + 1] == "/":
            while i < n and text[i] != "\n":
                i += 1
            continue
        if ch == "/" and i + 1 < n and text[i + 1] == "*":
            i += 2
            while i + 1 < n and not (text[i] == "*" and text[i + 1] == "/"):
                i += 1
            i += 2
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def load_renderer_files(renderer_key: str) -> dict[str, str]:
    """Every comment-stripped source file under the renderer's roots, by path."""
    info = RENDERERS[renderer_key]
    out: dict[str, str] = {}
    for root in info["roots"]:
        if not root.exists():
            continue
        for glob in info["globs"]:
            for f in root.rglob(glob.split("/")[-1]):
                try:
                    out[str(f)] = strip_comments(
                        f.read_text(encoding="utf-8", errors="ignore")
                    )
                except OSError:
                    pass
    return out


def whole_renderer(files: dict[str, str]) -> str:
    """Every file as one string. Only `Modifier` may be checked against this.

    `Modifier` is the one submessage every component shares, so it has no
    single owning renderer function and the whole-renderer blob is the correct
    scope for it.

    Nothing else may use this. The per-variant checks are router-derived and
    function-body-scoped (`owner_bodies`): a component's own field names are
    not distinctive enough for a blob-wide hit to be evidence, which is the
    defect that let every ESP32 `action` report covered from one local
    `actx->action`.
    """
    return "\n".join(files.values())


def router_map(files: dict[str, str], renderer_key: str) -> dict[str, str]:
    """The renderer's oneof case -> leaf-function name, read from its router.

    Every renderer is a CENTRALIZED ROUTER: one `switch`/`when` over the
    `ComponentDef.component` oneof that calls a per-component leaf function.
    The leaf files carry no dispatch signal at all, so which file "owns" a
    variant is not answerable from the leaf file's own text — only the router
    knows, and it is the single source of truth for the mapping.
    """
    info = RENDERERS[renderer_key]
    router_name = info["router"]
    source = next(
        (s for p, s in files.items() if Path(p).name == router_name),
        None,
    )
    if source is None:
        raise SystemExit(
            f"error: [{renderer_key}] router {router_name} not found under "
            f"{info['roots'][0]}. The gate cannot establish variant ownership "
            f"without it; fix the path rather than skipping the renderer."
        )
    return dict(re.findall(info["dispatch"], source))


def _skip_string(source: str, j: int, quote: str) -> int:
    """Index just past the closing `quote` that opened at `j`."""
    j += 1
    while j < len(source):
        if source[j] == "\\":
            j += 2
            continue
        if source[j] == quote:
            return j + 1
        j += 1
    return j


def _function_body(source: str, paren: int) -> str:
    """The `{...}` body of a function whose parameter list opens at `paren`.

    The parameter list has to be skipped by matching PARENTHESES first. A TSX
    renderer destructures its props — `function XRenderer({ def, componentId }:
    RendererProps<T>)` — so the first `{` after the name belongs to the
    parameter pattern, not the body. Taking it yielded a two-identifier
    "body" and reported all 98 PWA fields dropped. Kotlin has the same hazard
    via a `= {}` default.
    """
    depth = 0
    j = paren
    while j < len(source):
        ch = source[j]
        if ch in "\"'`":
            j = _skip_string(source, j, ch)
            continue
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
            if depth == 0:
                break
        j += 1

    i = source.find("{", j)
    if i < 0:
        return ""
    depth = 0
    j = i
    while j < len(source):
        ch = source[j]
        if ch in "\"'`":
            j = _skip_string(source, j, ch)
            continue
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return source[i : j + 1]
        j += 1
    return source[i:]


def owner_bodies(files: dict[str, str], renderer_key: str, case_name: str) -> list[str]:
    """The BODY of the leaf function the router dispatches this variant to.

    Ownership is a definition, never a mention, and the unit is the function
    rather than the file. The old predicate accepted any member access or
    quoted token matching a oneof case name, and those collide with ordinary
    field names: `ScaffoldComponent.fab` made `layout.c` an owner of
    FabComponent, `ButtonComponent.text` made `interactive.c` an owner of
    TextComponent, an ARIA `role='button'` made `atoms.tsx` an owner of
    ButtonComponent, and `data.c` — which enumerates all 25 nanopb tag
    constants in one switch — owned every variant at once.

    Narrowing to the owning FILE was not enough either: `ButtonRenderer`,
    `ChipRenderer`, `FabRenderer` and `IconRenderer` all live in
    `actions.tsx`, so a sibling's `def.action` still covered for a Button
    whose own read had been deleted. Only the function body separates them.
    """
    info = RENDERERS[renderer_key]
    mapping = router_map(files, renderer_key)
    key = snake_to_camel(case_name) if info["router_case"] == "camel" else case_name
    fn = mapping.get(key)
    if fn is None:
        return []
    pattern = re.compile(info["defines"].format(fn=re.escape(fn)), re.M)
    bodies: list[str] = []
    for path, source in files.items():
        if Path(path).name == info["router"]:
            continue
        for m in pattern.finditer(source):
            body = _function_body(source, m.end() - 1)
            if body:
                bodies.append(body)
    return bodies


def field_scope(files: dict[str, str], renderer_key: str, case_name: str) -> str:
    """The body of the function that renders this variant — or "" if none.

    Scoping the FIELD check to the code that actually renders the component is
    the difference between a gate and a comment. Run over the whole renderer,
    `check_field` asks "does `[.>]action` appear anywhere", and on ESP32 the
    answer was yes for every component because `interactive.c` dispatches
    through a local `actx->action`.

    A renderer that delegates a field to a module-level helper reads as a gap
    here. That is the deliberate trade: a false positive is one allowlist line
    with a reason, a false negative is a field nobody renders and nobody knows.
    """
    return "\n".join(owner_bodies(files, renderer_key, case_name))


def check_field(source: str, field_snake: str, case: str) -> bool:
    """Return True if the renderer source *reads* the field.

    The match has to be qualified — a member access (`.tone`, `->tone`), a
    nanopb presence flag (`has_tone`), a destructured binding or a quoted key.
    A bare word match is not evidence: `size`, `text` and `color` occur in
    every renderer as local names, which is how dropped fields used to pass.
    """
    candidates: list[str] = [field_snake]
    if case == "camel":
        camel = snake_to_camel(field_snake)
        if camel != field_snake:
            candidates.append(camel)
    for c in candidates:
        e = re.escape(c)
        patterns = [
            # `c.tone`, `c->tone`; the optional trailing `_` is Wire's
            # Kotlin keyword escape (`open` -> `open_`).
            rf"[.>]{e}_?\b",
            rf"\bhas_{e}\b",  # nanopb presence flag
            rf"['\"]{e}['\"]",  # quoted key / JSON path
            rf"[{{,]\s*{e}\s*[,}}:=]",  # destructured binding
        ]
        for pat in patterns:
            if re.search(pat, source):
                return True
    return False


# ---------------------------------------------------------------------------
# Allowlist
# ---------------------------------------------------------------------------


class NoDuplicateLoader(yaml.SafeLoader):
    """SafeLoader that refuses a repeated mapping key.

    PyYAML keeps the LAST value for a duplicated key, silently. Listing
    `CardComponent` twice under `esp32` — once for `[emphasis, tone]`, once for
    `[action]` — therefore dropped the first exemption and re-opened two gaps
    with no diagnostic. In an allowlist that failure mode is invisible by
    construction, so it is an error here rather than a convention.
    """


def _no_duplicates(loader, node, deep=False):
    mapping = {}
    for key_node, value_node in node.value:
        key = loader.construct_object(key_node, deep=deep)
        if key in mapping:
            raise yaml.YAMLError(
                f"duplicate key {key!r} at line {key_node.start_mark.line + 1}; "
                "merge the two entries into one list"
            )
        mapping[key] = loader.construct_object(value_node, deep=deep)
    return mapping


NoDuplicateLoader.add_constructor(
    yaml.resolver.BaseResolver.DEFAULT_MAPPING_TAG, _no_duplicates
)


def load_allowlist() -> dict:
    """Allowlist shape:
    {
      'phone': {
        'TextComponent': ['some_field'],  # don't flag this field on phone
        '_components': ['Box'],  # don't flag missing Box dispatch on phone (use sparingly)
      },
      ...
    }
    Each entry must be accompanied by a comment in the YAML.
    """
    if not ALLOWLIST.exists():
        return {}
    try:
        return yaml.load(ALLOWLIST.read_text(encoding="utf-8"), NoDuplicateLoader) or {}
    except yaml.YAMLError as e:
        print(f"error: failed to parse {ALLOWLIST}: {e}", file=sys.stderr)
        sys.exit(2)


def check_allowlist_health(allowlist: dict, proto: dict) -> list[str]:
    """Entries that name something the proto no longer has.

    A stale entry is a standing licence to drop a field: rename `tone` and its
    exemption keeps suppressing the successor's gap forever. `EXPECTED_DISABLED`
    in `verify-dsh-composition.ts` and `CTX_GET_ALLOWLIST` in
    `check-package-boundaries.mjs` both self-check this way; this one did not.
    """
    problems: list[str] = []
    messages = proto["messages"]
    variants = {msg for _, msg in proto["variants"]}
    for renderer, entries in (allowlist or {}).items():
        if renderer not in RENDERERS:
            problems.append(f"{renderer}: not a renderer key ({', '.join(RENDERERS)})")
            continue
        for msg, fields in (entries or {}).items():
            if msg == "_components":
                for comp in fields:
                    if comp not in variants:
                        problems.append(
                            f"{renderer}: _components lists '{comp}', not a ComponentDef variant"
                        )
                continue
            if msg not in messages:
                problems.append(
                    f"{renderer}: message '{msg}' is not in components.proto"
                )
                continue
            for field in fields:
                if field not in messages[msg]:
                    problems.append(
                        f"{renderer}: {msg}.{field} is not a field of {msg}"
                    )
    return problems


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------


def main(argv: list[str]) -> int:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--strict", action="store_true", help="Exit 1 on any unallowed gap")
    args = p.parse_args(argv)

    if not PROTO.exists():
        print(f"error: {PROTO} not found", file=sys.stderr)
        return 2

    proto = parse_proto(PROTO.read_text(encoding="utf-8"))
    allowlist = load_allowlist()

    stale = check_allowlist_health(allowlist, proto)
    if stale:
        print(f"allowlist references {len(stale)} thing(s) the proto does not have:")
        for problem in stale:
            print(f"  [STALE] {problem}")
        print("Delete the entry, or fix the name.")
        if args.strict:
            return 1

    total_gaps = 0
    for renderer_key in RENDERERS:
        info = RENDERERS[renderer_key]
        files = load_renderer_files(renderer_key)
        source = whole_renderer(files)
        if not source:
            print(f"\n[{renderer_key}] no source found at {info['roots'][0]}; skipped")
            continue

        allow = allowlist.get(renderer_key, {})
        skip_components = set(allow.get("_components", []))

        gaps: list[str] = []

        # Component dispatch coverage
        mapping = router_map(files, renderer_key)
        router_case = info["router_case"]
        for case_name, msg_name in proto["variants"]:
            if msg_name in skip_components:
                continue
            key = snake_to_camel(case_name) if router_case == "camel" else case_name
            if key not in mapping:
                gaps.append(
                    f"  [MISS] dispatch: {msg_name} (oneof case '{case_name}') "
                    f"— {info['router']} routes no branch to it"
                )
            elif not owner_bodies(files, renderer_key, case_name):
                gaps.append(
                    f"  [MISS] renderer: {msg_name} — {info['router']} dispatches to "
                    f"`{mapping[key]}`, but no leaf file defines it"
                )

        # Field coverage per component
        for case_name, msg_name in proto["variants"]:
            if msg_name in skip_components:
                continue
            fields = proto["messages"].get(msg_name, [])
            allowed_fields = set(allow.get(msg_name, []))
            # Fields are checked against the BODY of the leaf function the
            # router dispatches this variant to — not the whole renderer, and
            # not even the whole owning file. See `owner_bodies` for the two
            # weaker scopes that were tried and both stayed green while a
            # genuine field read was deleted.
            scope = field_scope(files, renderer_key, case_name)
            for f in fields:
                if f in allowed_fields:
                    continue
                if not check_field(scope, f, info["case"]):
                    gaps.append(f"  [DROP] field: {msg_name}.{f}")

        # Modifier coverage
        mod_fields = proto["messages"].get("Modifier", [])
        allowed_mod = set(allow.get("Modifier", []))
        for f in mod_fields:
            if f in allowed_mod:
                continue
            if not check_field(source, f, info["case"]):
                gaps.append(f"  [DROP] Modifier.{f}")

        if gaps:
            print(f"\n[{renderer_key}] {len(gaps)} gap(s):")
            for g in gaps:
                print(g)
            total_gaps += len(gaps)
        else:
            print(f"\n[{renderer_key}] OK full coverage")

    if total_gaps > 0:
        print(f"\nTotal: {total_gaps} gap(s) across renderers.")
        print(
            "Add allowlist entries with a comment in shared/protocol/scripts/coverage-allowlist.yaml,"
        )
        print("OR fix the renderer to reference the missing field/component.")
        if args.strict:
            return 1
    else:
        print("\nAll renderers fully covered. OK")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
