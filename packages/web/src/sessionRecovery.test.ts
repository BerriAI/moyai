import assert from "node:assert/strict"
import test from "node:test"
import type { AuthOptions } from "@commit/shared"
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

  // Calling reset() while a recovery is in flight never allows an overlapping startOidcLogin() request.
  let resolveInflight!: (v: { url: string }) => void
  let inflightStarts = 0
  const overlapCheck = fakeDeps({
    startOidcLogin: () => {
      inflightStarts++
      return new Promise(resolve => { resolveInflight = resolve })
    },
  })
  const guarded = createSessionRecovery(10_000)
  const pending = guarded.recover(overlapCheck.deps)
  guarded.reset()
  await guarded.recover(overlapCheck.deps)
  assert.equal(inflightStarts, 1)
  resolveInflight({ url: "https://idp.example.test/authorize?state=only" })
  await pending
  assert.deepEqual(overlapCheck.calls.replaced, ["https://idp.example.test/authorize?state=only"])
  guarded.dispose()
})
