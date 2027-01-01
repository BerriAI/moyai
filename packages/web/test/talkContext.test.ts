import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { after, it, type TestContext } from "node:test"
import React, { act } from "react"
import { createServer } from "./viteServer"
import type { SessionEvent } from "@moyai/shared"
import { createSessionTimeline, type SessionTimeline } from "../src/components/sessionTimeline"
import { PROGRESS_GAP, PROGRESS_GAP_MAX, talkLive, talkOpening, talkUpdate, type TalkLive, type TalkTold } from "../src/components/talkEvents"

let seq = 0
const event = (runId: string | null, kind: SessionEvent["kind"], payload: SessionEvent["payload"]): SessionEvent => ({
  id: `event-${++seq}`, sessionId: "session", runId, seq, kind, payload, createdAt: new Date(seq * 1000).toISOString(),
})
const timeline = (events: SessionEvent[]) => createSessionTimeline(events).snapshot()

const answered = [event("one", "user_message", { text: "run the auth tests" }), event("one", "assistant_message", { text: "All 12 tests pass." })]
const asked = [...answered, event("two", "user_message", { text: "now fix the flaky login test" }), event("two", "status", { status: "running" })]
const working = [
  ...asked,
  event("two", "assistant_delta", { text: "I will start with the retry helper." }),
  event("two", "tool_call", { name: "Bash", callId: "a", details: { kind: "execute", command: "npm test -- login" } }),
]

it("knows a session is idle, working, queued or waiting, and what was asked", () => {
  assert.deepEqual(talkLive(timeline(answered), false, false), { state: "idle" })
  assert.deepEqual(talkLive(timeline(working), true, false), {
    state: "working", turn: "two", request: "now fix the flaky login test",
    step: "Run command: npm test -- login", said: "I will start with the retry helper.",
  })
  const queued = [...answered, event("two", "user_message", { text: "now fix the flaky login test" }), event("two", "status", { status: "queued" })]
  assert.deepEqual(talkLive(timeline(queued), true, false), { state: "queued", turn: "two", request: "now fix the flaky login test" })
  assert.equal(talkLive(timeline(working), true, true).state, "waiting")
  // The run is known before its message is on the page.
  assert.deepEqual(talkLive(timeline(answered), true, false), { state: "working" })
})

it("names the turn being worked on, not one waiting behind it, and counts a direction given partway", () => {
  const behind = [
    ...working,
    event("two", "user_message", { text: "and keep the old name" }),
    event("three", "user_message", { text: "then open a pull request" }), event("three", "status", { status: "queued" }),
  ]
  const live = talkLive(timeline(behind), true, false)
  assert.equal(live.turn, "two")
  assert.equal(live.request, "now fix the flaky login test Then they added: and keep the old name")
})

it("does not take a turn that ended with nothing on the page for the one under way", () => {
  // The first turn's answer was empty, so no answer row is shown for it. Its run is still known to have ended.
  const silent = [
    event("one", "user_message", { text: "tidy the imports" }), event("one", "status", { status: "running" }),
    event("one", "assistant_segment", { text: "Looking." }), event("one", "assistant_message", { text: "" }),
    event("two", "user_message", { text: "now fix the flaky login test" }), event("two", "status", { status: "running" }),
  ]
  assert.deepEqual(talkLive(timeline(silent), true, false), { state: "working", turn: "two", request: "now fix the flaky login test" })
  const idled = [
    event("one", "user_message", { text: "tidy the imports" }), event("one", "status", { status: "running" }), event("one", "status", { status: "idle" }),
    event("two", "user_message", { text: "now fix the flaky login test" }), event("two", "status", { status: "running" }),
  ]
  assert.equal(talkLive(timeline(idled), true, false).turn, "two")
})

