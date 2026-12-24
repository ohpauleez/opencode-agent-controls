import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import test from "node:test"
import { selectionPath } from "../dist/skills/selection.js"
import { BASE_PERMISSIONS, harness, project, skill } from "./harness.mjs"

const toggle = (h, text) => h.command("skill-toggle", text)
const reply = (h) => h.last().text

test("without a project file the plugin changes nothing, writes nothing, and exposes no discovery tool", async (t) => {
  const dir = await project(t)
  const h = await harness(dir)
  t.after(() => h.cleanup())
  assert.deepEqual(await h.advertised(), ["alpha", "beta"])
  assert.deepEqual(await h.flagEnabled(), ["alpha", "bare", "beta"])
  assert.equal(await h.getTool("list_additional_skills"), undefined, "tool is omitted when no listable candidates exist")
  assert.equal(existsSync(selectionPath(dir)), false)
  await h.prompt()
  assert.deepEqual(h.messages, [])
  await toggle(h, "")
  assert.equal(h.last().title, "Skill toggle")
  assert.deepEqual(reply(h).split("\n").slice(0, 2), [
    "Skill toggle: 2/4 registry-advertised, 0 listable; permissions still gate discovery and loading. Hidden skills stay callable by exact ID when permitted.",
    "Default: native",
  ])
  assert.match(reply(h), /^hidden\tquiet\tnative$/m)
  assert.match(reply(h), /hidden\tbare\tnative, no description/)
  assert.equal(existsSync(selectionPath(dir)), false, "list does not create the file")
  assert.ok(h.calls.every(([kind]) => kind !== "prompt" && kind !== "create"), "commands never start a model turn")
})

test("enable, listable, disable, unset, and reset manage all three tiers", async (t) => {
  const h = await harness(await project(t))
  t.after(() => h.cleanup())
  await toggle(h, "enable quiet")
  assert.deepEqual(await h.advertised(), ["alpha", "beta", "quiet"])
  assert.equal(await h.getTool("list_additional_skills"), undefined)

  await toggle(h, "listable alpha quiet")
  assert.deepEqual(await h.advertised(), ["beta"])
  assert.ok(await h.getTool("list_additional_skills"), "tool registers when listable candidates appear")
  assert.match(reply(h), /^Skill toggle: 1\/4 registry-advertised, 2 listable/)

  await toggle(h, "disable alpha beta")
  assert.deepEqual(await h.advertised(), [])
  assert.match(reply(h), /^Skill toggle: 0\/4 registry-advertised, 1 listable/)
  assert.ok(await h.getTool("list_additional_skills"))

  await toggle(h, "unset alpha quiet")
  assert.deepEqual(await h.advertised(), ["alpha"])
  assert.equal(await h.getTool("list_additional_skills"), undefined, "tool unregisters when listable count drops to 0")

  await toggle(h, "reset")
  assert.deepEqual(await h.advertised(), ["alpha", "beta"])
})

test("hidden and listable default modes apply from commands, pre-existing files, and plugin options", async (t) => {
  const dir = await project(t)
  const h = await harness(dir)
  t.after(() => h.cleanup())
  await toggle(h, "default hidden")
  assert.deepEqual(await h.advertised(), [])
  assert.equal(await h.getTool("list_additional_skills"), undefined)
  await toggle(h, "enable quiet")
  assert.deepEqual(await h.advertised(), ["quiet"])
  assert.deepEqual(JSON.parse(await readFile(selectionPath(dir), "utf8")), { skills: { default: "hidden", enabled: ["quiet"], listable: [], disabled: [] } })

  // Plugin option default: hidden
  const hiddenOpt = await harness(await project(t), { options: { skills: { default: "hidden" } } })
  t.after(() => hiddenOpt.cleanup())
  assert.deepEqual(await hiddenOpt.advertised(), [])
  assert.equal(await hiddenOpt.getTool("list_additional_skills"), undefined)
  await toggle(hiddenOpt, "default native")
  assert.deepEqual(await hiddenOpt.advertised(), ["alpha", "beta"], "the file's default beats the option")
  await toggle(hiddenOpt, "reset")
  assert.deepEqual(await hiddenOpt.advertised(), [])
  assert.match(reply(hiddenOpt), /Default: hidden \(plugin option\)/)

  // Plugin option default: listable exposes the tool immediately at startup
  const listableOpt = await harness(await project(t), { options: { skills: { default: "listable" } } })
  t.after(() => listableOpt.cleanup())
  assert.deepEqual(await listableOpt.advertised(), [])
  assert.ok(await listableOpt.getTool("list_additional_skills"), "startup reconciles and exposes tool")
  const initialRes = await listableOpt.callTool("list_additional_skills")
  assert.match(initialRes.content, /- alpha: alpha description/)
  assert.match(initialRes.content, /- beta: beta description/)
  assert.doesNotMatch(initialRes.content, /quiet/, "native autoinvoke: false excluded under default listable")
  assert.doesNotMatch(initialRes.content, /bare/, "undescribed skill excluded under default listable")

  // Pre-existing project file exposes the tool immediately at startup
  const preDir = await project(t)
  await mkdir(join(preDir, ".opencode"))
  await writeFile(selectionPath(preDir), '{"skills": {"listable": ["quiet"]}}\n')
  const pre = await harness(preDir)
  t.after(() => pre.cleanup())
  assert.ok(await pre.getTool("list_additional_skills"), "pre-existing file exposes tool at startup")
  const preRes = await pre.callTool("list_additional_skills")
  assert.match(preRes.content, /- quiet: quiet description/)
  assert.doesNotMatch(preRes.content, /alpha/)
})

