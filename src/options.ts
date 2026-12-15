import { parseMode, type Mode } from "./skills/selection.js"

export interface Options {
  skills: { default?: Mode }
  /** `depth` mirrors OpenCode's `experimental.subagent_depth`, which plugins cannot read. */
  subagent: { agent: string; depth: number }
}

function section(value: unknown, name: string, keys: string[]): Record<string, unknown> {
  if (value === undefined) return {}
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`The agent-controls option "${name}" must be an object`)
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) throw new Error(`Unknown agent-controls option: ${name}.${key}`)
  }
  return value as Record<string, unknown>
}

export function parseOptions(options: Readonly<Record<string, unknown>>): Options {
  for (const key of Object.keys(options)) {
    if (key !== "skills" && key !== "subagent") throw new Error(`Unknown agent-controls option: ${key}`)
  }
  const skills = section(options.skills, "skills", ["default"])
  const subagent = section(options.subagent, "subagent", ["agent", "depth"])
  if (subagent.agent !== undefined && (typeof subagent.agent !== "string" || !subagent.agent.trim())) {
    throw new Error('The agent-controls option "subagent.agent" must be an agent ID')
  }
  if (subagent.depth !== undefined && (!Number.isInteger(subagent.depth) || (subagent.depth as number) < 0)) {
    throw new Error('The agent-controls option "subagent.depth" must be a non-negative integer')
  }
  return {
    skills: skills.default === undefined ? {} : { default: parseMode(skills.default, 'The agent-controls option "skills.default"') },
    subagent: { agent: (subagent.agent as string | undefined) ?? "general", depth: (subagent.depth as number | undefined) ?? 1 },
  }
}
