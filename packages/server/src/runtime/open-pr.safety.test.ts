/**
 * Characterization tests for opening a pull request from a session, written before the
 * core/durable refactor (#2114) moves this off SessionOrchestrator.
 *
 * They drive the public entry points (git.pullRequests.open, git.pullRequests.openFromRun,
 * onPullRequestMerged) and observe only the boundaries: requests to the runner, requests
 * to GitHub, and what lands in the store. Nothing here opens a socket.
 */
import assert from "node:assert/strict"
import { generateKeyPairSync, randomBytes } from "node:crypto"
import { describe, it, type TestContext } from "node:test"
import type { OpenSessionPullRequest, Run, Session } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { MemoryStore, type SessionPullRequest } from "../db/store.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { GitHubAccess } from "../github.js"
import { SecretBox } from "../workspace/messages.js"
import { SessionOrchestrator } from "./lifecycle.js"

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString()

const env = {
  MOYAI_AUTH_MODE: "accounts",
  MOYAI_PUBLIC_URL: "https://moyai.example.com",
  MOYAI_SESSION_SECRET: randomBytes(32).toString("base64url"),
  MOYAI_TEMPORAL_ENABLED: "false",
  MOYAI_CHECKPOINT_STORAGE: "local",
  GITHUB_ORGANIZATION: "Example",
  GITHUB_APP_ID: "42",
  GITHUB_APP_SLUG: "moyai-test",
  GITHUB_APP_PRIVATE_KEY: pem,
  GITHUB_USER_APP_CLIENT_ID: "client-id",
  GITHUB_USER_APP_CLIENT_SECRET: randomBytes(32).toString("base64url"),
}

const RUNNER = "http://runner.invalid"
const OWNER = "user-owner"
const PARTICIPANT = "user-participant"
const SHA = "a".repeat(40)
const PR_URL = "https://github.com/Example/project/pull/42"

const prInput: OpenSessionPullRequest = {
  path: "repositories/Example/project",
  repository: "Example/project",
  branch: "feature/agent-fix",
  commit: SHA,
  title: "Fix by agent",
  body: "Agent-opened pull request.",
}

type Checkout = { path: string; repository: string; branch: string | null; lastCommit: { id: string; subject: string; body: string } | null }
const checkout = (patch: Partial<Checkout> = {}): Checkout => ({
  path: prInput.path, repository: prInput.repository, branch: prInput.branch,
  lastCommit: { id: SHA, subject: prInput.title, body: "" }, ...patch,
})

interface Options {
  /** What the runner reports as checked out. */
  checkouts?: Checkout[]
  /** Runner reply to the push. Defaults to success. */
  push?: () => Response | Promise<Response>
  /** The runner cannot be reached at all. */
  runnerDown?: boolean
  /** Open pull requests GitHub already has for the head branch. */
  existing?: Array<{ number: number; base: { ref: string } }>
  /** GitHub reply to creating the pull request. Defaults to 201 with number 42. */
  create?: () => Response
  session?: Partial<Session>
  run?: Partial<Run>
}

/**
 * One session with a bound sandbox, one running turn, a linked owner and an installed
 * GitHub App. The runner and GitHub are in-process fakes that record what they were asked.
 */
