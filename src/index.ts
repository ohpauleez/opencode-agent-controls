import { Plugin } from "@opencode/plugin"
import { parseOptions } from "./options.js"
import { AgentControls } from "./rpc.js"
import { setupSkills } from "./skills/plugin.js"
import { setupSubagent } from "./subagent/plugin.js"

export default Plugin.define({
  id: "agent-controls",
  async setup(ctx) {
    const options = parseOptions(ctx.options)
    const feedback = await ctx.rpc.register(AgentControls, {})
    const report = (sessionID: string, title: string, text: string) => feedback.events.emit("status", { sessionID, title, text })
    const cleanup = await setupSkills(ctx, options.skills.default, report)
    await setupSubagent(ctx, options.subagent, report)
    return cleanup
  },
})
