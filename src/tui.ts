import { Plugin } from "@opencode/plugin/tui"
import { showFeedback } from "./feedback.js"
import { AgentControls } from "./rpc.js"

export default Plugin.define({
  id: "agent-controls.tui",
  /** Subscribe during setup; unloading disposes the listener. No model work is scheduled. */
  setup(ctx) {
    return ctx.client.rpc(AgentControls).events.on("status", (event) => {
      void showFeedback(ctx, event)
    })
  },
})
