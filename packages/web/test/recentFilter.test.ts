import assert from "node:assert/strict"
import test from "node:test"
import { SessionSchema } from "@moyai/shared"
import {
  availableRecentFilter, matchesRecentFilter, noRecentFilter, recentFilterLabel, recentFilterOptions, type RecentFilter,
} from "../src/components/recentFilterState"

const at = "2026-11-22T12:00:00Z"
const session = (id: string, patch: object = {}) => SessionSchema.parse({
  id, title: id, userId: "me", teamId: "blue", modelId: "test", harnessId: "test", blueprintId: "test",
  createdAt: at, updatedAt: at, lastActiveAt: at, ...patch,
})
const rows = [
  { session: session("mine-web"), isSlack: false },
  { session: session("mine-slack"), isSlack: true },
  { session: session("olivia", { userId: "u-olivia", sharedBy: "Olivia Owner" }), isSlack: true },
  { session: session("amir", { userId: "u-amir", sharedBy: "Amir Ali" }), isSlack: true },
  { session: session("outsider", { userId: "u-out", teamId: "red", sharedBy: "Sam Elsewhere" }), isSlack: true },
]
const shown = (filter: RecentFilter, teamId: string | null = "blue") =>
  rows.filter(row => matchesRecentFilter(row, filter, teamId)).map(row => row.session.id)

test("the Recent filter separates my sessions, my team's and one teammate's, and Slack from the web app", () => {
  assert.deepEqual(shown(noRecentFilter), ["mine-web", "mine-slack", "olivia", "amir", "outsider"])
  assert.deepEqual(shown({ by: "me", source: "anywhere" }), ["mine-web", "mine-slack"])
  // The team includes me and leaves out someone who shared a session from another team.
  assert.deepEqual(shown({ by: "team", source: "anywhere" }), ["mine-web", "mine-slack", "olivia", "amir"])
  assert.deepEqual(shown({ by: "user:u-olivia", source: "anywhere" }), ["olivia"])
  assert.deepEqual(shown({ by: "team", source: "slack" }), ["mine-slack", "olivia", "amir"])
  assert.deepEqual(shown({ by: "anyone", source: "web" }), ["mine-web"])
  // Without a team, nobody else counts as a teammate.
  assert.deepEqual(shown({ by: "team", source: "anywhere" }, null), ["mine-web", "mine-slack"])
  const teamless = rows.map(row => ({ ...row, session: { ...row.session, teamId: null } }))
  assert.deepEqual(recentFilterOptions(teamless, null).people, [])
})

test("the menu offers only what the list can separate and names the active filter", () => {
  const options = recentFilterOptions(rows, "blue")
  assert.deepEqual(options, { shared: true, sources: true,
    people: [{ id: "u-amir", name: "Amir Ali" }, { id: "u-olivia", name: "Olivia Owner" }] })
  assert.deepEqual(recentFilterOptions(rows.slice(0, 1), "blue"), { shared: false, sources: false, people: [] })
  assert.equal(recentFilterLabel(noRecentFilter, options), "")
  assert.equal(recentFilterLabel({ by: "me", source: "slack" }, options), "Mine · Slack")
  assert.equal(recentFilterLabel({ by: "team", source: "web" }, options), "Team · Web")
  assert.equal(recentFilterLabel({ by: "user:u-amir", source: "anywhere" }, options), "Amir Ali")
  // A teammate whose sessions left the list, or a source that no longer varies, stops filtering.
  const fewer = recentFilterOptions(rows.slice(0, 3), "blue")
  assert.deepEqual(availableRecentFilter({ by: "user:u-amir", source: "slack" }, fewer), { by: "anyone", source: "slack" })
  assert.deepEqual(availableRecentFilter({ by: "user:u-olivia", source: "slack" }, fewer), { by: "user:u-olivia", source: "slack" })
  assert.deepEqual(availableRecentFilter({ by: "team", source: "web" }, recentFilterOptions(rows.slice(1, 2), "blue")), noRecentFilter)
})
