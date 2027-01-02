import assert from "node:assert/strict"
import { test } from "node:test"
import { currentOutcome, outcomeDay, outcomePrompt, sharedCountPrompt } from "./outcomes.js"

const metric = { id: "answered", name: "questions answered", kind: "count" as const }

test("only the owner's turns are told what a bot's outcome is", () => {
  assert.match(outcomePrompt({ statement: "Cut support costs by half" }, metric), /Cut support costs.*questions answered.*count_metric/)
  assert.match(sharedCountPrompt(metric)!, /questions answered.*count_metric/)
  assert.doesNotMatch(sharedCountPrompt(metric)!, /outcome|Cut support/)
  assert.equal(sharedCountPrompt({ ...metric, kind: "level" }), undefined, "someone else's chat can't record a reading")
  assert.equal(sharedCountPrompt(undefined), undefined)
})

test("a day follows the owner's timezone, and the newest active outcome is the current one", () => {
  const late = new Date("2026-12-26T02:00:00Z")
  assert.equal(outcomeDay("UTC", late), "2026-12-26")
  assert.equal(outcomeDay("America/Los_Angeles", late), "2026-12-25")
  const at = (id: string, createdAt: string, state: "active" | "paused") => ({ id, createdAt, state })
  assert.equal(currentOutcome([at("old", "1", "active"), at("new", "2", "active"), at("paused", "3", "paused")])?.id, "new")
  assert.equal(currentOutcome([at("paused", "3", "paused")]), undefined)
})
