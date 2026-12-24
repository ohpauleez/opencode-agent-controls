import type { Plugin } from "@opencode/plugin"
import type { Report } from "../rpc.js"
import { respond } from "../rpc.js"
import { isSkillDiscoverable, readSkillRules } from "./permissions.js"
import {
  autoinvoke,
  changeSelection,
  describeRegistry,
  isListable,
  parseSelection,
  readSelection,
  sameSelection,
  selectionPath,
  updateSelection,
  usage,
  type Mode,
  type SkillState,
} from "./selection.js"

type ListedSkill = Awaited<ReturnType<Plugin.Context["skill"]["list"]>>["data"][number]

interface SkillSnapshot {
  autoinvoke: boolean
  name: string
  description: string | undefined
  path: string
  content: string
}

const TOOL_NAME = "list_additional_skills"
const TOOL_DESCRIPTION = "List or filter additional skills discoverable by this agent that are not already advertised in available_skills. Load a chosen skill by calling the skill tool with its exact ID."

function normalizeDisplay(value: string | undefined): string {
  return (value ?? "").replace(/\s+/g, " ").trim()
}

export function formatAdditionalSkills(candidates: readonly Pick<ListedSkill, "id" | "name" | "description">[], query?: string): string {
  if (candidates.length === 0) return "No additional skills are available."
  const trimmed = typeof query === "string" ? query.trim() : ""
  const terms = trimmed ? trimmed.toLowerCase().split(/\s+/) : []
  const matches = terms.length === 0
    ? [...candidates]
    : candidates.filter((skill) => {
      const fields = [skill.id, skill.name, skill.description ?? ""].map((value) => value.toLowerCase())
      return terms.every((term) => fields.some((field) => field.includes(term)))
    })
  if (matches.length === 0) return "No additional skills match that query."
  matches.sort((a, b) => a.id.localeCompare(b.id))
  return [
    "Additional skills (load one with the skill tool using its exact ID):",
    ...matches.map((skill) => {
      const name = normalizeDisplay(skill.name)
      const description = normalizeDisplay(skill.description) || "(no description)"
      const label = name && name !== skill.id ? `${skill.id} (${name})` : skill.id
      return `- ${label}: ${description}`
    }),
  ].join("\n")
}

async function disposeRegistration(registration: { dispose?: () => Promise<void> | void } | undefined): Promise<void> {
  if (registration && typeof registration.dispose === "function") await registration.dispose()
}

