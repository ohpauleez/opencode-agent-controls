import assert from "node:assert/strict"
import test from "node:test"
import { bareSubagent, modelOptions, searchModels, setupPicker } from "../dist/subagent/picker.js"
import { model } from "./harness.mjs"
import tui from "../dist/tui.js"

test("only a bare, case-sensitive /subagent opens the picker", () => {
  for (const text of ["/subagent", "/subagent ", " \t/subagent\n"]) assert.equal(bareSubagent(text), true, text)
  for (const text of ["", "/Subagent", "/subagents", "/subagent help", "/subagent acme/small", "hello /subagent", "/subagent @explore"]) assert.equal(bareSubagent(text), false, text)
})

test("model options match server eligibility, are sorted by provider, and omit variants", () => {
  const options = modelOptions([
    model("z", "big", { name: "Reasoner", variants: [{ id: "high" }] }),
    model("a", "small", { name: "Fast model" }),
    model("a", "retired", { enabled: false }),
    model("a", "image", { capabilities: { tools: true, output: ["image"] } }),
    model("a", "plain", { capabilities: { tools: false, output: ["text"] } }),
    model("z", "another"),
  ], [{ id: "z", name: "Alpha Provider" }])
  assert.deepEqual(options.map((option) => option.value), ["a/small", "z/another", "z/big"])
  assert.equal(options[2].description, "Reasoner")
  assert.equal(options[2].category, "Alpha Provider")
  assert.deepEqual(searchModels("alpha reason", options), [options[2]])
  assert.deepEqual(searchModels("A/SMALL", options), [options[0]])
  assert.deepEqual(searchModels("missing", options), [])
  assert.deepEqual(searchModels("", options), options)
})

function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

/** Simulate only public TUI APIs. Draft attachments live independently of editor text. */
function harness({ text = "/subagent", models = [model("acme", "small"), model("acme", "large")], route = { type: "session", sessionID: "ses_one" }, mode = "normal" } = {}) {
  let inputMode = "base"
  const editor = {
    plainText: text, focused: true, isDestroyed: false, traits: { owner: "opencode", role: "prompt" }, extmarks: {},
    cursorOffset: 0,
    focus() { this.focused = true; ctx.renderer.currentFocusedEditor = this; ctx.renderer.currentFocusedRenderable = this },
    gotoBufferEnd() { this.cursorOffset = this.plainText.length },
    insertText(value) { this.plainText = this.plainText.slice(0, this.cursorOffset) + value + this.plainText.slice(this.cursorOffset); this.cursorOffset += value.length },
  }
  const attachments = { files: [{ uri: "file:///fixture.txt" }], agents: [{ name: "explore" }], skills: [{ id: "research" }] }
  const dialogs = [], toasts = [], layers = []
  let stopped = false
  const composer = { mode, sessionID: route.type === "session" ? route.sessionID : undefined }
  const ctx = {
    location: { directory: "/project" },
    renderer: { currentFocusedEditor: editor, currentFocusedRenderable: editor },
    data: { location: {
      default: () => ({ directory: "/project" }),
      model: { list: () => models, sync: async () => {} },
      provider: { list: () => [{ id: "acme", name: "Acme" }] },
    } },
    keymap: { layer: (factory) => layers.push(factory), mode: { current: () => inputMode } },
    ui: {
      slot: ({ render }) => { render(composer); return () => { stopped = true } },
      router: { current: () => route },
      model: { current: () => ({ providerID: "acme", modelID: "large", variant: "high" }) },
      toast: { show: (options) => toasts.push(options) },
      dialog: { select: (options) => {
        const result = deferred()
        inputMode = "modal"
        editor.focused = false
        ctx.renderer.currentFocusedEditor = null
        ctx.renderer.currentFocusedRenderable = null
        dialogs.push({ options, result })
        return result.promise
      } },
    },
  }
  const cleanup = setupPicker(ctx)
  function submit(id = "input.submit") {
    const event = { prevented: false, stopped: false, preventDefault() { this.prevented = true }, stopPropagation() { this.stopped = true } }
    const layer = layers[0]()
    const result = layer.commands.find((command) => command.id === id).run(undefined, event)
    return { result, event }
  }
  async function close(value, { mode = "base", focus = null } = {}) {
    inputMode = mode
    ctx.renderer.currentFocusedRenderable = focus
    dialogs.at(-1).result.resolve(value)
    await new Promise((resolve) => setImmediate(resolve))
  }
  return { ctx, editor, composer, dialogs, toasts, layers, submit, close, cleanup, attachments, stopped: () => stopped, route: (value) => { route = value }, inputMode: (value) => { inputMode = value } }
}

test("selection fills the original draft, preserves attachments, and highlights only the base model", async () => {
  const h = harness()
  const original = structuredClone(h.attachments)
  const { event, result } = h.submit()
  assert.equal(result, undefined)
  assert.equal(event.prevented && event.stopped, true)
  assert.equal(h.editor.plainText, "/subagent", "do not clear the composer for a server round trip")
  assert.equal(h.dialogs.length, 1)
  assert.equal(h.dialogs[0].options.current, "acme/large")
  assert.equal(h.dialogs[0].options.title, "Subagent model")
  assert.equal(h.layers[0]().commands.some((command) => command.slash), false)
  await h.close("acme/small")
  assert.equal(h.editor.plainText, "/subagent acme/small ")
  assert.equal(h.editor.cursorOffset, h.editor.plainText.length)
  assert.equal(h.editor.focused, true)
  assert.deepEqual(h.attachments, original)
  assert.deepEqual(h.toasts, [])
  assert.deepEqual(h.ctx.ui.model.current(), { providerID: "acme", modelID: "large", variant: "high" })
})

