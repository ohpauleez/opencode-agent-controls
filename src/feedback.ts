import type { Context } from "@opencode/plugin/tui/context"
import type { RpcEventPayload } from "@opencode/plugin/promise/rpc"
import type { AgentControls } from "./rpc.js"

/**
 * Show valid live feedback only in its location and active session (or home
 * during command navigation). Returns the dialog lifetime, or nothing when
 * filtered; no session input or model work is created.
 */
export function showFeedback(ctx: Context, event: RpcEventPayload<typeof AgentControls, "status">): Promise<void> | undefined {
  const location = ctx.location ?? ctx.data.location.default()
  if (event.location?.directory !== location.directory) return
  const { sessionID, title, text } = event.data
  if (typeof sessionID !== "string" || typeof title !== "string" || typeof text !== "string") return
  const route = ctx.ui.router.current()
  if (route.type === "session" && route.sessionID !== sessionID) return
  if (route.type === "plugin") return
  return ctx.ui.dialog.alert({ title, message: text })
}
