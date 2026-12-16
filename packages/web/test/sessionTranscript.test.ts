import assert from "node:assert/strict"
import test from "node:test"
import type { SessionEvent } from "@moyai/shared"
import { appendSessionEvent, SessionTranscriptCache, transcriptCursor } from "../src/sessionTranscript"

function event(seq: number): SessionEvent {
  return {
    id: `event-${seq}`, seq, sessionId: "session", runId: "run", kind: "assistant_delta",
    payload: { text: `chunk-${seq}` }, createdAt: new Date(0).toISOString(),
  }
}

test("reopening a session resumes its transcript at the last received sequence", () => {
  const cache = new SessionTranscriptCache()
  cache.remember("first", [event(1), event(2)])
  cache.remember("second", [event(1)])
  const remembered = cache.take("first")!
  assert.equal(transcriptCursor(remembered), 2)
  const replayed = [event(2), event(3), event(3), event(4)]
  assert.deepEqual(replayed.map(e => appendSessionEvent(remembered, e)), [false, true, false, true])
  assert.deepEqual(remembered.map(e => e.seq), [1, 2, 3, 4])
  assert.equal(transcriptCursor(cache.take("second")!), 1)
  assert.equal(transcriptCursor(cache.take("unknown") ?? []), 0)
})

test("inactive transcripts are bounded without keeping a partial history", () => {
  const cache = new SessionTranscriptCache()
  cache.remember("oldest", [event(1)])
  cache.remember("previous", [event(1)])
  cache.remember("recent", [event(1)])
  assert.equal(cache.take("oldest"), undefined)
  assert.deepEqual(cache.take("previous"), [event(1)])
  cache.remember("oversized", [event(1), { ...event(2), payload: { text: "x".repeat(1_000_000) } }])
  assert.equal(cache.take("oversized"), undefined)
  assert.deepEqual(cache.take("recent"), [event(1)])
})
