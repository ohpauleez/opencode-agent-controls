import assert from "node:assert/strict"
import test from "node:test"
import { Approvals } from "../dist/subagent/approvals.js"

test("expectations are claimed once each, and expire", () => {
  let now = 0
  const approvals = new Approvals(1000, () => now)
  assert.equal(approvals.claim("ses_p", "acme/small"), false)
  approvals.expect("ses_p", "acme/small")
  approvals.expect("ses_p", "acme/small")
  assert.equal(approvals.claim("ses_p", "acme/large"), false, "another model")
  assert.equal(approvals.claim("ses_q", "acme/small"), false, "another parent")
  assert.equal(approvals.claim("ses_p", "acme/small"), true)
  assert.equal(approvals.claim("ses_p", "acme/small"), true)
  assert.equal(approvals.claim("ses_p", "acme/small"), false, "each launch approves one child")
  approvals.expect("ses_p", "acme/small")
  now = 1001
  assert.equal(approvals.claim("ses_p", "acme/small"), false, "an unclaimed expectation expires")
})

test("approvals are per child and model, and the oldest are forgotten first", () => {
  const approvals = new Approvals()
  approvals.approve("ses_c", "acme/small")
  assert.equal(approvals.approved("ses_c", "acme/small"), true)
  assert.equal(approvals.approved("ses_c", "acme/large"), false)
  assert.equal(approvals.approved("ses_d", "acme/small"), false)
  for (let index = 0; index < 2000; index++) approvals.approve(`ses_${index}`, "acme/small")
  assert.equal(approvals.approved("ses_c", "acme/small"), false)
  assert.equal(approvals.approved("ses_1999", "acme/small"), true)
})
