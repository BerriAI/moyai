import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { GatewayLogin, SignInRequired } from "./login.js"

// The Slack handler replies "Your profile is still linked. Sign in ... then try
// again" exactly when the binding scope still matches while the sender scope
// cannot work (workspace/messages.ts). These tests pin how an account enters
// that state, that the stored status explains why, and that a later sign-in
// heals it — including a sign-in that lands on a different team-scoped account.

const issuer = "https://gateway.example.test"
const publicUrl = "https://moyai.example.test"
const callback = `${publicUrl}/auth/litellm/callback`
const config = {
  ...loadConfig({
    MOYAI_CHECKPOINT_STORAGE: "local",
    MOYAI_TEMPORAL_ENABLED: "false",
    MOYAI_AUTH_MODE: "litellm", MOYAI_PUBLIC_URL: publicUrl, LITELLM_API_URL: issuer,
    MOYAI_SESSION_SECRET: "unit-test-only-secret-32-characters-long", LITELLM_API_KEY: "deployment-key",
  }),
  gatewayLoginRegistration: JSON.stringify({
    issuer, gateway: issuer, callback, authorize: `${issuer}/authorize`, client_id: "test-client",
  }),
}
const baseToken = {
  token_type: "DPoP", access_token: "access-1", refresh_token: "refresh-1", expires_in: 600,
  user_id: "member-one", user_alias: "Member", user_role: "internal_user", team_id: "engineering",
}
const invalidGrant = () => Response.json({ error: "invalid_grant" }, { status: 400 })

