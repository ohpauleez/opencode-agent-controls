import assert from "node:assert/strict"
import { readFile, readdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import test from "node:test"
import {
  autoinvoke,
  changeSelection,
  describeFile,
  describeRegistry,
  isListable,
  parseFile,
  parseSelection,
  readSelection,
  sameSelection,
  selectionPath,
  writeSelection,
} from "../dist/skills/selection.js"
import { project } from "./harness.mjs"

test("the skills section is validated, deduplicated, sorted, and backward-compatible without listable", () => {
  assert.deepEqual(parseSelection({}), { enabled: [], listable: [], disabled: [] })
  assert.deepEqual(
    parseSelection({ default: "listable", enabled: ["b", "a", "b"], listable: ["d", "c", "d"], disabled: ["team:deploy"] }),
    { default: "listable", enabled: ["a", "b"], listable: ["c", "d"], disabled: ["team:deploy"] },
  )
  assert.deepEqual(
    parseSelection({ default: "hidden", enabled: ["a"], disabled: ["b"] }),
    { default: "hidden", enabled: ["a"], listable: [], disabled: ["b"] },
  )
  assert.throws(() => parseSelection([]), /skills must be a JSON object/)
  assert.throws(() => parseSelection({ enabledSkills: [] }), /Unknown field: skills.enabledSkills/)
  assert.throws(() => parseSelection({ enabled: "a" }), /skills.enabled must be an array of skill IDs/)
  assert.throws(() => parseSelection({ listable: "a" }), /skills.listable must be an array of skill IDs/)
  assert.throws(() => parseSelection({ listable: ["a b"] }), /skills.listable must be an array of skill IDs/)
  assert.throws(() => parseSelection({ disabled: ["a b"] }), /skills.disabled must be an array of skill IDs/)
  assert.throws(() => parseSelection({ enabled: [""] }), /array of skill IDs/)
  assert.throws(() => parseSelection({ default: "visible" }), /skills.default must be "native", "listable", or "hidden"/)
})

test("sameSelection detects listable-only changes", () => {
  const base = parseSelection({ default: "hidden", enabled: ["a"], listable: ["b"], disabled: ["c"] })
  assert.equal(sameSelection(base, parseSelection({ default: "hidden", enabled: ["a"], listable: ["b"], disabled: ["c"] })), true)
  assert.equal(sameSelection(base, parseSelection({ default: "hidden", enabled: ["a"], listable: ["b", "d"], disabled: ["c"] })), false)
  assert.equal(sameSelection(base, parseSelection({ default: "listable", enabled: ["a"], listable: ["b"], disabled: ["c"] })), false)
})

test("the file has one section per feature", () => {
  assert.deepEqual(parseFile({}), { enabled: [], listable: [], disabled: [] })
  assert.deepEqual(parseFile({ skills: { enabled: ["a"] } }), { enabled: ["a"], listable: [], disabled: [] })
  assert.deepEqual(parseFile({ skills: { listable: ["a"] } }), { enabled: [], listable: ["a"], disabled: [] })
  assert.throws(() => parseFile({ enabled: ["a"] }), /Unknown field: enabled/)
  assert.throws(() => parseFile("x"), /must be a JSON object/)
  for (const skills of [null, [], "all", 1]) {
    assert.throws(() => parseFile({ skills }), /skills must be a JSON object/, `skills: ${JSON.stringify(skills)} is invalid, not empty`)
  }
})

test("autoinvoke precedence: disabled > enabled > listable > default", () => {
  const skill = (id, native) => ({ id, native })
  const none = parseSelection({})
  assert.equal(autoinvoke(none, "native", skill("a", true)), true)
  assert.equal(autoinvoke(none, "native", skill("a", false)), false)
  assert.equal(autoinvoke(none, "listable", skill("a", true)), false)
  assert.equal(autoinvoke(none, "listable", skill("a", false)), false)
  assert.equal(autoinvoke(none, "hidden", skill("a", true)), false)

  const overlaps = parseSelection({ enabled: ["a", "b", "quiet"], listable: ["a", "b", "c"], disabled: ["a"] })
  assert.equal(autoinvoke(overlaps, "native", skill("a", true)), false, "disabled beats enabled and listable")
  assert.equal(autoinvoke(overlaps, "native", skill("b", true)), true, "enabled beats listable")
  assert.equal(autoinvoke(overlaps, "native", skill("c", true)), false, "listable hides from prompt")
  assert.equal(autoinvoke(overlaps, "listable", skill("quiet", false)), true, "enabled overrides native false")
  assert.equal(autoinvoke(parseSelection({ default: "native" }), "listable", skill("d", true)), true, "file default beats fallback")
})

test("isListable matrix covers defaults, native flags, descriptions, advertised flags, and overlaps", () => {
  const state = (id, native, described = true) => ({ id, native, described })
  const none = parseSelection({})

  // Default modes without overrides
  assert.equal(isListable(none, "native", state("a", true, true), true), false)
  assert.equal(isListable(none, "native", state("a", true, true), false), false)
  assert.equal(isListable(none, "native", state("q", false, true), false), false)
  assert.equal(isListable(none, "hidden", state("a", true, true), false), false)
  assert.equal(isListable(none, "listable", state("a", true, true), false), true, "default listable includes natively visible described skill")
  assert.equal(isListable(none, "listable", state("a", true, true), true), false, "already-advertised skill is not listable")
  assert.equal(isListable(none, "listable", state("q", false, true), false), false, "default listable excludes native autoinvoke: false")
  assert.equal(isListable(none, "listable", state("bare", true, false), false), false, "default listable excludes undescribed skill")

  // Explicit listable overrides native suppression and missing description
  const explicit = parseSelection({ listable: ["q", "bare", "a"] })
  assert.equal(isListable(explicit, "native", state("q", false, true), false), true, "explicit listable overrides native false")
  assert.equal(isListable(explicit, "hidden", state("bare", true, false), false), true, "explicit listable allows missing description")
  assert.equal(isListable(explicit, "native", state("a", true, true), true), false, "advertised by a later transform is not listable")

  // Disabled and enabled always exclude from listable, even with overlaps or missing descriptions
  const overlaps = parseSelection({
    default: "listable",
    enabled: ["en-bare", "en-hidden", "en-and-listable"],
    listable: ["en-and-listable", "dis-and-listable"],
    disabled: ["dis-and-listable", "dis-only"],
  })
  assert.equal(isListable(overlaps, "listable", state("en-bare", true, false), false), false, "enabled without description does not fall through to default listable")
  assert.equal(isListable(overlaps, "listable", state("en-hidden", true, true), false), false, "enabled hidden by another transform does not fall through")
  assert.equal(isListable(overlaps, "listable", state("en-and-listable", true, false), false), false, "enabled + listable without description is not listable")
  assert.equal(isListable(overlaps, "listable", state("dis-and-listable", true, true), false), false, "disabled beats explicit listable")
  assert.equal(isListable(overlaps, "listable", state("dis-only", true, true), false), false, "disabled beats default listable")
})

test("commands keep an ID in at most one list and reject bad arguments", () => {
  let selection = changeSelection(parseSelection({}), "enable", ["b", "a"])
  assert.deepEqual(selection, { enabled: ["a", "b"], listable: [], disabled: [] })
  selection = changeSelection(selection, "listable", ["a", "c"])
  assert.deepEqual(selection, { enabled: ["b"], listable: ["a", "c"], disabled: [] })
  selection = changeSelection(selection, "disable", ["a", "b"])
  assert.deepEqual(selection, { enabled: [], listable: ["c"], disabled: ["a", "b"] })
  selection = changeSelection(selection, "enable", ["c"])
  assert.deepEqual(selection, { enabled: ["c"], listable: [], disabled: ["a", "b"] })
  selection = changeSelection(selection, "unset", ["a", "b", "c", "never-set"])
  assert.deepEqual(selection, { enabled: [], listable: [], disabled: [] })
  selection = changeSelection(selection, "default", ["listable"])
  assert.equal(selection.default, "listable")
  selection = changeSelection(selection, "default", ["hidden"])
  assert.equal(selection.default, "hidden")
  assert.deepEqual(changeSelection(selection, "reset", []), { enabled: [], listable: [], disabled: [] })

  assert.throws(() => changeSelection(selection, "enable", []), /at least one skill ID/)
  assert.throws(() => changeSelection(selection, "listable", []), /at least one skill ID/)
  assert.throws(() => changeSelection(selection, "default", []), /one argument/)
  assert.throws(() => changeSelection(selection, "default", ["visible"]), /"native", "listable", or "hidden"/)
  assert.throws(() => changeSelection(selection, "reset", ["now"]), /no arguments/)
  assert.throws(() => changeSelection(selection, "enable-bundle", ["x"]), /Unknown command: enable-bundle/)
})

test("the file is written atomically under skills, and a missing file reads as empty", async (t) => {
  const dir = await project(t)
  const path = selectionPath(dir)
  assert.equal(path, join(dir, ".opencode", "agent-controls.json"))
  assert.deepEqual(await readSelection(path), { enabled: [], listable: [], disabled: [] })
  await writeSelection(path, parseSelection({ default: "listable", enabled: ["a"], listable: ["b"] }))
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { skills: { default: "listable", enabled: ["a"], listable: ["b"], disabled: [] } })
  assert.deepEqual(await readdir(join(dir, ".opencode")), ["agent-controls.json"], "no temporary files remain")
  await writeFile(path, "{ not json")
  await assert.rejects(readSelection(path), new RegExp(`Cannot read ${path}`))
})

