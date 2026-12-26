import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { SessionSchema, type GatewayMcpServer } from "@moyai/shared"
import { MemoryStore, PostgresStore, type Store } from "../db/store.js"
import { ConnectorOAuth, pkceChallenge, type ConnectorConnected, type PendingConnectorCard } from "./connector-oauth.js"
import type { LiteLLMGateway, McpAuthStatus, McpOAuthToken } from "./litellm.js"
import type { DelegatedGatewayLogin } from "./login.js"

const publicUrl = "https://moyai.example"

// Sealing is already covered by login tests; here a reversible stand-in keeps assertions readable.
const login = {
  seal: (purpose: string, value: object) => Buffer.from(JSON.stringify([purpose, value])).toString("base64url"),
  open: <T,>(purpose: string, sealed?: string | null): T | null => {
    if (!sealed) return null
    try {
      const [boundPurpose, value] = JSON.parse(Buffer.from(sealed, "base64url").toString()) as [string, T]
      return boundPurpose === purpose ? value : null
    } catch {
      return null
    }
  },
} as unknown as DelegatedGatewayLogin

interface FakeGatewayCalls {
  authorize: Array<{ userId: string; serverId: string; redirectUri: string; state: string; codeChallenge: string }>
  exchange: Array<{ userId: string; serverId: string; code: string; redirectUri: string; codeVerifier: string; clientId?: string }>
  stored: Array<{ userId: string; serverId: string; token: McpOAuthToken }>
}

function fakeGateway(options: {
  servers?: GatewayMcpServer[]
  status?: (serverId: string) => McpAuthStatus | null
  token?: McpOAuthToken
  clientId?: string
} = {}) {
  const calls: FakeGatewayCalls = { authorize: [], exchange: [], stored: [] }
  const gateway = {
    listMcpServers: async () => options.servers ?? [{ id: "linear-1", name: "Linear", authType: "oauth2" }],
    mcpAuthStatus: async (_userId: string, serverId: string) => options.status?.(serverId) ?? null,
    mcpAuthorizeLocation: async (userId: string, serverId: string, params: {
      redirectUri: string; sealState: (clientId?: string) => string; codeChallenge: string
    }) => {
      const state = params.sealState(options.clientId)
      calls.authorize.push({ userId, serverId, redirectUri: params.redirectUri, state, codeChallenge: params.codeChallenge })
      return `https://provider.example/authorize?state=${encodeURIComponent(state)}`
    },
    mcpExchangeCode: async (userId: string, serverId: string, params: { code: string; redirectUri: string; codeVerifier: string; clientId?: string }) => {
      calls.exchange.push({ userId, serverId, ...params })
      return options.token ?? { access_token: "token-1" }
    },
    mcpStoreCredential: async (userId: string, serverId: string, token: McpOAuthToken) => {
      calls.stored.push({ userId, serverId, token })
    },
  } as unknown as LiteLLMGateway
  return { gateway, calls }
}

function card(overrides: Partial<PendingConnectorCard> = {}): PendingConnectorCard {
  return {
    installation: "install-1", channel: "C1", ts: "100.1", threadTs: "99.1",
    sessionId: "session-1", originRunId: "run-1", teamId: null, linkId: "link-1", senderId: "U1",
    expiresAt: Date.now() + 60_000, ...overrides,
  }
}

async function waitingSession(store: Store, id: string) {
  const now = new Date().toISOString()
  await store.createSession(SessionSchema.parse({
    id, userId: "user-1", teamId: null, title: "Waiting", harnessId: "codex",
    modelId: "test-model", blueprintId: "test", createdAt: now, updatedAt: now, lastActiveAt: now,
  }))
}

