import assert from "node:assert/strict"
import { test } from "node:test"
import { feedbackCommand, stripFeedbackQuotes } from "./feedback.js"

test("stripFeedbackQuotes removes one layer of matching quotes", () => {
  assert.equal(stripFeedbackQuotes('"it should pass"'), "it should pass")
  assert.equal(stripFeedbackQuotes("“it should pass”"), "it should pass")
  assert.equal(stripFeedbackQuotes("it should pass"), "it should pass")
  assert.equal(stripFeedbackQuotes('say "hi" first'), 'say "hi" first')
  assert.equal(stripFeedbackQuotes('  padded  '), "padded")
})

test("the composer recognizes feedback before delegating a background task", () => {
  assert.equal(feedbackCommand(" /flag “wrong result” "), "wrong result")
  assert.equal(feedbackCommand("/flag"), "")
  assert.equal(feedbackCommand("/flag" + " ".repeat(10000) + "first\nsecond"), "first\nsecond")
  assert.equal(feedbackCommand("/flagship"), undefined)
  assert.equal(feedbackCommand("review /flag"), undefined)
  // /feedback stays as a hidden alias.
  assert.equal(feedbackCommand("/feedback wrong result"), "wrong result")
  assert.equal(feedbackCommand("/feedback-loop"), undefined)
  // The ! prefix works the same as / in the web composer.
  assert.equal(feedbackCommand("!flag wrong result"), "wrong result")
  assert.equal(feedbackCommand(" !flag “wrong result” "), "wrong result")
  assert.equal(feedbackCommand("!feedback wrong result"), "wrong result")
  assert.equal(feedbackCommand("!flagship"), undefined)
  assert.equal(feedbackCommand("review !flag"), undefined)
  // A skill named "flag" picked from the hub is an invocation, not the command.
  const skill = { name: "flag", id: "s1", version: null, updatedAt: null }
  assert.equal(feedbackCommand("/flag the deploy", [{ kind: "skill", start: 0, skill }]), undefined)
  assert.equal(feedbackCommand("  /flag the deploy", [{ kind: "skill", start: 2, skill }]), undefined)
  assert.equal(feedbackCommand("/flag run /flag there", [{ kind: "skill", start: 10, skill }]), "run /flag there")
  assert.equal(feedbackCommand("/flag the deploy", [{ kind: "connector", start: 0, name: "flag" }]), "the deploy")
})
