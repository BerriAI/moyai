import assert from "node:assert/strict"
import { test } from "node:test"
import { SessionSchema } from "@moyai/shared"
import { dailyCounts, outcomeHeadline } from "../src/components/outcomeNumbers"
import { anyBotNeedsYou, botState } from "../src/components/botWorkState"

const at = "2026-12-01T12:00:00Z"
const session = (change: object) => SessionSchema.parse({
  id: "chat", userId: "alex", botId: "bot", isBotChat: true, title: "Bot", harnessId: "h", modelId: "m", blueprintId: "b", createdAt: at, updatedAt: at, lastActiveAt: at, ...change,
})

test("a bot needs you when it or anything it started is waiting, ahead of running work", () => {
  const chat = session({})
  const task = session({ id: "task", isBotChat: false, taskKey: "t", parentSessionId: "chat", status: "running" })
  // A session a task started may not name the bot itself.
  const child = session({ id: "child", isBotChat: false, botId: null, parentSessionId: "task" })
  assert.equal(botState("bot", [chat]), undefined)
  assert.equal(botState("bot", [chat, task]), "Working")
  assert.equal(botState("bot", [chat, task, { ...child, status: "waiting_approval" }]), "Needs you")
  assert.equal(botState("bot", [{ ...chat, needsYou: "Pick a region" }]), "Needs you")
  assert.equal(botState("bot", [{ ...chat, needsYou: "Pick a region", sharedBy: "Sam" }]), undefined)
  assert.equal(botState("other", [chat, task]), undefined)
})

test("the Bots mark and a bot's state index a long list once, not once for every session on it", () => {
  let reads = 0, shared = 0
  const counted = (change: object) => new Proxy(session(change), {
    get(target, key, receiver) {
      if (key === "id") reads++
      if (key === "sharedBy") shared++
      return Reflect.get(target, key, receiver)
    },
  })
  // Two bots, each with tasks that started sessions naming no bot, among a person's own sessions.
  const sessions = Array.from({ length: 300 }, (_, index) => counted(
    index % 50 === 0 ? { id: `s${index}`, isBotChat: false, botId: index % 100 ? "other" : "bot" }
      : index % 50 < 5 ? { id: `s${index}`, isBotChat: false, botId: null, parentSessionId: `s${index - index % 50}` }
      : { id: `s${index}`, isBotChat: false, botId: null }))
  assert.equal(anyBotNeedsYou(sessions), false)
  assert.equal(botState("bot", sessions), undefined)
  assert.ok(reads < 20 * sessions.length, `${reads} reads of an id for ${sessions.length} sessions`)
  // Started by the other bot's task, and naming no bot itself.
  sessions[53] = counted({ id: "s53", isBotChat: false, botId: null, parentSessionId: "s50", needsYou: "Pick a region" })
  assert.equal(anyBotNeedsYou(sessions), true)
  assert.deepEqual([botState("bot", sessions), botState("other", sessions)], [undefined, "Needs you"])
  assert.equal(anyBotNeedsYou([session({ needsYou: "Pick a region", sharedBy: "Sam" })]), false, "a teammate's bot is theirs to answer")
  // With many bots and none of them waiting, the mark still looks at each session once, not once for every bot.
  const crowd = Array.from({ length: 300 }, (_, index) => counted({ id: `c${index}`, isBotChat: false, botId: `bot-${index % 100}` }))
  shared = 0
  assert.equal(anyBotNeedsYou(crowd), false)
  assert.ok(shared <= crowd.length, `${shared} looks at who shared a session for ${crowd.length} sessions`)
  assert.equal(anyBotNeedsYou([...crowd, counted({ id: "asks", isBotChat: false, botId: "bot-7", status: "waiting_approval" })]), true)
})

const metric = (change: object) => ({
  id: "m", name: "issues fixed", unit: "", howComputed: "x", kind: "count" as const, target: null, isPrimary: true, counted: [], updatedAt: at, points: [], ...change,
})

test("a count shows today and the week, with a day of no work as zero", () => {
  const points = [{ date: "2026-12-20", value: 9 }, { date: "2026-12-24", value: 3 }, { date: "2026-12-26", value: 2 }]
  assert.deepEqual(dailyCounts(points, "2026-12-26", 4).map(point => point.value), [0, 3, 0, 2])
  assert.deepEqual(outcomeHeadline(metric({ points }), "2026-12-26"), { value: "2", detail: "issues fixed today, 14 in the last 7 days" })
  assert.deepEqual(outcomeHeadline(metric({ points }), "2026-12-27"), { value: "0", detail: "issues fixed today, 5 in the last 7 days" })
  assert.equal(dailyCounts([], "2026-12-26").length, 1)
})

test("a level shows its latest reading and what it was a week before", () => {
  const level = metric({ name: "failing tests", kind: "level", points: [{ date: "2026-12-10", value: 9 }, { date: "2026-12-18", value: 6 }, { date: "2026-12-26", value: 1 }] })
  assert.deepEqual(outcomeHeadline(level, "2026-12-26"), { value: "1", detail: "failing tests, was 6 on Dec 18" })
  assert.equal(outcomeHeadline(metric({ name: "failing tests", kind: "level", points: [{ date: "2026-12-26", value: 4 }] }), "2026-12-26").detail, "failing tests")
  assert.equal(outcomeHeadline(metric({ kind: "level" }), "2026-12-26").value, "–")
})
