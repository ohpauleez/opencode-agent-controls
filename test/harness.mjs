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

export const BASE_PERMISSIONS = [
  { action: "*", resource: "*", effect: "allow" },
  { action: "read", resource: "*.env", effect: "ask" },
  { action: "read", resource: "*.env.*", effect: "ask" },
  { action: "read", resource: "*.env.example", effect: "allow" },
]

/** OpenCode's skill registry: rebuilds only when invalidated by transform, dispose, or reload. */
function skillRegistry(sources, onInvalidate) {
  const transforms = []
  let dirty = true
  let cached = []
  const state = {
    transforms,
    registrations: 0,
    disposals: 0,
    reloads: 0,
    rebuilds: 0,
    invalidate() {
      const wasClean = !dirty
      dirty = true
      if (wasClean && onInvalidate) onInvalidate()
    },
    async transform(callback) {
      transforms.push(callback)
      state.registrations++
      state.invalidate()
      let disposed = false
      return {
        async dispose() {
          if (disposed) return
          disposed = true
          const index = transforms.indexOf(callback)
          if (index !== -1) transforms.splice(index, 1)
          state.disposals++
          state.invalidate()
        },
      }
    },
    async reload() {
      state.reloads++
      state.invalidate()
    },
    async list() {
      if (dirty) {
        const skills = new Map(sources.map((source) => [source.id, structuredClone(source)]))
        const editor = {
          list: () => [...skills.values()],
          get: (id) => skills.get(id),
          add: (value) => skills.set(value.id, structuredClone(value)),
          update: (id, update) => { if (skills.has(id)) update(skills.get(id)) },
          remove: (id) => skills.delete(id),
        }
        for (const transform of transforms) transform(editor)
        cached = [...skills.values()]
        dirty = false
        state.rebuilds++
      }
      return { location: {}, data: structuredClone(cached) }
    },
  }
  return state
}

function toolRegistry(onReload) {
  const transforms = []
  const state = {
    transforms,
    registrations: 0,
    disposals: 0,
    reloads: 0,
    async transform(callback) {
      transforms.push(callback)
      state.registrations++
      let disposed = false
      return {
        async dispose() {
          if (disposed) return
          disposed = true
          const index = transforms.indexOf(callback)
          if (index !== -1) transforms.splice(index, 1)
          state.disposals++
        },
      }
    },
    async reload() {
      state.reloads++
      if (onReload) await onReload()
    },
    async list() {
      const tools = new Map()
      const editor = {
        list: () => [...tools.values()],
        get: (id) => tools.get(id),
        namespace: () => {},
        add: (tool) => {
          const id = tool.options?.namespace ? `${tool.options.namespace}_${tool.name}` : tool.name
          tools.set(id, { ...tool, id })
        },
        update: (id, update) => { if (tools.has(id)) update(tools.get(id)) },
        remove: (id) => tools.delete(id),
      }
      for (const transform of transforms) transform(editor)
      return [...tools.values()]
    },
  }
  return state
}

function eventBus() {
  const subscribers = new Set()
  return {
    emit(event) {
      for (const subscriber of subscribers) subscriber.push(event)
    },
    subscribe({ types, signal } = {}) {
      const queue = []
      let waiting
      let closed = Boolean(signal?.aborted)
      const subscriber = {
        push(event) {
          if (closed) return
          if (types && !types.includes(event.type)) return
          if (waiting) {
            const resolve = waiting
            waiting = undefined
            resolve({ value: event, done: false })
          } else {
            queue.push(event)
          }
        },
      }
      if (!closed) {
        subscribers.add(subscriber)
        signal?.addEventListener("abort", () => {
          closed = true
          subscribers.delete(subscriber)
          if (waiting) {
            const resolve = waiting
            waiting = undefined
            resolve({ value: undefined, done: true })
          }
        }, { once: true })
      }
      return {
        [Symbol.asyncIterator]() {
          return {
            next() {
              if (queue.length > 0) return Promise.resolve({ value: queue.shift(), done: false })
              if (closed) return Promise.resolve({ value: undefined, done: true })
              return new Promise((resolve) => { waiting = resolve })
            },
          }
        },
      }
    },
  }
}

/**
 * Load the plugin against a simulated OpenCode context. `rules` maps
 * `action resource` to "deny" or "decline"; everything else is allowed.
 */
