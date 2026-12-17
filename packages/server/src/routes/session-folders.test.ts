import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { it } from "node:test"
import pg from "pg"
import { loadConfig } from "../config.js"
import { MemoryStore, PostgresStore } from "../db/store.js"
import { createServer } from "../index.js"
import { WarmEndpointPoolProvider } from "../runtime/opensandbox.js"

const databaseUrl = process.env.COMMIT_TEST_DATABASE_URL
for (const backend of ["memory", "postgres"]) {
  it(`${backend} keeps session edits private and preserves sessions when a folder is deleted`, {
    skip: backend === "postgres" && !databaseUrl,
  }, async t => {
    const store = backend === "memory" ? new MemoryStore() : new PostgresStore(new pg.Pool({ connectionString: databaseUrl }))
    const { app, orchestrator, close } = await createServer({
      config: loadConfig({ COMMIT_CHECKPOINT_STORAGE: "local", COMMIT_AUTH_MODE: "dev", COMMIT_TEMPORAL_ENABLED: "false" }),
      store, sandboxes: new WarmEndpointPoolProvider([]),
    })
    const name = randomUUID()
    const mine = await orchestrator.createSession({ userId: "user-dev", title: "Draft" })
    const other = await orchestrator.createSession({ userId: name, title: "Private" })
    const foreign = await store.saveFolder(name, name)
    assert.ok(foreign)
    const folders = "/api/session-folders"
    const create = { method: "POST" as const, url: folders, payload: { name } }
    const folder = (await app.inject(create)).json().folder
    t.after(async () => {
      await store.deleteSession(mine.id)
      await store.deleteSession(other.id)
      await store.deleteFolder(name, foreign.id)
      await store.deleteFolder("user-dev", folder.id)
    })
    t.after(close)
    const patch = (id: string, payload: object) => app.inject({ method: "PATCH", url: `/api/sessions/${id}`, payload })
    assert.equal((await app.inject(create)).statusCode, 409)
    assert.equal((await patch(other.id, { title: "Changed" })).statusCode, 404)
    assert.equal((await patch(mine.id, { folderId: foreign.id })).statusCode, 404)
    assert.equal((await app.inject({ method: "DELETE", url: folders + "/" + foreign.id })).statusCode, 404)
    assert.equal((await app.inject({ method: "POST", url: "/api/sessions", payload: { folderId: foreign.id } })).statusCode, 404)
    const created = await app.inject({ method: "POST", url: "/api/sessions", payload: { title: "In folder", folderId: folder.id } })
    assert.equal(created.json().session.folderId, folder.id)
    await store.deleteSession(created.json().session.id)
    assert.equal((await patch(mine.id, { title: "x".repeat(201) })).statusCode, 400)
    assert.equal((await patch(mine.id, { title: "  " })).statusCode, 400)
    assert.equal((await patch(mine.id, { title: "Hello", status: "failed" })).statusCode, 400)
    assert.equal((await patch(mine.id, { title: " Hello " })).statusCode, 200)
    assert.equal((await patch(mine.id, { folderId: folder.id })).statusCode, 200)
    assert.equal((await app.inject({ method: "PATCH", url: folders + "/" + folder.id, payload: { name: "New " + name } })).statusCode, 200)
    const list = (await app.inject({ method: "GET", url: "/api/sessions" })).json()
    assert.ok(list.folders.some((f: { name: string }) => f.name === "New " + name))
    assert.ok(!list.folders.some((f: { id: string }) => f.id === foreign.id))
    assert.equal((await store.getSession(mine.id))?.folderId, folder.id)
    assert.equal((await patch(mine.id, { folderId: null })).statusCode, 200)
    assert.equal((await store.getSession(mine.id))?.folderId, null)
    const [, deleted] = await Promise.all([store.moveSession("user-dev", mine.id, folder.id),
      app.inject({ method: "DELETE", url: folders + "/" + folder.id })])
    assert.equal(deleted.statusCode, 200)
    assert.equal(await store.moveSession("user-dev", mine.id, folder.id), false)
    const saved = await store.getSession(mine.id)
    assert.equal(saved?.folderId, null)
    assert.equal(saved.title, "Hello")
    assert.equal(saved.titleEdited, true)
    assert.equal(saved.status, mine.status)
  })
}
