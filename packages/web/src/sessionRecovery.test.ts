import assert from "node:assert/strict"
import test from "node:test"
import type { AuthOptions } from "@moyai/shared"
import { createSessionRecovery, recoverEndedSession, straightToSso, type SessionRecoveryDeps } from "./sessionRecovery"

const ssoOptions: AuthOptions = { mode: "accounts", setupRequired: false, passwordSignIn: true, ssoSignIn: true }

function fakeDeps(overrides: Partial<SessionRecoveryDeps> = {}) {
  const calls = { saved: 0, replaced: [] as string[], logins: 0 }
  const deps: SessionRecoveryDeps = {
    options: ssoOptions,
    search: "",
    startOidcLogin: async () => ({ url: "https://idp.example.test/authorize?state=s" }),
    savePendingSessionId: () => { calls.saved++ },
    replace: url => { calls.replaced.push(url) },
    showLogin: () => { calls.logins++ },
    ...overrides,
  }
  return { deps, calls }
}

test("an expired session in an SSO deployment bounces through the identity provider", async () => {
  const { deps, calls } = fakeDeps()
  await recoverEndedSession(deps)
  assert.equal(calls.saved, 1)
  assert.deepEqual(calls.replaced, ["https://idp.example.test/authorize?state=s"])
  assert.equal(calls.logins, 0)
})

test("a sign-in notice or the password form stops the redirect, preventing loops", async () => {
  for (const search of ["?signin=failed", "?signin=signed_out", "?local"]) {
    const { deps, calls } = fakeDeps({ search })
    await recoverEndedSession(deps)
    assert.deepEqual(calls.replaced, [], search)
    assert.equal(calls.logins, 1, search)
  }
})

test("deployments without accounts-mode SSO fall back to the sign-in screen", async () => {
  for (const options of [
    undefined,
    { ...ssoOptions, ssoSignIn: false },
    { ...ssoOptions, mode: "litellm" as const },
  ]) {
    const { deps, calls } = fakeDeps({ options })
    await recoverEndedSession(deps)
    assert.deepEqual(calls.replaced, [])
    assert.equal(calls.logins, 1)
  }
})

test("a failed sign-in start falls back to the sign-in screen", async () => {
  const { deps, calls } = fakeDeps({ startOidcLogin: async () => { throw new Error("unavailable") } })
  await recoverEndedSession(deps)
  assert.deepEqual(calls.replaced, [])
  assert.equal(calls.logins, 1)
})

test("straightToSso matches the page-load redirect rule", () => {
  assert.equal(straightToSso(ssoOptions, ""), true)
  assert.equal(straightToSso(ssoOptions, "?signin=cancelled"), false)
  assert.equal(straightToSso(ssoOptions, "?local"), false)
  assert.equal(straightToSso({ ...ssoOptions, mode: "proxy" }, ""), false)
})

test("concurrent session-ended events only start one OIDC sign-in flow and allow retry after reset", async () => {
  let starts = 0
  let resolveStart!: (value: { url: string }) => void
  const { deps, calls } = fakeDeps({
    startOidcLogin: () => {
      starts++
      return new Promise(resolve => { resolveStart = resolve })
    },
  })
  const recovery = createSessionRecovery(10_000)
  const first = recovery.recover(deps)
  const second = recovery.recover(deps)
  assert.equal(starts, 1)
  resolveStart({ url: "https://idp.example.test/authorize?state=first" })
  await Promise.all([first, second])
  // A third event arriving before navigation unloads stays ignored during cooldown.
  await recovery.recover(deps)
  assert.equal(starts, 1)
  assert.equal(calls.saved, 1)
  assert.deepEqual(calls.replaced, ["https://idp.example.test/authorize?state=first"])
  assert.equal(calls.logins, 0)

  // Resetting (e.g. pageshow / bfcache restore) re-enables recovery.
  recovery.reset()
  const retry = recovery.recover(deps)
  assert.equal(starts, 2)
  resolveStart({ url: "https://idp.example.test/authorize?state=second" })
  await retry
  assert.deepEqual(calls.replaced, [
    "https://idp.example.test/authorize?state=first",
    "https://idp.example.test/authorize?state=second",
  ])
  recovery.reset()

  // Resetting while a recovery is in flight invalidates the stale call so it cannot clear a newer guard.
  const resolvers: Array<{ resolve: (v: { url: string }) => void; reject: (e: Error) => void }> = []
  let inflightStarts = 0
  const staleCheck = fakeDeps({
    startOidcLogin: () => {
      inflightStarts++
      return new Promise((resolve, reject) => { resolvers.push({ resolve, reject }) })
    },
  })
  const guarded = createSessionRecovery(10_000)
  const stale = guarded.recover(staleCheck.deps)
  guarded.reset()
  const current = guarded.recover(staleCheck.deps)
  resolvers[0].reject(new Error("stale failed"))
  await stale
  // The stale failure must not clear the guard for `current`.
  await guarded.recover(staleCheck.deps)
  assert.equal(inflightStarts, 2)
  assert.equal(staleCheck.calls.logins, 0)
  resolvers[1].resolve({ url: "https://idp.example.test/authorize?state=current" })
  await current
  assert.deepEqual(staleCheck.calls.replaced, ["https://idp.example.test/authorize?state=current"])
  guarded.reset()
})
