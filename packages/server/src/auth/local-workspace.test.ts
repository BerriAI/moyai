import assert from "node:assert/strict"
import { it } from "node:test"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { AccountError, Accounts } from "./accounts.js"
import { validateDeploymentAuth, type AuthUser } from "./auth.js"

const env = { HOST: "127.0.0.1", MOYAI_PUBLIC_URL: "http://127.0.0.1:8787", MOYAI_AUTH_MODE: "litellm",
  LITELLM_API_URL: "https://gateway.example.test", MOYAI_SESSION_SECRET: "local-workspace-test-secret-with-32-characters" }
const config = loadConfig({ ...env, MOYAI_LOCAL_WORKSPACE: "true" })
const owner: AuthUser = { id: "gateway-owner-engineering", subject: "gateway-owner", email: "owner@example.test",
  name: "Owner", role: "member", teamId: "engineering" }

it("enables local owner setup only for an explicit loopback workspace", () => {
  assert.equal(loadConfig(env).localWorkspace, false)
  assert.equal(config.localWorkspace, true)
  assert.doesNotThrow(() => validateDeploymentAuth(config))
  assert.doesNotThrow(() => validateDeploymentAuth(loadConfig({ ...env, MOYAI_AUTH_MODE: "dev", MOYAI_LOCAL_WORKSPACE: "true" })))
  for (const override of [{ host: "0.0.0.0" }, { publicUrl: "https://moyai.example.test" },
    { authMode: "accounts" as const }, { authMode: "proxy" as const }]) {
    assert.throws(() => validateDeploymentAuth({ ...config, ...override }), /MOYAI_LOCAL_WORKSPACE requires/)
  }
})

it("upgrades an existing unclaimed local owner without repeating setup on later requests", async () => {
  const store = new MemoryStore()
  const hosted = new Accounts({ ...config, localWorkspace: false }, store)
  assert.equal((await hosted.resolve(owner)).role, "member")
  assert.equal(await hosted.setupRequired(), true)
  const local = new Accounts(config, store)
  assert.equal(await local.setupRequired(), false)
  assert.equal((await local.resolve(owner)).role, "admin")
  await local.recordSignIn({ ...owner, id: "gateway-owner-finance", teamId: "finance" })
  assert.equal((await local.resolve({ ...owner, id: "gateway-owner-finance", teamId: "finance" })).role, "admin")
  assert.equal((await store.listUsers()).length, 1)
  assert.equal((await store.getUser(owner.subject!))?.teamId, "finance")
})

it("serializes local bootstrap so concurrent signed-in people do not both become admin", async () => {
  const store = new MemoryStore()
  const local = new Accounts(config, store)
  const users = await Promise.all([local.resolve(owner), local.resolve({ ...owner, id: "other", subject: "other" })])
  assert.deepEqual(users.map(user => user.role).sort(), ["admin", "member"])
})

it("does not re-enable a disabled identity when a local workspace has no active admin", async () => {
  const store = new MemoryStore()
  await new Accounts({ ...config, localWorkspace: false }, store).resolve(owner)
  await store.updateUser(owner.subject!, { disabled: true })
  const local = new Accounts(config, store)
  await assert.rejects(local.resolve(owner), (error: unknown) => error instanceof AccountError && error.statusCode === 403)
  await assert.rejects(local.recordSignIn(owner), (error: unknown) => error instanceof AccountError && error.statusCode === 403)
  assert.equal((await store.getUser(owner.subject!))?.disabled, true)
  assert.equal(await store.hasActiveAdmin(), false)
})
