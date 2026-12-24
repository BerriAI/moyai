import assert from "node:assert/strict"
import test from "node:test"
import { SessionSchema } from "@moyai/shared"
import {
  availableSessionFilter, matchesSessionFilter, noSessionFilter, sessionFilterLabel, sessionFilterOptions, type SessionFilter,
} from "../src/components/sessionFilterState"

const at = "2026-11-22T12:00:00Z"
const session = (id: string, patch: object = {}) => SessionSchema.parse({
  id, title: id, userId: "me", teamId: "blue", modelId: "test", harnessId: "test", blueprintId: "test",
  createdAt: at, updatedAt: at, lastActiveAt: at, ...patch,
})
const rows = [
  { session: session("mine-web"), isSlack: false },
  { session: session("mine-slack"), isSlack: true },
  { session: session("olivia", { userId: "u-olivia", sharedBy: "Olivia Owner" }), isSlack: true },
  { session: session("amir", { userId: "u-amir", sharedBy: "Amir Ali", folderId: "f-api" }), isSlack: true },
  { session: session("outsider", { userId: "u-out", teamId: "red", sharedBy: "Sam Elsewhere" }), isSlack: true },
]
const folders = [{ id: "f-api", name: "API" }, { id: "f-web", name: "Web" }]
const filter = (patch: Partial<SessionFilter>): SessionFilter => ({ ...noSessionFilter, ...patch })
const shown = (patch: Partial<SessionFilter>, teamId: string | null = "blue") =>
  rows.filter(row => matchesSessionFilter(row, filter(patch), teamId)).map(row => row.session.id)

test("the Recent filter separates my sessions, my team's and one teammate's, and Slack from the web app", () => {
  assert.deepEqual(shown(noSessionFilter), ["mine-web", "mine-slack", "olivia", "amir", "outsider"])
  assert.deepEqual(shown({ by: "me" }), ["mine-web", "mine-slack"])
  // The team includes me and leaves out someone who shared a session from another team.
  assert.deepEqual(shown({ by: "team" }), ["mine-web", "mine-slack", "olivia", "amir"])
  assert.deepEqual(shown({ by: "user:u-olivia" }), ["olivia"])
  assert.deepEqual(shown({ by: "team", source: "slack" }), ["mine-slack", "olivia", "amir"])
  assert.deepEqual(shown({ by: "anyone", source: "web" }), ["mine-web"])
  // Without a team, nobody else counts as a teammate.
  assert.deepEqual(shown({ by: "team" }, null), ["mine-web", "mine-slack"])
  const teamless = rows.map(row => ({ ...row, session: { ...row.session, teamId: null } }))
  assert.deepEqual(sessionFilterOptions(teamless, null).people, [])
})

test("the project filter means the same thing as the board's project choices", () => {
  assert.deepEqual(shown({ project: "folder:f-api" }), ["amir"])
  assert.deepEqual(shown({ project: "folder:f-web" }), [])
  assert.deepEqual(shown({ project: "none" }), ["mine-web", "mine-slack", "olivia", "outsider"])
  // Dimensions combine: one teammate's work inside one project.
  assert.deepEqual(shown({ by: "user:u-amir", project: "folder:f-api" }), ["amir"])
  assert.deepEqual(shown({ by: "me", project: "folder:f-api" }), [])
})

test("the menu offers only what the list can separate and names the active filter", () => {
  const options = sessionFilterOptions(rows, "blue", folders)
  assert.deepEqual(options, { shared: true, sources: true, folders,
    people: [{ id: "u-amir", name: "Amir Ali" }, { id: "u-olivia", name: "Olivia Owner" }] })
  assert.deepEqual(sessionFilterOptions(rows.slice(0, 1), "blue"), { shared: false, sources: false, people: [], folders: [] })
  assert.equal(sessionFilterLabel(noSessionFilter, options), "")
  assert.equal(sessionFilterLabel(filter({ by: "me", source: "slack" }), options), "Mine · Slack")
  assert.equal(sessionFilterLabel(filter({ by: "team", source: "web" }), options), "Team · Web")
  assert.equal(sessionFilterLabel(filter({ by: "user:u-amir" }), options), "Amir Ali")
  assert.equal(sessionFilterLabel(filter({ project: "folder:f-api" }), options), "API")
  assert.equal(sessionFilterLabel(filter({ by: "me", project: "none" }), options), "Mine · No project")
  // A teammate whose sessions left the list, a source that no longer varies, or a deleted project stops filtering.
  const fewer = sessionFilterOptions(rows.slice(0, 3), "blue", folders)
  assert.deepEqual(availableSessionFilter(filter({ by: "user:u-amir", source: "slack" }), fewer), filter({ by: "anyone", source: "slack" }))
  assert.deepEqual(availableSessionFilter(filter({ by: "user:u-olivia", source: "slack" }), fewer), filter({ by: "user:u-olivia", source: "slack" }))
  assert.deepEqual(availableSessionFilter(filter({ by: "team", source: "web" }), sessionFilterOptions(rows.slice(1, 2), "blue")), noSessionFilter)
  assert.deepEqual(availableSessionFilter(filter({ project: "folder:f-api" }), fewer), filter({ project: "folder:f-api" }))
  assert.deepEqual(availableSessionFilter(filter({ project: "folder:gone" }), fewer), noSessionFilter)
  assert.deepEqual(availableSessionFilter(filter({ project: "none" }), sessionFilterOptions(rows, "blue")), noSessionFilter)
})