it("follows a turn that has no message on the page, such as a scheduled one, ahead of a request waiting behind it", () => {
  const scheduled = [
    ...answered, event("two", "status", { status: "running" }),
    event("two", "tool_call", { name: "Bash", callId: "a", details: { kind: "execute", command: "npm test" } }),
    event("three", "user_message", { text: "then open a pull request" }), event("three", "status", { status: "queued" }),
  ]
  assert.deepEqual(talkLive(timeline(scheduled), true, false), { state: "working", turn: "two", step: "Run command: npm test" })
  const started = talkUpdate({ at: 0, notes: 0 }, talkLive(timeline(scheduled), true, false), 1000)
  assert.equal(started.note, "You are working right now.\nWhat you are doing now: Run command: npm test")
  // The same run before it starts: it is the one waiting, not the request typed after it.
  const waiting = [...answered, event("two", "status", { status: "queued" }), event("three", "user_message", { text: "then open a pull request" }), event("three", "status", { status: "queued" })]
  assert.deepEqual(talkLive(timeline(waiting), true, false), { state: "queued", turn: "two" })
  // Steps alone name the turn when nothing else does.
  const bare = [...answered, event("two", "tool_call", { name: "Bash", callId: "a", details: { kind: "execute", command: "npm test" } })]
  assert.equal(talkLive(timeline(bare), true, false).turn, "two")
})

it("tells the voice of a direction typed partway through a turn, at once", () => {
  const live: TalkLive = { state: "working", turn: "two", request: "fix the login test" }
  const { told } = talkUpdate({ at: 0, notes: 0 }, live, 1000)
  const steered = talkLive(timeline([...working, event("two", "user_message", { text: "and keep the old name" })]), true, false)
  assert.equal(steered.request, "now fix the flaky login test Then they added: and keep the old name")
  const next = talkUpdate(told, { ...live, request: "fix the login test Then they added: keep the old name" }, 2000)
  assert.equal(next.note, "You are working right now on: fix the login test Then they added: keep the old name")
  assert.deepEqual(talkUpdate(next.told, { ...live, request: "fix the login test Then they added: keep the old name" }, 3000), { told: next.told })
  // A long direction after a short request keeps the room the request left, so a change late in it still shows.
  const long = (end: string) => talkLive(timeline([...working, event("two", "user_message", { text: "x".repeat(300) + end })]), true, false).request!
  assert.ok(long("one").endsWith("one") && long("one") !== long("two"))
  assert.ok(talkLive(timeline([...working, event("two", "user_message", { text: "x".repeat(900) })]), true, false).request!.length <= 420)
})

it("shows the plan's current step ahead of the newest tool, and never the words still being written", () => {
  const planned = [...working, event("two", "plan", { entries: [{ content: "Fix the retry helper", status: "in_progress" }, { content: "Run the suite", status: "pending" }] })]
  assert.equal(talkLive(timeline(planned), true, false).step, "Fix the retry helper")
  // A plan made before the agent wrote something sits on an earlier row than the tool that followed.
  const earlier = [
    ...asked, event("two", "plan", { entries: [{ content: "Fix the retry helper", status: "in_progress" }] }),
    event("two", "assistant_delta", { text: "Reading it now." }), event("two", "tool_call", { name: "Read", callId: "b", details: { path: "src/retry.ts" } }),
  ]
  assert.equal(talkLive(timeline(earlier), true, false).step, "Fix the retry helper")
  // A newer plan with nothing under way replaces the old one, so its finished step is not told as current.
  const replanned = [
    ...earlier, event("two", "plan", { entries: [{ content: "Fix the retry helper", status: "completed" }, { content: "Run the suite", status: "pending" }] }),
    event("two", "tool_call", { name: "Bash", callId: "c", details: { kind: "execute", command: "npm test" } }),
  ]
  assert.equal(talkLive(timeline(replanned), true, false).step, "Run command: npm test")
  // The newest tool is still found when it came before that plan and before something the agent wrote.
  const toolFirst = [
    ...working, event("two", "assistant_delta", { text: "Tests are running." }),
    event("two", "plan", { entries: [{ content: "Run the suite", status: "pending" }] }), event("two", "assistant_delta", { text: "Wai" }),
  ]
  assert.equal(talkLive(timeline(toolFirst), true, false).step, "Run command: npm test -- login")
  const writing = [...asked, event("two", "assistant_delta", { text: "I will start wi" })]
  assert.equal(talkLive(timeline(writing), true, false).said, undefined)
})

