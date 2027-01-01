// When Home invites someone to talk to Moyai out loud: only a person who has never started a call, only where a
// call can be started, and never again in a visit once they closed it or found Talk themselves. Every check reads
// the page through the invite's class names, so it holds however the invite is worded or laid out.
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import test, { after, type TestContext } from "node:test"
import React, { act } from "react"
import { createServer } from "./viteServer"
import type { Speech } from "../src/components/Speech"
import type { Talk } from "../src/components/Talk"

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string, options: { url: string }) => { window: Window & typeof globalThis }
}

const hiddenKey = "moyai-talk-invite-hidden"
const fresh: Speech = { talk: true, dictation: true, talkUsed: false }

// One Vite server loads the source for every test here. Each test gets a page of its own.
const server = createServer({ configFile: "src/vite.config.ts", server: { middlewareMode: true }, appType: "custom" })
after(async () => (await server).close())

/** A browser tab. `reload` loads the page again in the same visit, and `mount` shows Home in the page as loaded. */
async function tab(t: TestContext) {
  const { window } = new JSDOM("<body></body>", { url: "http://localhost/" })
  const cleanup: (() => unknown | Promise<unknown>)[] = [() => window.close()]
  t.after(async () => {
    for (const close of cleanup.reverse()) await close()
  })
  const globals = { window, document: window.document, Event: window.Event, Element: window.Element, HTMLElement: window.HTMLElement,
    Node: window.Node, sessionStorage: window.sessionStorage, IS_REACT_ACT_ENVIRONMENT: true }
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    cleanup.push(() => previous ? Object.defineProperty(globalThis, key, previous) : Reflect.deleteProperty(globalThis, key))
  }
  const { createRoot } = await import("react-dom/client")
  const start = t.mock.fn()
  /** The call as the page sees it. Nothing but `on`, `up` and `start` matters to the invite. A call is live from the tap, and `up` once its line is open. */
  const talk = (phase: Talk["phase"] = "off", up = phase !== "off" && phase !== "connecting") => ({ on: phase !== "off", phase, up, start, end() {}, mute() {} }) as unknown as Talk
  const mounted: (() => Promise<void>)[] = []
  cleanup.push(async () => { for (const unmount of mounted) await unmount() })
  // What the page remembers outside the browser's storage lives in the module, so a reload is a new copy of it.
  let page: typeof import("../src/components/TalkInvite")
  const reload = async () => {
    for (const unmount of mounted.splice(0)) await unmount()
    const vite = await server
    vite.moduleGraph.invalidateAll()
    page = await vite.ssrLoadModule("/components/TalkInvite.tsx") as typeof page
  }
  await reload()
  // With nothing given, Home as a new person finds it. A call given as undefined is a page that cannot be spoken with.
  const mount = async (...given: [call?: Talk, speech?: Speech]) => {
    const [call, speech = fresh] = given.length ? given : [talk()]
    const { useTalkInvite } = page
    function Home({ talk, speech, accountId }: { talk?: Talk; speech: Speech; accountId?: string }) {
      return React.createElement("main", null, useTalkInvite(talk, speech, accountId))
    }
    const container = window.document.body.appendChild(window.document.createElement("div"))
    const root = createRoot(container)
    let up = true
    const unmount = async () => {
      if (up) await act(() => root.unmount())
      up = false
      container.remove()
    }
    mounted.push(unmount)
    const render = (call: Talk | undefined, speech: Speech = fresh, accountId?: string) =>
      act(() => root.render(React.createElement(Home, { talk: call, speech, accountId })))
    await render(call, speech)
    const invite = () => container.querySelector(".talk-invite")
    // A yes or no, so a failure says which was expected without printing the page.
    const shown = () => Boolean(invite())
    const click = (name: "start" | "close") => act(async () => {
      container.querySelector<HTMLButtonElement>(`.talk-invite-${name}`)!.click()
    })
    return { render, invite, shown, click, unmount }
  }
  return { window, mount, reload, talk, start }
}

