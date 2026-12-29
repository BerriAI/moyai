import assert from "node:assert/strict"
import { test } from "node:test"
import { readDesktopRequest, sessionAlerts, updateUnseen } from "../src/desktop"
import { allowsAlert, parseNotificationPreference } from "../src/notificationPreference"
import { straightToSso } from "../src/sessionRecovery"

const request = { key: "k".repeat(43), port: 50123, state: "s".repeat(32) }
const link = { pathname: "/desktop/sign-in", search: `?key=${request.key}&port=${request.port}&state=${request.state}` }

function memory() {
  const values = new Map<string, string>()
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  }
}

test("a desktop sign-in survives the identity provider redirect, then expires", () => {
  const storage = memory()
  const pending = { request, expires: 9 * 60_000 }
  assert.deepEqual(readDesktopRequest(link, storage, 0), pending)
  assert.deepEqual(readDesktopRequest({ pathname: "/", search: "" }, storage, 60_000), pending)
  assert.equal(readDesktopRequest({ pathname: "/", search: "" }, storage, 11 * 60_000), null)
  assert.equal(readDesktopRequest({ pathname: "/", search: "" }, storage, 0), null)
})

test("a malformed desktop link opens Moyai as usual", () => {
  assert.equal(readDesktopRequest({ ...link, search: link.search.replace("50123", "80") }, memory()), null)
  assert.equal(readDesktopRequest({ ...link, search: "" }, memory()), null)
})

test("alerts cover finished, failed and waiting sessions once, but not children or first loads", () => {
  const session = (id: string, status: "running" | "idle" | "failed" | "waiting_approval", parentSessionId: string | null = null) =>
    ({ id, title: id, status, parentSessionId })
  const before = new Map([["a", "running"], ["b", "running"], ["c", "running"], ["d", "idle"], ["e", "running"], ["f", "waiting_approval"]] as const)
  assert.deepEqual(sessionAlerts(before, [
    session("a", "idle"), session("b", "failed"), session("c", "waiting_approval"), session("d", "running"),
    session("e", "idle", "a"), session("f", "idle"), session("new", "idle"),
  ]).map(({ id, body }) => [id, body]), [["a", "Finished"], ["b", "Failed"], ["c", "Needs your approval"], ["f", "Finished"]])
  assert.deepEqual(sessionAlerts(new Map([["a", "idle"]]), [session("a", "idle")]), [])
})

test("notification switches and mutes silence only what they name", () => {
  const plain = { id: "s", botId: null, automationId: null }
  const chat = { id: "c", botId: "b", automationId: null }
  const run = { id: "r", botId: null, automationId: "a" }
  const allowed = (saved: object | null) =>
    [plain, chat, run].filter(session => allowsAlert(parseNotificationPreference(JSON.stringify(saved)), session, false)).map(({ id }) => id)
  assert.deepEqual(allowed(null), ["s", "c", "r"])
  assert.deepEqual(allowed({ all: false }), [])
  assert.deepEqual(allowed({ automations: false }), ["s", "c"])
  assert.deepEqual(allowed({ bots: false }), ["s", "r"])
  assert.deepEqual(allowed({ muted: ["session:s"] }), ["c", "r"])
  assert.deepEqual(allowed({ muted: ["bot:b"] }), ["s", "r"])
  assert.deepEqual(allowed({ muted: ["automation:a"] }), ["s", "c"])
  assert.deepEqual(allowed({ muted: ["bot:s"] }), ["s", "c", "r"])
  assert.equal(allowsAlert(parseNotificationPreference("{broken"), plain, true), true)
  const quietInFront = parseNotificationPreference(JSON.stringify({ focused: false }))
  assert.equal(allowsAlert(quietInFront, plain, true), false)
  assert.equal(allowsAlert(quietInFront, plain, false), true)
})

test("the desktop app never loads the identity provider in its own window", () => {
  const options = { mode: "accounts", ssoSignIn: true, passwordSignIn: true, setupRequired: false } as const
  assert.equal(straightToSso(options, "", false), true)
  assert.equal(straightToSso(options, "", true), false)
})

test("unread counts only unseen completions, once per session", () => {
  const current = new Map([["a", "idle"], ["b", "idle"], ["c", "archived"]] as const)
  const unread = updateUnseen(new Set(["b", "c", "removed"]), current, [{ id: "a" }, { id: "b" }], null)
  assert.deepEqual(unread, new Set(["a", "b"]))
  assert.equal(updateUnseen(unread, current, [], null), unread)
  assert.deepEqual(updateUnseen(unread, current, [], "a"), new Set(["b"]))
  assert.deepEqual(updateUnseen(unread, current, [{ id: "b" }], "b"), new Set(["a"]))
})

test("activity, failures and approval prompts never count as unseen finishes", () => {
  const current = new Map([["a", "running"], ["b", "waiting_approval"], ["c", "failed"], ["d", "idle"]] as const)
  const alerts = [{ id: "b" }, { id: "c" }, { id: "d" }]
  const unseen = updateUnseen(new Set(["a"]), current, alerts, null)
  assert.deepEqual(unseen, new Set(["d"]))
  const seen = updateUnseen(unseen, current, [], "d")
  assert.deepEqual(updateUnseen(seen, current, [], null), new Set())
  assert.deepEqual(updateUnseen(seen, current, alerts, null), new Set(["d"]))
})

test("a finish first seen while the sandbox suspends still counts as unseen", () => {
  for (const status of ["checkpointing", "paused"] as const) {
    const alerts = sessionAlerts(new Map([["a", "running"]]), [{ id: "a", title: "A", status, parentSessionId: null }])
    assert.deepEqual(updateUnseen(new Set(), new Map([["a", status]]), alerts, null), new Set(["a"]))
  }
})