async function world(t: TestContext, options: Options = {}) {
  const store = new MemoryStore()
  const now = new Date().toISOString()
  for (const id of [OWNER, PARTICIPANT]) {
    await store.createUser({
      id, email: `${id}@example.test`, name: id, role: "member", teamId: null, passwordHash: null,
      disabled: false, sessionEpoch: 0, grantIds: [], createdAt: now, lastSignInAt: null,
    })
  }
  const session: Session = await store.createSession({
    id: "sess-open-pr", title: "Open PR session", userId: OWNER, teamId: null, isBotChat: false, botId: null,
    folderId: null, parentSessionId: null, linkedFromSessionId: null, harnessId: "claude-code",
    blueprintId: "portable-default", modelId: "claude-3-5-sonnet", runtimeProfile: "portable", status: "running",
    nativeSessionId: null, sandboxId: "sandbox-1", sandboxEndpoint: RUNNER, writerEpoch: 3,
    latestCheckpointKey: null, checkpointNativeSessionId: null, latestEventSeq: 0,
    lastActiveAt: now, createdAt: now, updatedAt: now, ...options.session,
  })
  const newRun = (patch: Partial<Run> = {}) => store.createRun({
    id: "run-open-pr", sessionId: session.id, operationKey: patch.id ?? "run-open-pr", status: "running",
    prompt: "Open a PR", harnessId: "claude-code", modelId: "claude-3-5-sonnet",
    initiatorUserId: OWNER, initiatorSource: "web", sandboxId: "sandbox-1", writerEpoch: 3,
    traceId: null, error: null, startedAt: now, finishedAt: null, ...patch,
  })
  const run = await newRun(options.run)

  // Only the owner has linked a GitHub account. Everyone else falls back to the App.
  const userToken = randomBytes(24).toString("base64url")
  const appToken = randomBytes(24).toString("base64url")
  const linkKey = `workspace:github:link:${OWNER}`
  const box = new SecretBox(env.MOYAI_SESSION_SECRET, "moyai-github-v1")
  await store.updateGatewayGrant(linkKey, async () => box.seal(linkKey, { clientId: env.GITHUB_USER_APP_CLIENT_ID, login: "owner-login", token: userToken }))

  /** Every boundary call in the order it happened, e.g. "runner POST /git/push", "github POST /repos/Example/project/pulls". */
  const calls: string[] = []
  const pushes: Array<Record<string, unknown>> = []
  const creates: Array<{ as: "user" | "app" | "other"; body: Record<string, unknown> }> = []

  const github = new GitHubAccess(loadConfig(env), async (resource, init) => {
    const url = new URL(String(resource))
    const method = (init?.method ?? "GET").toUpperCase()
    calls.push(`github ${method} ${url.pathname}`)
    switch (url.pathname) {
      case "/repos/Example/project/installation":
        return Response.json({
          id: 17, app_id: 42, account: { login: "Example", type: "Organization" },
          repository_selection: "selected", permissions: { contents: "write", pull_requests: "write" },
        })
      case "/app/installations/17/access_tokens":
        return Response.json({ token: appToken, expires_at: new Date(Date.now() + 3_600_000).toISOString() }, { status: 201 })
      case "/repos/Example/project":
        return Response.json({
          id: 7, owner: { login: "Example" }, name: "project", description: null,
          default_branch: "main", private: true, archived: false, permissions: { push: true },
        })
      case "/repos/Example/project/branches/main":
        return Response.json({ name: "main" })
      case "/repos/Example/project/pulls": {
        if (method === "GET") return Response.json(options.existing ?? [])
        const authorization = new Headers(init?.headers).get("authorization") ?? ""
        creates.push({
          as: authorization.endsWith(userToken) ? "user" : authorization.endsWith(appToken) ? "app" : "other",
          body: JSON.parse(String(init?.body)),
        })
        return options.create?.() ?? Response.json({ number: 42 }, { status: 201 })
      }
      default:
        throw new Error(`Unexpected GitHub request: ${method} ${url.pathname}`)
    }
  }, undefined, store)

  // The orchestrator reaches the runner through global fetch. Anything that is not the runner fails the test.
  t.mock.method(globalThis, "fetch", async (resource: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(resource))
    assert.equal(url.origin, RUNNER, `Unexpected network request to ${url.origin}`)
    const method = (init?.method ?? "GET").toUpperCase()
    calls.push(`runner ${method} ${url.pathname}`)
    if (options.runnerDown) throw new TypeError("fetch failed")
    if (url.pathname === "/git" && method === "GET") {
      return Response.json({
        repositories: (options.checkouts ?? [checkout()]).map(repo => ({ ...repo, dirty: false, ahead: 1, upstream: null })),
      })
    }
    if (url.pathname === "/git/push" && method === "POST") {
      pushes.push(JSON.parse(String(init?.body)))
      return await options.push?.() ?? Response.json({ ok: true })
    }
    return new Response(null, { status: 404 })
  })

  const config = loadConfig(env)
  const sessions = new SessionOrchestrator(config, store, {} as never, {} as never, new LiteLLMGateway(config), github)
  return {
    sessions, store, session, run, newRun, calls, pushes, creates,
    tracked: (prNumber = 42) => store.getSessionPullRequest(prInput.repository, prNumber),
    sessionEvents: () => store.listEvents(session.id),
    sent: (prefix: string) => calls.filter(call => call.startsWith(prefix)),
  }
}

