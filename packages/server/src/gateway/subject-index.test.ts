import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { MemoryStore } from "../db/store.js"
import { SubjectIndex, type GrantBox } from "./subject-index.js"

const box: GrantBox = {
  seal: (purpose, value) => `${purpose}:${JSON.stringify(value)}`,
  open: <T>(purpose: string, sealed?: string | null) =>
    sealed?.startsWith(`${purpose}:`) ? (JSON.parse(sealed.slice(purpose.length + 1)) as T) : null,
}

describe("subject index", () => {
  it("resolves a subject to its newest account and nothing else", async () => {
    const index = new SubjectIndex(new MemoryStore(), box)
    const user = { id: "acct-team-one", subject: "person-1", email: "", name: "", teamId: "one", role: "member" as const, emailVerified: true }
    await index.save(user)
    assert.equal(await index.resolve("person-1"), "acct-team-one")
    await index.save({ ...user, id: "acct-team-two", teamId: "two" })
    assert.equal(await index.resolve("person-1"), "acct-team-two")
    assert.equal(await index.resolve("person-2"), undefined)
    assert.equal(await index.resolve(""), undefined)
  })

  it("never records an account without a subject", async () => {
    const store = new MemoryStore()
    const index = new SubjectIndex(store, box)
    await index.save({ id: "acct", subject: undefined, email: "", name: "", teamId: null, role: "member", emailVerified: true })
    assert.deepEqual(await store.listGatewayGrants("subject-link:"), [])
  })
})
