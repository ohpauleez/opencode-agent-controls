import assert from "node:assert/strict"
import { readFile, readdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import test from "node:test"
import {
  autoinvoke,
  changeSelection,
  describeFile,
  describeRegistry,
  parseFile,
  parseSelection,
  readSelection,
  selectionPath,
  writeSelection,
} from "../dist/skills/selection.js"
import { project } from "./harness.mjs"

test("the skills section is validated, deduplicated and sorted", () => {
  assert.deepEqual(parseSelection({}), { enabled: [], disabled: [] })
  assert.deepEqual(
    parseSelection({ default: "hidden", enabled: ["b", "a", "b"], disabled: ["team:deploy"] }),
    { default: "hidden", enabled: ["a", "b"], disabled: ["team:deploy"] },
  )
  assert.throws(() => parseSelection([]), /skills must be a JSON object/)
  assert.throws(() => parseSelection({ enabledSkills: [] }), /Unknown field: skills.enabledSkills/)
  assert.throws(() => parseSelection({ enabled: "a" }), /skills.enabled must be an array of skill IDs/)
  assert.throws(() => parseSelection({ disabled: ["a b"] }), /skills.disabled must be an array of skill IDs/)
  assert.throws(() => parseSelection({ enabled: [""] }), /array of skill IDs/)
  assert.throws(() => parseSelection({ default: "visible" }), /skills.default must be "native" or "hidden"/)
})

test("the file has one section per feature", () => {
  assert.deepEqual(parseFile({}), { enabled: [], disabled: [] })
  assert.deepEqual(parseFile({ skills: { enabled: ["a"] } }), { enabled: ["a"], disabled: [] })
  assert.throws(() => parseFile({ enabled: ["a"] }), /Unknown field: enabled/)
  assert.throws(() => parseFile("x"), /must be a JSON object/)
  for (const skills of [null, [], "all", 1]) {
    assert.throws(() => parseFile({ skills }), /skills must be a JSON object/, `skills: ${JSON.stringify(skills)} is invalid, not empty`)
  }
})

test("disabled beats enabled, which beats the default; native keeps each skill's setting", () => {
  const skill = (id, native) => ({ id, native })
  const none = parseSelection({})
  assert.equal(autoinvoke(none, "native", skill("a", true)), true)
  assert.equal(autoinvoke(none, "native", skill("a", false)), false)
  assert.equal(autoinvoke(none, "hidden", skill("a", true)), false)
  const both = parseSelection({ enabled: ["a", "quiet"], disabled: ["a"] })
  assert.equal(autoinvoke(both, "native", skill("a", true)), false)
  assert.equal(autoinvoke(both, "hidden", skill("quiet", false)), true)
  assert.equal(autoinvoke(parseSelection({ default: "native" }), "hidden", skill("b", true)), true, "the file's default beats the fallback")
})

test("commands keep an ID in at most one list and reject bad arguments", () => {
  let selection = changeSelection(parseSelection({}), "enable", ["b", "a"])
  assert.deepEqual(selection, { enabled: ["a", "b"], disabled: [] })
  selection = changeSelection(selection, "disable", ["a"])
  assert.deepEqual(selection, { enabled: ["b"], disabled: ["a"] })
  selection = changeSelection(selection, "unset", ["a", "b", "never-set"])
  assert.deepEqual(selection, { enabled: [], disabled: [] })
  selection = changeSelection(selection, "default", ["hidden"])
  assert.equal(selection.default, "hidden")
  assert.deepEqual(changeSelection(selection, "reset", []), { enabled: [], disabled: [] })
  assert.throws(() => changeSelection(selection, "enable", []), /at least one skill ID/)
  assert.throws(() => changeSelection(selection, "default", []), /one argument/)
  assert.throws(() => changeSelection(selection, "default", ["visible"]), /"native" or "hidden"/)
  assert.throws(() => changeSelection(selection, "reset", ["now"]), /no arguments/)
  assert.throws(() => changeSelection(selection, "enable-bundle", ["x"]), /Unknown command: enable-bundle/)
})

test("the file is written atomically under skills, and a missing file reads as empty", async (t) => {
  const dir = await project(t)
  const path = selectionPath(dir)
  assert.equal(path, join(dir, ".opencode", "agent-controls.json"))
  assert.deepEqual(await readSelection(path), { enabled: [], disabled: [] })
  await writeSelection(path, parseSelection({ default: "hidden", enabled: ["a"] }))
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { skills: { default: "hidden", enabled: ["a"], disabled: [] } })
  assert.deepEqual(await readdir(join(dir, ".opencode")), ["agent-controls.json"], "no temporary files remain")
  await writeFile(path, "{ not json")
  await assert.rejects(readSelection(path), new RegExp(`Cannot read ${path}`))
})

test("descriptions explain each skill's state and report stale IDs", () => {
  const selection = parseSelection({ enabled: ["quiet", "gone"], disabled: ["alpha"] })
  const skills = [
    { id: "alpha", native: true, described: true },
    { id: "beta", native: true, described: true },
    { id: "quiet", native: false, described: true },
    { id: "bare", native: true, described: false },
  ]
  const text = describeRegistry(selection, undefined, "/p/.opencode/agent-controls.json", skills, new Set(["beta", "quiet"]), true)
  assert.deepEqual(text.split("\n"), [
    "Skill toggle: 2/4 skills advertised; hidden skills stay callable by exact ID.",
    "Default: native",
    "Project file: /p/.opencode/agent-controls.json",
    "",
    "hidden\talpha\tdisabled",
    "hidden\tbare\tnative, no description",
    "advertised\tbeta\tnative",
    "advertised\tquiet\tenabled",
    "missing\tgone\tin the project file but not installed",
  ])
  assert.match(describeRegistry(selection, "hidden", "/p", skills, new Set()), /^Skill toggle: 0\/4 .*\nDefault: hidden \(plugin option\)\nProject file: \/p$/)
  assert.match(describeRegistry({ ...selection, default: "native" }, "hidden", "/p", skills, new Set()), /Default: native \(project file\)/)
  assert.equal(describeFile(selection, "/p"), "Project file: /p\nDefault: not set (the plugin option applies, else native)\nEnabled: gone, quiet\nDisabled: alpha")
})
