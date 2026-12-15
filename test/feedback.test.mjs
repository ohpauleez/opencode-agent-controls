import assert from "node:assert/strict"
import test from "node:test"
import { showFeedback } from "../dist/feedback.js"

test("live status opens a titled dialog for the invoking session, including home navigation", async () => {
  const dialogs = []
  let route = { type: "session", sessionID: "ses_active" }
  const ctx = {
    data: { location: { default: () => ({ directory: "/research" }) } },
    ui: {
      router: { current: () => route },
      dialog: { alert: async (dialog) => { dialogs.push(dialog) } },
    },
  }
  const event = { location: { directory: "/research" }, data: { sessionID: "ses_active", title: "Subagent", text: "Started explore on acme/small" } }
  await showFeedback(ctx, event)
  assert.deepEqual(dialogs, [{ title: "Subagent", message: "Started explore on acme/small" }])
  route = { type: "home" }
  await showFeedback(ctx, { ...event, data: { ...event.data, title: "Skill toggle" } })
  assert.deepEqual(dialogs[1], { title: "Skill toggle", message: "Started explore on acme/small" })
  route = { type: "session", sessionID: "ses_other" }
  await showFeedback(ctx, event)
  route = { type: "plugin" }
  await showFeedback(ctx, event)
  route = { type: "home" }
  await showFeedback(ctx, { ...event, location: { directory: "/other-project" } })
  await showFeedback(ctx, { ...event, data: { sessionID: "ses_active", title: "Subagent", text: null } })
  await showFeedback(ctx, { ...event, data: { sessionID: "ses_active", text: "no title" } })
  assert.equal(dialogs.length, 2, "background sessions, other locations and malformed feedback must not interrupt the UI")
})
