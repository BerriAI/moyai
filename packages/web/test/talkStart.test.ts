import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { after, it, type TestContext } from "node:test"
import React, { act } from "react"
import { createServer } from "./viteServer"
import type { Talk } from "../src/components/Talk"
import { createSessionTimeline } from "../src/components/sessionTimeline"

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string, options: { url: string }) => { window: Window & typeof globalThis }
}

const { window } = new JSDOM("<body></body>", { url: "http://localhost/" })
const page = {
  window, document: window.document, Event: window.Event, CustomEvent: window.CustomEvent, Element: window.Element, HTMLElement: window.HTMLElement,
  Node: window.Node, NodeFilter: window.NodeFilter, MutationObserver: window.MutationObserver,
  getComputedStyle: window.getComputedStyle.bind(window), IS_REACT_ACT_ENVIRONMENT: true,
}
for (const [key, value] of Object.entries(page)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })

// Talk.tsx imports its stylesheet, so it is loaded the way the app loads it.
const server = await createServer({ configFile: "src/vite.config.ts", server: { middlewareMode: true }, appType: "custom" })
const { useTalk, TalkButton, TalkStage, TalkControls } = await server.ssrLoadModule("/components/Talk.tsx") as typeof import("../src/components/Talk")
const { createRoot } = await import("react-dom/client")

after(async () => {
  await server.close()
  window.close()
})

const SLOW = 4000
const blank = " "

class FakeTrack {
  kind = "audio"
  enabled = true
  stopped = false
  stop() { this.stopped = true }
}

class FakeStream {
  tracks = [new FakeTrack()]
  getTracks() { return this.tracks }
  getAudioTracks() { return this.tracks }
}

class FakeChannel {
  readyState = "connecting"
  sent: Array<{ type: string; response?: { instructions?: string } }> = []
  closed = false
  onopen: (() => void) | null = null
  onmessage: ((message: { data: string }) => void) | null = null
  onclose: (() => void) | null = null
  send(data: string) { this.sent.push(JSON.parse(data)) }
  close() {
    this.closed = true
    this.readyState = "closed"
  }
}

interface Post {
  url: string
  sdp: string
  signal: AbortSignal | null | undefined
  answer: (sdp?: string) => void
  refuse: (status: number, error: string) => void
  fail: (error: Error) => void
}

interface Options {
  /** False for a page with no `navigator.mediaDevices`, as on an insecure origin. */
  media?: boolean
  /** The line refuses the microphone's track. */
  replaceFails?: boolean
  /** The browser has an audio context that can keep what is said before the line is up. Without it there is none. */
  hold?: boolean
  /** The hold's module will not load, so nothing can be kept. */
  moduleFails?: boolean
  /** The agent is waiting for an approval, which the call has to mention. */
  approval?: boolean
}