it("cuts every part of the live state short", () => {
  const long = [
    event("one", "user_message", { text: "a".repeat(5000) }), event("one", "status", { status: "running" }),
    event("one", "assistant_delta", { text: "b".repeat(5000) }),
    event("one", "tool_call", { name: "Bash", callId: "a", details: { kind: "execute", command: "c".repeat(5000) } }),
  ]
  const live = talkLive(timeline(long), true, false)
  assert.ok(live.request!.length <= 401 && live.step!.length <= 161 && live.said!.length <= 301)
  assert.ok(talkOpening(live, "d".repeat(9000)).length < 1900)
  assert.ok(talkOpening({ state: "idle" }, "d".repeat(9000)).length < 2300)
})

it("opens a call with where the session stands, as the voice's own memory", () => {
  assert.match(talkOpening({ state: "idle" }), /Do not say it unless asked\.\nNothing is running\.\nNothing has been done in this session yet\.$/)
  assert.match(talkOpening({ state: "idle" }, "All 12 tests pass."), /\nNothing is running\.\nThe last thing you finished: All 12 tests pass\.$/)
  const live = talkLive(timeline(working), true, false)
  assert.match(talkOpening(live, "All 12 tests pass."), new RegExp([
    "You are working right now on: now fix the flaky login test",
    "What you are doing now: Run command: npm test -- login",
    "The last thing you noted: I will start with the retry helper.",
    "The last thing you finished before this: All 12 tests pass.$",
  ].join("\n")))
  assert.match(talkOpening({ state: "queued", turn: "two", request: "fix it" }), /\nThe person's request is queued and you have not started on it yet: fix it$/)
  assert.match(talkOpening({ state: "waiting", turn: "two", request: "fix it" }), /\nYou are waiting for the person to allow an action\. The request is on their screen\. You were working on: fix it$/)
})

it("notes a turn that starts and one that ends, once each, and says nothing of one that waits", () => {
  const fresh: TalkTold = { at: 0, notes: 0 }
  const live: TalkLive = { state: "working", turn: "two", request: "fix the login test" }
  const started = talkUpdate(fresh, live, 1000)
  assert.equal(started.note, "You are working right now on: fix the login test")
  assert.deepEqual(talkUpdate(started.told, live, 2000), { told: started.told })
  // A run the page cannot name yet is held, so it is described once, with its request.
  const unnamed = talkUpdate(fresh, { state: "working" }, 1000)
  assert.equal(unnamed.note, undefined)
  assert.equal(talkUpdate(unnamed.told, live, 1500).note, "You are working right now on: fix the login test")
  // A call that joined just then was told work was under way, so it hears of it ending without ever being named.
  assert.equal(talkUpdate(unnamed.told, { state: "idle" }, 1500).note, "Nothing is running now.")
  const waiting = talkUpdate(started.told, { ...live, state: "waiting" }, 3000)
  assert.equal(waiting.note, undefined)
  // Allowed, so it is working again, which the voice would otherwise not know.
  assert.equal(talkUpdate(waiting.told, live, 4000).note, "You are working right now on: fix the login test")
  // The answer is spoken elsewhere. Here the voice only learns that the work is over, which an empty answer would not tell it.
  const ended = talkUpdate(started.told, { state: "idle" }, 5000)
  assert.equal(ended.note, "Nothing is running now.")
  assert.deepEqual(talkUpdate(ended.told, { state: "idle" }, 6000), { told: ended.told })
  // A call that joined an idle session was told so as it joined.
  assert.deepEqual(talkUpdate(fresh, { state: "idle" }, 1000), { told: fresh })
  assert.equal(talkUpdate(ended.told, { state: "queued", turn: "three", request: "open a pull request" }, 6000).note,
    "The person's request is queued and you have not started on it yet: open a pull request")
})

it("tells of progress rarely: only a new step, never sooner than the gap, and the gap grows", () => {
  const live = (step: string): TalkLive => ({ state: "working", turn: "two", request: "fix the login test", step })
  let { told } = talkUpdate({ at: 0, notes: 0 }, live("Read file"), 0)
  // The same step is never told twice, however long it runs.
  assert.deepEqual(talkUpdate(told, live("Read file"), 10 * PROGRESS_GAP), { told })
  // Something the agent wrote on the same step is not progress, and does not use up a note.
  assert.deepEqual(talkUpdate(told, { ...live("Read file"), said: "Reading it now." }, 10 * PROGRESS_GAP), { told })
  // A new step waits out the gap.
  assert.deepEqual(talkUpdate(told, live("Edit file"), PROGRESS_GAP - 1000), { told, wait: 1000 })
  const first = talkUpdate(told, live("Edit file"), PROGRESS_GAP)
  assert.equal(first.note, "You are still working on it.\nWhat you are doing now: Edit file")
  told = first.told
  // The next one waits twice as long, and the gap stops growing at its cap.
  assert.equal(talkUpdate(told, live("Run command"), 2 * PROGRESS_GAP).wait, PROGRESS_GAP)
  let now = PROGRESS_GAP, notes = 1
  for (let step = 0; now < 2 * 60 * 60_000; step++) {
    now += 1000
    const next = talkUpdate(told, live(`step ${step}`), now)
    told = next.told
    if (next.note) notes++
  }
  // Two hours of a step changing every second.
  assert.ok(notes <= 30, String(notes))
  assert.equal(talkUpdate(told, live("last"), told.at + PROGRESS_GAP_MAX - 1).note, undefined)
  assert.ok(talkUpdate(told, live("last"), told.at + PROGRESS_GAP_MAX).note)
})

// What follows drives the real hook against a browser whose line the test holds, and reads what goes down it.

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string, options: { url: string }) => { window: Window & typeof globalThis }
}
const { window } = new JSDOM("<body></body>", { url: "http://localhost/" })
const page = {
  window, document: window.document, Event: window.Event, Element: window.Element, HTMLElement: window.HTMLElement, Node: window.Node,
  MutationObserver: window.MutationObserver, getComputedStyle: window.getComputedStyle.bind(window), IS_REACT_ACT_ENVIRONMENT: true,
}
for (const [key, value] of Object.entries(page)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })

