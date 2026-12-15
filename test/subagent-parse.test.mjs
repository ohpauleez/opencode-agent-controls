import assert from "node:assert/strict"
import test from "node:test"
import { checkAgent, checkModel, childTitle, depthReached, formatModelRef, modelResource, parentNote, parseInvocation, parseModelRef } from "../dist/subagent/parse.js"
import { model } from "./harness.mjs"

test("model references follow OpenCode's provider/model#variant rules", () => {
  assert.deepEqual(parseModelRef("openai/gpt-6.1-sol"), { providerID: "openai", id: "gpt-6.1-sol" })
  assert.deepEqual(parseModelRef("openrouter/anthropic/claude-sonnet-5.5#high"), { providerID: "openrouter", id: "anthropic/claude-sonnet-5.5", variant: "high" })
  assert.deepEqual(parseModelRef("ollama/gemma3:4b"), { providerID: "ollama", id: "gemma3:4b" })
  for (const bad of ["gpt-6", "openai/", "/gpt", "openai/gpt#", "openai/gpt#a#b", "open#ai/gpt"]) {
    assert.throws(() => parseModelRef(bad), /is not a model\. Use provider\/model/, bad)
  }
  assert.equal(formatModelRef(parseModelRef("openrouter/anthropic/claude-sonnet-5.5#high")), "openrouter/anthropic/claude-sonnet-5.5#high")
})

test("the model comes first, then an optional @agent, then the prompt", () => {
  assert.deepEqual(parseInvocation({ text: "acme/large#high Review the auth flow" }), {
    model: { providerID: "acme", id: "large", variant: "high" },
    prompt: { text: "Review the auth flow" },
  })
  assert.deepEqual(parseInvocation({ text: "  acme/small   @explore  Map the code  " }), {
    model: { providerID: "acme", id: "small" },
    agent: "explore",
    prompt: { text: "Map the code" },
  })
  assert.equal(parseInvocation({ text: "acme/small\n  Line one\nLine two  " }).prompt.text, "Line one\nLine two")
  assert.equal(parseInvocation({ text: "acme/small Ask @explore later" }).agent, undefined, "only an @agent right after the model selects the agent")
  assert.throws(() => parseInvocation({ text: "" }), /^Error: Usage: \/subagent/)
  assert.throws(() => parseInvocation({ text: "acme/small" }), /Give the subagent a prompt after the model\./)
  assert.throws(() => parseInvocation({ text: "acme/small @explore " }), /after the model and agent\./)
  assert.throws(() => parseInvocation({ text: "Review the auth flow" }), /"Review" is not a model/)
})

test("composer attachments select the agent and move with the prompt", () => {
  const text = "acme/small @reviewer Check @src/a.ts with @explore now"
  const mention = (token) => ({ start: text.indexOf(token), end: text.indexOf(token) + token.length, text: token })
  const result = parseInvocation({
    text,
    agents: [{ name: "team/reviewer", mention: mention("@reviewer") }, { name: "explore", mention: mention("@explore") }],
    files: [{ uri: "file:///p/src/a.ts", mention: mention("@src/a.ts") }, { uri: "file:///p/b.png" }],
    skills: [],
  })
  assert.equal(result.agent, "team/reviewer")
  assert.equal(result.prompt.text, "Check @src/a.ts with @explore now")
  const [file, image] = result.prompt.files
  assert.equal(result.prompt.text.slice(file.mention.start, file.mention.end), "@src/a.ts")
  assert.deepEqual(image, { uri: "file:///p/b.png" }, "attachments without a mention are forwarded as they are")
  assert.deepEqual(result.prompt.agents.map((agent) => agent.name), ["explore"], "the selected agent's mention is removed")
  assert.equal(result.prompt.text.slice(result.prompt.agents[0].mention.start, result.prompt.agents[0].mention.end), "@explore")
  assert.deepEqual(result.prompt.skills, [])
})

test("a file mentioned first is part of the prompt, not an agent", () => {
  const text = "acme/small @README.md summarize"
  const result = parseInvocation({ text, files: [{ uri: "file:///p/README.md", mention: { start: 11, end: 21, text: "@README.md" } }] })
  assert.equal(result.agent, undefined)
  assert.equal(result.prompt.text, "@README.md summarize")
  assert.deepEqual(result.prompt.files[0].mention, { start: 0, end: 10, text: "@README.md" })
})

test("mentions whose offsets don't match the text are matched by text, and their offsets dropped", () => {
  const text = "acme/small @explore Look at @a.ts"
  const shifted = (token, by) => ({ start: text.indexOf(token) + by, end: text.indexOf(token) + token.length + by, text: token })
  const result = parseInvocation({
    text,
    agents: [{ name: "explore", mention: shifted("@explore", 10) }],
    files: [{ uri: "file:///p/a.ts", mention: shifted("@a.ts", 10) }],
  })
  assert.equal(result.agent, "explore")
  assert.equal(result.prompt.text, "Look at @a.ts")
  assert.deepEqual(result.prompt.files, [{ uri: "file:///p/a.ts" }])
})