/** A page with a Talk button, the stage and the call's controls, and a browser whose microphone, line and server the test drives. */
async function scene(t: TestContext, { media = true, replaceFails = false, hold = false, moduleFails = false, approval = false }: Options = {}) {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  /** Everything the call did, in order. */
  const log: string[] = []
  const peers: FakePeer[] = []
  const posts: Post[] = []
  const asked: Array<{ constraints: unknown; give: (stream: FakeStream) => void; refuse: () => void }> = []

  class FakePeer {
    transceivers: Array<{ kind: string; direction?: string }> = []
    replaced: FakeTrack[] = []
    added = 0
    closed = false
    channel = new FakeChannel()
    localDescription: { type: string; sdp: string } | null = null
    remote: Array<{ type: string; sdp: string }> = []
    connectionState = "new"
    ontrack: unknown = null
    onconnectionstatechange: unknown = null
    sender = {
      replaceTrack: async (track: FakeTrack | null) => {
        log.push("replaceTrack")
        if (replaceFails) throw new Error("The line is closed.")
        if (track) this.replaced.push(track)
        else this.detached = true
      },
    }
    detached = false
    getSenders() { return [this.sender] }
    constructor() {
      log.push("peer")
      peers.push(this)
    }
    addTransceiver(kind: string, init?: { direction?: string }) {
      log.push("addTransceiver")
      this.transceivers.push({ kind, direction: init?.direction })
      return { sender: this.sender }
    }
    addTrack() {
      log.push("addTrack")
      this.added++
    }
    createDataChannel(label: string) {
      log.push(`createDataChannel ${label}`)
      return this.channel
    }
    async createOffer() {
      log.push("createOffer")
      return { type: "offer", sdp: "the offer" }
    }
    async setLocalDescription(description: { type: string; sdp: string }) {
      log.push("setLocalDescription")
      this.localDescription = description
    }
    async setRemoteDescription(description: { type: string; sdp: string }) {
      log.push("setRemoteDescription")
      this.remote.push(description)
    }
    close() { this.closed = true }
  }

  class FakeAudio {
    autoplay = false
    srcObject: unknown = null
    async play() {}
  }

  const getUserMedia = (constraints: unknown) => {
    log.push("getUserMedia")
    return new Promise<FakeStream>((give, refuse) => asked.push({ constraints, give, refuse: () => refuse(new Error("Permission denied")) }))
  }
  const fetch = (url: string, init?: RequestInit) => {
    assert.equal(init?.method, "POST")
    log.push(`POST ${url}`)
    return new Promise<Response>((resolve, reject) => posts.push({
      url, sdp: (JSON.parse(String(init?.body)) as { sdp: string }).sdp, signal: init?.signal,
      answer: (sdp = "the answer") => resolve(new Response(JSON.stringify({ sdp }), { status: 200 })),
      refuse: (status, error) => resolve(new Response(JSON.stringify({ error }), { status })),
      fail: reject,
    }))
  }

  /** What the hold was built from, for the tests that go through it. */
  const sources: FakeSource[] = []
  const holds: FakeHoldNode[] = []
  const contexts: FakeAudioContext[] = []
  const modules: string[] = []

  class FakeSource {
    connected: unknown[] = []
    disconnected = false
    constructor(readonly stream: unknown) { sources.push(this) }
    connect<T>(to: T) {
      this.connected.push(to)
      return to
    }
    disconnect() { this.disconnected = true }
  }

  /** Enough of an audio context for the hold and for the orb's meter. */
  class FakeAudioContext {
    state = "running"
    closed = false
    /** Where the hold sends what it kept. Its one track is what the line carries until the hold is live. */
    out = new FakeStream()
    audioWorklet = {
      addModule: async (url: string) => {
        modules.push(url)
        if (moduleFails) throw new Error("The module did not load.")
      },
    }
    constructor() { contexts.push(this) }
    async resume() {}
    async close() { this.closed = true }
    addEventListener() {}
    createMediaStreamSource(stream: unknown) { return new FakeSource(stream) }
    createMediaStreamDestination() { return { stream: this.out } }
    createAnalyser() { return { fftSize: 0, getByteTimeDomainData() {} } }
  }

  /** The hold's node. The test reads what it was told and says what the hold would answer. */
  class FakeHoldNode {
    connected: unknown[] = []
    disconnected = false
    port = {
      posted: [] as unknown[],
      closed: false,
      onmessage: null as ((message: { data: { spoke?: boolean; live?: boolean } }) => void) | null,
      postMessage(message: unknown) { this.posted.push(message) },
      close() { this.closed = true },
    }
    constructor(readonly context: unknown, readonly name: string) { holds.push(this) }
    connect<T>(to: T) {
      this.connected.push(to)
      return to
    }
    disconnect() { this.disconnected = true }
    say(data: { spoke?: boolean; live?: boolean }) { this.port.onmessage?.({ data }) }
  }

  const cleanup: Array<() => unknown> = []
  const browser = {
    RTCPeerConnection: FakePeer, Audio: FakeAudio, fetch,
    // The orb's meter is not under test. Unless a test asks for the hold, the call carries on without a context.
    AudioContext: hold ? FakeAudioContext : class { constructor() { throw new Error("No audio here.") } },
    AudioWorkletNode: FakeHoldNode,
    navigator: media ? { mediaDevices: { getUserMedia } } : {},
  }
  for (const [key, value] of Object.entries(browser)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
    cleanup.push(() => previous ? Object.defineProperty(globalThis, key, previous) : Reflect.deleteProperty(globalThis, key))
  }
  // The page's clock is the test's clock.
  const clock = Object.getOwnPropertyDescriptor(window, "setTimeout")
  Object.defineProperty(window, "setTimeout", { configurable: true, writable: true, value: (run: () => void, delay?: number) => setTimeout(run, delay) })
  cleanup.push(() => clock ? Object.defineProperty(window, "setTimeout", clock) : Reflect.deleteProperty(window, "setTimeout"))

  const container = document.body.appendChild(document.createElement("div"))
  const root = createRoot(container)
  const timeline = createSessionTimeline([]).snapshot()
  const hook: { talk?: Talk; needs?: (approval: boolean) => void } = {}
  function Harness() {
    const [needsApproval, setNeedsApproval] = React.useState(approval)
    hook.needs = setNeedsApproval
    const talk = useTalk({ timeline, allowed: true, busy: false, needsApproval, onSend: async () => undefined, onKeep: async () => undefined, onStop: async () => {} })
    hook.talk = talk
    return React.createElement(React.Fragment, null,
      React.createElement(TalkButton, { talk }), React.createElement(TalkStage, { talk, size: "large" }), React.createElement(TalkControls, { talk }))
  }
  await act(async () => root.render(React.createElement(Harness)))
  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    await act(async () => root.unmount())
    container.remove()
    for (const restore of cleanup.reverse()) restore()
    t.mock.timers.reset()
  }
  t.after(close)

  const button = (selector: string) => container.querySelector<HTMLButtonElement>(selector)
  const press = (selector: string) => act(async () => {
    const found = button(selector)
    assert.ok(found, `${selector} is on the page`)
    found.click()
  })
  return {
    log, peers, posts, asked, container, close, sources, holds, contexts, modules,
    talk: () => hook.talk!,
    /** Runs a step and lets everything it set off settle. */
    step: (run: () => unknown) => act(async () => { await run() }),
    tap: () => press(".talk-button"),
    end: () => press(".talk-end"),
    mute: () => press(".talk-mute"),
    muteButton: () => button(".talk-mute"),
    stage: () => container.querySelector(".talk-stage"),
    phase: () => container.querySelector(".talk-stage")?.getAttribute("data-phase"),
    word: () => container.querySelector(".talk-state")?.textContent,
    alert: () => container.querySelector("[role=alert]")?.textContent,
    /** The channel opens, as it does once the answer is applied and the line connects. */
    open: (peer: FakePeer) => act(async () => {
      peer.channel.readyState = "open"
      peer.channel.onopen?.()
    }),
    wait: (ms: number) => act(async () => t.mock.timers.tick(ms)),
    /** The agent starts waiting for an approval partway through the call. */
    needsApproval: () => act(async () => hook.needs!(true)),
  }
}

