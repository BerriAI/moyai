import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { api, startBacklogTask } from "../src/v2-api"

const draft = {
  content: "Review @docs",
  mentions: [{ kind: "connector" as const, name: "docs", start: 7 }],
}

test("harness settings keep global updates separate from team role updates", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async (_path: string, _init?: RequestInit) => Response.json({}))
  const scope = { teamId: "engineering & design", role: "member" as const }
  await api.harnessSettings()
  await api.harnessSettings(scope)
  await api.saveHarnessSettings(["codex"], scope)
  const path = "/api/admin/settings/harnesses"
  const scopedPath = `${path}?teamId=engineering+%26+design&role=member`
  assert.deepEqual(fetch.mock.calls.map(call => {
    const [url, init] = call.arguments
    return [url, init?.method, init?.body]
  }), [
    [path, undefined, undefined],
    [scopedPath, undefined, undefined],
    [scopedPath, "PUT", JSON.stringify({ disabledHarnessIds: ["codex"] })],
  ])
})

test("starting a backlog task sends a model only when specified", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async (_path: string, _init?: RequestInit) => Response.json({}))
  await startBacklogTask("task", draft, "selected-model")
  await startBacklogTask("task", draft)

  assert.deepEqual(fetch.mock.calls.map(call => {
    const [path, init] = call.arguments
    return [path, init?.method, JSON.parse(String(init?.body))]
  }), [
    ["/api/sessions/task/messages", "POST", { ...draft, modelId: "selected-model", operationKey: "board-start-task" }],
    ["/api/sessions/task/messages", "POST", { ...draft, operationKey: "board-start-task" }],
  ])
})

test("starting a backlog task propagates a rejected model selection", async t => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ error: "Model unavailable" }, { status: 400 }))
  await assert.rejects(startBacklogTask("task", draft, "unavailable-model"), {
    message: "Model unavailable", status: 400,
  })
})

test("session feedback rejects when delivery is disabled or fails", async t => {
  let outcome = "disabled"
  t.mock.method(globalThis, "fetch", async () => Response.json({ outcome }))
  await assert.rejects(api.sendSessionFeedback("session", "Expected a check"), { message: "PostHog feedback is not enabled." })
  outcome = "failed"
  await assert.rejects(api.sendSessionFeedback("session", "Expected a check"), { message: "Couldn’t send feedback to PostHog. Try again." })
  outcome = "sent"
  assert.deepEqual(await api.sendSessionFeedback("session", "Expected a check"), { outcome: "sent" })
})

test("authConfig bypasses the browser HTTP cache and forwards its abort signal", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async (_path: string, _init?: RequestInit) =>
    Response.json({ mode: "accounts", setupRequired: false, passwordSignIn: true, ssoSignIn: true }))
  const controller = new AbortController()
  const options = await api.authConfig(controller.signal)
  assert.equal(options.mode, "accounts")
  assert.equal(fetch.mock.calls.length, 1)
  const [path, init] = fetch.mock.calls[0].arguments
  assert.equal(path, "/api/auth/config")
  assert.equal(init?.cache, "no-store")
  assert.equal(init?.signal, controller.signal)
})

test("startOidcLogin bypasses the browser HTTP cache and forwards its abort signal", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async (_path: string, _init?: RequestInit) =>
    Response.json({ url: "https://idp.example.test/authorize" }))
  const controller = new AbortController()
  const { url } = await api.startOidcLogin(controller.signal)
  assert.equal(url, "https://idp.example.test/authorize")
  assert.equal(fetch.mock.calls.length, 1)
  const [path, init] = fetch.mock.calls[0].arguments
  assert.equal(path, "/api/auth/oidc/start")
  assert.equal(init?.method, "POST")
  assert.equal(init?.cache, "no-store")
  assert.equal(init?.signal, controller.signal)
})

