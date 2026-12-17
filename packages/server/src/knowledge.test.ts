import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { it } from "node:test"
import { MemoryStore, PostgresStore, type Store } from "./db/store.js"
import { changeKnowledge, readKnowledge, remember } from "./knowledge.js"

const database = process.env.MOYAI_TEST_DATABASE_URL
for (const mode of ["memory", "postgres"]) {
  it(`limits facts by membership and edits by author in ${mode}`, { skip: mode === "postgres" && !database }, async t => {
    const store: Store = mode === "postgres" ? new PostgresStore(database!) : new MemoryStore()
    await store.init()
    const mine = { id: randomUUID(), teamId: randomUUID(), role: "member" as const }
    const peer = { ...mine, id: randomUUID() }
    const outside = { ...peer, teamId: null }
    const tag = randomUUID()
    t.after(async () => {
      for (const entry of await readKnowledge(store, mine, tag)) await changeKnowledge(store, mine, entry.id, null)
      await store.close()
    })
    const personal = await remember(store, mine, "personal", `${tag} Morning`)
    const team = await remember(store, mine, "team", `${tag} Team`)
    const org = await remember(store, mine, "org", `${tag} Launch`)
    assert.ok(personal && team && org)
    assert.equal(await remember(store, outside, "team", tag), undefined)
    assert.equal((await readKnowledge(store, mine, tag)).length, 3)
    assert.deepEqual((await readKnowledge(store, peer, tag)).map(e => e.scope).sort(), ["org", "team"])
    assert.deepEqual((await readKnowledge(store, outside, tag)).map(e => e.scope), ["org"])
    assert.equal(await changeKnowledge(store, peer, org.id, "Other"), undefined)
    assert.equal(await changeKnowledge(store, { ...outside, role: "admin" }, personal.id, null), undefined)
    assert.equal(await changeKnowledge(store, { ...mine, teamId: null }, team.id, "Other"), undefined)
    assert.equal((await changeKnowledge(store, mine, org.id, `${tag} RELEASE`))?.scope, "org")
    assert.equal((await readKnowledge(store, outside, `${tag} release`))[0].id, org.id)
    await changeKnowledge(store, mine, org.id, null)
    assert.deepEqual(await readKnowledge(store, outside, tag), [])
  })
}
