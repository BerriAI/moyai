import assert from "node:assert/strict"
import test from "node:test"
import type { AuthOptions } from "@moyai/shared"
import { recoverEndedSession, straightToSso, type SessionRecoveryDeps } from "./sessionRecovery"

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
