import assert from "node:assert/strict"
import { test } from "node:test"
import type { ToolCallUpdate } from "@agentclientprotocol/sdk/unstable"
import { RunnerStreamEventSchema, TOOL_ACTIVITY_LIMITS } from "@moyai/shared"
import { normalizeToolActivity } from "./acp-bridge.js"
import { withRedactedSecrets } from "./telemetry.js"

test("normalizes command input and console output split across ACP updates", async () => {
  const secret = ["sensitive", "example"].join("-")
  await withRedactedSecrets([secret], async () => {
    const call = normalizeToolActivity({ toolCallId: "shell", kind: "execute", rawInput: { command: `echo ${secret}`, env: { private: "not shown" } } })
    const output = normalizeToolActivity({ toolCallId: "shell", content: [
      { type: "content", content: { type: "text", text: "```console\n\u001b[31mready\u001b[0m\r\n" + secret + "\n```" } },
    ] }, call)
    const final = normalizeToolActivity({ toolCallId: "shell", status: "completed" }, output)
    assert.deepEqual(final, { kind: "execute", command: "echo [REDACTED]", output: "ready\n[REDACTED]" })
    const event = RunnerStreamEventSchema.parse({ type: "tool_result", callId: "shell", output: "", details: final })
    assert.equal(event.type, "tool_result")
    assert.deepEqual(event.details, final)
  })
})

test("bounds UTF-8 bytes and limits diffs while retaining the latest preview per path", () => {
  const large = "😀".repeat(5000)
  const shell = normalizeToolActivity({ toolCallId: "shell", kind: "execute", rawInput: { command: large }, rawOutput: { stdout: large, stderr: "end" } })
  for (const [value, limit] of [[shell.command!, TOOL_ACTIVITY_LIMITS.command], [shell.output!, TOOL_ACTIVITY_LIMITS.output]] as const) {
    assert.ok(Buffer.byteLength(value) <= limit)
    assert.match(value, /… truncated\]$/)
    assert.equal(value, Buffer.from(value).toString())
  }
  const initial = normalizeToolActivity({ toolCallId: "edit", kind: "edit", content: [
    { type: "diff", path: "greeting.js", oldText: null, newText: "draft" },
  ] })
  const final = normalizeToolActivity({ toolCallId: "edit", content: [
    { type: "diff", path: "greeting.js", oldText: "before", newText: "after" },
    ...Array.from({ length: 10 }, (_, index) => ({ type: "diff" as const, path: `file-${index}.js`, newText: large })),
  ] }, initial)
  assert.deepEqual(final.edits?.[0], { path: "greeting.js", oldText: "before", newText: "after" })
  assert.equal(final.edits?.length, TOOL_ACTIVITY_LIMITS.edits)
  assert.equal(final.editsTruncated, true)
  assert.ok(Buffer.byteLength(final.edits![1].newText) <= TOOL_ACTIVITY_LIMITS.editText)
  assert.match(final.edits![1].newText, /… truncated\]$/)
})

test("ignores malformed, unsupported and arbitrary raw payloads", () => {
  const malformed = { toolCallId: "test", kind: "execute", rawInput: { command: ["ls"] },
    rawOutput: { internal: "not shown" }, content: [null, { type: "content" }, { type: "diff", path: "bad" }] }
  assert.deepEqual(normalizeToolActivity(malformed as ToolCallUpdate), { kind: "execute" })
  assert.deepEqual(normalizeToolActivity({ toolCallId: "test", kind: "read", rawOutput: "private file" }), {})
})