it("is listening from the tap and offers the line before there is a microphone", async t => {
  const page = await scene(t)
  await page.tap()

  assert.equal(page.phase(), "listening")
  assert.equal(page.word(), blank)
  assert.doesNotMatch(page.container.textContent ?? "", /Connecting/)
  assert.equal(page.asked.length, 1)
  assert.equal(page.peers.length, 1)
  assert.deepEqual(page.peers[0].transceivers, [{ kind: "audio", direction: "sendrecv" }])
  // The microphone has been asked for and has not answered. The offer is with the server all the same.
  assert.deepEqual(page.posts.map(post => [post.url, post.sdp]), [["/api/talk", "the offer"]])
  assert.deepEqual(page.log, ["peer", "createDataChannel oai-events", "addTransceiver", "getUserMedia", "createOffer", "setLocalDescription", "POST /api/talk"])
  assert.deepEqual(page.peers[0].replaced, [])
  // There is nothing to mute until the microphone is on the line.
  assert.equal(page.muteButton(), null)
  assert.equal(page.posts[0].signal?.aborted, false)
})

it("asks for the microphone inside the tap itself", async t => {
  const page = await scene(t)
  let during: string[] = []
  await act(async () => {
    page.container.querySelector<HTMLButtonElement>(".talk-button")!.click()
    // Nothing has been awaited yet, so this is what the browser saw as part of the gesture.
    during = [...page.log]
  })
  assert.deepEqual(during, ["peer", "createDataChannel oai-events", "addTransceiver", "getUserMedia", "createOffer"])
  assert.deepEqual(page.asked[0].constraints, { audio: { echoCancellation: true, noiseSuppression: true } })
})

it("joins the microphone to the line when it arrives, before the answer or after the line is open", async t => {
  const early = await scene(t)
  await early.tap()
  const first = new FakeStream()
  await early.step(() => early.asked[0].give(first))
  assert.deepEqual(early.peers[0].replaced, first.tracks)
  assert.deepEqual(early.peers[0].remote, [])
  assert.equal(early.peers[0].added, 0)
  assert.equal(first.tracks[0].enabled, true)
  assert.equal(first.tracks[0].stopped, false)
  assert.ok(early.muteButton())
  await early.step(() => early.posts[0].answer())
  assert.deepEqual(early.peers[0].remote, [{ type: "answer", sdp: "the answer" }])
  await early.close()

  const late = await scene(t)
  await late.tap()
  await late.step(() => late.posts[0].answer())
  await late.open(late.peers[0])
  assert.deepEqual(late.peers[0].replaced, [])
  // The line is up and cannot hear yet, so it does not say it is listening.
  assert.equal(late.word(), blank)
  assert.equal(late.muteButton(), null)
  const second = new FakeStream()
  await late.step(() => late.asked[0].give(second))
  assert.deepEqual(late.peers[0].replaced, second.tracks)
  assert.equal(late.peers[0].added, 0)
  assert.equal(late.peers[0].transceivers.length, 1)
  assert.equal(late.word(), "Listening")
  assert.ok(late.muteButton())
})

