import { randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { withLock, type LockOptions } from "../lock.js"

/** `native` keeps each skill's own setting; `hidden` hides every skill that is not enabled. */
export type Mode = "native" | "hidden"

export interface Selection {
  default?: Mode
  enabled: string[]
  disabled: string[]
}

/** A registered skill before this plugin's edits. */
export interface SkillState {
  id: string
  /** False when the skill's frontmatter, or an earlier plugin, already hides it. */
  native: boolean
  /** OpenCode never advertises a skill without a description. */
  described: boolean
}

export const usage = `Commands:
  list                     Show every skill and whether it is advertised
  enable ID...             Advertise skills, overriding their own setting
  disable ID...            Hide skills; they stay callable by exact ID
  unset ID...              Remove skills' overrides so the default applies
  default native|hidden    native keeps each skill's setting; hidden hides all but enabled skills
  reset                    Remove the default and every override`

export function selectionPath(project: string): string {
  return join(resolve(project), ".opencode", "agent-controls.json")
}

export function parseMode(value: unknown, source: string): Mode {
  if (value === "native" || value === "hidden") return value
  throw new Error(`${source} must be "native" or "hidden"`)
}

function skillIDs(value: unknown, field: string): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim() || /\s/.test(item))) {
    throw new Error(`${field} must be an array of skill IDs`)
  }
  return [...new Set(value as string[])].sort()
}

/** Parse the `skills` section of `.opencode/agent-controls.json`. */
export function parseSelection(value: unknown): Selection {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("skills must be a JSON object")
  const object = value as Record<string, unknown>
  for (const key of Object.keys(object)) {
    if (!["default", "enabled", "disabled"].includes(key)) throw new Error(`Unknown field: skills.${key}`)
  }
  const selection: Selection = { enabled: skillIDs(object.enabled, "skills.enabled"), disabled: skillIDs(object.disabled, "skills.disabled") }
  if (object.default !== undefined) selection.default = parseMode(object.default, "skills.default")
  return selection
}

/** Parse the whole file, which has one section per feature. A missing section is empty; any other non-object is an error. */
export function parseFile(value: unknown): Selection {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("The file must be a JSON object")
  for (const key of Object.keys(value)) {
    if (key !== "skills") throw new Error(`Unknown field: ${key}`)
  }
  return parseSelection("skills" in value ? (value as Record<string, unknown>).skills : {})
}

export async function readSelection(path: string): Promise<Selection> {
  try {
    return parseFile(JSON.parse(await readFile(path, "utf8")))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return parseSelection({})
    throw new Error(`Cannot read ${path}: ${(error as Error).message}`, { cause: error })
  }
}

export async function writeSelection(path: string, selection: Selection): Promise<void> {
  const { default: mode, enabled, disabled } = selection
  const content = { skills: { ...(mode ? { default: mode } : {}), enabled, disabled } }
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, `${JSON.stringify(content, null, 2)}\n`, { flag: "wx", mode: 0o600 })
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true })
  }
}

export function sameSelection(a: Selection, b: Selection): boolean {
  return a.default === b.default && a.enabled.join("\n") === b.enabled.join("\n") && a.disabled.join("\n") === b.disabled.join("\n")
}

/**
 * Change the file under the lock shared with every other writer, applying
 * `change` to its current contents so no other process's update is lost.
 */
export function updateSelection(path: string, change: (current: Selection) => Selection, options?: LockOptions): Promise<Selection> {
  return withLock(path, async () => {
    const current = await readSelection(path)
    const next = change(current)
    if (!sameSelection(next, current)) await writeSelection(path, next)
    return next
  }, options)
}

/** Disabled beats enabled, which beats the default. */
export function autoinvoke(selection: Selection, fallback: Mode, skill: Pick<SkillState, "id" | "native">): boolean {
  if (selection.disabled.includes(skill.id)) return false
  if (selection.enabled.includes(skill.id)) return true
  return (selection.default ?? fallback) === "hidden" ? false : skill.native
}

export function changeSelection(selection: Selection, action: string, args: string[]): Selection {
  const next = structuredClone(selection)
  switch (action) {
    case "enable":
    case "disable":
    case "unset":
      if (!args.length) throw new Error(`${action} needs at least one skill ID`)
      next.enabled = next.enabled.filter((id) => !args.includes(id))
      next.disabled = next.disabled.filter((id) => !args.includes(id))
      if (action === "enable") next.enabled.push(...args)
      if (action === "disable") next.disabled.push(...args)
      return parseSelection(next)
    case "default":
      if (args.length !== 1) throw new Error('default takes one argument: "native" or "hidden"')
      return parseSelection({ ...next, default: parseMode(args[0], "default") })
    case "reset":
      if (args.length) throw new Error("reset takes no arguments")
      return parseSelection({})
    default:
      throw new Error(`Unknown command: ${action}\n\n${usage}`)
  }
}

function defaultLine(selection: Selection, option: Mode | undefined): string {
  if (selection.default) return `Default: ${selection.default} (project file)`
  if (option) return `Default: ${option} (plugin option)`
  return "Default: native"
}

/**
 * Summarize the selection against the registry. `advertised` holds the effective result
 * after every transform, so a later plugin's edits are reported as they are.
 */
export function describeRegistry(
  selection: Selection,
  option: Mode | undefined,
  path: string,
  skills: readonly SkillState[],
  advertised: ReadonlySet<string>,
  list = false,
): string {
  const lines = [
    `Skill toggle: ${skills.filter((skill) => advertised.has(skill.id)).length}/${skills.length} skills advertised; hidden skills stay callable by exact ID.`,
    defaultLine(selection, option),
    `Project file: ${path}`,
  ]
  if (!list) return lines.join("\n")
  lines.push("")
  for (const skill of [...skills].sort((a, b) => a.id.localeCompare(b.id))) {
    const reason = selection.disabled.includes(skill.id) ? "disabled"
      : selection.enabled.includes(skill.id) ? "enabled"
      : (selection.default ?? option) === "hidden" ? "default"
      : "native"
    lines.push(`${advertised.has(skill.id) ? "advertised" : "hidden"}\t${skill.id}\t${reason}${skill.described ? "" : ", no description"}`)
  }
  const installed = new Set(skills.map((skill) => skill.id))
  for (const id of [...selection.enabled, ...selection.disabled].filter((id) => !installed.has(id)).sort()) {
    lines.push(`missing\t${id}\tin the project file but not installed`)
  }
  return lines.join("\n")
}

/** The terminal has no registry, so it shows the file. */
export function describeFile(selection: Selection, path: string): string {
  return [
    `Project file: ${path}`,
    selection.default ? `Default: ${selection.default}` : "Default: not set (the plugin option applies, else native)",
    `Enabled: ${selection.enabled.join(", ") || "none"}`,
    `Disabled: ${selection.disabled.join(", ") || "none"}`,
  ].join("\n")
}
