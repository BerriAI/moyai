import assert from "node:assert/strict"
import test from "node:test"

const storageKey = "moyai-sidebar-scroll"

/** A tab's storage and a fresh copy of the module, which is what a page reload gives. */
function browser(stored = new Map<string, string>(), options = { fail: false }) {
  const globals = globalThis as Record<string, unknown>
  globals.sessionStorage = {
    getItem(key: string) {
      if (options.fail) throw new Error("storage is blocked")
      return stored.get(key) ?? null
    },
    setItem(key: string, value: string) {
      if (options.fail) throw new Error("quota exceeded")
      stored.set(key, value)
    },
  }
  return {
    stored, options,
    load: () => import(`../src/sidebarScrollState?reload=${Math.random()}`) as Promise<typeof import("../src/sidebarScrollState")>,
    restore() { delete globals.sessionStorage },
  }
}

/** The browser's observers of changing rows, so a test can grow a list the way arriving sessions do. */
const observers = new Set<{ target: unknown; changed(): void }>()
function observing() {
  const globals = globalThis as Record<string, unknown>
  globals.MutationObserver = class {
    private entry: { target: unknown; changed(): void } | undefined
    constructor(private changed: () => void) {}
    observe(target: unknown) { this.entry = { target, changed: this.changed }; observers.add(this.entry) }
    disconnect() { if (this.entry) observers.delete(this.entry) }
  }
  return () => { delete globals.MutationObserver; observers.clear() }
}

/** A scrolling list `height` tall past its own box. It cannot scroll further than that, as in a browser. */
function list(height: number) {
  const listeners = new Map<string, Set<() => void>>()
  const fire = (type: string) => listeners.get(type)?.forEach(listener => listener())
  let top = 0
  const node = {
    get scrollTop() { return top },
    set scrollTop(value: number) { top = Math.max(0, Math.min(value, height)) },
    /** Rows arrive or leave, which the browser tells whoever observes the list. */
    resize(next: number) { height = next; top = Math.min(top, height); observers.forEach(observer => observer.target === node && observer.changed()) },
    addEventListener(type: string, listener: () => void) { listeners.set(type, (listeners.get(type) ?? new Set()).add(listener)) },
    removeEventListener(type: string, listener: () => void) { listeners.get(type)?.delete(listener) },
    listening: () => [...listeners.values()].reduce((count, set) => count + set.size, 0),
    /** The user scrolls the list to `value`. */
    scrollTo(value: number) { fire("pointerdown"); fire("touchstart"); fire("touchmove"); node.scrollTop = value; fire("scroll") },
    /** The browser reports a scroll the user did not make. */
    scrolled: () => fire("scroll"),
    /** The user puts a finger on the list, as a tap does: both events arrive. */
    touch: () => { fire("pointerdown"); fire("touchstart") },
    /** The user drags the list by its scrollbar, which sends no touch or wheel. */
    dragTo(value: number) { node.scrollTop = value; fire("scroll") },
  }
  return node as unknown as HTMLElement & Pick<typeof node, "listening" | "scrolled" | "touch" | "resize" | "dragTo"> & { scrollTo(value: number): void }
}

test("a list that was closed comes back where it was left, and a list never scrolled starts at the top", async () => {
  const page = browser()
  try {
    const { rememberSidebarScroll } = await page.load()
    const open = list(2000)
    const close = rememberSidebarScroll(open, "menu")
    assert.equal(open.scrollTop, 0)
    open.scrollTo(640)
    close()
    assert.equal(open.listening(), 0)

    const reopened = list(2000)
    rememberSidebarScroll(reopened, "menu")()
    assert.equal(reopened.scrollTop, 640)
    const other = list(2000)
    rememberSidebarScroll(other, "sessions")()
    assert.equal(other.scrollTop, 0)
  } finally { page.restore() }
})

test("a list closed before its last scroll was reported keeps that scroll", async () => {
  const page = browser()
  try {
    const { rememberSidebarScroll, sidebarScroll } = await page.load()
    const open = list(2000)
    const close = rememberSidebarScroll(open, "menu")
    open.scrollTo(300)
    // The tap that closes the menu arrives before the scroll event does.
    open.scrollTop = 700
    open.touch()
    close()
    assert.equal(sidebarScroll("menu"), 700)
  } finally { page.restore() }
})

test("the place survives a reload", async () => {
  const page = browser()
  try {
    const first = await page.load()
    const open = list(2000)
    const close = first.rememberSidebarScroll(open, "menu")
    open.scrollTo(900)
    close()
    assert.deepEqual(JSON.parse(page.stored.get(storageKey)!), { menu: 900 })

    const reloaded = await page.load()
    const reopened = list(2000)
    reloaded.rememberSidebarScroll(reopened, "menu")
    assert.equal(reopened.scrollTop, 900)
  } finally { page.restore() }
})

test("scrolling back to the top is remembered as the top", async () => {
  const page = browser()
  try {
    const { rememberSidebarScroll, sidebarScroll } = await page.load()
    const open = list(2000)
    const close = rememberSidebarScroll(open, "menu")
    open.scrollTo(300)
    open.scrollTo(0)
    close()
    assert.equal(sidebarScroll("menu"), 0)
    assert.deepEqual(JSON.parse(page.stored.get(storageKey)!), {})
  } finally { page.restore() }
})

