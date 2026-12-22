import assert from "node:assert/strict"
import test from "node:test"
import type { SessionEvent } from "@moyai/shared"
import { sessionImages } from "../src/components/SessionImages"
import { sessionTimeline } from "../src/components/sessionTimeline"

let seq = 0
const event = (kind: SessionEvent["kind"], payload: SessionEvent["payload"]): SessionEvent =>
  ({ id: `e${++seq}`, seq, sessionId: "s1", runId: "run", createdAt: "2026-01-01T00:00:00Z", kind, payload })
const read = (path: string, isError = false) => {
  const callId = `call-${seq}`
  return [event("tool_call", { callId, name: "Read", details: { path } }), event("tool_result", { callId, isError })]
}

test("collects images the agent opened, once each at the newest read", () => {
  const items = sessionTimeline([
    ...read("/workspace/render/f1.png"), ...read("/workspace/render/a b%.png"),
    event("assistant_segment", { text: "Too bright. Fixing." }),
    ...read("/workspace/render/f1.png"),
    ...read("/workspace/src/app.ts"), ...read("/workspace/missing.png", true), ...read("/tmp/outside.png"),
    ...read("/workspace/attachment-146bbc7c-68af-4210-8438-f18cd404b783.png"),
  ])
  const images = sessionImages("s1", items, true)
  assert.deepEqual(images.map(image => image.name), ["a b%.png", "f1.png"])
  assert.equal(new URL(images[0].src, "http://x").searchParams.get("file"), "render/a b%.png")
  const activities = items.filter(item => item.kind === "activity")
  assert.deepEqual(images.map(image => image.itemId), activities.map(item => item.id))
  assert.deepEqual(sessionImages("s1", items, false), [])
})
