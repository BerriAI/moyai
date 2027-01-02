import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { it } from "node:test"
import { RunSchema, SessionSchema } from "@moyai/shared"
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
    await store.updateSession(id, { needsYou: "Pick a region", nextSteps: ["Write the docs"] })
    await store.appendEvent(id, null, "user_message", { automatic: true, text: "CI finished" })
    await store.appendEvent(id, null, "assistant_message", { text: "Still waiting" })
    assert.equal(await needsYou(), "Pick a region")
    assert.deepEqual(await nextSteps(), ["Write the docs"])
    await store.appendEvent(id, null, "user_message", { text: "us-east" }, { userAuthored: true })
    assert.equal(await needsYou(), null)
    assert.equal(await nextSteps(), null)
  })

  it(`${backend} keeps the latest tool call as what the sidebar says the agent is doing`, {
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
    let notified = 0
    const unsubscribe = store.subscribeSessions(userId, () => { notified += 1 })
    t.after(unsubscribe)
    // Postgres delivers its notifications later and on another connection, so the count is checked in memory.
    const told = (times: number, why?: string) => { if (backend === "memory") assert.equal(notified, times, why) }
    const activity = async () => (await store.listSessions(userId, { sidebar: true }))[0].activity ?? null
    notified = 0
    assert.equal(await activity(), null)

    // The label never carries the command, only what kind of step it is.
    await store.appendEvent(id, null, "tool_call", { callId: "1", name: "Run npm test -- --secret", details: { kind: "execute", command: "npm test -- --secret" } })
    assert.equal(await activity(), "Run command")
    told(1)
    await store.appendEvent(id, null, "tool_result", { callId: "1", output: "ok" })
    await store.appendEvent(id, null, "tool_call", { callId: "2", name: "Bash", details: { kind: "execute", command: "ls" } })
    assert.equal(await activity(), "Run command")
    told(1, "a repeat of the same step does not reload the session list")
    await store.appendEvent(id, null, "tool_call", { callId: "3", name: "mcp__images__generate_image" })
    assert.equal(await activity(), "Generate image")
    told(2)
    // Late output from the first command is progress, so it does not take the row back from the newer step.
    await store.appendEvent(id, null, "tool_call", { callId: "1", name: "Bash", details: { kind: "execute", command: "ls", output: "ok" } })
    assert.equal(await activity(), "Generate image")
    told(2)
    await store.appendEvent(id, null, "assistant_message", { text: "Done" })
    assert.equal(await activity(), "Generate image")

    await store.appendEvent(id, null, "user_message", { automatic: true, text: "CI finished" })
    assert.equal(await activity(), null)
    told(3)
  })
}

for (const backend of ["memory", "postgres"]) {
  it(`${backend} keeps the last picture or video a session showed for its sidebar row`, {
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
    let notified = 0
    const unsubscribe = store.subscribeSessions(userId, () => { notified += 1 })
    t.after(unsubscribe)
    const proof = async () => (await store.listSessions(userId, { sidebar: true }))[0].proof ?? null
    assert.equal(await proof(), null)
    notified = 0

    const image = `image-${randomUUID()}.png`, video = `${randomUUID()}.mp4`
    await store.appendEvent(id, null, "generated_image", { name: image })
    assert.equal(await proof(), `images/${image}`)
    if (backend === "memory") assert.equal(notified, 1)
    await store.appendEvent(id, null, "shared_file", { name: video, kind: "video", mimeType: "video/mp4", size: 1, filename: "demo.mp4" })
    assert.equal(await proof(), `media/${video}`)
    // A name that is not one the server gave out never reaches the row, and a new message keeps what was shown.
    await store.appendEvent(id, null, "shared_file", { name: "../secret.png" })
    await store.appendEvent(id, null, "user_message", { text: "Thanks" }, { userAuthored: true })
    assert.equal(await proof(), `media/${video}`)
  })
}

