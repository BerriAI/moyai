import assert from "node:assert/strict"
import test from "node:test"
import { defaultAgentInstructions } from "./agent-instructions.js"

test("defaultAgentInstructions includes conciseness, grounding, and citation guidance", () => {
  const text = defaultAgentInstructions()
  assert.match(text, /\[Moyai operating guidelines\]/)
  assert.match(text, /Lead with the direct answer/)
  assert.match(text, /Never emit play-by-play narration/)
  assert.match(text, /clickable Markdown links/)
  assert.match(text, /Verify claims in actual code/)
})
