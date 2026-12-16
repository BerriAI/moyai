import assert from "node:assert/strict"
import { createHmac, randomUUID } from "node:crypto"
import { test, type TestContext } from "node:test"
import { setImmediate } from "node:timers/promises"
import fastifyCookie from "@fastify/cookie"
import { slackUserScopes } from "@moyai/shared"
import { WebClient } from "@slack/web-api"
import Fastify from "fastify"
import { signSessionToken, type AuthUser } from "../auth/auth.js"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { SignInRequired } from "../gateway/login.js"
import { registerSlackRoutes } from "../routes/slack.js"
import { SecretBox, WorkspaceError, type WorkspaceSessions } from "../workspace/messages.js"
import { accountCallback } from "./accounts.js"
import { SlackWorkspace } from "./workspace.js"

const alice: AuthUser = { id: "alice", name: "Alice", role: "member", teamId: "one", email: "alice@example.com" }
const bob: AuthUser = { ...alice, id: "bob", name: "Bob", email: "bob@example.com" }
const actor = (user: AuthUser) => ({ userId: user.id, teamId: user.teamId })
const config = loadConfig({
  MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false", MOYAI_PUBLIC_URL: "https://example.com",
  MOYAI_SESSION_SECRET: randomUUID(), SLACK_SIGNING_SECRET: randomUUID(), SLACK_CLIENT_ID: "fake-app", SLACK_CLIENT_SECRET: randomUUID(),
})

async function setup(t: TestContext) {
  const store = new MemoryStore()
  const users = new Map([alice, bob].map(user => [user.id, { user, revision: "first" }]))
  const disabled = new Set<string>()
  const login = {
    async account(id: string) {
      const account = users.get(id)
      if (!account) throw new SignInRequired()
      return account
    },
    async hasActiveGrant(id: string, revision?: string) { return users.get(id)?.revision === revision },
  }
  const sessions: WorkspaceSessions = {
    async createSession() { throw new Error("Unexpected session") },
    async startTurn() { throw new Error("Unexpected turn") },
    watchEvents() { throw new Error("Unexpected watcher") },
  }
  const replica = () => new SlackWorkspace(
    store, config, sessions, login,
    async () => ({ workspaceId: "T1", botUserId: "UBOT", workspace: "Example", bot: "Moyai" }),
    async () => ({ botToken: "fake-bot" }),
    undefined, async () => {}, undefined, undefined, async id => !disabled.has(id),
  )
  const workspace = replica()
  const { url, stateCookie } = await workspace.startOAuth("admin")
  await workspace.completeOAuth("admin", "install", new URL(url).searchParams.get("state")!, stateCookie)
  const settings = (await workspace.current())!
  const slack = {
    team: "T1", scopes: slackUserScopes, identity: "", bot: false, expired: false, revoked: false,
    exchanges: 0, refreshes: 0, revocations: 0,
    beforeExchange: async () => {},
  }
  t.mock.method(WebClient.prototype, "apiCall", async function (this: WebClient, method: string, args: Record<string, string>) {
    if (method === "oauth.v2.user.access") {
      await slack.beforeExchange()
      const refresh = args.grant_type === "refresh_token"
      if (refresh) slack.refreshes++
      else slack.exchanges++
      const id = refresh ? args.refresh_token.split(":")[1] : args.code
      return {
        ok: true, team: { id: slack.team }, user_id: id, scope: slack.scopes.join(","),
        access_token: `fake:${id}:${refresh ? "rotated" : "initial"}`, refresh_token: `renew:${id}`,
        expires_in: !refresh && slack.expired ? 1 : 43_200,
      }
    }
    const id = this.token?.split(":")[1]
    if (method === "auth.test") return {
      ok: !slack.revoked, team_id: "T1", user: id?.toLowerCase(), user_id: slack.identity || id,
      bot_id: slack.bot ? "B1" : undefined,
    }
    if (method === "auth.revoke") { slack.revocations++; return { ok: true } }
    if (method === "conversations.list") return { ok: true, channels: [{ id: `private-${id}` }] }
    throw new Error("Unexpected Slack API call")
  })
  const app = Fastify({ logger: false })
  await app.register(fastifyCookie)
  registerSlackRoutes(app, config, workspace)
  t.after(() => app.close())
  const auth = (user: AuthUser) => ({ authorization: `Bearer ${signSessionToken(user, config.sessionSecret)}` })
  const start = async (user = alice) => {
    const result = await app.inject({ method: "POST", url: "/api/integrations/slack/oauth/start", headers: auth(user), payload: { allowTools: true } })
    assert.equal(result.statusCode, 200)
    const authorize = new URL(result.json().url)
    assert.equal(authorize.pathname, "/oauth/v2_user/authorize")
    assert.equal(authorize.searchParams.get("team"), settings.workspaceId)
    assert.equal(authorize.searchParams.get("redirect_uri"), workspace.accounts.redirectUrl)
    assert.equal(authorize.searchParams.get("scope"), slackUserScopes.join(","))
    const state = authorize.searchParams.get("state")!
    const header = String(result.headers["set-cookie"])
    assert.match(header, /HttpOnly; Secure; SameSite=Lax/)
    const cookie = header.split(";")[0]
    return async (code: string, as = user, browser = cookie) => {
      const callback = await app.inject({
        url: `${accountCallback}?code=${code}&state=${state}`, headers: { ...auth(as), cookie: browser },
      })
      assert.equal(callback.statusCode, 302)
      return callback.headers.location?.split("=")[1]
    }
  }
  const signed = async (event: object, valid = true) => {
    const payload = JSON.stringify({ type: "event_callback", team_id: "T1", event })
    const timestamp = String(Math.floor(Date.now() / 1000))
    const signature = createHmac("sha256", valid ? config.slackApp!.signingSecret : randomUUID()).update(`v0:${timestamp}:${payload}`).digest("hex")
    const response = await app.inject({ method: "POST", url: "/hooks/slack/events", payload,
      headers: { "content-type": "application/json", "x-slack-request-timestamp": timestamp, "x-slack-signature": `v0=${signature}` },
    })
    await setImmediate()
    return response.statusCode
  }
  return { app, workspace, accounts: workspace.accounts, replica, start, auth, store, settings, slack, users, disabled, signed }
}

