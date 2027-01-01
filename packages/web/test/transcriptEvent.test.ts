import assert from "node:assert/strict"
import test from "node:test"
import { eventSlot, transcriptEvent, type EventSlot } from "../src/components/transcriptEvent"
import type { TranscriptRow } from "../src/components/transcriptRows"

test("the newest renderer that matches a row draws it, and removing it gives the row back", () => {
  const byline: TranscriptRow = { kind: "byline", id: "a" }
  const any = (row: TranscriptRow): row is TranscriptRow => true
  const isByline = (row: TranscriptRow): row is TranscriptRow => row.kind === "byline"
  const entry = (id: string, match: EventSlot["match"]): EventSlot => ({ id, match, component: () => null })
  assert.equal(eventSlot(byline), undefined)
  transcriptEvent.register(entry("any", any))
  transcriptEvent.register(entry("byline", isByline))
  assert.equal(eventSlot(byline)?.id, "byline")
  assert.equal(eventSlot({ kind: "heading", id: "b", at: "", newDay: false, prompt: false, scheduled: false })?.id, "any")
  const remove = transcriptEvent.register(entry("plugin", isByline))
  assert.equal(eventSlot(byline)?.id, "plugin")
  remove()
  assert.equal(eventSlot(byline)?.id, "byline")
})
