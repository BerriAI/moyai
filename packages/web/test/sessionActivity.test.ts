import assert from "node:assert/strict"
import test from "node:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { SessionActivity } from "../src/components/SessionActivity"
import type { ToolStep } from "../src/components/sessionTimeline"

const command: ToolStep = { id: "a", name: "Run command", state: "pending", details: { command: "npm test", output: "Running specs" } }
const read: ToolStep = { id: "b", name: "Read", state: "done", details: { path: "src/app.ts" } }

test("one click reveals the command and its live output only once", () => {
  const html = renderToStaticMarkup(createElement(SessionActivity, {
    tools: [command], omitted: 0, running: true, active: true, thought: "Checking specs.",
  }))
  assert.equal(html.match(/<details/g)?.length, 1)
  assert.equal(html.match(/Running specs/g)?.length, 1)
  assert.equal(html.match(/role="status"/g)?.length, 1)
  assert.match(html, /Running <code>npm test/)
  assert.doesNotMatch(html, /Thinking|Working|live-tool-preview/)
})

test("compact groups expose named files, failed commands, reasoning and plans on demand", () => {
  const html = renderToStaticMarkup(createElement(SessionActivity, {
    tools: [read, { ...command, state: "failed", details: { command: "npm test", stderr: "Missing dependency", exitCode: 1 } }],
    omitted: 0, running: false, thought: "Check the package.", plan: [{ content: "Run tests", status: "in_progress" }],
    reasoningTokens: 355,
  }))
  assert.match(html, /1 read, 1 command/)
  assert.match(html, /1 failed/)
  assert.match(html, /Read <code>app.ts/)
  assert.match(html, /src\/app.ts/)
  assert.match(html, /Ran <code>npm test/)
  assert.match(html, /Missing dependency/)
  assert.match(html, /Run tests/)
  assert.match(html, /Check the package/)
  assert.match(html, /355 reasoning tokens/)
  assert.doesNotMatch(html, /spinning|Thinking|Working|Completed/)
})