test("an unchanged session list comes back as a 304 with the list already held", async t => {
  const list = { folders: [], sessions: [{ id: "a", title: "first" }] }
  const next = { folders: [], sessions: [{ id: "a", title: "second" }] }
  let current: { etag: string; body: typeof list } = { etag: 'W/"one"', body: list }
  const fetch = t.mock.method(globalThis, "fetch", async (_path: string, init?: RequestInit) => {
    const held = (init?.headers as Record<string, string> | undefined)?.["if-none-match"]
    return held === current.etag
      ? new Response(null, { status: 304, headers: { etag: current.etag } })
      : Response.json(current.body, { headers: { etag: current.etag } })
  })
  const sent = () => fetch.mock.calls.map(call => (call.arguments[1]?.headers as Record<string, string> | undefined)?.["if-none-match"])

  const first = await api.listSessions()
  assert.deepEqual(first, list)
  // The second request names what the first one returned and gets the same list back without a body.
  assert.equal(await api.listSessions(), first)
  assert.deepEqual(sent().slice(-1), ['W/"one"'])

  current = { etag: 'W/"two"', body: next }
  assert.deepEqual(await api.listSessions(), next)
  assert.equal(await api.listSessions(), await api.listSessions())
  assert.deepEqual(sent().slice(-2), ['W/"two"', 'W/"two"'])

  // A server that sends no tag is asked for the whole list every time, as before.
  fetch.mock.mockImplementation(async () => Response.json(list))
  assert.deepEqual(await api.listSessions(), list)
  await api.listSessions()
  assert.equal(sent().at(-1), undefined)

  // A failed request changes nothing about the next one.
  fetch.mock.mockImplementationOnce(async () => Response.json({ error: "down" }, { status: 503 }))
  await assert.rejects(api.listSessions(), { status: 503 })
  assert.deepEqual(await api.listSessions(), list)
})

test("the held session list is dropped when the sign-in ends", async t => {
  const globals = globalThis as unknown as { window?: unknown }
  const original = globals.window
  globals.window = { dispatchEvent: () => true }
  t.after(() => { globals.window = original })
  let status = 200
  const fetch = t.mock.method(globalThis, "fetch", async (_path: string, _init?: RequestInit) => status === 200
    ? Response.json({ folders: [], sessions: [{ id: "mine" }] }, { headers: { etag: 'W/"mine"' } })
    : Response.json({ error: "Not authenticated" }, { status }))
  const sent = () => (fetch.mock.calls.at(-1)!.arguments[1]?.headers as Record<string, string> | undefined)?.["if-none-match"]
  await api.listSessions()
  await api.listSessions()
  assert.equal(sent(), 'W/"mine"')
  status = 401
  await assert.rejects(api.secretNames(), { status: 401 })
  status = 200
  // Whoever signs in next starts without the previous person's list.
  await api.listSessions()
  assert.equal(sent(), undefined)
})

test("a row request names the rows it wants, and stops asking a server that answers with the whole list", async t => {
  let partial = true
  const fetch = t.mock.method(globalThis, "fetch", async (_path: string, _init?: RequestInit) =>
    Response.json(partial ? { partial: true, sessions: [{ id: "sess-1" }] } : { folders: [], sessions: [{ id: "sess-1" }, { id: "sess-2" }] }))
  assert.deepEqual(await api.listSessionRows(["sess-1", "sess 2"]), { partial: true, sessions: [{ id: "sess-1" }] })
  assert.equal(fetch.mock.calls[0].arguments[0], "/api/sessions?ids=sess-1,sess%202")

  // An older server ignores the names and sends everything. Asking it again would double every refresh.
  partial = false
  assert.equal((await api.listSessionRows(["sess-1"])).partial, undefined)
  assert.equal(fetch.mock.callCount(), 2)
  assert.deepEqual(await api.listSessionRows(["sess-1"]), { sessions: [] })
  assert.equal(fetch.mock.callCount(), 2)
})

test("the checkouts a Git status read found are kept for the Files panel", async t => {
  const repository = { path: "repositories/acme/widgets", repository: "acme/widgets", branch: "main", dirty: true, ahead: null, upstream: null, lastCommit: null }
  let repositories: object[] = []
  t.mock.method(globalThis, "fetch", async () => Response.json({ repositories, truncated: false }))
  assert.equal(api.knownCheckouts("session-checkouts"), undefined)
  await api.sessionGit("session-checkouts")
  assert.equal(api.knownCheckouts("session-checkouts"), undefined, "an empty list still shows as loading until it is read again")
  repositories = [repository]
  await api.sessionGit("session-checkouts")
  assert.deepEqual(api.knownCheckouts("session-checkouts"), [repository])
  assert.equal(api.knownCheckouts("another-session"), undefined)
})

