import assert from "node:assert/strict"
import { test } from "node:test"
import type { Session } from "@moyai/shared"
import type { Store } from "../db/store.js"
import { joinedSessionsState } from "./session-list.js"

const joined = (more: Partial<Session> = {}) => ({
  id: "theirs", userId: "ada", title: "Fix the build", status: "idle", pinned: false, updatedAt: "2027-01-01T00:00:00.000Z",
  pullRequests: [{ repository: "o/r", prNumber: 7, branch: "task", status: "open" }], ...more,
}) as Session
const reading = (sessions: Session[], goals: { sessionId: string; userId: string; updatedAt: string }[] = []) =>
  ({ participatedSessions: async () => sessions, listGoals: async () => goals }) as unknown as Store
const shared = async (sessions: Session[], goals?: Parameters<typeof reading>[1]) => (await joinedSessionsState(reading(sessions, goals), "me", 50)).shared

test("what a list says about joined sessions changes with anything their rows show", async () => {
  const before = await shared([joined()])
  assert.equal(await shared([joined()]), before, "the same rows are named the same")
  // A pull request merges. The session itself is not touched, so its `updatedAt` stays.
  assert.notEqual(await shared([joined({ pullRequests: [{ repository: "o/r", prNumber: 7, branch: "task", status: "merged" }] })]), before)
  assert.notEqual(await shared([joined({ status: "running" })]), before)
  assert.notEqual(await shared([joined({ pinned: true })]), before)
  assert.notEqual(await shared([]), before)
})

test("a joined session's goal is part of it, and the viewer's own goals are not", async () => {
  const before = await shared([joined()])
  const theirs = { sessionId: "theirs", userId: "ada", updatedAt: "2027-01-01T00:01:00.000Z" }
  assert.notEqual(await shared([joined()], [theirs]), before)
  // The viewer's own sessions reach them as changes on the stream, goal and all.
  const mine = { sessionId: "mine", userId: "me", updatedAt: "2027-01-01T00:02:00.000Z" }
  assert.equal(await shared([joined()], [mine]), before)
  assert.deepEqual((await joinedSessionsState(reading([joined()], [mine, theirs]), "me", 50)).goals, [["mine", mine.updatedAt], ["theirs", theirs.updatedAt]])
})

test("sessions already read are not read again", async () => {
  const store = { participatedSessions: async () => { throw new Error("read twice") }, listGoals: async () => [] } as unknown as Store
  assert.equal((await joinedSessionsState(store, "me", 50, [joined()])).shared, await shared([joined()]))
})
