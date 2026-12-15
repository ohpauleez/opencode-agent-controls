import type { Plugin } from "@opencode/plugin"
import type { CommandInvocation } from "@opencode/plugin/promise/command"
import type { Report } from "../rpc.js"
import { respond } from "../rpc.js"
import { Approvals } from "./approvals.js"
import {
  checkAgent,
  checkModel,
  childTitle,
  depthReached,
  formatModelRef,
  modelResource,
  parentNote,
  parseInvocation,
  parseModelRef,
  usage,
} from "./parse.js"

type CommandPrompt = CommandInvocation["prompt"]

/** Explain a denied or declined check, naming the resource. */
async function permitted(check: Promise<void>, action: string, resource: string): Promise<void> {
  try {
    await check
  } catch (error) {
    const reason = (error as Error).message
    throw new Error(reason ? `${reason} (${resource})` : `The ${action} request for ${resource} was declined.`, { cause: error })
  }
}

/**
 * Register `/subagent` and the `subagent_model` policy: checked when a launch is
 * requested, and again when a child session's model serves a request, which
 * covers every way a child can be started.
 */
export async function setupSubagent(ctx: Plugin.Context, options: { agent: string; depth: number }, report: Report): Promise<void> {
  const location = { directory: ctx.location.directory }
  const approvals = new Approvals()
  const getSession = (sessionID: string) => ctx.session.get({ sessionID })
  const depthError = () => new Error(`Subagent depth limit reached (${options.depth}). Raise the "subagent.depth" option, and OpenCode's "experimental.subagent_depth", to allow nested subagents.`)

  async function start(sessionID: string, prompt: CommandPrompt): Promise<string> {
    if (!prompt.text.trim() || prompt.text.trim() === "help") return usage
    const request = parseInvocation(prompt)
    if (await depthReached(await getSession(sessionID), options.depth, getSession)) throw depthError()
    const agent = request.agent ?? options.agent
    checkAgent((await ctx.agent.list({ location })).data, agent)
    checkModel((await ctx.model.list({ location })).data, request.model)
    const model = formatModelRef(request.model)
    const resource = modelResource(request.model)
    // The same check OpenCode's subagent tool makes, then the model policy.
    await permitted(ctx.permission.assert({ sessionID, action: "subagent", resources: [agent], save: [agent] }), "subagent", agent)
    await permitted(ctx.permission.assert({ sessionID, action: "subagent_model", resources: [resource], save: [resource] }), "subagent_model", resource)

    const child = await ctx.session.create({ parentID: sessionID, agent, model: request.model, title: childTitle(agent, model, request.prompt.text) })
    approvals.approve(child.id, resource)
    try {
      await ctx.session.prompt({ ...request.prompt, sessionID: child.id })
    } catch (error) {
      await ctx.session.remove({ sessionID: child.id }).catch(() => {})
      throw error
    }
    const started = `Started ${agent} on ${model} (session ${child.id}). Its result will be reported to this session.`
    // Only a child that accepted its prompt is announced. Steered without resuming,
    // an idle parent reads the note together with the child's result.
    try {
      await ctx.session.synthetic({
        sessionID,
        text: parentNote(agent, model, child.id, request.prompt.text),
        description: `Subagent: ${agent} on ${model}`,
        delivery: "steer",
        resume: false,
      })
    } catch (error) {
      return `${started}\nThe note telling this session about it could not be queued: ${(error as Error).message}`
    }
    return started
  }

  await ctx.command.transform((editor) => {
    editor.add({
      name: "subagent",
      description: "Start a subagent on another model: /subagent provider/model[#variant] [@agent] <prompt>",
      async execute({ sessionID, prompt }) {
        await respond(report, sessionID, "Subagent", () => start(sessionID, prompt))
      },
    })
  })

  /** Whether OpenCode's subagent tool would accept the call. Calls it rejects are left to it, so an ask rule never prompts for them. */
  async function launchable(sessionID: string, agent: unknown, model: string): Promise<boolean> {
    try {
      const ref = parseModelRef(model)
      if (await depthReached(await getSession(sessionID), options.depth, getSession)) return false
      if (typeof agent !== "string") return false
      checkAgent((await ctx.agent.list({ location })).data, agent)
      checkModel((await ctx.model.list({ location })).data, ref)
      return true
    } catch {
      return false
    }
  }

  // An explicit model on OpenCode's subagent tool is checked on the parent's
  // side, where an ask prompt belongs to the tool call.
  await ctx.tool.hook("execute.before", async (event) => {
    if (event.tool !== "subagent") return
    const input = event.input as { agent?: unknown; model?: unknown } | null | undefined
    if (typeof input?.model !== "string" || !input.model.trim()) return
    if (!(await launchable(event.sessionID, input.agent, input.model))) return
    const model = modelResource(parseModelRef(input.model))
    await ctx.permission.assert({
      sessionID: event.sessionID,
      agent: event.agent,
      action: "subagent_model",
      resources: [model],
      save: [model],
      source: { type: "tool", messageID: event.messageID, id: event.id },
    })
    approvals.expect(event.sessionID, model)
  })

  // The backstop: Code Mode agents, calls without a model, continued children and
  // agents' configured models all reach this when the child's model is resolved.
  const parents = new Map<string, string | null>()
  async function parentOf(sessionID: string): Promise<string | null | undefined> {
    if (parents.has(sessionID)) return parents.get(sessionID)
    try {
      const parentID = (await getSession(sessionID)).parentID ?? null
      parents.set(sessionID, parentID)
      if (parents.size > 2000) parents.delete(parents.keys().next().value!)
      return parentID
    } catch {
      return undefined
    }
  }
  await ctx.session.hook("experimental.model.resolve", async (event) => {
    if (event.kind !== "primary") return
    const parentID = await parentOf(event.sessionID)
    if (!parentID) return
    const model = modelResource(event.model)
    if (approvals.approved(event.sessionID, model)) return
    if (!approvals.claim(parentID, model)) {
      await ctx.permission.assert({ sessionID: event.sessionID, agent: event.agent, action: "subagent_model", resources: [model], save: [model] })
    }
    approvals.approve(event.sessionID, model)
  })
}
