import type { Plugin } from "@opencode/plugin"
import type { Report } from "../rpc.js"
import { respond } from "../rpc.js"
import {
  autoinvoke,
  changeSelection,
  describeRegistry,
  parseSelection,
  readSelection,
  sameSelection,
  selectionPath,
  usage,
  updateSelection,
  type Mode,
  type SkillState,
} from "./selection.js"

/** Register `/skill-toggle` and the skill transform. Returns the cleanup. */
export async function setupSkills(ctx: Plugin.Context, option: Mode | undefined, report: Report): Promise<() => void> {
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

  // Each rebuild replays the transform over every skill registered before it,
  // recording each skill's own setting and the setting this plugin left it with.
  let native = new Map<string, boolean>()
  let decided = new Map<string, boolean>()
  function apply(editor: Parameters<Parameters<typeof ctx.skill.transform>[0]>[0]): void {
    const own = new Map<string, boolean>()
    const result = new Map<string, boolean>()
    for (const skill of editor.list()) {
      const setting = skill.autoinvoke !== false
      const wanted = autoinvoke(selection, fallback, { id: skill.id, native: setting })
      own.set(skill.id, setting)
      result.set(skill.id, wanted)
      if (wanted !== setting) editor.update(skill.id, (draft) => { draft.autoinvoke = wanted })
    }
    native = own
    decided = result
  }

  // Transforms replay in registration order, and OpenCode registers its skill
  // sources (skill directories, config, MCP) after user plugins have loaded.
  // Re-registering moves this transform after them.
  let registration = await ctx.skill.transform(apply)
  async function current() {
    for (let attempt = 0; ; attempt++) {
      const { data } = await ctx.skill.list({ location })
      if (attempt === 2 || data.every((skill) => decided.get(skill.id) === (skill.autoinvoke !== false))) return data
      await registration.dispose()
      registration = await ctx.skill.transform(apply)
    }
  }

  // Serialize commands with prompt refreshes so a delayed read cannot replace a
  // newer selection. Each update rereads the file, which may have been edited outside.
  let pending: Promise<unknown> = Promise.resolve()
  function exclusive<T>(work: () => Promise<T>): Promise<T> {
    const result = pending.then(work)
    pending = result.catch(() => {})
    return result
  }

  async function refresh(strict: boolean): Promise<void> {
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
    await ctx.skill.reload()
  }

  async function registry(): Promise<{ skills: SkillState[]; advertised: Set<string> }> {
    const data = await current()
    return {
      skills: data.map((skill) => ({ id: skill.id, native: native.get(skill.id) ?? skill.autoinvoke !== false, described: !!skill.description })),
      advertised: new Set(data.filter((skill) => skill.autoinvoke !== false && skill.description).map((skill) => skill.id)),
    }
  }

  async function run(action: string, args: string[]): Promise<string> {
    if (action === "help") return usage
    await refresh(true)
    if (action === "list") {
      if (args.length) throw new Error("list takes no arguments")
    } else {
      if (action === "enable" || action === "disable") {
        const known = new Set((await registry()).skills.map((skill) => skill.id))
        const unknown = args.filter((id) => !known.has(id))
        if (unknown.length) throw new Error(`Unknown skill: ${unknown.join(", ")}. Run /skill-toggle list for the installed IDs.`)
      }
      // Apply the command to the file as it is now, under the lock shared with the terminal CLI.
      selection = await updateSelection(path, (current) => changeSelection(current, action, args))
      await ctx.skill.reload()
    }
    const { skills, advertised } = await registry()
    return describeRegistry(selection, option, path, skills, advertised, action === "list")
  }

  await ctx.session.hook("prompt", (event) => exclusive(async () => {
    await refresh(false)
    await current()
    if (!problem || reported.has(event.sessionID)) return
    reported.add(event.sessionID)
    await report(event.sessionID, "Skill toggle", `${problem}\nThe previous selection still applies.`)
  }))

  await ctx.command.transform((editor) => {
    editor.add({
      name: "skill-toggle",
      description: "Choose which skills are advertised: list, enable/disable/unset ID..., default native|hidden, reset, help",
      async execute({ sessionID, prompt }) {
        const [action = "list", ...args] = prompt.text.trim().split(/\s+/).filter(Boolean)
        await respond(report, sessionID, "Skill toggle", () => exclusive(() => run(action, args)))
      },
    })
  })

  // Keep the API's skill list accurate between prompts, as sources load or change.
  const events = new AbortController()
  void (async () => {
    for await (const event of ctx.event.subscribe({ types: ["skill.updated"], signal: events.signal })) {
      if (event.location?.directory === location.directory) await exclusive(current).catch(() => {})
    }
  })().catch(() => {})
  return () => events.abort()
}
