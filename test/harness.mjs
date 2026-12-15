import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import plugin from "../dist/index.js"

const temporaryRoot = existsSync("/tmp/opencode") ? "/tmp/opencode" : tmpdir()

export async function project(t) {
  const path = await mkdtemp(join(temporaryRoot, "agent-controls-"))
  t.after(() => rm(path, { recursive: true, force: true }))
  return path
}

export const skill = (id, extra = {}) => ({ id, name: id, description: `${id} description`, path: `/skills/${id}/SKILL.md`, content: `# ${id}`, ...extra })

export const model = (providerID, id, extra = {}) => ({ providerID, id, enabled: true, capabilities: { tools: true, output: ["text"], input: ["text"] }, variants: [], ...extra })

/** OpenCode's skill registry: every read replays the active transforms, in registration order, onto fresh sources. */
function skillRegistry(sources) {
  const transforms = []
  return {
    transforms,
    async transform(callback) {
      transforms.push(callback)
      return { dispose: async () => { if (transforms.includes(callback)) transforms.splice(transforms.indexOf(callback), 1) } }
    },
    async reload() {},
    async list() {
      const skills = new Map(sources.map((source) => [source.id, structuredClone(source)]))
      const editor = {
        list: () => [...skills.values()],
        get: (id) => skills.get(id),
        add: (value) => skills.set(value.id, structuredClone(value)),
        update: (id, update) => { if (skills.has(id)) update(skills.get(id)) },
        remove: (id) => skills.delete(id),
      }
      for (const transform of transforms) transform(editor)
      return { location: {}, data: [...skills.values()] }
    },
  }
}

/**
 * Load the plugin against a simulated OpenCode context. `rules` maps
 * `action resource` to "deny" or "decline"; everything else is allowed.
 */
export async function harness(directory, { options = {}, sources, models, agents, rules = {} } = {}) {
  sources ??= [skill("alpha"), skill("beta", { autoinvoke: true }), skill("quiet", { autoinvoke: false }), skill("bare", { description: undefined })]
  models ??= [
    model("acme", "small"),
    model("acme", "large", { variants: [{ id: "high" }, { id: "low" }] }),
    model("acme", "painter", { capabilities: { tools: true, output: ["image"], input: ["text"] } }),
    model("acme", "plain", { capabilities: { tools: false, output: ["text"], input: ["text"] } }),
    model("acme", "retired", { enabled: false }),
  ]
  agents ??= [
    { id: "build", mode: "primary", hidden: false },
    { id: "general", mode: "subagent", hidden: false },
    { id: "explore", mode: "subagent", hidden: false },
    { id: "team/reviewer", mode: "all", hidden: false },
    { id: "secret", mode: "subagent", hidden: true },
    { id: "title", mode: "primary", hidden: true },
  ]
  const skills = skillRegistry(sources)
  const hooks = new Map()
  const commands = new Map()
  const messages = []
  const calls = []
  const sessions = new Map([
    ["ses_root", { id: "ses_root" }],
    ["ses_child", { id: "ses_child", parentID: "ses_root" }],
    ["ses_grandchild", { id: "ses_grandchild", parentID: "ses_child" }],
  ])
  let created = 0
  const ctx = {
    options,
    location: { directory },
    rpc: { register: async () => ({ events: { emit: async (name, data) => messages.push({ name, ...data }) } }) },
    skill: skills,
    event: { subscribe: ({ signal }) => ({ async *[Symbol.asyncIterator]() { await new Promise((resolve) => signal.addEventListener("abort", resolve)) } }) },
    agent: { list: async () => ({ location: {}, data: agents }) },
    model: { list: async () => ({ location: {}, data: models }) },
    permission: {
      assert: async (input) => {
        calls.push(["assert", input])
        const rule = rules[`${input.action} ${input.resources.join(",")}`]
        if (rule === "deny") throw Object.assign(new Error(`Permission denied: ${input.action}`), { name: "Tool.Error" })
        if (rule === "decline") throw Object.assign(new Error(""), { name: "Permission.DeclinedError" })
      },
    },
    session: {
      hook: async (name, callback) => hooks.set(name, callback),
      get: async ({ sessionID }) => {
        if (!sessions.has(sessionID)) throw new Error(`Session not found: ${sessionID}`)
        return sessions.get(sessionID)
      },
      create: async (input) => {
        const session = { id: `ses_new${++created}`, ...input }
        sessions.set(session.id, session)
        calls.push(["create", input])
        return session
      },
      synthetic: async (input) => {
        calls.push(["synthetic", input])
        if (input.text.includes("NOQUEUE")) throw new Error("inbox unavailable")
      },
      prompt: async (input) => {
        calls.push(["prompt", input])
        if (input.text.includes("FAIL")) throw new Error("prompt failed")
      },
      remove: async (input) => { calls.push(["remove", input]); sessions.delete(input.sessionID) },
    },
    tool: { hook: async (name, callback) => hooks.set(`tool.${name}`, callback) },
    command: { transform: async (callback) => callback({ add: (command) => commands.set(command.name, command) }) },
  }
  const cleanup = await plugin.setup(ctx)
  return {
    skills, messages, calls, sessions, cleanup,
    async advertised() {
      const { data } = await skills.list()
      return data.filter((entry) => entry.autoinvoke !== false).map((entry) => entry.id).sort()
    },
    command: (name, text, extra = {}, sessionID = "ses_root") => commands.get(name).execute({ sessionID, prompt: { text, ...extra }, delivery: "steer" }),
    prompt: (sessionID = "ses_root") => hooks.get("prompt")({ sessionID }),
    toolCall: (tool, input, sessionID = "ses_root") => hooks.get("tool.execute.before")({ tool, input, sessionID, agent: "build", messageID: "msg_1", id: "call_1", codemode: false }),
    /** OpenCode resolving the model for one of a session's requests. */
    resolve: (sessionID, model, { kind = "primary", agent = "general" } = {}) => hooks.get("experimental.model.resolve")({ sessionID, agent, kind, model }),
    last: () => messages.at(-1),
  }
}