// Talk.tsx imports its stylesheet, so it is loaded the way the app loads it.
const server = await createServer({ configFile: "src/vite.config.ts", server: { middlewareMode: true }, appType: "custom" })
const { useTalk } = await server.ssrLoadModule("/components/Talk.tsx") as typeof import("../src/components/Talk")
const { createRoot } = await import("react-dom/client")
after(async () => {
  await server.close()
  window.close()
})

interface Sent { type: string; response?: unknown; item?: { type: string; role?: string; call_id?: string; content?: Array<{ text: string }> } }

class FakeChannel {
  readyState = "connecting"
  sent: Sent[] = []
  onopen: (() => void) | null = null
  onmessage: ((message: { data: string }) => void) | null = null
  onclose: (() => void) | null = null
  send(data: string) { this.sent.push(JSON.parse(data)) }
  close() { this.readyState = "closed" }
}

interface Props { sessionId?: string; timeline: SessionTimeline; busy?: boolean; needsApproval?: boolean }

/** A page with a call on it. The test opens the line, plays the model's events into it and reads what the call sent. */
async function scene(t: TestContext, first: Props) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] })
  const channel = new FakeChannel()
  const sends: string[] = []
  class FakePeer {
    localDescription = { type: "offer", sdp: "the offer" }
    connectionState = "new"
    createDataChannel() { return channel }
    addTrack() {}
    addTransceiver() { return { sender: { replaceTrack: async () => {} } } }
    async createOffer() { return this.localDescription }
    async setLocalDescription() {}
    async setRemoteDescription() {}
    close() {}
  }
  const track = { kind: "audio", enabled: true, stop() {} }
  const browser = {
    RTCPeerConnection: FakePeer,
    Audio: class { autoplay = false; srcObject: unknown = null; async play() {} },
    AudioContext: class { constructor() { throw new Error("No audio here.") } },
    navigator: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }) } },
    fetch: async () => new Response(JSON.stringify({ sdp: "the answer" }), { status: 200 }),
  }
  const restore: Array<() => unknown> = []
  for (const [key, value] of Object.entries(browser)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
    restore.push(() => previous ? Object.defineProperty(globalThis, key, previous) : Reflect.deleteProperty(globalThis, key))
  }
  const root = createRoot(document.body.appendChild(document.createElement("div")))
  const hook: { talk?: ReturnType<typeof useTalk> } = {}
  function Harness(props: Props) {
    hook.talk = useTalk({
      busy: false, needsApproval: false, ...props, allowed: true, onStop: async () => {},
      onSend: async message => { sends.push(message); return props.sessionId }, onKeep: async () => undefined,
    })
    return null
  }
  const show = (props: Props) => act(async () => root.render(React.createElement(Harness, props)))
  await show(first)
  t.after(async () => {
    await act(async () => root.unmount())
    for (const undo of restore.reverse()) undo()
    t.mock.timers.reset()
  })
  return {
    channel, sends, show,
    on: () => hook.talk!.on,
    start: () => act(async () => hook.talk!.start()),
    open: () => act(async () => {
      channel.readyState = "open"
      channel.onopen?.()
    }),
    /** The realtime model sends an event. */
    hears: (message: object) => act(async () => channel.onmessage?.({ data: JSON.stringify(message) })),
    wait: (ms: number) => act(async () => t.mock.timers.tick(ms)),
    /** What went down the line since the last look: each note's words, or the event's type. */
    take: () => channel.sent.splice(0).map(message => message.item?.content?.[0]?.text ?? (message.item ? `${message.item.type} ${message.item.call_id}` : message.type)),
  }
}

