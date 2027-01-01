// How often the browser is asked for the microphone. Safari, and every browser on an iPhone, forgets the answer
// soon after the page lets go, so there the page keeps the microphone between a call or recording and the next.
import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { closeMicrophone, openMicrophone } from "../src/components/microphone"

const safari = "Apple Computer, Inc."
const chrome = "Google Inc."

/** A browser tab. `asked` counts the times the browser was asked, which is when a person can be prompted. */
function tab(t: TestContext, vendor: string) {
  const listeners = new Set<() => void>()
  const page = {
    asked: 0,
    hidden: false,
    /** Every microphone the browser handed out, oldest first. */
    opened: [] as Array<{ readyState: string; muted: boolean; enabled: boolean }>,
    hide() {
      page.hidden = true
      for (const listener of listeners) listener()
    },
    show() {
      page.hidden = false
      for (const listener of listeners) listener()
    },
  }
  const getUserMedia = async () => {
    page.asked++
    const track = { kind: "audio", readyState: "live", muted: false, enabled: true, stop() { track.readyState = "ended" } }
    page.opened.push(track)
    return { getTracks: () => [track], getAudioTracks: () => [track] }
  }
  const globals = {
    navigator: { vendor, mediaDevices: { getUserMedia } },
    document: {
      get hidden() { return page.hidden },
      addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
    },
  }
  // Nothing is left held for the next test. Hooks run in the order they were added, so this sees the tab's globals.
  t.after(() => page.hide())
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    t.after(() => previous ? Object.defineProperty(globalThis, key, previous) : Reflect.deleteProperty(globalThis, key))
  }
  return page
}

test("Safari is asked for the microphone once, however many calls and recordings follow", async t => {
  const page = tab(t, safari)
  const first = await openMicrophone()
  closeMicrophone(first)
  const [track] = page.opened
  assert.deepEqual([track.readyState, track.enabled], ["live", false], "kept, and silent while nothing uses it")

  const second = await openMicrophone()
  assert.equal(second, first)
  assert.equal(track.enabled, true, "heard again in the next call")
  closeMicrophone(second)
  closeMicrophone(await openMicrophone())
  assert.equal(page.asked, 1)
})

test("a call that ended muted is heard in the next one", async t => {
  tab(t, safari)
  const mic = await openMicrophone()
  for (const track of mic.getAudioTracks()) track.enabled = false
  closeMicrophone(mic)
  assert.equal((await openMicrophone()).getAudioTracks()[0].enabled, true)
})

test("the microphone is let go when the page is put away, and never kept while it is away", async t => {
  const page = tab(t, safari)
  closeMicrophone(await openMicrophone())
  page.hide()
  assert.equal(page.opened[0].readyState, "ended")

  // A call that ends in the background, such as one the phone cut off, leaves nothing open.
  page.show()
  const mic = await openMicrophone()
  page.hide()
  assert.equal(page.opened[1].readyState, "live", "a call that is still up keeps its microphone")
  closeMicrophone(mic)
  assert.equal(page.opened[1].readyState, "ended")
  assert.equal(page.asked, 2)
})

test("a browser that remembers the answer gets the microphone back at once", async t => {
  const page = tab(t, chrome)
  closeMicrophone(await openMicrophone())
  assert.equal(page.opened[0].readyState, "ended")
  closeMicrophone(await openMicrophone())
  assert.equal(page.asked, 2)
})

test("a microphone that stopped working is not handed to the next call", async t => {
  const page = tab(t, safari)
  // Unplugged while it was kept.
  closeMicrophone(await openMicrophone())
  page.opened[0].readyState = "ended"
  const replacement = await openMicrophone()
  assert.equal(page.asked, 2)

  // Taken by the phone, for a phone call say, while the call was up.
  page.opened[1].muted = true
  closeMicrophone(replacement)
  assert.equal(page.opened[1].readyState, "ended")
  closeMicrophone(await openMicrophone())

  // Taken while it was kept.
  page.opened[2].muted = true
  await openMicrophone()
  assert.deepEqual([page.opened[2].readyState, page.asked], ["ended", 4])
})

test("only one microphone is kept, so none is left open unseen", async t => {
  const page = tab(t, safari)
  // Starting a call drops a recording, so for a moment each holds a microphone of its own.
  const [recording, call] = [await openMicrophone(), await openMicrophone()]
  closeMicrophone(recording)
  closeMicrophone(call)
  assert.deepEqual(page.opened.map(track => track.readyState), ["live", "ended"])
})

test("when the browser ends the kept microphone for a newer one, the newer one is kept", async t => {
  const page = tab(t, safari)
  const [recording, call] = [await openMicrophone(), await openMicrophone()]
  closeMicrophone(recording)
  page.opened[0].muted = true
  closeMicrophone(call)
  assert.deepEqual(page.opened.map(track => track.readyState), ["ended", "live"])
  assert.equal(await openMicrophone(), call)
  assert.equal(page.asked, 2)
})

test("a browser with no microphone to give refuses, as it did before", async t => {
  tab(t, safari)
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { vendor: safari } })
  await assert.rejects(openMicrophone())
})
