import assert from "node:assert/strict"
import test from "node:test"
import { createTiming, KEPT, timedSessionLoad, transcriptStep, type Device, type Fetched } from "../src/timing.js"
import { timingReport } from "../src/timingReport.js"

/** A page whose clock and frames the test moves by hand. */
function page() {
  const waiting: Array<(at: number) => void> = []
  /** What the browser timed for the requests to each address. */
  const requests = new Map<string, Fetched[]>()
  const clock = { time: 0 }
  const timing = createTiming({
    now: () => clock.time,
    afterPaint: done => { waiting.push(done) },
    request: (path, after, before) => requests.get(path)?.filter(timed => timed.start >= after && timed.end <= before).at(-1),
  })
  /** The browser paints at `time`, which is when everything waiting on a frame hears about it. */
  function paint(time: number) {
    clock.time = time
    for (const done of waiting.splice(0)) done(time)
  }
  return {
    timing, paint, requests,
    /** The browser timed a request to `path`. Sizes are in bytes. */
    requested(path: string, start: number, end: number, bytes: number, wireBytes: number) {
      requests.set(path, [...requests.get(path) ?? [], { start, end, bytes, wireBytes }])
    },
    at(time: number) { clock.time = time },
    /** An input at `time`, which the page hears about no earlier than that. `send` when it sends a message. */
    input(type: "tap" | "key" | "back", time: number, send = false) {
      clock.time = Math.max(clock.time, time)
      timing.input(type, time)
      if (send) { const began = timing.submitting(); timing.sending(); timing.submitted(began) }
    },
    /** The app's frame is up, so what follows is no longer part of loading. */
    ready() { timing.shellDrawn(); paint(clock.time) },
    entries: () => timing.snapshot().entries,
  }
}

const phone: Device = { cores: 8, memoryGb: 4, connection: "4g", phone: true, unmeasured: [] }

test("opening a session from a tap is split into request, network, parse and drawing", () => {
  const { timing, at, paint, entries, input, requested } = page()
  input("tap", 1000)
  at(1040)
  const opening = timing.sessionOpening("sess-private-1", false)
  requested("/api/sessions/sess-private-1", 1042, 1342, 2048 * 1024, 300 * 1024)
  at(1400)
  opening.loaded(3000)
  at(1500)
  timing.transcriptDrawn("sess-private-1", 400, false, true)
  paint(1900)
  assert.deepEqual(entries(), [], "the whole conversation is still being drawn")
  timing.transcriptDrawn("sess-private-1", 400, true, false)
  paint(3100)
  assert.deepEqual(entries(), [{
    kind: "session_open", at: 1000, from: "tap", cached: false,
    request: 42, network: 300, parse: 58, draw: 500, first: 900, full: 2100, kb: 2048, wireKb: 300, events: 3000, rows: 400,
  }])
})

test("a short session is drawn whole in one frame", () => {
  const { timing, at, paint, entries, input } = page()
  input("tap", 100)
  at(110)
  const opening = timing.sessionOpening("s", false)
  at(200)
  opening.loaded(4)
  timing.transcriptDrawn("s", 3, true, true)
  paint(260)
  const [entry] = entries()
  assert.deepEqual([entry.kind === "session_open" && entry.first, entry.kind === "session_open" && entry.full], [160, 160])
  // The browser did not time the request, so the wait for the answer stands in for it and no size is claimed.
  assert.deepEqual(entry, { kind: "session_open", at: 100, from: "tap", cached: false, request: 10, network: 90, draw: 60, first: 160, full: 160, events: 4, rows: 3 })
})

test("a session opened by a link counts from the start of the page load, and only the first one does", () => {
  const { timing, at, paint, entries } = page()
  at(800)
  timing.sessionOpening("a", false).loaded(10)
  timing.transcriptDrawn("a", 5, true, true)
  paint(1500)
  at(9000)
  timing.sessionOpening("b", false).loaded(10)
  timing.transcriptDrawn("b", 5, true, true)
  paint(9100)
  assert.deepEqual(entries().map(entry => entry.kind === "session_open" && [entry.at, entry.from, entry.full]), [[0, "load", 1500], [9000, "route", 100]])
})

test("a tap explains one change, and only one that starts soon after it", () => {
  const { timing, at, paint, entries, input } = page()
  input("tap", 1000)
  at(1010)
  timing.menuOpened()
  paint(1300)
  // The same tap is not also the start of the session opened next.
  at(1400)
  timing.sessionOpening("a", true).loaded(0)
  timing.transcriptDrawn("a", 5, true, true)
  paint(1450)
  // A tap from long ago did not open this session either.
  input("tap", 2000)
  at(9000)
  timing.sessionOpening("b", true).loaded(0)
  timing.transcriptDrawn("b", 5, true, true)
  paint(9050)
  assert.deepEqual(entries().map(entry => [entry.kind, entry.at, entry.kind === "session_open" ? entry.from : entry.ms]),
    [["menu_open", 1000, 300], ["session_open", 1400, "route"], ["session_open", 9000, "route"]])
})

