import assert from "node:assert/strict"
import { describe, it, type TestContext } from "node:test"
import { loadConfig } from "../config.js"
import { GatewaySpendClient, type GatewaySpendEntry, type GatewaySpendResult } from "./spend.js"

const DAY_MS = 24 * 60 * 60_000
// A Monday. The fixed weeks run Thursday to Wednesday, so the current week is 2026-04-09 to 2026-04-15.
const NOW = Date.parse("2026-04-13T12:00:00Z")
const TODAY = "2026-04-13"
const SESSIONS = ["sess-a", "sess-b", "sess-c"]
const MODELS = ["anthropic/claude-opus-5-5", "openai/gpt-5.4"]

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10)
const dayNumber = (date: string) => Date.parse(`${date}T00:00:00Z`) / DAY_MS
/** The range the Usage page reads for a view of `days` days: the period and the one before it. */
const view = (days: number, today = TODAY) => ({ startDate: day(Date.parse(`${today}T00:00:00Z`) - (2 * days - 1) * DAY_MS), endDate: today })

/** What the stand-in gateway has for a day: spend per session and, under the `moyai` tag, per model. */
function gatewayDay(date: string, scale = 1) {
  const n = dayNumber(date)
  // Two of the three sessions spend each day, and the models' totals include spend no session is tagged with.
  const sessions = SESSIONS.filter((_, index) => (n + index) % 3 !== 0).map((id, index) => ({ id, spend: scale * ((n % 7) + index + 1) }))
  const attributed = sessions.reduce((sum, session) => sum + session.spend, 0)
  const models = [{ model: MODELS[0], spend: attributed }, { model: MODELS[1], spend: scale * ((n % 5) + 1) }]
  return { sessions, models }
}

interface Request {
  startDate: string
  endDate: string
  tags: string[] | null
}

function makeGateway(t: TestContext, options: { fail?: (request: Request) => boolean; scale?: () => number; hold?: (request: Request) => Promise<void> | undefined } = {}) {
  t.mock.timers.enable({ apis: ["Date"], now: NOW })
  const requests: Request[] = []
  const login = {
    async request(_userId: string, path: string) {
      const query = new URL(path, "http://gateway.test").searchParams
      const request: Request = {
        startDate: query.get("start_date")!,
        endDate: query.get("end_date")!,
        tags: query.get("tags")?.split(",") ?? null,
      }
      requests.push(request)
      await options.hold?.(request)
      if (options.fail?.(request)) return new Response(null, { status: 500 })
      const results = []
      // Newest first, and nothing after today, like the gateway.
      for (let ms = Date.parse(`${request.endDate}T00:00:00Z`); day(ms) >= request.startDate; ms -= DAY_MS) {
        const date = day(ms)
        if (date > TODAY) continue
        const { sessions, models } = gatewayDay(date, options.scale?.() ?? 1)
        const named = request.tags?.filter(tag => tag.startsWith("moyai-session:")).map(tag => tag.slice("moyai-session:".length))
        const listed = request.tags?.includes("moyai") ? [] : sessions.filter(session => !named || named.includes(session.id))
        const spend = listed.reduce((sum, session) => sum + session.spend, 0)
        results.push({
          date,
          breakdown: {
            entities: {
              ...Object.fromEntries(listed.map(session => [
                `moyai-session:${session.id}`, { metrics: { spend: session.spend, prompt_tokens: session.spend * 75, completion_tokens: session.spend * 25 } },
              ])),
              // Without a tag filter the gateway also returns tags that are not sessions.
              ...(request.tags ? {} : { moyai: { metrics: { spend: 1000 } }, "User-Agent: curl": { metrics: { spend: 99 } } }),
            },
            model_groups: Object.fromEntries((request.tags?.includes("moyai") ? models : [{ model: MODELS[0], spend: request.tags ? spend : 999 }]).map(row => [
              row.model, { metrics: { spend: row.spend, prompt_tokens: row.spend * 75, completion_tokens: row.spend * 25 } },
            ])),
          },
        })
      }
      return Response.json({ results })
    },
  }
  const client = new GatewaySpendClient(loadConfig({ LITELLM_API_BASE: "http://gateway.test/v1" }), undefined, login)
  const read = (range: { startDate: string; endDate: string }, extra: { refresh?: boolean; sessionIds?: string[]; allSessions?: boolean } = {}) =>
    client.fetchSpend({ ...range, sessionIds: SESSIONS, allSessions: true, userId: "user-1", ...extra })
  /** Lets background refreshes run to the end; the stand-in gateway answers without waiting on anything. */
  const settle = async () => {
    for (let i = 0; i < 50; i++) await new Promise(resolve => setImmediate(resolve))
  }
  const taken = () => requests.splice(0)
  return { read, requests, settle, taken, advance: (ms: number) => t.mock.timers.tick(ms) }
}