it("says it is listening only once the line is open, and does not greet", async t => {
  const page = await scene(t)
  await page.tap()
  await page.step(() => page.asked[0].give(new FakeStream()))
  assert.equal(page.word(), blank)
  await page.step(() => page.posts[0].answer())
  // The answer is applied, and the channel has yet to open.
  assert.equal(page.word(), blank)
  assert.equal(page.peers[0].channel.sent.length, 0)

  await page.open(page.peers[0])
  assert.equal(page.word(), "Listening")
  assert.equal(page.phase(), "listening")
  // The word under the orb is how the person knows. Nothing is said, and on Home there is no session to describe.
  assert.deepEqual(page.peers[0].channel.sent, [])
})

it("carries on without a microphone when it is refused", async t => {
  const page = await scene(t)
  await page.tap()
  await page.step(() => page.asked[0].refuse())

  assert.equal(page.phase(), "listening")
  assert.equal(page.word(), "Microphone is off")
  assert.equal(page.muteButton(), null)
  assert.equal(page.alert(), undefined)
  assert.deepEqual(page.peers[0].replaced, [])
  assert.equal(page.peers[0].closed, false)

  await page.step(() => page.posts[0].answer())
  assert.deepEqual(page.peers[0].remote, [{ type: "answer", sdp: "the answer" }])
  await page.open(page.peers[0])
  assert.equal(page.word(), "Microphone is off")
  assert.deepEqual(page.peers[0].channel.sent, [])
  assert.ok(page.stage())
})

it("carries on without a microphone on a page that has none to ask for", async t => {
  const page = await scene(t, { media: false })
  await page.tap()

  assert.equal(page.phase(), "listening")
  assert.equal(page.word(), "Microphone is off")
  assert.equal(page.muteButton(), null)
  assert.equal(page.alert(), undefined)
  assert.equal(page.asked.length, 0)
  assert.deepEqual(page.peers[0].transceivers, [{ kind: "audio", direction: "sendrecv" }])
  assert.equal(page.posts.length, 1)

  await page.step(() => page.posts[0].answer())
  assert.deepEqual(page.peers[0].remote, [{ type: "answer", sdp: "the answer" }])
  await page.open(page.peers[0])
  assert.equal(page.word(), "Microphone is off")
  assert.equal(page.peers[0].closed, false)
})

it("names the wait only when the line is slow to open", async t => {
  const slow = await scene(t)
  await slow.tap()
  await slow.step(() => slow.asked[0].give(new FakeStream()))
  await slow.wait(SLOW - 1)
  assert.equal(slow.phase(), "listening")
  assert.equal(slow.word(), blank)
  await slow.wait(1)
  assert.equal(slow.phase(), "connecting")
  assert.equal(slow.word(), "Connecting…")

  await slow.step(() => slow.posts[0].answer())
  await slow.open(slow.peers[0])
  assert.equal(slow.phase(), "listening")
  assert.equal(slow.word(), "Listening")
  await slow.close()

  const quick = await scene(t)
  await quick.tap()
  await quick.step(() => quick.asked[0].give(new FakeStream()))
  await quick.step(() => quick.posts[0].answer())
  await quick.wait(SLOW - 1)
  await quick.open(quick.peers[0])
  assert.equal(quick.word(), "Listening")
  await quick.wait(SLOW * 2)
  assert.equal(quick.phase(), "listening")
  assert.equal(quick.word(), "Listening")
  assert.doesNotMatch(quick.container.textContent ?? "", /Connecting/)
})

it("lets go of everything when ended before the line and the microphone arrive", async t => {
  const page = await scene(t)
  await page.tap()
  await page.end()

  assert.equal(page.peers[0].closed, true)
  assert.equal(page.peers[0].channel.closed, true)
  assert.equal(page.stage(), null)
  assert.equal(page.container.querySelector(".talk-button")?.getAttribute("aria-pressed"), "false")
  // The request for a line is given up, so a tap taken back does not open one.
  assert.equal(page.posts[0].signal?.aborted, true)

  // The browser's question is answered after the call is over.
  const mic = new FakeStream()
  await page.step(() => page.asked[0].give(mic))
  assert.equal(mic.tracks[0].stopped, true)
  assert.deepEqual(page.peers[0].replaced, [])
  assert.ok(!page.log.includes("replaceTrack"))

  await page.step(() => page.posts[0].answer())
  assert.deepEqual(page.peers[0].remote, [])
  await page.wait(SLOW * 2)
  assert.equal(page.stage(), null)
  assert.equal(page.alert(), undefined)
  assert.equal(page.talk().on, false)
  assert.equal(page.talk().error, "")
  assert.equal(page.peers.length, 1)
  await page.close()

  // The browser reports the request it gave up. That is not an error to show.
  const given = await scene(t)
  await given.tap()
  await given.end()
  await given.step(() => given.posts[0].fail(new DOMException("The operation was aborted.", "AbortError")))
  assert.deepEqual(given.peers[0].remote, [])
  assert.equal(given.stage(), null)
  assert.equal(given.alert(), undefined)
  assert.equal(given.talk().error, "")
})