test("a remembered session says so and claims no event count", () => {
  const { timing, at, paint, entries, input, requested } = page()
  input("back", 500)
  at(505)
  const opening = timing.sessionOpening("a", true)
  requested("/api/sessions/a?metadataOnly=true", 506, 540, 2048, 1024)
  at(545)
  opening.loaded(0)
  timing.transcriptDrawn("a", 30, true, true)
  paint(640)
  assert.deepEqual(entries(), [{ kind: "session_open", at: 500, from: "back", cached: true, request: 6, network: 34, parse: 5, kb: 2, wireKb: 1, draw: 95, first: 140, full: 140, rows: 30 }])
  // Every refresh asks for the same address, before and after. The request is the one that ran while this opened.
  input("tap", 9000)
  at(9010)
  const again = timing.sessionOpening("b", true)
  requested("/api/sessions/b?metadataOnly=true", 700, 760, 4096, 1024)
  requested("/api/sessions/b?metadataOnly=true", 9012, 9040, 3072, 2048)
  at(9050)
  again.loaded(0)
  timing.transcriptDrawn("b", 30, false, true)
  paint(9100)
  requested("/api/sessions/b?metadataOnly=true", 9200, 9260, 8192, 1024)
  timing.transcriptDrawn("b", 30, true, false)
  paint(9400)
  assert.deepEqual(entries()[1], { kind: "session_open", at: 9000, from: "tap", cached: true, request: 12, network: 28, parse: 10, kb: 3, wireKb: 2, draw: 50, first: 100, full: 400, rows: 30 })
  // When the browser has dropped its timing of the request, the wait for the answer stands in and no size is claimed.
  input("tap", 20_000)
  at(20_010)
  const dropped = timing.sessionOpening("c", true)
  requested("/api/sessions/c?metadataOnly=true", 700, 760, 4096, 1024)
  at(20_050)
  dropped.loaded(0)
  timing.transcriptDrawn("c", 30, true, true)
  paint(20_100)
  assert.deepEqual(entries()[2], { kind: "session_open", at: 20_000, from: "tap", cached: true, request: 10, network: 40, draw: 50, first: 100, full: 100, rows: 30 })
})

test("leaving before the whole conversation is drawn keeps the part that was timed", () => {
  const { timing, at, paint, entries, input } = page()
  input("tap", 100)
  at(110)
  timing.sessionOpening("a", false).loaded(900)
  timing.transcriptDrawn("a", 200, false, true)
  paint(400)
  timing.transcriptLeft("a")
  assert.deepEqual(entries(), [{ kind: "session_open", at: 100, from: "tap", cached: false, request: 10, network: 0, draw: 290, first: 300, events: 900 }])
  // Its last frame arriving afterwards adds nothing.
  timing.transcriptDrawn("a", 200, true, false)
  paint(900)
  assert.equal(entries().length, 1)
})

test("nothing is kept for a session that is empty, fails to load, or belongs to an earlier open", () => {
  const { timing, at, paint, entries } = page()
  timing.sessionOpening("empty", false).loaded(0)
  timing.transcriptDrawn("empty", 0, true, true)
  paint(50)
  // A reply that arrives later is not the session opening.
  timing.transcriptDrawn("empty", 2, true, false)
  paint(5000)
  timing.sessionOpening("broken", false).failed()
  timing.transcriptDrawn("broken", 4, true, true)
  paint(5100)
  const stale = timing.sessionOpening("old", false)
  timing.sessionOpening("new", false)
  stale.loaded(9)
  timing.transcriptDrawn("old", 4, true, true)
  timing.transcriptDrawn("new", 4, true, true)
  at(5200)
  paint(5300)
  assert.deepEqual(entries(), [])
})

test("a timing that spans the page being in the background is dropped", () => {
  const { timing, at, paint, entries, input } = page()
  input("tap", 100)
  at(110)
  timing.menuOpened()
  at(150)
  timing.visibilityChanged(true)
  at(60_000)
  timing.visibilityChanged(false)
  paint(60_010)
  input("tap", 61_000)
  at(61_010)
  timing.menuOpened()
  paint(61_200)
  assert.deepEqual(entries(), [{ kind: "menu_open", at: 61_000, ms: 200 }])
  // What starts while the page is in the background is painted only once it is looked at again.
  at(65_000)
  timing.visibilityChanged(true)
  input("back", 70_000)
  at(70_010)
  timing.menuOpened()
  at(95_000)
  timing.visibilityChanged(false)
  paint(95_050)
  assert.equal(entries().length, 1)
  // Work the browser held back in the background is not the app being slow, whenever it is reported: here after
  // two trips to the background, for a task from the first.
  timing.longTask(200, 58_000)
  timing.longTask(64_900, 400)
  timing.longTask(80_000, 900)
  timing.slowInput(4, "click", 94_900, 300)
  timing.longTask(96_000, 250)
  assert.deepEqual(entries().map(entry => [entry.kind, entry.at]), [["menu_open", 61_000], ["long_task", 96_000]])
  assert.deepEqual([timing.snapshot().longTasks, timing.snapshot().slowInputs], [1, 0])
})