test("plugin options are validated", async (t) => {
  const dir = await project(t)
  await assert.rejects(harness(dir, { options: { skills: { default: "visible" } } }), /"skills.default" must be "native", "listable", or "hidden"/)
  await assert.rejects(harness(dir, { options: { default: "hidden" } }), /Unknown agent-controls option: default/)
  await assert.rejects(harness(dir, { options: { skills: { hidden: true } } }), /Unknown agent-controls option: skills.hidden/)
  await assert.rejects(harness(dir, { options: { subagent: "general" } }), /"subagent" must be an object/)
  await assert.rejects(harness(dir, { options: { subagent: { agent: " " } } }), /"subagent.agent" must be an agent ID/)
})

test("tool reload only fires on 0 <-> >0 exposure transitions, not membership changes", async (t) => {
  const h = await harness(await project(t))
  t.after(() => h.cleanup())
  assert.equal(h.tools.reloads, 0)
  await toggle(h, "listable alpha")
  assert.equal(h.tools.reloads, 1, "0 -> 1 triggers reload")
  await toggle(h, "listable beta")
  assert.equal(h.tools.reloads, 1, "1 -> 2 does not reload tool")
  await toggle(h, "disable alpha")
  assert.equal(h.tools.reloads, 1, "2 -> 1 does not reload tool")
  await toggle(h, "disable beta")
  assert.equal(h.tools.reloads, 2, "1 -> 0 triggers reload")
  await toggle(h, "enable alpha")
  assert.equal(h.tools.reloads, 2, "0 -> 0 does not reload tool")
})

test("list_additional_skills formats entries, normalizes whitespace, filters by multi-term query, and handles empty states", async (t) => {
  const dir = await project(t)
  const sources = [
    skill("zebra", { name: "Zebra Tool", description: "Line one\n  line   two" }),
    skill("alpha", { name: "alpha", description: "Literature search helper" }),
    skill("quiet", { autoinvoke: false, name: "Quiet Deploy", description: "Manual deployment flow" }),
    skill("bare", { description: undefined }),
  ]
  const h = await harness(dir, { sources })
  t.after(() => h.cleanup())
  await toggle(h, "default listable")
  await toggle(h, "listable quiet bare")

  const tool = await h.getTool("list_additional_skills")
  assert.equal(tool.options?.codemode, false, "direct tool, not codemode")
  assert.doesNotMatch(tool.description, /alpha|zebra|quiet|bare/, "tool description embeds no candidate metadata")

  // Blank / whitespace query lists all discoverable candidates sorted by exact ID
  const all = await h.callTool("list_additional_skills", { query: "   " })
  assert.deepEqual(all.content.split("\n"), [
    "Additional skills (load one with the skill tool using its exact ID):",
    "- alpha: Literature search helper",
    "- bare: (no description)",
    "- quiet (Quiet Deploy): Manual deployment flow",
    "- zebra (Zebra Tool): Line one line two",
  ])

  // Case-insensitive multi-term query matching across different fields (id + name + description)
  const across = await h.callTool("list_additional_skills", { query: "QUIET manual" })
  assert.match(across.content, /- quiet \(Quiet Deploy\): Manual deployment flow/)
  assert.doesNotMatch(across.content, /alpha|zebra|bare/)

  const byNameAndDesc = await h.callTool("list_additional_skills", { query: "zebra two" })
  assert.match(byNameAndDesc.content, /- zebra \(Zebra Tool\): Line one line two/)
  assert.doesNotMatch(byNameAndDesc.content, /alpha|quiet|bare/)

  // Non-matching query returns distinct no-match message
  const none = await h.callTool("list_additional_skills", { query: "nonexistent" })
  assert.equal(none.content, "No additional skills match that query.")

  // Captured snapshot stays live even after last candidate is removed
  await toggle(h, "reset")
  assert.equal(await h.getTool("list_additional_skills"), undefined)
  const staleSnap = await tool.execute({}, {
    sessionID: "ses_root",
    agent: "build",
    messageID: "msg_1",
    id: "call_1",
    signal: new AbortController().signal,
    progress: async () => {},
  })
  assert.equal(staleSnap.content, "No additional skills are available.")
})

