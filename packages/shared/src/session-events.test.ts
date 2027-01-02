// Characterization tests written before the core/durable refactor (#2114).
// They pin the session event contract as clients see it today. They go through the
// package entry point, so moving the schemas to another file or package keeps them green.
import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { SessionEventKindSchema, SessionEventSchema, type SessionEventKind } from "./index.js"

// Written out by hand on purpose: persisted rows and connected clients already use these
// names, so removing or renaming one must turn this file red. Adding a kind means adding it here.
const KINDS = [
  "user_message",
  "conversation_changed",
  "task_started",
  "task_result",
  "assistant_delta",
  "assistant_segment",
  "thought_delta",
  "plan",
  "assistant_message",
  "talk_turn",
  "tool_call",
  "tool_result",
  "generated_image",
  "artifact_published",
  "shared_file",
  "media_cheered",
  "preview_published",
  "gateway_artifact",
  "skill_loaded",
  "approval_request",
  "approval_decision",
  "approval_expired",
  "sandbox_allocated",
  "sandbox_checkpointed",
  "sandbox_checkpoint_failed",
  "sandbox_released",
  "sandbox_resumed",
  "harness_switched",
  "status",
  "error",
] as const satisfies readonly SessionEventKind[]

function event(overrides: Record<string, unknown> = {}) {
  return {
    id: "evt-1",
    sessionId: "session-1",
    runId: "run-1",
    seq: 1,
    kind: "user_message",
    payload: { text: "hello" },
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  }
}

describe("session event kinds", () => {
  it("keeps exactly today's event kinds, in the same order", () => {
    assert.deepEqual(SessionEventKindSchema.options, KINDS)
  })

  for (const kind of KINDS) {
    it(`accepts a stored "${kind}" event and returns it unchanged`, () => {
      const stored = event({ kind, payload: { text: kind, nested: { list: [1, "two", null] } } })
      assert.deepEqual(SessionEventSchema.parse(stored), stored)
    })
  }

  it("rejects an event kind that is not in the list", () => {
    for (const kind of ["", "USER_MESSAGE", "user-message", "unknown", 1, null, undefined]) {
      assert.equal(SessionEventKindSchema.safeParse(kind).success, false, String(kind))
      assert.equal(SessionEventSchema.safeParse(event({ kind })).success, false, String(kind))
    }
  })

  // Plugins are planned to add their own namespaced kinds. Today there is no such thing, so a
  // namespaced kind is rejected like any other unknown kind. Opening the schema up is a contract
  // change for every client that switches on `kind`: update this test in the ticket that does it.
  it("rejects a namespaced plugin kind until namespaced kinds are added on purpose", () => {
    for (const kind of ["plugin:my_event", "acme.deploy_started", "acme/deploy_started", "x-acme-status"]) {
      assert.equal(SessionEventSchema.safeParse(event({ kind })).success, false, kind)
    }
  })
})

describe("session event envelope", () => {
  it("accepts a session-level event without a run and reads a missing run as null", () => {
    assert.equal(SessionEventSchema.parse(event({ runId: null })).runId, null)
    const { runId: _runId, ...withoutRun } = event()
    assert.equal(SessionEventSchema.parse(withoutRun).runId, null)
  })

  it("accepts only whole sequence numbers from 1 upwards", () => {
    for (const seq of [1, 2, 2_147_483_647]) {
      assert.equal(SessionEventSchema.parse(event({ seq })).seq, seq)
    }
    for (const seq of [0, -1, 1.5, "1", null, undefined, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.equal(SessionEventSchema.safeParse(event({ seq })).success, false, String(seq))
    }
  })

  it("keeps any JSON object payload as it is, including an empty one", () => {
    for (const payload of [{}, { text: "" }, { a: { b: [{ c: true }] }, n: 0, nothing: null }]) {
      assert.deepEqual(SessionEventSchema.parse(event({ payload })).payload, payload)
    }
  })

  it("rejects a payload that is not an object", () => {
    for (const payload of ["text", 1, null, undefined, true]) {
      assert.equal(SessionEventSchema.safeParse(event({ payload })).success, false, String(payload))
    }
  })

  it("requires the id, session, sequence number, kind, payload and creation time", () => {
    for (const field of ["id", "sessionId", "seq", "kind", "payload", "createdAt"]) {
      const { [field]: _removed, ...rest } = event() as Record<string, unknown>
      assert.equal(SessionEventSchema.safeParse(rest).success, false, field)
    }
  })

  it("drops fields it does not know about instead of failing", () => {
    const parsed = SessionEventSchema.parse(event({ extra: "ignored" }))
    assert.equal("extra" in parsed, false)
    assert.deepEqual(parsed, event())
  })

  it("survives a JSON round trip, which is how the stream carries it", () => {
    const original = SessionEventSchema.parse(event({ kind: "tool_result", payload: { output: "line\n\"quoted\" ✓" } }))
    assert.deepEqual(SessionEventSchema.parse(JSON.parse(JSON.stringify(original))), original)
  })
})