test("a page that loaded in view keeps its load times when it is hidden before they are heard of", () => {
  const { timing, at, paint } = page()
  timing.shellDrawn()
  at(900)
  timing.visibilityChanged(true)
  // The browser reports the paints late, and the frame callback only runs once the page is back.
  timing.paint("first-paint", 400)
  timing.paint("first-contentful-paint", 420)
  at(30_000)
  timing.visibilityChanged(false)
  paint(30_050)
  assert.deepEqual(timing.snapshot().load, { paint: 400, content: 420 })
})

test("a request is read before the browser lets go of its timings", () => {
  const { timing, at, paint, entries, input, requested, requests } = page()
  input("tap", 1000)
  at(1010)
  const opening = timing.sessionOpening("a", false)
  requested("/api/sessions/a", 1012, 1300, 1024 * 1024, 100 * 1024)
  at(1350)
  opening.loaded(100)
  timing.transcriptDrawn("a", 50, false, true)
  paint(1700)
  // History and other requests fill the browser's list while the rest is drawn, and it is cleared.
  timing.requestsClearing()
  requests.clear()
  timing.transcriptDrawn("a", 50, true, false)
  paint(3000)
  assert.deepEqual(entries(), [{
    kind: "session_open", at: 1000, from: "tap", cached: false,
    request: 12, network: 288, parse: 50, kb: 1024, wireKb: 100, draw: 350, first: 700, full: 2000, events: 100, rows: 50,
  }])
})

test("a page opened in the background has no honest load time", () => {
  const { timing, at, paint } = page()
  timing.visibilityChanged(true)
  at(95_000)
  timing.visibilityChanged(false)
  timing.shellDrawn()
  timing.paint("first-paint", 95_060)
  timing.paint("first-contentful-paint", 95_060)
  paint(95_100)
  assert.deepEqual(timing.snapshot().load, {})
})

test("loading records first paint, content and the usable frame, and the list's size once it arrives", () => {
  const { timing, paint } = page()
  timing.paint("first-paint", 410.4)
  timing.paint("first-contentful-paint", 433.6)
  timing.paint("something-else", 5)
  timing.shellDrawn()
  paint(1200)
  timing.sessionsListed(0)
  assert.equal(timing.snapshot().sessions, undefined, "the list has not arrived yet")
  timing.sessionsListed(340)
  timing.shellDrawn()
  paint(9000)
  timing.sessionsListed(0)
  const { load, sessions } = timing.snapshot()
  assert.deepEqual([load, sessions], [{ paint: 410, content: 434, usable: 1200 }, 0])
})

test("a sent message is timed until it shows, and only for a send from this browser", () => {
  const { timing, at, paint, entries, input, ready } = page()
  ready()
  // Someone else's message in a shared session is not a send. Neither is Enter picking a skill, or a refused
  // message: only an accepted one is on its way.
  timing.messageShown()
  paint(100)
  input("key", 400)
  at(500)
  timing.messageShown()
  paint(600)
  input("key", 1000, true)
  at(1600)
  timing.messageShown()
  paint(1650)
  // A send that never showed is not pinned on a message that arrives much later.
  input("tap", 2000, true)
  at(40_000)
  timing.messageShown()
  paint(40_100)
  // Nor on the messages of another session the person opened meanwhile.
  input("tap", 50_000, true)
  input("tap", 50_050)
  at(50_100)
  timing.sessionOpening("a", false)
  timing.messageShown()
  paint(50_200)
  assert.deepEqual(entries(), [{ kind: "send", at: 1000, ms: 650 }])
  // A send from Home can create a session that is then asked for. Its message shows there, and that is the send.
  input("tap", 55_000, true)
  at(55_400)
  timing.sessionOpening("created", false)
  at(55_900)
  timing.messageShown()
  paint(55_950)
  assert.deepEqual(entries().at(-1), { kind: "send", at: 55_000, ms: 950 })
  // A message sent without a tap or a key, by voice, counts from when it was accepted.
  at(60_000)
  timing.sending()
  at(60_200)
  timing.messageShown()
  paint(60_250)
  assert.deepEqual(entries().at(-1), { kind: "send", at: 60_000, ms: 250 })
})

