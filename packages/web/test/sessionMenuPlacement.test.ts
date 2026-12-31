import assert from "node:assert/strict"
import { createRequire } from "node:module"
import test from "node:test"
import { SessionSchema } from "@moyai/shared"

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string, options: { url: string; pretendToBeVisual: boolean }) => { window: Window & typeof globalThis }
}
const { window } = new JSDOM("<div id='root'></div>", { url: "https://moyai.example.com/", pretendToBeVisual: true })
class ResizeObserver { observe() {} unobserve() {} disconnect() {} }
const globals = {
  window, document: window.document, location: window.location, navigator: { userAgent: "" }, ResizeObserver,
  HTMLElement: window.HTMLElement, Element: window.Element, Node: window.Node, NodeFilter: window.NodeFilter,
  CustomEvent: window.CustomEvent, MutationObserver: window.MutationObserver, DocumentFragment: window.DocumentFragment,
  getComputedStyle: window.getComputedStyle.bind(window), requestAnimationFrame: window.requestAnimationFrame.bind(window),
  cancelAnimationFrame: window.cancelAnimationFrame.bind(window), IS_REACT_ACT_ENVIRONMENT: true,
}
for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
// jsdom lays nothing out, so the window and the menu get the sizes a browser would report.
const menuWidth = 200
for (const [side, size] of [["clientWidth", window.innerWidth], ["clientHeight", window.innerHeight]] as const) {
  Object.defineProperty(document.documentElement, side, { value: size })
}
Object.defineProperty(window.HTMLElement.prototype, "offsetWidth", {
  get(this: HTMLElement) { return this.getAttribute("role") === "menu" ? menuWidth : 0 },
})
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

/** Opens the row's menu with its button ending `right` pixels into the window, and returns the side the menu took. */
async function sideWithButtonAt(right: number) {
  const root = createRoot(document.getElementById("root")!)
  try {
    await act(async () => root.render(createElement(SessionHistory, {
      rows: historyRows([session], new Set()), selected: null, onOpen() {}, onDelete() {}, onTogglePin() {}, onAcknowledge() {}, onAction() {},
    })))
    const button = document.querySelector<HTMLElement>("[aria-label='Actions for Fix billing']")!
    const box = { x: right - 30, y: 100, width: 30, height: 30, left: right - 30, right, top: 100, bottom: 130 }
    button.getBoundingClientRect = () => ({ ...box, toJSON: () => box })
    await act(async () => { button.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })) })
    return document.querySelector("[role=menu]")?.getAttribute("data-side")
  } finally { await act(async () => root.unmount()) }
}

test("a row's menu opens beside the row where it fits, and below its button where it would run off the window", async () => {
  assert.equal(window.innerWidth, 1024)
  assert.equal(await sideWithButtonAt(300), "right")
  // 900 + 200 passes the window's edge. Left alone, the menu would flip to the row's left, over the list.
  assert.equal(await sideWithButtonAt(900), "bottom")
  assert.equal(await sideWithButtonAt(300), "right")
})
