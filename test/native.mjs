import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"

const temporaryRoot = existsSync("/tmp/opencode") ? "/tmp/opencode" : tmpdir()
const PROVIDER = "agent-controls-test"

// Fixtures are written at test time so this repository holds no SKILL.md that a
// skills installer could pick up.
const FIXTURES = {
  "project-skill": "Project fixture skill from .opencode/skills",
  "quiet-skill": "Quiet fixture skill hidden by its own frontmatter",
  "global-skill": "Global fixture skill from ~/.agents/skills",
  "plugin-skill": "Plugin fixture skill added by another plugin",
}

async function skillFile(directory, id, extra = "") {
  await mkdir(join(directory, id), { recursive: true })
  await writeFile(join(directory, id, "SKILL.md"), `---\nname: ${id}\ndescription: ${FIXTURES[id]}\n${extra}---\n\n# ${id} body\n`)
}

/**
 * A scripted OpenAI-compatible model server. It records every request and
 * replies with text, except that a user message "CALL <tool> <json>" gets that
 * tool call. No real provider is used.
 */
export async function fakeModels(t) {
  const requests = []
  const server = createServer(async (request, response) => {
    let body = ""
    for await (const chunk of request) body += chunk
    const json = JSON.parse(body || "{}")
    const messages = json.messages ?? []
    const last = messages.at(-1)
    requests.push({ model: json.model, variant: request.headers["x-variant"], body, messages })
    const text = typeof last?.content === "string" ? last.content : (last?.content ?? []).map((part) => part.text ?? "").join("")
    const call = last?.role === "user" ? /CALL (\w+) (\{.*\})\s*$/s.exec(text) : null
    response.writeHead(200, { "content-type": "text/event-stream" })
    const send = (delta, finish = null, extra = {}) => response.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: json.model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`)
    if (call) {
      send({ role: "assistant", tool_calls: [{ index: 0, id: `call_${requests.length}`, type: "function", function: { name: call[1], arguments: call[2] } }] })
      send({}, "tool_calls")
    } else {
      send({ role: "assistant", content: `reply from ${json.model}` })
      send({}, "stop")
    }
    response.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: json.model, choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`)
    response.end("data: [DONE]\n\n")
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  return { url: `http://127.0.0.1:${server.address().port}/v1`, requests }
}

async function until(check, what, logs) {
  for (let attempt = 0; attempt < 150; attempt++) {
    const value = await check()
    if (value) return value
    await delay(100)
  }
  throw new Error(`Timed out waiting for ${what}\n${logs()}`)
}

/**
 * Run a real OpenCode V2 server with skills from a project directory, the user's
 * ~/.agents/skills, a frontmatter-hidden skill and another plugin, and a provider
 * whose models answer from the scripted server above.
 */
export async function verifyNativeRuntime(binary, packageRoot, t) {
  const root = await mkdtemp(join(temporaryRoot, "agent-controls-native-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const home = join(root, "home")
  const project = join(root, "project")
  const fake = await fakeModels(t)
  await skillFile(join(home, ".agents", "skills"), "global-skill")
  await skillFile(join(project, ".opencode", "skills"), "project-skill")
  await skillFile(join(project, ".opencode", "skills"), "quiet-skill", "metadata:\n  opencode/autoinvoke: false\n")
  const fixture = join(root, "fixture-plugin")
  await mkdir(fixture)
  await writeFile(join(fixture, "index.js"), `
import { Plugin, Provider, Model, Skill } from "@opencode/plugin"
export default Plugin.define({
  id: "agent-controls-test-fixture",
  async setup(ctx) {
    await ctx.skill.transform((editor) => editor.add({
      id: Skill.ID.make("plugin-skill"),
      name: Skill.Name.make("plugin-skill"),
      description: ${JSON.stringify(FIXTURES["plugin-skill"])},
      path: Skill.Info.fields.path.make(${JSON.stringify(join(fixture, "SKILL.md"))}),
      content: "# plugin-skill body",
    }))
    const id = Provider.ID.make(${JSON.stringify(PROVIDER)})
    const model = (name, edit = () => {}) => {
      const info = Model.Info.default(id, Model.ID.make(name))
      info.capabilities.tools = true
      edit(info)
      return info
    }
    await ctx.provider.transform((editor) => editor.add({
      info: { ...Provider.Info.empty(id), activation: "enabled", package: "@opencode/ai/providers/openai-compatible", settings: { apiKey: "test-only", baseURL: ${JSON.stringify(fake.url)} } },
      models: [
        model("parent"),
        model("child", (info) => { info.variants = [{ id: "high", headers: { "x-variant": "high" } }] }),
        model("denied"),
        model("asked"),
        model("painter", (info) => { info.capabilities.output = ["image"] }),
      ],
    }))
    await ctx.session.hook("title", (event) => { event.result = "agent-controls test" })
  },
})
`)
  await writeFile(join(project, "opencode.json"), JSON.stringify({
    plugins: [fixture, packageRoot],
    model: `${PROVIDER}/parent`,
    // A subagent whose own configured model the policy denies.
    agents: { cheap: { mode: "subagent", description: "Cheap helper", model: `${PROVIDER}/denied` } },
    permissions: [
      { action: "subagent_model", resource: `${PROVIDER}/denied*`, effect: "deny" },
      { action: "subagent_model", resource: `${PROVIDER}/asked*`, effect: "ask" },
    ],
  }))

  const password = randomBytes(16).toString("hex")
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local", "share"), XDG_STATE_HOME: join(home, ".local", "state"), XDG_CACHE_HOME: join(home, ".cache") }
  for (const key of Object.keys(env)) {
    if (key.startsWith("OPENCODE_") || /^(ANTHROPIC|OPENAI|GOOGLE|GITHUB|AWS|AZURE|OPENROUTER).*?(KEY|TOKEN|SECRET|PASSWORD)$/.test(key)) delete env[key]
  }
  env.OPENCODE_PASSWORD = password
  // Code Mode's agent() starts children without OpenCode's subagent tool.
  env.OPENCODE_FLAGS = "codemode_agents"
  const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`
  let output = ""
  const logs = () => output
  const server = spawn(binary, ["serve", "--stdio", "--hostname", "127.0.0.1", "--port", "0"], { cwd: project, env, stdio: ["pipe", "pipe", "pipe"] })
  server.stdout.on("data", (data) => { output = (output + data).slice(-16_000) })
  server.stderr.on("data", (data) => { output = (output + data).slice(-16_000) })
  t.after(async () => {
    if (server.exitCode !== null) return
    server.kill("SIGTERM")
    await Promise.race([new Promise((resolve) => server.once("exit", resolve)), delay(2000)])
    if (server.exitCode === null) server.kill("SIGKILL")
  })
  const base = await until(() => server.exitCode === null ? /"url":"(http:\/\/127\.0\.0\.1:\d+)\/?"/.exec(output)?.[1] : Promise.reject(new Error(`OpenCode exited\n${output}`)), "the server", logs)

  async function call(path, body) {
    return fetch(base + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { "Content-Type": "application/json", authorization },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    })
  }
  async function request(path, body) {
    const response = await call(path, body)
    assert.ok(response.ok, `${path}: ${response.status} ${response.ok ? "" : await response.text()}\n${output}`)
    return response.status === 204 ? undefined : response.json()
  }
  const location = new URLSearchParams({ "location[directory]": project })
  const skills = async () => (await request(`/api/skill?${location}`)).data
  const sessions = async () => (await request(`/api/session?${location}`)).data
  const fixtures = async () => Object.fromEntries((await skills()).filter((skill) => skill.id in FIXTURES).map((skill) => [skill.id, skill.autoinvoke !== false]))

  // Skill directories load after the server starts listening.
  await until(async () => Object.keys(await fixtures()).length === 4, "the fixture skills", logs)
  assert.deepEqual(await fixtures(), { "global-skill": true, "plugin-skill": true, "project-skill": true, "quiet-skill": false }, "no project file leaves every skill as it is")

  const newSession = async () => (await request("/api/session", { title: "agent-controls test", location: { directory: project } })).data
  const session = await newSession()

  const events = new AbortController()
  t.after(() => events.abort())
  const stream = await fetch(`${base}/api/event`, { headers: { authorization }, signal: events.signal })
  assert.ok(stream.ok)
  const reader = stream.body.getReader()
  const decoder = new TextDecoder()
  let buffered = ""
  async function nextStatus() {
    for (;;) {
      const blocks = buffered.split("\n\n")
      buffered = blocks.pop()
      for (const block of blocks) {
        for (const line of block.split("\n").filter((line) => line.startsWith("data:"))) {
          const event = JSON.parse(line.slice(5))
          if (event.type === "rpc.agent-controls.status") return event.data
        }
      }
      const chunk = await Promise.race([
        reader.read(),
        delay(15_000, undefined, { ref: false }).then(() => { throw new Error(`No agent-controls status event\n${output}`) }),
      ])
      assert.ok(!chunk.done)
      buffered += decoder.decode(chunk.value, { stream: true })
    }
  }
  async function command(name, text, { ok = true, extra = {}, target = session } = {}) {
    const response = await call(`/api/session/${target.id}/command`, { name, text, ...extra })
    assert.equal(response.ok, ok, `/${name} ${text}: ${response.status} ${await response.text()}\n${output}`)
    return nextStatus()
  }
  const toggle = async (text, ok) => (await command("skill-toggle", text, { ok })).text
  // A fresh session's request carries only the current skill catalog.
  async function advertisedInRequest() {
    const fresh = await newSession()
    const nonce = `NONCE_${randomBytes(4).toString("hex")}`
    await request(`/api/session/${fresh.id}/prompt`, { text: `Report the request ${nonce}.` })
    const seen = await until(() => fake.requests.find((entry) => entry.body.includes(nonce)), "the prompt's model request", logs)
    return Object.keys(FIXTURES).filter((id) => seen.body.includes(FIXTURES[id])).sort()
  }

  await t.test("/skill-toggle hides and shows skills from every source", async () => {
    const listed = await toggle("list")
    assert.match(listed, /^advertised\tproject-skill\tnative$/m)
    assert.match(listed, /^hidden\tquiet-skill\tnative$/m)
    assert.deepEqual((await request(`/api/session/${session.id}/context`)).data, [], "commands must not start a model turn or queue input")
    assert.deepEqual(await advertisedInRequest(), ["global-skill", "plugin-skill", "project-skill"])

    // Every source is hidden, including skill directories that register after plugins load.
    assert.match(await toggle("default hidden"), /^Skill toggle: 0\/\d+ skills advertised.*\nDefault: hidden \(project file\)/)
    assert.ok((await skills()).every((skill) => skill.autoinvoke === false), JSON.stringify(await skills()))
    assert.deepEqual(await advertisedInRequest(), [])

    assert.match(await toggle("enable quiet-skill global-skill"), /^Skill toggle: 2\/\d+ skills advertised/)
    assert.deepEqual(await fixtures(), { "global-skill": true, "plugin-skill": false, "project-skill": false, "quiet-skill": true })
    assert.deepEqual(await advertisedInRequest(), ["global-skill", "quiet-skill"])
    assert.match(await toggle("enable not-installed", false), /Unknown skill: not-installed/)

    // Outside edits apply at the next prompt.
    await writeFile(join(project, ".opencode", "agent-controls.json"), '{"skills": {"disabled": ["project-skill"]}}\n')
    assert.deepEqual(await advertisedInRequest(), ["global-skill", "plugin-skill"])
    assert.deepEqual(await fixtures(), { "global-skill": true, "plugin-skill": true, "project-skill": false, "quiet-skill": false })

    // Hidden skills remain callable by exact ID.
    await request(`/api/experimental/session/${session.id}/skill`, { id: "project-skill", resume: false })
    assert.match(JSON.stringify(await request(`/api/session/${session.id}/context`)), /# project-skill body/)
  })

  const subagentCall = (input) => `CALL subagent ${JSON.stringify({ description: "scripted", ...input })}`
  const prompt = (target, text) => request(`/api/session/${target.id}/prompt`, { text })
  const childOf = async (parent) => (await sessions()).find((entry) => entry.parentID === parent.id)
  /** Answer the pending subagent_model question on `target` with "allow once". */
  async function answer(target, resource) {
    const pending = await until(async () => (await request(`/api/session/${target.id}/permission`)).data[0], "the permission question", logs)
    assert.deepEqual({ action: pending.action, resources: pending.resources }, { action: "subagent_model", resources: [resource] })
    await request(`/api/session/${target.id}/permission/${pending.id}/reply`, { decision: "once" })
  }

  await t.test("/subagent starts a child on another model and reports to the parent in one turn", async () => {
    const parent = await newSession()
    const text = `${PROVIDER}/child#high @explore Reply with CHILD_NONCE`
    const start = text.indexOf("@explore")
    const status = await command("subagent", text, { target: parent, extra: { agents: [{ name: "explore", mention: { start, end: start + 8, text: "@explore" } }] } })
    assert.equal(status.title, "Subagent")
    const childID = /\(session (ses_\w+)\)/.exec(status.text)?.[1]
    assert.match(status.text, new RegExp(`^Started explore on ${PROVIDER}/child#high \\(session ses_\\w+\\)\\. Its result will be reported to this session\\.$`))
    const child = (await sessions()).find((entry) => entry.id === childID)
    assert.deepEqual({ parentID: child.parentID, agent: child.agent, model: child.model }, { parentID: parent.id, agent: "explore", model: { providerID: PROVIDER, id: "child", variant: "high" } })

    const childRequest = await until(() => fake.requests.find((entry) => entry.body.includes("Reply with CHILD_NONCE")), "the child's model request", logs)
    assert.equal(childRequest.model, "child")
    assert.equal(childRequest.variant, "high", "the variant's settings reach the provider")
    assert.ok(!JSON.stringify(childRequest.messages.at(-1)).includes("@explore"), "the command's model and agent are not part of the child's prompt")

    const wake = await until(() => fake.requests.find((entry) => entry.model === "parent" && entry.body.includes(`<background-result kind=\\"subagent\\" sessionID=\\"${childID}\\"`)), "the parent's wake-up request", logs)
    assert.ok(wake.body.includes(`The user started a subagent with /subagent: agent explore, model ${PROVIDER}/child#high, session ${childID}.`), "the note arrives with the result")
    await until(async () => (await request(`/api/session/${parent.id}/context`)).data.at(-1)?.type === "idle", "the parent to go idle", logs)
    assert.equal(fake.requests.filter((entry) => entry.model === "parent" && entry.body.includes(childID)).length, 1, "the note and the result cost one parent turn")

    // The default depth of one generation: a subagent cannot start another.
    const nested = await command("subagent", `${PROVIDER}/child Go deeper`, { ok: false, target: child })
    assert.match(nested.text, /^Subagent depth limit reached \(1\)\./)
  })

  await t.test("the subagent_model policy is checked when a launch is requested", async () => {
    const before = (await sessions()).length
    const denied = await command("subagent", `${PROVIDER}/denied Say hello`, { ok: false })
    assert.equal(denied.text, `Permission denied: subagent_model (${PROVIDER}/denied)`)
    assert.match((await command("subagent", `${PROVIDER}/painter Draw a fox`, { ok: false })).text, /isn't a chat model/)
    assert.match((await command("subagent", `${PROVIDER}/child#ultra Go`, { ok: false })).text, /Variant "ultra" isn't available/)
    assert.equal((await sessions()).length, before, "nothing was started")

    const blocked = await newSession()
    await prompt(blocked, subagentCall({ agent: "general", prompt: "Reply with BLOCKED_NONCE", model: `${PROVIDER}/denied` }))
    const result = await until(() => fake.requests.find((entry) => entry.body.includes("BLOCKED_NONCE") && entry.messages.some((message) => message.role === "tool")), "the denied tool result", logs)
    assert.match(JSON.stringify(result.messages.at(-1).content), /Permission denied: subagent_model/)
    assert.equal(await childOf(blocked), undefined, "the denied call started no child")

    const allowed = await newSession()
    await prompt(allowed, subagentCall({ agent: "general", prompt: "Reply with ALLOWED_NONCE", model: `${PROVIDER}/child#high` }))
    const child = await until(() => childOf(allowed), "the allowed child", logs)
    assert.deepEqual(child.model, { providerID: PROVIDER, id: "child", variant: "high" })
  })

  await t.test("an ask rule asks once per launch, on the parent's side", async () => {
    const parent = await newSession()
    const launch = call(`/api/session/${parent.id}/command`, { name: "subagent", text: `${PROVIDER}/asked Reply with ASKED_COMMAND` })
    await answer(parent, `${PROVIDER}/asked`)
    assert.ok((await launch).ok)
    assert.match((await nextStatus()).text, new RegExp(`^Started general on ${PROVIDER}/asked`))
    await until(() => fake.requests.find((entry) => entry.model === "asked" && entry.body.includes("ASKED_COMMAND")), "the /subagent child's request", logs)

    const viaTool = await newSession()
    await prompt(viaTool, subagentCall({ agent: "general", prompt: "Reply with ASKED_TOOL", model: `${PROVIDER}/asked` }))
    await answer(viaTool, `${PROVIDER}/asked`)
    await until(() => fake.requests.find((entry) => entry.model === "asked" && entry.body.includes("ASKED_TOOL")), "the tool-launched child's request", logs)
    assert.deepEqual((await request(`/api/permission/request?${location}`)).data, [], "neither child was asked again")
  })

  await t.test("the backstop stops children that no launch check sees", async () => {
    // An agent's configured model, with no model in the call.
    const viaAgent = await newSession()
    await prompt(viaAgent, subagentCall({ agent: "cheap", prompt: "Reply with CHEAP_NONCE" }))
    const child = await until(() => childOf(viaAgent), "the cheap child", logs)
    assert.equal(child.model.id, "denied")
    const reported = await until(() => fake.requests.find((entry) => entry.model === "parent" && entry.body.includes(`<background-result kind=\\"subagent\\" sessionID=\\"${child.id}\\" state=\\"error\\"`)), "the failed result", logs)
    assert.match(reported.body, /Permission denied: subagent_model/)

    // Code Mode's agent(), which does not use OpenCode's subagent tool.
    const viaCodeMode = await newSession()
    const code = `return await agent("Reply with CODEMODE_NONCE", { model: "${PROVIDER}/denied" })`
    await prompt(viaCodeMode, `CALL execute ${JSON.stringify({ code })}`)
    const result = await until(() => fake.requests.find((entry) => entry.body.includes("CODEMODE_NONCE") && entry.messages.some((message) => message.role === "tool")), "the Code Mode result", logs)
    assert.match(JSON.stringify(result.messages.at(-1).content), /Permission denied: subagent_model/)
    assert.ok(await childOf(viaCodeMode), "Code Mode created the child")

    assert.ok(!fake.requests.some((entry) => entry.model === "denied"), "no request ever reached the denied model")
  })
}