test("a read of the changes tries once more when the workspace is briefly not ready", async t => {
  const answers = [Response.json({ error: "not ready" }, { status: 409 }), Response.json({ files: [{ file: "src/app.ts", status: "modified" }], truncated: false })]
  const fetch = t.mock.method(globalThis, "fetch", async () => answers.shift()!)
  assert.deepEqual(await api.sessionGitChanges("session-unready", "repositories/acme/widgets"), { files: [{ file: "src/app.ts", status: "modified" }], truncated: false })
  assert.equal(fetch.mock.callCount(), 2)
  // Any other failure is reported at once, and so is a workspace that is still not ready the second time.
  answers.push(Response.json({ error: "gone" }, { status: 404 }))
  await assert.rejects(api.sessionGitChanges("session-unready", "repositories/acme/widgets"), /gone/)
  answers.push(Response.json({ error: "not ready" }, { status: 409 }), Response.json({ error: "not ready" }, { status: 409 }))
  await assert.rejects(api.sessionGitChanges("session-unready", "repositories/acme/widgets"), /not ready/)
  assert.equal(fetch.mock.callCount(), 5)
})

test("a slow answer to an earlier Git status read does not replace a later one's checkouts", async t => {
  const repository = (path: string) => ({ path, repository: "acme/widgets", branch: "main", dirty: false, ahead: null, upstream: null, lastCommit: null })
  const answers: ((response: Response) => void)[] = []
  t.mock.method(globalThis, "fetch", () => new Promise<Response>(resolve => { answers.push(resolve) }))
  const earlier = api.sessionGit("session-order")
  const later = api.sessionGit("session-order")
  answers[1](Response.json({ repositories: [repository("new")], truncated: false }))
  await later
  answers[0](Response.json({ repositories: [repository("old")], truncated: false }))
  assert.deepEqual((await earlier).repositories, [repository("old")], "each caller still gets its own answer")
  assert.deepEqual(api.knownCheckouts("session-order"), [repository("new")])
})

function bootRequests(t: TestContext, requests: Record<string, { at: number; response: Promise<Response> }>) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window")
  const events: string[] = []
  const page = { moyaiBoot: { requests }, dispatchEvent: (event: Event) => events.push(event.type) }
  Object.defineProperty(globalThis, "window", { configurable: true, value: page })
  t.after(() => previous ? Object.defineProperty(globalThis, "window", previous) : Reflect.deleteProperty(globalThis, "window"))
  return events
}

test("a read the page already started is not sent again", async t => {
  const list = { sessions: [], folders: [] }
  bootRequests(t, { "/api/sessions": { at: Date.now(), response: Promise.resolve(Response.json(list)) } })
  const fetch = t.mock.method(globalThis, "fetch", async (_path: string, _init?: RequestInit) => Response.json({ sessions: ["live"], folders: [] }))
  assert.deepEqual(await api.listSessions(), list)
  assert.equal(fetch.mock.callCount(), 0)
  assert.deepEqual(await api.listSessions(), { sessions: ["live"], folders: [] })
  assert.equal(fetch.mock.callCount(), 1)
})

test("an early answer is only reused for the same read, and never one from before sign-in", async t => {
  const events = bootRequests(t, {
    "/api/sessions": { at: Date.now(), response: Promise.resolve(Response.json({ error: "Not authenticated" }, { status: 401 })) },
    "/api/sessions/sess-1?tail=100": { at: Date.now(), response: Promise.resolve(Response.json({ session: { id: "early" } })) },
  })
  const fetch = t.mock.method(globalThis, "fetch", async (_path: string, _init?: RequestInit) => Response.json({ sessions: [], folders: [], ok: true }))
  assert.deepEqual(await api.listSessions(), { sessions: [], folders: [], ok: true })
  assert.deepEqual(events, [], "only a live 401 means the session ended")
  await api.editSession("sess-1", { title: "Renamed" })
  await api.getSession("sess-1", true)
  assert.deepEqual(await api.getSession("sess-1"), { session: { id: "early" } })
  assert.deepEqual(fetch.mock.calls.map(call => [call.arguments[0], call.arguments[1]?.method]), [
    ["/api/sessions", undefined], ["/api/sessions/sess-1", "PATCH"], ["/api/sessions/sess-1?metadataOnly=true", undefined],
  ])
})

test("opening a session asks for its latest events, and history and refreshes never ask for all of them", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async (_path: string, _init?: RequestInit) => Response.json({}))
  const controller = new AbortController()
  await api.getSession("a/b")
  await api.getSession("a/b", true)
  await api.getSessionHistory("a/b", 901, 500, controller.signal)
  assert.deepEqual(fetch.mock.calls.map(call => call.arguments[0]),
    ["/api/sessions/a%2Fb?tail=100", "/api/sessions/a%2Fb?metadataOnly=true", "/api/sessions/a%2Fb/history?before=901&limit=500"])
  assert.equal(fetch.mock.calls[2].arguments[1]?.signal, controller.signal)
})
