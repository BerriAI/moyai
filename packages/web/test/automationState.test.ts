import assert from "node:assert/strict"
import test from "node:test"
import { AutomationSchema, BotSchema, type Automation } from "@moyai/shared"
import { automationAgent, automationScheduleLabel, lastRun, relativeTime, runState, scheduleZone } from "../src/components/automationState"

const stamp = "2026-12-01T12:00:00Z"
const auto = (change: Partial<Automation> = {}) => AutomationSchema.parse({
  id: "auto-1", name: "Brief", ownerId: "moe", triggerType: "cron", cronExpression: "0 9 * * *", prompt: "Go", createdAt: stamp, updatedAt: stamp, ...change,
})

test("schedules read as words, and an unusual cron stays visible", () => {
  for (const [cronExpression, label] of [
    ["0 9 * * *", "Every day at 9:00 AM"], ["30 16 * * 1-5", "Weekdays at 4:30 PM"], ["0 8 * * 1", "Every Monday at 8:00 AM"],
    ["*/15 * * * *", "Every 15 minutes"], ["0 * * * *", "Every hour"], ["5 * * * *", "Every hour at :05"], ["0 10 1 * *", "Monthly on day 1 at 10:00 AM"],
    // Cron restarts each hour, so */25 is not every 25 minutes.
    ["*/25 * * * *", "Custom schedule · */25 * * * *"], ["0 9 1 6 *", "Custom schedule · 0 9 1 6 *"],
  ]) assert.equal(automationScheduleLabel(auto({ cronExpression })), label)
})

test("a schedule names its time zone only when its clock differs from the viewer's", () => {
  const at = new Date("2026-12-25T18:00:00Z")
  assert.equal(scheduleZone(auto({ timezone: "UTC" }), "Etc/UTC", at), "")
  assert.equal(scheduleZone(auto({ timezone: "America/Los_Angeles" }), "UTC", at), "PST")
  assert.equal(scheduleZone(auto({ timezone: "America/Los_Angeles", cronExpression: "*/15 * * * *" }), "UTC", at), "")
  assert.equal(scheduleZone(auto({ timezone: "Not/AZone" }), "UTC", at), "Not/AZone")
})

test("times are relative to the viewer's calendar day", () => {
  const now = new Date(2026, 11, 25, 23, 30)
  const at = (...parts: [number, number, number, number]) => relativeTime(new Date(...parts).toISOString(), now).split(",")[0]
  assert.equal(at(2026, 11, 25, 1), "Today")
  assert.equal(at(2026, 11, 26, 0), "Tomorrow")
  assert.equal(at(2026, 11, 24, 23), "Yesterday")
  assert.equal(at(2026, 11, 28, 9), new Date(2026, 11, 28).toLocaleDateString(undefined, { weekday: "long" }))
  assert.equal(at(2027, 0, 1, 9), new Date(2027, 0, 1).toLocaleDateString(undefined, { month: "short", day: "numeric" }))
  assert.equal(relativeTime("nope"), "Unavailable")
})

test("the rows of a list share their date formatters, and read the same as one built for each", t => {
  const Real = Intl.DateTimeFormat
  let built = 0
  t.mock.method(Intl, "DateTimeFormat", function (...args: ConstructorParameters<typeof Intl.DateTimeFormat>) { built++; return new Real(...args) })
  const now = new Date(2026, 11, 25, 23, 30)
  const zone = new Real().resolvedOptions().timeZone
  const dates = [[2026, 11, 25, 1], [2026, 11, 28, 9], [2027, 0, 1, 9], [2028, 5, 1, 9]].map(([year, month, day, hour]) => new Date(year, month, day, hour).toISOString())
  for (let row = 0; row < 30; row++) {
    assert.equal(scheduleZone(auto({ timezone: "Asia/Tokyo" }), "Europe/Paris", now), "GMT+9")
    for (const date of dates) relativeTime(date, now, zone)
  }
  // Three for the schedule's zone, then the time and the three ways a day is written.
  assert.ok(built <= 7, `30 rows built ${built} formatters`)
  for (const date of dates) assert.equal(relativeTime(date, now, zone), relativeTime(date, now))
  // Some devices name a zone that a formatter refuses. The time is still written, in the device's own zone.
  assert.equal(relativeTime(dates[1], now, "Etc/Unknown"), relativeTime(dates[1], now))
})

test("the last run covers attempts that never started a session", () => {
  assert.equal(lastRun(auto(), []), null)
  for (const [lastRunStatus, state] of [
    ["succeeded", "finished"], ["failed", "failed"], ["auth_required", "sign_in"], ["condition_not_met", "skipped"], ["skipped_concurrency", "skipped"], ["running", "running"],
  ] as const) assert.deepEqual(lastRun(auto({ lastRunAt: stamp, lastRunStatus }), []), { state, at: stamp })
  assert.equal(lastRun(auto({ lastRunAt: stamp, lastRunStatus: "running", lastRunSessionId: "s" }), [{ id: "s", status: "waiting_approval" }])?.state, "approval")
  assert.equal(lastRun(auto({ lastRunAt: stamp, lastRunStatus: "succeeded", lastRunSessionId: "s" }), [{ id: "s", status: "waiting_approval" }])?.state, "finished", "a later reply is not the run")
})

test("a run keeps its own outcome when its session pauses or gets a reply", () => {
  const latest = auto({ lastRunSessionId: "new", lastRunStatus: "succeeded" })
  assert.equal(runState({ id: "old", status: "paused" }, "failed", latest), "failed")
  assert.equal(runState({ id: "old", status: "running" }, "completed", latest), "finished")
  assert.equal(runState({ id: "old", status: "idle" }, "interrupted", latest), "failed")
  assert.equal(runState({ id: "new", status: "allocating" }, "queued", latest), "running")
  assert.equal(runState({ id: "old", status: "paused" }, undefined, latest), "ended", "an unknown outcome is not called a success")
  assert.equal(runState({ id: "new", status: "running" }, undefined, latest), "running")
})

test("only the latest run can show as skipped", () => {
  const skipped = auto({ lastRunSessionId: "new", lastRunStatus: "condition_not_met" })
  assert.equal(runState({ id: "new", status: "paused" }, "completed", skipped), "skipped")
  assert.equal(runState({ id: "old", status: "paused" }, "completed", skipped), "finished")
})

test("an automation shows who runs it", () => {
  const bot = BotSchema.parse({ id: "bot-1", name: "Build bot", avatarIcon: "fox", ownerId: "moe", createdAt: stamp, updatedAt: stamp })
  assert.equal(automationAgent(auto(), undefined).name, "Moyai")
  assert.equal(automationAgent(auto({ botId: "bot-1" }), [bot]).name, "Build bot")
  assert.equal(automationAgent(auto({ botId: "bot-1" }), undefined).name, "Bot", "still loading")
  assert.equal(automationAgent(auto({ botId: "gone" }), [bot]).name, "Unavailable bot")
})