test("a long task over 200 ms is kept with what the person was doing", () => {
  const { timing, at, paint, ready, entries, input } = page()
  timing.longTask(100, 700)
  at(1000)
  ready()
  timing.longTask(1100, 150)
  timing.longTask(1500, 250)
  input("key", 2000)
  timing.longTask(2010, 300)
  input("tap", 3000)
  at(3005)
  timing.menuOpened()
  timing.longTask(3001, 400)
  paint(3450)
  at(3500)
  const opening = timing.sessionOpening("a", false)
  timing.longTask(3600, 900)
  opening.loaded(5)
  timing.transcriptDrawn("a", 5, true, true)
  paint(4600)
  // Reported late, as the browser does, for a menu and a session that have already been timed.
  timing.longTask(3100, 210)
  timing.longTask(4300, 220)
  input("back", 6000)
  timing.longTask(6100, 500)
  input("tap", 7000, true)
  timing.longTask(7400, 260)
  // A send that never showed stops explaining what is slow.
  timing.longTask(60_000, 270)
  assert.deepEqual(entries().filter(entry => entry.kind === "long_task").map(entry => [entry.at, entry.ms, entry.doing]), [
    [100, 700, "load"], [1500, 250, "idle"], [2010, 300, "typing"], [3001, 400, "menu_open"], [3100, 210, "menu_open"],
    [3600, 900, "session_open"], [4300, 220, "session_open"], [6100, 500, "back"], [7400, 260, "send"], [60_000, 270, "idle"],
  ])
  const { longTasks, worstTask } = timing.snapshot()
  assert.deepEqual([longTasks, worstTask], [10, 900])
})

test("the events of one interaction count as one slow input, at its longest", () => {
  const { timing, at, ready, entries, input } = page()
  at(10)
  ready()
  // The browser is asked for slow inputs only, and a quicker one it reports anyway is not kept.
  timing.slowInput(7, "pointerup", 1000, 120)
  assert.deepEqual([timing.snapshot().worstInput, entries().length], [0, 0])
  input("tap", 2000)
  timing.slowInput(8, "pointerdown", 1990, 210)
  timing.slowInput(8, "pointerup", 2000, 480)
  timing.slowInput(8, "click", 2000, 470)
  timing.slowInput(9, "keydown", 9000, 230)
  // A browser that gives no interaction id cannot tie events together, so each stands alone.
  timing.slowInput(0, "click", 12_000, 300)
  timing.slowInput(0, "click", 13_000, 310)
  assert.deepEqual(entries(), [
    { kind: "slow_input", at: 1990, ms: 480, event: "pointerup", doing: "tap" },
    { kind: "slow_input", at: 9000, ms: 230, event: "keydown", doing: "idle" },
    { kind: "slow_input", at: 12_000, ms: 300, event: "click", doing: "idle" },
    { kind: "slow_input", at: 13_000, ms: 310, event: "click", doing: "idle" },
  ])
  const { worstInput, slowInputs } = timing.snapshot()
  assert.deepEqual([worstInput, slowInputs], [480, 4])
})

test("an event stamped on another clock explains nothing, so the change counts from when it started", () => {
  const { timing, at, paint, entries } = page()
  at(5000)
  timing.input("tap", 1_798_786_767_402)
  timing.menuOpened()
  paint(5200)
  timing.input("tap", 0)
  timing.menuOpened()
  paint(5300)
  assert.deepEqual(entries().map(entry => entry.kind === "menu_open" && [entry.at, entry.ms]), [[5000, 200], [5200, 100]])
})

test("only the most recent timings of each sort are kept, and the totals still count them all", () => {
  const { timing, at, paint, ready, entries, input } = page()
  ready()
  input("tap", 500)
  at(510)
  timing.menuOpened()
  paint(900)
  // A burst of slow typing fills its own list and leaves the menu opened before it in place.
  for (let index = 1; index <= KEPT + 15; index++) timing.longTask(index * 1000, 200 + index)
  const kept = entries()
  assert.deepEqual(kept[0], { kind: "menu_open", at: 500, ms: 400 })
  assert.equal(kept.length, KEPT + 1)
  assert.deepEqual([kept[1].at, kept.at(-1)?.at], [16_000, (KEPT + 15) * 1000])
  assert.deepEqual([timing.snapshot().longTasks, timing.snapshot().worstTask], [KEPT + 15, 200 + KEPT + 15])
  for (let index = 1; index <= KEPT + 2; index++) {
    input("tap", 100_000 + index * 1000)
    timing.menuOpened()
    paint(100_000 + index * 1000 + 300)
  }
  const menus = entries().filter(entry => entry.kind === "menu_open")
  assert.deepEqual([menus.length, menus[0].at], [KEPT, 103_000])
})