it("starts one call when started twice at once", async t => {
  const page = await scene(t)
  await page.step(() => {
    const talk = page.talk()
    talk.start()
    talk.start()
  })
  assert.equal(page.peers.length, 1)
  assert.equal(page.asked.length, 1)
  assert.equal(page.posts.length, 1)
  assert.equal(page.phase(), "listening")
})

it("keeps a mute pressed before the microphone arrives", async t => {
  const page = await scene(t)
  await page.tap()
  // The button waits for the microphone. The hook takes a mute before that.
  assert.equal(page.muteButton(), null)
  await page.step(() => page.talk().mute())
  assert.equal(page.talk().muted, true)
  assert.equal(page.word(), "Muted")

  const mic = new FakeStream()
  await page.step(() => page.asked[0].give(mic))
  assert.equal(mic.tracks[0].enabled, false)
  assert.deepEqual(page.peers[0].replaced, mic.tracks)
  assert.equal(page.muteButton()?.getAttribute("aria-pressed"), "true")
  assert.equal(page.word(), "Muted")

  await page.mute()
  assert.equal(mic.tracks[0].enabled, true)
  assert.equal(page.muteButton()?.getAttribute("aria-pressed"), "false")
  await page.mute()
  assert.equal(mic.tracks[0].enabled, false)
})

it("ends the call and says why when the server refuses it", async t => {
  const refused = await scene(t)
  await refused.tap()
  const mic = new FakeStream()
  await refused.step(() => refused.asked[0].give(mic))
  await refused.step(() => refused.posts[0].refuse(502, "The voice model could not be reached."))

  assert.equal(refused.stage(), null)
  assert.equal(refused.alert(), "The voice model could not be reached.")
  assert.equal(mic.tracks[0].stopped, true)
  assert.equal(refused.peers[0].closed, true)
  assert.deepEqual(refused.peers[0].remote, [])
  // The slow timer went with the call.
  await refused.wait(SLOW * 2)
  assert.equal(refused.stage(), null)
  assert.equal(refused.talk().phase, "off")
  assert.equal(refused.alert(), "The voice model could not be reached.")
  await refused.close()

  const unreachable = await scene(t)
  await unreachable.tap()
  await unreachable.step(() => unreachable.posts[0].fail(new Error("Failed to fetch")))
  assert.equal(unreachable.stage(), null)
  assert.equal(unreachable.alert(), "Failed to fetch")
  assert.equal(unreachable.peers[0].closed, true)
  // The microphone answers after the call has ended, and is let go.
  const late = new FakeStream()
  await unreachable.step(() => unreachable.asked[0].give(late))
  assert.equal(late.tracks[0].stopped, true)
  assert.deepEqual(unreachable.peers[0].replaced, [])
  await unreachable.wait(SLOW * 2)
  assert.equal(unreachable.talk().phase, "off")
  assert.equal(unreachable.alert(), "Failed to fetch")
})

it("lets go of a microphone the line would not take", async t => {
  const page = await scene(t, { replaceFails: true })
  await page.tap()
  const mic = new FakeStream()
  await page.step(() => page.asked[0].give(mic))

  assert.ok(page.log.includes("replaceTrack"))
  assert.equal(mic.tracks[0].stopped, true)
  assert.equal(page.word(), "Microphone is off")
  assert.equal(page.muteButton(), null)
  // The voice still reads answers aloud.
  assert.equal(page.phase(), "listening")
  assert.equal(page.peers[0].closed, false)
  assert.equal(page.alert(), undefined)
})

it("joins a microphone that arrives while the line is slow", async t => {
  const page = await scene(t)
  await page.tap()
  await page.wait(SLOW)
  assert.equal(page.phase(), "connecting")

  const mic = new FakeStream()
  await page.step(() => page.asked[0].give(mic))
  assert.deepEqual(page.peers[0].replaced, mic.tracks)
  assert.equal(mic.tracks[0].stopped, false)
  assert.equal(mic.tracks[0].enabled, true)
  assert.equal(page.word(), "Connecting…")
  assert.ok(page.muteButton())

  await page.step(() => page.posts[0].answer())
  await page.open(page.peers[0])
  assert.equal(page.word(), "Listening")
  assert.equal(page.phase(), "listening")
})

/** A call whose microphone arrived before the line was up, so what is said is being kept. */
async function holding(t: TestContext) {
  const page = await scene(t, { hold: true })
  await page.tap()
  const mic = new FakeStream()
  await page.step(() => page.asked[0].give(mic))
  assert.equal(page.holds.length, 1)
  return { page, mic, peer: page.peers[0], hold: page.holds[0], kept: page.contexts[0].out.tracks[0] }
}

