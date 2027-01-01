import assert from "node:assert/strict"
import { test } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { RunSchema, SessionSchema } from "@moyai/shared"
import { WorkspaceAccessRevoked } from "../workspace/messages.js"
import { CredentialHookBlocked, CredentialHooks, type CredentialGrant, type CredentialRequest } from "./hooks.js"

const now = new Date().toISOString()
const session = SessionSchema.parse({
  id: "thread", userId: "alice", title: "Thread", harnessId: "codex", modelId: "model", blueprintId: "portable",
  sandboxId: "sandbox", writerEpoch: 1, status: "running", createdAt: now, updatedAt: now, lastActiveAt: now,
})
const run = RunSchema.parse({ ...session, id: "run", sessionId: session.id, operationKey: "run", initiatorUserId: "alice", initiatorSource: "slack", startedAt: now, prompt: "work" })
const request: CredentialRequest = { session, run, actor: { userId: "alice", teamId: "team", interactive: true, loginRevision: "rev-2" }, source: { kind: "slack", channel: "C1" } }
// Made-up values, long enough to pass the length rule.
const vaultToken = "vault-token-0123456789"
const otherToken = "other-token-9876543210"

async function blocked(hooks: CredentialHooks, redactions: string[] = []) {
  const error = await hooks.run(request, redactions).then(() => assert.fail("the turn was not blocked"), (thrown: unknown) => thrown)
  assert.ok(error instanceof CredentialHookBlocked)
  return error
}

test("a hook gets the actor and source, and its secrets are redacted before anything else runs", async () => {
  const hooks = new CredentialHooks()
  const seen: CredentialRequest[] = []
  hooks.register("vault", async asked => {
    seen.push(structuredClone(asked))
    // The hook works on a copy: what it changes never reaches the turn.
    asked.run.initiatorUserId = "mallory"
    return { secrets: { VAULT_TOKEN: vaultToken } }
  })
  hooks.register("quiet", () => undefined)
  const redactions: string[] = []
  assert.deepEqual(await hooks.run(request, redactions), { workspace: undefined, secrets: { VAULT_TOKEN: vaultToken } })
  assert.deepEqual(redactions, [vaultToken])
  assert.deepEqual(seen, [request])
  assert.equal(request.run.initiatorUserId, "alice")
  assert.equal(hooks.external, true)
})

test("hooks are asked again on every call and run side by side", async () => {
  const hooks = new CredentialHooks()
  let [calls, running, peak] = [0, 0, 0]
  const slow = (name: string) => async () => {
    calls++
    peak = Math.max(peak, ++running)
    await delay(20)
    running--
    return { secrets: { [name]: `${name}-value-${calls}-padding` } }
  }
  hooks.register("first", slow("FIRST"))
  hooks.register("second", slow("SECOND"))
  const one = await hooks.run(request, [])
  const two = await hooks.run(request, [])
  assert.equal(calls, 4)
  assert.equal(peak, 2)
  assert.notDeepEqual(one.secrets, two.secrets)
  assert.deepEqual(Object.keys(two.secrets), ["FIRST", "SECOND"])
})

test("a built-in hook grants workspace access and its error reaches the caller as thrown", async () => {
  const hooks = new CredentialHooks()
  const grant = { slackToken: "xoxb-made-up-0123456789", slackScope: "wake" as const, slackOrigin: true, instructions: "Reply in the thread." }
  const remove = hooks.register("slack", async () => ({ workspace: grant }), { builtIn: true })
  const redactions: string[] = []
  assert.deepEqual(await hooks.run(request, redactions), { workspace: grant, secrets: {} })
  assert.deepEqual(redactions, [grant.slackToken])
  assert.equal(hooks.external, false)
  remove()

  const revoked = new WorkspaceAccessRevoked()
  hooks.register("slack", async () => { throw revoked }, { builtIn: true })
  hooks.register("vault", () => ({ secrets: { VAULT_TOKEN: vaultToken } }))
  const kept: string[] = []
  await assert.rejects(hooks.run(request, kept), error => error === revoked)
  // The other hook's secret is still redacted from whatever reports the failure.
  assert.deepEqual(kept, [vaultToken])
  // A hook registered earlier that also fails does not hide the built-in error.
  const first = new CredentialHooks()
  first.register("broken", () => { throw new Error("down") })
  first.register("slack", async () => { throw revoked }, { builtIn: true })
  await assert.rejects(first.run(request, []), error => error === revoked)
})