const weeksRead = (requests: Request[]) => requests.filter(request => !request.tags).map(request => request.startDate).sort()
const totalsRead = (requests: Request[]) => requests.filter(request => request.tags?.includes("moyai")).map(request => [request.startDate, request.endDate])

const sessionEntries = (result: GatewaySpendResult) => result.entries
  .filter(entry => entry.sessionId !== null)
  .sort((a, b) => `${a.date} ${a.sessionId}`.localeCompare(`${b.date} ${b.sessionId}`))
const spendByDay = (entries: GatewaySpendEntry[]) => {
  const days = new Map<string, number>()
  for (const entry of entries) days.set(entry.date, (days.get(entry.date) ?? 0) + entry.spendUsd)
  return [...days].sort()
}

/** The result worked out from the stand-in gateway's days directly, as reading exactly the range would give it. */
function expected(range: { startDate: string; endDate: string }, scale = 1) {
  const sessions: Array<[string, string, number, number]> = []
  const models: Array<[string, string, number, number]> = []
  const days: Array<[string, number]> = []
  for (let ms = Date.parse(`${range.startDate}T00:00:00Z`); day(ms) <= range.endDate && day(ms) <= TODAY; ms += DAY_MS) {
    const date = day(ms)
    const data = gatewayDay(date, scale)
    for (const session of data.sessions) sessions.push([date, session.id, session.spend, session.spend * 100])
    for (const row of data.models) models.push([date, row.model, row.spend, row.spend * 100])
    days.push([date, data.models.reduce((sum, row) => sum + row.spend, 0)])
  }
  return { sessions: sessions.sort(), models: models.sort(), days }
}

function assertMatches(result: GatewaySpendResult, range: { startDate: string; endDate: string }, scale = 1) {
  const want = expected(range, scale)
  assert.equal(result.source, "litellm")
  assert.deepEqual(sessionEntries(result).map(entry => [entry.date, entry.sessionId, entry.spendUsd, entry.totalTokens]), want.sessions)
  assert.deepEqual((result.sessionModels ?? []).map(row => [row.date, row.model, row.spendUsd, row.totalTokens]).sort(), want.models)
  // Each day's entries, with the spend no session is tagged with, add up to the `moyai` tag's total for the day.
  assert.deepEqual(spendByDay(result.entries), want.days)
}

