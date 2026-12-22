import assert from "node:assert/strict"
import test from "node:test"
import { SlackMarkdownMessage } from "./markdown.js"

const link = "<https://example.com/sessions/sess-1|[↗︎]>"

test("a reply goes to Slack as a native markdown block with the session link beneath it", () => {
  const markdown = "## Results\n\n| Check | Result |\n| --- | --- |\n| tests | pass |\n\n- [x] done\n"
  assert.deepEqual(new SlackMarkdownMessage(markdown, link).blocks, [
    { type: "markdown", text: markdown.trim() },
    { type: "context", elements: [{ type: "mrkdwn", text: link }] },
  ])
})

test("the fallback text stays mrkdwn so notifications and mentions keep working", () => {
  const message = new SlackMarkdownMessage("<@U2> **done**", link)
  assert.equal(message.text, `<@U2> ​*done*​ ${link}`)
})

test("an empty or oversized reply sends no markdown block", () => {
  assert.equal(new SlackMarkdownMessage(" ​ ", link).blocks, undefined)
  assert.equal(new SlackMarkdownMessage("a".repeat(SlackMarkdownMessage.blockLimit + 1)).blocks, undefined)
  assert.equal(new SlackMarkdownMessage("a".repeat(SlackMarkdownMessage.blockLimit)).blocks?.length, 1)
})

test("leading indentation survives so indented code stays code", () => {
  const code = "    const a = 1\n    const b = 2"
  assert.deepEqual(new SlackMarkdownMessage(`\n\n${code}\n\n`).blocks, [{ type: "markdown", text: code }])
})