it("says nothing when a call connects: no greeting, only where the session stands", async t => {
  const call = await scene(t, { sessionId: "session", timeline: timeline(answered) })
  await call.start()
  await call.open()
  const sent = call.channel.sent.splice(0)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].type, "conversation.item.create")
  assert.equal(sent[0].item?.role, "system")
  assert.match(sent[0].item!.content![0].text, /Nothing is running\.\nThe last thing you finished: All 12 tests pass\.$/)
  // The first thing the person says is answered as any reply is, and news that comes meanwhile waits for it to end.
  await call.hears({ type: "response.created", response: { id: "r1" } })
  const done = [...answered, event("two", "user_message", { text: "and the linter" }), event("two", "assistant_message", { text: "Clean." })]
  await call.show({ sessionId: "session", timeline: timeline(done) })
  assert.deepEqual(call.channel.sent.map(message => message.type), ["conversation.item.create"])
  await call.hears({ type: "response.done", response: { id: "r1", output: [] } })
  assert.deepEqual(call.channel.sent.map(message => message.type), ["conversation.item.create", "response.create"])
})

it("says nothing on Home either, where there is no session to describe", async t => {
  const call = await scene(t, { timeline: timeline([]) })
  await call.start()
  await call.open()
  assert.deepEqual(call.channel.sent, [])
})

it("still speaks news that arrived while the call was connecting, once", async t => {
  const call = await scene(t, { sessionId: "session", timeline: timeline(asked), busy: true })
  await call.start()
  const done = timeline([...asked, event("two", "assistant_message", { text: "The login test is fixed." })])
  await call.show({ sessionId: "session", timeline: done })
  await call.open()
  const sent = call.take()
  assert.equal(sent.length, 3)
  assert.match(sent[0], /^Where this session stands/)
  assert.match(sent[1], /just answered[^]*The login test is fixed\.$/)
  assert.equal(sent[2], "response.create")
  await call.show({ sessionId: "session", timeline: done, busy: false })
  assert.deepEqual(call.take(), [])
})