const PULLS = "github POST /repos/Example/project/pulls"
const PUSH = "runner POST /git/push"

describe("opening a pull request from the session's Git panel (openPullRequest)", () => {
  it("pushes the selected commit, opens the pull request as the session owner and tracks it for the session", async t => {
    const { sessions, session, calls, pushes, creates, tracked, sessionEvents } = await world(t)

    assert.deepEqual(await sessions.git.pullRequests.open(session, prInput), { url: PR_URL })

    assert.equal(pushes.length, 1)
    const [push] = pushes
    assert.deepEqual(
      [push!.sessionId, push!.writerEpoch, push!.path, push!.repository, push!.branch, push!.commit, push!.runId],
      [session.id, 3, prInput.path, prInput.repository, prInput.branch, SHA, undefined],
    )
    // The sandbox is handed relay capabilities, never a GitHub token.
    assert.equal(push!.token, undefined)
    assert.equal(typeof (push!.relay as { capability?: unknown }).capability, "string")
    assert.equal(typeof push!.readCapability, "string")

    assert.equal(creates.length, 1)
    assert.equal(creates[0]!.as, "user")
    assert.deepEqual(
      [creates[0]!.body.title, creates[0]!.body.head, creates[0]!.body.base, creates[0]!.body.draft],
      [prInput.title, prInput.branch, "main", false],
    )
    assert.ok(calls.indexOf(PUSH) < calls.indexOf(PULLS), "the branch is pushed before the pull request is created")

    const row = await tracked()
    assert.ok(row)
    assert.deepEqual(
      [row.sessionId, row.sessionIds, row.branch, row.headSha, row.status],
      [session.id, [session.id], prInput.branch, SHA, "open"],
    )
    assert.deepEqual(await sessionEvents(), [], "opening a pull request writes no session event")
  })

  const staleCheckouts: Array<[string, Checkout[]]> = [
    ["another commit is checked out", [checkout({ lastCommit: { id: "b".repeat(40), subject: "Later", body: "" } })]],
    ["another branch is checked out", [checkout({ branch: "feature/other" })]],
    ["the path holds another repository", [checkout({ repository: "Example/other" })]],
    ["the checkout has no commit", [checkout({ lastCommit: null })]],
    ["the path is not a checkout", []],
  ]
  for (const [name, checkouts] of staleCheckouts) {
    it(`rejects with 409 and leaves the branch and GitHub untouched when ${name}`, async t => {
      const { sessions, session, sent, pushes, tracked, store } = await world(t, { checkouts })

      await assert.rejects(sessions.git.pullRequests.open(session, prInput), {
        statusCode: 409, message: "The checkout changed or is not active. Refresh its Git status and try again.",
      })

      assert.equal(pushes.length, 0)
      assert.deepEqual(sent("github"), [])
      assert.equal(await tracked(), null)
      assert.deepEqual(await store.listSessionPullRequests([session.id]), [])
    })
  }

  for (const [name, patch] of [
    ["has no sandbox", { sandboxId: null, sandboxEndpoint: null }],
    ["is still allocating its sandbox", { status: "allocating" }],
  ] as Array<[string, Partial<Session>]>) {
    it(`rejects with 409 without contacting the workspace or GitHub when the session ${name}`, async t => {
      const { sessions, session, calls } = await world(t, { session: patch })

      await assert.rejects(sessions.git.pullRequests.open(session, prInput), {
        statusCode: 409, message: "The session workspace is not ready. Try again shortly.",
      })
      assert.deepEqual(calls, [])
    })
  }

  it("reports an unreachable workspace as 502 runner_unreachable", async t => {
    const { sessions, session, sent, tracked } = await world(t, { runnerDown: true })

    await assert.rejects(sessions.git.pullRequests.open(session, prInput), {
      statusCode: 502, reason: "runner_unreachable", message: "Could not reach the session workspace. Try again shortly.",
    })
    assert.deepEqual(sent("github"), [])
    assert.equal(await tracked(), null)
  })

  it("surfaces the runner's push error with its status and neither creates nor tracks a pull request", async t => {
    const { sessions, session, pushes, creates, tracked } = await world(t, {
      push: () => Response.json({ error: "The remote rejected the push." }, { status: 500 }),
    })

    await assert.rejects(sessions.git.pullRequests.open(session, prInput), { statusCode: 500, message: "The remote rejected the push." })

    assert.equal(pushes.length, 1)
    assert.equal(creates.length, 0)
    assert.equal(await tracked(), null)
  })

  it("surfaces a GitHub failure after the push and tracks nothing", async t => {
    const { sessions, session, pushes, creates, tracked, store } = await world(t, { create: () => new Response(null, { status: 503 }) })

    // An upstream outage is reported as a gateway error, not with GitHub's own status.
    await assert.rejects(sessions.git.pullRequests.open(session, prInput), {
      statusCode: 502, reason: "github_api_error", message: "GitHub could not complete the pull request request. Try again shortly.",
    })

    assert.equal(pushes.length, 1)
    assert.equal(creates.length, 1)
    assert.equal(await tracked(), null)
    assert.deepEqual(await store.listSessionPullRequests([session.id]), [])
  })

  it("still returns the opened pull request when recording it for tracking fails", async t => {
    const { sessions, session, store, creates } = await world(t)
    t.mock.method(store, "upsertSessionPullRequest", async () => { throw new Error("database unavailable") })

    assert.deepEqual(await sessions.git.pullRequests.open(session, prInput), { url: PR_URL })
    assert.equal(creates.length, 1)
  })
})