test("permission filtering hides denied metadata, discovers ask without prompting, and scopes per caller", async (t) => {
  const dir = await project(t)
  const agents = [
    {
      id: "build",
      mode: "primary",
      hidden: false,
      permissions: [
        ...BASE_PERMISSIONS,
        { action: "skill", resource: "secret", effect: "deny" },
        { action: "skill", resource: "asked", effect: "ask" },
      ],
    },
    {
      id: "restricted",
      mode: "primary",
      hidden: false,
      permissions: [
        { action: "*", resource: "*", effect: "allow" },
        { action: "skill", resource: "*", effect: "deny" },
      ],
    },
    {
      id: "privileged",
      mode: "primary",
      hidden: false,
      permissions: [
        { action: "*", resource: "*", effect: "allow" },
      ],
    },
  ]
  const sources = [
    skill("public", { description: "Public skill" }),
    skill("asked", { description: "Ask-gated skill" }),
    skill("secret", { autoinvoke: false, description: "Top secret skill" }),
  ]
  const h = await harness(dir, { sources, agents })
  t.after(() => h.cleanup())
  await toggle(h, "default listable")
  // Explicit listable must NEVER bypass a permission deny!
  await toggle(h, "listable secret")

  // build sees public + asked (without prompting!), never secret
  const buildAll = await h.callTool("list_additional_skills", {}, { sessionID: "ses_root", agent: "build" })
  assert.match(buildAll.content, /- asked: Ask-gated skill/)
  assert.match(buildAll.content, /- public: Public skill/)
  assert.doesNotMatch(buildAll.content, /secret|Top secret/, "denied metadata is absent")
  assert.equal(h.calls.filter(([kind]) => kind === "assert").length, 0, "ask skills never trigger permission.assert during listing")

  // Exact query for a denied skill returns generic no-match without revealing denied existence
  const buildQueryDenied = await h.callTool("list_additional_skills", { query: "secret" }, { sessionID: "ses_root", agent: "build" })
  assert.equal(buildQueryDenied.content, "No additional skills match that query.")

  // restricted sees generic empty message, while tool stays registered location-wide for other callers
  const restrictedRes = await h.callTool("list_additional_skills", {}, { sessionID: "ses_root", agent: "restricted" })
  assert.equal(restrictedRes.content, "No additional skills are available.")
  assert.ok(await h.getTool("list_additional_skills"), "one agent's deny does not unregister shared location tool")

  // privileged sees all three including secret
  const privRes = await h.callTool("list_additional_skills", {}, { sessionID: "ses_root", agent: "privileged" })
  assert.match(privRes.content, /- secret: Top secret skill/)

  // Session overrides apply on top of agent rules without affecting other sessions
  h.setSessionPermissions("ses_child", [
    { action: "skill", resource: "secret", effect: "allow" },
    { action: "skill", resource: "public", effect: "deny" },
  ])
  const childRes = await h.callTool("list_additional_skills", {}, { sessionID: "ses_child", agent: "build" })
  assert.match(childRes.content, /- secret: Top secret skill/)
  assert.match(childRes.content, /- asked: Ask-gated skill/)
  assert.doesNotMatch(childRes.content, /public/)

  const rootRes = await h.callTool("list_additional_skills", {}, { sessionID: "ses_root", agent: "build" })
  assert.match(rootRes.content, /- public: Public skill/)
  assert.doesNotMatch(rootRes.content, /secret/)
})

