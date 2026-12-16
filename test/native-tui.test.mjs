import assert from "node:assert/strict"
import { execFile, spawn } from "node:child_process"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify, stripVTControlCharacters } from "node:util"
import { setTimeout as delay } from "node:timers/promises"
import test from "node:test"
import { project } from "./harness.mjs"
import { fakeModels } from "./native.mjs"

const root = fileURLToPath(new URL("../", import.meta.url))
const execute = promisify(execFile)

test("native OpenCode TUI: subagent model picker and normal command submission", { timeout: 180_000 }, async (t) => {
  if (process.platform === "win32") return t.skip("native TUI test needs a POSIX pseudo-terminal")
  const binary = process.env.OPENCODE_BIN ?? join(root, "node_modules", ".bin", "opencode")
  try {
    assert.match((await execute(binary, ["--version"])).stdout, /v2\./)
    await execute("python3", ["--version"])
  } catch {
    return t.skip("OpenCode V2 and Python 3 are required for the native TUI test")
  }
  for (const customSubmit of [false, true]) {
    await t.test(customSubmit ? "configured submit bindings" : "default Enter binding", { timeout: 80_000 }, (t) => verifyTui(binary, customSubmit, t))
  }
})

async function verifyTui(binary, customSubmit, t) {
  const dir = await project(t)
  const home = join(dir, "home")
  const working = join(dir, "project")
  const fixture = join(dir, "fixture")
  const result = join(dir, "result.json")
  await Promise.all([mkdir(working), mkdir(fixture), mkdir(join(home, ".config", "opencode"), { recursive: true })])
  await writeFile(join(working, "fixture.txt"), "PICKER_ATTACHMENT_CONTENT\n")
  if (customSubmit) await writeFile(join(home, ".config", "opencode", "cli.json"), JSON.stringify({ keybinds: { "input.submit": "ctrl+s", "input.newline": "return", "prompt.submit": "ctrl+g" } }))
  const fake = await fakeModels(t)
  await writeFile(join(fixture, "package.json"), JSON.stringify({ type: "module", exports: { ".": "./index.js", "./tui": "./tui.js" } }))
  await writeFile(join(fixture, "index.js"), `
import { Plugin, Provider, Model } from "@opencode/plugin"
export default Plugin.define({ id: "picker-test", async setup(ctx) {
  const id = Provider.ID.make("picker-test")
  const model = (name) => { const value = Model.Info.default(id, Model.ID.make(name)); value.capabilities.tools = true; return value }
  await ctx.provider.transform((editor) => editor.add({
    info: { ...Provider.Info.empty(id), activation: "enabled", package: "@opencode/ai/providers/openai-compatible", settings: { apiKey: "test", baseURL: ${JSON.stringify(fake.url)} } },
    models: [model("parent"), model("child")],
  }))
  await ctx.session.hook("title", (event) => { event.result = "picker test" })
} })
`)
  await writeFile(join(fixture, "tui.js"), `
import { Plugin } from "@opencode/plugin/tui"
import { run } from ${JSON.stringify(join(root, "test", "native-tui-driver.mjs"))}
export default Plugin.define({ id: "picker-test.tui", setup(ctx) { setTimeout(() => void run(ctx, ${JSON.stringify(result)}, ${customSubmit}), 1000) } })
`)
  await writeFile(join(working, "opencode.json"), JSON.stringify({ plugins: [fixture, root], model: "picker-test/parent" }))
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local", "share"), XDG_STATE_HOME: join(home, ".local", "state"), XDG_CACHE_HOME: join(home, ".cache"), TERM: "xterm-256color" }
  for (const key of Object.keys(env)) {
    if (key.startsWith("OPENCODE_") || /^(ANTHROPIC|OPENAI|GOOGLE|GITHUB|AWS|AZURE|OPENROUTER).*?(KEY|TOKEN|SECRET|PASSWORD)$/.test(key)) delete env[key]
  }
  env.OPENCODE_FLAGS = "codemode_agents"
  let output = ""
  const tui = spawn("python3", ["-B", join(root, "test", "terminal.py"), binary, "--standalone"], { cwd: working, env, stdio: ["ignore", "pipe", "pipe"] })
  tui.stdout.on("data", (data) => { output = (output + data).slice(-32_000) })
  tui.stderr.on("data", (data) => { output = (output + data).slice(-32_000) })
  t.after(async () => {
    if (tui.exitCode !== null) return
    tui.kill("SIGTERM")
    await Promise.race([new Promise((resolve) => tui.once("exit", resolve)), delay(2000)])
    if (tui.exitCode === null) tui.kill("SIGKILL")
  })
  await new Promise((resolve, reject) => {
    tui.once("error", reject)
    tui.once("exit", resolve)
  })
  let data
  try { data = JSON.parse(await readFile(result, "utf8")) } catch { assert.fail(`TUI driver did not finish\n${output}`) }
  assert.equal(data.error, undefined, `${JSON.stringify(data.checks)}\n${data.error}\n${stripVTControlCharacters(output).slice(-3000)}`)
  assert.equal(data.checks.length, customSubmit ? 9 : 8)
  assert.ok(fake.requests.some((request) => request.model === "child"))
}
