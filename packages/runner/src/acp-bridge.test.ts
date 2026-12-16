import assert from "node:assert/strict"
import { test } from "node:test"
import type { ToolCallUpdate } from "@agentclientprotocol/sdk/unstable"
import { RunnerStreamEventSchema, TOOL_ACTIVITY_LIMITS } from "@moyai/shared"
import { normalizeToolActivity, ToolActivityOutput } from "./acp-bridge.js"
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

test("infers shell activity from an omitted kind without exposing other tool output", () => {
  const call = normalizeToolActivity({ toolCallId: "shell", rawInput: { cmd: "cat missing.txt" } })
  const result = normalizeToolActivity({ toolCallId: "shell", status: "failed",
    rawOutput: { stderr: "No such file", exitCode: 1 } }, call)
  assert.deepEqual(result, { kind: "execute", command: "cat missing.txt", stderr: "No such file", exitCode: 1 })
  const content = [{ type: "content" as const, content: { type: "text" as const, text: "```console\nready\n```" } }]
  assert.deepEqual(normalizeToolActivity({ toolCallId: "shell", content }), { kind: "execute", output: "ready" })
  const terminal = new ToolActivityOutput()
  const _meta = { terminal_output_delta: { terminal_id: "shell", data: "ready" } }
  assert.deepEqual(normalizeToolActivity({ toolCallId: "shell", status: "completed", _meta }, undefined, terminal),
    { kind: "execute", output: "ready" })
  assert.deepEqual(normalizeToolActivity({ toolCallId: "other", status: "completed", _meta }, undefined, new ToolActivityOutput()), {})
  assert.deepEqual(normalizeToolActivity({ toolCallId: "read", kind: "read", content, rawInput: { cmd: "private" } }), {})
})

test("redacts joined ACP content blocks before emitting a bounded preview", async () => {
  const secret = ["sensitive", "content", "fragment"].join("-").repeat(3)
  const first = secret.slice(0, 32)
  const second = secret.slice(first.length)
  const limit = TOOL_ACTIVITY_LIMITS.output
  const text = (value: string) => ({ type: "content" as const, content: { type: "text" as const, text: value } })
  await withRedactedSecrets([secret], async () => {
    const output = (prefix: string) => normalizeToolActivity({ toolCallId: "shell", kind: "execute",
      content: [text(prefix + first), text(second)] }).output!
    assert.equal(output("ready\r"), "ready\n[REDACTED]")
    const bounded = output("a".repeat(limit - first.length - 1))
    assert.match(bounded, /\[REDACTED\]\n\[… truncated\]$/)
    assert.ok(Buffer.byteLength(bounded) <= limit)
  })
})