test("unreadable permission state fails closed with a generic error and no candidate metadata", async (t) => {
  const dir = await project(t)
  const hAgent = await harness(dir, { options: { skills: { default: "listable" } }, failAgentGet: true })
  t.after(() => hAgent.cleanup())
  await assert.rejects(
    hAgent.callTool("list_additional_skills"),
    (error) => {
      assert.equal(error.message, "Unable to determine skill permissions for this session.")
      assert.doesNotMatch(error.message, /alpha|beta|quiet/)
      return true
    },
  )

  const hSession = await harness(await project(t), { options: { skills: { default: "listable" } }, failSessionGet: true })
  t.after(() => hSession.cleanup())
  await assert.rejects(
    hSession.callTool("list_additional_skills"),
    (error) => {
      assert.equal(error.message, "Unable to determine skill permissions for this session.")
      assert.doesNotMatch(error.message, /alpha|beta|quiet/)
      return true
    },
  )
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
  assert.match(reply(h), /^Skill toggle: 1\/5 registry-advertised, 0 listable/)
})

test("native-state reconciliation detects later suppression even when the final autoinvoke flag stays false, and converges without loops", async (t) => {
  const dir = await project(t)
  const h = await harness(dir, { options: { skills: { default: "listable" } }, autoEvents: true })
  t.after(() => h.cleanup())

  const before = await h.callTool("list_additional_skills")
  assert.match(before.content, /- alpha: alpha description/)
  assert.match(before.content, /- beta: beta description/)

  // Repeated unchanged reads/prompts/events must not re-register transforms or reload tools.
  const regsAfterStart = h.skills.registrations
  const toolReloadsAfterStart = h.tools.reloads
  await h.prompt()
  await h.prompt()
  await h.emitSkillUpdated()
  assert.equal(h.skills.registrations, regsAfterStart, "unchanged reads converge with zero re-registrations")
  assert.equal(h.tools.reloads, toolReloadsAfterStart, "unchanged reads trigger zero tool reloads")

  // Regression: under default listable, plugin already sets alpha.autoinvoke = false;
  // a later transform suppresses alpha with autoinvoke = false (same final flag!).
  await h.skills.transform((editor) => {
    editor.update("alpha", (entry) => { entry.autoinvoke = false })
    editor.update("beta", (entry) => { entry.name = "Beta Renamed"; entry.description = "Updated beta desc" })
  })
  await h.emitSkillUpdated()

  const afterSuppress = await h.callTool("list_additional_skills")
  assert.doesNotMatch(afterSuppress.content, /alpha/, "suppressed skill is no longer implicitly listable")
  assert.match(afterSuppress.content, /- beta \(Beta Renamed\): Updated beta desc/, "metadata changes are reflected")

  // Wait briefly and verify no self-triggered skill.updated loop occurred!
  const regsSettled = h.skills.registrations
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.equal(h.skills.registrations, regsSettled, "no self-triggered skill.updated loop")

  // Removing the last listable skill drops exposure cleanly and unregisters the tool.
  await h.skills.transform((editor) => { editor.remove("beta") })
  await h.emitSkillUpdated()
  assert.equal(await h.getTool("list_additional_skills"), undefined, "removing last listable skill removes tool")
})

test("settings persist, stay per project, and pick up outside edits at the next prompt or tool call", async (t) => {
  const dir = await project(t)
  const first = await harness(dir)
  const other = await harness(await project(t))
  t.after(() => Promise.all([first.cleanup(), other.cleanup()]))
  await toggle(first, "disable alpha")
  const restarted = await harness(dir)
  t.after(() => restarted.cleanup())
  assert.deepEqual(await restarted.advertised(), ["beta"])
  assert.deepEqual(await other.advertised(), ["alpha", "beta"])

  await writeFile(selectionPath(dir), '{"skills": {"default": "listable", "enabled": ["beta"]}}\n')
  assert.deepEqual(await first.advertised(), ["beta"])
  await first.prompt()
  assert.deepEqual(await first.advertised(), ["beta"])
  assert.ok(await first.getTool("list_additional_skills"), "outside edit exposes tool at next prompt")
  assert.match((await first.callTool("list_additional_skills")).content, /- alpha: alpha description/)

  // Outside edit picked up directly on a tool call too.
  await writeFile(selectionPath(dir), '{"skills": {"default": "listable", "enabled": ["beta"], "disabled": ["alpha"]}}\n')
  assert.equal((await first.callTool("list_additional_skills")).content, "No additional skills are available.")

  await Promise.all([toggle(first, "enable alpha"), toggle(first, "listable quiet"), toggle(first, "disable beta")])
  assert.deepEqual(await first.advertised(), ["alpha"])
  assert.deepEqual(JSON.parse(await readFile(selectionPath(dir), "utf8")), {
    skills: { default: "listable", enabled: ["alpha"], listable: ["quiet"], disabled: ["beta"] },
  })
})