test("the report is numbers and fixed words, with nothing that names a session", () => {
  const { timing, at, paint, ready, input, requested } = page()
  timing.paint("first-paint", 400)
  timing.paint("first-contentful-paint", 420)
  at(900)
  ready()
  timing.sessionsListed(342)
  paint(1500)
  input("tap", 2000)
  at(2010)
  timing.menuOpened()
  paint(2357)
  input("tap", 3000)
  at(3040)
  const opening = timing.sessionOpening("sess-private-1", false)
  requested("/api/sessions/sess-private-1", 3041, 3281, 1204 * 1024, 180 * 1024)
  at(3316)
  opening.loaded(3000)
  timing.transcriptDrawn("sess-private-1", 412, false, true)
  paint(4141)
  timing.longTask(3320, 812)
  timing.slowInput(3, "click", 3000, 1141)
  timing.transcriptDrawn("sess-private-1", 412, true, false)
  paint(5310)
  input("key", 8000, true)
  at(8400)
  timing.messageShown()
  paint(8420)
  const report = timingReport(timing.snapshot(), phone)
  assert.equal(report, [
    "Moyai speed on this device",
    "8 cores, 4 GB memory, 4g, phone layout, 342 sessions",
    "Load: first paint 400 ms, content 420 ms, usable 900 ms",
    "Slowest input 1141 ms.",
    "Over 200 ms: 1 inputs, 1 long tasks, longest 812 ms.",
    "",
    "+2.0s open menu 357 ms",
    "+3.0s open session (tap) first message 1141 ms, all 2310 ms: request 41, network 240, parse 35, draw 825; 1204 KB (180 KB sent); 3000 events loaded; 412 rows",
    "+3.0s slow input 1141 ms (click) while opening a session",
    "+3.3s long task 812 ms while opening a session",
    "+8.0s send 420 ms",
  ].join("\n"))
  assert.doesNotMatch(report, /sess-private-1/)
})

test("the report says what a browser could not measure and claims nothing about it", () => {
  const { timing, at, paint, input } = page()
  // Nothing was slow, which is only worth saying where slowness would have been seen.
  assert.equal(timingReport(timing.snapshot(), { phone: false, unmeasured: [] }), [
    "Moyai speed on this device",
    "wide layout",
    "Load: not measured",
    "Slowest input under 200 ms.",
    "Over 200 ms: 0 inputs, 0 long tasks.",
  ].join("\n"))
  assert.equal(timingReport(timing.snapshot(), { phone: false, unmeasured: ["long tasks"] }), [
    "Moyai speed on this device",
    "wide layout",
    "Not measured by this browser: long tasks",
    "Load: not measured",
    "Slowest input under 200 ms.",
    "Over 200 ms: 0 inputs.",
  ].join("\n"))
  assert.equal(timingReport(timing.snapshot(), { phone: false, unmeasured: ["first paint", "long tasks", "slow inputs"] }), [
    "Moyai speed on this device",
    "wide layout",
    "Not measured by this browser: first paint, long tasks, slow inputs",
    "Load: not measured",
  ].join("\n"))
  input("tap", 100)
  at(110)
  timing.sessionOpening("a", true).loaded(0)
  timing.transcriptDrawn("a", 9, false, true)
  paint(300)
  timing.transcriptLeft("a")
  assert.match(timingReport(timing.snapshot(), phone), /\+0\.1s open session \(tap, cached\) first message 200 ms, left before all was drawn: request 10, network 0, draw 190$/)
})

test("timing a session's request passes its answer and its failure through untouched", async () => {
  const { timing, at, paint, entries, input, requested } = page()
  const detail = { events: [1, 2, 3], runs: [] }
  const calls: Array<[string, boolean | undefined]> = []
  // The browser times the request under its address, where the id is escaped.
  requested("/api/sessions/a%2Fb", 62, 82, 4096, 1024)
  const load = timedSessionLoad(async (id: string, metadataOnly?: boolean) => {
    calls.push([id, metadataOnly])
    if (id === "gone") throw new Error("Not found")
    return detail
  }, timing)
  input("tap", 50)
  at(60)
  const answer = load("a/b")
  at(90)
  assert.equal(await answer, detail)
  timing.transcriptDrawn("a/b", 3, true, true)
  paint(150)
  assert.deepEqual(entries(), [{ kind: "session_open", at: 50, from: "tap", cached: false, request: 12, network: 20, parse: 8, kb: 4, wireKb: 1, draw: 60, first: 100, full: 100, events: 3, rows: 3 }])
  await assert.rejects(load("gone", true), /Not found/)
  timing.transcriptDrawn("gone", 3, true, true)
  paint(400)
  assert.equal(entries().length, 1)
  assert.deepEqual(calls, [["a/b", false], ["gone", true]])
})

