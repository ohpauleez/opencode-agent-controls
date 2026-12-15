import assert from "node:assert/strict"
import test from "node:test"
import { harness, project } from "./harness.mjs"

const subagent = (h, text, extra, sessionID) => h.command("subagent", text, extra, sessionID)
const kinds = (h) => h.calls.map(([kind]) => kind)
const asserted = (h) => h.calls.filter(([kind]) => kind === "assert").map(([, input]) => `${input.sessionID} ${input.action} ${input.resources.join(",")}`)

test("/subagent checks permissions, starts the child, then tells the parent", async (t) => {
  const h = await harness(await project(t))
  t.after(() => h.cleanup())
  await subagent(h, "acme/large#high @explore Review the auth flow")
  assert.deepEqual(h.calls, [
    ["assert", { sessionID: "ses_root", action: "subagent", resources: ["explore"], save: ["explore"] }],
    ["assert", { sessionID: "ses_root", action: "subagent_model", resources: ["acme/large#high"], save: ["acme/large#high"] }],
    ["create", { parentID: "ses_root", agent: "explore", model: { providerID: "acme", id: "large", variant: "high" }, title: "explore on acme/large#high: Review the auth flow" }],
    ["prompt", { text: "Review the auth flow", sessionID: "ses_new1" }],
    ["synthetic", {
      sessionID: "ses_root",
      text: "The user started a subagent with /subagent: agent explore, model acme/large#high, session ses_new1.\nIts result arrives as a background result for that session. Its prompt:\n\nReview the auth flow",
      description: "Subagent: explore on acme/large#high",
      delivery: "steer",
      resume: false,
    }],
  ])
  assert.deepEqual(h.last(), {
    name: "status",
    sessionID: "ses_root",
    title: "Subagent",
    text: "Started explore on acme/large#high (session ses_new1). Its result will be reported to this session.",
  })
})

test("a launch whose prompt is refused removes the child and leaves the parent no note", async (t) => {
  const h = await harness(await project(t))
  t.after(() => h.cleanup())
  await assert.rejects(subagent(h, "acme/small Please FAIL"), /prompt failed/)
  assert.deepEqual(kinds(h).slice(-3), ["create", "prompt", "remove"])
  assert.ok(!kinds(h).includes("synthetic"), "no note announces a subagent that never started")
  assert.equal(h.sessions.has("ses_new1"), false)
})

test("a note that cannot be queued does not undo a started child", async (t) => {
  const h = await harness(await project(t))
  t.after(() => h.cleanup())
  await subagent(h, "acme/small NOQUEUE check this")
  assert.match(h.last().text, /^Started general on acme\/small \(session ses_new1\)\..*\nThe note telling this session about it could not be queued: inbox unavailable$/)
  assert.ok(h.sessions.has("ses_new1"))
})

test("the default agent is general, or the subagent.agent option; hidden subagents are allowed", async (t) => {
  const h = await harness(await project(t))
  t.after(() => h.cleanup())
  await subagent(h, "acme/small Summarize the README")
  await subagent(h, "acme/small @secret Look")
  assert.deepEqual(h.calls.filter(([kind]) => kind === "create").map(([, input]) => input.agent), ["general", "secret"])

  const other = await harness(await project(t), { options: { subagent: { agent: "team/reviewer" } } })
  t.after(() => other.cleanup())
  await subagent(other, "acme/small Review it")
  assert.equal(other.calls.find(([kind]) => kind === "create")[1].agent, "team/reviewer")
})

