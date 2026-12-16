import assert from "node:assert/strict"
import { writeFile } from "node:fs/promises"
import { setTimeout as delay } from "node:timers/promises"

/** Runs inside the pinned CLI: real composer, keymap, dialogs, and server plugin. */
export async function run(ctx, output, customSubmit = false) {
  const checks = []
  async function until(check, description) {
    for (let i = 0; i < 200; i++) {
      const result = await check()
      if (result) return result
      await delay(25)
    }
    throw new Error(`Timed out: ${description} (mode ${ctx.keymap.mode.current()}, editor ${ctx.renderer.currentFocusedEditor?.plainText})`)
  }
  const press = (name, extra = {}) => ctx.renderer.keyInput.processParsedKey({
    name, ctrl: false, meta: false, shift: false, option: false, super: false, hyper: false,
    sequence: name, raw: name, eventType: "press", ...extra,
  })
  const editor = () => ctx.renderer.currentFocusedEditor
  const submit = () => customSubmit ? press("s", { ctrl: true }) : press("return")
  async function type(text) {
    ctx.renderer.keyInput.processPaste(Buffer.from(text))
    await delay(100)
  }
  async function bare() {
    await type("/subagent ")
    submit()
    await until(() => ctx.keymap.mode.current() === "modal" && editor() && "value" in editor(), "model dialog")
  }
  const sessions = async () => (await ctx.client.session.list({ location: ctx.location ?? ctx.data.location.default() })).data
  try {
    await until(() => editor() && ctx.data.location.model.list()?.some((model) => model.providerID === "picker-test") && ctx.data.location.command.list()?.some((command) => command.name === "subagent"), "loaded composer and catalogs")
    const original = editor()
    const originalModel = ctx.ui.model.current()
    const before = await sessions()
    await bare()
    assert.equal(original.plainText, "/subagent ", "Enter must not clear the draft")
    assert.deepEqual(await sessions(), before, "opening must not create a session")
    press("escape")
    await until(() => editor() === original && original.focused, "focus after Escape")
    assert.equal(original.plainText, "/subagent ")
    checks.push("bare Enter and Escape preserve the draft without session activity")

    // A palette/programmatic submission takes the same local picker path.
    ctx.keymap.dispatch("prompt.submit")
    await until(() => ctx.keymap.mode.current() === "modal" && editor() && "value" in editor(), "programmatic model dialog")
    press("escape")
    await until(() => editor() === original && original.focused, "focus after programmatic picker")
    checks.push("programmatic prompt.submit opens the same picker")

    if (customSubmit) {
      press("g", { ctrl: true })
      await until(() => ctx.keymap.mode.current() === "modal" && editor() && "value" in editor(), "remapped prompt.submit")
      press("escape")
      await until(() => editor() === original && original.focused, "focus after remapped prompt.submit")
      checks.push("remapped prompt.submit binding opens the picker")
    }

    // Enter first completes the slash suggestion; only the next submission opens the picker.
    ctx.keymap.dispatch("prompt.clear")
    await delay(50)
    await type("/subag")
    await until(() => ctx.keymap.mode.current() === "autocomplete", "slash autocomplete")
    press("return")
    await until(() => ctx.keymap.mode.current() === "base", "completed slash suggestion")
    assert.equal(original.plainText, "/subagent ")
    assert.deepEqual(await sessions(), before)
    checks.push("slash autocomplete completes without opening or submitting the command")

    if (customSubmit) {
      press("return")
      await delay(100)
      assert.equal(ctx.keymap.mode.current(), "base", "remapped Enter is a newline, not submit")
      assert.match(original.plainText, /\n$/)
      original.deleteCharBackward()
    }
    submit()
    await until(() => ctx.keymap.mode.current() === "modal" && editor() && "value" in editor(), "second model dialog")
    await type("picker-test/child")
    press("return")
    await until(() => original.plainText === "/subagent picker-test/child ", "selected model in draft")
    assert.equal(editor(), original)
    assert.equal(original.cursorOffset, original.plainText.length)
    assert.deepEqual(await sessions(), before)
    assert.deepEqual(ctx.ui.model.current(), originalModel)
    checks.push("search and selection insert the model and restore the cursor")

    // Exercise mouse selection as well as Enter, using the actual dialog's laid-out row.
    ctx.keymap.dispatch("prompt.clear")
    await delay(50)
    await bare()
    await type("picker-test/child")
    function find(node) {
      if (!("value" in node) && node.plainText?.includes("picker-test/child")) return node
      for (const child of node.getChildren()) { const result = find(child); if (result) return result }
    }
    const row = await until(() => find(ctx.renderer.root), "mouse-selectable model row")
    await delay(100)
    const x = row.x + 1, y = row.y + 1
    ctx.renderer.stdin.emit("data", Buffer.from(`\x1b[<0;${x};${y}M\x1b[<0;${x};${y}m`))
    await until(() => original.plainText === "/subagent picker-test/child ", "mouse-selected model in draft")
    assert.equal(editor(), original)
    checks.push("mouse selection inserts the model without launching")

    // Files attached after choosing the model still use the normal composer and server path.
    await type("Review @fixture.txt")
    await until(() => ctx.keymap.mode.current() === "autocomplete", "file autocomplete")
    await delay(100)
    press("return")
    await until(() => ctx.keymap.mode.current() === "base", "attached file")
    assert.ok(original.extmarks.getAll().some((mark) => mark.data?.file), "file is attached in the real composer")
    submit()
    await until(async () => (await sessions()).some((session) => session.parentID && session.model?.id === "child"), "normal subagent launch")
    const child = (await sessions()).find((session) => session.parentID && session.model?.id === "child")
    await until(async () => (await ctx.client.session.context({ sessionID: child.id })).some((message) => message.type === "user"), "child prompt with attachment")
    const context = await ctx.client.session.context({ sessionID: child.id })
    const file = context.find((message) => message.type === "user").files.find((file) => file.name === "fixture.txt")
    assert.match(file.source.uri, /fixture.txt$/)
    assert.match(Buffer.from(file.data, "base64").toString(), /PICKER_ATTACHMENT_CONTENT/)
    checks.push("completed draft and attachment fall through to the existing server command")

    // Existing argument-bearing commands must not be swallowed by either submit interceptor.
    ctx.ui.dialog.clear()
    await until(() => editor()?.traits.role === "prompt", "parent composer")
    await type("/subagent help")
    submit()
    await until(() => ctx.keymap.mode.current() === "modal", "existing usage reply")
    function usage(node) {
      if (node.plainText?.includes("Usage: /subagent")) return true
      return node.getChildren().some(usage)
    }
    await until(() => usage(ctx.renderer.root), "usage text")
    checks.push("/subagent help keeps its existing server behavior")

    ctx.ui.dialog.clear()
    await until(() => editor()?.traits.role === "prompt", "session composer after usage")
    assert.equal(ctx.ui.router.current().type, "session")
    const sessionEditor = editor()
    const launched = await sessions()
    await bare()
    press("escape")
    await until(() => editor() === sessionEditor && sessionEditor.focused, "session picker cancelled")
    assert.equal(sessionEditor.plainText, "/subagent ")
    assert.deepEqual((await sessions()).map((session) => session.id).sort(), launched.map((session) => session.id).sort())
    checks.push("picker also preserves the active session composer")
    await writeFile(output, JSON.stringify({ checks }))
  } catch (error) {
    await writeFile(output, JSON.stringify({ checks, error: error.stack }))
  } finally {
    process.exit(0)
  }
}
