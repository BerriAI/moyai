import assert from "node:assert/strict"
import { test } from "node:test"
import type { Session } from "@moyai/shared"
import { sessionListChanges, sessionListStamp } from "./session-list-changes.js"

const session = (id: string, more: Partial<Session> = {}) => ({ id, title: id, status: "idle", updatedAt: "2027-01-01T00:00:00.000Z", ...more }) as Session
const details = (more: { folders?: { id: string; name: string }[]; shared?: string } = {}) => ({ folders: [], shared: "[]", ...more })

test("a connection is told what changed, not the whole list again", () => {
  const changes = sessionListChanges()
  const a = session("a"), b = session("b"), c = session("c")

  const first = changes([a, b, c], details())
  // The viewer's list may predate the connection, so the first message only names the list it starts from.
  assert.deepEqual(first, { sessions: [], removed: [], stamp: first?.stamp, refetch: true })
  assert.equal(first?.stamp, sessionListStamp([c, a, b], details()), "a list response with the same content has the same stamp, in any order")

  assert.equal(changes([a, b, c], details()), null, "nothing changed, so nothing is sent")

  const running = session("b", { status: "running" })
  const second = changes([running, a, c], details())
  assert.deepEqual(second?.sessions, [running], "one session changed among three, and only it is sent")
  assert.deepEqual(second?.removed, [])
  assert.equal(second?.refetch, undefined)
  assert.equal(second?.folders, undefined)
  assert.equal(second?.stamp, sessionListStamp([a, running, c], details()))
  assert.notEqual(second?.stamp, first?.stamp)

  const created = session("d")
  const third = changes([created, running, a], details())
  assert.deepEqual(third?.sessions, [created])
  assert.deepEqual(third?.removed, ["c"])
})

test("folders ride along only when they change, and a joined session asks the viewer to read the list", () => {
  const changes = sessionListChanges()
  const a = session("a")
  changes([a], details())

  const folders = [{ id: "f1", name: "Billing" }]
  const moved = changes([a], details({ folders }))
  assert.deepEqual(moved, { sessions: [], removed: [], folders, stamp: sessionListStamp([a], details({ folders })) })
  assert.equal(changes([a], details({ folders })), null)

  // A joined session is not in the viewer's own list. Their request checks access before listing it.
  const joined = changes([a], details({ folders, shared: '[["s1","Theirs"]]' }))
  assert.deepEqual(joined, { sessions: [], removed: [], stamp: joined?.stamp, refetch: true })
  assert.notEqual(joined?.stamp, moved?.stamp)
})

test("each connection follows its own list", () => {
  const one = sessionListChanges(), two = sessionListChanges()
  const a = session("a")
  one([a], details())
  const renamed = session("a", { title: "Renamed" })
  assert.deepEqual(one([renamed], details())?.sessions, [renamed])
  // The second connection opened after the rename, so it has nothing to catch up on.
  two([renamed], details())
  assert.equal(two([renamed], details()), null)
})
