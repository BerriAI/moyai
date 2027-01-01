import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"
import test, { type TestContext } from "node:test"

// Regression for a scroll that started on a menu's button. The menu library opens on pointer down, so a swipe between
// Board columns or down the session list that began on a card's or row's actions button opened that menu, stopped the
// scroll and left the page out of reach until the next tap.

/**
 * A page to render into, and the menu's parts. The menu library decides how it mounts its list when it loads, so the
 * page has to exist before it is imported: that is why these imports happen here and not at the top of the file.
 */
async function page(t: TestContext) {
  const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
    JSDOM: new (html: string, options: object) => { window: Window & typeof globalThis }
  }
  const { window } = new JSDOM("<div id='root'></div>", { pretendToBeVisual: true })
  const saved = new Map<string, PropertyDescriptor | undefined>()
  const share = (name: string, value: unknown) => {
    saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
  }
  // The library measures and watches its list, which jsdom does not lay out.
  class Observer { observe() {} unobserve() {} disconnect() {} }
  for (const name of ["document", "navigator", "HTMLElement", "Element", "Node", "MutationObserver", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "DOMRect", "CustomEvent", "Event"]) share(name, (window as unknown as Record<string, unknown>)[name])
  share("window", window)
  share("ResizeObserver", Observer)
  share("IS_REACT_ACT_ENVIRONMENT", true)
  window.Element.prototype.scrollIntoView = () => {}
  const { act, createElement } = await import("react")
  const { createRoot } = await import("react-dom/client")
  const { DropdownMenu } = await import("radix-ui")
  const { MenuTrigger } = await import("../src/components/MenuTrigger")
  const container = window.document.getElementById("root")!
  const root = createRoot(container)
  t.after(async () => {
    await act(async () => root.unmount())
    for (const [name, descriptor] of saved) descriptor ? Object.defineProperty(globalThis, name, descriptor) : delete (globalThis as Record<string, unknown>)[name]
    window.close()
  })
  const button = () => container.querySelector<HTMLButtonElement>("button")!
  // jsdom's pointer events carry the pointer type where it has them, and a mouse event is given one where it does not.
  const Pointer = (window as { PointerEvent?: typeof MouseEvent }).PointerEvent ?? window.MouseEvent
  /** Sends a pointer event to the button, or a key to whatever has focus, and lets the library's timers run. */
  const send = async (type: string, init: { pointerType?: string; ctrlKey?: boolean; key?: string }) => {
    await act(async () => {
      const event = init.key === undefined
        ? new Pointer(type, { bubbles: true, cancelable: true, button: 0, ...init } as MouseEventInit)
        : new window.KeyboardEvent(type, { bubbles: true, cancelable: true, key: init.key })
      if (init.pointerType && (event as PointerEvent).pointerType !== init.pointerType) Object.defineProperty(event, "pointerType", { value: init.pointerType })
      const target = init.key !== undefined && window.document.activeElement !== window.document.body ? window.document.activeElement! : button()
      target.dispatchEvent(event)
    })
    await act(() => new Promise<void>(resolve => setTimeout(resolve, 20)))
  }
  return { window, act, createElement, root, DropdownMenu, MenuTrigger, button, send }
}