test("a list whose rows have not arrived yet keeps the place it is heading for", async () => {
  const page = browser()
  try {
    const { rememberSidebarScroll, setSidebarScroll, sidebarScroll } = await page.load()
    setSidebarScroll("menu", 800)
    // After a reload the list is still empty, so it cannot scroll down yet.
    const empty = list(0)
    const close = rememberSidebarScroll(empty, "menu")
    assert.equal(empty.scrollTop, 0)
    empty.scrolled()
    close()
    assert.equal(sidebarScroll("menu"), 800)

    // Once the user scrolls the short list themselves, that is the place to keep.
    const short = list(200)
    const closeShort = rememberSidebarScroll(short, "menu")
    short.scrollTo(120)
    closeShort()
    assert.equal(sidebarScroll("menu"), 120)
  } finally { page.restore() }
})

test("a place further down is reached as the rows arrive, and a tap on the way does not give it up", async () => {
  const page = browser()
  const stop = observing()
  try {
    const { rememberSidebarScroll, setSidebarScroll, sidebarScroll } = await page.load()
    setSidebarScroll("menu", 800)
    const open = list(0)
    const close = rememberSidebarScroll(open, "menu")
    open.resize(500)
    assert.equal(open.scrollTop, 500)
    open.scrolled()
    // A tap on a control in the list, such as Show all, is not the user scrolling away.
    open.touch()
    assert.equal(sidebarScroll("menu"), 800)
    open.resize(2000)
    assert.equal(open.scrollTop, 800)
    assert.equal(observers.size, 0)
    // Once there, the list is followed again.
    open.scrollTo(900)
    close()
    assert.equal(sidebarScroll("menu"), 900)
  } finally { stop(); page.restore() }
})

test("scrolling a list that is still on its way makes it the user's, and later rows no longer move it", async () => {
  const page = browser()
  const stop = observing()
  try {
    const { rememberSidebarScroll, setSidebarScroll, sidebarScroll } = await page.load()
    setSidebarScroll("menu", 800)
    const dragged = list(500)
    rememberSidebarScroll(dragged, "menu")
    assert.equal(dragged.scrollTop, 500)
    dragged.dragTo(100)
    assert.equal(sidebarScroll("menu"), 100)
    dragged.resize(2000)
    assert.equal(dragged.scrollTop, 100)

    setSidebarScroll("sessions", 800)
    const flicked = list(500)
    rememberSidebarScroll(flicked, "sessions")
    flicked.scrollTo(200)
    flicked.resize(2000)
    assert.equal(flicked.scrollTop, 200)
    assert.equal(sidebarScroll("sessions"), 200)
    assert.equal(observers.size, 0)
  } finally { stop(); page.restore() }
})

test("a list that was left at the top goes back to the top when its element showed another list meanwhile", async () => {
  const page = browser()
  try {
    const { rememberSidebarScroll, sidebarScroll } = await page.load()
    // Search results were scrolled in the same element, and then the search was cleared.
    const reused = list(2000)
    reused.scrollTop = 400
    rememberSidebarScroll(reused, "sessions")()
    assert.equal(reused.scrollTop, 0)
    assert.equal(sidebarScroll("sessions"), 0)
  } finally { page.restore() }
})

test("an opening that asks for its own place is not moved, and is followed from there", async () => {
  const page = browser()
  try {
    const { rememberSidebarScroll, setSidebarScroll, sidebarScroll } = await page.load()
    setSidebarScroll("menu", 800)
    const open = list(2000)
    const close = rememberSidebarScroll(open, "menu", false)
    assert.equal(open.scrollTop, 0)
    open.scrollTo(150)
    close()
    assert.equal(sidebarScroll("menu"), 150)
  } finally { page.restore() }
})

test("only the most recently scrolled lists are kept, and unreadable or blocked storage starts from the top", async () => {
  const page = browser(new Map([[storageKey, JSON.stringify({ menu: "far", sessions: -4, "bot:a": 320, bots: null })]]))
  try {
    const first = await page.load()
    assert.equal(first.sidebarScroll("menu"), 0)
    assert.equal(first.sidebarScroll("sessions"), 0)
    assert.equal(first.sidebarScroll("bot:a"), 320)
    for (let index = 0; index < 60; index++) first.setSidebarScroll(`bot:${index}`, 10 + index)
    first.saveSidebarScroll()
    const kept = Object.keys(JSON.parse(page.stored.get(storageKey)!))
    assert.equal(kept.length, 50)
    assert.equal(kept[0], "bot:10")

    page.stored.set(storageKey, "{not json")
    assert.equal((await page.load()).sidebarScroll("bot:a"), 0)

    page.options.fail = true
    const blocked = await page.load()
    blocked.setSidebarScroll("menu", 400)
    blocked.saveSidebarScroll()
    assert.equal(blocked.sidebarScroll("menu"), 400)
  } finally { page.restore() }
})