describe("GatewaySpendClient weekly slices", () => {
  it("reuses the weeks a 30-day view read for a 7-day and a 90-day view", async t => {
    const gateway = makeGateway(t)

    assertMatches(await gateway.read(view(30)), view(30))
    const first = gateway.taken()
    assert.equal(weeksRead(first).length, 9)
    assert.deepEqual([weeksRead(first)[0], weeksRead(first).at(-1)], ["2026-02-12", "2026-04-09"])
    assert.deepEqual(totalsRead(first), [["2026-02-12", "2026-04-15"]])
    assert.equal(first.length, 10)

    assertMatches(await gateway.read(view(7)), view(7))
    assert.equal(gateway.taken().length, 0, "a 7-day view is inside the weeks already read")

    assertMatches(await gateway.read(view(90)), view(90))
    const third = gateway.taken()
    assert.equal(weeksRead(third).length, 17, "only the weeks before the 30-day view are read")
    assert.deepEqual([weeksRead(third)[0], weeksRead(third).at(-1)], ["2025-10-16", "2026-02-05"])
    assert.deepEqual(totalsRead(third), [["2025-10-16", "2026-02-11"]])
    assert.equal(third.length, 18)
  })

  it("reads only the current week again once the cached view is too old to serve", async t => {
    const gateway = makeGateway(t)
    await gateway.read(view(30))
    gateway.taken()

    gateway.advance(2 * 60_000)
    assertMatches(await gateway.read(view(30)), view(30))
    await gateway.settle()
    const refreshed = gateway.taken()
    assert.deepEqual(weeksRead(refreshed), ["2026-04-09"], "after a minute only the current week is refreshed, in the background")
    assert.deepEqual(totalsRead(refreshed), [["2026-04-09", "2026-04-15"]])

    gateway.advance(20 * 60_000)
    assertMatches(await gateway.read(view(30)), view(30))
    await gateway.settle()
    const reread = gateway.taken()
    assert.deepEqual(weeksRead(reread), ["2026-04-09"])
    assert.equal(reread.length, 2)
  })

  it("keeps a week for hours only when it was read after it settled", async t => {
    const gateway = makeGateway(t)
    await gateway.read(view(30))
    gateway.taken()

    // Two days on, last week has settled, but it was read while it could still change.
    gateway.advance(4 * DAY_MS)
    const today = day(NOW + 4 * DAY_MS)
    await gateway.read(view(30, today))
    assert.ok(weeksRead(gateway.taken()).includes("2026-04-09"))

    gateway.advance(5 * 60 * 60_000)
    await gateway.read(view(30, today))
    await gateway.settle()
    assert.deepEqual(weeksRead(gateway.taken()), ["2026-04-16"], "five hours later only the current week is read")

    gateway.advance(2 * 60 * 60_000)
    await gateway.read(view(30, today))
    await gateway.settle()
    const weeks = weeksRead(gateway.taken())
    assert.equal(weeks.length, 10, "past six hours the settled weeks are refreshed behind the cached answer")
    assert.deepEqual([weeks[0], weeks.at(-1)], ["2026-02-12", "2026-04-16"])
  })

  it("reads every week again on refresh and keeps what it read", async t => {
    let scale = 1
    const gateway = makeGateway(t, { scale: () => scale })
    await gateway.read(view(30))
    gateway.taken()

    scale = 2
    assertMatches(await gateway.read(view(30)), view(30), 1)
    assert.equal(gateway.taken().length, 0)
    assertMatches(await gateway.read(view(30), { refresh: true }), view(30), 2)
    const refreshed = gateway.taken()
    assert.equal(weeksRead(refreshed).length, 9)
    assert.equal(refreshed.length, 10)

    assertMatches(await gateway.read(view(7)), view(7), 2)
    assert.equal(gateway.taken().length, 0, "the refreshed weeks replace the cached ones")
  })

  it("names the sessions when one week fails, and later reads only that week", async t => {
    let failing = true
    const gateway = makeGateway(t, { fail: request => failing && !request.tags && request.startDate === "2026-03-05" })

    const named = await gateway.read(view(30))
    const first = gateway.taken()
    assert.equal(weeksRead(first).length, 9)
    assert.ok(first.some(request => request.tags?.includes("moyai-session:sess-a")), "the sessions are named instead")
    assert.deepEqual(sessionEntries(named).map(entry => [entry.date, entry.sessionId, entry.spendUsd, entry.totalTokens]), expected(view(30)).sessions)
    assert.deepEqual(spendByDay(named.entries), expected(view(30)).days)

    await gateway.read(view(30))
    assert.ok(gateway.taken().every(request => request.tags), "the failed read is not repeated straight away")

    failing = false
    gateway.advance(11 * 60_000)
    assertMatches(await gateway.read(view(30)), view(30))
    await gateway.settle()
    const healed = gateway.taken()
    // The current week is refreshed because it is eleven minutes old, not because another week failed.
    assert.deepEqual(weeksRead(healed), ["2026-03-05", "2026-04-09"])
    assert.ok(healed.every(request => !request.tags || request.tags.join() === "moyai"), "no session is named once every week is read")
  })

  it("keeps serving a cached week after a refresh of it fails", async t => {
    let failing = false
    const gateway = makeGateway(t, { fail: () => failing })
    await gateway.read(view(30))
    gateway.taken()

    failing = true
    gateway.advance(2 * 60_000)
    assertMatches(await gateway.read(view(30)), view(30))
    await gateway.settle()
    assert.equal(gateway.taken().length, 2)

    assertMatches(await gateway.read(view(30)), view(30))
    assert.equal(gateway.taken().length, 0, "the cached weeks are served without naming the sessions")
  })

  it("shares a week between loads that overlap", async t => {
    const gateway = makeGateway(t)
    const [month, week] = await Promise.all([gateway.read(view(30)), gateway.read(view(7))])

    assertMatches(month, view(30))
    assertMatches(week, view(7))
    assert.equal(weeksRead(gateway.requests).length, 9)
  })

  it("gives a short view its weeks before a longer load it joined has read the older ones", async t => {
    let release = () => {}
    const held = new Promise<void>(resolve => { release = resolve })
    const gateway = makeGateway(t, { hold: request => (!request.tags && request.startDate < "2026-03-26" ? held : undefined) })

    const quarter = gateway.read(view(90))
    const week = await gateway.read(view(7))
    assertMatches(week, view(7))
    // The three recent weeks came back, and the six older ones asked for since are still held.
    assert.deepEqual(weeksRead(gateway.requests).slice(-3), ["2026-03-26", "2026-04-02", "2026-04-09"])
    assert.equal(weeksRead(gateway.requests).length, 9, "no more than six weeks are read at once, newest first")

    release()
    assertMatches(await quarter, view(90))
    assert.equal(weeksRead(gateway.requests).length, 26)
  })

  it("matches naming each session when the range starts and ends inside a week", async t => {
    const gateway = makeGateway(t)
    for (const range of [view(30), view(7), { startDate: "2026-03-01", endDate: "2026-03-03" }, { startDate: "2026-02-18", endDate: "2026-02-19" }]) {
      const all = await gateway.read(range)
      const named = await gateway.read(range, { allSessions: false })

      assertMatches(all, range)
      assert.deepEqual(sessionEntries(all), sessionEntries(named))
      assert.deepEqual(spendByDay(all.entries), spendByDay(named.entries))
      assert.ok(all.entries.every(entry => entry.date >= range.startDate && entry.date <= range.endDate))
      assert.ok(all.sessionModels!.every(row => row.date >= range.startDate && row.date <= range.endDate))
    }
  })
})