describe("opening a pull request from a running turn (git.pullRequests.openFromRun)", () => {
  it("pushes with the run id, opens the pull request, tracks it and writes no session event", async t => {
    const { sessions, run, session, calls, pushes, creates, tracked, sessionEvents } = await world(t)

    assert.deepEqual(await sessions.git.pullRequests.openFromRun(run, prInput, [prInput.repository]), { url: PR_URL })

    assert.equal(pushes.length, 1)
    assert.deepEqual([pushes[0]!.runId, pushes[0]!.commit, pushes[0]!.branch], [run.id, SHA, prInput.branch])
    assert.equal(creates.length, 1)
    assert.ok(calls.indexOf(PUSH) < calls.indexOf(PULLS), "the branch is pushed before the pull request is created")
    const row = await tracked()
    assert.deepEqual([row?.sessionId, row?.branch, row?.headSha, row?.status], [session.id, prInput.branch, SHA, "open"])
    assert.deepEqual(await sessionEvents(), [])
  })

  it("matches the repository grant without regard to case", async t => {
    const { sessions, run } = await world(t)
    assert.deepEqual(await sessions.git.pullRequests.openFromRun(run, prInput, ["example/PROJECT"]), { url: PR_URL })
  })

  it("pushes to the pull request already open for the branch instead of creating a second one, and tracks that one", async t => {
    const { sessions, run, pushes, creates, tracked } = await world(t, { existing: [{ number: 99, base: { ref: "main" } }] })

    assert.deepEqual(await sessions.git.pullRequests.openFromRun(run, prInput), { url: "https://github.com/Example/project/pull/99" })

    assert.equal(pushes.length, 1)
    assert.equal(creates.length, 0)
    assert.equal((await tracked(99))?.headSha, SHA)
    assert.equal(await tracked(42), null)
  })

  it("opens with the GitHub App for a participant who has not linked GitHub, and does not track it for the owner's session", async t => {
    const { sessions, newRun, creates, store, session } = await world(t, { run: { status: "completed", finishedAt: new Date().toISOString() } })
    const participantRun = await newRun({ id: "run-participant", initiatorUserId: PARTICIPANT, initiatorSource: "slack" })

    assert.deepEqual(await sessions.git.pullRequests.openFromRun(participantRun, prInput, [prInput.repository]), { url: PR_URL })

    assert.equal(creates.length, 1)
    assert.equal(creates[0]!.as, "app")
    assert.deepEqual(await store.listSessionPullRequests([session.id]), [])
  })

  const refusals: Array<{
    name: string
    options?: Options
    input?: Partial<OpenSessionPullRequest>
    scope?: string[] | "legacy" | "handoff-only"
    expected: { statusCode: number; reason: string; message: string }
  }> = [
    {
      name: "the session has no sandbox", options: { session: { sandboxId: null, sandboxEndpoint: null } },
      expected: { statusCode: 409, reason: "workspace_inactive", message: "Session workspace is not active." },
    },
    {
      name: "the run's session no longer exists", options: { run: { sessionId: "sess-gone" } },
      expected: { statusCode: 409, reason: "workspace_inactive", message: "Session workspace is not active." },
    },
    {
      name: "the run is bound to an older sandbox", options: { run: { sandboxId: "sandbox-0" } },
      expected: { statusCode: 409, reason: "workspace_changed", message: "Session workspace has changed. Commit on the current branch and try again." },
    },
    {
      name: "the run is bound to an older writer epoch", options: { run: { writerEpoch: 2 } },
      expected: { statusCode: 409, reason: "workspace_changed", message: "Session workspace has changed. Commit on the current branch and try again." },
    },
    {
      name: "the run has no initiating user", options: { run: { initiatorUserId: null, initiatorSource: "system" } },
      expected: { statusCode: 403, reason: "automation_initiator", message: "A linked user must start a new turn to open a pull request." },
    },
    {
      name: "the run was started by delegation", options: { run: { initiatorSource: "delegation" } },
      expected: { statusCode: 403, reason: "automation_initiator", message: "A linked user must start a new turn to open a pull request." },
    },
    {
      name: "the run is an automation without an owner schedule", options: { run: { initiatorSource: "automation" } },
      expected: { statusCode: 403, reason: "automation_initiator", message: "A linked user must start a new turn to open a pull request." },
    },
    {
      name: "the turn already finished", options: { run: { status: "completed", finishedAt: new Date().toISOString() } },
      expected: { statusCode: 403, reason: "turn_inactive", message: "This turn is no longer active." },
    },
    {
      name: "the repository is outside the run's grant", scope: ["Example/other"],
      expected: { statusCode: 403, reason: "repo_outside_grant", message: "This repository is outside the run's GitHub grant." },
    },
    {
      name: "the run's grant names no repository", scope: [],
      expected: { statusCode: 403, reason: "repo_outside_grant", message: "This repository is outside the run's GitHub grant." },
    },
    {
      name: "the turn may only request a handoff", scope: "handoff-only",
      expected: { statusCode: 403, reason: "handoff_only_turn", message: "This turn can only request a handoff to the original requester. Retry with asOriginalRequester: true and an explicit baseBranch." },
    },
    {
      name: "a legacy grant presents a handoff approval", scope: "legacy", input: { handoffId: "f".repeat(64) },
      expected: { statusCode: 403, reason: "legacy_handoff_grant", message: "Start a fresh turn to approve a repository-scoped handoff." },
    },
    {
      name: "the handoff approval is unknown", scope: [prInput.repository], input: { handoffId: "f".repeat(64) },
      expected: { statusCode: 403, reason: "handoff_invalid", message: "This handoff is invalid, expired, or already used." },
    },
  ]
  for (const { name, options, input, scope, expected } of refusals) {
    it(`refuses with ${expected.statusCode} ${expected.reason} before any push or GitHub call when ${name}`, async t => {
      const { sessions, run, calls, store, sessionEvents } = await world(t, options)

      await assert.rejects(sessions.git.pullRequests.openFromRun(run, { ...prInput, ...input }, scope), expected)

      assert.deepEqual(calls, [])
      assert.deepEqual(await store.listSessionPullRequests(), [])
      assert.deepEqual(await sessionEvents(), [])
    })
  }

  it("does not create the pull request when the turn ends while the branch is being pushed", async t => {
    const finished: { store?: MemoryStore; runId?: string } = {}
    const { sessions, run, store, pushes, creates, tracked } = await world(t, {
      push: async () => {
        await finished.store!.updateRun(finished.runId!, { status: "completed", finishedAt: new Date().toISOString() })
        return Response.json({ ok: true })
      },
    })
    finished.store = store
    finished.runId = run.id

    await assert.rejects(sessions.git.pullRequests.openFromRun(run, prInput), {
      statusCode: 403, reason: "turn_inactive", message: "This turn is no longer active.",
    })

    assert.equal(pushes.length, 1)
    assert.equal(creates.length, 0)
    assert.equal(await tracked(), null)
  })

  it("surfaces the runner's push error and neither creates nor tracks a pull request", async t => {
    const { sessions, run, creates, tracked } = await world(t, {
      push: () => Response.json({ error: "The remote rejected the push." }, { status: 500 }),
    })

    await assert.rejects(sessions.git.pullRequests.openFromRun(run, prInput), { statusCode: 500, message: "The remote rejected the push." })
    assert.equal(creates.length, 0)
    assert.equal(await tracked(), null)
  })

  it("still returns the opened pull request when recording it for tracking fails", async t => {
    const { sessions, run, store } = await world(t)
    t.mock.method(store, "upsertSessionPullRequest", async () => { throw new Error("database unavailable") })

    assert.deepEqual(await sessions.git.pullRequests.openFromRun(run, prInput), { url: PR_URL })
  })
})