test("bad input never overwrites the file; a broken file keeps the previous selection", async (t) => {
  const dir = await project(t)
  const h = await harness(dir)
  t.after(() => h.cleanup())
  await toggle(h, "disable alpha")
  const before = await readFile(selectionPath(dir), "utf8")
  await assert.rejects(toggle(h, "enable alpha unknown"), /Unknown skill: unknown/)
  await assert.rejects(toggle(h, "listable unknown"), /Unknown skill: unknown/)
  assert.match(reply(h), /Unknown skill: unknown/, "errors are shown in the dialog too")
  await assert.rejects(toggle(h, "enable-bundle tools"), /Unknown command/)
  await assert.rejects(toggle(h, "list extra"), /no arguments/)
  assert.equal(await readFile(selectionPath(dir), "utf8"), before)
  await toggle(h, "unset not-installed")
  assert.deepEqual(await h.advertised(), ["beta"])

  await writeFile(selectionPath(dir), '{"skills": {"enabledSkills": []}}\n')
  await h.prompt()
  assert.match(reply(h), /Unknown field: skills.enabledSkills\nThe previous selection still applies\./)
  const reports = h.messages.length
  await h.prompt()
  assert.equal(h.messages.length, reports, "the same problem is reported once")
  assert.deepEqual(await h.advertised(), ["beta"])
  await assert.rejects(toggle(h, "disable beta"), /Unknown field/)
  assert.equal(await readFile(selectionPath(dir), "utf8"), '{"skills": {"enabledSkills": []}}\n')

  const broken = await harness(dir)
  t.after(() => broken.cleanup())
  assert.deepEqual(await broken.advertised(), ["alpha", "beta"], "startup survives a broken file")
  await broken.prompt()
  assert.match(reply(broken), /Unknown field/)
  await writeFile(selectionPath(dir), '{"skills": {"disabled": ["beta"]}}\n')
  await broken.prompt()
  assert.deepEqual(await broken.advertised(), ["alpha"])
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

test("cleanup is async, idempotent, disposes every registration, and blocks post-shutdown re-registration", async (t) => {
  const h = await harness(await project(t), { options: { skills: { default: "listable" } }, autoEvents: true })
  assert.ok(await h.getTool("list_additional_skills"))
  // Queue work right before cleanup and call cleanup twice concurrently.
  const pendingPrompt = h.prompt()
  const [first, second] = await Promise.all([h.cleanup(), h.cleanup(), pendingPrompt])
  assert.equal(first, undefined)
  assert.equal(second, undefined)
  assert.equal(h.skills.transforms.length, 0, "skill transform disposed")
  assert.equal(h.tools.transforms.length, 0, "tool transform disposed")
  assert.equal(h.disposals.hooks, 1, "prompt hook disposed")
  assert.equal(h.disposals.commands, 1, "skill-toggle command disposed")
  const regsAfter = h.skills.registrations
  await h.emitSkillUpdated()
  assert.equal(h.skills.registrations, regsAfter, "no re-registration after cleanup")
})

test("delayed permission reads preserve an immutable candidate snapshot across concurrent refreshes", async (t) => {
  let pauseNext = false
  let entered
  let release
  const h = await harness(await project(t), {
    options: { skills: { default: "listable" } },
    sources: [
      skill("alpha", { description: "Alpha desc" }),
      skill("quiet", { autoinvoke: false, name: "Old Quiet", description: "Old quiet desc" }),
    ],
    onAgentGet: async () => {
      if (!pauseNext) return
      pauseNext = false
      entered()
      await new Promise((resolve) => { release = resolve })
    },
  })
  t.after(() => h.cleanup())

  const atPermissionRead = new Promise((resolve) => { entered = resolve })
  pauseNext = true
  const inFlight = h.callTool("list_additional_skills")
  await atPermissionRead

  // While the first discovery call awaits permissions, a source refresh makes `quiet`
  // native-visible and updates its name/description.
  await h.skills.transform((editor) => {
    editor.update("quiet", (entry) => {
      entry.autoinvoke = true
      entry.name = "New Quiet"
      entry.description = "New quiet desc"
    })
  })
  await h.prompt()

  release()
  const firstResult = await inFlight
  assert.match(firstResult.content, /- alpha: Alpha desc/)
  assert.doesNotMatch(firstResult.content, /quiet|Old Quiet|Old quiet desc/, "paused call must not combine stale definitions with new eligibility state")

  const nextResult = await h.callTool("list_additional_skills")
  assert.match(nextResult.content, /- quiet \(New Quiet\): New quiet desc/, "subsequent call sees the refreshed metadata")
})

test("cleanup waits for an executing discovery call awaiting permissions and suppresses post-shutdown metadata", async (t) => {
  let entered
  let release
  const h = await harness(await project(t), {
    options: { skills: { default: "listable" } },
    onAgentGet: async () => {
      entered()
      await new Promise((resolve) => { release = resolve })
    },
  })

  const atPermissionRead = new Promise((resolve) => { entered = resolve })
  const inFlight = h.callTool("list_additional_skills")
  await atPermissionRead

  let cleanupSettled = false
  const cleanupDone = h.cleanup().then(() => { cleanupSettled = true })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(cleanupSettled, false, "cleanup waits for in-flight discovery call")

  release()
  const [result] = await Promise.all([inFlight, cleanupDone])
  assert.equal(cleanupSettled, true)
  assert.equal(result.content, "No additional skills are available.", "no candidate metadata returned after shutdown")
  assert.equal(h.skills.transforms.length, 0)
  assert.equal(h.tools.transforms.length, 0)
})

test("an eager skill rebuild during tool.reload() does not mix old definitions with a newer native baseline", async (t) => {
  let injectDuringReload = false
  let h
  h = await harness(await project(t), {
    options: { skills: { default: "listable" } },
    sources: [
      skill("alpha", { description: "Alpha desc" }),
      skill("quiet", { autoinvoke: false, name: "Quiet Old", description: "Quiet originally suppressed" }),
    ],
    onToolReload: async () => {
      if (!injectDuringReload) return
      injectDuringReload = false
      // Simulate an external source updating `quiet` and eagerly replaying transforms while tool.reload() awaits.
      await h.skills.transform((editor) => {
        editor.update("quiet", (entry) => {
          entry.autoinvoke = true
          entry.name = "Quiet New"
          entry.description = "Quiet newly visible"
        })
      })
      await h.skills.list()
    },
  })
  t.after(() => h.cleanup())

  const tool = await h.getTool("list_additional_skills")
  assert.ok(tool)

  // Removing `alpha` causes the next discovery call to flip tool exposure off (triggering tool.reload()).
  await h.skills.transform((editor) => { editor.remove("alpha") })
  injectDuringReload = true
  const duringReload = await tool.execute({}, {
    sessionID: "ses_root",
    agent: "build",
    messageID: "msg_1",
    id: "call_1",
    signal: new AbortController().signal,
    progress: async () => {},
  })
  assert.equal(duringReload.content, "No additional skills are available.", "must not return old Quiet metadata paired with new native=true baseline")

  // The subsequent check sees the rebuild that occurred during tool.reload() and exposes the updated skill cleanly.
  await h.prompt()
  assert.ok(await h.getTool("list_additional_skills"), "re-exposes tool after reconciling the rebuild")
  const after = await h.callTool("list_additional_skills")
  assert.match(after.content, /- quiet \(Quiet New\): Quiet newly visible/)
  assert.doesNotMatch(after.content, /Quiet Old|Quiet originally suppressed/)
})

test("help lists the commands", async (t) => {
  const h = await harness(await project(t))
  t.after(() => h.cleanup())
  await toggle(h, "help")
  assert.match(reply(h), /^Commands:\n  list/)
  assert.match(reply(h), /listable ID\.\.\./)
  assert.match(reply(h), /default native\|listable\|hidden/)
})