test("someone who has never talked to Moyai is invited to, with a way to start and a way to close it", async t => {
  const { mount } = await tab(t)
  const { invite, shown } = await mount()
  assert.equal(shown(), true)
  assert.equal(invite()!.querySelectorAll("button.talk-invite-start").length, 1)
  assert.equal(invite()!.querySelectorAll("button.talk-invite-close").length, 1)
  // Each is named for a screen reader, whatever the wording turns out to be.
  for (const button of invite()!.querySelectorAll("button")) assert.ok((button.getAttribute("aria-label") ?? button.textContent ?? "").trim())
})

test("nothing is shown until the server has said this person never started a call", async t => {
  const { mount, talk, window } = await tab(t)
  const { render, shown } = await mount(talk(), {})
  assert.equal(shown(), false)
  await render(talk(), { talk: true, dictation: true })
  assert.equal(shown(), false)
  await render(talk(), { talk: true, dictation: true, talkUsed: undefined })
  assert.equal(shown(), false)
  // The answer arrives, and only then does the invite.
  await render(talk(), fresh)
  assert.equal(shown(), true)
  // Waiting for the answer is not closing it.
  assert.equal(window.sessionStorage.getItem(hiddenKey), null)
})

test("someone who has talked before is not invited", async t => {
  const { mount, talk } = await tab(t)
  const { render, shown } = await mount(talk(), { talk: true, dictation: true, talkUsed: true })
  assert.equal(shown(), false)
  // A later check that finds their first call takes the invite away.
  await render(talk(), fresh)
  assert.equal(shown(), true)
  await render(talk(), { ...fresh, talkUsed: true })
  assert.equal(shown(), false)
})

test("nobody is invited to a call their gateway cannot serve", async t => {
  const { mount, talk } = await tab(t)
  const { render, shown } = await mount(talk(), { talk: false, dictation: true, talkUsed: false })
  assert.equal(shown(), false)
  await render(talk(), { dictation: true, talkUsed: false })
  assert.equal(shown(), false)
})

test("nobody is invited where a call cannot be started", async t => {
  const { mount, talk, window } = await tab(t)
  const { render, shown } = await mount(undefined, fresh)
  assert.equal(shown(), false)
  // That page not offering Talk says nothing about Home, which still invites them.
  assert.equal(window.sessionStorage.getItem(hiddenKey), null)
  await render(talk(), fresh)
  assert.equal(shown(), true)
})

test("the invite's button starts a call", async t => {
  const { mount, start } = await tab(t)
  const { click } = await mount()
  await click("start")
  assert.equal(start.mock.callCount(), 1)
})

test("the invite is gone during a call and does not come back when the call ends", async t => {
  const { mount, reload, talk, window } = await tab(t)
  const { render, shown } = await mount()
  await render(talk("connecting"))
  assert.equal(shown(), false)
  await render(talk("listening"))
  assert.equal(shown(), false)
  assert.equal(window.sessionStorage.getItem(hiddenKey), "1")
  // The server may not have been asked again yet, so it still says they never talked.
  await render(talk())
  assert.equal(shown(), false)
  // Nor on coming back to Home, nor after a reload.
  assert.equal((await mount()).shown(), false)
  await reload()
  assert.equal((await mount()).shown(), false)
})

test("the invite comes back when a call fails to start", async t => {
  const { mount, reload, talk, start, window } = await tab(t)
  const { render, shown, click } = await mount()
  await click("start")
  // The call looks live from the tap, before its line is open.
  await render(talk("listening", false))
  assert.equal(shown(), false)
  await render(talk("connecting"))
  assert.equal(shown(), false)
  // No microphone, no network, a gateway that refused: the call never came up.
  await render(talk())
  assert.equal(shown(), true)
  assert.equal(window.sessionStorage.getItem(hiddenKey), null)
  await click("start")
  assert.equal(start.mock.callCount(), 2)
  assert.equal((await mount()).shown(), true)
  await reload()
  assert.equal((await mount()).shown(), true)
})

