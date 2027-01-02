// What a person sees when the panels beside a session's chat open and close: files, media, pull request,
// Computer and the artifact viewer. Every check reads the page (landmarks, buttons, pressed and expanded
// states), so it holds however the view keeps track of which panel is open.
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import test, { type TestContext } from "node:test"
import { HarnessEntrySchema, SessionSchema, type ComputerMedia, type ComputerState, type Session, type SessionEvent } from "@moyai/shared"
import React, { act } from "react"
import { MemoryRouter } from "react-router"
import { createServer } from "./viteServer"
import { ComposerDraft } from "../src/components/composerDraft"

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string, options: { url: string }) => { window: Window & typeof globalThis }
}

// A cached query is dropped by a five-minute timer, which must not keep a finished test file running.
const queryTimers = {
  setTimeout: (run: () => void, delay?: number) => setTimeout(run, delay).unref(), clearTimeout: (id?: NodeJS.Timeout) => clearTimeout(id),
  setInterval: (run: () => void, delay?: number) => setInterval(run, delay), clearInterval: (id?: NodeJS.Timeout) => clearInterval(id),
}

type Props = React.ComponentProps<typeof import("../src/components/SessionView").SessionView>

const now = "2026-01-01T00:00:00.000Z"
const harness = HarnessEntrySchema.parse({ id: "claude-code", slug: "claude-code", name: "Claude Code", version: "1", command: "claude",
  capabilities: { supportsComputerUse: true } })
const pr = (prNumber: number) => ({ repository: "example/repo", prNumber, branch: `feature/${prNumber}`, status: "open" as const })
const sessionWith = (change: Partial<Session> = {}) => SessionSchema.parse({
  id: "panels", userId: "alex", title: "Panels", harnessId: harness.id, modelId: "test-model", blueprintId: "portable-default",
  status: "idle", sandboxId: "sandbox", createdAt: now, updatedAt: now, lastActiveAt: now, ...change,
})
const screenshot: ComputerMedia = { id: "shot-1", kind: "screenshot", createdAt: now }
const [pageA, pageB] = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"]
const published = (seq: number, artifactId: string): SessionEvent =>
  ({ id: `publish-${seq}`, sessionId: "panels", runId: null, seq, createdAt: now, kind: "gateway_artifact", payload: { artifactId } })
const attached = (seq: number, name: string): SessionEvent => ({ id: `attach-${seq}`, sessionId: "panels", runId: null, seq, createdAt: now,
  kind: "artifact_published", payload: { id: `33333333-3333-4333-8333-33333333333${seq}`, name, path: `docs/${name}`, size: 12 } })