it("keeps a microphone that arrives before the line is up, and is listening already", async t => {
  const { page, mic, peer, hold, kept } = await holding(t)

  assert.equal(page.modules.length, 1)
  assert.equal(hold.name, "talk-hold")
  // The microphone feeds the hold, and the hold feeds the line.
  assert.equal(page.sources.filter(source => source.stream === mic && source.connected.includes(hold)).length, 1)
  assert.deepEqual(peer.replaced, [kept])
  assert.notEqual(kept, mic.tracks[0])
  assert.equal(mic.tracks[0].stopped, false)
  assert.equal(kept.stopped, false)
  // Nothing is let out until the line is there.
  assert.deepEqual(hold.port.posted, [])
  assert.equal(peer.channel.readyState, "connecting")
  assert.equal(page.talk().kept, true)
  assert.equal(page.talk().up, false)
  assert.equal(page.word(), "Listening")
  assert.equal(page.phase(), "listening")
  assert.ok(page.muteButton())
})

it("lets the hold go when the line opens, and says nothing over someone who has already spoken", async t => {
  const { page, peer, hold } = await holding(t)
  await page.step(() => page.posts[0].answer())
  assert.deepEqual(hold.port.posted, [])

  await page.open(peer)
  assert.deepEqual(hold.port.posted, ["release"])
  assert.equal(page.word(), "Listening")
  await page.step(() => hold.say({ spoke: true }))
  assert.deepEqual(peer.channel.sent, [])
  // The wait for the hold's answer is over, and still nothing is said.
  await page.wait(250)
  assert.deepEqual(peer.channel.sent, [])
  await page.wait(SLOW)
  assert.deepEqual(peer.channel.sent, [])
  assert.equal(page.word(), "Listening")
})

/** A call that is keeping what is said while an approval waits to be mentioned. */
async function holdingWithNews(t: TestContext) {
  const page = await scene(t, { hold: true, approval: true })
  await page.tap()
  await page.step(() => page.asked[0].give(new FakeStream()))
  const [peer] = page.peers, [hold] = page.holds
  await page.step(() => page.posts[0].answer())
  await page.open(peer)
  return { page, hold, asked: () => peer.channel.sent.filter(message => message.type === "response.create").length }
}

it("tells waiting news as soon as the hold says nobody spoke", async t => {
  const { page, hold, asked } = await holdingWithNews(t)
  // Not before it knows, since the news would be said over their words.
  assert.equal(asked(), 0)
  await page.step(() => hold.say({ spoke: false }))
  assert.equal(asked(), 1)
  // The wait that was not needed does not say it a second time.
  await page.wait(250)
  assert.equal(asked(), 1)
})

it("tells news that arrived while the hold was deciding, once it has", async t => {
  const page = await scene(t, { hold: true })
  await page.tap()
  await page.step(() => page.asked[0].give(new FakeStream()))
  const [peer] = page.peers, [hold] = page.holds
  const asked = () => peer.channel.sent.filter(message => message.type === "response.create").length
  await page.step(() => page.posts[0].answer())
  await page.open(peer)
  // An approval starts waiting in that moment. It is handed over, and not yet spoken.
  await page.needsApproval()
  assert.ok(peer.channel.sent.some(message => message.type === "conversation.item.create"))
  assert.equal(asked(), 0)
  await page.step(() => hold.say({ spoke: false }))
  assert.equal(asked(), 1)
})

it("does not make news wait for an answer to words a muted hold never sent", async t => {
  const page = await scene(t, { hold: true, approval: true })
  await page.tap()
  await page.step(() => page.asked[0].give(new FakeStream()))
  const [peer] = page.peers, [hold] = page.holds
  await page.mute()
  await page.step(() => page.posts[0].answer())
  await page.open(peer)
  await page.step(() => hold.say({ spoke: true }))
  assert.equal(peer.channel.sent.filter(message => message.type === "response.create").length, 1)
})

it("stops news waiting for an answer when the words it waited on are dropped by muting", async t => {
  const { page, hold, asked } = await holdingWithNews(t)
  await page.step(() => hold.say({ spoke: true }))
  assert.equal(asked(), 0)
  await page.mute()
  assert.equal(asked(), 1)
})

it("still says it is listening when the line is slow, while what is said is being kept", async t => {
  const { page } = await holding(t)
  await page.wait(SLOW)
  assert.equal(page.phase(), "connecting")
  assert.equal(page.word(), "Listening")
})

it("tells waiting news after a quarter of a second when the hold does not answer", async t => {
  const { page, hold, asked } = await holdingWithNews(t)
  await page.wait(249)
  assert.equal(asked(), 0)
  await page.wait(1)
  assert.equal(asked(), 1)
  // An answer that comes too late changes nothing.
  await page.step(() => hold.say({ spoke: false }))
  assert.equal(asked(), 1)
})