test("a page that loads with a call already up never shows the invite", async t => {
  const { mount, talk } = await tab(t)
  const { render, shown } = await mount(talk("speaking"))
  assert.equal(shown(), false)
  await render(talk())
  assert.equal(shown(), false)
})

test("a call made somewhere Talk is offered but the invite is not still counts as finding it", async t => {
  const { mount, talk } = await tab(t)
  // A gateway whose voice model went away mid-call: speech says no, and the call is still up.
  const { render, shown } = await mount(talk("listening"), { talk: false, talkUsed: false })
  await render(talk(), fresh)
  assert.equal(shown(), false)
})

test("closing the invite keeps it closed for the visit, through a reload", async t => {
  const { mount, reload, talk, start, window } = await tab(t)
  const first = await mount()
  await first.click("close")
  assert.equal(first.shown(), false)
  assert.equal(start.mock.callCount(), 0)
  assert.equal(window.sessionStorage.getItem(hiddenKey), "1")
  // Opening a session and coming back to Home does not reopen it.
  await first.render(undefined)
  await first.render(talk())
  assert.equal(first.shown(), false)
  await first.unmount()
  assert.equal((await mount()).shown(), false)
  await reload()
  assert.equal((await mount()).shown(), false)
})

test("a new visit invites again someone who closed it but still has never talked", async t => {
  const { mount, reload, window } = await tab(t)
  await (await mount()).click("close")
  // A new tab or window starts with nothing kept from the last one.
  window.sessionStorage.clear()
  await reload()
  assert.equal((await mount()).shown(), true)
})

test("a new visit after a real call shows no invite, because the server remembers", async t => {
  const { mount, reload, talk, window } = await tab(t)
  await (await mount()).render(talk("listening"))
  window.sessionStorage.clear()
  await reload()
  assert.equal((await mount(talk(), { ...fresh, talkUsed: true })).shown(), false)
})

test("a browser that keeps nothing for the visit still shows the invite, and keeps it closed until the page is loaded again", async t => {
  const { mount, reload, talk } = await tab(t)
  const refuse = () => { throw new Error("The operation is insecure.") }
  for (const storage of [{ get: refuse }, { value: { getItem: refuse, setItem: refuse } }]) {
    Object.defineProperty(globalThis, "sessionStorage", { configurable: true, ...storage })
    await reload()
    const closed = await mount()
    assert.equal(closed.shown(), true)
    await closed.click("close")
    assert.equal(closed.shown(), false)
    // Home shown again in the same page, as after opening a session and coming back.
    await closed.unmount()
    assert.equal((await mount()).shown(), false)
    // Only the browser could have kept it through a reload.
    await reload()
    const called = await mount()
    assert.equal(called.shown(), true)
    await called.render(talk("listening"))
    await called.render(talk())
    assert.equal(called.shown(), false)
    assert.equal((await mount()).shown(), false)
  }
})

test("what one person closed is still offered to the next person who signs in on the same tab", async t => {
  const { mount, reload, talk, window } = await tab(t)
  const home = await mount()
  await home.render(talk(), fresh, "ada")
  await home.click("close")
  assert.equal(home.shown(), false)
  assert.equal(window.sessionStorage.getItem(`${hiddenKey}:ada`), "1")
  // Ada signs out and Sam signs in without the page loading again.
  await home.render(talk(), fresh, "sam")
  assert.equal(home.shown(), true)
  await home.render(talk(), fresh, "ada")
  assert.equal(home.shown(), false)
  // The same holds after a reload, when only the browser's storage remembers.
  await reload()
  const again = await mount()
  await again.render(talk(), fresh, "ada")
  assert.equal(again.shown(), false)
  await again.render(talk(), fresh, "sam")
  assert.equal(again.shown(), true)
})