/** The session view in a page, with the server answering for the computer, pull requests, artifacts and files. */
async function view(t: TestContext, options: { url?: string; phone?: boolean } = {}) {
  const { window } = new JSDOM('<div id="root"></div>', { url: options.url ?? "http://localhost/" })
  const cleanup: (() => unknown | Promise<unknown>)[] = [() => window.close()]
  t.after(async () => {
    for (const close of cleanup.reverse()) await close()
  })
  // jsdom has no media queries. The view asks whether it is on a phone and whether there is room for the details card.
  window.matchMedia = ((query: string) => ({
    matches: options.phone ? query.includes("max-width") : query.includes("min-width"), media: query,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false, onchange: null,
  })) as typeof window.matchMedia
  const observer = class { observe() {} unobserve() {} disconnect() {} }
  const globals = { window, document: window.document, location: window.location, Event: window.Event, XMLHttpRequest: window.XMLHttpRequest,
    CustomEvent: window.CustomEvent, Element: window.Element, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement,
    HTMLFormElement: window.HTMLFormElement, Node: window.Node, NodeFilter: window.NodeFilter, MutationObserver: window.MutationObserver,
    FormData: window.FormData, ResizeObserver: observer, IntersectionObserver: observer,
    requestAnimationFrame: (callback: FrameRequestCallback) => window.setTimeout(() => callback(performance.now()), 0),
    cancelAnimationFrame: window.clearTimeout.bind(window),
    getComputedStyle: window.getComputedStyle.bind(window),
    IS_REACT_ACT_ENVIRONMENT: true }
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    cleanup.push(() => previous ? Object.defineProperty(globalThis, key, previous) : Reflect.deleteProperty(globalThis, key))
  }
  window.HTMLElement.prototype.scrollIntoView = () => {}

  // What the server holds. A test changes it and draws again, as a poll or a new event would.
  const backend: { computer: ComputerState } = {
    computer: { available: true, running: false, controlled: false, recording: false, request: null, media: [] },
  }
  t.mock.method(globalThis, "fetch", async (input: string) => {
    const path = String(input)
    if (/\/computer$/.test(path)) return Response.json(backend.computer)
    // The panel stays open on a failed read and still links to the pull request it is showing.
    if (path.includes("/pull-request?")) return Response.json({ error: "The Git host is unavailable." }, { status: 502 })
    const page = /\/api\/artifacts\/([\da-f-]+)$/.exec(path)?.[1]
    if (page) return Response.json({ artifact_id: page, title: page === pageA ? "Page A" : "Page B", updated_at: null, visibility: "private",
      can_edit: false, shared_with: [], source: { format: "markdown", content: "Body" } })
    if (path.includes("/artifacts/")) return new Response("# Notes")
    if (/\/git$/.test(path)) return Response.json({ repositories: [], truncated: false })
    if (path.includes("/workspace/files?")) return Response.json({ entries: [], truncated: false })
    if (path.includes("/workspace/file?")) return Response.json({ content: "", size: 0, binary: false, truncated: false })
    return Response.json({})
  })

  const server = await createServer({
    configFile: "src/vite.config.ts", server: { middlewareMode: true, hmr: false }, appType: "custom",
    // The desktop stream needs a canvas and a socket. Opening and closing its panel does not.
    ssr: { noExternal: ["@novnc/novnc"] },
    plugins: [{
      name: "desktop-client", enforce: "pre",
      resolveId: id => id === "@novnc/novnc" ? "\0desktop-client" : undefined,
      load: id => id === "\0desktop-client" ? "export default class { addEventListener() {} focus() {} disconnect() {} }" : undefined,
    }],
  })
  cleanup.push(() => server.close())
  const { SessionView, loadTranscript } = await server.ssrLoadModule("/components/SessionView.tsx") as typeof import("../src/components/SessionView")
  // SessionView fetches the transcript when a session is chosen and these panels when they first open. Loading them
  // here lets a test see a session or a panel as soon as it is drawn.
  await loadTranscript()
  await server.ssrLoadModule("/components/ArtifactPanel.tsx")
  await server.ssrLoadModule("/components/PullRequestPanel.tsx")
  const { AccountQueries } = await server.ssrLoadModule("/queries.tsx") as typeof import("../src/queries")
  const { createSessionTimeline } = await server.ssrLoadModule("/components/sessionTimeline.ts") as typeof import("../src/components/sessionTimeline")
  const { timeoutManager } = await import("@tanstack/react-query")
  timeoutManager.setTimeoutProvider(queryTimers)
  const { createRoot } = await import("react-dom/client")
  const container = window.document.querySelector<HTMLElement>("#root")!
  const root = createRoot(container)
  cleanup.push(() => act(async () => {
    root.unmount()
    await new Promise(resolve => setTimeout(resolve, 0))
  }))

  const drafts = new Map<string, ComposerDraft>()
  const noop = () => {}
  /** Draws the session as the app does, keyed by its ID, then lets its first reads and polls land. */
  const render = async (session: Session, events: SessionEvent[] = [], overrides: Partial<Props> = {}) => {
    if (!drafts.has(session.id)) drafts.set(session.id, new ComposerDraft())
    await act(async () => {
      root.render(React.createElement(AccountQueries, null, React.createElement(MemoryRouter, null, React.createElement(SessionView, {
        key: session.id, composerDraft: drafts.get(session.id)!, session, sessions: [], timeline: createSessionTimeline(events).snapshot(),
        approvals: [], harnesses: [harness], models: [{ id: "test-model", provider: "test" }], selectedHarness: session.harnessId,
        selectedModel: "test-model", mentionsEnabled: false, hasRuns: false,
        onSelectSession: noop, onViewBots: noop, onSkillInserted: noop, onManageRepositories: noop, onChangeHarness: noop, onChangeModel: noop,
        onSubmitPrompt: async () => {}, onStartBacklog: async () => {}, onInterrupt: async () => {}, onCheckpoint: async () => {},
        onSwitchHarness: async () => {}, onDecideApproval: async () => {}, ...overrides,
      }))))
    })
    await settle()
  }
  const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })

  /** Not hidden by an attribute or a style on itself or anything around it. */
  const shown = (element: Element | null): element is HTMLElement => {
    for (let at = element; at; at = at.parentElement) {
      if (at.hasAttribute("hidden") || (at as HTMLElement).style?.display === "none") return false
    }
    return Boolean(element)
  }
  const all = <T extends HTMLElement>(selector: string, within: ParentNode = container) => [...within.querySelectorAll<T>(selector)].filter(shown)
  /** The panel landmarks on screen, by their accessible names, in page order. */
  const panels = () => all("aside[aria-label]").map(aside => aside.getAttribute("aria-label"))
  const panel = (name: string) => all(`aside[aria-label="${name}"]`)[0]
  /** A visible button, by its accessible name or its whole text, or by a pattern for a row that holds more than a name. */
  const button = (name: string | RegExp, within: ParentNode = container) => all<HTMLButtonElement>("button", within).find(item =>
    typeof name === "string" ? item.getAttribute("aria-label") === name || item.textContent.trim() === name : name.test(item.textContent.trim()))
  // Comparing an element with assert would print the whole page on a failure, so checks ask whether it is there.
  const has = (name: string | RegExp, within?: ParentNode) => Boolean(button(name, within))
  const click = async (name: string | RegExp, within?: ParentNode) => {
    const target = button(name, within)
    assert.ok(target, `Expected a visible button named "${name}"`)
    await act(async () => target.click())
    await settle()
    return target
  }
  const pressed = (name: string) => button(name)?.getAttribute("aria-pressed")
  const expanded = (name: string) => button(name)?.getAttribute("aria-expanded")
  const splitter = () => all('[role="separator"][aria-label="Resize side panel"]').length

  const { sessionSidePanel: slot } = await server.ssrLoadModule("/components/sessionSidePanel.ts") as typeof import("../src/components/sessionSidePanel")
  return { window, container, backend, render, settle, all, panels, panel, button, has, click, pressed, expanded, splitter, slot }
}