test("descriptions explain each skill's registry status and deduplicate stale IDs across all arrays", () => {
  const selection = parseSelection({
    enabled: ["quiet", "gone"],
    listable: ["gamma", "gone", "stale-listable"],
    disabled: ["alpha", "gone"],
  })
  const skills = [
    { id: "alpha", native: true, described: true },
    { id: "beta", native: true, described: true },
    { id: "gamma", native: true, described: true },
    { id: "quiet", native: false, described: true },
    { id: "bare", native: true, described: false },
  ]
  const text = describeRegistry(selection, undefined, "/p/.opencode/agent-controls.json", skills, new Set(["beta", "quiet"]), new Set(["gamma"]), true)
  assert.deepEqual(text.split("\n"), [
    "Skill toggle: 2/5 registry-advertised, 1 listable; permissions still gate discovery and loading. Hidden skills stay callable by exact ID when permitted.",
    "Default: native",
    "Project file: /p/.opencode/agent-controls.json",
    "",
    "hidden\talpha\tdisabled",
    "hidden\tbare\tnative, no description",
    "advertised\tbeta\tnative",
    "listable\tgamma\tlistable",
    "advertised\tquiet\tenabled",
    "missing\tgone\tin the project file but not installed",
    "missing\tstale-listable\tin the project file but not installed",
  ])
  assert.match(describeRegistry(selection, "listable", "/p", skills, new Set(), new Set(["beta"])), /^Skill toggle: 0\/5 registry-advertised, 1 listable; .*\nDefault: listable \(plugin option\)\nProject file: \/p$/)
  assert.match(describeRegistry({ ...selection, default: "native" }, "hidden", "/p", skills, new Set(), new Set()), /Default: native \(project file\)/)
  assert.equal(
    describeFile(selection, "/p"),
    "Project file: /p\nDefault: not set (the plugin option applies, else native)\nEnabled: gone, quiet\nListable: gamma, gone, stale-listable\nDisabled: alpha, gone",
  )
})
