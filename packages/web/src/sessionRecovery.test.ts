import assert from "node:assert/strict"
import test from "node:test"
import type { AuthOptions } from "@moyai/shared"
import {
  createSessionLoader,
  createSessionRecovery,
  recoverEndedSession,
  shouldRetrySessionLoadOnPageShow,
  straightToSso,
  type SessionRecoveryDeps,
} from "./sessionRecovery"

const ssoOptions: AuthOptions = { mode: "accounts", setupRequired: false, passwordSignIn: true, ssoSignIn: true }

function fakeDeps(overrides: Partial<SessionRecoveryDeps> = {}) {
  const calls = { saved: 0, replaced: [] as string[], logins: 0 }
  const deps: SessionRecoveryDeps = {
    options: ssoOptions,
    search: "",
    startOidcLogin: async () => ({ url: "https://idp.example.test/authorize?state=s" }),
    startGatewayLogin: async () => ({ url: "https://gateway.example.test/authorize?state=s" }),
    savePendingRoute: () => { calls.saved++ },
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

test("deployments without automatic SSO fall back to the sign-in screen", async () => {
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

test("a local workspace starts gateway SSO while hosted gateways still show sign-in", async () => {
  const options = { ...ssoOptions, mode: "litellm", localWorkspace: true }
  const { deps, calls } = fakeDeps({ options, startOidcLogin: async () => { throw new Error("wrong sign-in endpoint") } })
  assert.equal(await recoverEndedSession(deps), true)
  assert.deepEqual(calls.replaced, ["https://gateway.example.test/authorize?state=s"])
  assert.equal(calls.logins, 0)
  assert.equal(straightToSso({ ...options, localWorkspace: false }, ""), false)
  assert.equal(straightToSso(options, "", true), false)
  for (const search of ["?signin=failed", "?signin=cancelled", "?signin=signed_out", "?local"]) {
    assert.equal(straightToSso(options, search, false), false, search)
  }
  const failed = fakeDeps({ options, startGatewayLogin: async () => { throw new Error("unavailable") } })
  assert.equal(await recoverEndedSession(failed.deps), false)
  assert.equal(failed.calls.logins, 1)
  assert.deepEqual(failed.calls.replaced, [])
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

test("session loader ignores aborted navigation fetches and propagates real failures", async () => {
  const loader = createSessionLoader()
  let aborted = false
  const inFlight = loader.run(async signal => {
    await new Promise<void>((_, reject) => {
      signal.addEventListener("abort", () => {
        aborted = true
        reject(new DOMException("Aborted", "AbortError"))
      })
    })
  })
  loader.abort()
  await inFlight
  assert.equal(aborted, true)
  assert.equal(loader.wasInterrupted(), true)

  await assert.rejects(
    loader.run(async () => { throw new Error("server down") }),
    { message: "server down" },
  )
  assert.equal(loader.wasInterrupted(), false)
  loader.abort()
  assert.equal(loader.wasInterrupted(), false)
})

test("session loader supersedes an older load when a retry starts", async () => {
  const loader = createSessionLoader()
  let resolveFirst!: () => void
  const applied: string[] = []
  const first = loader.run(async (_signal, isCurrent) => {
    await new Promise<void>(resolve => { resolveFirst = resolve })
    if (isCurrent()) applied.push("first")
  })
  const second = loader.run(async (_signal, isCurrent) => {
    if (isCurrent()) applied.push("second")
  })
  resolveFirst()
  await Promise.all([first, second])
  assert.deepEqual(applied, ["second"])
})

test("bfcache pageshow retries stuck states and interrupted post-signin/setup loads", () => {
  assert.equal(shouldRetrySessionLoadOnPageShow(true, "error"), true)
  assert.equal(shouldRetrySessionLoadOnPageShow(true, "loading"), true)
  assert.equal(shouldRetrySessionLoadOnPageShow(true, "ready"), false)
  assert.equal(shouldRetrySessionLoadOnPageShow(true, "login"), false)
  assert.equal(shouldRetrySessionLoadOnPageShow(true, "setup"), false)
  assert.equal(shouldRetrySessionLoadOnPageShow(true, "login", true), true)
  assert.equal(shouldRetrySessionLoadOnPageShow(true, "setup", true), true)
  assert.equal(shouldRetrySessionLoadOnPageShow(false, "error"), false)
  assert.equal(shouldRetrySessionLoadOnPageShow(false, "login", true), false)
})
