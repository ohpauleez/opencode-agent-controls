import assert from "node:assert/strict"
import test from "node:test"
import { evaluateSkillPermission, isSkillDiscoverable, matchesWildcard, readSkillRules } from "../dist/skills/permissions.js"

test("wildcard matching matches OpenCode semantics for *, ?, literals, slashes, and platform casing", () => {
  assert.equal(matchesWildcard("*", "anything/with:chars"), true)
  assert.equal(matchesWildcard("team:*", "team:deploy"), true)
  assert.equal(matchesWildcard("team:*", "other:deploy"), false)
  assert.equal(matchesWildcard("s-wild-?", "s-wild-1"), true)
  assert.equal(matchesWildcard("s-wild-?", "s-wild-ab"), false)
  // Regex metacharacters are matched literally.
  assert.equal(matchesWildcard("a.b", "a.b"), true)
  assert.equal(matchesWildcard("a.b", "axb"), false)
  assert.equal(matchesWildcard("a+b[0](c)^$", "a+b[0](c)^$"), true)
  assert.equal(matchesWildcard("a+b[0](c)^$", "aab0c"), false)
  // Backslashes normalize to slashes.
  assert.equal(matchesWildcard("dir\\*", "dir/skill"), true)
  assert.equal(matchesWildcard("dir/*", "dir\\skill"), true)
  // Trailing ` *` matches both with and without arguments, matching OpenCode's general wildcard matcher.
  assert.equal(matchesWildcard("release *", "release"), true)
  assert.equal(matchesWildcard("release *", "release foo"), true)
  assert.equal(matchesWildcard("release *", "release "), true)
  assert.equal(matchesWildcard("release *", "release-extra"), false)
  assert.equal(matchesWildcard("skill *", "skill"), true)
  assert.equal(matchesWildcard("skill *", "skills"), false)
  assert.equal(matchesWildcard("a.b *", "a.b"), true)
  assert.equal(matchesWildcard("a.b *", "axb"), false)
  assert.equal(matchesWildcard(" *", ""), true)
  assert.equal(matchesWildcard(" *", " foo"), true)
  assert.equal(matchesWildcard(" *", "foo"), false)
  assert.equal(matchesWildcard("release  *", "release "), true)
  assert.equal(matchesWildcard("release  *", "release"), false)
  // Case sensitivity depends on platform.
  assert.equal(matchesWildcard("s-upper", "s-Upper", "linux"), false)
  assert.equal(matchesWildcard("s-upper", "s-Upper", "darwin"), false)
  assert.equal(matchesWildcard("s-upper", "s-Upper", "win32"), true)
})

test("evaluateSkillPermission applies ordered rules, last-match-wins, trailing space-star, MCP wildcards, and ask default", () => {
  // No matching rule defaults to ask (discoverable).
  assert.equal(evaluateSkillPermission([], "alpha"), "ask")
  assert.equal(isSkillDiscoverable([], "alpha"), true)

  // Broad deny with specific allow/ask exceptions (last match wins).
  const rules = [
    { action: "*", resource: "*", effect: "allow" },
    { action: "skill", resource: "*", effect: "deny" },
    { action: "skill", resource: "public-*", effect: "allow" },
    { action: "skill", resource: "review-*", effect: "ask" },
    { action: "skill", resource: "public-secret", effect: "deny" },
  ]
  assert.equal(evaluateSkillPermission(rules, "other"), "deny")
  assert.equal(isSkillDiscoverable(rules, "other"), false)
  assert.equal(evaluateSkillPermission(rules, "public-docs"), "allow")
  assert.equal(isSkillDiscoverable(rules, "public-docs"), true)
  assert.equal(evaluateSkillPermission(rules, "review-pr"), "ask")
  assert.equal(isSkillDiscoverable(rules, "review-pr"), true)
  assert.equal(evaluateSkillPermission(rules, "public-secret"), "deny")
  assert.equal(isSkillDiscoverable(rules, "public-secret"), false)

  // Action wildcards (`*`, `sk*`, and `skill *`) and resource trailing ` *` match like OpenCode.
  const actionRules = [
    { action: "read", resource: "*", effect: "deny" },
    { action: "sk*", resource: "wild-act", effect: "deny" },
    { action: "skill *", resource: "act-space", effect: "deny" },
    { action: "skill", resource: "release *", effect: "deny" },
    { action: "skill", resource: "wild-ok", effect: "allow" },
  ]
  assert.equal(evaluateSkillPermission(actionRules, "wild-act"), "deny")
  assert.equal(evaluateSkillPermission(actionRules, "act-space"), "deny")
  assert.equal(evaluateSkillPermission(actionRules, "release"), "deny")
  assert.equal(isSkillDiscoverable(actionRules, "release"), false)
  assert.equal(evaluateSkillPermission(actionRules, "release-extra"), "ask")
  assert.equal(evaluateSkillPermission(actionRules, "wild-ok"), "allow")
  assert.equal(evaluateSkillPermission(actionRules, "unrelated"), "ask")

  // MCP skill ID patterns (`<server>:<skill>`).
  const mcpRules = [
    { action: "*", resource: "*", effect: "allow" },
    { action: "skill", resource: "*:*", effect: "deny" },
    { action: "skill", resource: "team:deploy", effect: "allow" },
    { action: "skill", resource: "docs:*", effect: "ask" },
    { action: "skill", resource: "*@sha256:*", effect: "ask" },
  ]
  assert.equal(evaluateSkillPermission(mcpRules, "other:tool"), "deny")
  assert.equal(evaluateSkillPermission(mcpRules, "team:deploy"), "allow")
  assert.equal(evaluateSkillPermission(mcpRules, "docs:search"), "ask")
  assert.equal(isSkillDiscoverable(mcpRules, "docs:search"), true)
  assert.equal(evaluateSkillPermission(mcpRules, "local-skill"), "allow")
})

