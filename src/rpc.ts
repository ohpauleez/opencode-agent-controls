import { Rpc } from "@opencode/plugin/rpc"

/** Live command feedback, scoped by OpenCode location and invoking session. */
export const AgentControls = Rpc.define({
  id: "agent-controls",
  methods: {},
  events: {
    status: {
      schema: {
        type: "object",
        properties: { sessionID: { type: "string" }, title: { type: "string" }, text: { type: "string" } },
        required: ["sessionID", "title", "text"],
        additionalProperties: false,
      },
    },
  },
})

export type Report = (sessionID: string, title: string, text: string) => Promise<void>

/** Show a command's reply, or its error, in the dialog. Errors still fail the command for API callers. */
export async function respond(report: Report, sessionID: string, title: string, work: () => Promise<string>): Promise<void> {
  let text: string
  try {
    text = await work()
  } catch (error) {
    await report(sessionID, title, (error as Error).message)
    throw error
  }
  // An idle session does not drain synthetic messages, so live feedback is an
  // event the TUI part shows without starting a model turn.
  await report(sessionID, title, text)
}
