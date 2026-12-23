import assert from "node:assert/strict"
import { test } from "node:test"
import { MemoryStore } from "../db/store.js"
import { findRequester, type RequesterLogin } from "./requester.js"

test("matches one active person by an email both sides verified", async () => {
  const store = new MemoryStore()
  const user = { id: "dana", email: "Dana@Acme.test", emailVerified: true, disabled: false, teamId: "t1" }
  const as = (...users: object[]) => { store.listUsers = async () => users as never }
  const find = (email?: string, authMode = "accounts", login?: RequesterLogin) => findRequester({ authMode } as never, store, login, email)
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

test("resolves an SSO row to the current team-scoped sign-in that holds the credentials", async () => {
  const store = new MemoryStore()
  const as = (...users: object[]) => { store.listUsers = async () => users as never }
  const find = (login?: RequesterLogin) => findRequester({ authMode: "litellm" } as never, store, login, "dana@acme.test")
  // The directory keys SSO and LiteLLM rows by the stable subject; the gateway grant lives under the sign-in ID.
  as({ id: "sub-dana", email: "dana@acme.test", emailVerified: true, disabled: false, teamId: "t1", passwordHash: null })
  const signedIn: RequesterLogin = { accountForSubject: async subject => subject === "sub-dana"
    ? { user: { id: "litellm-dana-t2", teamId: "t2", subject: "sub-dana" } as never } : undefined }
  assert.deepEqual(await find(signedIn), { userId: "litellm-dana-t2", teamId: "t2" })
  // No active sign-in means no access to lend: the request falls back to the bot.
  assert.equal(await find({ accountForSubject: async () => undefined }), undefined)
  // A lookup failure propagates so the tracker retries; it must not silently become the bot.
  await assert.rejects(find({ accountForSubject: async () => { throw new Error("parked") } }), /parked/)
  assert.equal(await find({ accountForSubject: async () => ({ user: { id: "other", teamId: null, subject: "someone-else" } as never }) }), undefined)
  // A password account signs in by its row ID; the login is not consulted.
  as({ id: "user-1", email: "dana@acme.test", emailVerified: true, disabled: false, teamId: "t1", passwordHash: "hash" })
  assert.deepEqual(await find({ accountForSubject: async () => { throw new Error("must not be called") } }), { userId: "user-1", teamId: "t1" })
  // Without a single-sign-on login (proxy mode), the row ID is the sign-in ID.
  as({ id: "proxy-dana", email: "dana@acme.test", emailVerified: true, disabled: false, teamId: "t1", passwordHash: null })
  assert.deepEqual(await findRequester({ authMode: "proxy" } as never, store, undefined, "dana@acme.test"), { userId: "proxy-dana", teamId: "t1" })
})
