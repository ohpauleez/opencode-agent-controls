import type { Agent, Plugin } from "@opencode/plugin"

export type PermissionEffect = "allow" | "deny" | "ask"

export interface PermissionRule {
  readonly action: string
  readonly resource: string
  readonly effect: PermissionEffect
}

function normalize(value: string): string {
  return value.replaceAll("\\", "/")
}

function escapeWildcard(value: string): string {
  return value.replace(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("*", "[\\s\\S]*").replaceAll("?", "[\\s\\S]")
}

/**
 * Match OpenCode's whole-value wildcard pattern (`*` matches zero or more
 * characters including `/`, `?` matches one character, a trailing ` *` also
 * matches without arguments, backslashes normalize to `/`, case-insensitive on
 * Windows).
 */
export function matchesWildcard(pattern: string, value: string, platform: NodeJS.Platform = process.platform): boolean {
  const normalized = normalize(pattern)
  const regex = normalized.endsWith(" *")
    ? `^${escapeWildcard(normalized.slice(0, -2))}(?: [\\s\\S]*)?$`
    : `^${escapeWildcard(normalized)}$`
  const flags = platform === "win32" ? "i" : ""
  return new RegExp(regex, flags).test(normalize(value))
}

/**
 * Evaluate ordered permission rules for the `skill` action on `skillID`.
 * The last matching rule wins; if no rule matches, OpenCode defaults to `ask`.
 */
export function evaluateSkillPermission(
  rules: readonly PermissionRule[],
  skillID: string,
  platform: NodeJS.Platform = process.platform,
): PermissionEffect {
  let effect: PermissionEffect = "ask"
  for (const rule of rules) {
    if (matchesWildcard(rule.action, "skill", platform) && matchesWildcard(rule.resource, skillID, platform)) {
      effect = rule.effect
    }
  }
  return effect
}

/** Denied skills are hidden from discovery; `allow` and `ask` skills remain discoverable without prompting. */
export function isSkillDiscoverable(
  rules: readonly PermissionRule[],
  skillID: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return evaluateSkillPermission(rules, skillID, platform) !== "deny"
}

function isRule(value: unknown): value is PermissionRule {
  if (!value || typeof value !== "object") return false
  const rule = value as Record<string, unknown>
  return typeof rule.action === "string"
    && typeof rule.resource === "string"
    && (rule.effect === "allow" || rule.effect === "deny" || rule.effect === "ask")
}

function parseRules(value: unknown, label: string): readonly PermissionRule[] {
  if (!Array.isArray(value) || !value.every(isRule)) {
    throw new Error(`Invalid ${label} permission rules`)
  }
  return value
}

/**
 * Read the effective ordered rules for a session and agent without prompting:
 * `agent.get` returns the agent's resolved base + global + agent rules, and
 * `session.get` supplies session overrides evaluated after the agent's rules.
 */
export async function readSkillRules(
  ctx: Pick<Plugin.Context, "agent" | "session">,
  location: { directory: string },
  sessionID: string,
  agentID: string,
): Promise<PermissionRule[]> {
  if (!sessionID || !agentID) throw new Error("Missing session or agent identity")
  const [agentResponse, session] = await Promise.all([
    ctx.agent.get({ agentID: agentID as Agent.ID, location }),
    ctx.session.get({ sessionID: sessionID as Parameters<Plugin.Context["session"]["get"]>[0]["sessionID"] }),
  ])
  if (!agentResponse?.data || !session) throw new Error("Missing agent or session data")
  const agentRules = parseRules(agentResponse.data.permissions, "agent")
  const sessionRules = session.permissions === undefined ? [] : parseRules(session.permissions, "session")
  return [...agentRules, ...sessionRules]
}
