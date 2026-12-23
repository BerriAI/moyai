import assert from "node:assert/strict"
import { describe, it } from "node:test"
import type { SessionEvent, SessionEventKind } from "@moyai/shared"
import { workspaceOutput } from "./output.js"

let seq = 0
function event(kind: SessionEventKind, payload: Record<string, unknown>): SessionEvent {
  seq += 1
  return { id: `e${seq}`, sessionId: "s1", runId: "r1", seq, kind, payload, createdAt: new Date(0).toISOString() }
}

describe("workspaceOutput", () => {
  it("keeps a progress update non-final when the turn ends on a blank reply and deltas are not stored", () => {
    // With personal secrets, assistant_delta events are never stored. The
    // invisible-only final segment is dropped by the runner, so only the
    // blankFinal mark on completion says a new (blank) reply began.
    const events = [
      event("tool_call", { callId: "c1", name: "read_thread" }),
      event("assistant_segment", { text: "I'll check the thread first." }),
      event("assistant_message", { text: "I'll check the thread first.", blankFinal: true }),
    ]
    assert.deepEqual(workspaceOutput(events, false).map(({ text, final }) => ({ text, final })), [
      { text: "I'll check the thread first.", final: false },
    ])
  })

  it("still accepts the last segment as the answer when completion does not mark a blank reply", () => {
    const events = [
      event("assistant_segment", { text: "Done: the fix is pushed." }),
      event("assistant_message", { text: "Done: the fix is pushed." }),
    ]
    assert.deepEqual(workspaceOutput(events, false).map(({ text, final }) => ({ text, final })), [
      { text: "Done: the fix is pushed.", final: true },
    ])
  })

  it("marks no completion-only segment final after a blank reply", () => {
    const events = [
      event("assistant_message", { text: "Progress note.", segments: ["Progress note.", "Second note."], blankFinal: true }),
    ]
    assert.deepEqual(workspaceOutput(events, false).map(({ final }) => final), [false, false])
  })
})
