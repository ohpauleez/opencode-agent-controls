import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import test from "node:test"
import { selectionPath } from "../dist/skills/selection.js"
import { harness, project, skill } from "./harness.mjs"

const toggle = (h, text) => h.command("skill-toggle", text)
const reply = (h) => h.last().text

test("without a project file the plugin changes nothing and writes nothing", async (t) => {
  const dir = await project(t)
  const h = await harness(dir)
  t.after(() => h.cleanup())
  assert.deepEqual(await h.advertised(), ["alpha", "bare", "beta"])
  assert.equal(existsSync(selectionPath(dir)), false)
  await h.prompt()
  assert.deepEqual(h.messages, [])
  await toggle(h, "")
  assert.equal(h.last().title, "Skill toggle")
  assert.deepEqual(reply(h).split("\n").slice(0, 2), [
    "Skill toggle: 2/4 skills advertised; hidden skills stay callable by exact ID.",
    "Default: native",
  ])
  assert.match(reply(h), /^hidden\tquiet\tnative$/m)
  assert.match(reply(h), /hidden\tbare\tnative, no description/)
  assert.equal(existsSync(selectionPath(dir)), false, "list does not create the file")
  assert.ok(h.calls.every(([kind]) => kind !== "prompt" && kind !== "create"), "commands never start a model turn")
})

test("enable overrides a skill's own setting; disable hides it; unset restores it", async (t) => {
  const h = await harness(await project(t))
  t.after(() => h.cleanup())
  await toggle(h, "enable quiet")
  assert.deepEqual(await h.advertised(), ["alpha", "bare", "beta", "quiet"])
  await toggle(h, "disable alpha beta")
  assert.deepEqual(await h.advertised(), ["bare", "quiet"])
  assert.match(reply(h), /^Skill toggle: 1\/4 skills advertised/)
  await toggle(h, "unset alpha quiet")
  assert.deepEqual(await h.advertised(), ["alpha", "bare"])
  await toggle(h, "reset")
  assert.deepEqual(await h.advertised(), ["alpha", "bare", "beta"])
})

test("hidden mode hides every skill except enabled ones, from a command or the plugin option", async (t) => {
  const dir = await project(t)
  const h = await harness(dir)
  t.after(() => h.cleanup())
  await toggle(h, "default hidden")
  assert.deepEqual(await h.advertised(), [])
  await toggle(h, "enable quiet")
  assert.deepEqual(await h.advertised(), ["quiet"])
  assert.deepEqual(JSON.parse(await readFile(selectionPath(dir), "utf8")), { skills: { default: "hidden", enabled: ["quiet"], disabled: [] } })

  const other = await harness(await project(t), { options: { skills: { default: "hidden" } } })
  t.after(() => other.cleanup())
  assert.deepEqual(await other.advertised(), [])
  await toggle(other, "default native")
  assert.deepEqual(await other.advertised(), ["alpha", "bare", "beta"], "the file's default beats the option")
  await toggle(other, "reset")
  assert.deepEqual(await other.advertised(), [])
  assert.match(reply(other), /Default: hidden \(plugin option\)/)
})

test("plugin options are validated", async (t) => {
  const dir = await project(t)
  await assert.rejects(harness(dir, { options: { skills: { default: "visible" } } }), /"skills.default" must be "native" or "hidden"/)
  await assert.rejects(harness(dir, { options: { default: "hidden" } }), /Unknown agent-controls option: default/)
  await assert.rejects(harness(dir, { options: { skills: { hidden: true } } }), /Unknown agent-controls option: skills.hidden/)
  await assert.rejects(harness(dir, { options: { subagent: "general" } }), /"subagent" must be an object/)
  await assert.rejects(harness(dir, { options: { subagent: { agent: " " } } }), /"subagent.agent" must be an agent ID/)
})

test("skills registered after the plugin are covered: it moves its transform last", async (t) => {
  const h = await harness(await project(t))
  t.after(() => h.cleanup())
  await toggle(h, "default hidden")
  // A skill directory, config source or MCP server that registers after plugin setup.
  await h.skills.transform((editor) => editor.add(skill("late")))
  await h.skills.transform((editor) => editor.update("alpha", (entry) => { entry.autoinvoke = true }))
  assert.deepEqual(await h.advertised(), ["alpha", "late"], "later transforms escape until the next check")
  await h.prompt()
  assert.deepEqual(await h.advertised(), [])
  assert.equal(h.skills.transforms.length, 3, "the old registration is disposed")
  await toggle(h, "enable late")
  assert.deepEqual(await h.advertised(), ["late"])
  assert.match(reply(h), /^Skill toggle: 1\/5 skills advertised/)
})