describe("handing a pull request to the original requester", () => {
  const startedAt = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString()
  const handoffInput = { ...prInput, baseBranch: "main", asOriginalRequester: true }

  /** The owner started the session; a participant's later turn asks to publish as the owner. */
  async function participantTurn(t: TestContext) {
    const created = await world(t, { run: { id: "run-original", status: "completed", startedAt: startedAt(-60_000), finishedAt: startedAt(-50_000) } })
    const participantRun = await created.newRun({ id: "run-participant", initiatorUserId: PARTICIPANT, initiatorSource: "slack", startedAt: startedAt(-10_000) })
    const notices: Array<{ sessionId: string; originalRunId: string; message: string }> = []
    created.sessions.notifyCredentialHandoff = async (session, original, message) => {
      notices.push({ sessionId: session.id, originalRunId: original.id, message })
    }
    return { ...created, participantRun, notices }
  }

  it("asks for approval with one status event and a notice, without pushing or calling GitHub", async t => {
    const { sessions, participantRun, session, notices, calls, sessionEvents, store } = await participantTurn(t)

    const first = await sessions.git.pullRequests.openFromRun(participantRun, handoffInput, [prInput.repository])

    assert.ok("actionId" in first)
    assert.deepEqual(first, { code: "credential_handoff_required", actionId: first.actionId })
    assert.match(first.actionId, /^[a-f0-9]{64}$/)
    const message = `To approve opening the pull request for Example/project (feature/agent-fix → main, ${SHA}), the original requester must send a fresh message: approve pr ${first.actionId}`
    assert.deepEqual(notices, [{ sessionId: session.id, originalRunId: "run-original", message }])
    const events = await sessionEvents()
    assert.deepEqual(events.map(event => [event.kind, event.runId, event.payload]), [
      ["status", participantRun.id, { code: "credential_handoff_required", message }],
    ])

    // Asking again returns the same action, repeats the notice and does not repeat the event.
    assert.deepEqual(await sessions.git.pullRequests.openFromRun(participantRun, handoffInput, [prInput.repository]), first)
    assert.equal(notices.length, 2)
    assert.equal((await sessionEvents()).length, 1)

    assert.deepEqual(calls, [])
    assert.deepEqual(await store.listSessionPullRequests(), [])
  })

  it("requires an explicit base branch before asking for approval", async t => {
    const { sessions, participantRun, notices, calls, sessionEvents } = await participantTurn(t)

    await assert.rejects(sessions.git.pullRequests.openFromRun(participantRun, { ...prInput, asOriginalRequester: true }, [prInput.repository]), {
      statusCode: 422, reason: "handoff_missing_base_branch", message: "Specify the exact base branch before requesting a handoff.",
    })
    assert.deepEqual([notices, calls, await sessionEvents()], [[], [], []])
  })

  it("opens directly when the caller is the original requester", async t => {
    const { sessions, run, creates, sessionEvents } = await world(t)
    sessions.notifyCredentialHandoff = async () => assert.fail("no handoff is needed")

    assert.deepEqual(await sessions.git.pullRequests.openFromRun(run, handoffInput, [prInput.repository]), { url: PR_URL })
    assert.equal(creates.length, 1)
    assert.deepEqual(await sessionEvents(), [])
  })

  it("opens the approved request once, as the original requester, when they approve it in a fresh turn", async t => {
    const { sessions, store, session, participantRun, newRun, pushes, creates, tracked } = await participantTurn(t)
    const pending = await sessions.git.pullRequests.openFromRun(participantRun, handoffInput, [prInput.repository])
    assert.ok("actionId" in pending)
    await store.updateRun(participantRun.id, { status: "completed", finishedAt: new Date().toISOString() })

    const approvalRun = await newRun({ id: "run-approval", startedAt: startedAt(1_000) })
    await store.appendEvent(session.id, approvalRun.id, "user_message", { userId: OWNER, text: `approve pr ${pending.actionId}` })
    const approved = { ...prInput, baseBranch: "main", handoffId: pending.actionId }

    assert.deepEqual(await sessions.git.pullRequests.openFromRun(approvalRun, approved, [prInput.repository]), { url: PR_URL })

    assert.equal(pushes.length, 1)
    assert.equal(pushes[0]!.runId, approvalRun.id)
    assert.equal(creates.length, 1)
    assert.deepEqual([creates[0]!.as, creates[0]!.body.head, creates[0]!.body.base], ["user", prInput.branch, "main"])
    assert.equal((await tracked())?.sessionId, session.id)

    // The approval is single use.
    await assert.rejects(sessions.git.pullRequests.openFromRun(approvalRun, approved, [prInput.repository]), {
      statusCode: 403, reason: "handoff_invalid", message: "This handoff is invalid, expired, or already used.",
    })
    assert.equal(creates.length, 1)
  })
})