test("a panel that joins the slot after the session is drawn gets its row at once, and closes when it leaves", async t => {
  const { render, settle, panels, has, click, slot } = await view(t)
  await render(sessionWith({ pullRequests: [pr(1)] }))
  assert.equal(has("Notes"), false)

  // A plugin's panel is registered when the server's list arrives, which can be after the session is on screen.
  // Nothing draws the session again here: it has to notice the slot itself.
  let remove = () => {}
  await act(async () => {
    remove = slot.register({ id: "plugin:test:notes", title: "Notes", available: () => true, Panel: () => React.createElement("aside", { "aria-label": "Notes panel" }) })
  })
  t.after(() => remove())
  await settle()
  assert.ok(has("Notes"), "the details card has a row for it")
  await click("Notes")
  assert.ok(panels().includes("Notes panel"))

  // An admin took the approval back and the list no longer has it.
  await act(async () => remove())
  await settle()
  assert.equal(panels().includes("Notes panel"), false, "the open panel closes")
  assert.equal(has("Notes"), false, "and its row is gone")
})

test("the Files toggle opens the workspace beside the chat, and closing it puts focus back on the toggle", async t => {
  const { window, render, settle, panels, panel, button, click, pressed, splitter } = await view(t)
  await render(sessionWith({ pullRequests: [pr(1)] }))

  // A session opens with the chat and its details card, and no panel beside it.
  assert.deepEqual(panels(), ["Session details"])
  assert.equal(pressed("Files and diff"), "false")
  assert.equal(splitter(), 0)

  await click("Files and diff")
  assert.deepEqual(panels(), ["Workspace"])
  assert.equal(pressed("Files and diff"), "true")
  assert.equal(splitter(), 1)

  await click("Files and diff")
  assert.deepEqual(panels(), ["Session details"])
  assert.equal(pressed("Files and diff"), "false")

  await click("Files and diff")
  await click("Close workspace", panel("Workspace"))
  await settle()
  assert.deepEqual(panels(), ["Session details"])
  assert.ok(window.document.activeElement === button("Files and diff"), "focus is on the Files toggle")
})

