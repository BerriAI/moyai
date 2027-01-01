import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { after, it, type TestContext } from "node:test"
import React, { act } from "react"
import { createServer } from "vite"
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
}

/** A page with a Talk button, the stage and the call's controls, and a browser whose microphone, line and server the test drives. */
async function scene(t: TestContext, { media = true, replaceFails = false }: Options = {}) {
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

  const cleanup: Array<() => unknown> = []
  const browser = {
    RTCPeerConnection: FakePeer, Audio: FakeAudio, fetch,
    // The orb's meter is not under test. The call carries on without one.
    AudioContext: class { constructor() { throw new Error("No audio here.") } },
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
  const hook: { talk?: Talk } = {}
  function Harness() {
    const talk = useTalk({ timeline, allowed: true, busy: false, needsApproval: false, onSend: async () => undefined, onKeep: async () => undefined, onStop: async () => {} })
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
    log, peers, posts, asked, container, close,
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

it("says it is listening only once the line is open, and greets then", async t => {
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
  const sent = page.peers[0].channel.sent
  assert.equal(sent.length, 1)
  assert.equal(sent[0].type, "response.create")
  assert.match(sent[0].response?.instructions ?? "", /Greet the person/)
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
  assert.equal(page.peers[0].channel.sent[0]?.type, "response.create")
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

it("takes the microphone off the line when the call ends, so a line left open a moment cannot hear what comes next", async t => {
  const page = await scene(t)
  await page.tap()
  const mic = new FakeStream()
  await page.step(() => page.asked[0].give(mic))
  assert.equal(page.peers[0].detached, false)
  await page.end()
  assert.equal(page.peers[0].detached, true)
})