test("asking for the open session again, as switching tabs does, is not an opening", () => {
  const { timing, at, paint, ready, entries, input } = page()
  ready()
  input("tap", 1000)
  at(1010)
  timing.sessionOpening("a", false).loaded(40)
  timing.transcriptDrawn("a", 12, true, true)
  paint(1400)
  // Leaving for Settings hides the conversation and asks for the session again. Nothing is drawn anew.
  input("tap", 5000)
  timing.transcriptLeft("a")
  at(5010)
  timing.sessionOpening("a", true).loaded(0)
  timing.longTask(5100, 300)
  timing.longTask(9000, 300)
  // Coming back shows the same conversation, which has nothing new to report.
  input("back", 20_000)
  at(20_010)
  timing.sessionOpening("a", true).loaded(0)
  paint(20_400)
  assert.deepEqual(entries().map(entry => [entry.kind, entry.at, entry.kind === "long_task" && entry.doing]),
    [["session_open", 1000, false], ["long_task", 5100, "tap"], ["long_task", 9000, "idle"]])
  // Going Home and opening the same session draws it anew, and that is an opening.
  input("tap", 30_000)
  at(30_010)
  timing.sessionOpening("a", true).loaded(0)
  timing.transcriptDrawn("a", 12, true, true)
  timing.longTask(30_020, 250)
  paint(30_300)
  assert.deepEqual(entries().slice(3), [
    { kind: "session_open", at: 30_000, from: "tap", cached: true, request: 10, network: 0, draw: 290, first: 300, full: 300, rows: 12 },
    { kind: "long_task", at: 30_020, ms: 250, doing: "session_open" },
  ])
})

test("a session that loaded and was left undrawn stops explaining what follows", () => {
  const { timing, at, ready, entries, input } = page()
  ready()
  input("tap", 1000)
  at(1010)
  const opening = timing.sessionOpening("a", false)
  timing.longTask(1020, 400)
  at(1500)
  opening.loaded(40)
  timing.longTask(1600, 300)
  // The person went Home before it was drawn.
  timing.longTask(19_000, 300)
  assert.deepEqual(entries().map(entry => entry.kind === "long_task" && entry.doing), ["session_open", "session_open", "idle"])
})

test("a conversation reports its first rows once and the whole of it once", () => {
  // A short one is whole at once.
  assert.equal(transcriptStep(undefined, 3, true), "full")
  // A long one draws its latest rows, then says nothing until the rest is in.
  assert.equal(transcriptStep(undefined, 400, false), "first")
  assert.equal(transcriptStep("first", 400, false), undefined)
  assert.equal(transcriptStep("first", 400, true), "full")
  // Shown again after being hidden, or redrawn for any other reason, it has no news.
  assert.equal(transcriptStep("full", 400, true), undefined)
  assert.equal(transcriptStep("full", 400, false), undefined)
  // An empty one has nothing to report later, when its first reply arrives.
  assert.equal(transcriptStep(undefined, 0, true), "full")
  assert.equal(transcriptStep(undefined, 0, false), "full")
})

test("a conversation drawn long after its session loaded is not the session opening", () => {
  const { timing, at, paint, ready, entries, input } = page()
  ready()
  // An empty bot chat shows a welcome and no conversation, until the person sends the first message minutes later.
  input("tap", 1000)
  at(1010)
  timing.sessionOpening("bot", false).loaded(0)
  input("key", 180_000, true)
  at(180_400)
  timing.transcriptDrawn("bot", 1, true, true)
  timing.messageShown()
  paint(180_450)
  assert.deepEqual(entries(), [{ kind: "send", at: 180_000, ms: 450 }])
  // However soon the first message is sent, writing it is not the chat opening.
  input("tap", 181_000)
  at(181_010)
  timing.sessionOpening("quick", false).loaded(0)
  input("key", 183_000, true)
  at(183_300)
  timing.transcriptDrawn("quick", 1, true, true)
  timing.messageShown()
  paint(183_350)
  assert.deepEqual(entries().map(entry => entry.kind), ["send", "send"])
  // A session that loaded behind another tab is drawn when the person comes back to it.
  input("tap", 200_000)
  at(200_010)
  timing.sessionOpening("later", false).loaded(30)
  at(260_000)
  timing.transcriptDrawn("later", 9, true, true)
  paint(260_050)
  assert.deepEqual(entries().map(entry => entry.kind), ["send", "send"])
})

test("only a session that opens as the page loads counts from the start of the load", () => {
  const { timing, at, paint, ready, entries } = page()
  at(600)
  ready()
  // The page sat on Home untouched, then a session was opened for it.
  at(40_000)
  timing.sessionOpening("a", false).loaded(5)
  timing.transcriptDrawn("a", 5, true, true)
  paint(40_200)
  assert.deepEqual(entries().map(entry => entry.kind === "session_open" && [entry.at, entry.from, entry.full]), [[40_000, "route", 200]])
})