test("files, media and pull request panels replace each other, so only one sits beside the chat", async t => {
  const { backend, render, panels, click, pressed, expanded } = await view(t)
  backend.computer.media = [screenshot]
  await render(sessionWith({ pullRequests: [pr(1)] }))
  assert.equal(expanded("Media (1)"), "false")
  assert.equal(expanded("Pull request"), "false")

  await click("Files and diff")
  assert.deepEqual(panels(), ["Workspace"])

  await click("Media (1)")
  assert.deepEqual(panels(), ["Session media"])
  assert.deepEqual([pressed("Files and diff"), expanded("Media (1)"), expanded("Pull request")], ["false", "true", "false"])

  await click("Pull request")
  assert.deepEqual(panels(), ["Pull request"])
  assert.deepEqual([pressed("Files and diff"), expanded("Media (1)"), expanded("Pull request")], ["false", "false", "true"])

  await click("Files and diff")
  assert.deepEqual(panels(), ["Workspace"])
  assert.deepEqual([pressed("Files and diff"), expanded("Media (1)"), expanded("Pull request")], ["true", "false", "false"])
})

test("each panel closes from its own close button and from the header button that opened it", async t => {
  const { backend, render, panels, panel, click, expanded } = await view(t)
  backend.computer.media = [screenshot]
  await render(sessionWith({ pullRequests: [pr(1)] }))

  await click("Media (1)")
  assert.match(panel("Session media").textContent, /Screenshots and recordings/)
  await click("Close session media", panel("Session media"))
  assert.deepEqual(panels(), ["Session details"])
  assert.equal(expanded("Media (1)"), "false")
  await click("Media (1)")
  await click("Media (1)")
  assert.deepEqual(panels(), ["Session details"])

  await click("Pull request")
  await click("Close pull request panel", panel("Pull request"))
  assert.deepEqual(panels(), ["Session details"])
  assert.equal(expanded("Pull request"), "false")
  await click("Pull request")
  await click("Pull request")
  assert.deepEqual(panels(), ["Session details"])
})