test("personal OAuth verifies both identities, consumes state once and isolates the two users' channel lists", async t => {
  const { app, auth, accounts, start, settings, store, slack } = await setup(t)
  const callback = await start()
  assert.equal(await callback("UA", bob), "failed")
  assert.equal(await callback("UA", { ...alice, teamId: "other" }), "failed")
  assert.equal(await callback("UA", alice, ""), "failed")
  assert.equal(slack.exchanges, 0)
  assert.equal(await callback("UA"), "linked")
  assert.equal(await callback("UA"), "failed")
  assert.equal(slack.exchanges, 1)
  assert.equal(await (await start(bob))("UB"), "linked")
  const one = (await accounts.binding(actor(alice)))!
  const two = (await accounts.binding(actor(bob), "UB"))!
  assert.equal(await accounts.binding(actor(alice), "UB"), null)
  assert.equal(await accounts.binding({ ...actor(alice), teamId: "other" }), null)
  for (const binding of [one, two]) {
    const clients = await accounts.clients(binding)
    assert.equal(clients.bot.token, settings.botToken)
    const channels = await clients.user!.conversations.list()
    assert.equal(channels.channels?.[0].id, `private-${binding.senderId}`)
  }
  const status = await app.inject({ url: "/api/integrations/slack", headers: auth(alice) })
  assert.deepEqual(status.json().account, { senderId: "UA", displayName: "ua", authorized: true, allowTools: true, revision: one.linkId })
  for (const data of [status.body, JSON.stringify(one), JSON.stringify(await store.listGatewayGrants("slack:"))]) {
    assert.doesNotMatch(data, /fake:UA|renew:UA|fake-bot/)
  }
  const unlink = (user: AuthUser) => app.inject({
    method: "DELETE", url: "/api/integrations/slack/link", headers: auth(user), payload: { senderId: "UA", revision: one.linkId },
  })
  assert.equal((await unlink(bob)).statusCode, 409)
  assert.equal((await unlink(alice)).statusCode, 200)
  assert.equal(slack.revocations, 1)
  await assert.rejects(accounts.clients(one), WorkspaceError)
  assert.ok((await accounts.clients(two)).user)
})

