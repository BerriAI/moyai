import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { it } from "node:test"
import { SessionSchema } from "@moyai/shared"
import pg from "pg"
import { MemoryStore, PostgresStore } from "./store.js"

const databaseUrl = process.env.MOYAI_TEST_DATABASE_URL
for (const backend of ["memory", "postgres"]) {
  it(`${backend} projects only the latest authored input into the owner's sidebar`, {
    skip: backend === "postgres" && !databaseUrl,
  }, async t => {
    const store = backend === "memory" ? new MemoryStore() : new PostgresStore(new pg.Pool({ connectionString: databaseUrl }))
    const id = randomUUID(), userId = randomUUID()
    const now = new Date().toISOString()
    await store.init()
    t.after(async () => {
      try { await store.deleteSession(id) } finally { await store.close() }
    })
    await store.createSession(SessionSchema.parse({
      id, userId, title: "Test", harnessId: "test", modelId: "test", blueprintId: "test",
      lastActiveAt: now, createdAt: now, updatedAt: now,
    }))
    const preview = async () => (await store.listSessions(userId, { sidebar: true }))[0].lastUserMessage
    assert.equal(await preview(), undefined)
    const input = await store.appendEvent(id, null, "user_message", {
      text: "Check\n  the layout", source: { kind: "slack", ts: "12.34" },
    }, { userAuthored: true })
    const message = await preview()
    assert.equal(message?.text, "Check the layout")
    assert.equal(Date.parse(message!.at), Date.parse(input.createdAt))
    assert.deepEqual(Object.keys(message!).sort(), ["at", "text"])
    assert.equal((await store.getSession(id))?.lastUserMessage, undefined)
    assert.equal((await store.listSessions(userId))[0].lastUserMessage, undefined)
    assert.deepEqual(await store.listSessions(randomUUID(), { sidebar: true }), [])

    await store.appendEvent(id, null, "assistant_message", { text: "Done" })
    await store.appendEvent(id, null, "user_message", { userId, text: "Review wake" })
    await store.appendEvent(id, null, "user_message", { automatic: true, text: "Auto" })
    await store.clearSlackPreview(id, "12.35")
    await store.updateSession(id, { status: "paused" })
    assert.deepEqual(await preview(), message)

    await store.clearSlackPreview(id, "12.34")
    assert.deepEqual(await preview(), { at: message!.at, text: "" })
    const prefix = "a".repeat(95)
    await store.appendEvent(id, null, "user_message", { text: prefix + "\u{1F600} extra" }, { userAuthored: true })
    assert.equal((await preview())?.text, prefix)
  })

  it(`${backend} keeps what the agent needs through its own wakes and clears it when the user writes`, {
    skip: backend === "postgres" && !databaseUrl,
  }, async t => {
    const store = backend === "memory" ? new MemoryStore() : new PostgresStore(new pg.Pool({ connectionString: databaseUrl }))
    const id = randomUUID(), userId = randomUUID()
    const now = new Date().toISOString()
    await store.init()
    t.after(async () => {
      try { await store.deleteSession(id) } finally { await store.close() }
    })
    await store.createSession(SessionSchema.parse({
      id, userId, title: "Test", harnessId: "test", modelId: "test", blueprintId: "test",
      lastActiveAt: now, createdAt: now, updatedAt: now,
    }))
    const needsYou = async () => (await store.listSessions(userId, { sidebar: true }))[0].needsYou ?? null
    const nextSteps = async () => (await store.listSessions(userId, { sidebar: true }))[0].nextSteps ?? null
    const result = async () => (await store.listSessions(userId, { sidebar: true }))[0].result ?? null
    await store.updateSession(id, { needsYou: "Pick a region", nextSteps: ["Write the docs"], result: { summary: "Region picker" } })
    await store.appendEvent(id, null, "user_message", { automatic: true, text: "CI finished" })
    await store.appendEvent(id, null, "assistant_message", { text: "Still waiting" })
    assert.equal(await needsYou(), "Pick a region")
    assert.deepEqual(await nextSteps(), ["Write the docs"])
    assert.deepEqual(await result(), { summary: "Region picker" })
    await store.appendEvent(id, null, "user_message", { text: "us-east" }, { userAuthored: true })
    assert.equal(await needsYou(), null)
    assert.equal(await nextSteps(), null)
    assert.equal(await result(), null)
  })
}