it("gives the line the microphone's own track once the hold is live, and closes the hold", async t => {
  const { page, mic, peer, hold, kept } = await holding(t)
  await page.step(() => page.posts[0].answer())
  await page.open(peer)
  await page.step(() => hold.say({ spoke: true }))
  // What was kept is still being sent.
  assert.deepEqual(peer.replaced, [kept])
  assert.equal(kept.stopped, false)

  await page.step(() => hold.say({ live: true }))
  assert.deepEqual(peer.replaced, [kept, mic.tracks[0]])
  assert.equal(kept.stopped, true)
  assert.equal(hold.disconnected, true)
  assert.equal(hold.port.closed, true)
  assert.equal(page.sources.find(source => source.connected.includes(hold))?.disconnected, true)
  // The microphone and the call go on.
  assert.equal(mic.tracks[0].stopped, false)
  assert.equal(mic.tracks[0].enabled, true)
  assert.equal(peer.closed, false)
  assert.equal(page.contexts[0].closed, false)
  assert.equal(page.word(), "Listening")
  assert.deepEqual(peer.channel.sent, [])
})

it("goes back to the microphone's own track when the hold stops before the line is up", async t => {
  const { page, mic, peer, hold, kept } = await holding(t)
  // The browser stopped the audio the hold runs on, so it keeps nothing any more.
  await page.step(() => hold.say({ live: true }))
  assert.deepEqual(peer.replaced, [kept, mic.tracks[0]])
  assert.equal(kept.stopped, true)
  assert.equal(mic.tracks[0].stopped, false)
  // Nothing is being kept, so it does not say it is listening until the line is up.
  assert.notEqual(page.word(), "Listening")

  await page.step(() => page.posts[0].answer())
  await page.open(peer)
  assert.equal(page.word(), "Listening")
  assert.deepEqual(peer.channel.sent, [])
})

it("says the microphone is off when neither the hold nor the microphone can join the line", async t => {
  const page = await scene(t, { hold: true, replaceFails: true })
  await page.tap()
  const mic = new FakeStream()
  await page.step(() => page.asked[0].give(mic))
  assert.equal(page.word(), "Microphone is off")
  assert.equal(page.muteButton(), null)
  assert.equal(mic.tracks[0].stopped, true)
  // The hold is let go too, and the call goes on without a microphone.
  assert.equal(page.contexts[0].out.tracks[0].stopped, true)
  assert.equal(page.peers[0].closed, false)
})

it("answers what was said before the line was up before it tells any news", async t => {
  const page = await scene(t, { hold: true, approval: true })
  await page.tap()
  await page.step(() => page.asked[0].give(new FakeStream()))
  const [peer] = page.peers, [hold] = page.holds
  const asked = () => peer.channel.sent.filter(message => message.type === "response.create").length
  await page.step(() => page.posts[0].answer())
  await page.open(peer)
  await page.step(() => hold.say({ spoke: true }))
  // The approval is handed over, but the model is not asked to speak over the person's own words.
  assert.ok(peer.channel.sent.some(message => message.type === "conversation.item.create"))
  assert.equal(asked(), 0)
  // It answers them, and then says the news.
  await page.step(() => peer.channel.onmessage?.({ data: JSON.stringify({ type: "response.created" }) }))
  await page.step(() => peer.channel.onmessage?.({ data: JSON.stringify({ type: "response.done", response: { output: [] } }) }))
  assert.equal(asked(), 1)
})

it("tells the news anyway when no answer to what was said starts", async t => {
  const page = await scene(t, { hold: true, approval: true })
  await page.tap()
  await page.step(() => page.asked[0].give(new FakeStream()))
  const [peer] = page.peers, [hold] = page.holds
  const asked = () => peer.channel.sent.filter(message => message.type === "response.create").length
  await page.step(() => page.posts[0].answer())
  await page.open(peer)
  await page.step(() => hold.say({ spoke: true }))
  assert.equal(asked(), 0)
  // Their words are still being sent, so however long that takes the news does not cut in.
  await page.wait(9000)
  assert.equal(asked(), 0)
  // Five seconds after the last of them with no answer, it is said.
  await page.step(() => hold.say({ live: true }))
  await page.wait(4900)
  assert.equal(asked(), 0)
  await page.wait(200)
  assert.equal(asked(), 1)
})

it("does not keep a microphone that arrives after the line is up", async t => {
  const page = await scene(t, { hold: true })
  await page.tap()
  await page.step(() => page.posts[0].answer())
  await page.open(page.peers[0])
  assert.deepEqual(page.peers[0].channel.sent, [])

  const mic = new FakeStream()
  await page.step(() => page.asked[0].give(mic))
  assert.deepEqual(page.peers[0].replaced, mic.tracks)
  assert.deepEqual(page.modules, [])
  assert.deepEqual(page.holds, [])
  assert.equal(page.talk().kept, false)
  assert.equal(page.word(), "Listening")
  await page.wait(250)
  assert.deepEqual(page.peers[0].channel.sent, [])
})

