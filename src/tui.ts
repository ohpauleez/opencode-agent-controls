import { Plugin } from "@opencode/plugin/tui"
import { showFeedback } from "./feedback.js"
import { AgentControls } from "./rpc.js"
import { setupPicker } from "./subagent/picker.js"

export default Plugin.define({
  id: "agent-controls.tui",
  /** Local picker and live feedback; neither schedules model work. */
  setup(ctx) {
    const stopPicker = setupPicker(ctx)
    const stopFeedback = ctx.client.rpc(AgentControls).events.on("status", (event) => {
      void showFeedback(ctx, event)
    })
    return () => {
      stopPicker()
      stopFeedback()
    }
  },
})
