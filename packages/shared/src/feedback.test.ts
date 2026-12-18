import assert from "node:assert/strict"
import { test } from "node:test"
import { feedbackCommand, renderAtifTrajectory, stripFeedbackQuotes } from "./feedback.js"
import type { SessionEvent } from "./sessions.js"

const session = { id: "sess-1", title: "Fix the flaky test", harnessId: "claude-code", modelId: "anthropic/claude-fable-5" }
const feedback = { expectations: "It should have fixed the test", reporter: "U7", surface: "slack" as const, reportedAt: "2026-12-16T00:10:00.000Z" }

let seq = 0
function event(kind: SessionEvent["kind"], payload: Record<string, unknown>): SessionEvent {
  seq += 1
  return { id: `evt-${seq}`, sessionId: session.id, runId: "run-1", seq, kind, payload, createdAt: `2026-12-16T00:00:0${Math.min(seq, 9)}.000Z` }
}

test("renders a session's events as an ATIF v1.8 trajectory", () => {
  seq = 0
  const events = [
    event("user_message", { text: "Fix the flaky test" }),
    event("thought_delta", { text: "Looking at the test…" }),
    event("tool_call", { callId: "c1", name: "Bash", input: { command: "pytest" } }),
    event("tool_result", { callId: "c1", output: "1 failed", isError: true }),
    event("assistant_delta", { text: "ignored stream chunk" }),
    event("assistant_message", { text: "Done.", usage: { input_tokens: 120, output_tokens: 30, cache_read_input_tokens: 100 } }),
    event("user_message", { text: "It still fails" }),
    event("error", { message: "Interrupted by server restart", status: "failed" }),
  ]
  const trajectory = renderAtifTrajectory(session, events, feedback)

  assert.equal(trajectory.schema_version, "ATIF-v1.8")
  assert.equal(trajectory.session_id, "sess-1")
  assert.deepEqual(trajectory.agent, { name: "moyai", version: "claude-code", model_name: "anthropic/claude-fable-5" })
  assert.deepEqual(trajectory.steps.map(step => [step.step_id, step.source]), [[1, "user"], [2, "agent"], [3, "user"], [4, "agent"]])

  const [ask, turn, followUp, failure] = trajectory.steps
  assert.equal(ask.message, "Fix the flaky test")
  assert.equal(turn.message, "Done.")
  assert.equal(turn.reasoning_content, "Looking at the test…")
  assert.deepEqual(turn.tool_calls, [{ tool_call_id: "c1", function_name: "Bash", arguments: { command: "pytest" } }])
  assert.deepEqual(turn.observation, { results: [{ source_call_id: "c1", content: "1 failed", extra: { is_error: true } }] })
  assert.deepEqual(turn.metrics, {
    prompt_tokens: 120, completion_tokens: 30, cached_tokens: 100,
    extra: { usage: { input_tokens: 120, output_tokens: 30, cache_read_input_tokens: 100 } },
  })
  assert.equal(followUp.message, "It still fails")
  assert.deepEqual(failure.extra, { error: "Interrupted by server restart", status: "failed" })

  assert.deepEqual(trajectory.final_metrics, { total_prompt_tokens: 120, total_completion_tokens: 30 })
  const extra = trajectory.extra?.moyai as { session_title: string; feedback: Record<string, string> }
  assert.equal(extra.session_title, "Fix the flaky test")
  assert.deepEqual(extra.feedback, {
    expectations: "It should have fixed the test", reporter: "U7", surface: "slack", reported_at: "2026-12-16T00:10:00.000Z",
  })
})

test("a session with no events still renders a valid empty trajectory", () => {
  const trajectory = renderAtifTrajectory(session, [], feedback)
  assert.deepEqual(trajectory.steps, [])
  assert.equal(trajectory.final_metrics, undefined)
})

test("tool results without a matching call still land on an agent step", () => {
  seq = 0
  const trajectory = renderAtifTrajectory(session, [event("tool_result", { callId: "c9", output: "late" })], feedback)
  assert.equal(trajectory.steps.length, 1)
  assert.deepEqual(trajectory.steps[0].observation, { results: [{ source_call_id: "c9", content: "late" }] })
})

test("stripFeedbackQuotes removes one layer of matching quotes", () => {
  assert.equal(stripFeedbackQuotes('"it should pass"'), "it should pass")
  assert.equal(stripFeedbackQuotes("“it should pass”"), "it should pass")
  assert.equal(stripFeedbackQuotes("it should pass"), "it should pass")
  assert.equal(stripFeedbackQuotes('say "hi" first'), 'say "hi" first')
  assert.equal(stripFeedbackQuotes('  padded  '), "padded")
})

test("runner tool updates retain the command and final output under one call", () => {
  const { steps } = renderAtifTrajectory(session, [
    event("tool_call", { callId: "c", name: "shell", input: {}, details: { command: "pytest" } }),
    event("tool_call", { callId: "c", name: "shell", input: {}, details: { output: "starting" } }),
    event("tool_result", { callId: "c", output: "", details: { output: "done", exitCode: 0 } }),
  ], feedback)
  assert.equal(steps[0].tool_calls?.length, 1)
  assert.equal(steps[0].tool_calls?.[0].arguments.command, "pytest")
  assert.equal(steps[0].observation?.results[0].content, "done")
  assert.equal(steps[0].observation?.results[0].extra?.exitCode, 0)
})

test("partial answers survive snapshots and errors without duplicating final text", () => {
  const stream = [
    event("assistant_delta", { text: "Checking" }),
    event("assistant_segment", { text: "Checking" }),
    event("assistant_delta", { text: "Al" }),
    event("assistant_delta", { text: "most" }),
  ]
  const render = (...tail: SessionEvent[]) => renderAtifTrajectory(session, [...stream, ...tail], feedback).steps
  assert.equal(render()[0].message, "Checking\n\nAlmost")
  assert.equal(render(event("error", { message: "Interrupted" }))[0].message, "Checking\n\nAlmost")
  assert.deepEqual(render(event("assistant_message", { text: "Done" })).map(step => step.message), ["Done"])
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