test("a hook that throws or times out blocks the turn without showing its error", async () => {
  const hooks = new CredentialHooks()
  hooks.register("other", () => ({ secrets: { OTHER_TOKEN: otherToken } }))
  const removeLeaky = hooks.register("leaky", () => { throw new Error(`GET https://vault.example.test/?token=${vaultToken} failed`) })
  const redactions: string[] = []
  const threw = await blocked(hooks, redactions)
  assert.equal(threw.message, 'Credential hook "leaky" blocked this turn: it failed')
  assert.deepEqual([threw.hook, threw.reason, threw.cause], ["leaky", "threw", undefined])
  assert.ok(!JSON.stringify({ ...threw, message: threw.message, stack: threw.stack }).includes(vaultToken))
  assert.deepEqual(redactions, [otherToken])
  removeLeaky()

  hooks.register("slow", () => new Promise<CredentialGrant>(resolve => setTimeout(() => resolve({ secrets: { SLOW_TOKEN: vaultToken } }), 200).unref()), { timeoutMs: 10 })
  const late: string[] = []
  const timedOut = await blocked(hooks, late)
  assert.equal(timedOut.message, 'Credential hook "slow" blocked this turn: it timed out')
  assert.deepEqual(late, [otherToken])
})

test("a hook that blocks the event loop past its deadline is late, even though no timer could fire", async () => {
  const busy = (ms: number) => { for (const until = performance.now() + ms; performance.now() < until;); }
  const grant = { secrets: { VAULT_TOKEN: vaultToken } }
  const hooks: [string, () => CredentialGrant | Promise<CredentialGrant>][] = [
    ["sync", () => { busy(30); return grant }],
    ["async", async () => { await delay(1); busy(30); return grant }],
    ["thrower", () => { busy(30); throw new Error(vaultToken) }],
  ]
  for (const [name, hook] of hooks) {
    const registry = new CredentialHooks()
    registry.register(name, hook, { timeoutMs: 10 })
    const redactions: string[] = []
    assert.equal((await blocked(registry, redactions)).reason, "timeout")
    assert.deepEqual(redactions, [])
  }
  // Another hook's slow synchronous start is charged to that hook only.
  const both = new CredentialHooks()
  both.register("quick", async () => grant, { timeoutMs: 10 })
  both.register("busy", () => { busy(30) }, { timeoutMs: 200 })
  assert.deepEqual((await both.run(request, [])).secrets, grant.secrets)
})

test("a grant that cannot be used blocks the turn", async () => {
  const unusable: unknown[] = [
    { secrets: { VAULT_TOKEN: "short" } },
    { secrets: { "lower-case": vaultToken } },
    { secrets: { VAULT_TOKEN: 12345678 } },
    { secrets: { VAULT_TOKEN: `${vaultToken}\0` } },
    { secrets: { VAULT_TOKEN: "x".repeat(8193) } },
    { secrets: [vaultToken] },
    { secrets: new Map([["VAULT_TOKEN", vaultToken]]) },
    new Map([["secrets", { VAULT_TOKEN: vaultToken }]]),
    new (class Grant { secrets = { VAULT_TOKEN: vaultToken } })(),
    { env: { VAULT_TOKEN: vaultToken } },
    { workspace: { slackToken: vaultToken, instructions: "" } },
    vaultToken,
    { get secrets(): never { throw new Error(`could not read ${vaultToken}`) } },
  ]
  for (const grant of unusable) {
    const hooks = new CredentialHooks()
    hooks.register("vault", () => grant as CredentialGrant)
    const redactions: string[] = []
    const error = await blocked(hooks, redactions)
    assert.equal(error.message, 'Credential hook "vault" blocked this turn: it returned a grant that cannot be used')
    assert.ok(!String(error.stack).includes(vaultToken))
    assert.deepEqual(redactions, [])
  }
  // Two hooks may not grant the same name: the second one is refused, not silently dropped.
  const hooks = new CredentialHooks()
  hooks.register("first", () => ({ secrets: { VAULT_TOKEN: vaultToken } }))
  hooks.register("second", () => ({ secrets: { VAULT_TOKEN: otherToken } }))
  assert.equal((await blocked(hooks)).hook, "second")
})

test("registration refuses a bad name, a duplicate and a bad timeout, and removal takes the hook out", async () => {
  const hooks = new CredentialHooks()
  const remove = hooks.register("vault", () => ({ secrets: { VAULT_TOKEN: vaultToken } }))
  assert.throws(() => hooks.register("vault", () => undefined), /already registered/)
  assert.throws(() => hooks.register("bad name\n", () => undefined), TypeError)
  for (const timeoutMs of [0, Infinity, 2_147_483_648]) assert.throws(() => hooks.register("timed", () => undefined, { timeoutMs }), RangeError)
  hooks.register("longest", () => undefined, { timeoutMs: 2_147_483_647 })()
  remove()
  remove()
  assert.deepEqual(await hooks.run(request, []), { workspace: undefined, secrets: {} })
  // Still true: a turn the removed hook granted a secret may be running.
  assert.equal(hooks.external, true)
})
