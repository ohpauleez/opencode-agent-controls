import assert from "node:assert/strict"
import { execFile, spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { readFile, utimes, writeFile } from "node:fs/promises"
import { hostname } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import test from "node:test"
import { withLock } from "../dist/lock.js"
import { selectionPath } from "../dist/skills/selection.js"
import { harness, project } from "./harness.mjs"

const execute = promisify(execFile)
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url))

test("the lock lets one read-modify-write run at a time, and is removed afterwards", async (t) => {
  const path = join(await project(t), "settings.json")
  const order = []
  let release
  const first = withLock(path, async () => {
    order.push("first starts")
    await new Promise((resolve) => { release = resolve })
    order.push("first ends")
  })
  while (!release) await new Promise((resolve) => setTimeout(resolve, 5))
  const second = withLock(path, async () => { order.push("second runs") })
  await new Promise((resolve) => setTimeout(resolve, 150))
  assert.deepEqual(order, ["first starts"], "the second writer waits")
  release()
  await Promise.all([first, second])
  assert.deepEqual(order, ["first starts", "first ends", "second runs"])
  assert.equal(existsSync(`${path}.lock`), false)
  await assert.rejects(withLock(path, async () => { throw new Error("work failed") }), /work failed/)
  assert.equal(existsSync(`${path}.lock`), false, "released after a failure too")
})

test("terminal and plugin writers in separate queues lose no update", { timeout: 60_000 }, async (t) => {
  const dir = await project(t)
  const first = await harness(dir)
  const second = await harness(dir)
  t.after(() => Promise.all([first.cleanup(), second.cleanup()]))
  const ids = Array.from({ length: 8 }, (_, index) => `skill-${index}`)
  await Promise.all([
    ...ids.map((id) => execute(process.execPath, [cli, "--project", dir, "skills", "enable", id])),
    execute(process.execPath, [cli, "--project", dir, "skills", "listable", "extra-listable"]),
    first.command("skill-toggle", "disable alpha"),
    second.command("skill-toggle", "enable quiet"),
  ])
  const saved = JSON.parse(await readFile(selectionPath(dir), "utf8")).skills
  assert.deepEqual(saved, { enabled: [...ids, "quiet"].sort(), listable: ["extra-listable"], disabled: ["alpha"] })
})

test("a live lock makes writers wait, then fail with a clear message", async (t) => {
  const path = join(await project(t), "settings.json")
  await writeFile(`${path}.lock`, JSON.stringify({ pid: process.pid, host: hostname(), token: "held" }))
  await assert.rejects(withLock(path, async () => {}, { timeout: 200 }), new RegExp(`Another process is changing ${path}\\. If none is, delete ${path}\\.lock\\.`))
  assert.equal(JSON.parse(await readFile(`${path}.lock`, "utf8")).token, "held", "someone else's lock is left alone")
})

test("abandoned locks are taken over", async (t) => {
  const dir = await project(t)
  const run = async (name, content, age) => {
    const path = join(dir, name)
    await writeFile(`${path}.lock`, content)
    if (age) await utimes(`${path}.lock`, (Date.now() - age) / 1000, (Date.now() - age) / 1000)
    let ran = false
    await withLock(path, async () => { ran = true }, { timeout: 1000 })
    return ran && !existsSync(`${path}.lock`)
  }
  const exited = spawn(process.execPath, ["-e", ""])
  await new Promise((resolve) => exited.on("exit", resolve))
  assert.ok(await run("dead.json", JSON.stringify({ pid: exited.pid, host: hostname(), token: "dead" })), "its process exited on this host")
  assert.ok(await run("old.json", JSON.stringify({ pid: 1, host: "elsewhere", token: "old" }), 60_000), "older than the stale limit")
  assert.ok(await run("empty.json", "", 60_000), "unreadable and old")
  await assert.rejects(run("writing.json", ""), /Another process is changing/, "unreadable but recent: it may be mid-write")
})

test("the settings directory is created for the lock", async (t) => {
  const path = join(await project(t), "new", ".opencode", "agent-controls.json")
  await withLock(path, async () => {})
  assert.ok(existsSync(join(path, "..")))
  assert.equal(existsSync(`${path}.lock`), false)
})