it("joins a session that is working knowing what it is working on, and mentions a waiting approval once", async t => {
  const call = await scene(t, { sessionId: "session", timeline: timeline(working), busy: true, needsApproval: true })
  await call.start()
  await call.open()
  const sent = call.take()
  assert.equal(sent.length, 3)
  assert.match(sent[0], /You are waiting for the person to allow an action\. The request is on their screen\. You were working on: now fix the flaky login test\n/)
  assert.match(sent[1], /waiting for the person to allow an action/)
  assert.equal(sent[2], "response.create")
})

it("tells a call in silence of a turn that starts and of its progress, and speaks its answer once", async t => {
  const call = await scene(t, { sessionId: "session", timeline: timeline(answered) })
  await call.start()
  await call.open()
  call.take()
  // Typed or spoken, the turn reaches the call the same way: off the page.
  await call.show({ sessionId: "session", timeline: timeline(asked), busy: true })
  assert.deepEqual(call.take(), ["You are working right now on: now fix the flaky login test"])
  await call.show({ sessionId: "session", timeline: timeline(working), busy: true })
  assert.deepEqual(call.take(), [])
  await call.wait(PROGRESS_GAP - 1)
  assert.deepEqual(call.take(), [])
  // The step is told when its time comes, though nothing else has happened on the page.
  await call.wait(1)
  assert.deepEqual(call.take(), ["You are still working on it.\nWhat you are doing now: Run command: npm test -- login\nThe last thing you noted: I will start with the retry helper."])
  await call.wait(10 * PROGRESS_GAP)
  assert.deepEqual(call.take(), [])
  const done = timeline([...working, event("two", "tool_result", { callId: "a" }), event("two", "assistant_message", { text: "The login test is fixed." })])
  await call.show({ sessionId: "session", timeline: done, busy: false })
  const sent = call.take()
  assert.equal(sent.length, 3)
  assert.match(sent[0], /just answered/)
  assert.equal(sent[1], "response.create")
  assert.equal(sent[2], "Nothing is running now.")
})

it("sends nothing about a session to a call from Home until the session is shown to be the one it started", async t => {
  const call = await scene(t, { timeline: timeline([]) })
  await call.start()
  await call.open()
  await call.hears({ type: "response.done", response: { output: [{ type: "function_call", name: "send_to_agent", call_id: "c1", arguments: JSON.stringify({ message: "run the auth tests" }) }] } })
  assert.deepEqual(call.sends, ["run the auth tests"])
  assert.deepEqual(call.take(), ["function_call_output c1"])
  // The page has moved into a session, and work is running there, but its first message is not on the page yet.
  const running = event("one", "status", { status: "running" })
  await call.show({ sessionId: "session", timeline: timeline([running]), busy: true })
  await call.wait(10 * PROGRESS_GAP)
  assert.deepEqual(call.take(), [])
  // It opens with the words that were said, so the call is this session's.
  const mine = [event("one", "user_message", { text: "run the auth tests" }), running]
  await call.show({ sessionId: "session", timeline: timeline(mine), busy: true })
  assert.deepEqual(call.take(), ["You are working right now on: run the auth tests"])
  assert.deepEqual(call.sends, ["run the auth tests"])
})

it("ends a call from Home in a session someone else's words started, having told it nothing", async t => {
  const call = await scene(t, { timeline: timeline([]) })
  await call.start()
  await call.open()
  await call.hears({ type: "response.done", response: { output: [{ type: "function_call", name: "send_to_agent", call_id: "c1", arguments: JSON.stringify({ message: "run the auth tests" }) }] } })
  call.take()
  const other = [event("one", "user_message", { text: "deploy to production" }), event("one", "status", { status: "running" })]
  await call.show({ sessionId: "other", timeline: timeline(other), busy: true })
  assert.deepEqual(call.take(), [])
  assert.equal(call.on(), false)
})
