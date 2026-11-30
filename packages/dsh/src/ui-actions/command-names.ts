/**
 * Tool name → slash-command name.
 *
 * Every `ui: 'direct'` tool of an app becomes one agent-scoped DSH command, so
 * a tap is a durable `command/run` + `command/done` pair in the session log
 * rather than an invisible side effect. DSH's parser is strict (P12):
 *
 *   `/^\/([a-z][a-z0-9_-]*)(?=$|[\t\n\r ])/u`
 *
 * — lowercase only, no colon, and no argument tokenizing at all: whatever
 * follows the name is handed to the handler verbatim, which is how a tap's JSON
 * payload rides as the line tail.
 *
 * A Moumantai tool name is author-chosen (`addEntry`, `add_entry`, `log-meal`),
 * so the mapping must be **stable**: the same tool always yields the same
 * command, across restarts, because the session log holds old command names.
 * {@link toolCommandName} is the derivation; {@link CommandNameMap} keeps two
 * tools that derive the same name apart.
 */

/** DSH's registration constraint, repeated here so a change fails a test. */
export const COMMAND_NAME_RE = /^[a-z][a-z0-9_-]*$/u

/**
 * The canonical command name for a tool name.
 *
 * camelCase boundaries become `-`, everything outside `[a-z0-9_-]` becomes `-`,
 * and a name that would not start with a letter is prefixed. Pure and stable.
 */
export function toolCommandName(toolName: string): string {
  const kebab = toolName
    // `addEntry` → `add Entry`; `HTTPGet` → `HTTP Get`
    .replace(/([a-z0-9])([A-Z])/gu, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/gu, '$1 $2')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, '-')
    .replace(/-{2,}/gu, '-')
    .replace(/^-+|-+$/gu, '')
  const named = /^[a-z]/u.test(kebab) ? kebab : `t-${kebab}`
  return COMMAND_NAME_RE.test(named) ? named : 't'
}

/**
 * One agent's tool → command mapping.
 *
 * Two tool names can kebab to the same command (`addEntry` and `add_entry`);
 * the second registration gets a numeric suffix, and the map, not the
 * derivation, is the authority.
 */
export class CommandNameMap {
  private readonly byTool = new Map<string, string>()
  private readonly taken = new Set<string>()

  /** Assign (or return the already-assigned) command name for a tool. */
  assign(toolName: string): string {
    const existing = this.byTool.get(toolName)
    if (existing) return existing
    const base = toolCommandName(toolName)
    let candidate = base
    for (let n = 2; this.taken.has(candidate); n++) candidate = `${base}-${n}`
    this.byTool.set(toolName, candidate)
    this.taken.add(candidate)
    return candidate
  }

  /** The command a tool was registered as, or `undefined` when it was not. */
  commandFor(toolName: string): string | undefined {
    return this.byTool.get(toolName)
  }
}

/** The line one tap dispatches. Arguments ride as the raw tail (P12). */
export function commandLine(commandName: string, inputs: Record<string, unknown>): string {
  return `/${commandName} ${JSON.stringify(inputs ?? {})}`
}

/** Read a tap payload back out of a command invocation's raw input. */
export function parseCommandInputs(rawInput: string): Record<string, unknown> {
  const trimmed = rawInput.trim()
  if (!trimmed) return {}
  const parsed: unknown = JSON.parse(trimmed)
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new TypeError('tap payload must be a JSON object')
  }
  return parsed as Record<string, unknown>
}
