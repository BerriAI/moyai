import assert from "node:assert/strict"
import test from "node:test"

const storageKey = "moyai-sidebar-open"

/** A browser's storage and window, and a fresh copy of the module, which is what a page reload gives. */
function browser(stored = new Map<string, string>(), options = { failWrites: false, failReads: false }) {
  const globals = globalThis as Record<string, unknown>
  const listeners = new Set<(event: { key: string | null }) => void>()
  globals.window = {
    addEventListener: (_: string, listener: (event: { key: string | null }) => void) => listeners.add(listener),
    removeEventListener: (_: string, listener: (event: { key: string | null }) => void) => listeners.delete(listener),
  }
  globals.localStorage = {
    getItem(key: string) {
      if (options.failReads) throw new Error("storage is blocked")
      return stored.get(key) ?? null
    },
    setItem(key: string, value: string) {
      if (options.failWrites) throw new Error("quota exceeded")
      stored.set(key, value)
    },
  }
  return {
    stored, options,
    /** Another tab wrote to storage. */
    otherTab(value: string) { stored.set(storageKey, value); listeners.forEach(listener => listener({ key: storageKey })) },
    load: () => import(`../src/sidebarOpenState?reload=${Math.random()}`) as Promise<typeof import("../src/sidebarOpenState")>,
    restore() { delete globals.window; delete globals.localStorage },
  }
}

test("a choice is saved, survives a reload, and no choice leaves the default to the caller", async () => {
  const page = browser()
  try {
    const first = await page.load()
    assert.equal(first.sidebarOpen("group:Needs you"), undefined)
    first.setSidebarOpen("group:Needs you", false)
    first.setSidebarOpen("folder:work", true)
    assert.equal(first.sidebarOpen("group:Needs you"), false)
    const reloaded = await page.load()
    assert.equal(reloaded.sidebarOpen("group:Needs you"), false)
    assert.equal(reloaded.sidebarOpen("folder:work"), true)
    assert.equal(reloaded.sidebarOpen("group:Recent"), undefined)
  } finally { page.restore() }
})

test("opening a session inside reveals a closed group, but not one the user closed around that session", async () => {
  const page = browser()
  try {
    const { sidebarOpen, setSidebarOpen, revealSidebarOpen } = await page.load()
    setSidebarOpen("family:parent", false)
    revealSidebarOpen("family:parent", "kid")
    assert.equal(sidebarOpen("family:parent"), true)
    // Closed while the kid is open: it stays closed for that session, across a reload too.
    setSidebarOpen("family:parent", false, "kid")
    revealSidebarOpen("family:parent", "kid")
    assert.equal(sidebarOpen("family:parent"), false)
    const reloaded = await page.load()
    reloaded.revealSidebarOpen("family:parent", "kid")
    assert.equal(reloaded.sidebarOpen("family:parent"), false)
    reloaded.revealSidebarOpen("family:parent", "other-kid")
    assert.equal(reloaded.sidebarOpen("family:parent"), true)
    // A reveal is not the user's choice: it drops the closed choice it overrode and saves nothing in its place.
    assert.deepEqual(JSON.parse(page.stored.get(storageKey)!), {})
    assert.equal((await page.load()).sidebarOpen("family:parent"), undefined)
    // A project closed around a filter and a session stays closed when one of them goes, and opens for a new one.
    setSidebarOpen("folder:work", false, "filter kid")
    revealSidebarOpen("folder:work", "kid")
    assert.equal(sidebarOpen("folder:work"), false)
    revealSidebarOpen("folder:work", "filter other-kid")
    assert.equal(sidebarOpen("folder:work"), true)
  } finally { page.restore() }
})

