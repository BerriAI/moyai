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

test("an unchanged session list comes back as a 304 and whole-list requests never overlap", async t => {
  const list = { folders: [], sessions: [{ id: "a", title: "first" }] }
  const next = { folders: [], sessions: [{ id: "a", title: "second" }] }
  let current: { etag: string; body: typeof list } = { etag: 'W/"one"', body: list }
  const gates: Array<() => void> = []
  let hold = false
  let out = 0
  let mostOut = 0
  const fetch = t.mock.method(globalThis, "fetch", async (_path: string, init?: RequestInit) => {
    out += 1
    mostOut = Math.max(mostOut, out)
    if (hold) await new Promise<void>(resolve => { gates.push(resolve) })
    out -= 1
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
  assert.deepEqual(sent(), [undefined, 'W/"one"'])

  current = { etag: 'W/"two"', body: next }
  assert.deepEqual(await api.listSessions(), next)
  assert.deepEqual(sent(), [undefined, 'W/"one"', 'W/"one"'])

  // Calls made while a request is out wait for it and share one conditional request.
  hold = true
  const slow = api.listSessions()
  const waiting = [api.listSessions(), api.listSessions(), api.listSessions()]
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(fetch.mock.callCount(), 4)
  gates.shift()!()
  await slow
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(fetch.mock.callCount(), 5)
  gates.shift()!()
  const shared = await Promise.all(waiting)
  assert.equal(new Set(shared).size, 1)
  assert.equal(fetch.mock.callCount(), 5)
  assert.equal(mostOut, 1)
  assert.equal(sent().at(-1), 'W/"two"')

  // A failed request frees the next one instead of holding the list up.
  hold = false
  fetch.mock.mockImplementationOnce(async () => Response.json({ error: "down" }, { status: 503 }))
  await assert.rejects(api.listSessions(), { status: 503 })
  assert.deepEqual(await api.listSessions(), next)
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

test("a whole-list request that hangs does not hold up the next one for good", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] })
  let release!: () => void
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ folders: [], sessions: [] }))
  await api.listSessions()
  fetch.mock.mockImplementationOnce(() => new Promise<Response>(resolve => { release = () => resolve(Response.json({ folders: [], sessions: [] })) }))
  const hung = api.listSessions()
  // The wait is measured from when the request went out, not from when a caller started waiting for it.
  t.mock.timers.tick(20_000)
  const after = api.listSessions()
  await Promise.resolve()
  const before = fetch.mock.callCount()
  t.mock.timers.tick(9_999)
  await Promise.resolve()
  assert.equal(fetch.mock.callCount(), before)
  t.mock.timers.tick(1)
  assert.deepEqual(await after, { folders: [], sessions: [] })
  assert.equal(fetch.mock.callCount(), before + 1)
  release()
  await hung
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
    "/api/sessions/sess-1": { at: Date.now(), response: Promise.resolve(Response.json({ session: { id: "early" } })) },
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
