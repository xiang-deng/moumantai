#!/usr/bin/env bash
#
# Phase-2 scaffolder. Creates apps/<id>/ from the skill's templates,
# substituting placeholders. Refuses to overwrite anything.
#
# Usage:
#   bash .claude/skills/build-moumantai-app/scripts/scaffold.sh \
#     <app-id> "<Display Name>" "<description>" [icon] [color]
#   bash .claude/skills/build-moumantai-app/scripts/scaffold.sh \
#     face <app-id> <face-id> "<Face Label>"
#
# Example:
#   bash .claude/skills/build-moumantai-app/scripts/scaffold.sh \
#     diet-tracker "Diet Tracker" "Log meals and daily calories" restaurant '#00897B'

set -euo pipefail

usage() {
  cat <<EOF
Usage:
  $0 <app-id> "<Display Name>" "<description>" [icon] [color]
  $0 face <app-id> <face-id> "<Face Label>"

  icon   a Material Symbols name (default: star) — never a path or an emoji
  color  an M3 brand seed hex (default: #607D8B)

Examples:
  # Create a new app package (once per app, at Phase 2):
  $0 diet-tracker "Diet Tracker" "Log meals and daily calories" restaurant '#00897B'

  # Create a face subdirectory inside an existing app (Phase 5, once per face
  # in design.md's face inventory):
  $0 face diet-tracker today "Today"
  $0 face diet-tracker history "History"
EOF
  exit 2
}

if [[ $# -lt 1 ]]; then usage; fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SKILL_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="$(cd "$SKILL_DIR/../../.." && pwd)"

# --- "face" subcommand: scaffold a single face subdirectory ---------------
if [[ "$1" == "face" ]]; then
  if [[ $# -lt 4 ]]; then usage; fi
  APP_ID="$2"
  FACE_ID="$3"
  FACE_LABEL="$4"

  if [[ ! "$APP_ID" =~ ^[a-z0-9]+(-[a-z0-9]+)*$ ]]; then
    echo "error: app-id must be kebab-case, got: $APP_ID" >&2
    exit 2
  fi
  # A face id is also a `defineWidget` instanceId, which must match
  # /^[A-Za-z][A-Za-z0-9_]*$/ and must not contain '__'.
  if [[ ! "$FACE_ID" =~ ^[a-z][a-z0-9_]*$ || "$FACE_ID" == *"__"* ]]; then
    echo "error: face-id must match /^[a-z][a-z0-9_]*\$/ with no '__' (singular, snake_case), got: $FACE_ID" >&2
    exit 2
  fi

  # Derived: camelCase ('daily_summary' -> 'dailySummary') and PascalCase.
  FACE_CAMEL=""
  FACE_PASCAL=""
  IFS='_' read -ra FPARTS <<< "$FACE_ID"
  first=1
  for p in "${FPARTS[@]}"; do
    cap="$(tr '[:lower:]' '[:upper:]' <<< "${p:0:1}")${p:1}"
    FACE_PASCAL+="$cap"
    if [[ $first -eq 1 ]]; then FACE_CAMEL+="$p"; first=0; else FACE_CAMEL+="$cap"; fi
  done

  APP_DIR="$REPO_ROOT/apps/$APP_ID"
  FACE_DIR="$APP_DIR/faces/$FACE_ID"
  if [[ ! -d "$APP_DIR" ]]; then
    echo "error: apps/$APP_ID does not exist. Scaffold the app first." >&2
    exit 2
  fi
  if [[ -e "$FACE_DIR" ]]; then
    echo "error: $FACE_DIR already exists" >&2
    exit 2
  fi

  # The display name for the expanded variant's TopBar comes from the manifest.
  APP_NAME="$(sed -n 's/.*"displayName"[[:space:]]*:[[:space:]]*"\(.*\)".*/\1/p' \
    "$APP_DIR/package.json" | head -1)"
  APP_NAME="${APP_NAME:-$APP_ID}"

  mkdir -p "$FACE_DIR"

  sub_face() {
    sed \
      -e "s|__APP_ID__|$APP_ID|g" \
      -e "s|__APP_NAME__|$APP_NAME|g" \
      -e "s|__FACE_ID_CAMEL__|$FACE_CAMEL|g" \
      -e "s|__FACE_ID_PASCAL__|$FACE_PASCAL|g" \
      -e "s|__FACE_ID__|$FACE_ID|g" \
      -e "s|__FACE_LABEL__|$FACE_LABEL|g" \
      -e "s|__TOOL_NAME__|TODO_primary_tool|g" \
      "$1" > "$2"
  }

  sub_face "$SKILL_DIR/templates/face.resolve.ts.tmpl"  "$FACE_DIR/$FACE_ID.resolve.ts"
  sub_face "$SKILL_DIR/templates/face.parts.ts.tmpl"    "$FACE_DIR/$FACE_ID.parts.ts"
  sub_face "$SKILL_DIR/templates/face.compact.ts.tmpl"  "$FACE_DIR/$FACE_ID.compact.ts"
  sub_face "$SKILL_DIR/templates/face.expanded.ts.tmpl" "$FACE_DIR/$FACE_ID.expanded.ts"

  cat <<EOF

scaffolded: apps/$APP_ID/faces/$FACE_ID/
  $FACE_ID.resolve.ts     shared resolver + params + viewToolDescription
  $FACE_ID.parts.ts       shared body as a defineWidget (delete if unused)
  $FACE_ID.compact.ts     kind: 'compact'  — clients at <=240dp
  $FACE_ID.expanded.ts    kind: 'expanded' — phone / PWA / 320dp panel

next:
  1. Fill $FACE_ID.resolve.ts so its return shape matches design.md, and declare
     params + viewToolDescription there ONCE (both variants import them).
  2. Fill $FACE_ID.parts.ts with the shared body, or delete it and drop the
     import from $FACE_ID.expanded.ts.
  3. Fill $FACE_ID.compact.ts (glance-first: <=3 items above the fold) and
     $FACE_ID.expanded.ts (dense, TopBar). Replace TODO_primary_tool with the
     real tool name in both, and set 'position'.
  4. Register BOTH variants in apps/$APP_ID/index.ts:
        import ${FACE_CAMEL}Compact  from './faces/$FACE_ID/$FACE_ID.compact.ts'
        import ${FACE_CAMEL}Expanded from './faces/$FACE_ID/$FACE_ID.expanded.ts'
        ...
        faces: [..., ${FACE_CAMEL}Compact, ${FACE_CAMEL}Expanded],
     A v2 artifact is ONE bundle: nothing is discovered on disk and nothing
     auto-loads. Register only the compact variant and the face is missing on
     every phone and PWA.
  5. task apps:typecheck
EOF
  exit 0
fi

# --- App package (default flow) ------------------------------------------

if [[ $# -lt 3 ]]; then usage; fi

APP_ID="$1"
APP_NAME="$2"
APP_DESC="$3"
ICON="${4:-star}"
COLOR="${5:-#607D8B}"

if [[ ! "$APP_ID" =~ ^[a-z0-9]+(-[a-z0-9]+)*$ ]]; then
  echo "error: app-id must be kebab-case (/^[a-z0-9]+(-[a-z0-9]+)*\$/), got: $APP_ID" >&2
  exit 2
fi
if [[ "$APP_ID" == "home" ]]; then
  echo "error: app-id 'home' is reserved for the framework launcher" >&2
  exit 2
fi

APP_ID_SNAKE="${APP_ID//-/_}"

APP_DIR="$REPO_ROOT/apps/$APP_ID"
if [[ -e "$APP_DIR" ]]; then
  echo "error: $APP_DIR already exists. Remove it first if you want to re-scaffold." >&2
  exit 2
fi
if [[ ! -d "$REPO_ROOT/apps" ]]; then
  echo "error: $REPO_ROOT/apps is missing — run 'git submodule update --init'." >&2
  exit 2
fi

mkdir -p "$APP_DIR/tools" "$APP_DIR/faces" "$APP_DIR/drizzle"

# sed substitute — no -i (portable between BSD and GNU); write via redirect.
# APP_DESC and APP_NAME are user text: '|' would break the s|| delimiter.
esc() { printf '%s' "$1" | sed -e 's/[\\|&]/\\&/g'; }
APP_NAME_E="$(esc "$APP_NAME")"
APP_DESC_E="$(esc "$APP_DESC")"

sub() {
  sed \
    -e "s|__APP_ID_SNAKE__|$APP_ID_SNAKE|g" \
    -e "s|__APP_ID__|$APP_ID|g" \
    -e "s|__APP_NAME__|$APP_NAME_E|g" \
    -e "s|__APP_DESC__|$APP_DESC_E|g" \
    -e "s|__ICON__|$ICON|g" \
    -e "s|__COLOR__|$COLOR|g" \
    "$1" > "$2"
}

sub "$SKILL_DIR/templates/design.md.tmpl"     "$APP_DIR/design.md"
sub "$SKILL_DIR/templates/package.json.tmpl"  "$APP_DIR/package.json"
sub "$SKILL_DIR/templates/index.ts.tmpl"      "$APP_DIR/index.ts"
sub "$SKILL_DIR/templates/schema.ts.tmpl"     "$APP_DIR/schema.ts"

cat <<EOF

scaffolded: apps/$APP_ID/
  design.md        the Phase-1 contract — fill this FIRST
  package.json     npm identity + the whole authored manifest (package.json#moumantai)
  index.ts         export default defineApp({ ... })
  schema.ts        Drizzle tables (replace the placeholder!)
  tools/           empty — one file per tool, Phase 4
  faces/           empty — one subdir per face, Phase 5 ('face' subcommand)
  drizzle/         empty — filled by 'moumantai app migrate-gen', Phase 3

There is no manifest.ts in v2: apps/$APP_ID/package.json#moumantai IS the
manifest. Check 'icon' is a Material Symbols name and 'capabilities' lists only
what the app really needs (an app that asks for one installs as 'staged' until
'moumantai app approve $APP_ID').

next:
  1. Fill design.md (Phase 1) — see references/design-doc-rubric.md — then STOP
     and get the plan approved. Think in faces: 2-4 is normal, not one.
  2. Replace the placeholder table in schema.ts, then:
        npx moumantai app migrate-gen apps/$APP_ID
     and commit the generated apps/$APP_ID/drizzle/*.sql.
  3. One file per tool in tools/ (zod 'input', 'execute(ctx, args)').
  4. Per face:
        bash .claude/skills/build-moumantai-app/scripts/scaffold.sh face $APP_ID <face-id> "<Face Label>"
     then fill the four files and register BOTH variants in index.ts.
  5. task apps:typecheck
  6. npx tsx .claude/skills/build-moumantai-app/scripts/validate.ts apps/$APP_ID
  7. With a host running ('npx moumantai dev' in another terminal):
        npx moumantai app link apps/$APP_ID
        npx moumantai app approve $APP_ID     # only if it requested capabilities
EOF