test("only the most recent choices are kept, so session ids do not pile up", async () => {
  const page = browser()
  try {
    const { sidebarOpen, setSidebarOpen } = await page.load()
    setSidebarOpen("group:Needs you", false)
    for (let index = 0; index < 299; index++) setSidebarOpen(`family:${index}`, true)
    assert.equal(sidebarOpen("group:Needs you"), false)
    // Changing a choice makes it recent again.
    setSidebarOpen("group:Needs you", true)
    for (let index = 299; index < 400; index++) setSidebarOpen(`family:${index}`, true)
    assert.equal(Object.keys(JSON.parse(page.stored.get(storageKey)!)).length, 300)
    assert.equal(sidebarOpen("family:0"), undefined)
    assert.equal(sidebarOpen("group:Needs you"), true)
    assert.equal(sidebarOpen("family:399"), true)
    // An oversized stored map is cut down on read.
    page.stored.set(storageKey, JSON.stringify(Object.fromEntries(Array.from({ length: 1000 }, (_, index) => [`family:${index}`, false]))))
    const reloaded = await page.load()
    assert.equal(reloaded.sidebarOpen("family:0"), undefined)
    assert.equal(reloaded.sidebarOpen("family:999"), false)
  } finally { page.restore() }
})

test("stored data that is not a map of choices is ignored", async () => {
  for (const bad of ["not json", "null", "7", "[true]", '"open"']) {
    const page = browser(new Map([[storageKey, bad]]))
    try {
      const { sidebarOpen, setSidebarOpen } = await page.load()
      assert.equal(sidebarOpen("group:Recent"), undefined, bad)
      setSidebarOpen("group:Recent", false)
      assert.deepEqual(JSON.parse(page.stored.get(storageKey)!), { "group:Recent": false })
    } finally { page.restore() }
  }
  const page = browser(new Map([[storageKey, JSON.stringify({
    "group:Recent": false, "group:Archive": "yes", "folder:a": 1, "folder:b": null, "folder:c": { open: true }, "folder:d": "",
    ["x".repeat(201)]: true, "family:kept": "kid",
  })]]))
  try {
    const { sidebarOpen } = await page.load()
    assert.equal(sidebarOpen("group:Recent"), false)
    assert.equal(sidebarOpen("group:Archive"), false) // A string is "closed around" whatever it names.
    assert.equal(sidebarOpen("family:kept"), false)
    for (const key of ["folder:a", "folder:b", "folder:c", "folder:d", "x".repeat(201)]) assert.equal(sidebarOpen(key), undefined, key)
  } finally { page.restore() }
})

test("choices hold for the page when storage cannot be read or written", async () => {
  const blocked = browser(new Map(), { failWrites: true, failReads: true })
  try {
    const { sidebarOpen, setSidebarOpen } = await blocked.load()
    assert.equal(sidebarOpen("group:Working"), undefined)
    setSidebarOpen("group:Working", false)
    assert.equal(sidebarOpen("group:Working"), false)
  } finally { blocked.restore() }
  // Reads work but writes are refused: an idle reread must not drop the choice.
  const full = browser(new Map([[storageKey, '{"folder:work":true}']]), { failWrites: true, failReads: false })
  try {
    const { sidebarOpen, setSidebarOpen } = await full.load()
    setSidebarOpen("folder:work", false)
    assert.equal(sidebarOpen("folder:work"), false)
    full.options.failWrites = false
    setSidebarOpen("group:Recent", false)
    assert.deepEqual(JSON.parse(full.stored.get(storageKey)!), { "folder:work": false, "group:Recent": false })
  } finally { full.restore() }
  // No window or storage at all, as on the server.
  const { sidebarOpen, setSidebarOpen } = await import(`../src/sidebarOpenState?reload=${Math.random()}`) as typeof import("../src/sidebarOpenState")
  setSidebarOpen("group:Recent", false)
  assert.equal(sidebarOpen("group:Recent"), false)
})

test("a subscribed page follows a choice made in another tab", async () => {
  const page = browser()
  try {
    const { sidebarOpen, setSidebarOpen, subscribeSidebarOpen } = await page.load()
    let changes = 0
    const unsubscribe = subscribeSidebarOpen(() => { changes++ })
    setSidebarOpen("group:Recent", false)
    assert.equal(changes, 1)
    setSidebarOpen("group:Recent", false) // The same choice again is not a change.
    assert.equal(changes, 1)
    page.otherTab('{"group:Recent":true,"folder:work":false}')
    assert.equal(changes, 2)
    assert.equal(sidebarOpen("group:Recent"), true)
    assert.equal(sidebarOpen("folder:work"), false)
    unsubscribe()
    page.otherTab("{}")
    assert.equal(changes, 2)
    assert.equal(sidebarOpen("folder:work"), undefined) // An idle page rereads storage.
  } finally { page.restore() }
})
