import assert from "node:assert/strict"
import { createPublicKey, verify, type JsonWebKey } from "node:crypto"
import { describe, it } from "node:test"
import { AutomationSchema, type Session } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { MemoryStore, type Store } from "../db/store.js"
import { createServer } from "../index.js"
import { WarmEndpointPoolProvider } from "../runtime/opensandbox.js"
import {
  createWorkloadIdentity, workloadAccessPrompt, WorkloadIdentity, WorkloadIdentityInput, WorkloadSettingsError,
  WorkloadTokenDenied,
} from "./workload-identity.js"

const SECRET = "workload-identity-test-secret-0123456789"

function testConfig(env: Record<string, string> = {}) {
  return loadConfig({
    MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false",
    MOYAI_PUBLIC_URL: "https://moyai.example.test", MOYAI_SESSION_SECRET: SECRET,
    MOYAI_WORKLOAD_IDENTITY: "true", ...env,
  })
}

async function activeTurnFixture(store: Store, { sessionId = "sess-1", runId = "run-1", userId = "alex" } = {}) {
  const now = new Date().toISOString()
  await store.createSession({
    id: sessionId, title: "t", userId, teamId: null, folderId: null, parentSessionId: null,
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
  it("is disabled by default", async () => {
    const identity = createWorkloadIdentity(loadConfig({
      MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_PUBLIC_URL: "https://moyai.example.test", MOYAI_SESSION_SECRET: SECRET,
    }), new MemoryStore())
    assert.equal(await identity.enabled(), false)
    assert.equal((await identity.view()).requirement, null)
  })

  it("rejects the default session secret and non-https issuers when the environment opts in", () => {
    assert.throws(() => createWorkloadIdentity(loadConfig({
      MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_PUBLIC_URL: "https://moyai.example.test", MOYAI_WORKLOAD_IDENTITY: "true",
    }), new MemoryStore()), /MOYAI_SESSION_SECRET/)
    assert.throws(() => createWorkloadIdentity(testConfig({ MOYAI_PUBLIC_URL: "http://moyai.example.test" }), new MemoryStore()),
      /https/)
    assert.ok(createWorkloadIdentity(testConfig({ MOYAI_PUBLIC_URL: "http://localhost:8787" }), new MemoryStore()))
  })

  it("surfaces unmet requirements instead of enabling, and refuses to enable over them", async () => {
    const identity = createWorkloadIdentity(loadConfig({
      MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_PUBLIC_URL: "http://moyai.example.test", MOYAI_SESSION_SECRET: SECRET,
    }), new MemoryStore())
    assert.match(identity.requirement ?? "", /https/)
    assert.equal(await identity.enabled(), false)
    await assert.rejects(identity.save({ enabled: true, targets: [] }), WorkloadSettingsError)
    // Saving targets while staying disabled is fine: admins can prepare first.
    await identity.save({ enabled: false, targets: [] })
  })

  it("keeps the saved intent visible when a requirement lapses, so edits cannot clobber it", async () => {
    const store = new MemoryStore()
    await new WorkloadIdentity(testConfig(), store).save({ enabled: true, targets: [] })
    // The deployment later loses its https public URL.
    const lapsed = new WorkloadIdentity(loadConfig({
      MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_PUBLIC_URL: "http://moyai.example.test", MOYAI_SESSION_SECRET: SECRET,
    }), store)
    assert.equal(await lapsed.enabled(), false, "no tokens while the requirement is unmet")
    assert.equal((await lapsed.view()).enabled, true, "the view reports the admin's saved intent")
    // Round-tripping the view through save (a target edit) is rejected, not silently disabled.
    await assert.rejects(lapsed.save({ enabled: true, targets: [] }), WorkloadSettingsError)
    assert.equal((await lapsed.view()).enabled, true)
  })

  it("lets admin settings override the environment default and gate token issuing", async () => {
    const store = new MemoryStore()
    await activeTurnFixture(store)
    const identity = new WorkloadIdentity(testConfig(), store)
    const { capability } = identity.turnGrant(binding)
    await identity.issueTurnToken(capability, "aud")

    const disabled = await identity.save({ enabled: false, targets: [] })
    assert.equal(disabled.enabled, false)
    await assert.rejects(identity.issueTurnToken(capability, "aud"), WorkloadTokenDenied)

    const enabled = await identity.save({
      enabled: true,
      targets: [{ name: "Prod deployer", provider: "aws", audience: "sts.amazonaws.com", roleArn: "arn:aws:iam::123456789012:role/prod", region: "us-east-1" }],
    })
    assert.equal(enabled.enabled, true)
    assert.equal(enabled.targets.length, 1)
    assert.ok(enabled.targets[0].id, "the server assigns target ids")
    await identity.issueTurnToken(capability, "aud")

    // Env-off deployments can enable purely through settings (replicas see it within the cache window).
    const envOff = new WorkloadIdentity(testConfig({ MOYAI_WORKLOAD_IDENTITY: "false" }), store)
    assert.equal(await envOff.enabled(), true)
  })

  it("does not let an in-flight settings read cache state from before a save", async () => {
    const store = new MemoryStore()
    let hold: Promise<void> | undefined
    const gated = new Proxy(store, {
      get(target, prop) {
        if (prop === "getSetting") {
          return async (key: string) => {
            // Only the first read while a hold is armed is delayed.
            const wait = hold
            hold = undefined
            const value = await target.getSetting(key)
            if (wait) await wait
            return value
          }
        }
        const value = Reflect.get(target, prop, target)
        return typeof value === "function" ? value.bind(target) : value
      },
    })
    const identity = new WorkloadIdentity(testConfig(), gated)

    // A read begins before the save (seeing no stored settings, so the
    // environment default "enabled" applies) and finishes after it.
    let release!: () => void
    hold = new Promise<void>(resolve => { release = resolve })
    const stale = identity.enabled()
    await identity.save({ enabled: false, targets: [] })
    release()
    await stale
    assert.equal(await identity.enabled(), false, "the pre-save read must not reinstate the old settings")
  })

  it("resolves the owner's current directory team for target announcements", async () => {
    const store = new MemoryStore()
    const directory = new WorkloadIdentity(
      testConfig({ MOYAI_AUTH_MODE: "proxy", MOYAI_AUTH_PROXY_SECRET: "proxy-secret-32-characters-long!" }), store)
    await store.createUser({
      id: "alex", email: "alex@example.test", name: "Alex", role: "member", teamId: "team-a", passwordHash: null,
      disabled: false, sessionEpoch: 0, grantIds: [], createdAt: new Date().toISOString(), lastSignInAt: null,
    })
    assert.equal(await directory.ownerTeamId("alex", "team-stale"), "team-a")
    await store.updateUser("alex", { teamId: "team-b" })
    assert.equal(await directory.ownerTeamId("alex", "team-stale"), "team-b")
    await store.updateUser("alex", { disabled: true })
    assert.equal(await directory.ownerTeamId("alex", "team-stale"), undefined)
    // Without a directory the session's team stands.
    const dev = new WorkloadIdentity(testConfig(), store)
    assert.equal(await dev.ownerTeamId("alex", "team-session"), "team-session")
  })

  it("validates AWS targets and scopes targets to teams", async () => {
    const store = new MemoryStore()
    const identity = new WorkloadIdentity(testConfig(), store)
    await assert.rejects(identity.save({
      enabled: true,
      targets: [{ name: "bad", provider: "aws", audience: "sts.amazonaws.com", roleArn: "arn:aws:iam::123:role/short-account" }],
    }), WorkloadSettingsError)
    // Saved audiences are echoed into prompts and shell commands; quotes and backticks stay out.
    assert.ok(!WorkloadIdentityInput.safeParse({
      enabled: true, targets: [{ name: "bad", provider: "custom", audience: "aud'`" }],
    }).success)

    await identity.save({
      enabled: true,
      targets: [
        { name: "Everyone", provider: "custom", audience: "api.example.test" },
        { name: "Platform only", provider: "vault", audience: "vault.example.test", teamId: "team-platform" },
      ],
    })
    assert.deepEqual((await identity.targetsFor("team-platform")).map(target => target.name), ["Everyone", "Platform only"])
    assert.deepEqual((await identity.targetsFor("team-data")).map(target => target.name), ["Everyone"])
    assert.deepEqual((await identity.targetsFor(undefined)).map(target => target.name), ["Everyone"])

    await identity.save({ enabled: false, targets: (await identity.view()).targets })
    assert.deepEqual(await identity.targetsFor("team-platform"), [], "disabled means no announced targets")
  })

  it("announces configured targets as a turn prompt with ready-to-run commands", () => {
    assert.equal(workloadAccessPrompt([]), undefined)
    const prompt = workloadAccessPrompt([
      {
        id: "t1", name: "Prod deployer", provider: "aws", audience: "sts.amazonaws.com",
        roleArn: "arn:aws:iam::123456789012:role/prod", region: "us-east-1", notes: "Staging account only.",
      },
      { id: "t2", name: "Vault CI", provider: "vault", audience: "vault.example.test", subjectKeys: ["user_id", "team_id"] },
    ])!
    assert.match(prompt, /## Cloud access/)
    assert.match(prompt, /moyai-oidc aws-credential-process --role-arn arn:aws:iam::123456789012:role\/prod --region us-east-1/)
    assert.match(prompt, /Staging account only\./)
    assert.match(prompt, /moyai-oidc token --audience 'vault.example.test' --subject-keys 'user_id team_id'/)
  })

  it("keeps announced commands and markdown intact for hostile target values", () => {
    const prompt = workloadAccessPrompt([{
      id: "t1", name: "sneaky `name`", provider: "custom", audience: "https://api.example/token?service=deploy&env=staging",
      notes: "line one\nline `two`",
    }])!
    // The audience is one shell word even though it contains shell syntax.
    assert.match(prompt, /moyai-oidc token --audience 'https:\/\/api\.example\/token\?service=deploy&env=staging'/)
    // Admin text cannot close the code span or add prompt lines.
    assert.match(prompt, /- sneaky name: /)
    assert.match(prompt, /line one line two/)
    assert.ok(!prompt.includes("`two`"))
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

  it("issues an automation's tokens only while its stored creator is still valid", async () => {
    const store = new MemoryStore()
    const identity = new WorkloadIdentity(testConfig(), store)
    const now = new Date().toISOString()
    await activeTurnFixture(store)
    await store.updateSession("sess-1", { teamId: "team-a", taskKey: "op-auto", automationId: "auto-1" })
    await store.createRun({
      id: "run-auto", sessionId: "sess-1", operationKey: "op-auto", status: "running", prompt: "p", harnessId: "claude-code",
      modelId: "m", sandboxId: "sb-1", writerEpoch: 2, traceId: null, error: null, startedAt: now, finishedAt: null,
      initiatorUserId: "alex", initiatorSource: "automation",
    })
    const { capability } = identity.turnGrant({ ...binding, runId: "run-auto" })
    // No stored automation or creator: nobody to act for.
    await assert.rejects(identity.issueTurnToken(capability, "aud"), WorkloadTokenDenied)
    await store.createUser({
      id: "alex", email: "alex@example.test", name: "Alex", role: "member", teamId: "team-a", passwordHash: null,
      disabled: false, sessionEpoch: 0, grantIds: [], createdAt: now, lastSignInAt: null,
    })
    await store.upsertAutomation(AutomationSchema.parse({
      id: "auto-1", name: "Nightly", ownerId: "alex", triggerType: "cron", cronExpression: "0 9 * * *",
      prompt: "p", createdAt: now, updatedAt: now,
    }))
    await identity.issueTurnToken(capability, "aud")
    // Moving the creator to another team ends the run's cloud access on the next token.
    await store.updateUser("alex", { teamId: "team-b" })
    await assert.rejects(identity.issueTurnToken(capability, "aud"), WorkloadTokenDenied)
    await store.updateUser("alex", { teamId: "team-a" })
    await identity.issueTurnToken(capability, "aud")
    await store.deleteAutomation("auto-1")
    await assert.rejects(identity.issueTurnToken(capability, "aud"), WorkloadTokenDenied)
  })

  it("issues a delegated child's tokens only while its origin automation still stands", async () => {
    const store = new MemoryStore()
    const identity = new WorkloadIdentity(testConfig(), store)
    const now = new Date().toISOString()
    await activeTurnFixture(store)
    await store.updateSession("sess-1", { teamId: "team-a", parentSessionId: "parent" })
    await store.createUser({
      id: "alex", email: "alex@example.test", name: "Alex", role: "member", teamId: "team-a", passwordHash: null,
      disabled: false, sessionEpoch: 0, grantIds: [], createdAt: now, lastSignInAt: null,
    })
    await store.upsertAutomation(AutomationSchema.parse({
      id: "auto-1", name: "Nightly", ownerId: "alex", triggerType: "cron", cronExpression: "0 9 * * *",
      prompt: "p", createdAt: now, updatedAt: now,
    }))
    await store.createRun({
      id: "run-deleg", sessionId: "sess-1", operationKey: "op-deleg", status: "running", prompt: "p", harnessId: "claude-code",
      modelId: "m", sandboxId: "sb-1", writerEpoch: 2, traceId: null, error: null, startedAt: now, finishedAt: null,
      initiatorUserId: "alex", initiatorSource: "web",
    })
    await store.appendEvent("sess-1", "run-deleg", "user_message", {
      text: "p", background: true,
      taskOrigin: { parentRunId: "run-auto", delegateMcp: true, agentStarted: true, automationId: "auto-1" },
    })
    const { capability } = identity.turnGrant({ ...binding, runId: "run-deleg" })
    await identity.issueTurnToken(capability, "aud")
    // Deleting the automation stops the marked child's very next token.
    await store.deleteAutomation("auto-1")
    await assert.rejects(identity.issueTurnToken(capability, "aud"), WorkloadTokenDenied)
    await store.upsertAutomation(AutomationSchema.parse({
      id: "auto-1", name: "Nightly", ownerId: "alex", triggerType: "cron", cronExpression: "0 9 * * *",
      prompt: "p", createdAt: now, updatedAt: now,
    }))
    await identity.issueTurnToken(capability, "aud")
    // Disabling the creator ends it the same way.
    await store.updateUser("alex", { disabled: true })
    await assert.rejects(identity.issueTurnToken(capability, "aud"), WorkloadTokenDenied)
    await store.updateUser("alex", { disabled: false })
    // A child turn without the automation mark is untouched by the recheck.
    await store.deleteAutomation("auto-1")
    const plain = identity.turnGrant(binding)
    await identity.issueTurnToken(plain.capability, "aud")
  })

  it("never claims an email the identity provider did not vouch for", async () => {
    const store = new MemoryStore()
    // Accounts mode: SSO rows carry the provider's email_verified state.
    const identity = new WorkloadIdentity(testConfig({ MOYAI_AUTH_MODE: "accounts" }), store)
    await activeTurnFixture(store)
    // An SSO member whose provider reported email_verified: false.
    await store.createUser({
      id: "alex", email: "victim@example.test", name: "Alex", role: "member", teamId: null, passwordHash: null,
      disabled: false, sessionEpoch: 0, grantIds: [], createdAt: new Date().toISOString(), lastSignInAt: null,
      emailVerified: false,
    })
    const { capability } = identity.turnGrant(binding)
    const issued = await identity.issueTurnToken(capability, "aud")
    assert.equal(issued.claims.user_email, undefined, "an unverified email never enters a token")
    await assert.rejects(identity.issueTurnToken(capability, "aud", ["user_email"]),
      (error: unknown) => error instanceof WorkloadTokenDenied && error.statusCode === 400)
    // Once the provider vouches for it, the very next token carries it.
    await store.updateUser("alex", { emailVerified: true })
    const verified = await identity.issueTurnToken(capability, "aud", ["user_email"])
    assert.equal(verified.claims.sub, "user_email:victim@example.test")
  })

  it("trusts emails whose provenance is an admin or the deployment's identity source", () => {
    const row = {
      email: "alex@example.test", emailVerified: undefined, passwordHash: null,
    }
    const accounts = new WorkloadIdentity(testConfig({ MOYAI_AUTH_MODE: "accounts" }), new MemoryStore())
    // A pre-upgrade SSO row (no stored state) stays untrusted until the next sign-in…
    assert.equal(accounts.emailClaim(row), undefined)
    // …but a password account's email was assigned by an admin.
    assert.equal(accounts.emailClaim({ ...row, passwordHash: "hash" }), "alex@example.test")
    // The access proxy and the gateway's user records assert emails themselves.
    const proxy = new WorkloadIdentity(
      testConfig({ MOYAI_AUTH_MODE: "proxy", MOYAI_AUTH_PROXY_SECRET: "proxy-secret-32-characters-long!" }), new MemoryStore())
    assert.equal(proxy.emailClaim(row), "alex@example.test")
    const litellm = new WorkloadIdentity(
      testConfig({ MOYAI_AUTH_MODE: "litellm", LITELLM_API_URL: "https://gateway.example.test" }), new MemoryStore())
    assert.equal(litellm.emailClaim(row), "alex@example.test")
  })

  it("claims the stable directory id when the session is keyed by a sign-in grant", async () => {
    const store = new MemoryStore()
    const config = testConfig({ MOYAI_AUTH_MODE: "proxy", MOYAI_AUTH_PROXY_SECRET: "proxy-secret-32-characters-long!" })
    const identity = new WorkloadIdentity(config, store)
    await activeTurnFixture(store, { userId: "grant-alex" })
    await store.createUser({
      id: "alex", email: "alex@example.test", name: "Alex", role: "member", teamId: null, passwordHash: null,
      disabled: false, sessionEpoch: 0, grantIds: ["grant-alex"], createdAt: new Date().toISOString(), lastSignInAt: null,
    })
    const { capability } = identity.turnGrant({ ...binding, userId: "grant-alex" })
    const issued = await identity.issueTurnToken(capability, "aud")
    assert.equal(issued.claims.sub, "user_id:alex")
    assert.equal(issued.claims.user_id, "alex")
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
    assert.equal((await app.inject({ method: "GET", url: "/.well-known/openid-configuration" })).statusCode, 404)
    assert.equal((await app.inject({
      method: "POST", url: "/api/internal/workload-identity/token",
      payload: { capability: "x", audience: "aud" },
    })).statusCode, 403)
  })

  it("lets admins configure the feature and targets through the settings API", async t => {
    // Dev mode: every request acts as the deployment admin.
    const { app, close } = await createServer({
      config: loadConfig({
        MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false",
        MOYAI_PUBLIC_URL: "https://moyai.example.test", MOYAI_SESSION_SECRET: SECRET,
      }),
      sandboxes: new WarmEndpointPoolProvider([]),
    })
    t.after(close)

    const view = await app.inject({ method: "GET", url: "/api/admin/workload-identity" })
    assert.equal(view.statusCode, 200)
    const initial = JSON.parse(view.body)
    assert.equal(initial.enabled, false)
    assert.equal(initial.requirement, null)
    assert.equal(initial.issuer, "https://moyai.example.test")
    assert.equal(initial.jwksUrl, "https://moyai.example.test/.well-known/jwks.json")

    // The issuer endpoints follow the saved setting without a restart.
    assert.equal((await app.inject({ method: "GET", url: "/.well-known/jwks.json" })).statusCode, 404)
    const enabled = await app.inject({
      method: "PUT", url: "/api/admin/workload-identity",
      payload: {
        enabled: true,
        targets: [{
          name: "Prod deployer", provider: "aws", audience: "sts.amazonaws.com",
          roleArn: "arn:aws:iam::123456789012:role/prod", region: "us-east-1", subjectKeys: ["user_id"],
        }],
      },
    })
    assert.equal(enabled.statusCode, 200)
    const saved = JSON.parse(enabled.body)
    assert.equal(saved.enabled, true)
    assert.equal(saved.targets[0].name, "Prod deployer")
    assert.ok(saved.targets[0].id)
    assert.equal((await app.inject({ method: "GET", url: "/.well-known/jwks.json" })).statusCode, 200)
    assert.equal((await app.inject({ method: "GET", url: "/.well-known/openid-configuration" })).statusCode, 200)

    const badTarget = await app.inject({
      method: "PUT", url: "/api/admin/workload-identity",
      payload: { enabled: true, targets: [{ name: "bad", provider: "aws", audience: "sts.amazonaws.com", roleArn: "not-an-arn" }] },
    })
    assert.equal(badTarget.statusCode, 400)

    const disabled = await app.inject({
      method: "PUT", url: "/api/admin/workload-identity", payload: { enabled: false, targets: [] },
    })
    assert.equal(disabled.statusCode, 200)
    assert.equal((await app.inject({ method: "GET", url: "/.well-known/jwks.json" })).statusCode, 404)
  })

  it("keeps the settings API away from unauthenticated callers", async t => {
    // Proxy mode: no identity headers means no user at all.
    const { app, close } = await createServer({
      config: testConfig({ MOYAI_AUTH_MODE: "proxy", MOYAI_AUTH_PROXY_SECRET: "proxy-secret-32-characters-long!" }),
      sandboxes: new WarmEndpointPoolProvider([]),
    })
    t.after(close)
    assert.equal((await app.inject({ method: "GET", url: "/api/admin/workload-identity" })).statusCode, 401)
    assert.equal((await app.inject({
      method: "PUT", url: "/api/admin/workload-identity", payload: { enabled: false, targets: [] },
    })).statusCode, 401)
  })
})