export async function harness(
  directory,
  {
    options = {},
    sources,
    models,
    agents,
    rules = {},
    sessions: initialSessions,
    autoEvents = false,
    failAgentGet = false,
    failSessionGet = false,
    onAgentGet,
    onToolReload,
  } = {},
) {
  sources ??= [skill("alpha"), skill("beta", { autoinvoke: true }), skill("quiet", { autoinvoke: false }), skill("bare", { description: undefined })]
  models ??= [
    model("acme", "small"),
    model("acme", "large", { variants: [{ id: "high" }, { id: "low" }] }),
    model("acme", "painter", { capabilities: { tools: true, output: ["image"], input: ["text"] } }),
    model("acme", "plain", { capabilities: { tools: false, output: ["text"], input: ["text"] } }),
    model("acme", "retired", { enabled: false }),
  ]
  agents ??= [
    { id: "build", mode: "primary", hidden: false, permissions: [...BASE_PERMISSIONS] },
    { id: "general", mode: "subagent", hidden: false, permissions: [...BASE_PERMISSIONS] },
    { id: "explore", mode: "subagent", hidden: false, permissions: [...BASE_PERMISSIONS, { action: "*", resource: "*", effect: "deny" }, { action: "read", resource: "*", effect: "allow" }] },
    { id: "team/reviewer", mode: "all", hidden: false, permissions: [...BASE_PERMISSIONS] },
    { id: "secret", mode: "subagent", hidden: true, permissions: [...BASE_PERMISSIONS] },
    { id: "title", mode: "primary", hidden: true, permissions: [{ action: "*", resource: "*", effect: "deny" }] },
  ]
  const bus = eventBus()
  const skills = skillRegistry(sources, autoEvents ? () => bus.emit({ type: "skill.updated", location: { directory }, data: {} }) : undefined)
  const tools = toolRegistry(onToolReload)
  const hooks = new Map()
  const commands = new Map()
  const messages = []
  const calls = []
  const disposals = { hooks: 0, commands: 0 }
  const sessions = new Map(initialSessions ?? [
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
    event: { subscribe: (input) => bus.subscribe(input) },
    agent: {
      list: async () => ({ location: {}, data: agents }),
      get: async ({ agentID }) => {
        if (onAgentGet) await onAgentGet(agentID)
        if (failAgentGet) throw new Error("agent service unavailable")
        const found = agents.find((entry) => entry.id === agentID)
        if (!found) throw new Error(`Agent not found: ${agentID}`)
        return { location: {}, data: found }
      },
    },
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
      hook: async (name, callback) => {
        hooks.set(name, callback)
        let disposed = false
        return {
          async dispose() {
            if (disposed) return
            disposed = true
            if (hooks.get(name) === callback) hooks.delete(name)
            disposals.hooks++
          },
        }
      },
      get: async ({ sessionID }) => {
        if (failSessionGet) throw new Error("session service unavailable")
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
    tool: {
      hook: async (name, callback) => {
        hooks.set(`tool.${name}`, callback)
        return { async dispose() { if (hooks.get(`tool.${name}`) === callback) hooks.delete(`tool.${name}`) } }
      },
      transform: tools.transform,
      reload: tools.reload,
      list: tools.list,
    },
    command: {
      transform: async (callback) => {
        const added = []
        callback({ add: (command) => { added.push(command.name); commands.set(command.name, command) } })
        let disposed = false
        return {
          async dispose() {
            if (disposed) return
            disposed = true
            for (const name of added) commands.delete(name)
            disposals.commands++
          },
        }
      },
    },
  }
  const cleanup = await plugin.setup(ctx)
  return {
    skills, tools, messages, calls, sessions, disposals, cleanup,
    /** Skills whose autoinvoke flag is not false (including undescribed skills). */
    async flagEnabled() {
      const { data } = await skills.list()
      return data.filter((entry) => entry.autoinvoke !== false).map((entry) => entry.id).sort()
    },
    /** Registry-advertised skills (`autoinvoke !== false` and a description). */
    async advertised() {
      const { data } = await skills.list()
      return data.filter((entry) => entry.autoinvoke !== false && Boolean(entry.description)).map((entry) => entry.id).sort()
    },
    async listTools() {
      return await tools.list()
    },
    async getTool(name) {
      return (await tools.list()).find((entry) => entry.id === name)
    },
    async callTool(name, input = {}, { sessionID = "ses_root", agent = "build" } = {}) {
      const tool = (await tools.list()).find((entry) => entry.id === name)
      if (!tool) throw new Error(`Tool not registered: ${name}`)
      return tool.execute(input, {
        sessionID,
        agent,
        messageID: "msg_1",
        id: "call_1",
        signal: new AbortController().signal,
        progress: async () => {},
      })
    },
    async emitSkillUpdated(dir = directory) {
      bus.emit({ type: "skill.updated", location: { directory: dir }, data: {} })
      await new Promise((resolve) => setTimeout(resolve, 20))
    },
    setSessionPermissions(sessionID, permissions) {
      const session = sessions.get(sessionID)
      if (!session) throw new Error(`Session not found: ${sessionID}`)
      session.permissions = permissions
    },
    command: (name, text, extra = {}, sessionID = "ses_root") => commands.get(name).execute({ sessionID, prompt: { text, ...extra }, delivery: "steer" }),
    prompt: (sessionID = "ses_root") => hooks.get("prompt")({ sessionID }),
    toolCall: (tool, input, sessionID = "ses_root") => hooks.get("tool.execute.before")({ tool, input, sessionID, agent: "build", messageID: "msg_1", id: "call_1", codemode: false }),
    /** OpenCode resolving the model for one of a session's requests. */
    resolve: (sessionID, model, { kind = "primary", agent = "general" } = {}) => hooks.get("experimental.model.resolve")({ sessionID, agent, kind, model }),
    last: () => messages.at(-1),
  }
}