for (const backend of ["memory", "postgres"]) {
  it(`${backend} counts what a session made since it was last asked for its sidebar row`, {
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
    let notified = 0
    const unsubscribe = store.subscribeSessions(userId, () => { notified += 1 })
    t.after(unsubscribe)
    const made = async () => (await store.listSessions(userId, { sidebar: true }))[0].made ?? null
    const turn = async (events: Array<[Parameters<typeof store.appendEvent>[2], Record<string, unknown>]>, status: "completed" | "failed" | "interrupted" = "completed", asked: Record<string, unknown> = {}) => {
      const runId = randomUUID()
      await store.createRun(RunSchema.parse({
        id: runId, sessionId: id, operationKey: randomUUID(), status: "running", prompt: "work", harnessId: "test", modelId: "test",
        writerEpoch: 0, startedAt: new Date().toISOString(),
      }))
      await store.appendEvent(id, runId, "user_message", { text: "work", ...asked })
      for (const [kind, payload] of events) await store.appendEvent(id, runId, kind, payload)
      // Nothing is said while the turn is still working.
      const before = await made()
      notified = 0
      await store.updateRun(runId, { status, finishedAt: new Date().toISOString() })
      return before
    }
    const file = (name: string, kind: "image" | "video") =>
      ["shared_file", { name, kind, mimeType: kind === "image" ? "image/png" : "video/mp4", size: 1, filename: `demo.${kind}` }] as const
    assert.equal(await made(), null)

    const first = `${randomUUID()}.png`, clip = `${randomUUID()}.mp4`, page = randomUUID()
    assert.equal(await turn([
      ["generated_image", { name: `image-${randomUUID()}.png` }],
      [...file(first, "image")],
      // A retried send_file can write its event twice. It is still one picture.
      [...file(first, "image")],
      [...file(clip, "video")],
      ["artifact_published", { id: randomUUID(), name: "report.md", path: "out/report.md", size: 4 }],
      // The same file attached again is one file, and a republished artifact is one artifact.
      ["artifact_published", { id: randomUUID(), name: "report.md", path: "out/report.md", size: 5 }],
      ["artifact_published", { id: randomUUID(), name: "notes.md", path: "out/notes.md", size: 5 }],
      ["gateway_artifact", { artifactId: page }],
      ["gateway_artifact", { artifactId: page.toUpperCase() }],
      // A preview and a tool call are not things the row counts.
      ["preview_published", { id: "a".repeat(32) + "-" + "b".repeat(16), name: "app", port: 3000 }],
      ["tool_call", { callId: "1", name: "Bash" }],
    ]), null)
    assert.deepEqual(await made(), { pictures: 2, videos: 1, files: 2, artifacts: 1 })
    if (backend === "memory") assert.equal(notified, 1)

    // A turn that failed or was stopped is not done, so the row does not say Done for it.
    const still = `${randomUUID()}.png`
    await turn([[...file(still, "image")]], "failed")
    assert.equal(await made(), null)
    // The turn that picks the work back up counts everything made since the request, the failed turn's picture too.
    await turn([], "completed", { automatic: true })
    assert.deepEqual(await made(), { pictures: 1 })

    // A turn that woke on its own carries on the same request, so it adds to the count and never clears it.
    await turn([["assistant_message", { text: "CI passed." }]], "completed", { automatic: true })
    assert.deepEqual(await made(), { pictures: 1 })
    if (backend === "memory") assert.equal(notified, 0, "a turn that changes nothing on the row does not reload the session list")
    await turn([[...file(clip, "video")], ["user_message", { text: "Make it shorter", steered: true }]], "completed", { automatic: true })
    assert.deepEqual(await made(), { pictures: 1, videos: 1 })

    await turn([], "interrupted", { automatic: true })
    assert.equal(await made(), null)
    await turn([], "completed", { automatic: true })
    assert.deepEqual(await made(), { pictures: 1, videos: 1 })

    // A new request starts the count again: a turn that made nothing is done with an empty count, which is not "not done".
    assert.deepEqual(await turn([["assistant_message", { text: "It is 4." }]]), { pictures: 1, videos: 1 })
    assert.deepEqual(await made(), {})
    if (backend === "memory") assert.equal(notified, 1)

    // A run that ends after a newer one started leaves the newer one's count alone.
    const older = randomUUID()
    await store.createRun(RunSchema.parse({
      id: older, sessionId: id, operationKey: randomUUID(), status: "running", prompt: "work", harnessId: "test", modelId: "test",
      writerEpoch: 0, startedAt: new Date(Date.now() - 60_000).toISOString(),
    }))
    await store.updateRun(older, { status: "failed", finishedAt: new Date().toISOString() })
    assert.deepEqual(await made(), {})

    // Something shown before the request, such as a copied transcript's picture, is not part of its count.
    await store.appendEvent(id, null, "generated_image", { name: `image-${randomUUID()}.png` })
    await turn([[...file(`${randomUUID()}.mp4`, "video")]])
    assert.deepEqual(await made(), { videos: 1 })
    assert.deepEqual((await store.getSession(id))?.made, { videos: 1 })
  })
}

