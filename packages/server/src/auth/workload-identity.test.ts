import assert from "node:assert/strict"
import { createPublicKey, verify, type JsonWebKey } from "node:crypto"
import { describe, it } from "node:test"
import type { Session } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { MemoryStore, type Store } from "../db/store.js"
import { createServer } from "../index.js"
import { WarmEndpointPoolProvider } from "../runtime/opensandbox.js"
import { createWorkloadIdentity, WorkloadIdentity, WorkloadTokenDenied } from "./workload-identity.js"

const SECRET = "workload-identity-test-secret-0123456789"

function testConfig(env: Record<string, string> = {}) {
  return loadConfig({
    MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false",
    MOYAI_PUBLIC_URL: "https://moyai.example.test", MOYAI_SESSION_SECRET: SECRET,
    MOYAI_WORKLOAD_IDENTITY: "true", ...env,
  })
}

async function activeTurnFixture(store: Store, { sessionId = "sess-1", runId = "run-1" } = {}) {
  const now = new Date().toISOString()
  await store.createSession({
    id: sessionId, title: "t", userId: "alex", teamId: null, folderId: null, parentSessionId: null,
    linkedFromSessionId: null, botId: null, harnessId: "claude-code", blueprintId: "default", modelId: "m",
    runtimeProfile: "portable", status: "running", nativeSessionId: null, sandboxId: "sb-1", sandboxEndpoint: null,
    writerEpoch: 2, latestCheckpointKey: null, latestEventSeq: 0, lastActiveAt: now, createdAt: now, updatedAt: now,
  } satisfies Session)
  await store.createRun({
    id: runId, sessionId, operationKey: `op-${runId}`, status: "running", prompt: "p", harnessId: "claude-code",
    modelId: "m", sandboxId: "sb-1", writerEpoch: 2, traceId: null, error: null,
    startedAt: now, finishedAt: null,
  })
}

const binding = {
  sessionId: "sess-1", runId: "run-1", userId: "alex", writerEpoch: 2, sandboxId: "sb-1",
  userEmail: "alex@example.test", teamId: "team-a",
}

function decodeSegment<T>(segment: string): T {
  return JSON.parse(Buffer.from(segment, "base64url").toString("utf8")) as T
}

async function verifyAgainstJwks(identity: WorkloadIdentity, token: string) {
  const [header, payload, signature] = token.split(".")
  const decodedHeader = decodeSegment<{ alg: string; kid: string; typ: string }>(header)
  const { keys } = await identity.jwks()
  const jwk = keys.find(key => key.kid === decodedHeader.kid)
  assert.ok(jwk, "token kid is published in the JWKS")
  const verified = verify("sha256", Buffer.from(`${header}.${payload}`),
    createPublicKey({ key: jwk as JsonWebKey, format: "jwk" }), Buffer.from(signature, "base64url"))
  assert.equal(verified, true)
  return { header: decodedHeader, claims: decodeSegment<Record<string, unknown>>(payload) }
}

