import assert from "node:assert/strict"
import { createRequire } from "node:module"
import test from "node:test"
import { SessionSchema, type Session } from "@moyai/shared"

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string, options: { url: string; pretendToBeVisual: boolean }) => { window: Window & typeof globalThis }
}
const { window } = new JSDOM("<div id='root'></div>", { url: "https://moyai.example.com/board", pretendToBeVisual: true })
let copied: string[] = []
let denied = false
const clipboard = { writeText: async (text: string) => { if (denied) throw new Error("denied"); copied.push(text) } }
class ResizeObserver { observe() {} unobserve() {} disconnect() {} }
const globals = {
  window, document: window.document, location: window.location, navigator: { clipboard, userAgent: "" }, ResizeObserver,
  HTMLElement: window.HTMLElement, Element: window.Element, Node: window.Node, NodeFilter: window.NodeFilter,
  CustomEvent: window.CustomEvent, MutationObserver: window.MutationObserver, DocumentFragment: window.DocumentFragment,
  getComputedStyle: window.getComputedStyle.bind(window), requestAnimationFrame: window.requestAnimationFrame.bind(window),
  cancelAnimationFrame: window.cancelAnimationFrame.bind(window), IS_REACT_ACT_ENVIRONMENT: true,
}
for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
// Radix checks for a document when it is imported, so these load after the globals above.
const { act, createElement } = await import("react")
const { createRoot } = await import("react-dom/client")
const { historyRows, SessionHistory } = await import("../src/components/SessionHistory")

test.after(() => window.close())

const at = "2026-11-22T12:00:00Z"
const session = SessionSchema.parse({
  id: "mine", title: "Fix billing", userId: "person", modelId: "test", harnessId: "test", blueprintId: "test",
  createdAt: at, updatedAt: at, lastActiveAt: at,
})

/** Right-clicks a session's row for its menu, lists its items and chooses the first one. */
async function chooseFirst(target: Session) {
  copied = []
  const root = createRoot(document.getElementById("root")!)
  const items = () => [...document.querySelectorAll<HTMLElement>("[role=menuitem]")]
  try {
    await act(async () => root.render(createElement(SessionHistory, {
      rows: historyRows([target], new Set()), selected: null, onOpen() {}, onDelete() {}, onTogglePin() {}, onAcknowledge() {}, onAction() {},
    })))
    await act(async () => {
      document.querySelector(".sidebar-session-link")!
        .dispatchEvent(new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 60 }))
    })
    const labels = items().map(item => item.textContent)
    await act(async () => items()[0].click())
    return { labels, result: items()[0]?.textContent }
  } finally { await act(async () => root.unmount()) }
}

test("a session's menu copies its full link and stays open to say so", async () => {
  const { labels, result } = await chooseFirst(session)
  assert.deepEqual(labels.slice(0, 3), ["Copy link", "Rename session", "Move to project"])
  assert.deepEqual(copied, ["https://moyai.example.com/sessions/mine"])
  assert.equal(result, "Link copied")
})

test("a wide screen opens the menu where the row was right-clicked, with no three-dot button", async () => {
  const root = createRoot(document.getElementById("root")!)
  try {
    await act(async () => root.render(createElement(SessionHistory, {
      rows: historyRows([session], new Set()), selected: null, onOpen() {}, onDelete() {}, onTogglePin() {}, onAcknowledge() {}, onAction() {},
    })))
    assert.equal(document.querySelector(".session-actions"), null)
    assert.equal(document.querySelector("[role=menu]"), null)
    const event = new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 60 })
    await act(async () => { document.querySelector(".sidebar-session-link")!.dispatchEvent(event) })
    // The browser's own menu is replaced, and ours is named for the session since it has no button to name it.
    assert.equal(event.defaultPrevented, true)
    assert.equal(document.querySelector("[role=menu]")!.getAttribute("aria-label"), "Actions for Fix billing")
    const anchor = document.querySelector<HTMLElement>(".session-menu-anchor")!
    assert.deepEqual([anchor.style.left, anchor.style.top], ["40px", "60px"])
  } finally { await act(async () => root.unmount()) }
})

test("a refused clipboard is reported instead of claiming the link was copied", async () => {
  denied = true
  try { assert.equal((await chooseFirst(session)).result, "Couldn’t copy link") } finally { denied = false }
})

test("a teammate's session offers its link and no owner actions", async () => {
  assert.deepEqual((await chooseFirst({ ...session, sharedBy: "Olivia Owner" })).labels, ["Copy link"])
})