test("the subagent.depth option limits nesting like experimental.subagent_depth", async (t) => {
  const dir = await project(t)
  const rejects = /Subagent depth limit reached \((\d)\)\. Raise the "subagent.depth" option, and OpenCode's "experimental.subagent_depth"/
  const none = await harness(dir, { options: { subagent: { depth: 0 } } })
  t.after(() => none.cleanup())
  await assert.rejects(subagent(none, "acme/small Go"), rejects)

  const one = await harness(dir)
  t.after(() => one.cleanup())
  await subagent(one, "acme/small Go")
  await assert.rejects(subagent(one, "acme/small Go", {}, "ses_child"), rejects)

  const two = await harness(dir, { options: { subagent: { depth: 2 } } })
  t.after(() => two.cleanup())
  await subagent(two, "acme/small Go", {}, "ses_child")
  assert.equal(two.calls.find(([kind]) => kind === "create")[1].parentID, "ses_child")
  await assert.rejects(subagent(two, "acme/small Go", {}, "ses_grandchild"), /limit reached \(2\)/)

  for (const depth of [-1, 1.5, "2"]) {
    await assert.rejects(harness(dir, { options: { subagent: { depth } } }), /"subagent.depth" must be a non-negative integer/)
  }
})

test("composer attachments go to the child with their mentions moved", async (t) => {
  const h = await harness(await project(t))
  t.after(() => h.cleanup())
  const text = "acme/small @explore Read @a.ts"
  await subagent(h, text, {
    agents: [{ name: "explore", mention: { start: 11, end: 19, text: "@explore" } }],
    files: [{ uri: "file:///p/a.ts", mention: { start: 25, end: 30, text: "@a.ts" } }],
  })
  const [, prompt] = h.calls.find(([kind]) => kind === "prompt")
  assert.deepEqual(prompt, { text: "Read @a.ts", agents: [], files: [{ uri: "file:///p/a.ts", mention: { start: 5, end: 10, text: "@a.ts" } }], sessionID: "ses_new1" })
})

test("a denied or declined permission starts nothing and says why", async (t) => {
  const h = await harness(await project(t), { rules: { "subagent_model acme/large": "deny", "subagent_model acme/small": "decline", "subagent general": "deny" } })
  t.after(() => h.cleanup())
  await assert.rejects(subagent(h, "acme/large @explore Go"), /^Error: Permission denied: subagent_model \(acme\/large\)$/)
  assert.equal(h.last().text, "Permission denied: subagent_model (acme/large)")
  await assert.rejects(subagent(h, "acme/small @explore Go"), /The subagent_model request for acme\/small was declined\./)
  await assert.rejects(subagent(h, "acme/large Go"), /Permission denied: subagent \(general\)/)
  assert.ok(h.calls.every(([kind]) => kind === "assert"), "nothing was created or prompted")
})