test("settings persist, stay per project, and pick up outside edits at the next prompt", async (t) => {
  const dir = await project(t)
  const first = await harness(dir)
  const other = await harness(await project(t))
  t.after(() => Promise.all([first.cleanup(), other.cleanup()]))
  await toggle(first, "disable alpha")
  const restarted = await harness(dir)
  t.after(() => restarted.cleanup())
  assert.deepEqual(await restarted.advertised(), ["bare", "beta"])
  assert.deepEqual(await other.advertised(), ["alpha", "bare", "beta"])

  await writeFile(selectionPath(dir), '{"skills": {"default": "hidden", "enabled": ["beta"]}}\n')
  assert.deepEqual(await first.advertised(), ["bare", "beta"])
  await first.prompt()
  assert.deepEqual(await first.advertised(), ["beta"])

  await Promise.all([toggle(first, "enable alpha"), toggle(first, "enable quiet"), toggle(first, "disable beta")])
  assert.deepEqual(await first.advertised(), ["alpha", "quiet"])
  assert.deepEqual(JSON.parse(await readFile(selectionPath(dir), "utf8")), { skills: { default: "hidden", enabled: ["alpha", "quiet"], disabled: ["beta"] } })
})

test("bad input never overwrites the file; a broken file keeps the previous selection", async (t) => {
  const dir = await project(t)
  const h = await harness(dir)
  t.after(() => h.cleanup())
  await toggle(h, "disable alpha")
  const before = await readFile(selectionPath(dir), "utf8")
  await assert.rejects(toggle(h, "enable alpha unknown"), /Unknown skill: unknown/)
  assert.match(reply(h), /Unknown skill: unknown/, "errors are shown in the dialog too")
  await assert.rejects(toggle(h, "enable-bundle tools"), /Unknown command/)
  await assert.rejects(toggle(h, "list extra"), /no arguments/)
  assert.equal(await readFile(selectionPath(dir), "utf8"), before)
  await toggle(h, "unset not-installed")
  assert.deepEqual(await h.advertised(), ["bare", "beta"])

  await writeFile(selectionPath(dir), '{"skills": {"enabledSkills": []}}\n')
  await h.prompt()
  assert.match(reply(h), /Unknown field: skills.enabledSkills\nThe previous selection still applies\./)
  const reports = h.messages.length
  await h.prompt()
  assert.equal(h.messages.length, reports, "the same problem is reported once")
  assert.deepEqual(await h.advertised(), ["bare", "beta"])
  await assert.rejects(toggle(h, "disable beta"), /Unknown field/)
  assert.equal(await readFile(selectionPath(dir), "utf8"), '{"skills": {"enabledSkills": []}}\n')

  const broken = await harness(dir)
  t.after(() => broken.cleanup())
  assert.deepEqual(await broken.advertised(), ["alpha", "bare", "beta"], "startup survives a broken file")
  await broken.prompt()
  assert.match(reply(broken), /Unknown field/)
  await writeFile(selectionPath(dir), '{"skills": {"disabled": ["beta"]}}\n')
  await broken.prompt()
  assert.deepEqual(await broken.advertised(), ["alpha", "bare"])
})

test("a broken file is reported to each session, so a background prompt cannot hide it", async (t) => {
  const dir = await project(t)
  const h = await harness(dir)
  t.after(() => h.cleanup())
  await mkdir(join(dir, ".opencode"))
  await writeFile(selectionPath(dir), '{"skills": null}\n')
  await h.prompt("ses_child")
  await h.prompt("ses_root")
  await h.prompt("ses_root")
  await h.prompt("ses_child")
  assert.deepEqual(h.messages.map((message) => message.sessionID), ["ses_child", "ses_root"])
  assert.match(h.last().text, /skills must be a JSON object\nThe previous selection still applies\./)

  // A different problem, or the same one after a fix, is reported again.
  await writeFile(selectionPath(dir), '{"skills": {}}\n')
  await h.prompt("ses_root")
  await writeFile(selectionPath(dir), '{"skills": null}\n')
  await h.prompt("ses_root")
  assert.deepEqual(h.messages.map((message) => message.sessionID), ["ses_child", "ses_root", "ses_root"])
})

test("help lists the commands", async (t) => {
  const h = await harness(await project(t))
  t.after(() => h.cleanup())
  await toggle(h, "help")
  assert.match(reply(h), /^Commands:\n  list/)
})