describe("the merged pull request callback (onPullRequestMerged)", () => {
  const mergeSha = "c".repeat(40)
  const closed = (merged: boolean, number = 42) => ({
    action: "closed", repository: { full_name: prInput.repository },
    pull_request: { number, head: { sha: mergeSha }, merged },
  })

  async function opened(t: TestContext) {
    const created = await world(t)
    await created.sessions.git.pullRequests.open(created.session, prInput)
    const merges: SessionPullRequest[] = []
    created.sessions.onPullRequestMerged = async pr => { merges.push(pr) }
    return { ...created, merges, deliver: (payload: Record<string, unknown>, id: string) => created.sessions.pullRequestEvents.handleWebhook("pull_request", payload, id) }
  }

  it("runs once with the tracked pull request when its merge arrives, even if GitHub redelivers it", async t => {
    const { session, merges, deliver, tracked } = await opened(t)

    assert.deepEqual(await deliver(closed(true), "delivery-1"), { handled: true })

    assert.equal(merges.length, 1)
    assert.deepEqual(
      [merges[0]!.repository.toLowerCase(), merges[0]!.prNumber, merges[0]!.sessionId, merges[0]!.branch, merges[0]!.status, merges[0]!.headSha],
      [prInput.repository.toLowerCase(), 42, session.id, prInput.branch, "merged", mergeSha],
    )
    assert.deepEqual([(await tracked())?.status, (await tracked())?.headSha], ["merged", mergeSha])

    assert.deepEqual(await deliver(closed(true), "delivery-1"), { handled: true })
    assert.deepEqual(await deliver(closed(true), "delivery-2"), { handled: true })
    assert.equal(merges.length, 1)
  })

  it("does not run when the pull request is closed without merging", async t => {
    const { merges, deliver, tracked } = await opened(t)

    assert.deepEqual(await deliver(closed(false), "delivery-1"), { handled: true })

    assert.deepEqual(merges, [])
    assert.equal((await tracked())?.status, "open")
  })

  it("does not run for a merged pull request the session never opened", async t => {
    const { merges, deliver } = await opened(t)

    assert.deepEqual(await deliver(closed(true, 7), "delivery-1"), { handled: false })
    assert.deepEqual(merges, [])
  })

  it("records the merge even when the callback throws or is not set", async t => {
    const throwing = await opened(t)
    throwing.sessions.onPullRequestMerged = async () => { throw new Error("Slack is down") }
    assert.deepEqual(await throwing.deliver(closed(true), "delivery-1"), { handled: true })
    assert.equal((await throwing.tracked())?.status, "merged")

    const unset = await opened(t)
    unset.sessions.onPullRequestMerged = undefined
    assert.deepEqual(await unset.deliver(closed(true), "delivery-1"), { handled: true })
    assert.equal((await unset.tracked())?.status, "merged")
  })

  it("reads the callback when the merge arrives, so it can be attached after the pull request was opened", async t => {
    const { sessions, deliver } = await opened(t)
    const late: number[] = []
    sessions.onPullRequestMerged = async pr => { late.push(pr.prNumber) }

    await deliver(closed(true), "delivery-1")
    assert.deepEqual(late, [42])
  })
})