test("Escape retains the command for manual entry, including home and whitespace", async () => {
  for (const text of ["/subagent", "/subagent ", "  /subagent\t"]) {
    const h = harness({ text, route: { type: "home" } })
    h.submit("prompt.submit")
    await h.close(undefined)
    assert.equal(h.editor.plainText, text + (/\s$/.test(text) ? "" : " "))
    assert.equal(h.editor.focused, true)
  }
})

test("all non-bare commands fall through synchronously without consuming their submit event", () => {
  for (const text of ["ordinary prompt", "/subagent help", "/subagent acme/small Go", "/models", ""]) {
    const h = harness({ text })
    assert.equal(h.layers[0]().enabled(), false, "do not shadow native command discovery for other drafts")
    for (const id of ["input.submit", "prompt.submit"]) {
      const { event, result } = h.submit(id)
      assert.equal(result, false)
      assert.equal(event.prevented || event.stopped, false)
    }
    assert.deepEqual(h.dialogs, [])
    assert.equal(h.editor.plainText, text)
  }
})

test("shell, plugin routes, and non-composer editors are not intercepted", () => {
  const cases = [
    (h) => { h.composer.mode = "shell" },
    (h) => h.route({ type: "plugin", name: "other" }),
    (h) => { h.editor.value = h.editor.plainText },
    (h) => { h.editor.traits = { role: "other" } },
    (h) => { h.editor.focused = false },
    (h) => { h.editor.isDestroyed = true },
    (h) => { h.ctx.renderer.currentFocusedEditor = null },
  ]
  for (const change of cases) {
    const h = harness()
    change(h)
    assert.equal(h.submit().result, false)
    assert.deepEqual(h.dialogs, [])
  }
})

test("duplicate submissions do not open overlapping pickers", async () => {
  const h = harness()
  const loading = deferred()
  h.ctx.data.location.model.list = () => undefined
  h.ctx.data.location.model.sync = () => loading.promise
  h.submit()
  assert.equal(h.submit().event.prevented, true)
  h.ctx.data.location.model.list = () => [model("acme", "small")]
  loading.resolve()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(h.dialogs.length, 1)
  await h.close(undefined)
  h.submit()
  assert.equal(h.dialogs.length, 2, "cancellation permits another invocation")
  await h.close(undefined)
})

test("empty catalogs and loading failures report locally without submitting or clearing the draft", async () => {
  const empty = harness({ models: [] })
  empty.submit()
  assert.deepEqual(empty.dialogs, [])
  assert.match(empty.toasts[0].message, /No enabled chat models with tool support/)
  assert.equal(empty.editor.plainText, "/subagent ")
  const failed = harness()
  failed.ctx.data.location.model.list = () => undefined
  failed.ctx.data.location.model.sync = async () => { throw new Error("disconnected") }
  failed.submit()
  await new Promise((resolve) => setImmediate(resolve))
  assert.match(failed.toasts[0].message, /disconnected/)
  assert.equal(failed.editor.plainText, "/subagent")
  assert.deepEqual(failed.dialogs, [])
})

test("stale interactions, replacement dialogs, and plugin cleanup never write into another draft", async () => {
  const cases = [
    (h) => h.route({ type: "session", sessionID: "ses_other" }),
    (h) => h.route({ type: "home" }),
    (h) => { h.ctx.location = { directory: "/other" } },
    (h) => { h.ctx.location.directory = "/other" },
    (h) => { h.ctx.location = { directory: "/project", workspaceID: "other" } },
    (h) => { h.editor.plainText = "new draft" },
    (h) => { h.editor.isDestroyed = true },
    (h) => { h.composer.mode = "shell" },
    (h) => { h.composer.sessionID = "ses_other"; h.route({ type: "session", sessionID: "ses_other" }) },
    (h) => h.cleanup(),
  ]
  for (const change of cases) {
    const h = harness()
    h.submit()
    change(h)
    const text = h.editor.plainText
    await h.close("acme/small")
    assert.equal(h.editor.plainText, text)
  }
  const replaced = harness()
  replaced.submit()
  await replaced.close(undefined, { mode: "modal" })
  assert.equal(replaced.editor.plainText, "/subagent")
  const focused = harness()
  focused.submit()
  await focused.close("acme/small", { focus: { isDestroyed: false } })
  assert.equal(focused.editor.plainText, "/subagent")
})

test("navigation during catalog loading never opens a late dialog", async () => {
  const h = harness()
  const loading = deferred()
  h.ctx.data.location.model.list = () => undefined
  h.ctx.data.location.model.sync = () => loading.promise
  h.submit()
  h.route({ type: "session", sessionID: "ses_other" })
  loading.resolve()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(h.dialogs, [])
  assert.equal(h.editor.plainText, "/subagent")
})

test("TUI unloading disposes both the picker and feedback subscription", () => {
  let slotStopped = false, feedbackStopped = false
  const cleanup = tui.setup({
    ui: { slot: () => () => { slotStopped = true } },
    client: { rpc: () => ({ events: { on: () => () => { feedbackStopped = true } } }) },
  })
  cleanup()
  assert.equal(slotStopped && feedbackStopped, true)
})