/** Register `/skill-toggle`, the skill transform, and the dynamic `list_additional_skills` tool. Returns the async cleanup. */
export async function setupSkills(ctx: Plugin.Context, option: Mode | undefined, report: Report): Promise<() => Promise<void>> {
  const fallback: Mode = option ?? "native"
  const location = { directory: ctx.location.directory }
  const path = selectionPath(location.directory)
  let selection = parseSelection({})
  // An unreadable file keeps the last valid selection. Prompts report the problem
  // once per session, since the TUI shows only the session on screen; commands fail on it.
  let problem: string | undefined
  const reported = new Set<string>()
  function setProblem(next: string | undefined): void {
    if (next !== problem) reported.clear()
    problem = next
  }
  try {
    selection = await readSelection(path)
  } catch (error) {
    setProblem((error as Error).message)
  }

  let disposed = false
  let exposeTool = false
  const inFlightDiscovery = new Set<Promise<unknown>>()
  // Each rebuild replays the transform over every skill registered before it,
  // recording each skill's pre-selection native flag and the post-selection snapshot.
  let native = new Map<string, boolean>()
  let snapshot = new Map<string, SkillSnapshot>()
  let applyRuns = 0
  let lastSeenApplyRuns = 0
  let expectedOwnReload = false

  function apply(editor: Parameters<Parameters<typeof ctx.skill.transform>[0]>[0]): void {
    applyRuns++
    const own = new Map<string, boolean>()
    const nextSnapshot = new Map<string, SkillSnapshot>()
    for (const skill of editor.list()) {
      const setting = skill.autoinvoke !== false
      const wanted = autoinvoke(selection, fallback, { id: skill.id, native: setting })
      own.set(skill.id, setting)
      if (wanted !== setting) editor.update(skill.id, (draft) => { draft.autoinvoke = wanted })
      nextSnapshot.set(skill.id, {
        autoinvoke: wanted,
        name: skill.name,
        description: skill.description,
        path: skill.path,
        content: skill.content,
      })
    }
    native = own
    snapshot = nextSnapshot
  }

  function matchesSnapshot(data: readonly ListedSkill[]): boolean {
    if (data.length !== snapshot.size) return false
    for (const skill of data) {
      const expected = snapshot.get(skill.id)
      if (!expected) return false
      if (
        expected.autoinvoke !== (skill.autoinvoke !== false)
        || expected.name !== skill.name
        || expected.description !== skill.description
        || expected.path !== skill.path
        || expected.content !== skill.content
      ) {
        return false
      }
    }
    return true
  }

  function computeRegistry(data: readonly ListedSkill[]): { skills: SkillState[]; advertised: Set<string>; listable: Set<string> } {
    const skills: SkillState[] = data.map((skill) => ({
      id: skill.id,
      native: native.get(skill.id) ?? skill.autoinvoke !== false,
      described: Boolean(skill.description),
    }))
    const advertised = new Set(data.filter((skill) => skill.autoinvoke !== false && Boolean(skill.description)).map((skill) => skill.id))
    const listable = new Set(skills.filter((skill) => isListable(selection, fallback, skill, advertised.has(skill.id))).map((skill) => skill.id))
    return { skills, advertised, listable }
  }

  // Serialize commands, prompt refreshes, tool calls, and event reconciliations so a
  // delayed read cannot replace a newer selection or race transform disposal.
  let pending: Promise<unknown> = Promise.resolve()
  function exclusive<T>(work: () => Promise<T>): Promise<T> {
    const result = pending.then(work)
    pending = result.catch(() => {})
    return result
  }

  async function syncTool(hasListable: boolean): Promise<void> {
    if (disposed) return
    if (hasListable === exposeTool) return
    exposeTool = hasListable
    await ctx.tool.reload()
  }

  // Transforms replay in registration order, and OpenCode registers its skill
  // sources (skill directories, config, MCP) after user plugins have loaded.
  // Re-registering moves this transform after them whenever an external rebuild
  // or post-transform change is observed, bounded so unchanged reads converge.
  let registration = await ctx.skill.transform(apply)
  expectedOwnReload = true

  async function current(): Promise<{ data: readonly ListedSkill[]; skills: SkillState[]; advertised: Set<string>; listable: Set<string> }> {
    if (disposed) return { data: [], skills: [], advertised: new Set(), listable: new Set() }
    const ownReload = expectedOwnReload
    expectedOwnReload = false
    let data = (await ctx.skill.list({ location })).data
    const externalRebuild = !ownReload && applyRuns !== lastSeenApplyRuns
    if (!disposed && (externalRebuild || !matchesSnapshot(data))) {
      for (let attempt = 0; attempt < 2 && !disposed; attempt++) {
        if (attempt > 0 && matchesSnapshot(data)) break
        await registration.dispose()
        if (disposed) break
        registration = await ctx.skill.transform(apply)
        data = (await ctx.skill.list({ location })).data
        if (matchesSnapshot(data)) break
      }
    }
    lastSeenApplyRuns = applyRuns
    const state = computeRegistry(data)
    await syncTool(state.listable.size > 0)
    return { data, ...state }
  }

  async function reloadSkills(): Promise<void> {
    if (disposed) return
    // Flush any pending lazy rebuild before checking whether an external change occurred.
    await ctx.skill.list({ location })
    if (disposed) return
    expectedOwnReload = applyRuns === lastSeenApplyRuns
    await ctx.skill.reload()
  }

  async function refresh(strict: boolean): Promise<void> {
    if (disposed) return
    let next
    try {
      next = await readSelection(path)
    } catch (error) {
      setProblem((error as Error).message)
      if (strict) throw error
      return
    }
    setProblem(undefined)
    if (sameSelection(next, selection)) return
    selection = next
    await reloadSkills()
  }

  async function registry(): Promise<{ skills: SkillState[]; advertised: Set<string>; listable: Set<string> }> {
    return current()
  }

  async function run(action: string, args: string[]): Promise<string> {
    if (action === "help") return usage
    await refresh(true)
    if (action === "list") {
      if (args.length) throw new Error("list takes no arguments")
    } else {
      if (action === "enable" || action === "listable" || action === "disable") {
        const known = new Set((await registry()).skills.map((skill) => skill.id))
        const unknown = args.filter((id) => !known.has(id))
        if (unknown.length) throw new Error(`Unknown skill: ${unknown.join(", ")}. Run /skill-toggle list for the installed IDs.`)
      }
      // Apply the command to the file as it is now, under the lock shared with the terminal CLI.
      selection = await updateSelection(path, (currentSelection) => changeSelection(currentSelection, action, args))
      await reloadSkills()
    }
    const { skills, advertised, listable } = await registry()
    return describeRegistry(selection, option, path, skills, advertised, listable, action === "list")
  }

  const toolRegistration = await ctx.tool.transform((editor) => {
    if (!exposeTool) return
    editor.add({
      name: TOOL_NAME,
      description: TOOL_DESCRIPTION,
      options: { codemode: false },
      input: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Optional case-insensitive search terms to filter by skill ID, name, or description.",
          },
        },
        additionalProperties: false,
      },
      async execute(input, context) {
        if (disposed) return { content: "No additional skills are available." }
        const task = (async () => {
          const candidates = await exclusive(async () => {
            if (disposed) return []
            await refresh(false)
            const { data, listable } = await current()
            if (disposed) return []
            return data
              .filter((skill) => listable.has(skill.id))
              .map((skill) => ({ id: skill.id, name: skill.name, description: skill.description }))
          })
          if (disposed) return { content: "No additional skills are available." }
          let rules
          try {
            rules = await readSkillRules(ctx, location, context.sessionID, context.agent)
          } catch {
            if (disposed) return { content: "No additional skills are available." }
            throw new Error("Unable to determine skill permissions for this session.")
          }
          if (disposed) return { content: "No additional skills are available." }
          const discoverable = candidates.filter((skill) => isSkillDiscoverable(rules, skill.id))
          const query = input && typeof input === "object" && "query" in input && typeof (input as { query?: unknown }).query === "string"
            ? (input as { query: string }).query
            : undefined
          return { content: formatAdditionalSkills(discoverable, query) }
        })()
        inFlightDiscovery.add(task)
        try {
          return await task
        } finally {
          inFlightDiscovery.delete(task)
        }
      },
    })
  })

  const promptHook = await ctx.session.hook("prompt", (event) => exclusive(async () => {
    if (disposed) return
    await refresh(false)
    await current()
    if (!problem || reported.has(event.sessionID)) return
    reported.add(event.sessionID)
    await report(event.sessionID, "Skill toggle", `${problem}\nThe previous selection still applies.`)
  }))

  const commandRegistration = await ctx.command.transform((editor) => {
    editor.add({
      name: "skill-toggle",
      description: "Choose which skills are advertised or listable: list, enable/listable/disable/unset ID..., default native|listable|hidden, reset, help",
      async execute({ sessionID, prompt }) {
        const [action = "list", ...args] = prompt.text.trim().split(/\s+/).filter(Boolean)
        await respond(report, sessionID, "Skill toggle", () => exclusive(() => run(action, args)))
      },
    })
  })

  // Reconcile initial skills and tool exposure before setup completes.
  await exclusive(current)

  // Keep the skill registry and tool exposure accurate between prompts, as sources load or change.
  const events = new AbortController()
  void (async () => {
    for await (const event of ctx.event.subscribe({ types: ["skill.updated"], signal: events.signal })) {
      if (disposed) break
      if (event.location?.directory === location.directory) await exclusive(current).catch(() => {})
    }
  })().catch(() => {})

  let cleanupPromise: Promise<void> | undefined
  return () => {
    if (cleanupPromise) return cleanupPromise
    disposed = true
    events.abort()
    cleanupPromise = exclusive(async () => {
      await Promise.all([
        disposeRegistration(registration),
        disposeRegistration(toolRegistration),
        disposeRegistration(promptHook),
        disposeRegistration(commandRegistration),
      ])
    }).then(async () => {
      while (inFlightDiscovery.size > 0) {
        await Promise.allSettled([...inFlightDiscovery])
      }
    })
    return cleanupPromise
  }
}