describe("workload identity issuer", () => {
  it("is disabled by default", () => {
    assert.equal(createWorkloadIdentity(loadConfig({
      MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_PUBLIC_URL: "https://moyai.example.test", MOYAI_SESSION_SECRET: SECRET,
    }), new MemoryStore()), undefined)
  })

  it("rejects the default session secret and non-https issuers", () => {
    assert.throws(() => new WorkloadIdentity(loadConfig({
      MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_PUBLIC_URL: "https://moyai.example.test", MOYAI_WORKLOAD_IDENTITY: "true",
    }), new MemoryStore()), /MOYAI_SESSION_SECRET/)
    assert.throws(() => new WorkloadIdentity(testConfig({ MOYAI_PUBLIC_URL: "http://moyai.example.test" }), new MemoryStore()),
      /https/)
    assert.ok(new WorkloadIdentity(testConfig({ MOYAI_PUBLIC_URL: "http://localhost:8787" }), new MemoryStore()))
  })

  it("mints RS256 tokens that verify against its own persisted JWKS", async () => {
    const store = new MemoryStore()
    const identity = new WorkloadIdentity(testConfig(), store)
    const { token, expiresAt } = await identity.mint(binding, "sts.amazonaws.com", ["user_id"])
    const { header, claims } = await verifyAgainstJwks(identity, token)
    assert.equal(header.alg, "RS256")
    assert.equal(claims.iss, "https://moyai.example.test")
    assert.equal(claims.aud, "sts.amazonaws.com")
    assert.equal(claims.sub, "user_id:alex")
    assert.equal(claims.session_id, "sess-1")
    assert.equal(claims.run_id, "run-1")
    assert.equal(claims.user_email, "alex@example.test")
    assert.equal(claims.team_id, "team-a")
    assert.equal((claims.exp as number) - (claims.iat as number), 300)
    assert.equal(expiresAt, (claims.exp as number) * 1000)

    // A second instance (another replica) signs with the same persisted key.
    const replica = new WorkloadIdentity(testConfig(), store)
    const again = await replica.mint(binding, "sts.amazonaws.com", ["user_id", "session_id"])
    const verified = await verifyAgainstJwks(identity, again.token)
    assert.equal(verified.claims.sub, "user_id:alex session_id:sess-1")
  })

  it("converges replicas racing on first-use key creation onto one signing key", async () => {
    const store = new MemoryStore()
    const a = new WorkloadIdentity(testConfig(), store)
    const b = new WorkloadIdentity(testConfig(), store)
    // Both replicas initialize concurrently against an empty store.
    const [first, second] = await Promise.all([
      a.mint(binding, "aud", ["user_id"]),
      b.mint(binding, "aud", ["user_id"]),
    ])
    const kid = (token: string) => JSON.parse(Buffer.from(token.split(".")[0], "base64url").toString()).kid as string
    assert.equal(kid(first.token), kid(second.token))
    const { keys } = await a.jwks()
    assert.equal(keys.length, 1)
    assert.equal(keys[0].kid, kid(first.token))
    await verifyAgainstJwks(b, first.token)
    await verifyAgainstJwks(a, second.token)
  })

  it("rejects subject claims whose values cannot form an unambiguous subject", async () => {
    const identity = new WorkloadIdentity(testConfig(), new MemoryStore())
    // A space inside one value could impersonate another key:value combination.
    await assert.rejects(
      identity.mint({ ...binding, teamId: "team a user_id:root" }, "aud", ["team_id"]),
      (error: unknown) => error instanceof WorkloadTokenDenied && error.statusCode === 400,
    )
    // The same value is still fine as an ordinary claim when not part of the subject.
    const { claims } = await identity.mint({ ...binding, teamId: "team a user_id:root" }, "aud", ["user_id"])
    assert.equal(claims.team_id, "team a user_id:root")
    assert.equal(claims.sub, "user_id:alex")
  })

  it("rejects subjects built from claims the session does not have", async () => {
    const identity = new WorkloadIdentity(testConfig(), new MemoryStore())
    await assert.rejects(
      identity.mint({ ...binding, teamId: undefined }, "aud", ["team_id"]),
      (error: unknown) => error instanceof WorkloadTokenDenied && error.statusCode === 400,
    )
  })

  it("redeems a turn capability only while the exact run is the active writer", async () => {
    const store = new MemoryStore()
    const identity = new WorkloadIdentity(testConfig(), store)
    await activeTurnFixture(store)
    const { capability } = identity.turnGrant(binding)
    const issued = await identity.issueTurnToken(capability, "sts.amazonaws.com")
    const { claims } = await verifyAgainstJwks(identity, issued.token)
    assert.equal(claims.sub, "user_id:alex")

    await assert.rejects(identity.issueTurnToken("not-a-capability", "aud"), WorkloadTokenDenied)
    // A stale writer epoch (session moved on) stops redemption.
    await store.updateSession("sess-1", { writerEpoch: 3 })
    await assert.rejects(identity.issueTurnToken(capability, "aud"), WorkloadTokenDenied)
    await store.updateSession("sess-1", { writerEpoch: 2 })
    await identity.issueTurnToken(capability, "aud")
    // An approval prompt pauses the run without ending the turn; credentials keep refreshing.
    await store.updateRun("run-1", { status: "waiting_approval" })
    await identity.issueTurnToken(capability, "aud")
    // A finished run stops redemption.
    await store.updateRun("run-1", { status: "completed", finishedAt: new Date().toISOString() })
    await assert.rejects(identity.issueTurnToken(capability, "aud"), WorkloadTokenDenied)
  })

  it("follows the directory's current team and disabled state when issuing tokens", async () => {
    const store = new MemoryStore()
    const config = testConfig({ MOYAI_AUTH_MODE: "proxy", MOYAI_AUTH_PROXY_SECRET: "proxy-secret-32-characters-long!" })
    const identity = new WorkloadIdentity(config, store)
    await activeTurnFixture(store)
    await store.createUser({
      id: "alex", email: "alex@example.test", name: "Alex", role: "member", teamId: "team-a", passwordHash: null,
      disabled: false, sessionEpoch: 0, grantIds: [], createdAt: new Date().toISOString(), lastSignInAt: null,
    })
    // The sealed grant carries the team from turn start…
    const { capability } = identity.turnGrant(binding)
    const first = await identity.issueTurnToken(capability, "aud", ["team_id"])
    assert.equal(first.claims.team_id, "team-a")
    // …but an administrator moving or disabling the owner changes the very next token.
    await store.updateUser("alex", { teamId: "team-b" })
    const second = await identity.issueTurnToken(capability, "aud", ["team_id"])
    assert.equal(second.claims.team_id, "team-b")
    assert.equal(second.claims.sub, "team_id:team-b")
    await store.updateUser("alex", { disabled: true })
    await assert.rejects(identity.issueTurnToken(capability, "aud"), WorkloadTokenDenied)
  })

  it("serves public discovery, JWKS and the capability-authenticated token endpoint", async t => {
    // Proxy mode: /api routes otherwise require the identity proxy, so this also
    // proves the token endpoint authenticates by capability, not browser session.
    const { app, store, close } = await createServer({
      config: testConfig({ MOYAI_AUTH_MODE: "proxy", MOYAI_AUTH_PROXY_SECRET: "proxy-secret-32-characters-long!" }),
      sandboxes: new WarmEndpointPoolProvider([]),
    })
    t.after(close)

    const discovery = await app.inject({ method: "GET", url: "/.well-known/openid-configuration" })
    assert.equal(discovery.statusCode, 200)
    const metadata = JSON.parse(discovery.body)
    assert.equal(metadata.issuer, "https://moyai.example.test")
    assert.equal(metadata.jwks_uri, "https://moyai.example.test/.well-known/jwks.json")
    assert.deepEqual(metadata.id_token_signing_alg_values_supported, ["RS256"])

    const jwks = await app.inject({ method: "GET", url: "/.well-known/jwks.json" })
    assert.equal(jwks.statusCode, 200)
    const { keys } = JSON.parse(jwks.body)
    assert.equal(keys.length, 1)
    assert.equal(keys[0].kty, "RSA")
    assert.equal(keys[0].alg, "RS256")
    assert.ok(keys[0].n && keys[0].e && keys[0].kid)
    assert.equal(keys[0].d, undefined, "JWKS must never expose private key material")

    await activeTurnFixture(store)
    // Proxy mode uses the user directory, so the owner must be an active member.
    await store.createUser({
      id: "alex", email: "alex@example.test", name: "Alex", role: "member", teamId: null, passwordHash: null,
      disabled: false, sessionEpoch: 0, grantIds: [], createdAt: new Date().toISOString(), lastSignInAt: null,
    })
    const config = testConfig({ MOYAI_AUTH_MODE: "proxy", MOYAI_AUTH_PROXY_SECRET: "proxy-secret-32-characters-long!" })
    const identity = new WorkloadIdentity(config, store)
    const { capability } = identity.turnGrant(binding)

    assert.equal((await app.inject({ method: "GET", url: "/api/sessions" })).statusCode, 401)
    const minted = await app.inject({
      method: "POST", url: "/api/internal/workload-identity/token",
      payload: { capability, audience: "sts.amazonaws.com", subjectKeys: ["user_id", "session_id"] },
    })
    assert.equal(minted.statusCode, 200)
    const { token } = JSON.parse(minted.body)
    const { claims } = await verifyAgainstJwks(identity, token)
    assert.equal(claims.sub, "user_id:alex session_id:sess-1")

    const denied = await app.inject({
      method: "POST", url: "/api/internal/workload-identity/token",
      payload: { capability: "forged", audience: "sts.amazonaws.com" },
    })
    assert.equal(denied.statusCode, 403)
    const invalid = await app.inject({
      method: "POST", url: "/api/internal/workload-identity/token",
      payload: { capability, audience: "has space" },
    })
    assert.equal(invalid.statusCode, 400)
  })

  it("keeps the issuer endpoints off when the feature is disabled", async t => {
    const { app, close } = await createServer({
      config: loadConfig({
        MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false",
        MOYAI_PUBLIC_URL: "https://moyai.example.test", MOYAI_SESSION_SECRET: SECRET,
      }),
      sandboxes: new WarmEndpointPoolProvider([]),
    })
    t.after(close)
    assert.equal((await app.inject({ method: "GET", url: "/.well-known/jwks.json" })).statusCode, 404)
    assert.equal((await app.inject({
      method: "POST", url: "/api/internal/workload-identity/token",
      payload: { capability: "x", audience: "aud" },
    })).statusCode, 404)
  })
})
