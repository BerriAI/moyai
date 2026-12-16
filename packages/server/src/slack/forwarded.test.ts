import assert from "node:assert/strict"
import test from "node:test"
import { formatForwardedContext, slackForwardedAttachments } from "./forwarded.js"

test("slackForwardedAttachments extracts forwarded message metadata and skips empty entries", () => {
  const parsed = slackForwardedAttachments([
    null,
    {},
    {
      author_name: "Ishaan Jaffer",
      channel_name: "eng-alerts",
      from_url: "https://berriaillm.slack.com/archives/C123/p1797389403972429",
      ts: "1797389403.972429",
      text: "Did we delete typesafe passthrough?",
      fallback: "ignored when text present",
    },
    {
      author_subname: "Krrish",
      fallback: "Fallback-only forwarded text",
    },
  ])

  assert.deepEqual(parsed, [
    {
      author: "Ishaan Jaffer",
      channel: "eng-alerts",
      fromUrl: "https://berriaillm.slack.com/archives/C123/p1797389403972429",
      ts: "1797389403.972429",
      text: "Did we delete typesafe passthrough?",
    },
    {
      author: "Krrish",
      fallback: "Fallback-only forwarded text",
    },
  ])

  const formatted = formatForwardedContext(parsed)
  assert.ok(formatted)
  assert.match(formatted, /untrusted quoted context/)
  assert.match(formatted, /Did we delete typesafe passthrough\?/)
})

test("slackForwardedAttachments returns empty for missing or non-array input", () => {
  assert.deepEqual(slackForwardedAttachments(undefined), [])
  assert.deepEqual(slackForwardedAttachments("not-an-array"), [])
  assert.equal(formatForwardedContext([]), undefined)
})
