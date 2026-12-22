import assert from "node:assert/strict"
import { test } from "node:test"
import { MemoryStore } from "../db/store.js"
import { findRequester } from "./requester.js"

test("matches one active person by an email both sides verified", async () => {
  const store = new MemoryStore()
  const user = { id: "dana", email: "Dana@Acme.test", emailVerified: true, disabled: false, teamId: "t1" }
  const as = (...users: object[]) => { store.listUsers = async () => users as never }
  const find = (email?: string, authMode = "accounts") => findRequester({ authMode } as never, store, email)
  as(user)
  assert.deepEqual(await find(" dana@acme.test "), { userId: "dana", teamId: "t1" })
  assert.equal(await find("dana@acme.test", "dev"), undefined)
  assert.equal(await find(undefined), undefined)
  assert.equal(await find("lee@acme.test"), undefined)
  for (const change of [{ disabled: true }, { emailVerified: false }, { emailVerified: undefined }]) {
    as({ ...user, ...change })
    assert.equal(await find("dana@acme.test"), undefined)
  }
  as(user, { ...user, id: "dana-2" })
  assert.equal(await find("dana@acme.test"), undefined)
})