describe("connector OAuth", () => {
  it("matches the public S256 test vector from RFC 7636 Appendix B", () => {
    assert.equal(pkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
      "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM")
  })

  it("begins only for visible OAuth servers and binds the state to the account", async () => {
    const { gateway, calls } = fakeGateway({ servers: [
      { id: "linear-1", name: "Linear", authType: "oauth2" },
      { id: "keys-1", name: "ApiKeyServer", authType: "api_key" },
    ] })
    let expectedChallenge = ""
    const capture = {
      ...login,
      seal(purpose: string, payload: object) {
        // Check the original random PKCE pair independently of opening the sealed browser state.
        expectedChallenge = pkceChallenge((payload as { verifier: string }).verifier)
        return login.seal(purpose, payload)
      },
    }
    const flow = new ConnectorOAuth(new MemoryStore(), gateway, capture, publicUrl)
    await assert.rejects(flow.begin("user-1", "missing"), { statusCode: 404 })
    await assert.rejects(flow.begin("user-1", "keys-1"), /does not use a per-user OAuth/)
    const location = await flow.begin("user-1", "linear-1")
    assert.match(location, /^https:\/\/provider\.example\/authorize/)
    const request = calls.authorize[0]!
    assert.equal(request.redirectUri, publicUrl + flow.callbackPath)
    const state = login.open<{ userId: string; serverId: string; verifier: string }>("mcp-oauth", request.state)
    assert.equal(state?.userId, "user-1")
    assert.equal(state?.serverId, "linear-1")
    assert.match(request.codeChallenge, /^[A-Za-z0-9_-]{43}$/)
    assert.equal(request.codeChallenge, expectedChallenge)
    assert.notEqual(request.codeChallenge, state!.verifier)
  })

  it("allows dotted aliases and spaces but never multiple Slack header targets", async () => {
    const { gateway, calls } = fakeGateway({ servers: [
      { id: "team.docs v2", name: "Docs", authType: "oauth2" },
      { id: "docs,extra", name: "Multiple", authType: "oauth2" },
    ] })
    const flow = new ConnectorOAuth(new MemoryStore(), gateway, login, publicUrl)
    assert.match(flow.startPath("team.docs v2"), /team\.docs%20v2/)
    await flow.begin("user-1", "team.docs v2")
    assert.equal(calls.authorize[0].serverId, "team.docs v2")
    await assert.rejects(flow.prepareCard("user-1", "Multiple"), /Connect it from Connectors/)
  })

  it("completes once per state, for the signed-in account only, and stores the credential", async () => {
    // The gateway issued a client ID at registration; it must ride the sealed state to the exchange.
    const { gateway, calls } = fakeGateway({ clientId: "client-1" })
    const store = new MemoryStore()
    const flow = new ConnectorOAuth(store, gateway, login, publicUrl)
    const events: ConnectorConnected[] = []
    flow.onConnected(async event => { events.push(event) })
    await flow.begin("user-1", "linear-1")
    const state = calls.authorize[0]!.state
    await assert.rejects(flow.complete("user-2", "code-1", state), { statusCode: 403 })
    await waitingSession(store, "session-1")
    await flow.notePending("user-1", "linear-1", card())
    const { server } = await flow.complete("user-1", "code-1", state)
    assert.equal(server.name, "Linear")
    assert.deepEqual(calls.exchange[0], {
      userId: "user-1", serverId: "linear-1", code: "code-1",
      redirectUri: publicUrl + flow.callbackPath,
      codeVerifier: login.open<{ verifier: string }>("mcp-oauth", state)!.verifier,
      clientId: "client-1",
    })
    assert.equal(calls.stored.length, 1)
    assert.equal(events.length, 1)
    assert.equal(events[0]!.pending.length, 1)
    assert.equal(events[0]!.pending[0]!.sessionId, "session-1")
    // The state and the pending card are both single-use.
    await assert.rejects(flow.complete("user-1", "code-1", state), /already used/)
    await flow.begin("user-1", "linear-1")
    await flow.complete("user-1", "code-2", calls.authorize[1]!.state)
    assert.equal(events[1]!.pending.length, 0)
  })

  it("rejects expired or foreign state and skips storing when the gateway already stored it", async (t) => {
    const token: McpOAuthToken = { access_token: "token-2", litellm_credential_stored: true }
    const { gateway, calls } = fakeGateway({ token })
    const flow = new ConnectorOAuth(new MemoryStore(), gateway, login, publicUrl)
    await assert.rejects(flow.complete("user-1", "code", "not-a-state"), /expired/)
    await flow.begin("user-1", "linear-1")
    const state = calls.authorize[0]!.state
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 11 * 60_000 })
    await assert.rejects(flow.complete("user-1", "code", state), /expired/)
    t.mock.timers.reset()
    await flow.begin("user-1", "linear-1")
    await flow.complete("user-1", "code", calls.authorize[1]!.state)
    assert.equal(calls.stored.length, 0)
  })

  it("decorates only OAuth servers with this account's credential state", async () => {
    const { gateway } = fakeGateway({
      servers: [
        { id: "a", name: "A", authType: "oauth2" },
        { id: "b", name: "B", authType: "oauth2" },
        { id: "c", name: "C", authType: "oauth2" },
        { id: "d", name: "D", authType: "api_key" },
        { id: "e", name: "E" },
      ],
      status: serverId => serverId === "a" ? { has_credential: true, is_expired: false }
        : serverId === "b" ? { has_credential: true, is_expired: true }
          : serverId === "c" ? { has_credential: false, is_expired: false } : null,
    })
    const flow = new ConnectorOAuth(new MemoryStore(), gateway, login, publicUrl)
    const servers = await flow.serversFor("user-1")
    assert.deepEqual(servers.map(server => server.authStatus), ["connected", "expired", "needs_auth", undefined, undefined])
  })

  it("keeps a card that expires during consent and skips deleted sessions", async t => {
    const database = process.env.MOYAI_TEST_DATABASE_URL
    const store = database ? new PostgresStore(database) : new MemoryStore()
    if (store instanceof PostgresStore) {
      await store.init()
      t.after(() => store.close())
    }
    const { gateway, calls } = fakeGateway()
    const flow = new ConnectorOAuth(store, gateway, login, publicUrl)
    const live = crypto.randomUUID()
    const deleted = crypto.randomUUID()
    const now = Date.now()
    t.mock.timers.enable({ apis: ["Date"], now })
    for (const sessionId of [live, deleted]) {
      await waitingSession(store, sessionId)
      await flow.notePending("user-1", "linear-1", card({ sessionId, ts: sessionId }))
    }
    await flow.begin("user-1", "linear-1")
    await store.deleteSession(deleted)
    t.mock.timers.tick(90_000)
    await flow.complete("user-1", "code", calls.authorize[0]!.state)
    assert.equal((await store.sessionWakes({ sessionId: live })).length, 1)
    assert.equal((await store.sessionWakes({ sessionId: deleted })).length, 0)
    await store.deleteSession(live)
  })

  it("recovers late Slack delivery despite a failed wake and unavailable status, without duplicates", async t => {
    let available = true
    const { gateway, calls } = fakeGateway({ status: () => {
      if (!available) throw new Error("Status unavailable")
      return { has_credential: false, is_expired: false }
    } })
    const store = new MemoryStore()
    const flow = new ConnectorOAuth(store, gateway, login, publicUrl)
    await waitingSession(store, "session-1")
    // A previous sign-in should not authorize a new card after disconnection.
    await flow.begin("user-1", "linear-1")
    await flow.complete("user-1", "code", calls.authorize[0]!.state)
    const prepared = await flow.prepareCard("user-1", "Linear")
    assert.ok(prepared?.completion)
    await flow.begin("user-1", "linear-1")
    await flow.complete("user-1", "code", calls.authorize[1]!.state)
    available = false
    t.mock.method(store, "saveWake", async () => { throw new Error("busy") }, { times: 1 })
    const delivered = () => flow.notePending("user-1", "linear-1", card(), prepared.completion, "Linear")
    await assert.rejects(delivered(), /busy/)
    await delivered()
    await delivered()
    await flow.begin("user-1", "linear-1")
    await flow.complete("user-1", "code", calls.authorize[2]!.state)
    await flow.notePending("user-1", "linear-1", card({ ts: "101.0" }), prepared.completion, "Linear")
    assert.equal((await store.sessionWakes({ sessionId: "session-1" })).length, 1)
  })

  it("queues concurrent cards once per session, even across simultaneous completions", async () => {
    const { gateway, calls } = fakeGateway()
    const store = new MemoryStore()
    const flow = new ConnectorOAuth(store, gateway, login, publicUrl)
    await Promise.all(["first", "second"].map(async sessionId => {
      await waitingSession(store, sessionId)
      await flow.notePending("user-1", "linear-1", card({ sessionId, ts: sessionId }))
      await flow.begin("user-1", "linear-1")
    }))
    await Promise.all(calls.authorize.map(({ state }) => flow.complete("user-1", "code", state)))
    for (const sessionId of ["first", "second"]) {
      const wakes = await store.sessionWakes({ sessionId })
      assert.deepEqual(wakes.map(wake => wake.connectorId), ["linear-1"])
    }
  })

  it("resumes every unexpired conversation once even after more than five cards", async () => {
    const { gateway, calls } = fakeGateway()
    const store = new MemoryStore()
    const flow = new ConnectorOAuth(store, gateway, login, publicUrl)
    await flow.notePending("user-1", "linear-1", card({ ts: "1.0", expiresAt: Date.now() - 1 }))
    for (let i = 2; i <= 8; i++) {
      await waitingSession(store, `session-${i}`)
      await flow.notePending("user-1", "linear-1", card({ ts: `${i}.0`, sessionId: `session-${i}` }))
    }
    await flow.notePending("user-1", "linear-1", card({ ts: "9.0", sessionId: "session-2", originRunId: "newest" }))
    await flow.begin("user-1", "linear-1")
    await flow.complete("user-1", "code", calls.authorize[0]!.state)
    assert.equal((await store.sessionWakes({ sessionId: "session-1" })).length, 0)
    for (let i = 2; i <= 8; i++) {
      const wakes = await store.sessionWakes({ sessionId: `session-${i}` })
      assert.equal(wakes.length, 1)
      if (i === 2) assert.equal(wakes[0].originRunId, "newest")
    }
  })
})
