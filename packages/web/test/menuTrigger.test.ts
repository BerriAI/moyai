import assert from "node:assert/strict"
import { createRequire } from "node:module"
import test from "node:test"

// The menu's button with its list mounted, since the list is what blocks the page and what closes on a press outside
// it. The menu library decides how it mounts when it loads, so the page has to exist before it is imported: that is
// why this case has a file of its own and imports inside the test.
test("a real menu stays shut through a scroll, opens on the tap, and gives the page back when it closes", async () => {
  const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
    JSDOM: new (html: string, options: object) => { window: Window & typeof globalThis }
  }
  const dom = new JSDOM("<div id='root'></div>", { pretendToBeVisual: true })
  const saved = new Map<string, PropertyDescriptor | undefined>()
  const reactGlobals = globalThis as Record<string, unknown>
  const share = (name: string, value: unknown) => {
    saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
  }
  // The menu library measures and watches its list, which jsdom does not lay out.
  class Observer { observe() {} unobserve() {} disconnect() {} }
  for (const name of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "MutationObserver", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "DOMRect", "CustomEvent", "Event"]) share(name, (dom.window as unknown as Record<string, unknown>)[name])
  share("ResizeObserver", Observer)
  share("IS_REACT_ACT_ENVIRONMENT", true)
  dom.window.Element.prototype.scrollIntoView = () => {}
  const { act, createElement } = await import("react")
  const { createRoot } = await import("react-dom/client")
  const { DropdownMenu } = await import("radix-ui")
  const { MenuTrigger } = await import("../src/components/MenuTrigger")
  const container = dom.window.document.getElementById("root")!
  const root = createRoot(container)
  const settle = () => act(() => new Promise(resolve => setTimeout(resolve, 20)))
  const mount = async (key: string, modal: boolean) => {
    await act(async () => root.render(createElement(DropdownMenu.Root, { key, modal },
      createElement(MenuTrigger, { "aria-label": "Actions" }, "…"),
      createElement(DropdownMenu.Portal, null, createElement(DropdownMenu.Content, null, createElement(DropdownMenu.Item, null, "Rename"))))))
    await settle()
  }
  const button = () => container.querySelector<HTMLButtonElement>("button")!
  const list = () => dom.window.document.querySelector("[role=menu]")
  // Assertions compare yes and no, never an element: printing a failed comparison of two nodes walks the whole page.
  const shown = () => Boolean(list())
  const Pointer = (dom.window as { PointerEvent?: typeof MouseEvent }).PointerEvent ?? dom.window.MouseEvent
  const send = async (type: string, pointerType?: string, key?: string) => {
    await act(async () => {
      const event = key ? new dom.window.KeyboardEvent(type, { bubbles: true, cancelable: true, key })
        : new Pointer(type, { bubbles: true, cancelable: true, button: 0, pointerType } as MouseEventInit)
      if (pointerType && (event as PointerEvent).pointerType !== pointerType) Object.defineProperty(event, "pointerType", { value: pointerType })
      ;(key && list() ? dom.window.document.activeElement ?? button() : button()).dispatchEvent(event)
    })
    await settle()
  }
  try {
    for (const modal of [true, false]) {
      const kind = modal ? "modal" : "not modal"
      await mount(`${kind} scroll`, modal)
      await send("pointerdown", "touch")
      await send("pointercancel", "touch")
      assert.equal(shown(), false, `${kind}: a touch that becomes a scroll mounts no list`)
      assert.notEqual(dom.window.document.body.style.pointerEvents, "none", `${kind}: and leaves the page within reach`)
      await send("pointerdown", "touch")
      await send("click", "touch")
      assert.equal(shown(), true, `${kind}: the tap opens the list`)
      assert.equal(list()!.contains(dom.window.document.activeElement), true, `${kind}: focus moves into it`)
      assert.equal(dom.window.document.body.style.pointerEvents, modal ? "none" : "", `${kind}: the page behind is blocked only for a modal menu`)
      if (modal) {
        await send("keydown", undefined, "Escape")
        assert.equal(shown(), false, "Escape closes it")
        assert.equal(dom.window.document.activeElement === button(), true, "focus returns to the button")
      } else {
        // The button of a menu that is not modal can be tapped while the list is open. That tap closes the menu.
        await send("pointerdown", "touch")
        await send("click", "touch")
        assert.equal(shown(), false, "a tap on the button of an open menu closes it and does not open it again")
      }
      assert.notEqual(dom.window.document.body.style.pointerEvents, "none", `${kind}: closing gives the page back`)
    }
  } finally {
    await act(async () => root.unmount())
    for (const [name, descriptor] of saved) descriptor ? Object.defineProperty(globalThis, name, descriptor) : delete reactGlobals[name]
    dom.window.close()
  }
})
