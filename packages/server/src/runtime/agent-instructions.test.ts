import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { buildAgentInstructions } from "./agent-instructions.js"

describe("buildAgentInstructions", () => {
  it("includes concise engineering and grounding guidance by default", () => {
    const text = buildAgentInstructions()
    assert.match(text, /\[Moyai runtime instructions\]/)
    assert.match(text, /Lead with the answer, verdict, fix, or blocker/)
    assert.match(text, /Never fabricate file paths, URLs, PR numbers/)
    assert.doesNotMatch(text, /Slack-compatible Markdown/)
  })

  it("adds Slack formatting guidance for Slack turns", () => {
    const text = buildAgentInstructions({ channel: "slack" })
    assert.match(text, /Slack-compatible Markdown without headers/)
  })

  it("omits default persona line when a custom bot prompt is present", () => {
    const text = buildAgentInstructions({ hasBotPrompt: true })
    assert.doesNotMatch(text, /You are Moyai, an autonomous software engineering agent/)
    assert.match(text, /Lead with the answer, verdict, fix, or blocker/)
  })
})