test("a menu opens when a finger lifts, and on the press for a mouse and the keyboard", async t => {
  const { act, createElement, root, DropdownMenu, MenuTrigger, button, send } = await page(t)
  const clicks: string[] = []
  const mount = (key: string) => act(async () => root.render(createElement(DropdownMenu.Root, { key },
    createElement(MenuTrigger, { "aria-label": "Actions", onClick: () => clicks.push(key) }, "…"))))
  const open = () => button().getAttribute("aria-expanded") === "true"
  // A finger lands and the list scrolls: no tap follows, so nothing opens.
  await mount("scroll")
  await send("pointerdown", { pointerType: "touch" })
  await send("pointercancel", { pointerType: "touch" })
  assert.equal(open(), false, "a touch that becomes a scroll opens nothing")
  // The scroll is over. A click with no press of its own, as a script or assistive technology may send, opened nothing
  // before and must not be taken for the end of that touch.
  await send("click", {})
  assert.equal(open(), false, "a click with no press after a cancelled touch opens nothing")
  await send("keydown", { key: "Enter" })
  assert.equal(open(), true, "and Enter still opens it")
  // A tap opens it once the finger has lifted.
  await mount("tap")
  await send("pointerdown", { pointerType: "touch" })
  assert.equal(open(), false, "a finger that has only landed opens nothing")
  await send("click", { pointerType: "touch" })
  assert.equal(open(), true, "the tap opens the menu")
  assert.deepEqual(clicks, ["scroll", "tap"], "the button's own click handler still runs")
  await send("pointerdown", { pointerType: "touch" })
  assert.equal(open(), false, "a finger on an open menu's button closes it on the press, as before")
  await send("click", { pointerType: "touch" })
  assert.equal(open(), false, "and the tap that follows does not open it again")
  // A pen is a finger here: it scrolls too.
  await mount("pen")
  await send("pointerdown", { pointerType: "pen" })
  assert.equal(open(), false)
  await send("click", { pointerType: "pen" })
  assert.equal(open(), true)
  // A mouse keeps opening on the press, and the click that follows does not close it again.
  await mount("mouse")
  await send("pointerdown", { pointerType: "mouse" })
  assert.equal(open(), true, "a mouse opens the menu as its button goes down")
  await send("click", { pointerType: "mouse" })
  assert.equal(open(), true, "the click after a mouse press leaves it open")
  // The keyboard is untouched.
  for (const key of ["Enter", " ", "ArrowDown"]) {
    await mount(`key ${key}`)
    await act(async () => button().focus())
    await send("keydown", { key })
    assert.equal(open(), true, `${JSON.stringify(key)} opens the menu`)
  }
  // A control click is a right click on a Mac, which never opened a menu.
  await mount("control")
  await send("pointerdown", { pointerType: "mouse", ctrlKey: true })
  assert.equal(open(), false)
})

// The same with the menu's list mounted, since the list is what blocks the page and what closes on a press outside it.
test("a real menu stays shut through a scroll, opens on the tap, and gives the page back when it closes", async t => {
  const { window, act, createElement, root, DropdownMenu, MenuTrigger, button, send } = await page(t)
  const mount = (key: string, modal: boolean) => act(async () => root.render(createElement(DropdownMenu.Root, { key, modal },
    createElement(MenuTrigger, { "aria-label": "Actions" }, "…"),
    createElement(DropdownMenu.Portal, null, createElement(DropdownMenu.Content, null, createElement(DropdownMenu.Item, null, "Rename"))))))
  const list = () => window.document.querySelector("[role=menu]")
  // Assertions compare yes and no, never an element: printing a failed comparison of two nodes walks the whole page.
  const shown = () => Boolean(list())
  const blocked = () => window.document.body.style.pointerEvents === "none"
  for (const modal of [true, false]) {
    const kind = modal ? "modal" : "not modal"
    await mount(`${kind} scroll`, modal)
    await send("pointerdown", { pointerType: "touch" })
    await send("pointercancel", { pointerType: "touch" })
    assert.equal(shown(), false, `${kind}: a touch that becomes a scroll mounts no list`)
    assert.equal(blocked(), false, `${kind}: and leaves the page within reach`)
    await send("pointerdown", { pointerType: "touch" })
    await send("click", { pointerType: "touch" })
    assert.equal(shown(), true, `${kind}: the tap opens the list`)
    assert.equal(list()!.contains(window.document.activeElement), true, `${kind}: focus moves into it`)
    assert.equal(blocked(), modal, `${kind}: the page behind is blocked only for a modal menu`)
    if (modal) {
      await send("keydown", { key: "Escape" })
      assert.equal(shown(), false, "Escape closes it")
      assert.equal(window.document.activeElement === button(), true, "focus returns to the button")
    } else {
      // The button of a menu that is not modal can be tapped while the list is open. That tap closes the menu.
      await send("pointerdown", { pointerType: "touch" })
      await send("click", { pointerType: "touch" })
      assert.equal(shown(), false, "a tap on the button of an open menu closes it and does not open it again")
    }
    assert.equal(blocked(), false, `${kind}: closing gives the page back`)
  }
})

test("every dropdown menu uses the button that waits for a finger to lift", () => {
  const components = new URL("../src/components/", import.meta.url)
  const direct = readdirSync(components).filter(name => name.endsWith(".tsx") && name !== "MenuTrigger.tsx")
    .filter(name => readFileSync(new URL(name, components), "utf8").includes("DropdownMenu.Trigger"))
  // The composer's plus menu covers its own button, so it has its own way of opening on the finished tap.
  assert.deepEqual(direct, ["ComposerMenu.tsx"])
})
