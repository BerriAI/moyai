import assert from "node:assert/strict"
import test from "node:test"
import { eventSlot, registerEvent, transcriptEvent, type EventSlot } from "../src/components/transcriptEvent"
import type { TranscriptRow } from "../src/components/transcriptRows"

test("the newest renderer that matches a row draws it, and removing it gives the row back", () => {
  const byline: TranscriptRow = { kind: "byline", id: "a" }
  type Byline = Extract<TranscriptRow, { kind: "byline" }>
  const any = (row: TranscriptRow): row is TranscriptRow => true
  const isByline = (row: TranscriptRow): row is Byline => row.kind === "byline"
  const entry = <Row extends TranscriptRow>(id: string, match: EventSlot<Row>["match"]): EventSlot<Row> => ({ id, match, component: () => null })
  assert.equal(eventSlot(byline), undefined)
  registerEvent(entry("any", any))
  registerEvent(entry("byline", isByline))
  assert.equal(eventSlot(byline)?.id, "byline")
  assert.equal(eventSlot({ kind: "heading", id: "b", at: "", newDay: false, prompt: false, scheduled: false })?.id, "any")
  const remove = registerEvent(entry("plugin", isByline))
  assert.equal(eventSlot(byline)?.id, "plugin")
  remove()
  assert.equal(eventSlot(byline)?.id, "byline")
  assert.deepEqual(transcriptEvent.list().map(slot => slot.id), ["any", "byline"])
})
