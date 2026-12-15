export interface ModelRef {
  providerID: string
  id: string
  variant?: string
}

export interface Mention {
  start: number
  end: number
  text: string
}

export interface Prompt {
  text: string
  files?: readonly { mention?: Mention }[]
  agents?: readonly { name: string; mention?: Mention }[]
  skills?: readonly { mention?: Mention }[]
}

export interface Invocation<P extends Prompt> {
  model: ModelRef
  /** Set when the command names an agent; otherwise the configured default applies. */
  agent?: string
  /** The subagent's prompt, with the command's model and agent removed. */
  prompt: P
}

export const usage = `Usage: /subagent provider/model[#variant] [@agent] <prompt>

Starts a subagent (by default general) on that model, as a child of this session.
Its result is reported to this session. List models with /models.`

/** OpenCode's model reference: the provider ends at the first "/", and the variant follows "#". */
export function parseModelRef(value: string): ModelRef {
  const match = /^([^/#\s]+)\/([^#\s]+)(?:#([^#\s]+))?$/.exec(value)
  if (!match) throw new Error(`"${value}" is not a model. Use provider/model or provider/model#variant, as listed by /models.\n\n${usage}`)
  return { providerID: match[1], id: match[2], ...(match[3] ? { variant: match[3] } : {}) }
}

export function formatModelRef(ref: ModelRef): string {
  return `${ref.providerID}/${ref.id}${ref.variant ? `#${ref.variant}` : ""}`
}

/**
 * The `subagent_model` permission resource. OpenCode records a model chosen
 * without a variant as variant "default", which this treats as none.
 */
export function modelResource(ref: ModelRef): string {
  return formatModelRef(ref.variant === "default" ? { providerID: ref.providerID, id: ref.id } : ref)
}

/**
 * Whether starting a child of `parent` would exceed `limit` generations, walking
 * the parent chain as OpenCode does for `experimental.subagent_depth`.
 */
export async function depthReached(parent: { parentID?: string }, limit: number, get: (sessionID: string) => Promise<{ parentID?: string }>): Promise<boolean> {
  let current = parent
  for (let depth = 0; depth < limit; depth++) {
    if (!current.parentID) return false
    current = await get(current.parentID)
  }
  return true
}

function at(text: string, mention: Mention | undefined, start: number, token: string): boolean {
  if (!mention) return false
  if (text.slice(mention.start, mention.end) === mention.text) return mention.start === start
  return mention.text === token
}

/** Move attachments into the prompt that remains after `cut` characters, keeping inline mentions in place. */
function rebase<A extends { mention?: Mention }>(text: string, items: readonly A[] | undefined, cut: number, drop?: A): A[] | undefined {
  if (!items) return undefined
  return items.filter((item) => item !== drop).flatMap((item) => {
    const { mention } = item
    if (!mention) return [item]
    if (text.slice(mention.start, mention.end) !== mention.text) {
      const { mention: _, ...rest } = item
      return [rest as A]
    }
    if (mention.start < cut) return []
    return [{ ...item, mention: { ...mention, start: mention.start - cut, end: mention.end - cut } }]
  })
}

export function parseInvocation<P extends Prompt>(prompt: P): Invocation<P> {
  const { text } = prompt
  const first = /^\s*(\S+)/.exec(text)
  if (!first) throw new Error(usage)
  const model = parseModelRef(first[1])
  let cut = first[0].length
  let agent: string | undefined
  let selected: NonNullable<P["agents"]>[number] | undefined
  const next = /^(\s*)(@\S+)/.exec(text.slice(cut))
  if (next) {
    const start = cut + next[1].length
    const token = next[2]
    selected = prompt.agents?.find((item) => at(text, item.mention, start, token))
    const attached = [...(prompt.files ?? []), ...(prompt.skills ?? [])].some((item) => at(text, item.mention, start, token))
    if (selected) agent = selected.name
    else if (!attached) agent = token.slice(1)
    if (agent !== undefined) cut = start + token.length
  }
  cut += /^\s*/.exec(text.slice(cut))![0].length
  const rest = text.slice(cut).trimEnd()
  if (!rest) throw new Error(`Give the subagent a prompt after the model${agent ? " and agent" : ""}.\n\n${usage}`)
  const result = { ...prompt, text: rest } as P
  const files = rebase(text, prompt.files, cut)
  const agents = rebase(text, prompt.agents, cut, selected)
  const skills = rebase(text, prompt.skills, cut)
  if (files) result.files = files as P["files"]
  if (agents) result.agents = agents as P["agents"]
  if (skills) result.skills = skills as P["skills"]
  return { model, ...(agent !== undefined ? { agent } : {}), prompt: result }
}

export interface ModelEntry {
  providerID: string
  id: string
  enabled: boolean
  capabilities: { tools: boolean; output: readonly string[] }
  variants: readonly { id: string }[]
}

/** Subagents need an enabled chat model with tools, and an existing variant. */
export function checkModel(models: readonly ModelEntry[], ref: ModelRef): void {
  const name = `${ref.providerID}/${ref.id}`
  const model = models.find((entry) => entry.providerID === ref.providerID && entry.id === ref.id)
  if (!model) {
    const usable = models.filter((entry) => entry.enabled && entry.capabilities.output.includes("text") && entry.capabilities.tools)
    const needle = ref.id.toLowerCase()
    const similar = [
      ...usable.filter((entry) => entry.id.toLowerCase().includes(needle) || needle.includes(entry.id.toLowerCase())),
      ...usable.filter((entry) => entry.providerID === ref.providerID),
    ].map((entry) => `${entry.providerID}/${entry.id}`)
    const suggestions = [...new Set(similar)].slice(0, 5)
    throw new Error(`Model "${name}" isn't available here.${suggestions.length ? ` Similar: ${suggestions.join(", ")}.` : ""} Choose one from /models.`)
  }
  if (!model.enabled) throw new Error(`Model "${name}" is disabled.`)
  if (!model.capabilities.output.includes("text")) throw new Error(`Model "${name}" isn't a chat model; subagents need one.`)
  if (!model.capabilities.tools) throw new Error(`Model "${name}" doesn't support tools; subagents need them.`)
  if (ref.variant && !model.variants.some((variant) => variant.id === ref.variant)) {
    throw new Error(model.variants.length
      ? `Variant "${ref.variant}" isn't available for "${name}". Available: ${model.variants.map((variant) => variant.id).join(", ")}.`
      : `Model "${name}" has no variants. Remove "#${ref.variant}".`)
  }
}

export interface AgentEntry {
  id: string
  mode: string
  hidden: boolean
}

/** Like OpenCode's subagent tool: any agent that is not primary-only, hidden or not. */
export function checkAgent(agents: readonly AgentEntry[], id: string): void {
  const agent = agents.find((entry) => entry.id === id)
  if (agent && agent.mode !== "primary") return
  const subagents = agents.filter((entry) => entry.mode !== "primary" && !entry.hidden).map((entry) => entry.id)
  const list = subagents.length ? ` Subagents: ${subagents.join(", ")}.` : ""
  throw new Error(agent ? `"${id}" is a primary agent, not a subagent.${list}` : `Unknown subagent "${id}".${list}`)
}

/** The child session's title, which the parent also receives as the result's description. */
export function childTitle(agent: string, model: string, prompt: string): string {
  const summary = prompt.replace(/\s+/g, " ").trim()
  return `${agent} on ${model}: ${summary.length > 60 ? `${summary.slice(0, 59)}…` : summary}`
}

/** What the parent is told when the user starts a subagent, delivered with the subagent's result. */
export function parentNote(agent: string, model: string, sessionID: string, prompt: string): string {
  const shown = prompt.length > 4000 ? `${prompt.slice(0, 4000)}\n[…truncated]` : prompt
  return [
    `The user started a subagent with /subagent: agent ${agent}, model ${model}, session ${sessionID}.`,
    "Its result arrives as a background result for that session. Its prompt:",
    "",
    shown,
  ].join("\n")
}