it("postgres clears the sidebar step and count of a run that a restart abandoned", { skip: !databaseUrl }, async t => {
  const pool = new pg.Pool({ connectionString: databaseUrl })
  const store = new PostgresStore(pool)
  const id = randomUUID(), runId = randomUUID()
  const now = new Date().toISOString()
  await store.init()
  t.after(async () => {
    try { await store.deleteSession(id) } finally { await store.close() }
  })
  await store.createSession(SessionSchema.parse({
    id, userId: randomUUID(), title: "Test", harnessId: "test", modelId: "test", blueprintId: "test", status: "running",
    lastActiveAt: now, createdAt: now, updatedAt: now,
  }))
  await store.createRun(RunSchema.parse({
    id: runId, sessionId: id, operationKey: randomUUID(), status: "running", prompt: "work", harnessId: "test", modelId: "test",
    writerEpoch: 0, startedAt: now,
  }))
  await store.appendEvent(id, runId, "tool_call", { callId: "1", name: "Bash" })
  assert.equal((await store.getSession(id))?.activity, "Run command")
  await store.updateSession(id, { made: { pictures: 2 } })
  await pool.query("UPDATE sessions SET updated_at = now() - interval '5 minutes' WHERE id = $1", [id])
  await store.recoverAbandonedRuns(id)
  const recovered = await store.getSession(id)
  assert.equal(recovered?.status, "failed")
  assert.equal(recovered?.activity, null)
  assert.equal(recovered?.made, null, "a turn the restart stopped is not done, whatever the turn before it made")
})

for (const backend of ["memory", "postgres"]) {
  it(`${backend} reads only the named rows of a person's sidebar list`, {
    skip: backend === "postgres" && !databaseUrl,
  }, async t => {
    const store = backend === "memory" ? new MemoryStore() : new PostgresStore(new pg.Pool({ connectionString: databaseUrl }))
    const me = randomUUID(), other = randomUUID()
    const ids = { first: randomUUID(), second: randomUUID(), theirs: randomUUID() }
    await store.init()
    t.after(async () => {
      try { for (const id of Object.values(ids)) await store.deleteSession(id) } finally { await store.close() }
    })
    const session = (id: string, userId: string, title: string, minute: number) => {
      const at = new Date(Date.UTC(2027, 0, 1, 10, minute)).toISOString()
      return store.createSession(SessionSchema.parse({ id, userId, title, harnessId: "test", modelId: "test", blueprintId: "test", lastActiveAt: at, createdAt: at, updatedAt: at }))
    }
    await session(ids.first, me, "First", 1)
    await session(ids.second, me, "Second", 2)
    await session(ids.theirs, other, "Theirs", 3)
    await store.appendEvent(ids.first, null, "user_message", { text: "Fix the build" }, { userAuthored: true })
    const whole = await store.listSessions(me, { sidebar: true })
    assert.deepEqual(whole.map(row => row.title).sort(), ["First", "Second"])
    const titles = async (named: string[]) => (await store.listSessions(me, { sidebar: true, ids: named })).map(row => row.title)
    // A named row is the row the whole list holds, preview and pull requests included.
    assert.deepEqual(await store.listSessions(me, { sidebar: true, ids: [ids.first] }), whole.filter(row => row.id === ids.first))
    assert.deepEqual((await titles([ids.first, ids.second])).sort(), ["First", "Second"])
    // Another person's session and an unknown id are not rows of this list, and no ids means no rows.
    assert.deepEqual(await titles([ids.theirs, randomUUID(), ids.second]), ["Second"])
    assert.deepEqual(await titles([]), [])
  })
}