test("a session opened by a link finds the request made before the app started", () => {
  const { timing, at, paint, entries, requested } = page()
  // The page asks for the session while the app's script is still downloading.
  // An attempt that failed and was asked again is not the request whose answer was used.
  requested("/api/sessions/a", 40, 90, 0, 0)
  requested("/api/sessions/a", 120, 900, 2048 * 1024, 300 * 1024)
  at(1500)
  const opening = timing.sessionOpening("a", false)
  at(1520)
  opening.loaded(800)
  timing.transcriptDrawn("a", 90, true, true)
  paint(2100)
  assert.deepEqual(entries(), [{
    kind: "session_open", at: 0, from: "load", cached: false,
    request: 120, network: 780, parse: 620, kb: 2048, wireKb: 300, draw: 580, first: 2100, full: 2100, events: 800, rows: 90,
  }])
})

test("in a conversation other people write in, a send is not timed and explains nothing that is slow", () => {
  const { timing, at, paint, ready, entries, input } = page()
  ready()
  timing.sharedConversation(true)
  input("tap", 1000, true)
  timing.longTask(1100, 300)
  // Someone else's message arrives first. It is not the one sent.
  at(1400)
  timing.messageShown()
  paint(1450)
  assert.deepEqual(entries(), [{ kind: "long_task", at: 1100, ms: 300, doing: "tap" }])
  // Back in a conversation of the person's own, sends are timed again.
  timing.sharedConversation(false)
  input("tap", 5000, true)
  at(5300)
  timing.messageShown()
  paint(5350)
  assert.deepEqual(entries().at(-1), { kind: "send", at: 5000, ms: 350 })
})

test("a request the press started before the tap is still this opening's", () => {
  const { timing, at, paint, entries, input, requested } = page()
  // A refresh from long before asked for the same address.
  requested("/api/sessions/a", 200, 260, 1024, 512)
  // The finger comes down and the request leaves. The tap follows, and the answer is already on its way.
  requested("/api/sessions/a", 9_880, 10_150, 2048 * 1024, 300 * 1024)
  input("tap", 10_000)
  at(10_030)
  const opening = timing.sessionOpening("a", false)
  at(10_200)
  opening.loaded(500)
  timing.transcriptDrawn("a", 60, true, true)
  paint(10_600)
  // The drawing took 400 ms. Worked out from the parts it would read 330, since 120 ms of the request ran before the tap.
  assert.deepEqual(entries(), [{
    kind: "session_open", at: 10_000, from: "tap", cached: false,
    request: 0, network: 270, parse: 50, kb: 2048, wireKb: 300, draw: 400, first: 600, full: 600, events: 500, rows: 60,
  }])
})

test("a remembered session drawn at once, before its answer arrives, is timed without the request", () => {
  const { timing, at, paint, ready, entries, input } = page()
  ready()
  input("tap", 1000)
  at(1010)
  const opening = timing.sessionOpening("a", true)
  // The conversation is drawn from memory in the same breath. The answer comes later and changes nothing on screen.
  timing.transcriptDrawn("a", 180, false, true)
  timing.longTask(1020, 250)
  paint(1320)
  at(1500)
  opening.loaded(0)
  timing.transcriptDrawn("a", 180, true, false)
  paint(2620)
  assert.deepEqual(entries(), [
    { kind: "session_open", at: 1000, from: "tap", cached: true, first: 320, full: 1620, rows: 180 },
    { kind: "long_task", at: 1020, ms: 250, doing: "session_open" },
  ])
  assert.match(timingReport(timing.snapshot(), phone), /\+1\.0s open session \(tap, cached\) first message 320 ms, all 1620 ms; 180 rows\n/)
  // One that is not drawn soon after it was asked for was not opened by that asking.
  input("tap", 50_000)
  at(50_010)
  timing.sessionOpening("b", true)
  at(70_000)
  timing.transcriptDrawn("b", 9, true, true)
  paint(70_100)
  assert.equal(entries().length, 2)
})

test("a tap while a session is still being drawn does not lose its opening, and one held behind another tab is not one", () => {
  const { timing, at, paint, entries, input } = page()
  input("tap", 1000)
  at(1010)
  timing.sessionOpening("a", false).loaded(40)
  // The phone is slow and the person taps the menu while the conversation is being put together.
  input("tap", 1200)
  at(1500)
  timing.transcriptDrawn("a", 12, true, true)
  paint(1600)
  assert.deepEqual(entries().map(entry => [entry.kind, entry.at]), [["session_open", 1000]])
  // A session that loaded while the person was on another tab is drawn when they come back, seconds later.
  input("tap", 5000)
  at(5010)
  timing.sessionOpening("b", false).loaded(40)
  input("tap", 9000)
  at(9010)
  timing.transcriptDrawn("b", 12, true, true, true)
  paint(9100)
  assert.equal(entries().length, 1)
})