test("invalid models and agents fail before any permission check", async (t) => {
  const h = await harness(await project(t))
  t.after(() => h.cleanup())
  await assert.rejects(subagent(h, "acme/painter Draw"), /isn't a chat model/)
  await assert.rejects(subagent(h, "acme/large#max Go"), /Variant "max" isn't available/)
  await assert.rejects(subagent(h, "acme/small @build Go"), /"build" is a primary agent/)
  await assert.rejects(subagent(h, "acme/small @nobody Go"), /Unknown subagent "nobody"/)
  await assert.rejects(subagent(h, "gpt Go"), /"gpt" is not a model/)
  assert.deepEqual(h.calls, [])
  assert.equal(h.last().title, "Subagent")
})

test("/subagent without a model shows the usage", async (t) => {
  const h = await harness(await project(t))
  t.after(() => h.cleanup())
  await subagent(h, "")
  assert.match(h.last().text, /^Usage: \/subagent provider\/model\[#variant\] \[@agent\] <prompt>/)
  await subagent(h, "help")
  assert.match(h.last().text, /^Usage:/)
  assert.deepEqual(h.calls, [])
})

test("the model's subagent calls with an explicit model are checked on the parent's tool call", async (t) => {
  const h = await harness(await project(t), { rules: { "subagent_model acme/large#high": "deny" } })
  t.after(() => h.cleanup())
  await h.toolCall("subagent", { agent: "general", prompt: "Go", description: "go", model: "acme/small" })
  assert.deepEqual(h.calls, [["assert", {
    sessionID: "ses_root",
    agent: "build",
    action: "subagent_model",
    resources: ["acme/small"],
    save: ["acme/small"],
    source: { type: "tool", messageID: "msg_1", id: "call_1" },
  }]])
  await assert.rejects(h.toolCall("subagent", { agent: "general", prompt: "Go", model: "acme/large#high" }), /Permission denied: subagent_model/)
  await h.toolCall("subagent", { agent: "general", prompt: "Go" })
  await h.toolCall("read", { path: "README.md", model: "acme/large#high" })
  assert.equal(h.calls.length, 2, "calls without a model, and other tools, are not checked here")
})

test("calls OpenCode's subagent tool will reject are left to it, so they never prompt", async (t) => {
  const h = await harness(await project(t))
  t.after(() => h.cleanup())
  await h.toolCall("subagent", { agent: "build", prompt: "Go", model: "acme/small" })
  await h.toolCall("subagent", { agent: "nobody", prompt: "Go", model: "acme/small" })
  await h.toolCall("subagent", { agent: "general", prompt: "Go", model: "acme/painter" })
  await h.toolCall("subagent", { agent: "general", prompt: "Go", model: "not-a-model" })
  await h.toolCall("subagent", { agent: "general", prompt: "Go", model: "acme/small" }, "ses_child")
  assert.deepEqual(h.calls, [])
})

test("the backstop checks every child session's model once, wherever the child came from", async (t) => {
  const h = await harness(await project(t))
  t.after(() => h.cleanup())
  const ref = (id, variant) => ({ providerID: "acme", id, ...(variant ? { variant } : {}) })

  // Top-level sessions and auxiliary requests are not subagents.
  await h.resolve("ses_root", ref("large"))
  await h.resolve("ses_child", ref("large"), { kind: "title" })
  assert.deepEqual(h.calls, [])

  // A child nothing approved (Code Mode, no model, an agent's configured model): asked in the child, once.
  await h.resolve("ses_child", ref("large", "default"), { agent: "explore" })
  await h.resolve("ses_child", ref("large", "default"), { agent: "explore" })
  assert.deepEqual(h.calls, [["assert", { sessionID: "ses_child", agent: "explore", action: "subagent_model", resources: ["acme/large"], save: ["acme/large"] }]])
  // A continued child switched to another model is checked again.
  await h.resolve("ses_child", ref("large", "high"))
  assert.deepEqual(asserted(h), ["ses_child subagent_model acme/large", "ses_child subagent_model acme/large#high"])
})

test("children of an approved launch are not asked twice", async (t) => {
  const h = await harness(await project(t))
  t.after(() => h.cleanup())
  await subagent(h, "acme/large Go")
  await h.resolve("ses_new1", { providerID: "acme", id: "large", variant: "default" })
  assert.deepEqual(asserted(h), ["ses_root subagent general", "ses_root subagent_model acme/large"], "/subagent approved its child")

  // The tool call's approval is claimed by one new child of that parent, on that model.
  h.sessions.set("ses_a", { id: "ses_a", parentID: "ses_root" })
  h.sessions.set("ses_b", { id: "ses_b", parentID: "ses_root" })
  await h.toolCall("subagent", { agent: "general", prompt: "Go", model: "acme/small" })
  await h.resolve("ses_a", { providerID: "acme", id: "small", variant: "default" })
  await h.resolve("ses_b", { providerID: "acme", id: "small" })
  assert.deepEqual(asserted(h).slice(2), ["ses_root subagent_model acme/small", "ses_b subagent_model acme/small"])
})

test("a denied child model fails its request every time", async (t) => {
  const h = await harness(await project(t), { rules: { "subagent_model acme/large": "deny" } })
  t.after(() => h.cleanup())
  await assert.rejects(h.resolve("ses_child", { providerID: "acme", id: "large" }), /Permission denied: subagent_model/)
  await assert.rejects(h.resolve("ses_child", { providerID: "acme", id: "large" }), /Permission denied: subagent_model/)
  await h.resolve("ses_missing", { providerID: "acme", id: "large" })
  assert.equal(asserted(h).length, 2, "an unknown session is left alone")
})
