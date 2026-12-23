import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { it } from "node:test"
import pg from "pg"
import { loadConfig } from "../config.js"
import { MemoryStore, PostgresStore } from "../db/store.js"
import { createServer } from "../index.js"
import { WarmEndpointPoolProvider } from "../runtime/opensandbox.js"

const databaseUrl = process.env.MOYAI_TEST_DATABASE_URL
for (const backend of ["memory", "postgres"]) {
  it(`${backend} keeps session edits private and preserves sessions when a folder is deleted`, {
    skip: backend === "postgres" && !databaseUrl,
  }, async t => {
    const store = backend === "memory" ? new MemoryStore() : new PostgresStore(new pg.Pool({ connectionString: databaseUrl }))
    const { app, orchestrator, close } = await createServer({
      config: loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false" }),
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
    assert.match((await app.inject(create)).json().error, /^Project name already in use/)
    assert.equal((await patch(other.id, { title: "Changed" })).statusCode, 404)
    assert.equal((await patch(mine.id, { folderId: foreign.id })).statusCode, 404)
    assert.equal((await patch(mine.id, { folderId: foreign.id })).json().error, "Session or project not found")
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

  it(`${backend} keeps board columns per user and frees their sessions on delete`, {
    skip: backend === "postgres" && !databaseUrl,
  }, async t => {
    const store = backend === "memory" ? new MemoryStore() : new PostgresStore(new pg.Pool({ connectionString: databaseUrl }))
    const { app, orchestrator, close } = await createServer({
      config: loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false" }),
      store, sandboxes: new WarmEndpointPoolProvider([]),
    })
    const other = randomUUID()
    const mine = await orchestrator.createSession({ userId: "user-dev", title: "Draft" })
    const foreign = (await store.saveBoardColumn(other, "Theirs"))!
    const columns = "/api/board-columns"
    const add = async (name: string) => (await app.inject({ method: "POST", url: columns, payload: { name } })).json().column
    const edit = (id: string, payload: object) => app.inject({ method: "PATCH", url: `${columns}/${id}`, payload })
    const stage = (boardStage: string | null) => app.inject({ method: "PATCH", url: `/api/sessions/${mine.id}`, payload: { boardStage } })
    const names = async () => (await app.inject({ method: "GET", url: "/api/sessions" })).json().boardColumns
      .map((column: { name: string }) => column.name)
    const [triage, qa, blocked] = [await add(`Triage ${other}`), await add(`QA ${other}`), await add(`Blocked ${other}`)]
    t.after(async () => {
      await store.deleteSession(mine.id)
      for (const column of [triage, qa, blocked]) await store.deleteBoardColumn("user-dev", column.id)
      await store.deleteBoardColumn(other, foreign.id)
    })
    t.after(close)

    assert.equal((await app.inject({ method: "POST", url: columns, payload: { name: qa.name } })).statusCode, 409)
    assert.equal((await app.inject({ method: "POST", url: columns, payload: { name: " " } })).statusCode, 400)
    assert.deepEqual(await names(), [triage.name, qa.name, blocked.name])
    assert.equal((await edit(blocked.id, { position: 0 })).statusCode, 200)
    assert.deepEqual(await names(), [blocked.name, triage.name, qa.name])
    assert.equal((await edit(blocked.id, { position: 99 })).statusCode, 200)
    assert.deepEqual(await names(), [triage.name, qa.name, blocked.name])
    assert.equal((await edit(blocked.id, { position: 1 })).statusCode, 200)
    assert.equal((await edit(qa.id, { position: -1 })).statusCode, 400)
    assert.equal((await edit(qa.id, { name: `Review ${other}` })).json().column.name, `Review ${other}`)
    assert.deepEqual(await names(), [triage.name, blocked.name, `Review ${other}`])
    assert.deepEqual([triage, qa, blocked].map(column => column.color), ["red", "pink", "plum"])
    assert.equal((await edit(qa.id, { color: "teal" })).statusCode, 200)
    assert.equal((await edit(qa.id, { color: "purple" })).statusCode, 400)
    assert.equal((await edit(foreign.id, { color: "teal" })).statusCode, 404)
    assert.equal((await store.listBoardColumns("user-dev")).find(column => column.id === qa.id)?.color, "teal")
    assert.equal((await store.listBoardColumns(other))[0].color, "red")
    assert.equal((await edit(foreign.id, { name: "Mine now" })).statusCode, 409)
    assert.equal((await edit(foreign.id, { position: 1 })).statusCode, 404)
    const picked = (await app.inject({ method: "POST", url: columns, payload: { name: `Picked ${other}`, color: "olive" } })).json().column
    assert.equal(picked.color, "olive")
    assert.equal((await app.inject({ method: "DELETE", url: `${columns}/${picked.id}` })).statusCode, 200)
    assert.equal((await app.inject({ method: "POST", url: columns, payload: { name: `Bad ${other}`, color: "purple" } })).statusCode, 400)
    assert.equal((await app.inject({ method: "DELETE", url: `${columns}/${foreign.id}` })).statusCode, 404)

    assert.equal((await stage(foreign.id)).statusCode, 404)
    assert.equal((await stage(randomUUID())).statusCode, 404)
    assert.equal((await stage(qa.id)).json().session.boardStage, qa.id)
    assert.equal((await app.inject({ method: "DELETE", url: `${columns}/${qa.id}` })).statusCode, 200)
    assert.equal((await store.getSession(mine.id))?.boardStage ?? null, null)
    assert.deepEqual(await names(), [triage.name, blocked.name])
    assert.deepEqual(await store.listBoardColumns(other), [foreign])
  })

  it(`${backend} persists project defaults, deferred prompts and board stage edits`, {
    skip: backend === "postgres" && !databaseUrl,
  }, async t => {
    const pool = backend === "postgres" ? new pg.Pool({ connectionString: databaseUrl }) : undefined
    const store = pool ? new PostgresStore(pool) : new MemoryStore()
    const { app, close } = await createServer({
      config: loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false" }),
      store, sandboxes: new WarmEndpointPoolProvider([]),
    })
    const userId = "user-dev"
    const first = (await store.saveFolder(userId, randomUUID()))!
    const second = (await store.saveFolder(userId, randomUUID()))!
    const other = (await store.saveFolder("another-user", randomUUID()))!
    const repository = `example/${randomUUID()}`
    const sessions: string[] = []
    t.after(async () => {
      await pool?.query("DELETE FROM session_pull_requests WHERE repository = $1", [repository])
      for (const id of sessions) await store.deleteSession(id)
      await store.deleteFolder(userId, first.id)
      await store.deleteFolder(userId, second.id)
      await store.deleteFolder("another-user", other.id)
    })
    t.after(close)

    const patchDefault = (id: string, isDefault: boolean) => app.inject({
      method: "PATCH", url: `/api/session-folders/${id}`, payload: { isDefault },
    })
    const create = async (payload: object) => {
      const response = await app.inject({ method: "POST", url: "/api/sessions", payload })
      assert.equal(response.statusCode, 201, response.body)
      const body = response.json()
      sessions.push(body.session.id)
      return body
    }
    const patchStage = (id: string, boardStage: string | null) => app.inject({
      method: "PATCH", url: `/api/sessions/${id}`, payload: { boardStage },
    })
    const list = async () => (await app.inject({ method: "GET", url: "/api/sessions" })).json()

    assert.equal((await patchDefault(first.id, true)).statusCode, 200)
    assert.equal((await patchDefault(second.id, true)).statusCode, 200)
    assert.equal((await patchDefault(other.id, true)).statusCode, 404)
    assert.equal((await patchDefault(first.id, false)).statusCode, 200)
    assert.deepEqual((await store.listFolders(userId)).filter(folder => folder.isDefault).map(folder => folder.id), [second.id])
    const prompt = "Review the full onboarding checklist and propose updates. Then summarize the gaps in the handoff process."
    const draft = await create({ prompt, boardStage: "backlog" })
    assert.equal(draft.session.folderId, second.id)
    assert.equal(draft.session.boardStage, "backlog")
    assert.equal(draft.run, null)
    assert.deepEqual(await store.listRuns(draft.session.id), [])
    assert.equal((await store.getSession(draft.session.id))?.backlogDraft?.content, prompt)
    const reopened = await app.inject({ method: "GET", url: `/api/sessions/${draft.session.id}` })
    assert.equal(reopened.statusCode, 200)
    const detail = reopened.json()
    assert.deepEqual(detail.runs, [])
    assert.deepEqual(detail.events, [])
    assert.equal(detail.session.backlogDraft.content, prompt)
    const unassigned = (await create({ title: "No project", folderId: null })).session
    assert.equal(unassigned.folderId, null)
    const explicit = (await create({ title: "First project", folderId: first.id })).session
    assert.equal(explicit.folderId, first.id)

    assert.equal((await patchStage(draft.session.id, "in_review")).json().session.boardStage, "in_review")
    assert.equal((await patchStage(draft.session.id, "finished")).statusCode, 400)
    for (const boardStage of ["in_progress", "needs_input", "in_review", "done", null]) {
      const response = await app.inject({ method: "POST", url: "/api/sessions", payload: { boardStage } })
      assert.equal(response.statusCode, 400, response.body)
    }
    for (const boardStage of ["in_progress", "needs_input"]) {
      assert.equal((await patchStage(draft.session.id, boardStage)).statusCode, 400)
    }
    assert.equal((await patchStage(draft.session.id, "done")).json().session.boardStage, "done")
    assert.equal((await patchStage(draft.session.id, null)).json().session.boardStage, null)
    assert.equal((await patchStage(draft.session.id, "backlog")).statusCode, 200)
    const start = () => app.inject({
      method: "POST", url: `/api/sessions/${draft.session.id}/messages`,
      payload: { content: detail.session.backlogDraft.content, operationKey: `board-start-${draft.session.id}` },
    })
    const started = await start()
    assert.equal(started.statusCode, 202, started.body)
    assert.equal(started.json().run.prompt, prompt)
    assert.equal((await start()).json().run.id, started.json().run.id)
    const afterStart = await store.getSession(draft.session.id)
    assert.equal(afterStart?.boardStage, null)
    assert.equal(afterStart?.backlogDraft, null)

    await store.upsertSessionPullRequest({
      sessionId: explicit.id, repository, prNumber: 1, branch: "project-setup", headSha: "head",
      status: "clean",
    })
    const pullRequests = (await list()).sessions.find((session: { id: string }) => session.id === explicit.id).pullRequests
    assert.deepEqual(pullRequests, [{ repository, prNumber: 1, branch: "project-setup", status: "open" }])
    await store.updateSessionPullRequest(repository, 1, { status: "merged" })
    assert.equal((await list()).sessions.find((session: { id: string }) => session.id === explicit.id).pullRequests[0].status, "merged")

    assert.equal((await patchDefault(second.id, false)).statusCode, 200)
    assert.equal((await create({ title: "Implicit no project" })).session.folderId, null)
  })
}
