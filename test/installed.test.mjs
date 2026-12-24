import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"
import test from "node:test"
import { Host } from "@opencode/plugin/host"
import { verifyNativeRuntime } from "./native.mjs"
import { project } from "./harness.mjs"

const execute = promisify(execFile)
const root = fileURLToPath(new URL("../", import.meta.url))

async function opencode() {
  const candidates = [process.env.OPENCODE_BIN, join(root, "node_modules", ".bin", "opencode"), "opencode"].filter(Boolean)
  for (const binary of candidates) {
    try {
      const { stdout } = await execute(binary, ["--version"])
      if (/v2\./.test(stdout)) return binary
    } catch { /* try the next candidate */ }
  }
}

test("a local checkout resolves every plugin part through package exports", () => {
  const parts = Host.resolve({ directory: root })
  assert.equal(parts.server, pathToFileURL(join(root, "dist", "index.js")).href)
  assert.equal(parts.tui, pathToFileURL(join(root, "dist", "tui.js")).href)
  assert.equal(parts.rpc, pathToFileURL(join(root, "dist", "rpc.js")).href)
})

test("the npm tarball installs a loadable plugin and a working CLI", { timeout: 420_000 }, async (t) => {
  const dir = await project(t)
  const { stdout } = await execute("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", dir], { cwd: root })
  const pack = JSON.parse(stdout)[0]
  assert.deepEqual(pack.files.map((file) => file.path).filter((path) => !path.startsWith("dist/")).sort(), [
    "LICENSE", "README.md", "examples/opencode.jsonc", "package.json",
  ])
  const install = join(dir, "installed")
  await mkdir(install)
  await execute("npm", ["install", "--ignore-scripts", "--prefer-offline", "--no-audit", "--no-fund", "--prefix", install, join(dir, pack.filename)], { timeout: 150_000 })
  const packageRoot = join(install, "node_modules", "opencode-agent-controls")
  const parts = Host.resolve({ directory: packageRoot })
  assert.ok(parts.server && parts.tui && parts.rpc, JSON.stringify(parts))
  const { default: plugin } = await import(parts.server)
  assert.equal(plugin.id, "agent-controls")

  const projectDir = join(dir, "project with spaces")
  await mkdir(projectDir)
  const cli = join(install, "node_modules", ".bin", "agent-controls")
  const run = (...args) => execute(cli, ["--project", projectDir, "skills", ...args])
  assert.match((await run("list")).stdout, /Default: not set.*\nEnabled: none\nListable: none\nDisabled: none/)
  await run("default", "listable")
  await run("enable", "find-literature", "team:deploy")
  await run("listable", "literature-report", "team:deploy")
  await run("disable", "workspace")
  assert.match((await run("list")).stdout, /Default: listable\nEnabled: find-literature\nListable: literature-report, team:deploy\nDisabled: workspace/)
  await run("unset", "team:deploy")
  assert.deepEqual(JSON.parse(await readFile(join(projectDir, ".opencode", "agent-controls.json"), "utf8")), {
    skills: { default: "listable", enabled: ["find-literature"], listable: ["literature-report"], disabled: ["workspace"] },
  })
  await assert.rejects(run("enable"), /at least one skill ID/)
  await assert.rejects(run("listable"), /at least one skill ID/)
  await assert.rejects(run("default", "visible"), /"native", "listable", or "hidden"/)
  await assert.rejects(run("enable-bundle", "x"), /Unknown command/)
  await assert.rejects(execute(cli, ["subagent", "x"]), /Unknown area: subagent/)
  await writeFile(join(projectDir, ".opencode", "agent-controls.json"), '{"skills":{"default":"hidden","enabled":["legacy"],"disabled":[]}}\n')
  assert.match((await run("list")).stdout, /Default: hidden\nEnabled: legacy\nListable: none\nDisabled: none/)
  await run("reset")
  assert.match((await run("list")).stdout, /Enabled: none\nListable: none\nDisabled: none/)
  assert.match((await execute(cli, ["--help"])).stdout, /^Usage: agent-controls \[--project DIRECTORY\] skills <command>[\s\S]*listable ID\.\.\.[\s\S]*default native\|listable\|hidden/)
  assert.match((await execute(cli, ["skills"])).stdout, /^Usage: agent-controls/)

  await t.test("real OpenCode V2: skills, subagents and the model policy", { timeout: 300_000 }, async (t) => {
    const binary = await opencode()
    if (!binary) return t.skip("OpenCode V2 is not installed; set OPENCODE_BIN to run the native smoke test")
    await verifyNativeRuntime(binary, packageRoot, t)
  })
})