test("readSkillRules merges agent rules followed by session overrides and fails closed on invalid or missing data", async () => {
  const ctx = {
    agent: {
      async get({ agentID }) {
        if (agentID === "broken") return { location: {}, data: { id: "broken", permissions: "not-an-array" } }
        if (agentID === "bad-rule") return { location: {}, data: { id: "bad-rule", permissions: [{ action: "skill", resource: "*", effect: "grant" }] } }
        if (agentID === "missing") throw new Error("not found")
        return {
          location: {},
          data: {
            id: agentID,
            permissions: [
              { action: "*", resource: "*", effect: "allow" },
              { action: "skill", resource: "secret", effect: "deny" },
              { action: "skill", resource: "shared", effect: "deny" },
            ],
          },
        }
      },
    },
    session: {
      async get({ sessionID }) {
        if (sessionID === "ses_missing") throw new Error("no session")
        if (sessionID === "ses_bad") return { id: sessionID, permissions: [{ action: 123, resource: "*", effect: "allow" }] }
        if (sessionID === "ses_override") {
          return {
            id: sessionID,
            permissions: [
              { action: "skill", resource: "shared", effect: "allow" },
              { action: "skill", resource: "alpha", effect: "deny" },
            ],
          }
        }
        return { id: sessionID }
      },
    },
  }

  const baseRules = await readSkillRules(ctx, { directory: "/proj" }, "ses_plain", "build")
  assert.equal(isSkillDiscoverable(baseRules, "secret"), false)
  assert.equal(isSkillDiscoverable(baseRules, "shared"), false)
  assert.equal(isSkillDiscoverable(baseRules, "alpha"), true)

  const overriddenRules = await readSkillRules(ctx, { directory: "/proj" }, "ses_override", "build")
  assert.equal(isSkillDiscoverable(overriddenRules, "secret"), false)
  assert.equal(isSkillDiscoverable(overriddenRules, "shared"), true, "session allow overrides agent deny")
  assert.equal(isSkillDiscoverable(overriddenRules, "alpha"), false, "session deny overrides agent allow")

  await assert.rejects(readSkillRules(ctx, { directory: "/proj" }, "ses_plain", "missing"))
  await assert.rejects(readSkillRules(ctx, { directory: "/proj" }, "ses_plain", "broken"))
  await assert.rejects(readSkillRules(ctx, { directory: "/proj" }, "ses_plain", "bad-rule"))
  await assert.rejects(readSkillRules(ctx, { directory: "/proj" }, "ses_missing", "build"))
  await assert.rejects(readSkillRules(ctx, { directory: "/proj" }, "ses_bad", "build"))
  await assert.rejects(readSkillRules(ctx, { directory: "/proj" }, "", "build"))
  await assert.rejects(readSkillRules(ctx, { directory: "/proj" }, "ses_plain", ""))
})