test("the pull request button names one or counts several, and one picked from the media panel opens in the pull request panel", async t => {
  const { backend, render, panels, panel, has, click } = await view(t)
  backend.computer.media = [screenshot]
  await render(sessionWith({ pullRequests: [pr(1)] }))
  assert.deepEqual([has("Pull request"), has("Pull requests (2)")], [true, false])

  await render(sessionWith({ pullRequests: [pr(1), pr(2)] }))
  assert.deepEqual([has("Pull request"), has("Pull requests (2)")], [false, true])
  const hostLink = () => panel("Pull request").querySelector('a[aria-label="Open on GitHub"]')?.getAttribute("href")
  await click("Pull requests (2)")
  assert.equal(hostLink(), "https://github.com/example/repo/pull/1")

  await click("Media (1)")
  await click(/^repo#2/, panel("Session media"))
  assert.deepEqual(panels(), ["Pull request"])
  assert.equal(hostLink(), "https://github.com/example/repo/pull/2")

  // The header button comes back to the pull request last read.
  await click("Close pull request panel", panel("Pull request"))
  await click("Pull requests (2)")
  assert.equal(hostLink(), "https://github.com/example/repo/pull/2")
})

test("a session with no media or pull requests offers neither button", async t => {
  const { render, has, all } = await view(t)
  await render(sessionWith())
  assert.ok(has("Files and diff"))
  assert.equal(all("button").some(item => /^(Media|Pull request|Artifacts)/.test(item.textContent.trim())), false)
})

test("opening Computer replaces the open side panel, and closing Computer does not bring that panel back", async t => {
  const { render, panels, panel, click, pressed, expanded } = await view(t)
  await render(sessionWith({ pullRequests: [pr(1)] }))

  await click("Pull request")
  await click("Computer")
  assert.deepEqual(panels(), ["Computer"])
  assert.deepEqual([pressed("Computer"), expanded("Pull request")], ["true", "false"])

  await click("Close computer", panel("Computer"))
  assert.deepEqual(panels(), ["Session details"])
  assert.deepEqual([pressed("Computer"), expanded("Pull request"), pressed("Files and diff")], ["false", "false", "false"])

  // A side panel takes Computer's place in one click.
  await click("Computer")
  await click("Files and diff")
  assert.deepEqual(panels(), ["Workspace"])
  assert.deepEqual([pressed("Computer"), pressed("Files and diff")], ["false", "true"])
})

test("a handoff request opens Computer over whichever side panel is open", async t => {
  const { backend, render, panels, click, pressed } = await view(t)
  backend.computer.media = [screenshot]
  await render(sessionWith())
  await click("Media (1)")
  assert.deepEqual(panels(), ["Session media"])

  backend.computer = { ...backend.computer, request: { id: "44444444-4444-4444-8444-444444444444", reason: "Sign in to continue", signIn: false } }
  await render(sessionWith({ status: "running" }))
  assert.deepEqual(panels(), ["Computer"])
  assert.equal(pressed("Computer, action needed"), "true")
})

test("a newly published artifact opens the viewer over the chat, and artifacts already there when the session opens do not", async t => {
  const { render, panels, panel, click, expanded } = await view(t)
  await render(sessionWith(), [published(1, pageA)])
  assert.deepEqual(panels(), ["Session details"])
  assert.equal(expanded("Artifacts (1)"), "false")

  await render(sessionWith(), [published(1, pageA), published(2, pageB)])
  assert.deepEqual(panels(), ["Artifact preview"])
  assert.equal(panel("Artifact preview").querySelector("header strong")?.textContent, "Page B")
  assert.equal(expanded("Artifacts (2)"), "true")

  await click("Close artifact", panel("Artifact preview"))
  assert.deepEqual(panels(), ["Session details"])

  // Publishing a page again counts as a new publish and shows that page.
  await render(sessionWith(), [published(1, pageA), published(2, pageB), published(3, pageA)])
  assert.deepEqual(panels(), ["Artifact preview"])
  assert.equal(panel("Artifact preview").querySelector("header strong")?.textContent, "Page A")
  assert.equal(expanded("Artifacts (2)"), "true")
})

test("the Artifacts button shows the latest page and closes it again", async t => {
  const { render, panels, panel, click, expanded, splitter } = await view(t)
  await render(sessionWith(), [published(1, pageA), published(2, pageB)])
  await click("Artifacts (2)")
  assert.deepEqual(panels(), ["Artifact preview"])
  assert.equal(panel("Artifact preview").querySelector("header strong")?.textContent, "Page B")
  assert.equal(splitter(), 1)
  await click("Artifacts (2)")
  assert.deepEqual(panels(), ["Session details"])
  assert.equal(expanded("Artifacts (2)"), "false")
  assert.equal(splitter(), 0)
})

test("a publish that arrives while a side panel is open leaves that panel up, and the viewer stays closed after the panel closes", async t => {
  const { backend, render, panels, panel, click, expanded } = await view(t)
  backend.computer.media = [screenshot]
  for (const [open, name, close] of [["Files and diff", "Workspace", "Close workspace"], ["Media (1)", "Session media", "Close session media"],
    ["Pull request", "Pull request", "Close pull request panel"], ["Computer", "Computer", "Close computer"]]) {
    const events = name === "Workspace" ? [published(1, pageA)] : [published(1, pageA), published(2, pageB)]
    await render(sessionWith({ pullRequests: [pr(1)] }), events)
    await click(open)
    assert.deepEqual(panels(), [name])
    await render(sessionWith({ pullRequests: [pr(1)] }), [...events, published(9, name === "Workspace" ? pageB : pageA)])
    assert.deepEqual(panels(), [name], `${name} stays open through a publish`)
    await click(close, panel(name))
    assert.deepEqual(panels(), ["Session details"], `the viewer stays closed after ${name} closes`)
    assert.equal(expanded("Artifacts (2)"), "false")
  }
})

test("the artifact viewer and a side panel replace each other", async t => {
  const { backend, render, panels, click, pressed, expanded } = await view(t)
  backend.computer.media = [screenshot]
  await render(sessionWith({ pullRequests: [pr(1)] }), [published(1, pageA)])

  for (const [open, name] of [["Files and diff", "Workspace"], ["Media (1)", "Session media"], ["Pull request", "Pull request"], ["Computer", "Computer"]]) {
    await click("Artifacts (1)")
    assert.deepEqual(panels(), ["Artifact preview"])
    await click(open)
    assert.deepEqual(panels(), [name])
    assert.equal(expanded("Artifacts (1)"), "false")
    await click("Artifacts (1)")
    assert.deepEqual(panels(), ["Artifact preview"], `Artifacts replaces ${name}`)
    assert.deepEqual([pressed("Files and diff"), expanded("Media (1)"), expanded("Pull request"), pressed("Computer")], ["false", "false", "false", "false"])
    await click("Artifacts (1)")
  }
})

test("a published file waits for its chip to be clicked, then opens as a tab that Files comes back to", async t => {
  const { render, panels, panel, click, pressed, all } = await view(t)
  await render(sessionWith())
  // Unlike a published page, a file or preview arriving does not open anything by itself.
  await render(sessionWith(), [attached(1, "notes.md")])
  assert.deepEqual(panels(), ["Session details"])

  await click("notes.md")
  assert.deepEqual(panels(), ["Session previews"])
  assert.equal(pressed("Files and diff"), "true")
  const tabs = () => all('[role="tab"]', panel("Session previews")).map(tab => [tab.textContent, tab.getAttribute("aria-selected")])
  assert.deepEqual(tabs(), [["notes.md", "true"]])

  await render(sessionWith(), [attached(1, "notes.md"), attached(2, "plan.md")])
  assert.deepEqual(tabs(), [["notes.md", "true"]])
  await click("plan.md")
  assert.deepEqual(tabs(), [["notes.md", "false"], ["plan.md", "true"]])

  await click("Collapse panel", panel("Session previews"))
  assert.deepEqual(panels(), ["Session details"])
  assert.equal(pressed("Files and diff"), "false")

  // The open tabs are kept while the panel is closed.
  await click("Files and diff")
  assert.deepEqual(panels(), ["Session previews"])
  assert.deepEqual(tabs(), [["notes.md", "false"], ["plan.md", "true"]])

  // Closing the last tab leaves the workspace's file list in its place.
  await click("Close plan.md", panel("Session previews"))
  await click("Close notes.md", panel("Session previews"))
  assert.deepEqual(panels(), ["Workspace"])
  assert.equal(pressed("Files and diff"), "true")
  assert.deepEqual(all('[role="tab"][aria-selected="true"]', panel("Workspace")).map(tab => tab.textContent), ["Files"])
})

test("a link to a file or preview opens the files panel on that tab, on load and when the address changes", async t => {
  const { window, render, settle, panels, panel, pressed, all } = await view(t, { url: "http://localhost/sessions/panels#panel=workspace%3Asrc%2Fmain.ts" })
  await render(sessionWith())
  const tabs = () => all('[role="tab"]', panel("Session previews")).map(tab => [tab.textContent, tab.getAttribute("aria-selected")])
  assert.deepEqual(panels(), ["Session previews"])
  assert.deepEqual(tabs(), [["main.ts", "true"]])
  assert.equal(pressed("Files and diff"), "true")

  await act(async () => {
    window.location.hash = "panel=workspace%3Adocs%2Fguide.md"
    window.dispatchEvent(new window.Event("hashchange"))
  })
  await settle()
  assert.deepEqual(tabs(), [["main.ts", "false"], ["guide.md", "true"]])

  // An address that names no tab leaves the panel as it is.
  await act(async () => {
    window.location.hash = "panel=nonsense"
    window.dispatchEvent(new window.Event("hashchange"))
  })
  await settle()
  assert.deepEqual(tabs(), [["main.ts", "false"], ["guide.md", "true"]])
})

test("a panel closes when what it shows goes away, and does not reopen when it comes back", async t => {
  const { backend, render, panels, click, button, has, expanded } = await view(t)
  backend.computer.media = [screenshot]
  await render(sessionWith({ pullRequests: [pr(1)] }))

  await click("Pull request")
  await render(sessionWith({ pullRequests: [] }))
  assert.deepEqual(panels(), ["Session details"])
  assert.equal(has("Pull request"), false)
  await render(sessionWith({ pullRequests: [pr(1)] }))
  assert.deepEqual(panels(), ["Session details"])
  assert.equal(expanded("Pull request"), "false")

  // A session whose sandbox is being prepared has no workspace to show.
  await click("Files and diff")
  assert.deepEqual(panels(), ["Workspace"])
  await render(sessionWith({ pullRequests: [pr(1)], status: "allocating" }))
  assert.equal(panels().includes("Workspace"), false)
  assert.equal(button("Files and diff")?.disabled, true)
  await render(sessionWith({ pullRequests: [pr(1)] }))
  assert.deepEqual(panels(), ["Session details"])
})

test("expanding a panel drops the resize handle and offers the chat back, and the next panel starts beside the chat", async t => {
  const { backend, render, panels, panel, has, click, splitter } = await view(t)
  backend.computer.media = [screenshot]
  await render(sessionWith({ pullRequests: [pr(1)] }))

  for (const [open, name, expand] of [["Files and diff", "Workspace", "Expand workspace"], ["Media (1)", "Session media", "Expand session media"],
    ["Pull request", "Pull request", "Expand pull request"], ["Computer", "Computer", "Expand computer"]]) {
    await click(open)
    assert.equal(splitter(), 1, `${name} opens beside the chat`)
    assert.equal(has("Show chat", panel(name)), false)
    await click(expand, panel(name))
    assert.equal(splitter(), 0, `${name} expanded has no resize handle`)
    assert.equal(has(expand, panel(name)), false)
    await click("Show chat", panel(name))
    assert.equal(splitter(), 1)
    // Left expanded, so the next panel shows that it does not inherit it.
    await click(expand, panel(name))
    assert.deepEqual(panels(), [name])
  }
  await click("Files and diff")
  assert.ok(has("Expand workspace", panel("Workspace")))
  assert.equal(splitter(), 1)
})

test("session details give way to an open panel, and the details toggle closes the panel to show them", async t => {
  const { backend, render, panels, click, pressed } = await view(t)
  backend.computer.media = [screenshot]
  await render(sessionWith({ pullRequests: [pr(1)] }), [published(1, pageA)])
  assert.equal(pressed("Session details"), "true")

  for (const [open, name] of [["Files and diff", "Workspace"], ["Media (1)", "Session media"], ["Pull request", "Pull request"],
    ["Computer", "Computer"], ["Artifacts (1)", "Artifact preview"]]) {
    await click(open)
    assert.deepEqual(panels(), [name])
    assert.equal(pressed("Session details"), "false", `${name} hides the details card`)
    await click("Session details")
    assert.deepEqual(panels(), ["Session details"], `the details toggle closes ${name}`)
    assert.equal(pressed("Session details"), "true")
  }

  // Details hidden by hand stay hidden after a panel closes.
  await click("Session details")
  assert.deepEqual(panels(), [])
  await click("Files and diff")
  await click("Files and diff")
  assert.deepEqual(panels(), [])
  assert.equal(pressed("Session details"), "false")
})

test("opening another session starts with every panel closed", async t => {
  const { backend, render, panels, click, pressed, expanded } = await view(t)
  backend.computer.media = [screenshot]
  await render(sessionWith({ pullRequests: [pr(1)] }))
  await click("Media (1)")
  assert.deepEqual(panels(), ["Session media"])

  await render(sessionWith({ id: "other", title: "Other", pullRequests: [pr(1)] }))
  assert.deepEqual(panels(), ["Session details"])
  assert.deepEqual([pressed("Files and diff"), expanded("Media (1)"), expanded("Pull request"), pressed("Computer")], ["false", "false", "false", "false"])
})

test("a teammate's session keeps Files, lists its pull requests as links to the Git host, and offers no pull request panel or Computer", async t => {
  const { render, panels, panel, has, click, all } = await view(t)
  await render(sessionWith({ sharedBy: "Olivia", pullRequests: [pr(1), pr(2)] }))
  // "Pull requests (2)" here is the list of links, not the button that opens the pull request panel.
  assert.deepEqual([has("Pull request"), has("Files and diff"), has("Computer")], [false, true, false])

  await click("Pull requests (2)")
  assert.deepEqual(panels(), ["Pull requests"])
  assert.deepEqual(all<HTMLAnchorElement>("a", panel("Pull requests")).map(link => link.getAttribute("href")),
    ["https://github.com/example/repo/pull/1", "https://github.com/example/repo/pull/2"])
  assert.equal(all("button", panel("Pull requests")).some(item => /repo#/.test(item.textContent)), false)
  await click("Files and diff")
  assert.deepEqual(panels(), ["Workspace"])
  await click("Pull requests (2)")
  await click("Close pull requests", panel("Pull requests"))
  assert.equal(panels().includes("Pull requests"), false)
})

test("on a phone the header keeps only the details toggle, and the details card opens artifacts, the pull request and media", async t => {
  const { backend, render, panels, panel, has, click, all } = await view(t, { phone: true })
  backend.computer.media = [screenshot]
  await render(sessionWith({ pullRequests: [pr(1)] }), [published(1, pageA)])
  const header = () => all("header.topbar button, [role=group][aria-label='Session panels'] button").map(item => item.getAttribute("aria-label") ?? item.textContent.trim())
  assert.deepEqual(header(), ["Session details"])

  for (const [link, name, close] of [[/^Artifacts1$/, "Artifact preview", "Close artifact"], [/^Pull request#1$/, "Pull request", "Close pull request panel"],
    [/^Media1$/, "Session media", "Close session media"]] as const) {
    if (!panel("Session details")) await click("Session details")
    assert.ok(has(link, panel("Session details")), `the details card links to ${link}`)
    await click(link, panel("Session details"))
    assert.deepEqual(panels(), [name])
    await click(close, panel(name))
    assert.equal(panels().includes(name), false)
  }
})