test("a wrong workspace, a bot, missing scopes or a different Slack person cannot take over a link", async t => {
  const { start, accounts, slack, workspace, settings } = await setup(t)
  for (const invalid of [{ team: "T2" }, { bot: true }, { scopes: ["channels:read"] }, { identity: "UB" }]) {
    const original = { ...slack }
    Object.assign(slack, invalid)
    assert.equal(await (await start())("UA"), "failed")
    assert.equal(await accounts.binding(actor(alice)), null)
    Object.assign(slack, original)
  }
  const pending = await workspace.messages.issueProfileLink(settings.installation, "UA", Date.now() + 60_000)
  await workspace.messages.confirmProfileLink(settings.installation, "UA", pending!.nonce, alice)
  const profile = (await accounts.binding(actor(alice)))!
  assert.equal((await accounts.clients(profile)).user, undefined)
  assert.equal(await (await start())("UB"), "failed")
  assert.equal(await (await start(bob))("UA"), "failed")
  assert.equal(await (await start())("UA"), "linked")
  await assert.rejects(accounts.clients(profile), WorkspaceError)
})

test("refresh is serialized across replicas and a reconnect, login change or disabled account invalidates prior access", async t => {
  const { start, accounts, slack, users, disabled, replica } = await setup(t)
  slack.expired = true
  assert.equal(await (await start())("UA"), "linked")
  const first = (await accounts.binding(actor(alice)))!
  const clients = await Promise.all([accounts.clients(first), replica().accounts.clients(first)])
  assert.equal(slack.refreshes, 1)
  assert.ok(clients.every(({ user }) => user?.token === "fake:UA:rotated"))
  assert.equal((await accounts.binding(actor(alice)))?.linkId, first.linkId)
  assert.equal(await (await start())("UA"), "linked")
  await assert.rejects(accounts.clients(first), WorkspaceError)
  const next = (await accounts.binding(actor(alice)))!
  disabled.add(alice.id)
  await assert.rejects(accounts.clients(next), WorkspaceError)
  disabled.clear()
  const callback = await start()
  users.set(alice.id, { user: alice, revision: "second" })
  assert.equal(await callback("UA"), "failed")
  assert.equal(await accounts.binding(actor(alice)), null)
  await assert.rejects(accounts.clients(next), WorkspaceError)
  assert.equal(await (await start())("UA"), "linked")
  assert.equal(await accounts.binding({ ...actor(alice), loginRevision: "first" }), null)
  users.set(alice.id, { user: { ...alice, teamId: "another" }, revision: "second" })
  assert.equal(await accounts.binding(actor(alice)), null)
})

test("signed revocations and DM unlink invalidate queued access without reactivating an in-flight authorization", async t => {
  const { start, accounts, signed, slack } = await setup(t)
  assert.equal(await (await start())("UA"), "linked")
  const binding = (await accounts.binding(actor(alice)))!
  const revoke = { type: "tokens_revoked", tokens: { oauth: ["UA"] } }
  assert.equal(await signed(revoke), 200)
  assert.ok(await accounts.binding(actor(alice)))
  slack.revoked = true
  assert.equal(await signed(revoke, false), 401)
  assert.ok(await accounts.binding(actor(alice)))
  assert.equal(await signed(revoke), 200)
  await assert.rejects(accounts.clients(binding), WorkspaceError)
  slack.revoked = false
  assert.equal(await (await start())("UA"), "linked")
  slack.beforeExchange = async () => {
    await signed({ type: "message", channel_type: "im", channel: "D1", user: "UA", ts: "1.2", text: "unlink" })
  }
  assert.equal(await (await start())("UA"), "failed")
  assert.equal(await accounts.binding(actor(alice)), null)
})

test("preexisting DM links keep their identity until replacement and app disconnect removes all sender grants", async t => {
  const { accounts, store, workspace, start, settings, signed } = await setup(t)
  const key = `slack:sender:${settings.installation}:UA`
  const box = new SecretBox(config.sessionSecret)
  await store.updateGatewayGrant(key, async () => box.seal(key, { account: { ...actor(alice), revision: "first" } }))
  const legacy = (await accounts.binding(actor(alice)))!
  assert.equal((await accounts.clients(legacy)).user, undefined)
  await signed({ type: "message", channel_type: "im", channel: "D1", user: "UA", ts: "1.3", text: "link" })
  assert.equal((await accounts.binding(actor(alice)))?.linkId, legacy.linkId)
  assert.equal(await (await start())("UA"), "linked")
  const callback = await start()
  await workspace.saveApp(settings.revision, null)
  assert.equal(await callback("UA"), "failed")
  assert.deepEqual(await store.listGatewayGrants("slack:sender:"), [])
  await assert.rejects(accounts.clients(legacy), WorkspaceError)
})
