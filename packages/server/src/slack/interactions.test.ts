import assert from "node:assert/strict"
import { test } from "node:test"
import { MemoryStore } from "../db/store.js"
import { SecretBox } from "../workspace/messages.js"
import { SlackInteractions } from "./interactions.js"

test("interaction recovery does not wait for another thread's slow click", async () => {
  let release!: () => void
  const blocked = new Promise<void>(resolve => { release = resolve })
  let ready!: () => void
  const otherApplied = new Promise<void>(resolve => { ready = resolve })
  const queue = new SlackInteractions(new MemoryStore(), new SecretBox("test interaction queue"), new AbortController().signal,
    async (_installation, click) => {
      if (click.threadTs === "1.0") await blocked
      else ready()
      return undefined
    })
  for (const ts of ["1.0", "2.0"]) {
    await queue.receive("installation", {
      teamId: "T1", userId: "U1", channel: "C1", threadTs: ts, deliveryKey: ts, kind: "agent", harnessId: "codex",
    })
  }
  const recovery = queue.recover()
  try {
    assert.equal(await Promise.race([otherApplied.then(() => true), new Promise(resolve => setImmediate(() => resolve(false)))]), true)
  } finally {
    release()
    await recovery
  }
})
