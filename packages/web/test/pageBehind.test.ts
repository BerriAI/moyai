import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"
import test, { type TestContext } from "node:test"

// Regression for menus and dialogs opening slowly over a long conversation, most of all in Safari. A modal layer turns
// pointer events off on body, every element inherits that, and the whole page was restyled on open and again on close.

/**
 * A page to render into, and the layer parts. The menu library decides how it mounts when it loads, so the page has
 * to exist before it is imported: that is why these imports happen here and not at the top of the file.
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
  for (const name of ["document", "navigator", "HTMLElement", "Element", "Node", "MutationObserver", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "DOMRect", "CustomEvent", "Event", "NodeFilter", "HTMLInputElement"]) share(name, (window as unknown as Record<string, unknown>)[name])
  share("window", window)
  share("ResizeObserver", Observer)
  share("IS_REACT_ACT_ENVIRONMENT", true)
  window.Element.prototype.scrollIntoView = () => {}
  const { act, createElement, useState } = await import("react")
  const { createRoot } = await import("react-dom/client")
  const { Dialog, DropdownMenu } = await import("radix-ui")
  const { PageBehind } = await import("../src/components/PageBehind")
  const root = window.document.getElementById("root")!
  const app = createRoot(root)
  t.after(async () => {
    await act(async () => app.unmount())
    for (const [name, descriptor] of saved) descriptor ? Object.defineProperty(globalThis, name, descriptor) : delete (globalThis as Record<string, unknown>)[name]
    window.close()
  })
  const settle = () => act(() => new Promise<void>(resolve => setTimeout(resolve, 20)))
  const render = async (node: React.ReactNode) => { await act(async () => app.render(node)); await settle() }
  // Every time the page is unmarked, what body's pointer events were at that moment.
  const bodyWhenUnmarked: string[] = []
  const remove = root.classList.remove.bind(root.classList)
  root.classList.remove = (...names: string[]) => { bodyWhenUnmarked.push(window.document.body.style.pointerEvents); remove(...names) }
  return { window, root, act, createElement, useState, render, settle, Dialog, DropdownMenu, PageBehind, bodyWhenUnmarked }
}

test("the page keeps its pointer events behind a modal menu or dialog, and a sheet over it takes the press that closes a menu", async t => {
  const { window, root, act, createElement, useState, render, settle, Dialog, DropdownMenu, PageBehind, bodyWhenUnmarked } = await page(t)
  const { document } = window
  // The menu holds its own state, as in the app, so a press that closes it renders nothing from outside.
  let show!: (open: boolean) => void
  function Menu() {
    const [open, setOpen] = useState(false)
    show = setOpen
    return createElement(DropdownMenu.Root, { open, onOpenChange: setOpen },
      createElement(DropdownMenu.Trigger, null, "Actions"),
      createElement(DropdownMenu.Portal, null, createElement(DropdownMenu.Content, null,
        createElement(DropdownMenu.Item, null, "Rename"), createElement(PageBehind, { scrim: true }))))
  }
  await render(createElement(Menu))
  assert.equal(root.classList.contains("behind-modal"), false)
  assert.equal(Boolean(document.querySelector(".page-scrim")), false)

  await act(async () => show(true))
  await settle()
  assert.equal(document.body.style.pointerEvents, "none", "the menu is modal: body's pointer events are off")
  assert.equal(root.classList.contains("behind-modal"), true, "the page is marked to keep its own")
  assert.equal(root.getAttribute("aria-hidden"), "true", "and is still hidden from assistive technology")
  const scrim = document.querySelector(".page-scrim")
  assert.equal(scrim?.parentElement === document.body, true, "the sheet sits on body, outside the menu")
  assert.equal(Boolean(document.querySelector("[role=menu]")?.contains(scrim)), false)
  assert.equal(scrim?.getAttribute("aria-hidden"), "true")

  // A press on the sheet is a press outside the menu, which closes it.
  await act(async () => { scrim!.dispatchEvent(new window.MouseEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 })) })
  await settle()
  assert.equal(Boolean(document.querySelector("[role=menu]")), false, "the press closed the menu")
  assert.equal(Boolean(document.querySelector(".page-scrim")), false, "the sheet went with it")
  assert.equal(root.classList.contains("behind-modal"), false)
  // The mark must outlast body's change on the way out, or the whole page would be restyled once more.
  assert.deepEqual(bodyWhenUnmarked, [""])
  assert.equal(document.body.style.pointerEvents, "")

  // Two layers, as when a menu opens inside a dialog: the page stays marked until the last has closed.
  bodyWhenUnmarked.length = 0
  const layers = (dialog: boolean, menu: boolean) => createElement(Dialog.Root, { open: dialog },
    createElement(Dialog.Portal, null,
      createElement(Dialog.Overlay, null),
      createElement(Dialog.Content, { "aria-describedby": undefined },
        createElement(Dialog.Title, null, "Rename session"),
        createElement(PageBehind, null),
        createElement(DropdownMenu.Root, { open: menu },
          createElement(DropdownMenu.Trigger, null, "Who can use it"),
          createElement(DropdownMenu.Portal, null, createElement(DropdownMenu.Content, null,
            createElement(DropdownMenu.Item, null, "Only me"), createElement(PageBehind, { scrim: true })))))))
  await render(layers(true, false))
  assert.equal(root.classList.contains("behind-modal"), true, "a dialog marks the page")
  assert.equal(Boolean(window.document.querySelector(".page-scrim")), false, "and brings no sheet: it has its overlay")
  await render(layers(true, true))
  assert.equal(Boolean(window.document.querySelector(".page-scrim")), true)
  await render(layers(true, false))
  assert.equal(root.classList.contains("behind-modal"), true, "closing the menu leaves the page marked for the dialog")
  assert.equal(Boolean(window.document.querySelector(".page-scrim")), false)
  assert.deepEqual(bodyWhenUnmarked, [])
  await render(layers(false, false))
  assert.equal(root.classList.contains("behind-modal"), false)
  assert.deepEqual(bodyWhenUnmarked, [""])
})

test("every modal layer in the app marks the page, and the stylesheet keeps the marked page and the sheet in reach", () => {
  const components = new URL("../src/components/", import.meta.url)
  const read = (name: string) => readFileSync(new URL(name, components), "utf8")
  // Each menu is checked on its own, so one without a sheet cannot hide behind another in the same file.
  const menus = readdirSync(components).filter(name => name.endsWith(".tsx")).flatMap(name =>
    [...read(name).matchAll(/<DropdownMenu\.Root\b([^]*?)<\/DropdownMenu\.Root>/g)].map(([, menu], index) => ({
      menu: `${name} menu ${index + 1}`,
      // A menu opened with modal={false} leaves body alone, so it needs no mark. The setting sits on the root's own tag.
      modal: !menu.slice(0, menu.indexOf("<DropdownMenu.")).includes("modal={false}"),
      sheet: /<PageBehind scrim \/>\s*<\/DropdownMenu\.Content>/.test(menu),
    })))
  assert.ok(menus.filter(({ modal }) => modal).length >= 10, "finds the app's modal menus")
  assert.deepEqual(menus.filter(({ modal, sheet }) => modal !== sheet), [], "each modal menu list ends with its sheet, and a menu that is not modal has none")
  for (const name of ["ManagementUI.tsx", "Sidebar.tsx"]) assert.match(read(name), /<Dialog\.Content[^]*?<PageBehind \/>/, `the dialog in ${name} marks the page`)
  const css = read("management.css")
  assert.match(css, /^#root\.behind-modal \{ pointer-events: auto; \}$/m)
  assert.match(css, /^\.page-scrim \{[^}]*position: fixed; inset: 0;[^}]*pointer-events: auto;[^}]*\}$/m)
  const above = Number(/^\.page-scrim \{[^}]*z-index: (\d+)/m.exec(css)?.[1]), menu = Number(/^\.menu, \.prompt-menu \{ z-index: (\d+)/m.exec(css)?.[1]), dialog = Number(/^\.management-dialog \{[^}]*z-index: (\d+)/m.exec(css)?.[1])
  assert.ok(dialog < above && above < menu, "the sheet lies over a dialog and under the menu")
})