test("subagents need an enabled chat model with tools and a known variant", () => {
  const models = [
    model("acme", "small"),
    model("acme", "large", { variants: [{ id: "high" }, { id: "low" }] }),
    model("acme", "painter", { capabilities: { tools: true, output: ["image"] } }),
    model("acme", "plain", { capabilities: { tools: false, output: ["text"] } }),
    model("acme", "retired", { enabled: false }),
    model("other", "large-2"),
  ]
  checkModel(models, { providerID: "acme", id: "small" })
  checkModel(models, { providerID: "acme", id: "large", variant: "low" })
  assert.throws(() => checkModel(models, { providerID: "acme", id: "larg" }), /Model "acme\/larg" isn't available here\. Similar: acme\/large, other\/large-2, acme\/small\. Choose one from \/models\./)
  assert.throws(() => checkModel(models, { providerID: "nope", id: "x" }), /^Error: Model "nope\/x" isn't available here\. Choose one from \/models\.$/)
  assert.throws(() => checkModel(models, { providerID: "acme", id: "retired" }), /is disabled/)
  assert.throws(() => checkModel(models, { providerID: "acme", id: "painter" }), /isn't a chat model; subagents need one/)
  assert.throws(() => checkModel(models, { providerID: "acme", id: "plain" }), /doesn't support tools; subagents need them/)
  assert.throws(() => checkModel(models, { providerID: "acme", id: "large", variant: "max" }), /Variant "max" isn't available for "acme\/large"\. Available: high, low\./)
  assert.throws(() => checkModel(models, { providerID: "acme", id: "small", variant: "high" }), /"acme\/small" has no variants\. Remove "#high"\./)
})

test("agents must not be primary-only, as for OpenCode's subagent tool", () => {
  const agents = [
    { id: "build", mode: "primary", hidden: false },
    { id: "general", mode: "subagent", hidden: false },
    { id: "team/reviewer", mode: "all", hidden: false },
    { id: "secret", mode: "subagent", hidden: true },
    { id: "title", mode: "primary", hidden: true },
  ]
  checkAgent(agents, "general")
  checkAgent(agents, "team/reviewer")
  checkAgent(agents, "secret")
  assert.throws(() => checkAgent(agents, "build"), /"build" is a primary agent, not a subagent\. Subagents: general, team\/reviewer\./)
  assert.throws(() => checkAgent(agents, "title"), /"title" is a primary agent/)
  assert.throws(() => checkAgent(agents, "nobody"), /Unknown subagent "nobody"\. Subagents: general, team\/reviewer\./)
})

test("the policy resource treats OpenCode's default variant as none", () => {
  assert.equal(modelResource({ providerID: "acme", id: "large", variant: "default" }), "acme/large")
  assert.equal(modelResource({ providerID: "acme", id: "large", variant: "high" }), "acme/large#high")
  assert.equal(modelResource({ providerID: "openrouter", id: "anthropic/claude" }), "openrouter/anthropic/claude")
})

test("the depth limit walks the parent chain like OpenCode's experimental.subagent_depth", async () => {
  const chain = { root: {}, child: { parentID: "root" }, grandchild: { parentID: "child" } }
  const get = async (id) => chain[id]
  const reached = (session, limit) => depthReached(chain[session], limit, get)
  assert.deepEqual(await Promise.all([reached("root", 0), reached("child", 0)]), [true, true], "0 allows no subagents")
  assert.deepEqual(await Promise.all([reached("root", 1), reached("child", 1)]), [false, true], "1 allows one generation")
  assert.deepEqual(await Promise.all([reached("root", 2), reached("child", 2), reached("grandchild", 2)]), [false, false, true])
})

test("the child's title and the parent's note describe the launch", () => {
  assert.equal(childTitle("explore", "acme/small", "Map   the\nauth flow"), "explore on acme/small: Map the auth flow")
  assert.equal(childTitle("general", "acme/small", "x".repeat(80)), `general on acme/small: ${"x".repeat(59)}…`)
  const note = parentNote("explore", "acme/large#high", "ses_1", "Map the auth flow")
  assert.equal(note, "The user started a subagent with /subagent: agent explore, model acme/large#high, session ses_1.\nIts result arrives as a background result for that session. Its prompt:\n\nMap the auth flow")
  assert.match(parentNote("general", "acme/small", "ses_1", "y".repeat(5000)), /y{4000}\n\[…truncated\]$/)
})