test("preserves a bounded, sanitized read location when ACP omits the command", async () => {
  const secret = ["private", "path", "component"].join("-")
  await withRedactedSecrets([secret], async () => {
    const terminal = new ToolActivityOutput()
    const read = normalizeToolActivity({
      toolCallId: "read", kind: "read", locations: [{ path: `\u001b[31m/workspace/${secret}/missing.txt\u001b[0m` }],
      rawInput: { path: "/unused.txt", private: "not shown" },
    }, undefined, terminal)
    const failed = normalizeToolActivity({
      toolCallId: "read", status: "failed", rawOutput: { exit_code: 1 },
      _meta: { terminal_output_delta: { terminal_id: "read", data: "No such file" } },
    }, read, terminal)
    const event = RunnerStreamEventSchema.parse({ type: "tool_result", callId: "read", output: "", isError: true, details: failed })
    assert.equal(event.type, "tool_result")
    assert.deepEqual(event.details, { kind: "execute", path: "/workspace/[REDACTED]/missing.txt", exitCode: 1, output: "No such file" })
    const inputPath = normalizeToolActivity({ toolCallId: "read", kind: "read", rawInput: { path: "😀".repeat(500) } }).path!
    assert.ok(Buffer.byteLength(inputPath) <= TOOL_ACTIVITY_LIMITS.path)
    assert.match(inputPath, /… truncated\]$/)
    assert.deepEqual(normalizeToolActivity({ toolCallId: "read", kind: "read", rawInput: { path: 123 } }), {})
    assert.deepEqual(normalizeToolActivity({
      toolCallId: "shell", kind: "execute", locations: [{ path: "file.txt" }], rawInput: { command: "cat file.txt" },
    }), { kind: "execute", command: "cat file.txt" })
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

test("normalizes Codex terminal output deltas without exposing unrelated metadata or split secrets", async () => {
  const secret = ["sensitive", "example"].join("-")
  const terminal = new ToolActivityOutput()
  await withRedactedSecrets([secret], async () => {
    const call = normalizeToolActivity({
      toolCallId: "shell", kind: "execute", rawInput: { command: "printf ready" },
    }, undefined, terminal)
    const first = normalizeToolActivity({ toolCallId: "shell", _meta: {
      terminal_output_delta: { terminal_id: "shell", data: "ready\r\n" + secret.slice(0, 8) },
    } }, call, terminal)
    assert.equal(first.output, undefined)
    const result = normalizeToolActivity({ toolCallId: "shell", status: "completed", _meta: {
      terminal_output_delta: { terminal_id: "shell", data: secret.slice(8) },
      terminal_input: { terminal_id: "shell", data: "private input" },
    } }, first, terminal)
    assert.deepEqual(result, { kind: "execute", command: "printf ready", output: "ready\n[REDACTED]" })
    const unmatched = normalizeToolActivity({ toolCallId: "shell", status: "completed", _meta: {
      terminal_output_delta: { terminal_id: "other", data: "wrong tool" },
    } }, call, new ToolActivityOutput())
    assert.equal(unmatched.output, undefined)
  })
})

test("bounds terminal deltas and redacts a secret cut off at the buffer boundary", async () => {
  const secret = ["sensitive", "missing", "long", "suffix"].join("-").repeat(3)
  const limit = TOOL_ACTIVITY_LIMITS.output
  const terminal = new ToolActivityOutput()
  await withRedactedSecrets([secret], async () => {
    const call = normalizeToolActivity({ toolCallId: "shell", kind: "execute" }, undefined, terminal)
    const result = normalizeToolActivity({ toolCallId: "shell", status: "completed", _meta: {
      terminal_output_delta: { terminal_id: "shell", data: "a".repeat(limit - 32) + secret },
    } }, call, terminal)
    assert.match(result.output!, /\[REDACTED\]\n\[… truncated\]$/)
    assert.ok(Buffer.byteLength(result.output!) <= limit)
  })
})

test("retains shell diagnostics when later ACP updates change the tool kind", () => {
  const terminal = new ToolActivityOutput()
  const call = normalizeToolActivity({ toolCallId: "shell", kind: "execute" }, undefined, terminal)
  const progress = normalizeToolActivity({
    toolCallId: "shell", kind: "other", rawInput: { command: "cat missing.txt" },
    _meta: { terminal_output_delta: { terminal_id: "shell", data: "cat: " } },
  }, call, terminal)
  const result = normalizeToolActivity({
    toolCallId: "shell", kind: "read", status: "failed", locations: [{ path: "missing.txt" }],
    rawOutput: { stderr: "No such file", exit_code: 1 },
    _meta: { terminal_output_delta: { terminal_id: "shell", data: "missing.txt" } },
  }, progress, terminal)
  assert.deepEqual(result, {
    kind: "execute", command: "cat missing.txt", output: "cat: missing.txt", stderr: "No such file", exitCode: 1,
  })
  assert.equal(normalizeToolActivity({ toolCallId: "shell", kind: "edit" }, result).kind, "execute")
})

test("preserves command, exit code and bounded error output for failed shell calls", async () => {
  const terminal = new ToolActivityOutput()
  const call = normalizeToolActivity({ toolCallId: "shell", kind: "execute", rawInput: { command: "cat missing.txt" } })
  const result = normalizeToolActivity({ toolCallId: "shell", status: "failed", rawOutput: { exit_code: 1 },
    _meta: { terminal_output_delta: { terminal_id: "shell", data: "cat: missing.txt: No such file or directory\n" } },
  }, call, terminal)
  assert.deepEqual(result, { kind: "execute", command: "cat missing.txt", exitCode: 1,
    output: "cat: missing.txt: No such file or directory\n" })
  const event = RunnerStreamEventSchema.parse({ type: "tool_result", callId: "shell", output: "", details: result, isError: true })
  assert.equal(event.type, "tool_result")
  assert.deepEqual(event.details, result)

  const secret = ["private", "example"].join("-")
  await withRedactedSecrets([secret], async () => {
    const split = normalizeToolActivity({ toolCallId: "shell", status: "failed",
      _meta: { terminal_exit: { terminal_id: "shell", exit_code: 2 } },
      rawOutput: { stdout: "partial result", stderr: `\u001b[31m${secret}${"😀".repeat(5000)}` },
    }, call)
    assert.equal(split.exitCode, 2)
    assert.equal(split.output, "partial result")
    assert.match(split.stderr!, /^\[REDACTED\]/)
    assert.doesNotMatch(split.stderr!, /\u001b|private-example/)
    assert.ok(Buffer.byteLength(split.stderr!) <= TOOL_ACTIVITY_LIMITS.output)
  })
  assert.equal(normalizeToolActivity({ toolCallId: "shell", status: "failed",
    _meta: { terminal_exit: { terminal_id: "other", exit_code: 9 } }, rawOutput: { exit_code: "1" },
  }, call).exitCode, undefined)
})

test("ignores malformed, unsupported and arbitrary raw payloads", () => {
  const malformed = { toolCallId: "test", kind: "execute", rawInput: { command: ["ls"] },
    rawOutput: { internal: "not shown" }, content: [null, { type: "content" }, { type: "diff", path: "bad" }] }
  assert.deepEqual(normalizeToolActivity(malformed as ToolCallUpdate), { kind: "execute" })
  assert.deepEqual(normalizeToolActivity({ toolCallId: "test", kind: "read", rawOutput: "private file" }), {})
})