test("a send with files counts from the tap on send, through the upload", () => {
  const { timing, at, paint, entries } = page()
  at(1000)
  timing.input("tap", 1000)
  const first = timing.submitting()
  // The files upload for forty seconds, and the person taps something else meanwhile.
  at(3000)
  timing.input("tap", 3000)
  at(41_000)
  timing.sending()
  timing.submitted(first)
  at(41_400)
  timing.messageShown()
  paint(41_450)
  assert.deepEqual(entries(), [{ kind: "send", at: 1000, ms: 40_450 }])
  // Enter that picked a skill, or a message the composer refused or could not upload, starts nothing. A message
  // spoken afterwards counts from when it was accepted.
  at(50_000)
  timing.input("key", 50_000)
  at(51_000)
  timing.input("tap", 51_000)
  timing.submitted(timing.submitting())
  at(54_000)
  timing.sending()
  at(54_300)
  timing.messageShown()
  paint(54_350)
  assert.deepEqual(entries()[1], { kind: "send", at: 54_000, ms: 350 })
  // A busy page delivers the tap on send late. The send still counts from the tap.
  timing.input("tap", 60_000)
  at(62_500)
  const late = timing.submitting()
  timing.sending()
  timing.submitted(late)
  at(62_900)
  timing.messageShown()
  paint(63_000)
  assert.deepEqual(entries()[2], { kind: "send", at: 60_000, ms: 3000 })
  // A send still finishing in another session's composer does not end this one's.
  at(70_000)
  timing.input("tap", 70_000)
  const earlier = timing.submitting()
  at(71_000)
  timing.input("tap", 71_000)
  const current = timing.submitting()
  timing.submitted(earlier)
  at(75_000)
  timing.sending()
  timing.submitted(current)
  at(75_200)
  timing.messageShown()
  paint(75_250)
  assert.deepEqual(entries()[3], { kind: "send", at: 71_000, ms: 4250 })
})

test("a message accepted after the person went to another session is not timed there", () => {
  const { timing, at, paint, entries } = page()
  at(1000)
  timing.input("tap", 1000)
  const began = timing.submitting()
  // The files are still uploading when the person opens another session.
  at(2000)
  timing.input("tap", 2000)
  at(2010)
  timing.sessionOpening("other", false).loaded(40)
  at(2300)
  timing.sending()
  timing.submitted(began)
  timing.transcriptDrawn("other", 12, true, true)
  timing.messageShown()
  paint(2500)
  // That session's opening is kept, and its own last message is not taken for the one sent.
  assert.deepEqual(entries().map(entry => [entry.kind, entry.at]), [["session_open", 2000]])
})

test("a message shown at the tap, ahead of the server, is the send, and its recorded copy is not another", () => {
  const { timing, at, paint, ready, entries } = page()
  ready()
  at(1000)
  timing.input("tap", 1000)
  const began = timing.submitting()
  // The files upload, which is part of sending, then the conversation shows the message at once.
  timing.longTask(2000, 300)
  at(3000)
  timing.messageShown(true)
  paint(3040)
  // The server takes it, and its recorded copy replaces the one on screen.
  timing.sending()
  at(3600)
  timing.messageShown()
  paint(3650)
  timing.submitted(began)
  assert.deepEqual(entries(), [{ kind: "send", at: 1000, ms: 2040 }, { kind: "long_task", at: 2000, ms: 300, doing: "send" }])
  // The server is often asked before the page has drawn the message. It is still one send.
  at(5000)
  timing.input("tap", 5000)
  const next = timing.submitting()
  timing.sending()
  at(5100)
  timing.messageShown(true)
  paint(5150)
  at(5600)
  timing.messageShown()
  paint(5650)
  timing.submitted(next)
  assert.deepEqual(entries().slice(2), [{ kind: "send", at: 5000, ms: 150 }])
  // While the next message's files upload, the recorded copy of the one before arrives. It is not the next message.
  at(7000)
  timing.input("tap", 7000)
  const third = timing.submitting()
  at(7500)
  timing.messageShown()
  paint(7550)
  at(9000)
  timing.messageShown(true)
  paint(9050)
  timing.sending()
  timing.submitted(third)
  assert.deepEqual(entries().slice(3), [{ kind: "send", at: 7000, ms: 2050 }])
  // A message spoken afterwards is shown only once the server has it, and counts from its acceptance.
  at(19_000)
  timing.sending()
  at(19_300)
  timing.messageShown()
  paint(19_350)
  assert.deepEqual(entries()[4], { kind: "send", at: 19_000, ms: 350 })
})