describe("sender grant resilience", () => {
  it("a rejected refresh parks the account with an explanation, and a same-team sign-in heals it", async (t) => {
    const store = new MemoryStore()
    const login = new GatewayLogin(config, store)
    let now = Date.now()
    t.mock.method(Date, "now", () => now)
    let rejectRefresh = true
    t.mock.method(globalThis, "fetch", async (destination: string, init: RequestInit) => {
      if (destination === `${issuer}/revoke`) return new Response()
      assert.equal(destination, `${issuer}/token`)
      const body = init.body as URLSearchParams
      if (body.get("grant_type") === "authorization_code") return Response.json(baseToken)
      return rejectRefresh ? invalidGrant() : Response.json(baseToken)
    })
    const signIn = async () => {
      const { url, flow } = await login.begin()
      return login.finish(flow, new URL(url).searchParams.get("state"), "code")
    }

    const signedInAt = now
    const cookie = await signIn()
    const user = await login.identify(cookie)
    const linked = await login.account(user.id, undefined, "sender")
    const senderRevision = linked.senderRevision ?? linked.revision
    assert.deepEqual(await login.grantStatus(user.id), { active: true, signedInAt })

    // The access token ages out and the gateway rejects the refresh.
    now += 550_000
    await assert.rejects(login.account(user.id, senderRevision, "sender"), SignInRequired)

    // This is the state behind the Slack sign-in reply: still linked (binding
    // matches) but unable to work (sender parked) — and it now says why.
    assert.equal(await login.hasActiveGrant(user.id, senderRevision, "binding"), true)
    assert.equal(await login.hasActiveGrant(user.id, senderRevision, "sender"), false)
    assert.deepEqual(await login.grantStatus(user.id), { active: false, signedInAt, parkedAt: now, reason: "rejected" })

    // Signing in again with the same team resumes the Slack link unchanged.
    rejectRefresh = false
    await signIn()
    assert.equal(await login.hasActiveGrant(user.id, senderRevision, "sender"), true)
    assert.deepEqual(await login.grantStatus(user.id), { active: true, signedInAt: now })
    assert.equal((await login.account(user.id, senderRevision, "sender")).user.id, user.id)
  })

  it("a crash between token rotation and the store commit reads as an interrupted refresh, not a revoked account", async (t) => {
    const store = new MemoryStore()
    // Simulate a deploy killing the process after the gateway rotated the
    // single-use refresh token but before Moyai persisted the new one.
    let armed = false
    let changedWrites = 0
    const crashing = new Proxy(store, {
      get(target, prop) {
        if (prop === "updateGatewayGrant") {
          return async (userId: string, update: Parameters<MemoryStore["updateGatewayGrant"]>[1]) =>
            target.updateGatewayGrant(userId, async (raw, tx) => {
              const next = await update(raw, tx)
              // The first changed write is the pre-rotation claim; the second
              // would persist the rotated tokens.
              if (armed && next !== raw && ++changedWrites === 2) throw new Error("simulated crash before commit")
              return next
            })
        }
        const value = Reflect.get(target, prop)
        return typeof value === "function" ? value.bind(target) : value
      },
    })
    const login = new GatewayLogin(config, crashing as MemoryStore)
    let now = Date.now()
    t.mock.method(Date, "now", () => now)
    const spent = new Set<string>()
    let issued = 0
    t.mock.method(globalThis, "fetch", async (destination: string, init: RequestInit) => {
      if (destination === `${issuer}/revoke`) return new Response()
      assert.equal(destination, `${issuer}/token`)
      const body = init.body as URLSearchParams
      if (body.get("grant_type") === "refresh_token") {
        // Faithful single-use rotation: a replayed refresh token is rejected.
        const presented = body.get("refresh_token")!
        if (spent.has(presented)) return invalidGrant()
        spent.add(presented)
      }
      issued++
      return Response.json({ ...baseToken, access_token: `access-${issued}`, refresh_token: `rt-${issued}` })
    })
    const { url, flow } = await login.begin()
    const cookie = await login.finish(flow, new URL(url).searchParams.get("state"), "code")
    const user = await login.identify(cookie)
    const linked = await login.account(user.id, undefined, "sender")
    const senderRevision = linked.senderRevision ?? linked.revision

    // The rotation spends rt-1 and the "process" dies before saving rt-2.
    now += 550_000
    armed = true
    await assert.rejects(login.account(user.id, senderRevision, "sender"), /simulated crash/)
    armed = false

    // The replay is refused, but the recorded claim tells the truth: this was
    // an interrupted refresh through no action of the user's own.
    await assert.rejects(login.account(user.id, senderRevision, "sender"), SignInRequired)
    const status = await login.grantStatus(user.id)
    assert.equal(status?.active, false)
    assert.equal(status?.reason, "interrupted")
    assert.equal(await login.hasActiveGrant(user.id, senderRevision, "binding"), true)

    // One sign-in recovers the account and the link.
    const again = await login.begin()
    await login.finish(again.flow, new URL(again.url).searchParams.get("state"), "code")
    assert.equal(await login.hasActiveGrant(user.id, senderRevision, "sender"), true)
  })

  it("the newest sign-in is reachable by subject, so a link parked under an older team can heal", async (t) => {
    const store = new MemoryStore()
    const login = new GatewayLogin(config, store)
    let now = Date.now()
    t.mock.method(Date, "now", () => now)
    let team = "engineering"
    t.mock.method(globalThis, "fetch", async (destination: string, init: RequestInit) => {
      if (destination === `${issuer}/revoke`) return new Response()
      assert.equal(destination, `${issuer}/token`)
      const body = init.body as URLSearchParams
      if (body.get("grant_type") === "authorization_code") return Response.json({ ...baseToken, team_id: team })
      return invalidGrant()
    })
    const signIn = async () => {
      const { url, flow } = await login.begin()
      return login.finish(flow, new URL(url).searchParams.get("state"), "code")
    }

    const first = await login.identify(await signIn())
    const linked = await login.account(first.id, undefined, "sender")
    const senderRevision = linked.senderRevision ?? linked.revision
    now += 550_000
    await assert.rejects(login.account(first.id, senderRevision, "sender"), SignInRequired)

    // The user does what the old message said — signs in with the same account —
    // but their team changed, which creates a new team-scoped Moyai account.
    team = "sales"
    const second = await login.identify(await signIn())
    assert.notEqual(second.id, first.id)
    assert.equal(second.subject, first.subject)

    // The old account stays parked; the subject now resolves to the usable one.
    assert.equal(await login.hasActiveGrant(first.id, senderRevision, "sender"), false)
    const healed = await login.accountForSubject(first.subject!)
    assert.equal(healed?.user.id, second.id)
    assert.equal(healed?.user.teamId, "sales")

    // A subject never resolves to an account that cannot work.
    now += 550_000
    await assert.rejects(login.account(second.id, healed!.senderRevision ?? healed!.revision, "sender"), SignInRequired)
    assert.equal(await login.accountForSubject(first.subject!), undefined)
  })
})
