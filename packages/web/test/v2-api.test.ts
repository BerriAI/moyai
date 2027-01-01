import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import "fake-indexeddb/auto"
import type { Session, SessionEvent } from "@moyai/shared"
import { api, startBacklogTask } from "../src/v2-api"
import { DeviceSessions } from "../src/deviceSessions"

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

/** A signed-in tab with a transcript and the session list on the device. */
async function deviceCopy() {
  const store = new DeviceSessions("owner")
  const event: SessionEvent = {
    id: "event-1", seq: 1, sessionId: "session", runId: null, kind: "user_message",
    payload: { text: "private words" }, createdAt: new Date(0).toISOString(),
  }
  store.saveTranscript("session", [event])
  store.saveList([{ id: "session", title: "Private title" } as Session], [])
  await store.flush()
  assert.ok(await store.readTranscript("session"))
  assert.ok(await store.readList())
  const empty = async () => !await store.readTranscript("session") && !await store.readList()
  return { store, empty }
}

test("a request the server answers with 401 removes what the sign-in stored on the device", async t => {
  const events: string[] = []
  let status = 503
  t.mock.method(globalThis, "fetch", async () => Response.json({ error: "Refused" }, { status }))
  Object.defineProperty(globalThis, "window", { configurable: true, value: { dispatchEvent: (event: Event) => events.push(event.type) } })
  t.after(() => Reflect.deleteProperty(globalThis, "window"))
  const { empty } = await deviceCopy()
  // A failure that says nothing about the sign-in keeps the copy.
  await assert.rejects(api.listSessions(), { status: 503 })
  for (let turn = 0; turn < 20; turn++) await new Promise(resolve => setImmediate(resolve))
  assert.equal(await empty(), false)

  // Neither does a refused sign-in attempt, which another tab's stale sign-in form can send.
  status = 401
  await assert.rejects(api.passwordSignIn("user@example.test", "wrong"), { status: 401 })
  for (let turn = 0; turn < 20; turn++) await new Promise(resolve => setImmediate(resolve))
  assert.equal(await empty(), false)

  await assert.rejects(api.listSessions(), { status: 401 })
  assert.deepEqual(events, ["moyai-session-ended", "moyai-session-ended"])
  for (let turn = 0; turn < 50 && !await empty(); turn++) await new Promise(resolve => setImmediate(resolve))
  assert.equal(await empty(), true)
})

test("signing out removes the device copy before the request is sent, and again after it", async t => {
  const { empty } = await deviceCopy()
  const emptyAtRequest: boolean[] = []
  let late: Awaited<ReturnType<typeof deviceCopy>> | undefined
  const fetch = t.mock.method(globalThis, "fetch", async (_path: string, _init?: RequestInit) => {
    emptyAtRequest.push(await empty())
    // Another tab loads while the cookie is still valid and stores the account's sessions again.
    late = await deviceCopy()
    return Response.json({ ok: true })
  })
  await api.logout()
  assert.deepEqual(fetch.mock.calls.map(call => call.arguments[0]), ["/api/auth/logout"])
  assert.deepEqual(emptyAtRequest, [true])
  assert.equal(await late!.empty(), true)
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