it("uses the microphone's own track when the hold cannot be loaded", async t => {
  const page = await scene(t, { hold: true, moduleFails: true })
  await page.tap()
  const mic = new FakeStream()
  await page.step(() => page.asked[0].give(mic))

  assert.equal(page.modules.length, 1)
  assert.deepEqual(page.holds, [])
  assert.deepEqual(page.peers[0].replaced, mic.tracks)
  assert.equal(mic.tracks[0].stopped, false)
  assert.equal(page.talk().kept, false)
  // Nothing is kept, so it does not say it is listening before it can hear.
  assert.equal(page.word(), blank)
  assert.ok(page.muteButton())
  assert.equal(page.alert(), undefined)

  await page.step(() => page.posts[0].answer())
  await page.open(page.peers[0])
  assert.equal(page.word(), "Listening")
  assert.deepEqual(page.peers[0].channel.sent, [])
  assert.deepEqual(page.peers[0].replaced, mic.tracks)
  assert.equal(page.talk().error, "")
})

it("closes the hold and lets go of the microphone when ended while keeping", async t => {
  const early = await holding(t)
  await early.page.end()
  assert.equal(early.kept.stopped, true)
  assert.equal(early.hold.disconnected, true)
  assert.equal(early.hold.port.closed, true)
  assert.equal(early.page.sources.find(source => source.connected.includes(early.hold))?.disconnected, true)
  assert.equal(early.mic.tracks[0].stopped, true)
  assert.equal(early.peer.closed, true)
  assert.equal(early.page.contexts[0].closed, true)
  assert.equal(early.page.stage(), null)
  // It was never let out, and what it says after the call is over is not acted on.
  assert.deepEqual(early.hold.port.posted, [])
  await early.page.step(() => early.hold.say({ spoke: false }))
  await early.page.step(() => early.hold.say({ live: true }))
  await early.page.wait(SLOW * 4)
  assert.deepEqual(early.peer.replaced, [early.kept])
  assert.deepEqual(early.peer.channel.sent, [])
  assert.equal(early.page.talk().on, false)
  assert.equal(early.page.talk().error, "")
  assert.equal(early.page.alert(), undefined)
  await early.page.close()

  // Ended after the line opened, while what was kept is still being sent.
  const late = await holding(t)
  await late.page.step(() => late.page.posts[0].answer())
  await late.page.open(late.peer)
  assert.deepEqual(late.hold.port.posted, ["release"])
  await late.page.end()
  assert.equal(late.kept.stopped, true)
  assert.equal(late.hold.disconnected, true)
  assert.equal(late.mic.tracks[0].stopped, true)
  await late.page.step(() => late.hold.say({ spoke: false }))
  await late.page.step(() => late.hold.say({ live: true }))
  await late.page.wait(SLOW * 4)
  assert.deepEqual(late.peer.replaced, [late.kept])
  assert.deepEqual(late.peer.channel.sent, [])
  assert.equal(late.page.stage(), null)
  assert.equal(late.page.talk().error, "")
})

it("lets go of what it was keeping when muted, so it is not sent on unmuting", async t => {
  const { page, mic, peer, hold, kept } = await holding(t)
  await page.mute()
  assert.equal(mic.tracks[0].enabled, false)
  assert.equal(page.muteButton()?.getAttribute("aria-pressed"), "true")
  assert.equal(page.word(), "Muted")
  // The hold is closed and the line has the microphone's own track, which is off.
  assert.deepEqual(peer.replaced, [kept, mic.tracks[0]])
  assert.equal(kept.stopped, true)
  assert.equal(hold.port.closed, true)

  await page.mute()
  assert.equal(mic.tracks[0].enabled, true)
  // Nothing is being kept any more, so it does not say it is listening until the line is up.
  assert.notEqual(page.word(), "Listening")
  await page.mute()

  await page.step(() => page.posts[0].answer())
  await page.open(peer)
  // The hold is gone, so nothing is released and nothing it says later matters.
  assert.deepEqual(hold.port.posted, [])
  await page.step(() => hold.say({ spoke: true }))
  assert.deepEqual(peer.replaced, [kept, mic.tracks[0]])
  assert.equal(mic.tracks[0].enabled, false)
  assert.equal(page.word(), "Muted")
})

it("takes the microphone off the line when the call ends, so a line left open a moment cannot hear what comes next", async t => {
  const page = await scene(t)
  await page.tap()
  const mic = new FakeStream()
  await page.step(() => page.asked[0].give(mic))
  assert.equal(page.peers[0].detached, false)
  await page.end()
  assert.equal(page.peers[0].detached, true)
})
