import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { randomBytes } from "node:crypto"
import test, { type TestContext } from "node:test"
import { ATTACHMENT_PROMPT, ApprovalSchema, AutomationSchema, BotSchema, HarnessEntrySchema, SessionSchema, TEST_PASSWORD_TOOL, type Session, type HarnessEntry, type SessionEvent } from "@moyai/shared"
import type { BlueprintOverrideInput } from "@moyai/shared"
import React, { act } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { MemoryRouter } from "react-router"
import { createServer } from "./viteServer"
import { ComposerDraft, useComposerDrafts } from "../src/components/composerDraft"
import type { KanbanBoard } from "../src/components/KanbanBoard"
import type { PersonalSessionDefaults } from "../src/components/PersonalSessionDefaults"
import type Settings from "../src/components/Settings"
import type { Sidebar } from "../src/components/Sidebar"

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string, options: { url: string }) => { window: Window & typeof globalThis }
}

// A cached query is dropped by a five-minute timer, which must not keep a finished test file running. Until it
// fires the timer also holds its query, and through it the test's window, so each test starts by dropping the
// timers the one before it left.
const pendingQueryTimers = new Set<NodeJS.Timeout>()
const queryTimers = {
  setTimeout: (run: () => void, delay?: number) => {
    const id = setTimeout(() => { pendingQueryTimers.delete(id); run() }, delay).unref()
    pendingQueryTimers.add(id)
    return id
  },
  clearTimeout: (id?: NodeJS.Timeout) => { if (id) pendingQueryTimers.delete(id); clearTimeout(id) },
  setInterval: (run: () => void, delay?: number) => setInterval(run, delay), clearInterval: (id?: NodeJS.Timeout) => clearInterval(id),
}

test.beforeEach(() => {
  for (const id of pendingQueryTimers) clearTimeout(id)
  pendingQueryTimers.clear()
})

// The dev server behind a test's window, for a test that asks which modules were loaded.
const testServers = new WeakMap<object, Awaited<ReturnType<typeof createServer>>>()

// The test runner keeps every hook until the file ends, and a hook holds everything in the function it was written
// in. Written inside sessionView, this one kept each test's window, dev server and loaded modules for the whole
// run. Here it holds only the list, which it empties.
function closeAfter(t: TestContext, cleanup: (() => unknown | Promise<unknown>)[]) {
  t.after(async () => {
    for (const close of cleanup.splice(0).reverse()) await close()
  })
}

async function sessionView(t: TestContext, initialPath = "/", phone = false, transcriptLoaded = true) {
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost/" })
  // The app reads the phone width once, as it loads.
  if (phone) Object.assign(window, { matchMedia: (query: string) => ({ matches: query === "(max-width: 720px)", addEventListener() {}, removeEventListener() {} }) })
  const cleanup: (() => unknown | Promise<unknown>)[] = [() => window.close()]
  closeAfter(t, cleanup)
  const globals = { window, document: window.document, Event: window.Event, XMLHttpRequest: window.XMLHttpRequest, CustomEvent: window.CustomEvent,
    Element: window.Element, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLFormElement: window.HTMLFormElement,
    Node: window.Node, NodeFilter: window.NodeFilter, MutationObserver: window.MutationObserver, FormData: window.FormData,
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
  const server = await createServer({ configFile: "src/vite.config.ts", server: { middlewareMode: true }, appType: "custom" })
  cleanup.push(async () => {
    await server.close()
    // The Tailwind plugin keeps every dev server it was given, so a closed one is never freed. Drop the code it
    // transformed, which is most of what it holds.
    for (const environment of Object.values(server.environments)) environment.moduleGraph.invalidateAll()
  })
  testServers.set(window, server)
  const { SessionView, loadTranscript, preloadPromptInput } = await server.ssrLoadModule("/components/SessionView.tsx") as typeof import("../src/components/SessionView")
  const { Transcript } = await server.ssrLoadModule("/components/Transcript.tsx") as typeof import("../src/components/Transcript")
  // SessionView fetches the transcript when a session is chosen and these panels when they first open. Loading them
  // here lets a test see a session or a panel as soon as it is drawn.
  if (transcriptLoaded) await loadTranscript()
  await server.ssrLoadModule("/components/ArtifactPanel.tsx")
  await server.ssrLoadModule("/components/PullRequestPanel.tsx")
  const { BotsHome, BotSidebar } = await server.ssrLoadModule("/components/BotsPanel.tsx") as typeof import("../src/components/BotsPanel")
  const { OutcomeDetailPanel } = await server.ssrLoadModule("/components/OutcomesPanel.tsx") as typeof import("../src/components/OutcomesPanel")
  const { ProfilesSettings } = await server.ssrLoadModule("/components/ProfilesSettings.tsx") as typeof import("../src/components/ProfilesSettings")
  const { SessionExecutionSettings } = await server.ssrLoadModule("/components/SessionExecutionSettings.tsx") as typeof import("../src/components/SessionExecutionSettings")
  const { GitHubAccess } = await server.ssrLoadModule("/components/GitHubAccess.tsx") as typeof import("../src/components/GitHubAccess")
  const { AccountQueries } = await server.ssrLoadModule("/queries.tsx") as typeof import("../src/queries")
  const { timeoutManager } = await import("@tanstack/react-query")
  timeoutManager.setTimeoutProvider(queryTimers)
  const { createSessionTimeline } = await server.ssrLoadModule("/components/sessionTimeline.ts") as typeof import("../src/components/sessionTimeline")
  const { createRoot } = await import("react-dom/client")
  const container = document.querySelector("#root")!
  const root = createRoot(container)
  cleanup.push(() => act(async () => {
    root.unmount()
    await new Promise(resolve => setTimeout(resolve, 0))
  }))
  const submit = t.mock.fn<React.ComponentProps<typeof SessionView>["onSubmitPrompt"]>(async () => {})
  const startBacklog = t.mock.fn(async (_draft: NonNullable<Session["backlogDraft"]>) => {})
  const noop = () => {}
  const drafts = new Map<string | undefined, ComposerDraft>()
  const draftFor = (id?: string) => {
    if (!drafts.has(id)) drafts.set(id, new ComposerDraft())
    return drafts.get(id)!
  }
  let mode: "visible" | "hidden" = "visible"
  const show = (next: typeof mode) => { mode = next }
  const render = (modelsLoading: boolean, session: Session | null = null, harnesses: HarnessEntry[] = [], queuesFollowUps?: boolean, sessions: Session[] = [],
    overrides?: Partial<React.ComponentProps<typeof SessionView>>) => act(() => root.render(React.createElement(AccountQueries, null,
    React.createElement(MemoryRouter, { initialEntries: [initialPath] }, React.createElement(React.Activity, { mode, children: React.createElement(React.Suspense, { fallback: "Opening session…" }, React.createElement(SessionView, {
      key: session?.id, composerDraft: draftFor(session?.id),
      session, sessions, timeline: createSessionTimeline().snapshot(), approvals: [], harnesses, queuesFollowUps,
      models: modelsLoading ? [] : [{ id: "test-model", provider: "test" }], modelsLoading,
      selectedHarness: session?.harnessId ?? "", selectedModel: "test-model", mentionsEnabled: false,
      onSelectSession: noop, onViewBots: noop, onSkillInserted: noop, onManageRepositories: noop,
      onChangeHarness: noop, onChangeModel: noop, onSubmitPrompt: submit,
      hasRuns: false, onStartBacklog: startBacklog,
      onInterrupt: async () => {}, onCheckpoint: async () => {}, onSwitchHarness: async () => {},
      onDecideApproval: async () => {},
      ...overrides,
    })) })),
  )))
  const form = () => container.querySelector("form.composer")!
  const renderBots = (props: Partial<React.ComponentProps<typeof BotsHome>> = {}) => act(async () => root.render(React.createElement(AccountQueries, null, React.createElement(MemoryRouter, null,
    React.createElement(BotsHome, { accountId: "alex", sessions: [], toolsEnabled: true, onOpenSession: noop, ...props })))))
  const renderBotSidebar = (props: Partial<React.ComponentProps<typeof BotSidebar>> = {}) => act(async () => root.render(React.createElement(AccountQueries, null, React.createElement(MemoryRouter, null,
    React.createElement(BotSidebar, { accountId: "alex", botId: "scout", inChat: true, sessions: [], onOpenSession: noop, children: null, ...props })))))
  // `id` undefined leaves the page, keeping what the account has read.
  const renderOutcomePage = (id?: string) => act(async () => root.render(React.createElement(AccountQueries, null, React.createElement(MemoryRouter, null,
    id && React.createElement(OutcomeDetailPanel, { id, onBack: noop, onOpenSession: noop })))))
  const renderProfiles = (props: Partial<React.ComponentProps<typeof ProfilesSettings>> = {}) => act(() => root.render(
    React.createElement(ProfilesSettings, {
      profiles: {}, loadError: "", onChanged: noop, onRetry: noop, harnesses: [], models: [], modelsError: "", ...props,
    }),
  ))
  type PersonalDefaultsProps = React.ComponentProps<typeof PersonalSessionDefaults>
  const renderPersonalDefault = async (props: PersonalDefaultsProps) => {
    const { PersonalSessionDefaults } = await server.ssrLoadModule("/components/PersonalSessionDefaults.tsx") as typeof import("../src/components/PersonalSessionDefaults")
    await act(() => root.render(React.createElement(PersonalSessionDefaults, props)))
  }
  const renderScopedPersonalDefault = async (load: () => Promise<{ harnesses: HarnessEntry[]; defaults: NonNullable<PersonalDefaultsProps["defaults"]>; yoloAllowed?: boolean }>) => {
    const { harnessCatalogAllowsYolo, useScopedCatalog } = await server.ssrLoadModule("/catalogRefresh.ts") as typeof import("../src/catalogRefresh")
    const { ApprovalRequest } = await server.ssrLoadModule("/components/ApprovalRequest.tsx") as typeof import("../src/components/ApprovalRequest")
    const { PersonalSessionDefaults } = await server.ssrLoadModule("/components/PersonalSessionDefaults.tsx") as typeof import("../src/components/PersonalSessionDefaults")
    const onLoad = () => {}
    function ScopedDefault({ account, models, gatewayRevision, approval }: Pick<PersonalDefaultsProps, "account" | "models"> & {
      gatewayRevision?: string; approval?: React.ComponentProps<typeof ApprovalRequest>["approval"]
    }) {
      const { catalog, failed, refresh, markFailed } = useScopedCatalog(load, onLoad, account.id)
      React.useEffect(() => { void refresh().catch(markFailed) }, [refresh, markFailed, gatewayRevision])
      return React.createElement(React.Fragment, null,
        React.createElement(PersonalSessionDefaults, {
          account, models, onAccountChange: noop, harnesses: catalog?.harnesses ?? [], defaults: catalog?.defaults,
          defaultLoading: !catalog && !failed, defaultError: failed,
        }),
        approval && React.createElement(ApprovalRequest, { approval, yoloAllowed: harnessCatalogAllowsYolo(catalog), onDecide: async () => {} }),
      )
    }
    return (props: React.ComponentProps<typeof ScopedDefault>) => act(() => root.render(React.createElement(ScopedDefault, props)))
  }
  const renderGitHub = () => act(() => root.render(React.createElement(GitHubAccess, { workspace: true })))
  const renderGitLab = async (workspace: boolean) => {
    const { GitProviderAccess, gitProviders } = await server.ssrLoadModule("/components/GitProviderAccess.tsx") as typeof import("../src/components/GitProviderAccess")
    await act(() => root.render(React.createElement(GitProviderAccess, { provider: gitProviders[0], workspace })))
  }
  const renderTeams = async (key = "teams") => {
    const { default: MicrosoftTeams } = await server.ssrLoadModule("/components/MicrosoftTeams.tsx") as typeof import("../src/components/MicrosoftTeams")
    await act(() => root.render(React.createElement(MicrosoftTeams, { key })))
  }
  const renderTeamsAccount = async () => {
    const { ChatSurfaceAccess } = await server.ssrLoadModule("/components/ChatSurfaceAccount.tsx") as typeof import("../src/components/ChatSurfaceAccount")
    await act(() => root.render(React.createElement(ChatSurfaceAccess, { surface: "teams", name: "Microsoft Teams" })))
  }
  const renderSandboxes = () => act(() => root.render(React.createElement(SessionExecutionSettings)))
  const renderCustomizations = async (hasAccount: boolean, children: React.ReactNode = null) => {
    const { Customizations } = await server.ssrLoadModule("/components/Customizations.tsx") as typeof import("../src/components/Customizations")
    await act(() => root.render(React.createElement(MemoryRouter, null,
      React.createElement(Customizations, { section: "knowledge", hasAccount, children }))))
  }
  // The phone menu's state lives outside the Sidebar's props, as in the app, so these two set it before the render.
  const renderSidebar = async ({ mobileOpen = false, mobileGroup, ...props }: Pick<React.ComponentProps<typeof Sidebar>, "account" | "activeTab" | "onSelectTab">
    & Partial<Pick<React.ComponentProps<typeof Sidebar>, "collapsed" | "onToggle" | "onSelectSession" | "sessions" | "folders">>
    & { mobileOpen?: boolean; mobileGroup?: string }) => {
    const { Sidebar } = await server.ssrLoadModule("/components/Sidebar.tsx") as typeof import("../src/components/Sidebar")
    const { AccountQueries } = await server.ssrLoadModule("/queries.tsx") as typeof import("../src/queries")
    const menu = await server.ssrLoadModule("/mobileMenu.ts") as typeof import("../src/mobileMenu")
    await act(() => {
      if (mobileOpen) menu.openMobileMenu(mobileGroup)
      else menu.closeMobileMenu()
      root.render(React.createElement(MemoryRouter, null, React.createElement(AccountQueries, null, React.createElement(Sidebar, {
        collapsed: true, onToggle: noop, onOpenSlackConnection: noop,
        folders: [], onOrganized: async () => {}, sessions: [], activeSessionId: null, onSelectSession: noop, onOpenBotSession: noop,
        onDeleteSession: async () => {}, onTogglePinSession: async () => {}, onAcknowledgeSessions: async () => {},
        onMoveSessionToFolder: async () => {}, ...props,
      }))))
    })
    return menu
  }
  const renderSettings = async (props: Pick<React.ComponentProps<typeof Settings>, "account" | "section" | "peopleTab" | "onSelectSection">) => {
    const { default: Settings } = await server.ssrLoadModule("/components/Settings.tsx") as typeof import("../src/components/Settings")
    await act(() => root.render(React.createElement(AccountQueries, null, React.createElement(Settings, {
      onAccountChange: noop, onGatewayChange: noop, harnesses: [], models: [], modelsError: "", profileError: "",
      onProfilesChange: noop, onRetryProfiles: noop, onCatalogChange: async () => {}, onModelsChange: async () => {}, onOpenSession: noop,
      collapsed: false, onReplaceSection: noop, defaultLoading: false, defaultError: false, modelLoadFailed: false, ...props,
    }))))
  }
  const renderBoard = async (props: Partial<React.ComponentProps<typeof KanbanBoard>>) => {
    const { KanbanBoard } = await server.ssrLoadModule("/components/KanbanBoard.tsx") as typeof import("../src/components/KanbanBoard")
    await act(() => root.render(React.createElement(MemoryRouter, null, React.createElement(KanbanBoard, {
      sessions: [], folders: [], harnesses: [], models: [], modelsLoading: false, modelError: "", signedIn: true,
      scope: { kind: "all" }, search: "", harnessFilter: null,
      onSelectScope: noop, onSearchChange: noop, onHarnessFilterChange: noop, onClearFilters: noop,
      onOpenSession: noop, onOrganized: async () => {}, onFolderCreated: noop, onAction: noop, onDeleteSession: noop,
      ...props,
    }))))
  }
  return { show, window, container, form, render, loadTranscript, preloadPromptInput, renderBots, renderBotSidebar, renderOutcomePage, renderProfiles, renderPersonalDefault, renderScopedPersonalDefault, renderGitHub, renderGitLab, renderTeams, renderTeamsAccount, renderSandboxes, renderSettings, renderSidebar, renderCustomizations, renderBoard, submit, startBacklog, createSessionTimeline, Transcript }
}

test("Customizations explains why Knowledge is unavailable without an account and still offers MCPs", async t => {
  const { container, renderCustomizations } = await sessionView(t)
  await renderCustomizations(false)

  assert.equal(container.querySelector("h1")?.textContent, "Knowledge")
  assert.match(container.textContent ?? "", /Knowledge requires an account/)
  assert.equal(container.querySelector('a[href="/customizations/mcp"]')?.textContent, "MCPs")

  assert.equal(container.querySelector('a[href="/customizations/agents"]')?.textContent, "Agents")
  await renderCustomizations(true, React.createElement("h1", null, "Your saved knowledge"))
  assert.equal(container.querySelector("h1")?.textContent, "Your saved knowledge")
  assert.doesNotMatch(container.textContent ?? "", /Knowledge requires an account/)
})

test("Customizations opens from the sidebar footer, not the main navigation", async t => {
  const { container, renderSidebar } = await sessionView(t)
  const account = { id: "alex", name: "Alex", email: "alex@example.test", teamId: null, role: "member", signIn: null, mode: "dev" } as const
  const onSelectTab = t.mock.fn()
  await renderSidebar({ account, activeTab: "sessions", onSelectTab })

  const main = container.querySelector('nav[aria-label="Main navigation"]')!
  assert.deepEqual([...main.querySelectorAll(".rail-button")].map(button => button.getAttribute("aria-label")),
    ["Sessions", "Bots", "Automations", "Notifications"])
  assert.deepEqual([...container.querySelectorAll("footer .rail-button")].map(button => button.getAttribute("aria-label")),
    ["Customizations"])
  const entry = container.querySelector<HTMLButtonElement>('footer button[aria-label="Customizations"]')
  assert.ok(entry)
  await act(async () => entry.click())
  assert.deepEqual(onSelectTab.mock.calls.map(call => call.arguments), [["customizations"]])
  await renderSidebar({ account, activeTab: "customizations", onSelectTab })
  assert.equal(entry.getAttribute("aria-current"), "page")
})

test("the avatar menu opens Settings through the sidebar navigation", async t => {
  const { window, container, renderSidebar } = await sessionView(t)
  const account = { id: "alex", name: "Alex", email: "alex@example.test", teamId: null, role: "member", signIn: null, mode: "dev" } as const
  const onSelectTab = t.mock.fn()
  await renderSidebar({ account, activeTab: "sessions", onSelectTab })

  const avatar = container.querySelector<HTMLButtonElement>('button[aria-label="Account, Alex"]')!
  await act(() => avatar.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })))
  const settings = window.document.querySelector<HTMLElement>('[role="menuitem"]')!
  assert.equal(settings.textContent, "Settings")
  await act(() => settings.click())
  assert.deepEqual(onSelectTab.mock.calls.map(call => call.arguments), [["settings"]])
})

test("the same rail logo collapses and expands the session pane without navigating", async t => {
  const { container, renderSidebar } = await sessionView(t)
  const onToggle = t.mock.fn()
  const onSelectSession = t.mock.fn()
  const props = { activeTab: "sessions", onSelectTab() {}, onToggle, onSelectSession } as const
  const pane = () => container.querySelector('nav[aria-label="Sessions"]')
  await renderSidebar({ ...props, collapsed: false })
  const logo = container.querySelector<HTMLButtonElement>('.sidebar-rail button[aria-label="Collapse sidebar"]')
  assert.ok(logo)
  assert.ok(logo.querySelector("img"))
  assert.equal(logo.getAttribute("aria-expanded"), "true")
  assert.ok(pane())
  await act(async () => logo.click())

  await renderSidebar({ ...props, collapsed: true })
  assert.equal(container.querySelector('.sidebar-rail button[aria-label="Expand sidebar"]'), logo)
  assert.equal(logo.getAttribute("aria-expanded"), "false")
  assert.equal(pane(), null)
  await act(async () => logo.click())
  assert.equal(onToggle.mock.callCount(), 2)
  assert.equal(onSelectSession.mock.callCount(), 0)
})

test("the mobile drawer's logo includes its visible brand in the accessible name", async t => {
  const { window, renderSidebar } = await sessionView(t)
  await renderSidebar({ activeTab: "sessions", onSelectTab() {}, mobileOpen: true })

  const logo = window.document.querySelector('.mobile-sidebar button[aria-label="Moyai: Collapse sidebar"]')
  assert.ok(logo)
  assert.equal(logo.textContent, "Moyai")
  assert.equal(logo.getAttribute("aria-expanded"), "true")
})

test("the mobile drawer offers every destination and does not raise the keyboard", async t => {
  const { window, renderSidebar } = await sessionView(t)
  const account = { id: "alex", name: "Alex", email: "alex@example.test", teamId: null, role: "member", signIn: null, mode: "dev" } as const
  const onSelectTab = t.mock.fn()
  await renderSidebar({ account, activeTab: "board", onSelectTab, mobileOpen: true })

  const drawer = window.document.querySelector(".mobile-sidebar")!
  const places = [...drawer.querySelectorAll<HTMLButtonElement>(".mobile-places button")]
  assert.deepEqual(places.map(button => button.textContent), ["New session", "Bots", "Automations", "Notifications", "Board", "Customizations"])
  assert.equal(drawer.querySelector(".mobile-places [aria-current]")?.textContent, "Board")
  assert.ok(drawer.querySelector('[aria-label="Search sessions"]'), "the session list is there on the board too")
  assert.notEqual(window.document.activeElement?.tagName, "INPUT")
  await act(() => drawer.querySelector<HTMLButtonElement>('.mobile-sidebar-foot [aria-label="Settings"]')!.click())
  assert.deepEqual(onSelectTab.mock.calls.map(call => call.arguments[0]), ["settings"])
})

test("opening and closing the phone menu leaves the page behind it alone", async t => {
  const { window, renderSidebar } = await sessionView(t)
  const menu = await renderSidebar({ activeTab: "sessions", onSelectTab() {} })
  const page = window.document.querySelector<HTMLElement>("#root")!
  const drawer = () => window.document.querySelector(".mobile-sidebar")
  assert.equal(drawer(), null)
  // The menu opens without its parent rendering again: the app above it holds none of this state.
  await act(() => menu.openMobileMenu())
  assert.ok(drawer())
  // The dialog turns pointer events off on body, which everything inherits. The page is marked to keep its own value.
  assert.equal(window.document.body.style.pointerEvents, "none")
  assert.ok(page.classList.contains("behind-modal"))
  // The mark must outlast body's change on the way out, or the whole page would be restyled once more.
  const bodyWhenUnmarked: string[] = []
  const remove = page.classList.remove.bind(page.classList)
  page.classList.remove = (...names: string[]) => { bodyWhenUnmarked.push(window.document.body.style.pointerEvents); remove(...names) }
  await act(() => menu.closeMobileMenu())
  assert.equal(drawer(), null)
  assert.deepEqual(bodyWhenUnmarked, [""])
  assert.equal(page.classList.contains("behind-modal"), false)

  const shared = readFileSync(new URL("../src/components/management.css", import.meta.url), "utf8")
  assert.match(shared, /^#root\.behind-modal \{ pointer-events: auto; \}$/m, "the marked page keeps its pointer events")
  assert.match(shared, /^#root\.behind-modal :is\(\.app-alerts, \.action-toast\) \{ pointer-events: none; \}$/m, "alerts stack above the scrim, so they are turned off by name")
  const css = readFileSync(new URL("../src/components/sidebar.css", import.meta.url), "utf8")
  assert.match(css, /\.mobile-sidebar \{[^}]*pointer-events: auto;/, "the menu does not inherit body's value either")
})

test("on a phone the closed menu draws no session rows, and opening it draws them all", async t => {
  const { window, container, renderSidebar } = await sessionView(t, "/", true)
  const now = new Date().toISOString()
  const sessions = Array.from({ length: 300 }, (_, index) => SessionSchema.parse({
    id: `session-${index}`, userId: "alex", title: `Session ${index}`, harnessId: "claude-code", modelId: "test-model",
    blueprintId: "portable-default", status: "idle", createdAt: now, updatedAt: now, lastActiveAt: now,
  }))
  const props = { activeTab: "sessions" as const, onSelectTab() {}, sessions, collapsed: false }
  const rows = () => window.document.querySelectorAll(".session-title").length
  await renderSidebar({ ...props, mobileOpen: false })
  assert.equal(rows(), 0)
  // The closed menu is an empty landmark. Today that is 1 element: raise the limit only for something every page needs.
  assert.ok(container.querySelectorAll("*").length <= 5, `the closed menu drew ${container.querySelectorAll("*").length} elements`)
  await renderSidebar({ ...props, mobileOpen: true })
  assert.equal(rows(), sessions.length)
  await renderSidebar({ ...props, mobileOpen: false })
  assert.equal(rows(), 0, "closing the menu takes its rows away again")
})

test("a Home link opens the menu on its group even after an unrelated search", async t => {
  const { window, renderSidebar } = await sessionView(t)
  const now = new Date().toISOString()
  const sessions = [SessionSchema.parse({
    id: "asking", userId: "alex", title: "Pick a folder", needsYou: "Pick one", harnessId: "claude-code", modelId: "test-model",
    blueprintId: "portable-default", status: "idle", createdAt: now, updatedAt: now, lastActiveAt: now,
  })]
  const props = { activeTab: "sessions" as const, onSelectTab() {}, sessions }
  const field = () => window.document.querySelector<HTMLInputElement>('.mobile-sidebar [aria-label="Search sessions"]')!
  const group = () => window.document.querySelector('.mobile-sidebar [data-group="Needs you"]')
  await renderSidebar({ ...props, mobileOpen: true })
  await act(() => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(field(), "unrelated")
    field().dispatchEvent(new window.Event("input", { bubbles: true }))
  })
  assert.equal(group(), null)
  await renderSidebar({ ...props, mobileOpen: false })
  await renderSidebar({ ...props, mobileOpen: true, mobileGroup: "Needs you" })
  assert.equal(field().value, "")
  assert.ok(group())
})

test("Home's working link lists running sessions that are pinned or in a project", async t => {
  const { window, renderSidebar } = await sessionView(t)
  const now = new Date().toISOString()
  const session = (id: string, extra: object) => SessionSchema.parse({
    id, userId: "alex", title: id, harnessId: "claude-code", modelId: "test-model", blueprintId: "portable-default",
    status: "running", createdAt: now, updatedAt: now, lastActiveAt: now, ...extra,
  })
  const props = { activeTab: "sessions" as const, onSelectTab() {}, folders: [{ id: "folder", name: "Project" }], sessions: [
    session("Pinned run", { pinned: true }), session("Project run", { folderId: "folder" }), session("Quiet", { status: "idle" })] }
  const titles = () => [...window.document.querySelectorAll(".mobile-sidebar .session-title")].map(title => title.textContent).sort()
  await renderSidebar({ ...props, mobileOpen: false })
  await renderSidebar({ ...props, mobileOpen: true, mobileGroup: "Working" })
  assert.deepEqual(titles(), ["Pinned run", "Project run"])
  await act(() => window.document.querySelector<HTMLButtonElement>(".mobile-sidebar .session-filter-clear")!.click())
  assert.ok(titles().includes("Quiet"))
})

test("a Home link opens the sections it leads to, even ones closed by hand earlier", async t => {
  const { window, renderSidebar } = await sessionView(t)
  const now = new Date().toISOString()
  const session = (id: string, extra: object) => SessionSchema.parse({
    id, userId: "alex", title: id, harnessId: "claude-code", modelId: "test-model", blueprintId: "portable-default",
    status: "idle", createdAt: now, updatedAt: now, lastActiveAt: now, ...extra,
  })
  const props = { activeTab: "sessions" as const, onSelectTab() {}, sessions: [
    session("Asking", { needsYou: "Pick one" }), session("Pinned run", { status: "running", pinned: true }), session("Run", { status: "running" })] }
  const open = () => Object.fromEntries([...window.document.querySelectorAll<HTMLDetailsElement>(".mobile-sidebar details[data-group]")]
    .map(section => [section.dataset.group, section.open]))
  await renderSidebar({ ...props, mobileOpen: true })
  for (const summary of window.document.querySelectorAll<HTMLElement>(".mobile-sidebar details[data-group] summary")) act(() => summary.click())
  // The browser reports each toggle after the click, as an event of its own.
  await act(() => new Promise<void>(resolve => setTimeout(resolve)))
  await renderSidebar({ ...props, mobileOpen: false })
  await renderSidebar({ ...props, mobileOpen: true })
  assert.deepEqual(open(), { Pinned: false, "Needs you": false, Working: false })
  await renderSidebar({ ...props, mobileOpen: false })
  await renderSidebar({ ...props, mobileOpen: true, mobileGroup: "Needs you" })
  assert.deepEqual(open(), { Pinned: false, "Needs you": true, Working: false })
  // The working link lists only running work, under the sections it is filed in.
  await renderSidebar({ ...props, mobileOpen: false })
  await renderSidebar({ ...props, mobileOpen: true, mobileGroup: "Working" })
  assert.deepEqual(open(), { Pinned: true, Working: true })
})

test("the board says why a session needs you, opens or acknowledges it from the card, and folds long finished work", async t => {
  const patches: object[] = []
  t.mock.method(globalThis, "fetch", async (_path: string, init?: RequestInit) => {
    if (init?.method === "PATCH") patches.push(JSON.parse(String(init.body)))
    return Response.json({ ok: true })
  })
  const { container, renderBoard } = await sessionView(t, "/board")
  const now = new Date().toISOString()
  const session = (id: string, extra: object = {}) => SessionSchema.parse({
    id, title: `Task ${id}`, userId: "alex", harnessId: "codex", blueprintId: "test", modelId: "gpt", latestEventSeq: 2,
    lastUserMessage: { at: now, text: "Go" }, createdAt: now, updatedAt: now, lastActiveAt: now, ...extra,
  })
  const onOpenSession = t.mock.fn()
  await renderBoard({ onOpenSession, sessions: [
    session("asked", { needsYou: "Pick a region", pullRequests: [{ repository: "example/web", prNumber: 7, branch: "work", status: "merged" }] }),
    ...Array.from({ length: 8 }, (_, i) => session(`finished-${i}`)),
  ] })
  const columns = [...container.querySelectorAll(".kanban-column")]
  assert.deepEqual(columns.map(column => column.getAttribute("aria-label")), ["Needs you", "Working", "Open PRs", "Finished"])
  assert.equal(columns[0].querySelector(".kanban-card-reason")?.textContent, "Pick a region")
  assert.match(columns[0].querySelector(".kanban-pr")!.textContent!, /example\/web#7 merged/)
  await act(async () => columns[0].querySelector<HTMLButtonElement>('[aria-label="Open Task asked"]')!.click())
  assert.deepEqual(onOpenSession.mock.calls.map(call => call.arguments), [["asked"]])
  await act(async () => columns[0].querySelector<HTMLButtonElement>('[aria-label="Acknowledge: Task asked"]')!.click())
  assert.deepEqual(patches, [{ acknowledge: "Pick a region" }])

  assert.equal(columns[3].querySelectorAll(".kanban-card").length, 6)
  await clickButton(container, "Show 2 more")
  assert.equal(columns[3].querySelectorAll(".kanban-card").length, 8)
})

test("a board column draws its first cards, then more as the reader nears the last one, and a card builds its menu on first use", async t => {
  const { container, renderBoard } = await sessionView(t, "/board")
  const watching: { target: Element; notify(entries: object[]): void }[] = []
  Object.assign(globalThis, { IntersectionObserver: class {
    constructor(private notify: (entries: object[]) => void) {}
    observe(target: Element) { watching.push({ target, notify: this.notify }) }
    disconnect() { watching.splice(0, watching.length, ...watching.filter(item => item.notify !== this.notify)) }
  } })
  t.after(() => { Reflect.deleteProperty(globalThis, "IntersectionObserver") })
  const at = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()
  const times = Array.from({ length: 60 }, (_, i) => at(i + 1))
  // Each call parses the list again, the way every update from the server brings new objects.
  const listed = (renamed?: number) => times.map((time, i) => SessionSchema.parse({
    id: `pr-${i}`, title: i === renamed ? "Renamed" : `Task pr-${i}`, titleEdited: true, userId: "alex", harnessId: "codex", blueprintId: "test", modelId: "gpt",
    latestEventSeq: 2, lastUserMessage: { at: time, text: "Go" }, createdAt: time, updatedAt: time, lastActiveAt: time,
    pullRequests: [{ repository: "example/web", prNumber: i, branch: "work", status: "open" }],
  }))
  const harnesses: HarnessEntry[] = []
  const onAction = t.mock.fn()
  await renderBoard({ harnesses, onAction, sessions: listed() })
  const column = container.querySelector('.kanban-column[aria-label="Open PRs"]')!
  const cards = () => [...column.querySelectorAll(".kanban-card")]
  assert.equal(cards().length, 16)
  assert.equal(column.querySelector(".kanban-column-count")?.textContent, "60", "the count is of every card, drawn or not")
  assert.equal(column.querySelector(".kanban-column-body .sr-only")?.textContent, "44 more below")
  assert.equal(column.querySelector(".kanban-column-body")?.lastElementChild, column.querySelector(".kanban-column-body .sr-only"))
  const more = () => column.querySelector(".kanban-column-body .sr-only")
  assert.deepEqual(watching.map(item => item.target), [cards()[11], cards()[15]], "the card a few before the last one drawn is watched, and the last one")
  await act(async () => watching[0].notify([{ isIntersecting: false }]))
  assert.equal(cards().length, 16)
  // The last card drawn leaves the column, and the one that takes its place is watched.
  await renderBoard({ harnesses, onAction, sessions: listed().filter(session => session.id !== "pr-15") })
  assert.equal(cards()[15].querySelector(".kanban-card-title")?.textContent, "Task pr-16")
  assert.deepEqual(watching.map(item => item.target), [cards()[11], cards()[15]])
  await renderBoard({ harnesses, onAction, sessions: listed() })
  assert.deepEqual(watching.map(item => item.target), [cards()[11], cards()[15]])
  await act(async () => watching[0].notify([{ isIntersecting: true }]))
  assert.equal(cards().length, 48)
  assert.deepEqual(watching.map(item => item.target), [cards()[43], cards()[47]])

  // An update that changes one session redraws that card and no other.
  const drawn = t.mock.method(Date.prototype, "toLocaleString")
  await renderBoard({ harnesses, onAction, sessions: listed() })
  assert.equal(drawn.mock.callCount(), 0)
  await renderBoard({ harnesses, onAction, sessions: listed(3) })
  assert.equal(drawn.mock.callCount(), 1)
  assert.equal(cards()[3].querySelector(".kanban-card-title")?.textContent, "Renamed")
  drawn.mock.restore()

  await act(async () => watching[0].notify([{ isIntersecting: true }]))
  assert.equal(cards().length, 60)
  assert.equal(watching.length, 0, "nothing is left to draw")
  assert.equal(more(), null)
  // Other filters make another list, which starts from its first cards again.
  await renderBoard({ harnesses, onAction, sessions: listed(3), search: "task" })
  assert.equal(cards().length, 16)
  await renderBoard({ harnesses, onAction, sessions: listed(3) })

  const trigger = (id: number) => column.querySelector<HTMLButtonElement>(`[aria-label="Actions for Task pr-${id}"]`)!
  const menuItems = () => [...document.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')]
  assert.equal(trigger(0).getAttribute("aria-haspopup"), "menu")
  assert.equal(trigger(0).getAttribute("aria-expanded"), "false")
  assert.equal(trigger(0).hasAttribute("data-state"), false, "the menu behind the button is not built yet")
  await act(async () => trigger(0).dispatchEvent(new window.MouseEvent("click", { bubbles: true, detail: 1 })))
  assert.equal(trigger(0).getAttribute("aria-expanded"), "true")
  assert.deepEqual(menuItems().map(item => item.textContent), ["Open session", "Mark done", "Rename session", "Move to project", "Sync with Slack", "Delete session"])
  await act(async () => menuItems()[2].click())
  assert.deepEqual(onAction.mock.calls.map(call => call.arguments[0].kind), ["Rename session"])
  assert.equal(document.querySelector('[role="menu"]'), null)

  // Opened from the keyboard, a menu that was not built yet still starts on its first item, and Escape returns to its button.
  for (const [id, open] of [
    [1, () => trigger(1).dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }))],
    [2, () => trigger(2).click()],
  ] as const) {
    trigger(id).focus()
    await act(async () => { open() })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    assert.equal(document.activeElement, menuItems()[0], "focus is on the first item")
    assert.equal(document.activeElement?.textContent, "Open session")
    await act(async () => { document.querySelector('[role="menu"]')!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })) })
    assert.equal(document.querySelector('[role="menu"]'), null)
    assert.equal(document.activeElement, trigger(id))
  }
})

test("a board task waits for the personal profile and submits its harness and model", async t => {
  const requests: object[] = []
  t.mock.method(globalThis, "fetch", async (path: string, init?: RequestInit) => {
    if (path === "/api/sharing-groups") return Response.json(sharingGroups)
    if (path === "/api/sessions" && init?.method === "POST") {
      requests.push(JSON.parse(String(init.body)))
      return Response.json({ session: { id: "task", title: "Review the release" } })
    }
    return Response.json({})
  })
  const { window, container, renderBoard } = await sessionView(t, "/board")
  const modelId = "openai/gpt-5.5"
  const organization = { harnessId: "claude-code", modelId: "claude-opus" }
  const props = {
    harnesses: [computerHarness("claude-code"), computerHarness("codex")],
    models: [organization.modelId, modelId].map(id => ({ id, provider: "test" })),
  }
  await renderBoard({ ...props, defaults: organization, personalDefaultStatus: "loading" })
  await clickButton(container, "New task")
  const input = document.querySelector<HTMLTextAreaElement>("#kanban-new-task textarea")!
  await act(() => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(input, "Review the release")
    input.dispatchEvent(new window.Event("input", { bubbles: true }))
  })
  const start = () => document.querySelector<HTMLButtonElement>('button[form="kanban-new-task"]')!
  assert.equal(start().disabled, true)
  await renderBoard({ ...props, defaults: { harnessId: "codex", modelId } })
  assert.equal(start().disabled, false)
  await act(async () => start().click())
  assert.deepEqual(requests.map(request => ({ ...request, operationKey: undefined })), [{
    prompt: "Review the release", harnessId: "codex", modelId, operationKey: undefined, folderId: null,
  }])
})

test("an attachment chip opens rendered Markdown and switches to the source", async t => {
  const largeId = crypto.randomUUID()
  const source = "# Release notes\n\n- Includes `previews`\n\n[Visit details](#details)\n\n## Details\n\n<details><summary>Expand</summary>More text</details>\n\n<script>bad()</script>"
  t.mock.method(globalThis, "fetch", async (input: string) =>
    input.endsWith(largeId) ? new Response("# Large file\n\n" + "long line\n".repeat(70_000) + "End marker")
      : input.includes("/pull-request?") ? Response.json({ error: "GitHub is unavailable." }, { status: 502 })
      : input.includes("/artifacts/") ? new Response(source) : Response.json({ bots: [] }))
  const { window, container, render, createSessionTimeline } = await sessionView(t)
  const now = new Date().toISOString()
  const session = SessionSchema.parse({
    id: "artifact-session", userId: "alex", title: "Release notes", harnessId: "claude-code", modelId: "test-model",
    blueprintId: "portable-default", status: "paused", createdAt: now, updatedAt: now, lastActiveAt: now,
    pullRequests: [{ repository: "example/repo", prNumber: 1, branch: "feature/notes", status: "open" }],
  })
  const event: SessionEvent = {
    id: crypto.randomUUID(), sessionId: session.id, runId: null, seq: 1, createdAt: now, kind: "artifact_published",
    payload: { id: crypto.randomUUID(), name: "notes.md", path: "docs/notes.md", size: 36 },
  }
  const large: SessionEvent = { ...event, seq: 2, id: crypto.randomUUID(), payload: { id: largeId, name: "large.md", path: "docs/large.md", size: 700_000 } }
  await render(false, session, [], undefined, [], { timeline: createSessionTimeline([event, large]).snapshot() })
  const pullRequestToggle = container.querySelector<HTMLButtonElement>('[title="Read this session’s pull requests"]')!
  await act(async () => pullRequestToggle.click())
  assert.match(container.querySelector(".pull-request-panel [role=alert]")!.textContent!, /GitHub is unavailable/)
  await act(async () => container.querySelector<HTMLButtonElement>(".publication-chip")!.click())
  assert.equal(pullRequestToggle.getAttribute("aria-expanded"), "false")
  const panel = container.querySelector(".artifact-panel")!
  assert.equal(panel.querySelector("h1")?.textContent, "Release notes")
  assert.equal(panel.querySelector("li code")?.textContent, "previews")
  assert.equal(panel.querySelector("details summary")?.textContent, "Expand")
  assert.equal(panel.querySelector("script"), null)
  const heading = panel.querySelector<HTMLElement>("#document-heading-details")!
  const scroll = t.mock.method(heading, "scrollIntoView", () => {})
  await act(async () => panel.querySelector<HTMLAnchorElement>('[href="#details"]')!.click())
  assert.equal(scroll.mock.callCount(), 1)
  const scrollContainer = panel.querySelector<HTMLElement>(".artifact-content")!
  scrollContainer.scrollTop = 300
  const chips = container.querySelectorAll<HTMLButtonElement>(".publication-chip")
  await act(async () => chips[1].click())
  assert.match(panel.querySelector('[role="tabpanel"]:not([hidden])')?.textContent ?? "", /Showing the first part/)
  assert.doesNotMatch(panel.querySelector('[role="tabpanel"]:not([hidden])')?.textContent ?? "", /End marker/)
  const selected = panel.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')!
  assert.equal(selected.textContent, "large.md")
  await act(() => selected.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })))
  assert.equal(window.document.activeElement?.textContent, "notes.md")
  assert.equal(scrollContainer.scrollTop, 300)
  await act(async () => panel.querySelector<HTMLButtonElement>('[aria-label="Show raw Markdown"]')!.click())
  assert.match(panel.querySelector("pre")?.textContent ?? "", /^# Release notes/)
  await act(async () => panel.querySelector<HTMLButtonElement>('[aria-label="Collapse panel"]')!.click())
  assert.equal(container.querySelector(".artifact-panel-slot:not([hidden]) .artifact-panel"), null)
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
  assert.equal(window.document.activeElement, chips[1])
  await act(async () => chips[0].click())
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Open a file"]')!.click())
  const picker = container.querySelector('aside[aria-label="Workspace"]')!
  assert.match(picker.textContent ?? "", /Latest edits by file/)
  const existing = Array.from(picker.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(tab => tab.textContent === "notes.md")!
  await act(async () => existing.click())
  assert.ok(container.querySelector(".artifact-panel-slot:not([hidden]) .artifact-panel"))
})

test("a shared video fetches nothing until it is within a screen of the view, and taking its size moves no one's place", async t => {
  const { container, render, createSessionTimeline } = await sessionView(t)
  const near: { node: Element; options?: IntersectionObserverInit; notify: (entries: object[]) => void }[] = []
  const sized: { node: Element; notify: () => void; watching: boolean }[] = []
  Object.assign(globalThis, {
    ResizeObserver: class {
      private entries: typeof sized = []
      constructor(private notify: () => void) {}
      observe(node: Element) { const entry = { node, notify: this.notify, watching: true }; this.entries.push(entry); sized.push(entry) }
      disconnect() { for (const entry of this.entries) entry.watching = false }
    },
    IntersectionObserver: class {
      constructor(private notify: (entries: object[]) => void, private options?: IntersectionObserverInit) {}
      observe(node: Element) { near.push({ node, options: this.options, notify: this.notify }) }
      disconnect() {}
    },
  })
  t.after(() => { Reflect.deleteProperty(globalThis, "ResizeObserver"); Reflect.deleteProperty(globalThis, "IntersectionObserver") })
  const now = new Date().toISOString()
  const session = SessionSchema.parse({
    id: "shared-video", userId: "alex", title: "Demo", harnessId: "claude-code", modelId: "test-model",
    blueprintId: "chat", status: "idle", createdAt: now, updatedAt: now, lastActiveAt: now,
  })
  const files = Array.from({ length: 8 }, () => ({ name: `${crypto.randomUUID()}.mp4`, kind: "video", mimeType: "video/mp4", size: 2048, filename: "demo.mp4" }))
  const events: SessionEvent[] = [
    ...files.map((file, index): SessionEvent => ({ id: `shown-${index}`, sessionId: session.id, runId: "run", seq: index + 1, createdAt: now, kind: "shared_file", payload: file })),
    { id: "answer", sessionId: session.id, runId: "run", seq: 9, createdAt: now, kind: "assistant_message", payload: { text: "Here they are." } },
  ]
  await render(false, session, [], undefined, [], { timeline: createSessionTimeline(events).snapshot() })
  const videos = [...container.querySelectorAll<HTMLVideoElement>(".transcript video")]
  assert.deepEqual(videos.map(video => video.getAttribute("src")), files.map(file => `/api/sessions/shared-video/media/${file.name}`))
  assert.deepEqual(videos.map(video => video.getAttribute("preload")), files.map(() => "none"))
  const region = container.querySelector<HTMLElement>(".transcript")!
  region.getBoundingClientRect = () => ({ top: 0 }) as DOMRect
  // A region 400px tall over 1300px of conversation rests on the latest message at 900.
  Object.defineProperty(region, "clientHeight", { configurable: true, value: 400 })
  Object.defineProperty(region, "scrollHeight", { configurable: true, value: 1300 })
  let top = 0
  Object.defineProperty(region, "scrollTop", { configurable: true, get: () => top,
    set: (value: number) => { top = Math.max(0, Math.min(value, region.scrollHeight - region.clientHeight)) } })
  const scrollTo = async (top: number) => {
    region.scrollTop = top
    await act(async () => { region.dispatchEvent(new window.Event("scroll")) })
  }
  /** Brings a video near at one height, then gives it its real size at another. */
  const load = async (video: HTMLVideoElement, top: number, before: number, after: number, arrive = async () => {}) => {
    let box = { top, height: before }
    video.getBoundingClientRect = () => box as DOMRect
    // The conversation scrolls inside its own region, so nearness is judged against that region, a screen either way.
    const watch = near.find(entry => entry.node === video)!
    assert.equal(watch.options?.root, region)
    assert.equal(watch.options?.rootMargin, "100% 0px")
    await act(async () => watch.notify([{ isIntersecting: false }]))
    assert.equal(video.getAttribute("preload"), "none")
    await act(async () => watch.notify([{ isIntersecting: true }]))
    assert.equal(video.getAttribute("preload"), "metadata")
    const size = sized.find(entry => entry.node === video)!
    await act(async () => size.notify())
    await arrive()
    Object.defineProperty(video, "readyState", { configurable: true, value: 1 })
    box = { top, height: after }
    await act(async () => size.notify())
    return size
  }

  // The view starts out resting on the latest message.
  await scrollTo(900)
  // A video that cannot be played gives way to a short notice. Above a reader, the view follows by what that took away.
  await scrollTo(500)
  videos[6].closest("figure")!.getBoundingClientRect = () => ({ top: -300, height: 250 }) as DOMRect
  window.HTMLSpanElement.prototype.getBoundingClientRect = () => ({ top: -300, height: 20 }) as DOMRect
  await act(async () => { videos[6].dispatchEvent(new window.Event("error")) })
  Reflect.deleteProperty(window.HTMLSpanElement.prototype, "getBoundingClientRect")
  assert.match(container.querySelector(".transcript-body")!.textContent!, /Video unavailable/)
  assert.equal(region.scrollTop, 270)
  // Above a reader who has scrolled up, the view follows by as much as the video grew, since this page has no
  // scroll anchoring of its own. It is told once.
  await scrollTo(100)
  const first = await load(videos[0], -300, 150, 205)
  assert.equal(region.scrollTop, 155)
  assert.equal(first.watching, false)
  // A reader a little above the end is still reading, even when a shorter video brings the end within reach.
  await scrollTo(800)
  await load(videos[1], -300, 150, 115, async () => { Object.defineProperty(region, "scrollHeight", { configurable: true, value: 1210 }) })
  assert.equal(region.scrollTop, 765)
  Object.defineProperty(region, "scrollHeight", { configurable: true, value: 1300 })
  // On screen it moves nothing above the reader, and neither does one that reaches into the view from above.
  await load(videos[2], 40, 150, 260)
  assert.equal(region.scrollTop, 765)
  await load(videos[7], -100, 150, 205)
  assert.equal(region.scrollTop, 765)
  // Its size can arrive while the conversation is hidden. The place is kept when it is drawn again.
  await scrollTo(300)
  const hidden = await load(videos[3], -300, 150, 0)
  assert.equal(region.scrollTop, 300)
  assert.equal(hidden.watching, true)
  videos[3].getBoundingClientRect = () => ({ top: -300, height: 205 }) as DOMRect
  await act(async () => hidden.notify())
  assert.equal(region.scrollTop, 355)
  // A view resting on the latest message stays there, whichever way the video changed.
  await scrollTo(900)
  region.scrollTop = 700
  await load(videos[4], -300, 150, 60)
  assert.equal(region.scrollTop, 900)
  // That holds for a video first measured while hidden, whose earlier height is not known.
  region.scrollTop = 700
  await load(videos[5], -300, 0, 205)
  assert.equal(region.scrollTop, 900)
  // A video on screen is followed the moment its size arrives, ahead of any scroll event, unless the conversation is hidden.
  region.scrollTop = 700
  await act(async () => { videos[5].dispatchEvent(new window.Event("loadedmetadata")) })
  assert.equal(region.scrollTop, 900)
  // The page can grow under a resting view before a scroll event on its way is read. The view is short of the
  // end then, but no higher than it was put, so the reader has not moved up and it is still followed.
  Object.defineProperty(region, "scrollHeight", { configurable: true, value: 1355 })
  await act(async () => { region.dispatchEvent(new window.Event("scroll")) })
  await act(async () => { videos[5].dispatchEvent(new window.Event("loadedmetadata")) })
  assert.equal(region.scrollTop, 955)
  Object.defineProperty(region, "scrollHeight", { configurable: true, value: 1300 })
  // A scroll event from a hidden conversation, which has no height, says nothing about where the reader is.
  await scrollTo(300)
  Object.defineProperty(region, "scrollHeight", { configurable: true, value: 0 })
  Object.defineProperty(region, "clientHeight", { configurable: true, value: 0 })
  await scrollTo(0)
  Object.defineProperty(region, "scrollHeight", { configurable: true, value: 1300 })
  Object.defineProperty(region, "clientHeight", { configurable: true, value: 400 })
  region.scrollTop = 300
  await act(async () => { videos[5].dispatchEvent(new window.Event("loadedmetadata")) })
  assert.equal(region.scrollTop, 300)
  await scrollTo(900)
  region.scrollTop = 700
  Object.defineProperty(region, "clientHeight", { configurable: true, value: 0 })
  await act(async () => { videos[5].dispatchEvent(new window.Event("loadedmetadata")) })
  assert.equal(region.scrollTop, 700)
})

test("artifact links in the conversation open the viewer beside it", async t => {
  const [own, other] = [crypto.randomUUID(), crypto.randomUUID()]
  t.mock.method(globalThis, "fetch", async (input: string) => {
    const id = [own, other].find(id => input.endsWith("/api/artifacts/" + id))
    return Response.json(id ? { artifact_id: id, title: id === own ? "Own page" : "Other page", updated_at: null, visibility: "private",
      can_edit: false, shared_with: [], source: { format: "markdown", content: "Body" } } : { bots: [] })
  })
  const { container, render, createSessionTimeline } = await sessionView(t)
  Object.defineProperty(globalThis, "location", { configurable: true, value: window.location })
  Object.assign(globalThis, {
    ResizeObserver: class { observe() {} disconnect() {} }, IntersectionObserver: class { observe() {} disconnect() {} },
  })
  t.after(() => { for (const key of ["location", "ResizeObserver", "IntersectionObserver"]) Reflect.deleteProperty(globalThis, key) })
  const now = new Date().toISOString()
  const session = SessionSchema.parse({
    id: "linked-artifacts", userId: "alex", title: "Publish", harnessId: "claude-code", modelId: "test-model",
    blueprintId: "chat", status: "idle", createdAt: now, updatedAt: now, lastActiveAt: now,
  })
  const event = (seq: number, kind: SessionEvent["kind"], payload: SessionEvent["payload"]): SessionEvent => ({
    id: crypto.randomUUID(), sessionId: session.id, runId: null, seq, createdAt: now, kind, payload })
  // The transcript does not list pages that only a Slack message links to.
  const timeline = createSessionTimeline([
    event(1, "user_message", { text: "", slack: { channel: "C1", author: "Olivia", ts: "1.1", text: `[theirs](https://gateway.example/ui/artifact?id=${other})` } }),
    event(2, "assistant_message", { text: `[mine](http://localhost/artifacts/${own}) and [docs](https://example.com/artifacts/${own})` }),
  ]).snapshot()
  await render(false, session, [], undefined, [], { timeline })
  const click = async (text: string, init: MouseEventInit = {}) => {
    const link = [...container.querySelectorAll("a")].find(a => a.textContent === text)!
    const click = new window.MouseEvent("click", { bubbles: true, cancelable: true, ...init })
    await act(async () => { link.dispatchEvent(click) })
    return click.defaultPrevented
  }
  const viewer = () => container.querySelector(".artifact-viewer header strong")?.textContent

  assert.equal(await click("mine", { metaKey: true }), false)
  assert.equal(await click("docs"), false)
  assert.equal(viewer(), undefined)
  assert.equal(await click("mine"), true)
  assert.equal(viewer(), "Own page")
  assert.equal(await click("theirs"), true)
  assert.equal(viewer(), "Other page")
  // A visit that came for one comment shows the conversation, and not the page left open over it.
  await render(false, session, [], undefined, [], { timeline, openOn: { seq: 2 } })
  assert.equal(viewer(), undefined)
})

test("new output follows a reader at the end and never pulls back one who has started up", async t => {
  const { window, createSessionTimeline, Transcript } = await sessionView(t)
  const { createRoot } = await import("react-dom/client")
  const now = new Date().toISOString()
  const session = SessionSchema.parse({
    id: "following", userId: "alex", title: "Following", harnessId: "claude-code", modelId: "test-model",
    blueprintId: "chat", status: "running", createdAt: now, updatedAt: now, lastActiveAt: now,
  })
  const host = window.document.body.appendChild(window.document.createElement("div"))
  const root = createRoot(host)
  const draw = (replies: number) => act(() => root.render(React.createElement(Transcript, {
    session, sessions: [], approvals: [], harnesses: [], running: true,
    timeline: createSessionTimeline(Array.from({ length: replies + 1 }, (_, index): SessionEvent => ({
      id: `event-${index}`, sessionId: session.id, runId: null, seq: index + 1, createdAt: now,
      kind: index ? "assistant_message" : "user_message", payload: { text: `Message ${index + 1}.` } }))).snapshot(),
    onSelectSession() {}, onDecideApproval: async () => {}, onOpenTab() {}, onOpenArtifact() {},
  })))
  await draw(3)
  const transcript = host.querySelector<HTMLElement>(".transcript")!
  // jsdom lays nothing out, so the test supplies the sizes: a 700px window, and 100px more for each new reply.
  let height = 2000
  let top = 1300
  Object.defineProperties(transcript, {
    scrollHeight: { get: () => height }, clientHeight: { value: 700 },
    scrollTop: { get: () => top, set: (value: number) => { top = Math.min(value, height - 700) } },
  })
  const scrollTo = (value: number) => act(() => { top = value; transcript.dispatchEvent(new window.Event("scroll")) })
  let replies = 3
  const grow = () => { height += 100; return draw(++replies) }
  const offered = () => Boolean(host.querySelector('[aria-label="Jump to latest message"]'))

  await scrollTo(1300)
  await grow()
  assert.equal(top, 1400, "at the end, the view follows new output")
  // A finger moving slowly has gone 5px by the time the page learns of it, far less than the reply grew.
  await scrollTo(1395)
  await grow()
  assert.equal(top, 1395, "a reader who has started up is left where they are, however little they moved")
  assert.equal(offered(), true)
  // Coming back down short of the end is not coming back, nor is a resting finger wobbling there.
  await scrollTo(1470)
  await scrollTo(1471)
  await grow()
  assert.equal(top, 1471)
  assert.equal(offered(), true)
  // Reaching the end follows again.
  await scrollTo(1600)
  assert.equal(offered(), false)
  await grow()
  assert.equal(top, 1700)
  // The page getting shorter moves a reader at the end up with it. That is not leaving.
  height -= 60
  await scrollTo(height - 700)
  await grow()
  assert.equal(top, height - 700, "a reader held at the end by a shorter page still follows")
  await act(() => root.unmount())
})



test("a long conversation ends up with its whole history in order, after drawing the latest messages first", async t => {
  const { container, render, createSessionTimeline, Transcript } = await sessionView(t)
  const now = new Date().toISOString()
  const session = SessionSchema.parse({
    id: "long-history", userId: "alex", title: "Long", harnessId: "claude-code", modelId: "test-model",
    blueprintId: "chat", status: "idle", createdAt: now, updatedAt: now, lastActiveAt: now,
  })
  const events = Array.from({ length: 40 }, (_, index): SessionEvent => ({
    id: `event-${index}`, sessionId: session.id, runId: null, seq: index + 1, createdAt: now,
    kind: index % 2 ? "assistant_message" : "user_message", payload: { text: `Message ${index + 1}.` } }))
  const timeline = createSessionTimeline(events).snapshot()
  // The first draw, before any effect runs, holds only the end of the conversation.
  const first = renderToStaticMarkup(React.createElement(Transcript, {
    session, sessions: [], timeline, approvals: [], harnesses: [], running: false,
    onSelectSession() {}, onDecideApproval: async () => {}, onOpenTab() {}, onOpenArtifact() {},
  }))
  assert.deepEqual(first.match(/Message \d+\./g), ["Message 38.", "Message 39.", "Message 40."])
  // Earlier history is asked for once everything loaded is on screen, never while steps are still to be drawn.
  const drawn: number[] = []
  await render(false, session, [], undefined, [], { timeline, onTranscriptDrawn: id => {
    assert.equal(id, session.id)
    drawn.push(container.querySelectorAll(".transcript .message").length)
  } })
  const shown = [...container.querySelectorAll(".transcript .message")].map(message => message.textContent!.match(/Message \d+\./)![0])
  assert.deepEqual(shown, events.map(event => event.payload.text))
  assert.deepEqual(drawn, [40])
})

test("pages that load above a run of pages still say when everything is drawn", async t => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ error: "Not found" }, { status: 404 }))
  const { container, render, createSessionTimeline } = await sessionView(t)
  const observer = (entry: object) => class {
    constructor(private notify: (entries: object[]) => void) {}
    observe() { this.notify([entry]) }
    disconnect() {}
  }
  Object.assign(globalThis, { ResizeObserver: observer({ contentRect: { width: 480 } }), IntersectionObserver: observer({ isIntersecting: false }) })
  t.after(() => { Reflect.deleteProperty(globalThis, "ResizeObserver"); Reflect.deleteProperty(globalThis, "IntersectionObserver") })
  const now = new Date().toISOString()
  const session = SessionSchema.parse({
    id: "page-history", userId: "alex", title: "Pages", harnessId: "claude-code", modelId: "test-model",
    blueprintId: "chat", status: "idle", createdAt: now, updatedAt: now, lastActiveAt: now,
  })
  const events = Array.from({ length: 12 }, (_, index): SessionEvent => ({
    id: `page-${index}`, sessionId: session.id, runId: "run", seq: index + 1, createdAt: now,
    kind: "gateway_artifact", payload: { artifactId: crypto.randomUUID() } }))
  let drawn = 0
  const show = (from: number) => render(false, session, [], undefined, [], {
    timeline: createSessionTimeline(events.slice(from)).snapshot(), onTranscriptDrawn: () => { drawn++ } })
  await show(10)
  assert.equal(drawn, 1)
  // Pages next to each other share one grid, so the earlier ones are drawn with it at once and no step follows.
  await show(0)
  assert.equal(container.querySelectorAll(".inline-artifacts").length, 1)
  assert.equal(drawn, 2, "the next page of history is not left waiting")
})

test("history that loads above a reader who scrolled up joins the conversation without moving them", async t => {
  const { container, render, createSessionTimeline } = await sessionView(t)
  const now = new Date().toISOString()
  const session = SessionSchema.parse({
    id: "late-history", userId: "alex", title: "Late", harnessId: "claude-code", modelId: "test-model",
    blueprintId: "chat", status: "idle", createdAt: now, updatedAt: now, lastActiveAt: now,
  })
  const events = Array.from({ length: 40 }, (_, index): SessionEvent => ({
    id: `event-${index}`, sessionId: session.id, runId: `run-${index >> 1}`, seq: index + 1, createdAt: now,
    kind: index % 2 ? "assistant_message" : "user_message", payload: { text: `Message ${index + 1}.` } }))
  const shown = () => [...container.querySelectorAll(".transcript .message")].map(message => message.textContent!.match(/Message \d+\./)![0])
  // The conversation opens on its last event, an answer, before the reader's own messages have loaded.
  await render(false, session, [], undefined, [], { timeline: createSessionTimeline(events.slice(39)).snapshot() })
  assert.deepEqual(shown(), ["Message 40."])
  // The view gets a size and rests on the latest message, 600 tall at the end of 2000.
  const viewport = container.querySelector<HTMLElement>(".transcript")!
  const scrolled = () => act(async () => { viewport.dispatchEvent(new (viewport.ownerDocument.defaultView!.Event)("scroll")) })
  let jumps = 0
  let top = 1400
  Object.defineProperties(viewport, {
    scrollHeight: { value: 2000 }, clientHeight: { value: 600 },
    // Going to the latest message sets the full height. Holding the reader's place adds how far their row moved.
    scrollTop: { get: () => top, set: (next: number) => { if (next === 2000) jumps++ } },
  })
  await scrolled()
  assert.equal(container.querySelector(".jump-to-latest"), null, "a view resting on the latest message is following it")
  // The reader scrolls up. From here only a message they send may bring the view back down.
  top = 0
  await scrolled()
  assert.ok(container.querySelector(".jump-to-latest"), "the reader is away from the latest message")
  assert.equal(jumps, 0, "scrolling up is not undone")
  await render(false, session, [], undefined, [], { timeline: createSessionTimeline(events).snapshot() })
  assert.deepEqual(shown(), events.map(event => event.payload.text))
  assert.equal(jumps, 0, "an earlier message of theirs is not one they just sent")
  const sent: SessionEvent = { ...events[0], id: "event-sent", seq: 41, runId: "run-sent", payload: { text: "Message 41." } }
  await render(false, session, [], undefined, [], { timeline: createSessionTimeline([...events, sent]).snapshot() })
  assert.equal(jumps, 1, "sending a message still returns to the latest one")
})

test("history arriving above keeps the reader's place when the page has moved the conversation in the meantime", async t => {
  const { window, container, render, createSessionTimeline } = await sessionView(t)
  const now = new Date().toISOString()
  const session = SessionSchema.parse({
    id: "long-place", userId: "alex", title: "Long", harnessId: "claude-code", modelId: "test-model",
    blueprintId: "chat", status: "idle", createdAt: now, updatedAt: now, lastActiveAt: now,
  })
  const events = Array.from({ length: 40 }, (_, index): SessionEvent => ({
    id: `event-${index}`, sessionId: session.id, runId: null, seq: index + 1, createdAt: now,
    kind: index % 2 ? "assistant_message" : "user_message", payload: { text: `Message ${index + 1}.` } }))
  // Each step of earlier history is held here, so the test can act between two of them.
  const steps: (() => void)[] = []
  t.mock.method(React, "startTransition", (step: () => void) => { steps.push(step) })
  // Every row is 100 tall. The conversation's box sits 200 from the top of the window until the page moves it.
  let boxTop = 200
  const viewport = () => container.querySelector<HTMLElement>(".transcript")!
  t.mock.method(window.Element.prototype, "getBoundingClientRect", function (this: Element) {
    if (this === viewport()) return { top: boxTop }
    const rows = [...(this.parentElement?.children ?? [])]
    return { top: boxTop + rows.indexOf(this) * 100 - viewport().scrollTop }
  })
  await render(false, session, [], undefined, [], { timeline: createSessionTimeline(events).snapshot() })
  const drawn = () => container.querySelectorAll(".transcript-body > *").length
  const latest = drawn()
  assert.ok(steps.length === 1 && latest < events.length, "earlier history is still to come")
  // The reader scrolls up, away from the latest message.
  Object.defineProperties(viewport(), { scrollHeight: { value: 5000 }, clientHeight: { value: 600 } })
  viewport().scrollTop = 1000
  await act(() => viewport().dispatchEvent(new window.Event("scroll")))
  // Something above the conversation closes and it moves up by 40. Nothing in it is drawn again.
  boxTop -= 40
  await act(() => steps.shift()!())
  const added = drawn() - latest
  assert.ok(added > 0)
  assert.equal(viewport().scrollTop, 1000 + added * 100)
})

test("a reply streaming in is drawn in parts, leaves the rows above it alone, and ends as one parsed reply", async t => {
  const { container, render, createSessionTimeline } = await sessionView(t)
  const now = new Date().toISOString()
  const session = SessionSchema.parse({
    id: "streaming", userId: "alex", title: "Streaming", harnessId: "claude-code", modelId: "test-model",
    blueprintId: "chat", status: "running", createdAt: now, updatedAt: now, lastActiveAt: now,
  })
  let seq = 0
  const event = (runId: string, kind: SessionEvent["kind"], payload: SessionEvent["payload"]): SessionEvent =>
    ({ id: `event-${++seq}`, sessionId: session.id, runId, seq, createdAt: now, kind, payload })
  // One timeline that events are added to, as a live session has: a row that did not change stays the same object.
  const timeline = createSessionTimeline([
    event("earlier", "user_message", { text: "First question" }), event("earlier", "assistant_message", { text: "First answer." }),
    event("earlier", "task_result", { taskId: "child", title: "Side task", status: "completed" }),
    event("live", "user_message", { text: "Second question" }),
    event("live", "assistant_delta", { text: "## Plan\n\nThe first paragraph is complete.\n\n- one\n- two\n\nThe second para" }),
  ])
  // Drawing the side task's row asks whether its session is listed, so this counts how often that row is drawn.
  let taskRowsDrawn = 0
  const listed = (sessions: Session[]) => Object.assign(sessions, { some: (...args: Parameters<Session[]["some"]>) => { taskRowsDrawn++; return Array.prototype.some.apply(sessions, args) } })
  const sessions = listed([session])
  const harnesses: HarnessEntry[] = []
  const draw = async (list = sessions) => {
    await render(false, session, harnesses, undefined, list, { timeline: timeline.snapshot() })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
  }
  await draw()
  const reply = () => [...container.querySelectorAll(".assistant-message")].at(-1)!
  const blocks = () => [...reply().querySelectorAll(":scope > * > .markdown > *, :scope > .markdown > *")].map(block => block.outerHTML)
  assert.ok(reply().querySelector(".markdown-stream"), "a reply that is still arriving is drawn in parts")
  const heading = reply().querySelector("h2")!
  const firstAnswer = container.querySelector(".assistant-message .markdown")!
  assert.equal(container.querySelector(".task-notice")!.tagName, "DIV")

  taskRowsDrawn = 0
  timeline.append(event("live", "assistant_delta", { text: "graph grows.\n\n```ts\nconst a = 1\n" }))
  await draw()
  assert.equal(taskRowsDrawn, 0, "a row above the streaming reply is not drawn again when more text arrives")
  assert.ok(reply().querySelectorAll(".markdown-stream > .markdown").length > 1, "finished blocks sit in parts of their own")
  assert.ok(reply().querySelector("h2") === heading, "a finished block keeps its element")
  assert.ok(container.querySelector(".assistant-message .markdown") === firstAnswer)
  const streamed = blocks()
  assert.deepEqual(streamed.map(block => block.match(/^<(\w+)/)![1]), ["h2", "p", "ul", "p", "figure"])

  // What a row reads from outside itself still reaches it: once the side task's session is listed, its row opens it.
  await draw(listed([session, { ...session, id: "child" }]))
  assert.equal(container.querySelector(".task-notice")!.tagName, "BUTTON")

  timeline.append(event("live", "assistant_delta", { text: "```\n" }))
  timeline.append(event("live", "assistant_message", {
    text: "## Plan\n\nThe first paragraph is complete.\n\n- one\n- two\n\nThe second paragraph grows.\n\n```ts\nconst a = 1\n```\n" }))
  await draw()
  assert.equal(container.querySelectorAll(".markdown-stream").length, 0, "the finished reply is one parsed text again")
  assert.deepEqual(blocks(), streamed, "and reads exactly as it did while it streamed")
})

test("a computer poll that brings the same captures draws no row again, and a new capture reaches the rows", async t => {
  const { window, createSessionTimeline, Transcript } = await sessionView(t)
  const { createRoot } = await import("react-dom/client")
  const now = new Date().toISOString()
  const session = SessionSchema.parse({
    id: "polled", userId: "alex", title: "Polled", harnessId: "claude-code", modelId: "test-model",
    blueprintId: "chat", status: "running", createdAt: now, updatedAt: now, lastActiveAt: now,
  })
  const event = (seq: number, kind: SessionEvent["kind"], payload: SessionEvent["payload"]): SessionEvent =>
    ({ id: `event-${seq}`, sessionId: session.id, runId: "run", seq, createdAt: now, kind, payload })
  const timeline = createSessionTimeline([
    event(1, "user_message", { text: "Take a screenshot" }), event(2, "task_result", { taskId: "child", title: "Side task", status: "completed" }),
    event(3, "assistant_delta", { text: "Here it is: [the capture](sandbox:/tmp/captures/shot.png)" }),
  ])
  // Drawing the side task's row asks whether its session is listed, so this counts how often that row is drawn.
  let taskRowsDrawn = 0
  const sessions = Object.assign([session], { some: (...args: Parameters<Session[]["some"]>) => { taskRowsDrawn++; return Array.prototype.some.apply([session], args) } })
  const harnesses: HarnessEntry[] = []
  type Media = NonNullable<React.ComponentProps<typeof Transcript>["media"]>
  // Each poll parses its own response, so the list and everything in it are new objects every time.
  const poll = (...ids: string[]): Media => ids.map(id => ({ id, kind: "screenshot", createdAt: now }))
  const host = window.document.body.appendChild(window.document.createElement("div"))
  const root = createRoot(host)
  const draw = (media: Media) => act(async () => root.render(React.createElement(Transcript, {
    session, sessions, timeline: timeline.snapshot(), approvals: [], harnesses, media, running: true,
    onSelectSession() {}, onDecideApproval: async () => {}, onOpenTab() {}, onOpenArtifact() {},
  })))
  await draw(poll("earlier"))
  const link = () => host.querySelector(".assistant-message a")!.getAttribute("href")
  assert.equal(link(), null, "a capture that was not saved links nowhere")
  taskRowsDrawn = 0
  await draw(poll("earlier"))
  assert.equal(taskRowsDrawn, 0)
  await draw(poll("earlier", "shot"))
  assert.equal(taskRowsDrawn, 1, "a new capture draws the rows again")
  assert.match(link()!, /\/computer\/media\/shot$/)
  await act(async () => root.unmount())
})

test("a finished turn draws its steps only when its row is opened, and a running turn keeps its current step in view", async t => {
  const { container, render, createSessionTimeline, Transcript } = await sessionView(t)
  const start = Date.parse("2026-11-22T12:00:00Z")
  const now = new Date(start).toISOString()
  const session = SessionSchema.parse({
    id: "tool-history", userId: "alex", title: "Tools", harnessId: "claude-code", modelId: "test-model",
    blueprintId: "chat", status: "idle", createdAt: now, updatedAt: now, lastActiveAt: now,
  })
  const event = (seq: number, kind: SessionEvent["kind"], payload: SessionEvent["payload"], runId = "run"): SessionEvent =>
    ({ id: `event-${seq}`, sessionId: session.id, runId, seq, createdAt: new Date(start + seq * 1000).toISOString(), kind, payload })
  const finished = [event(1, "user_message", { text: "Fix it." }), event(2, "status", { status: "running" }),
    event(3, "assistant_segment", { text: "Looking at the handler." }),
    event(4, "tool_call", { callId: "a", name: "Run command", details: { command: "npm test" } }),
    event(5, "tool_result", { callId: "a", isError: false, details: { command: "npm test", output: "41 passed" } }),
    event(6, "assistant_message", { text: "Fixed." })]
  const draw = (events: SessionEvent[], props: Partial<React.ComponentProps<typeof Transcript>> = {}) => renderToStaticMarkup(React.createElement(Transcript, {
    session, sessions: [], timeline: createSessionTimeline(events).snapshot(), approvals: [], harnesses: [], running: false,
    onSelectSession() {}, onDecideApproval: async () => {}, onOpenTab() {}, onOpenArtifact() {}, ...props,
  }))
  // Opening the conversation builds the closed row and the answer, and none of the steps behind the row.
  const first = draw(finished)
  assert.match(first, /Worked for 4s/)
  assert.match(first, /Fixed\./)
  assert.doesNotMatch(first, /turn-steps|Looking at the handler|npm test/)
  await render(false, session, [], undefined, [], { timeline: createSessionTimeline(finished).snapshot() })
  const work = container.querySelector<HTMLDetailsElement>("details.turn-work")!
  assert.ok(!work.querySelector(".turn-steps"), "a closed turn has none of its steps in the page")
  await act(async () => work.querySelector("summary")!.click())
  assert.equal(work.open, true)
  assert.match(work.querySelector(".turn-steps")!.textContent!, /Looking at the handler\.Ran npm test/)
  const step = work.querySelector<HTMLDetailsElement>("details.session-activity")!
  await act(async () => step.querySelector("summary")!.click())
  assert.equal(step.querySelector("pre[aria-label=Output]")?.textContent, "41 passed")
  // Closing the row keeps its steps, so the opened one is as it was left.
  await act(async () => work.querySelector("summary")!.click())
  assert.equal(work.open, false)
  assert.equal(step.isConnected && step.open, true)
  // A turn still running has no row to open: its steps are in view and the current one says what it is doing.
  const live = draw([...finished, event(7, "user_message", { text: "Again." }, "next"), event(8, "status", { status: "running" }, "next"),
    event(9, "tool_call", { callId: "b", name: "Run command", details: { command: "npm run build" } }, "next")], { running: true, activeRunId: "next" })
  assert.match(live, /Working for/)
  assert.match(live, /role="status"[^>]*>(<svg[^]*?<\/svg>)?<span class="tool-title">Running <code>npm run build/)
})

test("a long turn shows its first steps with the tap and the rest right after", async t => {
  const { container, render, createSessionTimeline } = await sessionView(t)
  const now = new Date().toISOString()
  const session = SessionSchema.parse({
    id: "long-turn", userId: "alex", title: "Long turn", harnessId: "claude-code", modelId: "test-model",
    blueprintId: "chat", status: "idle", createdAt: now, updatedAt: now, lastActiveAt: now,
  })
  let seq = 0
  const event = (kind: SessionEvent["kind"], payload: SessionEvent["payload"]): SessionEvent =>
    ({ id: `event-${++seq}`, sessionId: session.id, runId: "run", seq, createdAt: now, kind, payload })
  // A note before each call keeps every call a step of its own.
  const steps = Array.from({ length: 60 }, (_, index) => [event("assistant_segment", { text: `Note ${index + 1}.` }),
    event("tool_call", { callId: `call-${index}`, name: "Read" })]).flat()
  const timeline = createSessionTimeline([event("user_message", { text: "Fix it." }), ...steps, event("assistant_message", { text: "Fixed." })]).snapshot()
  await render(false, session, [], undefined, [], { timeline })
  const work = container.querySelector<HTMLDetailsElement>("details.turn-work")!
  const drawn = () => work.querySelectorAll(".turn-steps > *").length
  // Outside act, the tap finishes before the later steps are scheduled, which is what a reader's next touch would meet.
  const acting = (value: boolean) => Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, value })
  acting(false)
  try {
    work.querySelector("summary")!.click()
    // The tap's own drawing is done by the time its handlers have returned.
    await Promise.resolve()
    assert.equal(work.open, true)
    assert.equal(drawn(), 40)
    assert.match(work.querySelector(".turn-steps")!.firstElementChild!.textContent!, /Note 1\./)
    for (let waited = 0; drawn() < 120 && waited < 100; waited++) await new Promise(resolve => setTimeout(resolve, 10))
  } finally {
    acting(true)
  }
  assert.equal(drawn(), 120)
  assert.deepEqual([...work.querySelectorAll(".turn-steps > .assistant-message")].map(note => note.textContent), Array.from({ length: 60 }, (_, index) => `Note ${index + 1}.`))
})

test("opening a long conversation parses each finished reply once, reopening parses none, and a streaming reply parses only itself", async t => {
  const { window, createSessionTimeline, Transcript } = await sessionView(t)
  const { createRoot } = await import("react-dom/client")
  const now = new Date().toISOString()
  const session = SessionSchema.parse({
    id: "parse-once", userId: "alex", title: "Long", harnessId: "claude-code", modelId: "test-model",
    blueprintId: "chat", status: "idle", createdAt: now, updatedAt: now, lastActiveAt: now,
  })
  const event = (index: number, kind: SessionEvent["kind"], text: string): SessionEvent =>
    ({ id: `event-${index}`, sessionId: session.id, runId: null, seq: index + 1, createdAt: now, kind, payload: { text } })
  // Every reply links one capture. The link is looked up in the session's media while the reply is parsed and at
  // no other time, so the lookups count the parses.
  const replies = 150
  const events = Array.from({ length: replies * 2 }, (_, index) =>
    event(index, index % 2 ? "assistant_message" : "user_message", `Message ${index + 1}. [capture](sandbox:/workspace/shot-${index}.png)`))
  let parses = 0
  const media = Object.assign([] as NonNullable<React.ComponentProps<typeof Transcript>["media"]>, { find() { parses++; return undefined } })
  const host = window.document.body.appendChild(window.document.createElement("div"))
  const open = async (shown: SessionEvent[], root = createRoot(host)) => {
    await act(async () => root.render(React.createElement(Transcript, {
      session, sessions: [], timeline: createSessionTimeline(shown).snapshot(), approvals: [], harnesses: [], media, running: false,
      onSelectSession() {}, onDecideApproval: async () => {}, onOpenTab() {}, onOpenArtifact() {},
    })))
    return root
  }
  const first = await open(events)
  assert.equal(host.querySelectorAll(".transcript .message").length, replies * 2, "the whole history ends up drawn")
  // The history above the latest messages arrives in steps, and each step draws the transcript again.
  assert.equal(parses, replies, "each reply is parsed once however many steps the history takes")
  await act(async () => first.unmount())
  const second = await open(events)
  assert.equal(host.querySelectorAll(".transcript .message").length, replies * 2)
  assert.equal(parses, replies, "opening the conversation again parses nothing")
  // A reply still being written is parsed as it grows, and the finished ones above it are left alone.
  // It answers a prompt of its own: without one it would be a step of the turn before it, behind that turn's closed row.
  const asked = [...events, event(events.length, "user_message", "One more.")]
  await open([...asked, event(asked.length, "assistant_delta", "Writing [a capture](sandbox:/workspace/new.png)")], second)
  await open([...asked, event(asked.length, "assistant_delta", "Writing [a capture](sandbox:/workspace/new.png) and more")], second)
  assert.equal(parses, replies + 2)
  await act(async () => second.unmount())
})

test("a long conversation's history arrives in a few growing steps, and so does history that lands while it is open", async t => {
  const { window, createSessionTimeline, Transcript } = await sessionView(t)
  // Steps are sized by how long the page took over the last one. The test owns the clock, so the sizes below hold
  // wherever it runs: every reading is a thousandth of a millisecond after the last, until the test makes it more.
  let clock = 0, pace = 0.001
  t.mock.method(performance, "now", () => clock += pace)
  const { createRoot } = await import("react-dom/client")
  const now = new Date().toISOString()
  const session = SessionSchema.parse({
    id: "history-steps", userId: "alex", title: "Long", harnessId: "claude-code", modelId: "test-model",
    blueprintId: "chat", status: "idle", createdAt: now, updatedAt: now, lastActiveAt: now,
  })
  const events = Array.from({ length: 300 }, (_, index): SessionEvent => ({
    id: `event-${index}`, sessionId: session.id, runId: null, seq: index + 1, createdAt: now,
    kind: index % 2 ? "assistant_message" : "user_message", payload: { text: `Message ${index + 1}.` } }))
  const host = window.document.body.appendChild(window.document.createElement("div"))
  const root = createRoot(host)
  // How many messages are drawn after each time React changes the page.
  let counts: number[] = []
  const show = (shown: SessionEvent[]) => act(async () => root.render(React.createElement(React.Profiler, {
    id: "transcript", onRender: () => { counts.push(host.querySelectorAll(".transcript .message").length) },
  }, React.createElement(Transcript, {
    session, sessions: [], timeline: createSessionTimeline(shown).snapshot(), approvals: [], harnesses: [], running: false,
    onSelectSession() {}, onDecideApproval: async () => {}, onOpenTab() {}, onOpenArtifact() {},
  }))))
  const drawn = () => [...host.querySelectorAll(".transcript .message")].map(message => Number(message.textContent!.match(/Message (\d+)\./)![1]))
  // How many messages each of those changes added, since the last look.
  let seen = 0
  const steps = () => {
    const added = counts.map((count, at) => count - (at ? counts[at - 1] : seen)).filter(Boolean)
    seen = counts.at(-1) ?? seen
    counts = []
    return added
  }
  // Opening with only the latest part of the conversation known, as before its earlier history has been read.
  await show(events.slice(200))
  assert.deepEqual(drawn(), events.slice(200).map((_, index) => index + 201))
  // Three rows first, then six, then twice as many each time up to a ceiling: a hundred rows in six steps, not seventeen.
  assert.deepEqual(steps(), [3, 6, 12, 24, 24, 24, 7])
  // The earlier history lands above what is drawn. It joins the steps, so it never arrives as one block.
  // The row that was first is gone from the longer history, as a prompt is when Slack's copy of it takes its place.
  const longer = events.filter((_, index) => index !== 200)
  await show(longer)
  assert.deepEqual(drawn(), longer.map(event => Number(event.id.slice(6)) + 1))
  const arrived = steps()
  assert.equal(arrived.reduce((sum, added) => sum + added, 0), 199)
  assert.ok(Math.max(...arrived) <= 24, `a step added ${Math.max(...arrived)} rows at once`)
  // A few rows above are drawn at once: steps are for history, not for every message.
  await show([...Array.from({ length: 4 }, (_, index): SessionEvent => ({ ...events[0], id: `before-${index}`, seq: 0, payload: { text: `Message ${index - 3}.` } })), ...longer])
  assert.deepEqual(steps(), [4])
  await act(async () => root.unmount())
  // A page that takes twice the time allowed over every step gets no larger steps than the six rows it started with.
  pace = 120
  seen = 0
  const slow = createRoot(host)
  await act(async () => slow.render(React.createElement(React.Profiler, {
    id: "transcript", onRender: () => { counts.push(host.querySelectorAll(".transcript .message").length) },
  }, React.createElement(Transcript, {
    session, sessions: [], timeline: createSessionTimeline(events.slice(0, 40)).snapshot(), approvals: [], harnesses: [], running: false,
    onSelectSession() {}, onDecideApproval: async () => {}, onOpenTab() {}, onOpenArtifact() {},
  }))))
  assert.deepEqual(steps(), [3, 6, 6, 6, 6, 6, 6, 1])
  await act(async () => slow.unmount())
})

test("a reader who scrolls up between two steps of history keeps their place, and one at the latest message stays there when the view loses room", async t => {
  const { window, createSessionTimeline, Transcript } = await sessionView(t)
  const { createRoot } = await import("react-dom/client")
  // A page with sizes: every row is 1000 tall, the conversation shows 800 of them, and scrolling stops at the end.
  const element = HTMLElement.prototype
  const scrolled = new WeakMap<Element, number>()
  let room = 800
  const sized = (node: Element) => node.classList.contains("transcript")
  const tall = (node: Element) => node.querySelector(".transcript-body")!.children.length * 1000
  const box = element.getBoundingClientRect
  Object.defineProperties(element, {
    clientHeight: { configurable: true, get(this: Element) { return sized(this) ? room : 0 } },
    scrollHeight: { configurable: true, get(this: Element) { return sized(this) ? tall(this) : 0 } },
    scrollTop: { configurable: true,
      get(this: Element) { return scrolled.get(this) ?? 0 },
      set(this: Element, top: number) { scrolled.set(this, sized(this) ? Math.max(0, Math.min(top, tall(this) - room)) : top) } },
  })
  element.getBoundingClientRect = function (this: HTMLElement) {
    const rows = this.parentElement?.classList.contains("transcript-body") ? this.parentElement : undefined
    if (!rows) return box.call(this)
    return { ...box.call(this), top: [...rows.children].indexOf(this) * 1000 - (scrolled.get(rows.parentElement!) ?? 0) }
  }
  const observers: Array<() => void> = []
  Object.assign(globalThis, { ResizeObserver: class { constructor(notify: () => void) { observers.push(notify) } observe() {} disconnect() {} } })
  t.after(() => {
    for (const name of ["clientHeight", "scrollHeight", "scrollTop"]) Reflect.deleteProperty(element, name)
    element.getBoundingClientRect = box
    Reflect.deleteProperty(globalThis, "ResizeObserver")
  })
  const now = new Date().toISOString()
  const session = SessionSchema.parse({
    id: "scroll-between-steps", userId: "alex", title: "Long", harnessId: "claude-code", modelId: "test-model",
    blueprintId: "chat", status: "idle", createdAt: now, updatedAt: now, lastActiveAt: now,
  })
  const events = Array.from({ length: 60 }, (_, index): SessionEvent => ({
    id: `event-${index}`, sessionId: session.id, runId: null, seq: index + 1, createdAt: now,
    kind: index % 2 ? "assistant_message" : "user_message", payload: { text: `Message ${index + 1}.` } }))
  const host = window.document.body.appendChild(window.document.createElement("div"))
  const root = createRoot(host)
  const view = () => host.querySelector<HTMLElement>(".transcript")!
  const fromEnd = () => view().scrollHeight - view().scrollTop - view().clientHeight
  // Where the row that was drawn first sits in the view, before and after each draw.
  let marked: HTMLElement | undefined
  const seen: Array<{ top: number; fromEnd: number }> = []
  let draws = 0
  const show = (shown: SessionEvent[], onDraw?: () => void) => act(async () => root.render(React.createElement(React.Profiler, {
    id: "transcript", onRender: () => { draws++; onDraw?.(); if (marked) seen.push({ top: marked.getBoundingClientRect().top, fromEnd: fromEnd() }) },
  }, React.createElement(Transcript, {
    session, sessions: [], timeline: createSessionTimeline(shown).snapshot(), approvals: [], harnesses: [], running: false,
    onSelectSession() {}, onDecideApproval: async () => {}, onOpenTab() {}, onOpenArtifact() {},
  }))))
  await show(events, () => {
    if (draws !== 1) return
    // The latest three rows are drawn and the view is on the latest message. The reader scrolls up 400 now, and
    // the browser has not reported it by the time the next step of history is drawn.
    assert.equal(fromEnd(), 0)
    view().scrollTop -= 400
    marked = host.querySelector<HTMLElement>(".transcript-body > .message")!
  })
  assert.equal(host.querySelectorAll(".transcript .message").length, 60)
  assert.ok(seen.length > 3, "history arrived in several steps after the scroll")
  // The row stays where it was to the pixel through every step, and the view is never thrown to the latest message.
  assert.deepEqual([...new Set(seen.map(draw => draw.top))], [seen[0].top])
  assert.deepEqual([...new Set(seen.map(draw => draw.fromEnd))], [400])
  // When the browser does report the scroll, the way back to the latest message is offered.
  await act(async () => { view().dispatchEvent(new window.Event("scroll", { bubbles: true })) })
  assert.ok(host.querySelector(".jump-to-latest"))
  await act(async () => host.querySelector<HTMLElement>(".jump-to-latest")!.click())
  assert.equal(fromEnd(), 0)
  // A picture that finishes loading keeps a reader at the latest message there, but not one who has just scrolled
  // up and whose scroll the browser has not reported yet.
  Object.assign(globalThis, { HTMLImageElement: window.HTMLImageElement })
  t.after(() => { Reflect.deleteProperty(globalThis, "HTMLImageElement") })
  const picture = host.querySelector(".transcript-body > .message")!.appendChild(window.document.createElement("img"))
  await act(async () => { picture.dispatchEvent(new window.Event("load")) })
  assert.equal(fromEnd(), 0)
  view().scrollTop -= 300
  await act(async () => { picture.dispatchEvent(new window.Event("load")) })
  assert.equal(fromEnd(), 300)
  picture.remove()
  await act(async () => { view().dispatchEvent(new window.Event("scroll", { bubbles: true })) })
  await act(async () => host.querySelector<HTMLElement>(".jump-to-latest")!.click())
  assert.equal(fromEnd(), 0)
  // The composer grows and takes 92 from the view. Nobody scrolled, so the view stays on the latest message and
  // offers no way back to it, whether the browser reports the new size or a scroll first.
  room = 708
  assert.equal(fromEnd(), 92)
  await act(async () => { for (const notify of observers) notify() })
  assert.equal(fromEnd(), 0)
  assert.equal(host.querySelector(".jump-to-latest"), null)
  room = 616
  await act(async () => { view().dispatchEvent(new window.Event("scroll", { bubbles: true })) })
  assert.equal(fromEnd(), 0)
  assert.equal(host.querySelector(".jump-to-latest"), null)
  // A reader who moves up even a little while the view loses room is reading, and is not put back.
  room = 520
  view().scrollTop -= 20
  await act(async () => { for (const notify of observers) notify() })
  assert.equal(fromEnd(), 116)
  assert.ok(host.querySelector(".jump-to-latest"))
  // A reader who has scrolled up is left where they are when the view loses room.
  view().scrollTop -= 500
  await act(async () => { view().dispatchEvent(new window.Event("scroll", { bubbles: true })) })
  room = 480
  await act(async () => { for (const notify of observers) notify() })
  assert.equal(fromEnd(), 656)
  assert.ok(host.querySelector(".jump-to-latest"))
  await act(async () => root.unmount())
})

test("a published artifact card opens the viewer and keeps the running tool live", async t => {
  const artifactId = crypto.randomUUID()
  t.mock.method(globalThis, "fetch", async (input: string) => input.endsWith("/api/artifacts/" + artifactId)
    ? Response.json({ artifact_id: artifactId, title: "Rollout plan", updated_at: null, visibility: "private", can_edit: false,
      shared_with: [], source: { format: "markdown", content: "# Steps" } }) : Response.json({ bots: [] }))
  const { container, render, createSessionTimeline } = await sessionView(t)
  const observer = (entry: object) => class {
    constructor(private notify: (entries: object[]) => void) {}
    observe() { this.notify([entry]) }
    disconnect() {}
  }
  Object.assign(globalThis, { ResizeObserver: observer({ contentRect: { width: 480 } }), IntersectionObserver: observer({ isIntersecting: true }) })
  t.after(() => { Reflect.deleteProperty(globalThis, "ResizeObserver"); Reflect.deleteProperty(globalThis, "IntersectionObserver") })
  const now = new Date().toISOString()
  const session = SessionSchema.parse({
    id: "card-session", userId: "alex", title: "Plan", harnessId: "claude-code", modelId: "test-model",
    blueprintId: "portable-default", status: "running", createdAt: now, updatedAt: now, lastActiveAt: now,
  })
  const event = (seq: number, kind: SessionEvent["kind"], payload: SessionEvent["payload"]): SessionEvent =>
    ({ id: crypto.randomUUID(), sessionId: session.id, runId: "run", seq, createdAt: now, kind, payload })
  const running = [event(1, "tool_call", { callId: "a", name: "publish" }), event(2, "gateway_artifact", { artifactId })]
  await render(false, session, [], undefined, [], { timeline: createSessionTimeline(running).snapshot() })
  assert.doesNotMatch(container.querySelector(".transcript-body")!.textContent!, /Working…/)
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
  const card = container.querySelector<HTMLButtonElement>('[aria-label="Open artifact: Rollout plan"]')!
  assert.equal(card.closest(".inline-artifact")?.querySelector("h1")?.textContent, "Steps")
  await act(async () => card.click())
  assert.equal(card.getAttribute("aria-expanded"), "true")
  assert.ok(container.querySelector('.artifact-viewer[aria-label="Artifact preview"]'))
})

test("Session presets show empty and deletion feedback and allow creating more than ten presets", async t => {
  const fetchProfile = t.mock.method(globalThis, "fetch", async () => Response.json({ error: "Profile not found." }, { status: 404 }))
  const { renderProfiles, container } = await sessionView(t)
  const button = (name: string, scope: ParentNode = container) => Array.from(scope.querySelectorAll("button"))
    .find(button => button.getAttribute("aria-label") === name || button.textContent?.trim() === name)!
  await renderProfiles()
  assert.match(container.textContent!, /No presets yet/)
  assert.equal(button("New preset").disabled, false)
  const item = { harnessId: "codex", modelId: "provider/model" }
  await renderProfiles({ profiles: { "saved-0": item } })
  assert.equal(container.querySelector("p.management-muted")?.textContent, "1 preset")
  const profiles = Object.fromEntries(Array.from({ length: 11 }, (_, index) => [`saved-${index}`, item]))
  await renderProfiles({ profiles })
  assert.match(container.textContent!, /11 presets/)
  assert.match(container.textContent!, /provider\/model/)
  assert.equal(button("New preset").disabled, false)
  await act(() => button("Delete saved-0").click())
  await act(async () => button("Delete preset", document).click())
  assert.match(document.body.textContent!, /Profile not found/)
  assert.equal(fetchProfile.mock.callCount(), 1)
})

const signedIn = { id: "alex", name: "Alex", email: "alex@example.test", teamId: null, role: "member", signIn: null, mode: "dev" } as const
const pickerValues = (container: ParentNode) =>
  [...container.querySelectorAll(".session-pickers button.search-select")].map(picker => picker.textContent)

test("Session preferences show what new sessions use and where it comes from", async t => {
  const { container, renderPersonalDefault } = await sessionView(t)
  const personalAccount = { ...signedIn, sessionPreference: { kind: "profile", id: "fast" } as const }
  const props = {
    account: signedIn, defaultLoading: false, onAccountChange: () => {},
    harnesses: [computerHarness("claude-code"), computerHarness("codex")],
    defaults: { harnessId: "claude-code", modelId: "anthropic/claude-fable-5" },
    models: [{ id: "anthropic/claude-fable-5", provider: "anthropic" }, { id: "openai/gpt-5.4", provider: "openai" }],
    profiles: { fast: { harnessId: "codex", modelId: "openai/gpt-5.4" } },
  }
  const status = () => container.querySelector('[role="status"]')?.textContent

  await renderPersonalDefault(props)
  assert.deepEqual(pickerValues(container), ["claude-code", "anthropic/claude-fable-5"])
  assert.equal(status(), "Using the workspace default.")
  await renderPersonalDefault({ ...props, account: personalAccount })
  assert.deepEqual(pickerValues(container), ["codex", "openai/gpt-5.4"])
  assert.equal(container.querySelector('.preset-use[aria-pressed="true"]')?.textContent, "fast")
  await renderPersonalDefault({ ...props, account: personalAccount, models: props.models.slice(0, 1) })
  assert.deepEqual(pickerValues(container), ["claude-code", "anthropic/claude-fable-5"])
  assert.match(status()!, /saved default isn’t available/)
  await renderPersonalDefault({ ...props, defaultLoading: true, defaults: undefined })
  assert.equal(status(), "Loading your default…")
  await renderPersonalDefault({ ...props, models: [] })
  assert.equal(status(), "No harness and model are available.")
})

test("Session preferences stay usable when the default's model or the model catalog is missing", async t => {
  const { container, renderPersonalDefault } = await sessionView(t)
  const save = t.mock.method(globalThis, "fetch", async (path: string, init: RequestInit) => Response.json(
    path.includes("/models/efforts") ? { efforts: ["low", "high"] } : { sessionPreference: JSON.parse(String(init.body)).choice }))
  const saved = () => save.mock.calls.flatMap(({ arguments: [, init] }) => init?.body ? [JSON.parse(String(init.body)).choice] : [])
  const props = {
    account: signedIn, defaultLoading: false, onAccountChange: () => {},
    harnesses: [computerHarness("claude-code"), computerHarness("codex")],
    defaults: { harnessId: "claude-code", modelId: "anthropic/claude-fable-5" },
    models: [{ id: "openai/gpt-5.4", provider: "openai" }],
    profiles: { fast: { harnessId: "codex", modelId: "openai/gpt-5.4" } },
  }
  await renderPersonalDefault(props)
  assert.deepEqual(pickerValues(container), ["claude-code", "Model"])
  assert.match(container.querySelector('[role="status"]')!.textContent!, /No model is available for this harness/)
  await clickButton(container, "claude-code")
  await clickButton(document.body, "codex")
  const pair = { kind: "pair", harnessId: "codex", modelId: "openai/gpt-5.4" } as const
  assert.deepEqual(saved(), [pair])

  // The effort picked for the default's model is saved with it, and a harness change that keeps the model keeps it.
  await renderPersonalDefault({ ...props, account: { ...signedIn, sessionPreference: pair } })
  await clickButton(container, "Effort")
  await act(async () => document.body.querySelector<HTMLButtonElement>('.effort-stop[aria-label="High"]')!.click())
  assert.deepEqual(saved().at(-1), { ...pair, reasoningEffort: "high" })
  await renderPersonalDefault({ ...props, account: { ...signedIn, sessionPreference: { ...pair, reasoningEffort: "high" } } })
  assert.equal(container.querySelector(".effort-trigger")?.textContent, "High")
  await clickButton(container, "codex")
  await clickButton(document.body, "claude-code")
  assert.deepEqual(saved().at(-1), { ...pair, harnessId: "claude-code", reasoningEffort: "high" })

  const preset = () => container.querySelector<HTMLButtonElement>(".preset-use")!
  await renderPersonalDefault({ ...props, models: [], defaultLoading: true })
  assert.equal(preset().disabled, true)
  assert.doesNotMatch(preset().title, /unavailable/)
  await renderPersonalDefault({ ...props, models: [], modelLoadFailed: true })
  assert.equal(preset().disabled, false)
  await renderPersonalDefault({ ...props, models: [{ id: "anthropic/claude-fable-5", provider: "anthropic" }] })
  assert.equal(preset().disabled, true)
  assert.match(preset().title, /unavailable/)
})

test("Session preferences save each pick in order, undo it, and keep the saved default when a save fails", async t => {
  const { container, renderPersonalDefault, renderProfiles } = await sessionView(t)
  const saves: { choice: unknown; respond: (response: Response) => void }[] = []
  t.mock.method(globalThis, "fetch", (_path: string, init: RequestInit) => new Promise<Response>(resolve => {
    saves.push({ choice: JSON.parse(String(init.body)).choice, respond: resolve })
  }))
  let account: React.ComponentProps<typeof PersonalSessionDefaults>["account"] = signedIn
  const props = {
    defaultLoading: false,
    onAccountChange: (update: object) => { account = { ...account, ...update } },
    harnesses: [computerHarness("claude-code"), computerHarness("codex")],
    defaults: { harnessId: "claude-code", modelId: "anthropic/claude-fable-5" },
    models: ["anthropic/claude-fable-5", "openai/gpt-5.4", "openai/gpt-5.4-mini"].map(id => ({ id, provider: "litellm" })),
    profiles: { fast: { harnessId: "codex", modelId: "openai/gpt-5.4-mini" } },
  }
  const show = () => renderPersonalDefault({ ...props, account })
  const settle = async (index: number, response = Response.json({ sessionPreference: saves[index].choice })) => {
    await act(async () => { saves[index].respond(response); await new Promise(resolve => setTimeout(resolve, 0)) })
    await show()
  }
  await show()

  // Changing only the model keeps the harness, even across families.
  await clickButton(container, "anthropic/claude-fable-5")
  await clickButton(document.body, "openai/gpt-5.4")
  assert.deepEqual(pickerValues(container), ["claude-code", "openai/gpt-5.4"])
  // A second pick waits for the first save, and wins.
  await clickButton(container, "fast")
  assert.deepEqual(pickerValues(container), ["codex", "openai/gpt-5.4-mini"])
  assert.equal(saves.length, 1)
  await settle(0)
  assert.equal(saves.length, 2)
  assert.deepEqual(pickerValues(container), ["codex", "openai/gpt-5.4-mini"])
  await settle(1)
  assert.deepEqual(saves.map(save => save.choice), [
    { kind: "pair", harnessId: "claude-code", modelId: "openai/gpt-5.4" }, { kind: "profile", id: "fast" },
  ])

  await clickButton(container, "Undo")
  await settle(2)
  assert.deepEqual(saves[2].choice, saves[0].choice)

  // Changing the harness brings a model that suits it.
  await clickButton(container, "Use workspace default")
  await settle(3)
  assert.equal(saves[3].choice, null)
  await clickButton(container, "claude-code")
  await clickButton(document.body, "codex")
  assert.deepEqual(pickerValues(container), ["codex", "openai/gpt-5.4"])
  await settle(4, Response.json({ error: "Account changed." }, { status: 409 }))
  assert.match(container.querySelector('[role="alert"]')!.textContent!, /Account changed/)
  assert.deepEqual(pickerValues(container), ["claude-code", "anthropic/claude-fable-5"])
  // The failed save leaves the earlier one undoable.
  await clickButton(container, "Undo")
  await settle(5)
  assert.deepEqual(saves[5].choice, saves[0].choice)

  // Leaving the page with saves in flight still sends them in order.
  await clickButton(container, "fast")
  await renderProfiles()
  await show()
  await clickButton(container, "Use workspace default")
  assert.equal(saves.length, 7)
  await settle(6)
  assert.equal(saves.length, 8)
  await settle(7)
  assert.equal(saves[7].choice, null)
  assert.deepEqual(pickerValues(container), ["claude-code", "anthropic/claude-fable-5"])
  // Undo returns to the save that finished after the page was reopened.
  await clickButton(container, "Undo")
  await settle(8)
  assert.deepEqual(saves[8].choice, { kind: "profile", id: "fast" })
})

test("Session preferences don’t report a fallback when the saved preset could not be loaded", async t => {
  const { container, renderPersonalDefault } = await sessionView(t)
  const props = {
    account: {
      id: "alex", name: "Alex", email: "alex@example.test", teamId: null, role: "member", signIn: null, mode: "dev",
      sessionPreference: { kind: "profile", id: "fast" },
    } as const,
    defaultLoading: false, onAccountChange: () => {},
    harnesses: [computerHarness("claude-code"), computerHarness("codex")],
    defaults: { harnessId: "claude-code", modelId: "anthropic/claude-fable-5" },
    models: [{ id: "anthropic/claude-fable-5", provider: "anthropic" }, { id: "openai/gpt-5.4", provider: "openai" }],
  }
  const status = () => container.querySelector('[role="status"]')?.textContent
  await renderPersonalDefault({ ...props, profileError: "Request failed" })
  assert.equal(status(), "Couldn’t load presets, so your default can’t be shown.")
  assert.deepEqual(pickerValues(container), [])

  await renderPersonalDefault({ ...props, defaultLoading: true })
  assert.equal(status(), "Loading your default…")
  await renderPersonalDefault({ ...props, profiles: {} })
  assert.match(status()!, /saved default isn’t available/)
  await renderPersonalDefault({ ...props, profiles: { fast: { harnessId: "codex", modelId: "openai/gpt-5.4" } } })
  assert.deepEqual(pickerValues(container), ["codex", "openai/gpt-5.4"])
})

test("Session preferences distinguish a failed model request from an empty model catalog", async t => {
  const { container, renderPersonalDefault } = await sessionView(t)
  const account = { id: "alex", name: "Alex", email: "alex@example.test", teamId: null, role: "member", signIn: null, mode: "dev" } as const
  const props = {
    account, onAccountChange: () => {}, defaultLoading: false,
    harnesses: [computerHarness("codex")], defaults: { harnessId: "codex", modelId: "openai/gpt-5.4" }, models: [],
  }
  const status = () => container.querySelector('[role="status"]')?.textContent
  await renderPersonalDefault(props)
  assert.equal(status(), "No harness and model are available.")
  await renderPersonalDefault({ ...props, modelLoadFailed: true })
  assert.equal(status(), "Couldn’t load models, so your default can’t be shown.")
  await renderPersonalDefault({ ...props, modelLoadFailed: true, defaultError: true })
  assert.equal(status(), "Couldn’t load harnesses, so your default can’t be shown.")
})

test("Session preferences wait for the current account’s harness catalog and ignore stale results", async t => {
  const { container, renderScopedPersonalDefault } = await sessionView(t)
  const catalog = {
    harnesses: [computerHarness("codex")],
    defaults: { harnessId: "codex", modelId: "openai/gpt-5.4" },
  }
  let resolveObsolete!: (value: typeof catalog) => void
  let rejectCurrent!: (error: Error) => void
  const obsolete = new Promise<typeof catalog>(resolve => { resolveObsolete = resolve })
  const current = new Promise<typeof catalog>((_, reject) => { rejectCurrent = reject })
  const requests = [Promise.resolve(catalog), obsolete, current]
  const render = await renderScopedPersonalDefault(() => requests.shift()!)
  const account = { id: "alex", name: "Alex", email: "alex@example.test", teamId: null, role: "member", signIn: null, mode: "dev" } as const
  const models = [{ id: "openai/gpt-5.4", provider: "openai" }]
  const status = () => container.querySelector('[role="status"]')?.textContent

  await render({ account, models })
  assert.equal(status(), "Using the workspace default.")
  await render({ account: { ...account, id: "bea" }, models })
  assert.equal(status(), "Loading your default…")
  await render({ account: { ...account, id: "chris" }, models })
  await act(() => resolveObsolete(catalog))
  assert.equal(status(), "Loading your default…")
  await act(() => rejectCurrent(new Error("Request failed")))
  assert.equal(status(), "Couldn’t load harnesses, so your default can’t be shown.")
})

test("A failed gateway refresh retains the account’s catalog and never enables extra approvals without permission", async t => {
  const { container, renderScopedPersonalDefault } = await sessionView(t)
  const catalog = {
    harnesses: [computerHarness("codex")],
    defaults: { harnessId: "codex", modelId: "openai/gpt-5.4" },
  }
  let rejectRefresh!: (error: Error) => void
  let rejectNewAccount!: (error: Error) => void
  const refresh = new Promise<typeof catalog>((_, reject) => { rejectRefresh = reject })
  const newAccount = new Promise<typeof catalog>((_, reject) => { rejectNewAccount = reject })
  const requests = [Promise.resolve({ ...catalog, yoloAllowed: false }), refresh, newAccount,
    Promise.resolve(catalog), Promise.resolve({ ...catalog, yoloAllowed: true })]
  const render = await renderScopedPersonalDefault(() => requests.shift()!)
  const props = {
    account: { id: "alex", name: "Alex", email: "alex@example.test", teamId: null, role: "member", signIn: null, mode: "dev" } as const,
    models: [{ id: "openai/gpt-5.4", provider: "openai" }],
    approval: ApprovalSchema.parse({
      id: "ask", sessionId: "session", runId: "run", toolName: "Review", summary: "Confirm this step", createdAt: "2025-01-01T00:00:00Z",
    }),
  }
  const status = () => container.querySelector('[role="status"]')?.textContent
  const extraApprovals = () => container.querySelector('[aria-label="More allow options"]')
  const workspaceDefault = "Using the workspace default."
  await render(props)
  assert.equal(status(), workspaceDefault)
  assert.equal(extraApprovals(), null)
  await render({ ...props, gatewayRevision: "saved" })
  assert.equal(status(), workspaceDefault)
  assert.equal(extraApprovals(), null)
  await act(() => rejectRefresh(new Error("Request failed")))
  assert.equal(status(), workspaceDefault)
  assert.equal(extraApprovals(), null)

  const next = { ...props, account: { ...props.account, id: "bea" } }
  await render(next)
  assert.equal(status(), "Loading your default…")
  assert.equal(extraApprovals(), null)
  await act(() => rejectNewAccount(new Error("Request failed")))
  assert.equal(status(), "Couldn’t load harnesses, so your default can’t be shown.")
  assert.equal(extraApprovals(), null)
  await render({ ...next, gatewayRevision: "no-policy" })
  assert.equal(status(), workspaceDefault)
  assert.equal(extraApprovals(), null)
  await render({ ...next, gatewayRevision: "allowed" })
  assert.ok(extraApprovals())
  await render({ ...next, gatewayRevision: "allowed", approval: { ...props.approval, toolName: TEST_PASSWORD_TOOL } })
  assert.equal(extraApprovals(), null, "a fake password is approved on its own, never by switching the session to YOLO")
})

test("Sandbox settings refresh and close a stale editor rather than retrying the save", async t => {
  const initialRevision = crypto.randomUUID()
  const newRevision = crypto.randomUUID()
  const submissions: Array<{ revision: string }> = []
  t.mock.method(globalThis, "fetch", async (path: string, init?: RequestInit) => {
    if (path === "/api/sharing-groups") return Response.json(sharingGroups)
    if (path === "/api/sandboxes") return Response.json({ sandboxes: [] })
    if (path === "/api/admin/settings/runtime") {
      return Response.json({
        sandboxIdleTimeoutSeconds: 900,
        releaseTaskSandboxesAfterTurn: false,
        openSandboxWarmPoolMin: 2,
        openSandboxWarmPoolMax: 10,
        openSandboxWarmPoolMaxConcurrentCreates: 3,
        openSandboxWarmPoolOverflow: "queue",
        openSandboxReadyTimeoutSeconds: 180,
        checkpointMaxBytes: 1024 ** 3,
        blueprints: [],
        updatedAt: null,
      })
    }
    assert.equal(path, "/api/admin/sandboxes/pools")
    const updated = submissions.length > 0
    if (init?.method === "PUT") {
      submissions.push(JSON.parse(String(init.body)))
      if (!updated) return Response.json({ error: "Settings changed" }, { status: 409 })
    }
    return Response.json({
      revision: updated ? newRevision : initialRevision,
      pools: [{ id: "gpu", name: updated ? "Updated pool" : "Original pool", nodePool: "gpu-workers" }],
      blueprintOverrides: {},
      blueprints: [],
    })
  })
  const { renderSandboxes } = await sessionView(t)
  const click = async (name: string) => {
    const button = Array.from(document.querySelectorAll("button")).find(button => button.textContent?.trim() === name)
    assert.ok(button, `Missing button: ${name}`)
    await act(async () => button.click())
  }
  await renderSandboxes()
  await click("Edit")
  assert.match(document.body.textContent!, /Edit Original pool/)
  await click("Save")
  assert.equal(document.querySelector("[role=dialog]"), null)
  assert.match(document.body.textContent!, /Sandbox settings changed while you were editing/)
  assert.match(document.body.textContent!, /Updated pool/)
  assert.equal(submissions.length, 1)
  await click("Edit")
  await click("Save")
  assert.deepEqual(submissions.map(submission => submission.revision), [initialRevision, newRevision])
})

test("Session execution settings support per-section save/reset and unified blueprint configuration", async t => {
  const revision = crypto.randomUUID()
  const runtimePuts: Array<Record<string, unknown>> = []
  const poolPuts: Array<Record<string, unknown>> = []
  let warmPoolMin = 2
  let warmPoolMinOverride: number | null = null
  let bpPoolId: string | undefined = "general"
  let failNextPoolPut = false
  let bpCpu = "1"
  let bpCpuOverride: string | null = null
  let bpMemory: string | null = "16Gi"
  let bpMemoryRequest: string | null = "8Gi"
  let runtimePutGate: Promise<void> | null = null

  const runtimeView = () => ({
    sandboxIdleTimeoutSeconds: 900,
    releaseTaskSandboxesAfterTurn: false,
    openSandboxWarmPoolMin: warmPoolMin,
    openSandboxWarmPoolMax: 10,
    openSandboxWarmPoolMaxConcurrentCreates: 3,
    openSandboxWarmPoolOverflow: "queue",
    openSandboxReadyTimeoutSeconds: 180,
    checkpointMaxBytes: 1024 ** 3,
    defaults: {
      sandboxIdleTimeoutSeconds: 900,
      releaseTaskSandboxesAfterTurn: false,
      openSandboxWarmPoolMin: 2,
      openSandboxWarmPoolMax: 10,
      openSandboxWarmPoolMaxConcurrentCreates: 3,
      openSandboxWarmPoolOverflow: "queue",
      openSandboxReadyTimeoutSeconds: 180,
      checkpointMaxBytes: 1024 ** 3,
    },
    overrides: {
      sandboxIdleTimeoutSeconds: null,
      releaseTaskSandboxesAfterTurn: null,
      openSandboxWarmPoolMin: warmPoolMinOverride,
      openSandboxWarmPoolMax: null,
      openSandboxWarmPoolMaxConcurrentCreates: null,
      openSandboxWarmPoolOverflow: null,
      openSandboxReadyTimeoutSeconds: null,
      checkpointMaxBytes: null,
    },
    blueprints: [{
      id: "portable-default",
      name: "Portable Kubernetes (Default)",
      description: "Warm Pod pool",
      defaults: { cpu: "1", cpuRequest: "500m", memory: "4Gi", memoryRequest: "4Gi", ephemeralStorageRequest: null, ephemeralStorageLimit: null, idleTimeoutSeconds: 900, prepareCommands: [] },
      overrides: { cpu: bpCpuOverride, cpuRequest: null, memory: bpMemory, memoryRequest: bpMemoryRequest, ephemeralStorageRequest: null, ephemeralStorageLimit: null, idleTimeoutSeconds: null, prepareCommands: null },
      effective: { cpu: bpCpu, cpuRequest: "500m", memory: bpMemory ?? "4Gi", memoryRequest: bpMemoryRequest ?? (bpMemory === "2Gi" ? bpMemory : "4Gi"), ephemeralStorageRequest: null, ephemeralStorageLimit: null, idleTimeoutSeconds: 900, prepareCommands: [] },
    }],
    updatedAt: warmPoolMinOverride !== null || bpCpuOverride !== null ? "2026-12-22T00:00:00.000Z" : null,
  })

  const poolsView = () => ({
    revision,
    pools: [
      { id: "general", name: "General pool", nodePool: "sandboxes-general" },
      { id: "gpu", name: "GPU pool", nodePool: "sandboxes-gpu", runtimeClassName: "gvisor" },
    ],
    blueprintOverrides: bpPoolId ? { "portable-default": { poolId: bpPoolId } } : {},
    blueprints: [{
      id: "portable-default",
      name: "Portable Kubernetes (Default)",
      defaultImageRef: "moyai-sandbox:v2",
      imageRef: "moyai-sandbox:v2",
      nodePool: bpPoolId === "gpu" ? "sandboxes-gpu" : bpPoolId === "general" ? "sandboxes-general" : undefined,
    }],
  })

  t.mock.method(globalThis, "fetch", async (path: string, init?: RequestInit) => {
    if (path === "/api/sharing-groups") return Response.json(sharingGroups)
    if (path === "/api/sandboxes") return Response.json({ sandboxes: [] })
    if (path === "/api/admin/sandboxes/pools") {
      if (init?.method === "PUT") {
        const body = JSON.parse(String(init.body)) as { blueprintOverrides?: Record<string, { poolId?: string }> }
        poolPuts.push(body)
        if (failNextPoolPut) {
          failNextPoolPut = false
          return Response.json({ error: "Pool store unavailable" }, { status: 500 })
        }
        bpPoolId = body.blueprintOverrides?.["portable-default"]?.poolId
      }
      return Response.json(poolsView())
    }
    if (path === "/api/admin/settings/runtime") {
      if (init?.method === "PUT") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>
        runtimePuts.push(body)
        if (runtimePutGate) await runtimePutGate
        if ("openSandboxWarmPoolMin" in body) {
          warmPoolMinOverride = body.openSandboxWarmPoolMin as number | null
          warmPoolMin = warmPoolMinOverride ?? 2
        }
        const bps = body.blueprints as Record<string, BlueprintOverrideInput | null> | undefined
        if (bps && "portable-default" in bps) {
          const patch = bps["portable-default"]
          const nextMemory = patch === null ? null : patch?.memory === undefined ? bpMemory : patch.memory
          const nextRequest = patch === null ? null : patch?.memoryRequest === undefined ? bpMemoryRequest : patch.memoryRequest
          if ((nextMemory ?? "4Gi") === "4Gi" && nextRequest === "8Gi") {
            return Response.json({ error: "Memory request must not exceed its memory limit (4Gi)." }, { status: 400 })
          }
          bpMemory = nextMemory
          bpMemoryRequest = nextRequest
          bpCpuOverride = patch === null ? null : (patch?.cpu ?? bpCpuOverride)
          bpCpu = bpCpuOverride ?? "1"
        }
      }
      return Response.json(runtimeView())
    }
    throw new Error(`Unexpected fetch: ${path}`)
  })

  const { window, renderSandboxes } = await sessionView(t)
  const setInput = async (input: HTMLInputElement, value: string) => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!
    await act(async () => {
      setter.call(input, value)
      input.dispatchEvent(new window.Event("input", { bubbles: true }))
    })
  }
  const click = async (name: string) => {
    const button = Array.from(document.querySelectorAll("button")).find(b => b.textContent?.trim() === name)
    assert.ok(button, `Missing button: ${name}`)
    await act(async () => button.click())
  }

  await renderSandboxes()
  assert.match(document.body.textContent!, /Session execution/)
  assert.match(document.body.textContent!, /1 blueprint/)
  assert.match(document.body.textContent!, /No blueprints/)
  assert.match(document.body.textContent!, /Global fallback: Warm pool/)
  assert.match(document.body.textContent!, /Global fallback: Lifecycle & checkpoints/)

  // Per-section warm pool save & reset sends only warm pool fields.
  const minInput = Array.from(document.querySelectorAll("label"))
    .find(l => l.textContent?.includes("Warm pool min"))?.querySelector("input")
  assert.ok(minInput)
  await setInput(minInput, "4")
  await click("Save warm pool")
  assert.deepEqual(runtimePuts[0], { openSandboxWarmPoolMin: 4 })
  assert.match(document.body.textContent!, /Warm pool defaults saved/)

  await click("Reset warm pool")
  assert.deepEqual(runtimePuts[1], {
    openSandboxWarmPoolMin: null,
    openSandboxWarmPoolMax: null,
    openSandboxWarmPoolMaxConcurrentCreates: null,
    openSandboxWarmPoolOverflow: null,
  })

  // Unified blueprint dialog edits both placement and CPU resources in one save.
  await click("Configure")
  assert.match(document.body.textContent!, /Configure Portable Kubernetes \(Default\)/)
  const poolSelect = document.querySelector<HTMLSelectElement>("[role=dialog] select")
  assert.ok(poolSelect)
  await act(async () => {
    poolSelect.value = "gpu"
    poolSelect.dispatchEvent(new window.Event("change", { bubbles: true }))
  })
  const cpuInput = Array.from(document.querySelectorAll("[role=dialog] label"))
    .find(l => l.textContent?.includes("CPU limit"))?.querySelector("input")
  assert.ok(cpuInput)
  await setInput(cpuInput, "4")
  await click("Save")
  assert.equal(poolPuts.length, 1)
  assert.equal(bpPoolId, "gpu")
  assert.deepEqual(runtimePuts[2], { blueprints: { "portable-default": { cpu: "4", cpuRequest: "500m" } } })

  await click("Configure")
  const field = (name: string) => {
    const input = Array.from(document.querySelectorAll("[role=dialog] label"))
      .find(label => label.textContent?.startsWith(name))?.querySelector("input")
    assert.ok(input, `Missing input: ${name}`)
    return input
  }
  assert.equal(field("Memory request").value, "8Gi")
  await setInput(field("Memory limit"), "4Gi")
  // Lowering the limit under an untouched stored request clamps the request in the same save.
  assert.match(field("Memory request").closest("label")?.textContent ?? "", /Saving lowers this request to the 4Gi memory limit/)
  await click("Save")
  assert.deepEqual(runtimePuts[3], { blueprints: { "portable-default": { memory: null, memoryRequest: "4Gi" } } })
  assert.equal(document.querySelector("[role=dialog]"), null)

  await click("Configure")
  assert.equal(field("Memory request").value, "4Gi")
  // An explicitly entered request above the limit still surfaces the server rejection.
  await setInput(field("Memory request"), "8Gi")
  await click("Save")
  assert.match(document.body.textContent!, /Memory request must not exceed its memory limit/)
  assert.deepEqual(runtimePuts[4], { blueprints: { "portable-default": { memoryRequest: "8Gi" } } })

  await setInput(field("Memory request"), "2Gi")
  await click("Save")
  assert.deepEqual(runtimePuts[5], { blueprints: { "portable-default": { memoryRequest: "2Gi" } } })
  assert.equal(document.querySelector("[role=dialog]"), null)

  await click("Configure")
  assert.equal(field("Memory request").value, "2Gi")
  await setInput(field("Memory request"), "")
  await click("Save")
  assert.deepEqual(runtimePuts[6], { blueprints: { "portable-default": { memoryRequest: null } } })
  assert.equal(document.querySelector("[role=dialog]"), null)

  await click("Configure")
  await setInput(field("Memory limit"), "2Gi")
  await click("Save")
  assert.deepEqual(runtimePuts[7], { blueprints: { "portable-default": { memory: "2Gi" } } })

  await click("Configure")
  assert.equal(field("Memory request").value, "")
  assert.match(field("Memory request").closest("label")?.textContent ?? "", /Currently inherited: 2Gi/)

  await setInput(field("Memory limit"), "16Gi")
  await setInput(field("Memory request"), "8Gi")
  await click("Save")
  assert.deepEqual(runtimePuts[8], { blueprints: { "portable-default": { memory: "16Gi", memoryRequest: "8Gi" } } })

  // A failed placement save after an automatic request reduction leaves the dialog retryable.
  await click("Configure")
  await setInput(field("Memory limit"), "4Gi")
  const retryPoolSelect = document.querySelector<HTMLSelectElement>("[role=dialog] select")
  assert.ok(retryPoolSelect)
  await act(async () => {
    retryPoolSelect.value = "general"
    retryPoolSelect.dispatchEvent(new window.Event("change", { bubbles: true }))
  })
  failNextPoolPut = true
  const poolPutsBefore = poolPuts.length
  await click("Save")
  assert.deepEqual(runtimePuts[9], { blueprints: { "portable-default": { memory: null, memoryRequest: "4Gi" } } })
  assert.match(document.body.textContent!, /Resource settings were saved, but updating sandbox placement failed/)
  assert.equal(field("Memory request").value, "4Gi")
  await click("Save")
  assert.equal(runtimePuts.length, 10)
  assert.equal(poolPuts.length, poolPutsBefore + 2)
  assert.equal(bpPoolId, "general")
  assert.equal(document.querySelector("[role=dialog]"), null)

  // A request typed while the runtime save is in flight survives the clamp sync and is resent on retry.
  await click("Configure")
  assert.equal(field("Memory request").value, "4Gi")
  await setInput(field("Memory limit"), "2Gi")
  const gatedPoolSelect = document.querySelector<HTMLSelectElement>("[role=dialog] select")
  assert.ok(gatedPoolSelect)
  await act(async () => {
    gatedPoolSelect.value = "gpu"
    gatedPoolSelect.dispatchEvent(new window.Event("change", { bubbles: true }))
  })
  failNextPoolPut = true
  let openRuntimePutGate!: () => void
  runtimePutGate = new Promise<void>(resolve => { openRuntimePutGate = resolve })
  await click("Save")
  assert.deepEqual(runtimePuts[10], { blueprints: { "portable-default": { memory: "2Gi", memoryRequest: "2Gi" } } })
  await setInput(field("Memory request"), "1Gi")
  runtimePutGate = null
  await act(async () => { openRuntimePutGate() })
  assert.match(document.body.textContent!, /Resource settings were saved, but updating sandbox placement failed/)
  assert.equal(field("Memory request").value, "1Gi")
  await click("Save")
  assert.deepEqual(runtimePuts[11], { blueprints: { "portable-default": { memoryRequest: "1Gi" } } })
  assert.equal(bpPoolId, "gpu")
  assert.equal(document.querySelector("[role=dialog]"), null)
})

test("Session execution settings ignore stale refresh and plugin-action pool reloads", async t => {
  const initialRevision = crypto.randomUUID()
  const savedRevision = crypto.randomUUID()
  const afterSyncRevision = crypto.randomUUID()

  const builtinTemplate = {
    id: "ubuntu-dev",
    name: "Ubuntu Dev",
    description: "Maintained Ubuntu template",
    source: "builtin" as const,
    resources: { cpuLimit: "2", memoryLimit: "4Gi" },
    security: { runAsRoot: false, allowSudo: true },
    lifecycle: { cleanupMode: "idle_timeout" as const, idleTimeoutSeconds: 900 },
    placement: {},
    prepareCommands: [],
  }
  const customPlugin = {
    id: "custom-git",
    name: "Custom Git Plugin",
    description: "Installed from Git",
    source: "custom" as const,
    repoUrl: "https://github.com/example/sandbox",
    commitSha: "aaaaaaa",
    resources: { cpuLimit: "2", memoryLimit: "4Gi" },
    security: { runAsRoot: false, allowSudo: false },
    lifecycle: { cleanupMode: "idle_timeout" as const, idleTimeoutSeconds: 900 },
    placement: {},
    prepareCommands: [],
  }
  const createdPlugin = {
    id: "from-template",
    name: "From Template",
    description: "Created from template",
    source: "custom" as const,
    resources: { cpuLimit: "2", memoryLimit: "4Gi" },
    security: { runAsRoot: false, allowSudo: false },
    lifecycle: { cleanupMode: "idle_timeout" as const, idleTimeoutSeconds: 900 },
    placement: {},
    prepareCommands: [],
  }

  const duringSyncRevision = crypto.randomUUID()
  let sandboxesGetCount = 0
  let poolsGetCount = 0
  let syncPostCount = 0
  let customDeleted = false
  let latestPoolName = "Original pool"
  let latestRevision = initialRevision
  const deferredRefreshSandboxes: Array<() => void> = []
  const deferredRefreshPools: Array<() => void> = []
  const deferredSyncPools: Array<() => void> = []
  const deferredSyncPost: Array<() => void> = []
  const deferredPoolPut: Array<() => void> = []

  const makePools = (revision: string, poolName: string, extraBlueprints: Array<{ id: string; name: string }> = [], includeCustom = true) => ({
    revision,
    pools: [{ id: "general", name: poolName, nodePool: "sandboxes-general" }],
    blueprintOverrides: {},
    blueprints: [
      { id: "ubuntu-dev", name: "Ubuntu Dev", defaultImageRef: "moyai:v2", imageRef: "moyai:v2" },
      ...(includeCustom ? [{ id: "custom-git", name: "Custom Git Plugin", defaultImageRef: "moyai:v2", imageRef: "moyai:v2" }] : []),
      ...extraBlueprints.map(bp => ({ ...bp, defaultImageRef: "moyai:v2", imageRef: "moyai:v2" })),
    ],
  })

  t.mock.method(globalThis, "fetch", async (path: string, init?: RequestInit) => {
    if (path === "/api/sharing-groups") return Response.json(sharingGroups)
    if (path === "/api/admin/settings/runtime") {
      return Response.json({
        sandboxIdleTimeoutSeconds: 900,
        releaseTaskSandboxesAfterTurn: false,
        openSandboxWarmPoolMin: 2,
        openSandboxWarmPoolMax: 10,
        openSandboxWarmPoolMaxConcurrentCreates: 3,
        openSandboxWarmPoolOverflow: "queue",
        openSandboxReadyTimeoutSeconds: 180,
        checkpointMaxBytes: 1024 ** 3,
        blueprints: [],
        updatedAt: null,
      })
    }
    if (path === "/api/sandboxes" && (!init?.method || init.method === "GET")) {
      sandboxesGetCount++
      if (sandboxesGetCount === 1) {
        return Response.json({ sandboxes: [builtinTemplate, customPlugin] })
      }
      // Second GET is the background refresh after creating a plugin; delay it so a later delete finishes first.
      await new Promise<void>(resolve => { deferredRefreshSandboxes.push(resolve) })
      return Response.json({ sandboxes: [builtinTemplate, customPlugin, createdPlugin] })
    }
    if (path === "/api/admin/sandboxes" && init?.method === "POST") {
      return Response.json({ sandbox: createdPlugin })
    }
    if (path === "/api/admin/sandboxes/custom-git/sync" && init?.method === "POST") {
      syncPostCount++
      if (syncPostCount === 2) {
        // Delay the second sync so a pool save starts before sync finishes and triggers reloadPools during the save.
        await new Promise<void>(resolve => { deferredSyncPost.push(resolve) })
      }
      return Response.json({ sandbox: { ...customPlugin, commitSha: syncPostCount === 1 ? "bbbbbbb" : "ccccccc" } })
    }
    if (path === "/api/admin/sandboxes/custom-git" && init?.method === "DELETE") {
      customDeleted = true
      return Response.json({ ok: true })
    }
    if (path === "/api/admin/sandboxes/pools") {
      if (init?.method === "PUT") {
        const body = JSON.parse(String(init.body)) as { pools: Array<{ name: string }>; revision: string }
        if (body.revision === afterSyncRevision) {
          await new Promise<void>(resolve => { deferredPoolPut.push(resolve) })
        }
        const nextRev = body.revision === initialRevision
          ? savedRevision
          : body.revision === savedRevision
            ? afterSyncRevision
            : duringSyncRevision
        latestRevision = nextRev
        latestPoolName = body.pools[0].name
        return Response.json(makePools(nextRev, latestPoolName, [{ id: "from-template", name: "From Template" }], !customDeleted))
      }
      poolsGetCount++
      if (poolsGetCount === 1) {
        return Response.json(makePools(initialRevision, "Original pool"))
      }
      if (poolsGetCount === 2) {
        // Delayed failing pool reload from background refresh after create: must not surface a stale error after a newer pool save succeeds.
        await new Promise<void>(resolve => { deferredRefreshPools.push(resolve) })
        return Response.json({ error: "Transient pool reload error" }, { status: 500 })
      }
      if (poolsGetCount === 3) {
        // Delayed pool reload from first syncPlugin
        await new Promise<void>(resolve => { deferredSyncPools.push(resolve) })
        return Response.json(makePools(savedRevision, "Renamed pool", [{ id: "from-template", name: "From Template" }]))
      }
      if (poolsGetCount === 4) {
        // Pool reload triggered by second syncPlugin while the third pool PUT is still in flight: serves pre-save state.
        return Response.json(makePools(afterSyncRevision, "Pool after sync", [{ id: "from-template", name: "From Template" }], !customDeleted))
      }
      return Response.json(makePools(latestRevision, latestPoolName, [{ id: "from-template", name: "From Template" }], !customDeleted))
    }
    throw new Error(`Unexpected fetch: ${init?.method ?? "GET"} ${path}`)
  })

  const { window, renderSandboxes } = await sessionView(t)
  const setInput = async (input: HTMLInputElement, value: string) => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!
    await act(async () => {
      setter.call(input, value)
      input.dispatchEvent(new window.Event("input", { bubbles: true }))
    })
  }
  const click = async (name: string) => {
    const button = Array.from(document.querySelectorAll("button")).find(b => b.textContent?.trim() === name)
    assert.ok(button, `Missing button: ${name}`)
    await act(async () => button.click())
  }

  await renderSandboxes()
  assert.match(document.body.textContent!, /Original pool/)
  assert.match(document.body.textContent!, /Custom Git Plugin/)

  // 1. Create a plugin from template -> triggers background refresh (delayed).
  await click("New from template")
  const dialogInputs = Array.from(document.querySelectorAll<HTMLInputElement>("[role=dialog] input"))
  await setInput(dialogInputs[0], "from-template")
  await setInput(dialogInputs[1], "From Template")
  await click("Create plugin")
  assert.equal(deferredRefreshSandboxes.length, 1)
  assert.equal(deferredRefreshPools.length, 1)

  // 2. While that background refresh is still in flight, rename the pool via PoolDialog.
  await click("Edit")
  const poolNameInput = Array.from(document.querySelectorAll("[role=dialog] label"))
    .find(l => l.textContent?.trim() === "Name")?.querySelector("input")
  assert.ok(poolNameInput)
  await setInput(poolNameInput, "Renamed pool")
  await click("Save")
  assert.match(document.body.textContent!, /Renamed pool/)

  // 3. Start syncPlugin (its GET /api/admin/sandboxes/pools is delayed).
  await click("Sync")
  assert.equal(deferredSyncPools.length, 1)

  // 4. While syncPlugin's pool reload is in flight, rename the pool again.
  await click("Edit")
  const poolNameInput2 = Array.from(document.querySelectorAll("[role=dialog] label"))
    .find(l => l.textContent?.trim() === "Name")?.querySelector("input")
  assert.ok(poolNameInput2)
  await setInput(poolNameInput2, "Pool after sync")
  await click("Save")
  assert.match(document.body.textContent!, /Pool after sync/)

  // 5. Resolve syncPlugin's stale pool reload; newer "Pool after sync" must remain.
  await act(async () => {
    deferredSyncPools.shift()!()
    await Promise.resolve()
  })
  assert.match(document.body.textContent!, /Pool after sync/)
  assert.doesNotMatch(document.body.textContent!, /Renamed pool/)

  // 5b. Reverse ordering: start syncPlugin, then start a pool save while sync is pending.
  // Sync finishes and its reloadPools reads pre-save state BEFORE the save finishes; the save must still win.
  await click("Sync")
  assert.equal(deferredSyncPost.length, 1)
  await click("Edit")
  const poolNameInput3 = Array.from(document.querySelectorAll("[role=dialog] label"))
    .find(l => l.textContent?.trim() === "Name")?.querySelector("input")
  assert.ok(poolNameInput3)
  await setInput(poolNameInput3, "Pool saved during sync")
  await click("Save")
  assert.equal(deferredPoolPut.length, 1)
  await act(async () => {
    deferredSyncPost.shift()!()
    await Promise.resolve()
  })
  await act(async () => {
    deferredPoolPut.shift()!()
    await Promise.resolve()
  })
  assert.match(document.body.textContent!, /Pool saved during sync/)
  assert.doesNotMatch(document.body.textContent!, /Pool after sync/)

  // 6. Delete Custom Git Plugin while the earlier background refresh is still in flight.
  const customRow = Array.from(document.querySelectorAll("article.management-row"))
    .find(row => row.textContent?.includes("Custom Git Plugin"))
  assert.ok(customRow)
  const deleteBtn = Array.from(customRow.querySelectorAll("button")).find(b => b.textContent?.trim() === "Delete")
  assert.ok(deleteBtn)
  await act(async () => deleteBtn.click())
  assert.equal(
    Array.from(document.querySelectorAll("article.management-row")).some(row => row.textContent?.includes("Custom Git Plugin")),
    false,
  )

  // 7. Resolve the stale background refresh; neither older pool name nor deleted plugin may return.
  await act(async () => {
    deferredRefreshSandboxes.shift()!()
    deferredRefreshPools.shift()!()
    await Promise.resolve()
  })

  assert.match(document.body.textContent!, /Pool saved during sync/)
  assert.doesNotMatch(document.body.textContent!, /Pool after sync/)
  assert.doesNotMatch(document.body.textContent!, /Original pool/)
  assert.doesNotMatch(document.body.textContent!, /Renamed pool/)
  assert.doesNotMatch(document.body.textContent!, /Transient pool reload error/)
  assert.match(document.body.textContent!, /Custom plugins \(1\)/)
  assert.match(document.body.textContent!, /From Template/)
  assert.equal(
    Array.from(document.querySelectorAll("article.management-row")).some(row => row.textContent?.includes("Custom Git Plugin")),
    false,
  )
})

test("generates and rotates a webhook secret without displaying it after dismissal", async t => {
  let configured = false
  let generated: string | undefined
  const url = "https://moyai.example.test/hooks/github"
  const copied = t.mock.fn(async (_value: string) => {})
  t.mock.method(globalThis, "fetch", async (path: string, init?: RequestInit) => {
    if (path === "/api/sharing-groups") return Response.json(sharingGroups)
    if (!path.endsWith("/github/webhook")) return Response.json({ installed: false, available: false })
    if (init?.method !== "POST") return Response.json({ configured, url })
    configured = true
    generated = randomBytes(32).toString("hex")
    return Response.json({ configured, url, secret: generated })
  })
  const { window, renderGitHub } = await sessionView(t)
  const clipboard = Object.getOwnPropertyDescriptor(globalThis, "navigator")
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: Object.assign(window.navigator, { clipboard: { writeText: copied } }) })
  t.after(() => clipboard ? Object.defineProperty(globalThis, "navigator", clipboard) : Reflect.deleteProperty(globalThis, "navigator"))
  const click = async (name: string) => {
    const button = [...document.querySelectorAll("button")].find(button => button.textContent?.trim() === name || button.getAttribute("aria-label") === name)
    assert.ok(button, `Missing button: ${name}`)
    await act(async () => button.click())
  }
  const secret = () => document.querySelector<HTMLInputElement>('input[aria-label="Generated signing secret"]')
  await renderGitHub()
  await click("Set up webhook")
  assert.equal(secret(), null)
  assert.equal(document.querySelector("details summary")?.textContent, "Use an existing secret")
  await click("Generate secret")
  assert.ok(generated && secret()?.value === generated)
  await click("Copy generated signing secret")
  assert.ok(copied.mock.calls[0]?.arguments[0] === generated)
  await click("Done")
  assert.equal(secret(), null)
  await click("Manage webhook")
  assert.equal(secret(), null)
  const previous = generated
  await click("Rotate secret")
  assert.ok(generated !== previous && secret()?.value === generated)
  await click("Close dialog")
  assert.equal(secret(), null)
})

test("GitHub workspace setup does not attribute personal repositories to the app", async t => {
  t.mock.method(globalThis, "fetch", async (path: string) => {
    if (path === "/api/sharing-groups") return Response.json(sharingGroups)
    if (path.endsWith("/github/status")) return Response.json({
      configured: true, managedApp: true, installed: true, suspended: false, linkedAccount: "octocat", organizations: ["Example"],
    })
    if (path.endsWith("/github/repositories")) return Response.json({ repositories: [{ id: 1, fullName: "octocat/personal" }] })
    return Response.json({ configured: false, url: "https://moyai.example.test/hooks/github" })
  })
  const { container, renderGitHub } = await sessionView(t)
  await renderGitHub()
  assert.equal(container.querySelector(".integration-access p")?.textContent, "Moyai GitHub App · Example")
  assert.ok([...container.querySelectorAll("button")].some(button => button.textContent === "View your repositories"))
})

test("GitLab bot-only projects are available from workspace setup, not from personal account setup", async t => {
  const fetched = t.mock.method(globalThis, "fetch", async (path: string) => path.endsWith("/gitlab/status")
    ? Response.json({ configured: true, host: "gitlab.example.test", oauth: false, bot: true, connected: false })
    : Response.json({ repositories: [] }))
  const { container, renderGitLab } = await sessionView(t)
  const hasProjects = () => [...container.querySelectorAll("button")].some(button => button.textContent === "View projects")
  await renderGitLab(true)
  assert.ok(hasProjects())
  assert.equal(fetched.mock.calls.filter(call => String(call.arguments[0]).endsWith("/gitlab/repositories")).length, 1)
  await renderGitLab(false)
  assert.ok(!hasProjects())
  assert.equal(fetched.mock.calls.filter(call => String(call.arguments[0]).endsWith("/gitlab/repositories")).length, 1)
})

async function draftScenario(t: TestContext) {
  t.mock.method(globalThis, "fetch", async () => Response.json({ bots: [], installed: false, available: false }))
  const view = await sessionView(t)
  const { window, form, container } = view
  const requests: XMLHttpRequest[] = []
  t.mock.method(window.XMLHttpRequest.prototype, "send", function (this: XMLHttpRequest) { requests.push(this) })
  const abort = t.mock.method(window.XMLHttpRequest.prototype, "abort", function (this: XMLHttpRequest) { this.dispatchEvent(new window.Event("loadend")) })
  const session = (id: string) => SessionSchema.parse({
    id, title: id, userId: "alex", harnessId: "h", modelId: "test-model", blueprintId: "b", status: "idle",
    createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(), lastActiveAt: new Date(0).toISOString(),
  })
  const text = () => form().querySelector("textarea")!.value
  return {
    ...view, requests, abort, text, a: session("a"), b: session("b"),
    /** The mention editor, once its chunk has arrived. */
    editor: async () => {
      await act(() => view.preloadPromptInput())
      return form().querySelector<HTMLElement>("[contenteditable]")
    },
    files: () => form().querySelectorAll(".draft-file").length,
    alert: () => container.querySelector('[role="alert"]')?.textContent,
    type: (value: string) => act(() => {
      const input = form().querySelector("textarea")!
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(input, value)
      input.dispatchEvent(new window.Event("input", { bubbles: true }))
    }),
    attach: () => act(async () => {
      const picker = form().querySelector<HTMLInputElement>('input[type="file"]')!
      Object.defineProperty(picker, "files", { value: [new window.File(["a"], "a.txt")] })
      picker.dispatchEvent(new window.Event("change", { bubbles: true }))
    }),
    send: () => act(async () => form().querySelector<HTMLButtonElement>('button[type="submit"]')!.click()),
    finishUpload: () => act(async () => {
      Object.defineProperties(requests[0], { status: { value: 201 }, response: { value: { id: "file-a", name: "a.txt", size: 1 } } })
      requests[0].dispatchEvent(new window.Event("loadend"))
    }),
  }
}

/** A session's composer whose send answers when the test says, and a conversation the test can add recorded messages to. */
async function sendScenario(t: TestContext) {
  const v = await draftScenario(t)
  const recorded: SessionEvent[] = []
  let answer!: (result?: { runId?: string }) => void, refuse!: (error: Error) => void
  const submit = t.mock.fn<React.ComponentProps<typeof import("../src/components/SessionView").SessionView>["onSubmitPrompt"]>(
    () => new Promise((resolve, reject) => { answer = resolve; refuse = reject }))
  const draft = new ComposerDraft()
  let session: Session = v.a, extra: Partial<React.ComponentProps<typeof import("../src/components/SessionView").SessionView>> = {}
  const draw = () => v.render(false, session, [], undefined, [], {
    composerDraft: draft, onSubmitPrompt: submit, timeline: v.createSessionTimeline(recorded).snapshot(), ...extra })
  return {
    ...v, draft, submit,
    open: (next: Session, overrides: typeof extra = {}) => {
      if (next.id !== session.id) recorded.length = 0
      session = next
      extra = overrides
      return draw()
    },
    /** The server's event for a message reaches the conversation. */
    record: (seq: number, text: string, runId: string | null, payload: SessionEvent["payload"] = { userAuthored: true }) => {
      recorded.push({ id: `event-${seq}`, sessionId: session.id, runId, seq, createdAt: new Date(0).toISOString(), kind: "user_message", payload: { text, ...payload } })
      return draw()
    },
    answer: (result?: { runId?: string }) => act(async () => answer(result)),
    refuse: (message: string) => act(async () => refuse(new Error(message))),
    messages: () => [...v.container.querySelectorAll(".transcript .user-message")].map(message => message.querySelector("p, div")?.textContent ?? message.textContent),
  }
}

test("a sent message shows in the conversation and leaves the composer at the tap, and is not shown twice when the server records it", async t => {
  const v = await sendScenario(t)
  await v.open(v.a)
  await v.type("hello")
  await v.send()
  // Nothing has come back from the server yet.
  assert.equal(v.submit.mock.callCount(), 1)
  assert.equal(v.messages().length, 1)
  assert.match(v.messages()[0]!, /hello/)
  assert.equal(v.text(), "")
  await v.answer({ runId: "run-1" })
  assert.equal(v.messages().length, 1)
  await v.record(1, "hello", "run-1")
  assert.equal(v.messages().length, 1)
  assert.deepEqual(v.draft.get().sends, [])
  // The same words again are a second message: nothing is matched by its text.
  await v.type("hello")
  await v.send()
  assert.equal(v.messages().length, 2)
  await v.answer({ runId: "run-2" })
  await v.record(2, "hello", "run-2")
  assert.equal(v.messages().length, 2)
})

test("the recorded message takes the shown one's place without pulling a reader who scrolled up back down", async t => {
  const v = await sendScenario(t)
  await v.open(v.a)
  await v.record(1, "earlier", "run-0")
  const conversation = v.container.querySelector<HTMLElement>(".transcript")!
  // jsdom lays nothing out, so the conversation is given a height to scroll in.
  Object.defineProperties(conversation, { scrollHeight: { value: 2000 }, clientHeight: { value: 500 } })
  await v.type("hello")
  await v.send()
  assert.equal(conversation.scrollTop, 2000, "a message just sent is gone to")
  await act(() => {
    conversation.scrollTop = 300
    conversation.dispatchEvent(new v.window.Event("scroll", { bubbles: true }))
  })
  await v.answer({ runId: "run-1" })
  await v.record(2, "hello", "run-1")
  assert.equal(v.messages().length, 2)
  assert.equal(conversation.scrollTop, 300)
  // A second message sent while the first is still only shown is new too, and is gone to.
  await v.type("one")
  await v.send()
  await v.answer({ runId: "run-2" })
  await act(async () => {
    conversation.scrollTop = 300
    conversation.dispatchEvent(new v.window.Event("scroll", { bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 5))
  })
  await v.type("two")
  await v.send()
  assert.equal(v.messages().length, 4)
  assert.equal(conversation.scrollTop, 2000)
})

test("a recorded message that arrives before the server's answer takes the shown one's place at once", async t => {
  const v = await sendScenario(t)
  await v.open(v.a)
  await v.record(1, "earlier", "run-0")
  await v.type("hello")
  await v.send()
  assert.equal(v.messages().length, 2)
  // A message from Slack in the same moment is someone else's and leaves the shown one where it is.
  await v.record(2, "from Slack", "run-s", { source: { kind: "slack" } })
  assert.equal(v.messages().length, 3)
  await v.record(3, "hello", "run-1")
  assert.equal(v.messages().length, 3)
  await v.answer({ runId: "run-1" })
  assert.equal(v.messages().length, 3)
  assert.deepEqual(v.draft.get().sends, [])
})

test("a send that fails takes its message out of the conversation and puts the words and files back, with the error", async t => {
  const v = await sendScenario(t)
  await v.open(v.a)
  await v.type("with file")
  await v.attach()
  await v.send()
  await v.finishUpload()
  assert.deepEqual([v.messages().length, v.text(), v.files()], [1, "", 0])
  // Words written while it was on its way stay, after the ones that come back.
  await v.type("and more")
  await v.refuse("The server is busy.")
  assert.deepEqual([v.messages().length, v.text(), v.files()], [0, "with file\nand more", 1])
  assert.equal(v.alert(), "The server is busy.")
  // Sending again uses the file that is already uploaded.
  await v.send()
  assert.deepEqual(v.submit.mock.calls[1].arguments[2]?.uploadIds, ["file-a"])
  await v.answer({ runId: "run-1" })
  assert.deepEqual([v.messages().length, v.text(), v.files()], [1, "", 0])
})

test("words written while a message's files upload stay in the composer when it is sent", async t => {
  const v = await sendScenario(t)
  await v.open(v.a)
  await v.type("with file")
  await v.attach()
  await v.send()
  await v.type("with file and one more thing")
  await v.finishUpload()
  assert.deepEqual([v.messages().length, v.text(), v.files()], [1, "with file and one more thing", 0])
  assert.equal(v.submit.mock.calls[0].arguments[0], "with file")
  await v.refuse("The server is busy.")
  assert.deepEqual([v.messages().length, v.text(), v.files()], [0, "with file and one more thing", 1])
})

test("an answer that names no run leaves nothing to wait for, so the shown message goes", async t => {
  const v = await sendScenario(t)
  await v.open(v.a)
  await v.type("hello")
  await v.send()
  assert.equal(v.messages().length, 1)
  await v.answer()
  assert.deepEqual([v.messages().length, v.text(), v.draft.get().sends.length], [0, "", 0])
})

test("a message sent while a turn is running shows at once, and gives way to the recorded one whether it was queued or steered in", async t => {
  const v = await sendScenario(t)
  const queued = [{ id: "run-q" }]
  await v.open({ ...v.a, status: "running" }, { queuesFollowUps: true, activeRunId: "run-a", followUpRuns: queued, runningRunId: "run-a" })
  await v.record(1, "first", "run-a")
  await v.type("second")
  await v.send()
  assert.equal(v.messages().length, 2)
  await v.answer({ runId: "run-q" })
  await v.record(2, "second", "run-q")
  assert.equal(v.messages().length, 2)
  assert.match(v.container.querySelector(".transcript .queue-badge")?.textContent ?? "", /Queued · 1 of 1/)
  // A steered message is recorded under the run that was already going, so it is known by coming after the tap.
  await v.type("third")
  await v.send()
  assert.equal(v.messages().length, 3)
  await v.answer({ runId: "run-a" })
  assert.equal(v.messages().length, 3)
  await v.record(3, "third", "run-a", { steered: true })
  assert.equal(v.messages().length, 3)
  assert.deepEqual(v.draft.get().sends, [])
})

test("Home, a command and a teammate's session keep their words until the server has answered", async t => {
  const v = await sendScenario(t)
  await v.render(false, null, [], undefined, [], { composerDraft: v.draft, onSubmitPrompt: v.submit })
  await v.type("start something")
  await v.send()
  assert.equal(v.text(), "start something")
  assert.deepEqual(v.draft.get().sends, [])
  await v.answer()
  assert.equal(v.text(), "")
  await v.open({ ...v.a, sharedBy: "Sam" })
  await v.type("for Sam")
  await v.send()
  assert.deepEqual([v.text(), v.messages().length], ["for Sam", 0])
  await v.answer()
  assert.equal(v.text(), "")
  await v.open(v.b)
  await v.type("!help")
  await v.send()
  assert.deepEqual([v.text(), v.messages().length], ["!help", 0])
  await v.answer()
})

test("a bot chat and a session started in Slack show a sent message at the tap like any other", async t => {
  const { bot, chat } = botChat()
  const v = await sendScenario(t)
  await v.open(chat(bot.ownerId))
  await v.type("to the bot")
  await v.send()
  assert.deepEqual([v.text(), v.messages().length], ["", 1])
  await v.answer({ runId: "run-1" })
  await v.record(1, "to the bot", "run-1")
  assert.equal(v.messages().length, 1)
  await v.open(v.b, { slackDestination: "#general" })
  await v.record(2, "from the thread", "run-s", { source: { kind: "slack" } })
  await v.type("from the web")
  await v.send()
  assert.deepEqual([v.text(), v.messages().length], ["", 2])
  await v.answer({ runId: "run-2" })
  await v.record(3, "from the web", "run-2")
  assert.equal(v.messages().length, 2)
})

test("a send that fails while its page is hidden has its words back in the mention editor when the page is shown", async t => {
  const v = await mentionScenario(t)
  const draft = new ComposerDraft()
  draft.setMessage({ text: "keep this", mentions: [] })
  let refuse!: (error: Error) => void
  const submit = t.mock.fn(() => new Promise<void>((_resolve, reject) => { refuse = reject }))
  await act(() => v.preloadPromptInput())
  const draw = () => v.render(false, v.a, [], undefined, [], { ...v.mentions, composerDraft: draft, onSubmitPrompt: submit })
  await draw()
  await v.send()
  v.show("hidden")
  await draw()
  await act(async () => refuse(new Error("No connection.")))
  v.show("visible")
  await draw()
  assert.equal(v.form().querySelector<HTMLElement>("[contenteditable]")?.textContent, "keep this")
  assert.equal(draft.get().message.text, "keep this")
})

test("a failed send puts its words back in the mention editor", async t => {
  const v = await mentionScenario(t)
  const draft = new ComposerDraft()
  draft.setMessage({ text: "ask @github now", mentions: [{ kind: "connector", name: "github", start: 4 }] })
  let refuse!: (error: Error) => void
  const submit = t.mock.fn(() => new Promise<void>((_resolve, reject) => { refuse = reject }))
  await act(() => v.preloadPromptInput())
  await v.render(false, v.a, [], undefined, [], { ...v.mentions, composerDraft: draft, onSubmitPrompt: submit })
  const editor = v.form().querySelector<HTMLElement>("[contenteditable]")!
  // The editor draws a mention as its name beside an icon.
  assert.equal(editor.textContent, "ask github now")
  await v.send()
  assert.equal(editor.textContent, "")
  assert.equal(v.container.querySelectorAll(".transcript .user-message").length, 1)
  await act(async () => refuse(new Error("No connection.")))
  assert.equal(editor.textContent, "ask github now")
  assert.deepEqual(draft.get().message, { text: "ask @github now", mentions: [{ kind: "connector", name: "github", start: 4 }] })
  assert.equal(v.container.querySelectorAll(".transcript .user-message").length, 0)
  assert.equal(v.alert(), "No connection.")
})

test("a message that names a teammate asks them in: it is not sent to the agent or drawn as a prompt", async t => {
  const v = await mentionScenario(t)
  const draft = new ComposerDraft()
  const tin = { name: "Tin Nguyen", email: "tin@example.test" }
  draft.setMessage({ text: "  @Tin Nguyen can you check this?", mentions: [], people: [{ ...tin, start: 2 }] })
  const submit = t.mock.fn(async () => {})
  const ask = t.mock.fn(async (_text: string, _people: { start: number; email: string }[]) => {})
  await act(() => v.preloadPromptInput())
  await v.render(false, v.a, [], undefined, [], { ...v.mentions, composerDraft: draft, onSubmitPrompt: submit, onAskPeople: ask })
  const editor = v.form().querySelector<HTMLElement>("[contenteditable]")!
  assert.equal(editor.textContent, "  @Tin Nguyen can you check this?")
  assert.equal(editor.querySelector(".inline-mention")?.textContent, "@Tin Nguyen")
  await v.send()
  // The name's place is counted from the first word, as the server reads it.
  assert.deepEqual(ask.mock.calls.map(call => call.arguments), [["@Tin Nguyen can you check this?", [{ email: tin.email, start: 0 }]]])
  assert.equal(submit.mock.callCount(), 0)
  assert.equal(draft.get().message.text, "")
  assert.equal(v.container.querySelectorAll(".transcript .user-message").length, 0)

  // With a connector or a file it is refused before it leaves, and the words stay.
  draft.setMessage({ text: "@Tin Nguyen see @github", mentions: [{ kind: "connector", name: "github", start: 16 }], people: [{ ...tin, start: 0 }] })
  await v.render(false, v.a, [], undefined, [], { ...v.mentions, composerDraft: draft, onSubmitPrompt: submit, onAskPeople: ask })
  await v.send()
  assert.equal(v.alert(), "A message to a teammate carries text only, without files or tools.")
  assert.equal(ask.mock.callCount(), 1)
  assert.equal(draft.get().message.text, "@Tin Nguyen see @github")

  // What the server refuses is said under the composer, and the words stay.
  draft.setMessage({ text: "@Tin Nguyen again", mentions: [], people: [{ ...tin, start: 0 }] })
  ask.mock.mockImplementation(async () => { throw new Error("That person cannot be asked into this session.") })
  await v.render(false, v.a, [], undefined, [], { ...v.mentions, composerDraft: draft, onSubmitPrompt: submit, onAskPeople: ask })
  await v.send()
  assert.equal(v.alert(), "That person cannot be asked into this session.")
  assert.equal(draft.get().message.text, "@Tin Nguyen again")
  assert.equal(submit.mock.callCount(), 0)
})

test("where people cannot be asked in, a teammate's name in a kept draft is sent as plain words to the agent", async t => {
  const v = await mentionScenario(t)
  const draft = new ComposerDraft()
  draft.setMessage({ text: "@Tin Nguyen hello", mentions: [], people: [{ name: "Tin Nguyen", email: "tin@example.test", start: 0 }] })
  const submit = t.mock.fn(async () => {})
  await act(() => v.preloadPromptInput())
  await v.render(false, v.a, [], undefined, [], { ...v.mentions, composerDraft: draft, onSubmitPrompt: submit })
  await v.send()
  assert.equal(submit.mock.calls[0].arguments[0 as never], "@Tin Nguyen hello")
})

test("each session keeps its own unsent text and files while another is open", async t => {
  const v = await draftScenario(t)
  await v.render(false, v.a)
  await v.type("half typed")
  await v.attach()
  await v.render(false, v.b)
  assert.deepEqual([v.text(), v.files()], ["", 0])
  await v.type("other")
  await v.render(false)
  assert.deepEqual([v.text(), v.files()], ["", 0])
  await v.render(false, v.a)
  assert.deepEqual([v.text(), v.files()], ["half typed", 1])
  await v.render(false, v.b)
  assert.equal(v.text(), "other")
})

test("a send waiting on an upload finishes for its own session after the person leaves", async t => {
  const v = await draftScenario(t)
  const other = t.mock.fn(async () => {})
  await v.render(false, v.a)
  await v.type("with file")
  await v.attach()
  await v.send()
  await v.render(false, v.b, [], undefined, [], { onSubmitPrompt: other })
  await v.render(false, v.a)
  assert.equal(v.form().querySelector<HTMLButtonElement>('button[type="submit"]')!.getAttribute("aria-label"), "Sending…")
  await v.render(false, v.b, [], undefined, [], { onSubmitPrompt: other })
  await v.type("typed in b")
  await v.finishUpload()
  assert.equal(v.abort.mock.callCount(), 0)
  assert.equal(other.mock.callCount(), 0)
  assert.equal(v.submit.mock.callCount(), 1)
  const [text, , batch] = v.submit.mock.calls[0].arguments
  assert.equal(text, "with file")
  assert.deepEqual(batch?.uploadIds, ["file-a"])
  assert.equal(v.text(), "typed in b")
  await v.render(false, v.a)
  assert.deepEqual([v.text(), v.files()], ["", 0])
})

test("opening another page does not cancel an upload", async t => {
  const v = await draftScenario(t)
  await v.render(false, v.a)
  await v.attach()
  await v.send()
  v.show("hidden")
  await v.render(false, v.a)
  await v.finishUpload()
  assert.equal(v.abort.mock.callCount(), 0)
  assert.equal(v.submit.mock.callCount(), 1)
  v.show("visible")
  await v.render(false, v.a)
  assert.equal(v.files(), 0)
})

/** A draft scenario whose mention editor can load. Lexical's development build refuses nodes without JSON import,
    which the composer never uses, so the editor's chunk is read as a production build. */
async function mentionScenario(t: TestContext) {
  const v = await draftScenario(t)
  const mode = process.env.NODE_ENV
  process.env.NODE_ENV = "production"
  t.after(() => {
    if (mode === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = mode
  })
  // jsdom cannot focus an editable element, so the editor taking focus is read from the request it is sent.
  const { createEditor } = await import("lexical")
  const focus = t.mock.method(Object.getPrototypeOf(createEditor()) as { focus(): void }, "focus")
  return { ...v, mentions: { mentionsEnabled: true }, editorFocused: () => focus.mock.callCount() > 0 }
}

test("the composer takes words while the mention editor loads, then hands them and the typing to it", async t => {
  const v = await mentionScenario(t)
  await v.render(false, v.a, [], undefined, [], v.mentions)
  const plain = v.form().querySelector("textarea")!
  assert.equal(plain.disabled, false)
  plain.focus()
  await v.type("half typed")
  const editor = await v.editor()
  assert.equal(editor?.textContent, "half typed")
  assert.equal(v.form().querySelector("textarea"), null)
  assert.equal(v.editorFocused(), true)
})

/** jsdom cannot focus an editable element, and an editor asked to try reads its selection back from a page that never
    moved it. So the request is answered here: where the editor's selection was when it was asked is kept, and it is
    told it has focus. */
async function editorFocusRequests(t: TestContext) {
  const { createEditor, $getSelection, $isRangeSelection } = await import("lexical")
  type Editor = ReturnType<typeof createEditor>
  const selections: unknown[] = []
  t.mock.method(Object.getPrototypeOf(createEditor()) as Editor, "focus", function (this: Editor, done?: () => void) {
    selections.push(this.read(() => {
      const selection = $getSelection()
      return $isRangeSelection(selection) ? { from: selection.anchor.offset, to: selection.focus.offset, text: selection.getTextContent() } : null
    }))
    done?.()
  })
  return selections
}

test("typing carries on in the mention editor at the caret or selection the plain box held", async t => {
  const v = await mentionScenario(t)
  const selections = await editorFocusRequests(t)
  await v.render(false, v.a, [], undefined, [], v.mentions)
  const plain = v.form().querySelector("textarea")!
  plain.focus()
  await v.type("half typed")
  plain.setSelectionRange(2, 7)
  assert.ok(await v.editor())
  assert.deepEqual(selections, [{ from: 2, to: 7, text: "lf ty" }])
  // A selection made right to left is handed over that way round, so extending it goes on leftward.
  await v.render(false, v.b, [], undefined, [], { ...v.mentions, mentionsEnabled: false })
  const second = v.form().querySelector("textarea")!
  second.focus()
  await v.type("half typed")
  second.setSelectionRange(2, 7, "backward")
  await v.render(false, v.b, [], undefined, [], v.mentions)
  assert.deepEqual(selections.at(-1), { from: 7, to: 2, text: "lf ty" })
})

test("a / written in the plain box opens the editor's picker when the editor arrives", async t => {
  const v = await mentionScenario(t)
  await editorFocusRequests(t)
  await v.render(false, v.a, [], undefined, [], v.mentions)
  const plain = v.form().querySelector("textarea")!
  plain.focus()
  await v.type("/")
  plain.setSelectionRange(1, 1)
  const editor = (await v.editor())!
  await act(async () => {
    editor.dispatchEvent(new v.window.FocusEvent("focusin", { bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  assert.ok(editor.getAttribute("aria-controls"), "the picker is open")
  assert.ok([...v.window.document.querySelectorAll('[role="option"]')].some(option => option.textContent?.startsWith("/goal")))
})

test("an IME composition in the plain box is finished there before the mention editor takes its place", async t => {
  const v = await mentionScenario(t)
  await v.render(false, v.a, [], undefined, [], v.mentions)
  const plain = v.form().querySelector("textarea")!
  plain.focus()
  await act(() => { plain.dispatchEvent(new v.window.CompositionEvent("compositionstart", { bubbles: true })) })
  await v.type("say にほ")
  assert.ok(!await v.editor(), "the editor waits")
  assert.ok(v.form().querySelector("textarea") === plain, "the box being composed in stays")
  // Some browsers report the composed words only after the composition ends, so they are read from the box then.
  Object.getOwnPropertyDescriptor(v.window.HTMLTextAreaElement.prototype, "value")!.set!.call(plain, "say 日本")
  await act(() => { plain.dispatchEvent(new v.window.CompositionEvent("compositionend", { bubbles: true, data: "日本" })) })
  const editor = v.form().querySelector<HTMLElement>("[contenteditable]")
  assert.equal(editor?.textContent, "say 日本")
  assert.equal(v.form().querySelector("textarea"), null)
  assert.equal(v.editorFocused(), true)
})

test("a composition still under way when its box is left is not cut by the mention editor", async t => {
  const v = await mentionScenario(t)
  await v.render(false, v.a, [], undefined, [], v.mentions)
  const plain = v.form().querySelector("textarea")!
  plain.focus()
  await act(() => { plain.dispatchEvent(new v.window.CompositionEvent("compositionstart", { bubbles: true })) })
  await v.type("say にほ")
  // A tap elsewhere can take focus before the keyboard has handed over the words.
  await act(() => { plain.blur() })
  assert.ok(!await v.editor(), "the editor waits")
  Object.getOwnPropertyDescriptor(v.window.HTMLTextAreaElement.prototype, "value")!.set!.call(plain, "say 日本")
  await act(() => { plain.dispatchEvent(new v.window.CompositionEvent("compositionend", { bubbles: true, data: "日本" })) })
  assert.equal(v.form().querySelector<HTMLElement>("[contenteditable]")?.textContent, "say 日本")
})

test("a composition that changes nothing in the plain box leaves the draft's mentions alone", async t => {
  const v = await mentionScenario(t)
  const draft = new ComposerDraft()
  const held = { text: "ask @github now", mentions: [{ kind: "connector" as const, name: "github", start: 4 }] }
  draft.setMessage(held)
  await v.render(false, v.a, [], undefined, [], { ...v.mentions, composerDraft: draft })
  const plain = v.form().querySelector("textarea")!
  plain.focus()
  await act(() => { plain.dispatchEvent(new v.window.CompositionEvent("compositionstart", { bubbles: true })) })
  await act(() => { plain.dispatchEvent(new v.window.CompositionEvent("compositionend", { bubbles: true, data: "" })) })
  assert.deepEqual(draft.get().message, held)
})

test("a mention editor does not take focus from a box that was left before it arrived", async t => {
  const v = await mentionScenario(t)
  await v.render(false, v.a, [], undefined, [], v.mentions)
  const plain = v.form().querySelector("textarea")!
  plain.focus()
  // Compared by identity: a failed comparison of two elements would print both documents.
  assert.ok(document.activeElement === plain)
  v.show("hidden")
  await v.render(false, v.a, [], undefined, [], v.mentions)
  // A browser takes focus off a box that is no longer drawn.
  plain.blur()
  v.show("visible")
  await v.render(false, v.a, [], undefined, [], v.mentions)
  assert.ok(await v.editor())
  assert.equal(v.editorFocused(), false)
})

test("a skill chosen for the message holds the plain box until the editor has put it in", async t => {
  const v = await mentionScenario(t)
  const inserted = t.mock.fn()
  const skill = { id: "skill-1", name: "release-notes", version: null, updatedAt: null }
  // Words left from an earlier visit must not go out without the skill either.
  await v.render(false, null)
  await v.type("write them up")
  const waiting = { ...v.mentions, pendingSkill: skill, onSkillInserted: inserted }
  await v.render(false, null, [], undefined, [], waiting)
  assert.equal(v.form().querySelector("textarea")!.disabled, true)
  const send = () => v.form().querySelector<HTMLButtonElement>('button[type="submit"]')!
  assert.equal(send().disabled, true)
  await act(async () => v.form().dispatchEvent(new v.window.Event("submit", { bubbles: true, cancelable: true })))
  assert.equal(v.submit.mock.callCount(), 0)
  const editor = await v.editor()
  assert.match(editor?.textContent ?? "", /write them up.*release-notes/)
  assert.equal(inserted.mock.callCount(), 1)
  // The page clears the skill once it is in, and the message can go.
  await v.render(false, null, [], undefined, [], v.mentions)
  assert.equal(send().disabled, false)
})

test("on Home the plain box grows with a long draft while it stands in for the mention editor", async t => {
  const v = await mentionScenario(t)
  t.mock.getter(v.window.HTMLTextAreaElement.prototype, "scrollHeight", () => 180)
  await v.render(false, null, [], undefined, [], v.mentions)
  await v.type("one\ntwo\nthree\nfour\nfive\nsix")
  assert.equal(v.form().querySelector("textarea")!.style.height, "180px")
  // Without mentions, Home keeps its four rows.
  await v.render(false, null)
  assert.equal(v.form().querySelector("textarea")!.style.height, "")
})

test("a mention editor fetched ahead is in the composer's first draw, with the draft and no focus", async t => {
  const v = await mentionScenario(t)
  await v.render(false, v.a)
  await v.type("kept draft")
  await v.preloadPromptInput()
  await v.render(false, v.b, [], undefined, [], v.mentions)
  assert.equal(v.form().querySelector("textarea"), null)
  assert.ok(v.form().querySelector("[contenteditable]"))
  await v.render(false, v.a, [], undefined, [], v.mentions)
  assert.equal(v.form().querySelector("[contenteditable]")?.textContent, "kept draft")
  assert.equal(v.editorFocused(), false)
})

test("a send that fails after the person leaves keeps its text and error", async t => {
  const v = await draftScenario(t)
  let fail!: (error: Error) => void
  v.submit.mock.mockImplementation(() => new Promise<void>((_resolve, reject) => { fail = reject }))
  await v.render(false, v.a)
  await v.type("slow one")
  await v.send()
  await v.render(false, v.b)
  await act(async () => fail(new Error("Server refused")))
  assert.equal(v.alert(), undefined)
  await v.render(false, v.a)
  assert.equal(v.text(), "slow one")
  assert.match(v.alert() ?? "", /Server refused/)
})

for (const [event, end] of [
  ["signing out", ({ unmount }) => unmount()],
  ["deleting the session", ({ drafts }) => drafts.drop("a")],
] satisfies [string, (app: { drafts: ReturnType<typeof useComposerDrafts>; unmount: () => void }) => void][]) {
  test(`${event} stops an upload and never sends its message`, async t => {
    const v = await draftScenario(t)
    const { createRoot } = await import("react-dom/client")
    let drafts!: ReturnType<typeof useComposerDrafts>
    const root = createRoot(document.createElement("div"))
    function SignedIn() { drafts = useComposerDrafts(); return null }
    await act(() => root.render(React.createElement(SignedIn)))
    const draft = drafts.open("a")
    await v.render(false, v.a, [], undefined, [], { composerDraft: draft })
    await v.attach()
    await v.send()
    await act(async () => end({ drafts, unmount: () => root.unmount() }))
    assert.equal(v.abort.mock.callCount(), 1)
    assert.equal(v.submit.mock.callCount(), 0)
    if (event === "deleting the session") {
      assert.notEqual(drafts.open("a"), draft)
      await act(() => root.unmount())
    }
  })
}

test("files stay local until Send and a retry uploads only the failed file", async t => {
  const fetched = t.mock.method(globalThis, "fetch", async () => Response.json({ bots: [], installed: false, available: false }))
  const { window, form, render, submit } = await sessionView(t)
  const requests: XMLHttpRequest[] = []
  t.mock.method(window.XMLHttpRequest.prototype, "send", function (this: XMLHttpRequest) { requests.push(this) })
  const finish = (index: number, name?: string) => act(async () => {
    const request = requests[index]
    Object.defineProperties(request, {
      status: { value: name ? 201 : 500 },
      response: { value: name ? { id: name, name, size: 1 } : { error: "Upload failed" } },
    })
    request.dispatchEvent(new window.Event("loadend"))
  })
  await render(false)
  const picker = form().querySelector<HTMLInputElement>('input[type="file"]')!
  const send = form().querySelector<HTMLButtonElement>('button[type="submit"]')!
  const files = ["a.txt", "b.txt"].map(name => new window.File(["a"], name))
  Object.defineProperty(picker, "files", { value: files })
  await act(async () => { picker.dispatchEvent(new window.Event("change", { bubbles: true })) })
  assert.equal(form().querySelectorAll(".draft-file").length, 2)
  assert.equal(requests.length, 0)
  const input = form().querySelector("textarea")!
  const type = (text: string) => act(() => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(input, text)
    input.dispatchEvent(new window.Event("input", { bubbles: true }))
  })
  await type("!help")
  await act(async () => send.click())
  assert.equal(requests.length, 0)
  assert.equal(submit.mock.callCount(), 0)
  assert.equal(form().querySelectorAll(".draft-file").length, 2)
  assert.equal(input.value, "!help")
  await type("")
  await act(async () => send.click())
  assert.equal(requests.length, 2)
  assert.equal(send.disabled, true)
  await finish(1, "b.txt")
  assert.equal(submit.mock.callCount(), 0)
  await finish(0)
  assert.equal(submit.mock.callCount(), 0)
  assert.equal(send.disabled, false)
  await act(async () => send.click())
  assert.equal(requests.length, 3)
  await finish(2, "a.txt")
  assert.equal(submit.mock.callCount(), 1)
  const [text, , batch] = submit.mock.calls[0].arguments
  assert.equal(text, ATTACHMENT_PROMPT)
  assert.deepEqual(batch?.uploadIds, ["a.txt", "b.txt"])
  assert.equal(form().querySelectorAll(".draft-file").length, 0)
  // Stopping one file cancels the send. Removing one that finished discards its copy on the server.
  await act(async () => { picker.dispatchEvent(new window.Event("change", { bubbles: true })) })
  await act(async () => send.click())
  await finish(3, "a.txt")
  assert.equal(form().querySelector<HTMLButtonElement>('[aria-label="Remove a.txt"]')!.disabled, true)
  await act(async () => form().querySelector<HTMLButtonElement>('[aria-label="Stop uploading b.txt"]')!.click())
  await finish(4, "b.txt")
  assert.equal(submit.mock.callCount(), 1)
  await act(async () => form().querySelector<HTMLButtonElement>('[aria-label="Remove a.txt"]')!.click())
  assert.ok(fetched.mock.calls.some(call => String(call.arguments[0]).endsWith("/api/uploads/a.txt")))
})

test("reopening the composer reloads effort levels for the same model after a gateway change", async t => {
  let efforts = ["low", "max"]
  t.mock.method(globalThis, "fetch", async (path: string) =>
    Response.json(path.includes("/models/efforts") ? { efforts } : { bots: [] }))
  const { render, renderProfiles, container } = await sessionView(t)
  const open = () => render(false, null, [], undefined, [], { selectedEffort: "max", onChangeEffort: () => {} })
  const label = () => container.querySelector(".setup-trigger")?.getAttribute("aria-label")
  await open()
  assert.equal(label(), "Session setup, test-model, Max effort")
  await renderProfiles()
  efforts = ["low", "high"]
  await open()
  assert.equal(label(), "Session setup, test-model")
})

test("the composer distinguishes auto routers in model options and the selected value", async t => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ bots: [] }))
  const { window, form, render } = await sessionView(t)
  Object.defineProperty(window.HTMLElement.prototype, "scrollIntoView", { value: () => {} })
  const models = [
    { id: "balanced", provider: "litellm", isAutoRouter: true },
    { id: "direct-model", provider: "test" },
  ]
  const onChangeModel = t.mock.fn<(id: string) => void>()
  await render(false, null, [], undefined, [], { models, selectedModel: "direct-model", onChangeModel })
  const trigger = () => form().querySelector<HTMLButtonElement>('[aria-label^="Session setup, "]')!
  assert.equal(trigger().querySelector(".select-badge"), null)

  await act(async () => trigger().click())
  const options = () => Array.from(document.querySelectorAll<HTMLButtonElement>('[role="option"]'))
  assert.deepEqual(options().map(option => option.querySelector(".select-badge")?.textContent), ["Auto router", undefined])
  const search = document.querySelector<HTMLInputElement>('[aria-label="Search Model"]')!
  await act(() => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(search, "auto router")
    search.dispatchEvent(new window.Event("input", { bubbles: true }))
  })
  assert.equal(options().length, 1)
  await act(async () => options()[0].click())
  assert.deepEqual(onChangeModel.mock.calls.map(call => call.arguments), [["balanced"]])

  await render(false, null, [], undefined, [], { models, selectedModel: "balanced", onChangeModel })
  assert.equal(trigger().querySelector(".select-badge")?.textContent, "Auto router")
  assert.equal(trigger().querySelector(".select-value")?.textContent, "balanced")
  assert.equal(trigger().getAttribute("aria-label"), "Session setup, balanced, Auto router")
})

test("the new-session composer holds a typed draft until models finish loading", async t => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ bots: [], installed: false, available: false }))
  const { window, form, render, submit } = await sessionView(t)
  const send = () => form().querySelector<HTMLButtonElement>('button[type="submit"]')!
  await render(true)
  const input = form().querySelector("textarea")!
  await act(() => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(input, "Keep this draft")
    input.dispatchEvent(new window.Event("input", { bubbles: true }))
  })
  assert.equal(send().disabled, true)
  await act(async () => { form().dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })) })
  assert.equal(submit.mock.callCount(), 0)
  assert.equal(input.value, "Keep this draft")
  await render(false)
  assert.equal(send().disabled, false)
  await act(async () => { send().click() })
  assert.equal(submit.mock.callCount(), 1)
  assert.equal(submit.mock.calls[0].arguments[0], "Keep this draft")
  assert.equal(input.value, "")
})

test("the setup picker names what will run and marks the matching profile, including an unpicked default", async t => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ bots: [], installed: false, available: false }))
  const { render, form } = await sessionView(t)
  const profile = { harnessId: "claude-code", modelId: "anthropic/claude-opus-latest" }
  const onApplyProfile = t.mock.fn(async () => {})
  const choices = {
    profiles: { fast: profile, "quick-review": profile, astra: { harnessId: "codex", modelId: "openai/gpt-astra-latest" } },
    models: [{ id: profile.modelId, provider: "anthropic" }, { id: "openai/gpt-astra-latest", provider: "openai" }],
    onApplyProfile, selectedHarness: profile.harnessId, selectedModel: profile.modelId,
  }
  const harnesses = [{ ...computerHarness("claude-code"), name: "Claude Code" }, computerHarness("codex")]
  const show = (overrides = {}) => render(false, null, harnesses, undefined, [], { ...choices, ...overrides })
  const trigger = () => form().querySelector<HTMLButtonElement>(".setup-trigger")!
  const chips = () => [...document.querySelectorAll<HTMLButtonElement>('[aria-label="Profiles"] button')]
  const pressed = () => chips().filter(chip => chip.getAttribute("aria-pressed") === "true").map(chip => chip.textContent)

  await show()
  assert.equal(trigger().querySelector(".select-value")?.textContent, "Claude Code + Opus Latest")
  assert.equal(form().querySelectorAll(".composer-selects > button").length, 1)
  await act(() => trigger().click())
  assert.deepEqual(pressed(), ["fast"])
  await show({ appliedProfileName: "quick-review" })
  assert.deepEqual(pressed(), ["quick-review"])
  assert.match(trigger().title, /^Profile: quick-review/)
  await show({ appliedProfileName: "astra", defaultProfileName: "quick-review" })
  assert.deepEqual(pressed(), ["quick-review"])
  await show({ appliedProfileName: "quick-review", selectedModel: "openai/gpt-astra-latest" })
  assert.deepEqual(pressed(), [])
  await show()
  await act(async () => chips().find(chip => chip.textContent === "astra")!.click())
  assert.deepEqual(onApplyProfile.mock.calls.map(call => call.arguments), [["astra", choices.profiles.astra]])
  assert.equal(document.querySelector(".setup-menu"), null)
})

test("the setup picker changes harness, model and effort in place and saves the updated setup", async t => {
  t.mock.method(globalThis, "fetch", async (path: string) =>
    Response.json(path.includes("/models/efforts") ? { efforts: ["low", "high"] } : { bots: [], installed: false, available: false }))
  const { window, render, form, container } = await sessionView(t)
  let choices: Partial<React.ComponentProps<typeof import("../src/components/SessionView").SessionView>> = {
    models: [{ id: "openai/gpt-sol-latest", provider: "openai" }, { id: "anthropic/claude-opus-latest", provider: "anthropic" }],
    profiles: { taken: { harnessId: "claude-code", modelId: "anthropic/claude-opus-latest" } },
    selectedHarness: "claude-code", selectedModel: "anthropic/claude-opus-latest", selectedEffort: "max",
  }
  let saves = 0
  let failSave!: (error: Error) => void
  const update = (next: typeof choices) => {
    choices = { ...choices, ...next }
    return render(false, null, [computerHarness("claude-code"), computerHarness("codex")], undefined, [], {
      onApplyProfile: async () => {},
      onSaveProfile: async (name, profile) => {
        if (++saves === 1) return new Promise((_resolve, reject) => { failSave = reject })
        choices.profiles = { ...choices.profiles, [name]: profile }
      },
      onChangeHarness: selectedHarness => { choices.selectedHarness = selectedHarness },
      onChangeModel: selectedModel => { choices.selectedModel = selectedModel },
      onChangeEffort: selectedEffort => { choices.selectedEffort = selectedEffort },
      ...choices,
    })
  }
  await update({})
  const trigger = () => form().querySelector<HTMLButtonElement>(".setup-trigger")!
  const menu = () => document.querySelector(".setup-menu")!
  const click = async (selector: string, text: string) => {
    await act(async () => [...menu().querySelectorAll<HTMLButtonElement>(selector)].find(item => item.textContent!.includes(text))!.click())
    await update({})
  }
  await act(async () => { trigger().dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })) })
  // The harness's own family leads, but no model is hidden.
  assert.deepEqual([...menu().querySelectorAll("[role=option]")].map(option => option.getAttribute("title")),
    ["anthropic/claude-opus-latest", "openai/gpt-sol-latest"])
  // An effort the model does not accept is not shown as the default, which can clear it.
  assert.equal(menu().querySelector("[role=radio][aria-checked=true]"), null)
  await click("[role=radio]", "Default")
  assert.equal(choices.selectedEffort, null)

  await click(".setup-harnesses button", "codex")
  await click("[role=option]", "GPT Sol")
  await click("[role=radio]", "High")
  assert.equal(trigger().getAttribute("aria-label"), "Session setup, codex + GPT Sol Latest, High effort")

  await click("button", "Save as profile")
  const input = () => menu().querySelector<HTMLInputElement>('[aria-label="Profile name"]')!
  assert.equal(input().value, "codex-gpt-sol")
  const type = (value: string) => act(() => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(input(), value)
    input().dispatchEvent(new window.Event("input", { bubbles: true }))
  })
  await type("taken")
  await click("button", "Save")
  assert.match(menu().querySelector("[role=alert]")!.textContent!, /taken/)
  assert.equal(saves, 0)

  // A save that fails after the panel closes is reported in the composer.
  await type("mine")
  await click("button", "Save")
  await act(async () => trigger().click())
  assert.equal(menu(), null)
  await act(async () => failSave(new Error("Couldn’t save the profile.")))
  assert.match(container.querySelector('[role="alert"]')!.textContent!, /Couldn’t save the profile/)

  await act(async () => trigger().click())
  await click("button", "Save as profile")
  await type("mine")
  await click("button", "Save")
  assert.equal(container.querySelector('[role="alert"]'), null)
  assert.deepEqual(choices.profiles!.mine, { harnessId: "codex", modelId: "openai/gpt-sol-latest" })
  assert.equal(menu().querySelector('[aria-label="Profiles"] [aria-pressed=true]')?.textContent, "mine")
})

test("searching models lists latest aliases first without reordering the full list", async t => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ bots: [], installed: false, available: false }))
  const { window, render, form } = await sessionView(t)
  const ids = ["anthropic/claude-fable-5", "anthropic/claude-opus-5-6", "anthropic/claude-opus-5", "anthropic/claude-opus-latest"]
  await render(false, null, [computerHarness("claude-code")], undefined, [], {
    models: ids.map(id => ({ id, provider: "anthropic" })), selectedHarness: "claude-code", selectedModel: ids[0],
  })
  await act(async () => form().querySelector<HTMLButtonElement>(".setup-trigger")!.click())
  const shown = () => [...document.querySelectorAll(".setup-menu [role=option]")].map(option => option.getAttribute("title"))
  assert.deepEqual(shown(), ids)
  const input = document.querySelector<HTMLInputElement>('[aria-label="Search Model"]')!
  await act(() => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(input, "opus")
    input.dispatchEvent(new window.Event("input", { bubbles: true }))
  })
  assert.deepEqual(shown(), [ids[3], ids[1], ids[2]])
})

test("!model and !agent follow the dropdowns' rules in bot chats and running sessions", async t => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ bots: [], installed: false, available: false }))
  const { window, form, container, submit, render: show } = await sessionView(t)
  const render = (current: Session, harnesses: HarnessEntry[] = []) => show(false, current, harnesses, false)
  const session = (over: Partial<Session>): Session => ({
    id: "s1", title: "Helper", userId: "u1", teamId: null, folderId: null, parentSessionId: null,
    linkedFromSessionId: null, botId: null, harnessId: "claude", blueprintId: "b1", modelId: "test-model",
    runtimeProfile: "portable", status: "idle", nativeSessionId: null, sandboxId: null, sandboxEndpoint: null,
    writerEpoch: 0, latestCheckpointKey: null, latestEventSeq: 0,
    lastActiveAt: "2026-01-01T00:00:00Z", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    ...over,
  })
  const claude: HarnessEntry = {
    id: "claude", slug: "claude", name: "Claude Code", version: "1", adapterType: "acp",
    command: "claude", args: [], nativeStatePaths: [], certified: true, description: "",
    capabilities: {
      acpVersion: "1", supportsLoadSession: true, supportsResume: true, supportsInterrupt: true,
      supportsPermissions: true, supportsStreaming: true, supportsComputerUse: false,
    },
  }
  const sendPrompt = async (text: string) => {
    const input = form().querySelector("textarea")!
    await act(() => {
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(input, text)
      input.dispatchEvent(new window.Event("input", { bubbles: true }))
    })
    await act(async () => { form().dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })) })
  }
  const notice = () => container.querySelector('[role="alert"]')?.textContent ?? ""

  await render(session({ isBotChat: true, botId: "bot1" }), [claude])
  const trigger = () => container.querySelector<HTMLButtonElement>(".composer-selects .setup-trigger")!
  assert.equal(trigger().getAttribute("aria-label"), "Session setup, Claude Code + test-model")
  await sendPrompt("!model test-model")
  assert.equal(submit.mock.callCount(), 1)
  await sendPrompt("!agent codex")
  assert.equal(submit.mock.callCount(), 2)
  await sendPrompt("!help")
  assert.equal(submit.mock.callCount(), 3)

  const onApplyProfile = t.mock.fn(async () => { throw new Error("This profile’s model is unavailable.") })
  const choices = { profiles: { fast: { harnessId: "claude", modelId: "other-model" } }, onApplyProfile }
  const picker = () => document.querySelector<HTMLButtonElement>('[aria-label="Profiles"] button')!
  await show(true, null, [claude], false, [], choices)
  await act(() => trigger().click())
  assert.equal(picker().disabled, true)
  await show(false, null, [claude], false, [], { ...choices, models: [] })
  assert.equal(picker().disabled, true)
  for (const current of [null, session({ isBotChat: true, botId: "bot1" })]) {
    await show(false, current, [claude], false, [], choices)
    if (!document.querySelector(".setup-menu")) await act(() => trigger().click())
    assert.equal(picker().disabled, false)
    await act(async () => picker().click())
    assert.match(notice(), /model is unavailable/)
  }
  assert.equal(onApplyProfile.mock.callCount(), 2)
  await show(false, session({ status: "running" }), [claude], false, [], choices)
  await act(() => trigger().click())
  assert.equal(picker().disabled, true)
  assert.match(document.querySelector(".setup-note")!.textContent!, /when this task finishes/)
  assert.equal(document.querySelector<HTMLButtonElement>(".setup-models [role=option]")!.disabled, false)

  // While a turn runs, agent switches are refused like the disabled dropdown;
  // model changes, the bare info form, and the current agent (no switch — it
  // only sets the model, like !model) stay available.
  submit.mock.resetCalls()
  await render(session({ status: "running" }), [claude])
  await sendPrompt("!agent codex")
  assert.equal(submit.mock.callCount(), 0)
  assert.match(notice(), /running task/)
  await sendPrompt("!agent")
  await sendPrompt("!model test-model")
  await sendPrompt("!agent Claude Code test-model")
  await sendPrompt("/help")
  await sendPrompt("ordinary follow-up")
  assert.equal(submit.mock.callCount(), 4)

  // Idle non-bot sessions take both commands.
  submit.mock.resetCalls()
  await render(session({}))
  await sendPrompt("!agent Custom ACP Harness")
  assert.equal(submit.mock.callCount(), 0)
  assert.match(notice(), /harness list is unavailable/)
  await render(session({}), [claude])
  await sendPrompt("!agent codex")
  assert.equal(submit.mock.callCount(), 1)
  assert.equal(submit.mock.calls[0].arguments[0], "!agent codex")
})

test("opening an unstarted backlog task shows its full draft and starts it only on request", async t => {
  const now = "2026-12-17T10:00:00Z"
  const draft = { content: "Review @docs and list gaps.\nSummarize the findings.", mentions: [
    { kind: "connector" as const, name: "docs", start: 7 },
  ] }
  const session = SessionSchema.parse({
    id: "backlog-session", userId: "alex", title: "Review the docs", harnessId: "claude-code",
    modelId: "test-model", blueprintId: "portable-default", createdAt: now, updatedAt: now, lastActiveAt: now,
    boardStage: "backlog", backlogDraft: draft,
  })
  const { container, render, startBacklog, submit } = await sessionView(t)
  const banner = () => container.querySelector('section[aria-label="Saved draft"]')
  const start = () => banner()?.querySelector<HTMLButtonElement>("button")
  await render(false, { ...session, backlogDraft: null })
  assert.equal(banner(), null)
  await render(false, session)
  assert.equal(banner()?.querySelector("p")?.textContent, draft.content)
  assert.equal(start()?.textContent, "Start task")
  assert.equal(startBacklog.mock.callCount(), 0)

  startBacklog.mock.mockImplementationOnce(async () => { throw new Error("Could not start task") })
  await act(async () => start()!.click())
  assert.equal(container.querySelector('[role="alert"]')?.textContent, "Could not start task")
  assert.equal(banner()?.querySelector("p")?.textContent, draft.content)
  await act(async () => start()!.click())
  assert.deepEqual(startBacklog.mock.calls.map(call => call.arguments[0]), [draft, draft])
  assert.equal(submit.mock.callCount(), 0)
  await render(false, session, [], undefined, [], { hasRuns: true })
  assert.equal(banner(), null)
  await render(false, { ...session, latestEventSeq: 1 })
  assert.equal(banner(), null)
})

test("a suggested next step sends in this session or starts a new one with one click", async t => {
  const now = "2026-12-17T10:00:00Z"
  const session = SessionSchema.parse({
    id: "next-session", userId: "alex", title: "Add a retry budget", harnessId: "claude-code",
    modelId: "test-model", blueprintId: "portable-default", createdAt: now, updatedAt: now, lastActiveAt: now,
    nextSteps: ["Add tests", "Write the docs"],
  })
  const { container, render, submit } = await sessionView(t)
  const queue = t.mock.fn(async (_prompt: string, _from: Session) => {})
  const steps = () => container.querySelector('[aria-label="Suggested next steps"]')
  const step = (label: string) => [...steps()!.querySelectorAll("button")].find(button => (button.getAttribute("aria-label") ?? button.textContent) === label)!
  // Without a way to start a session, or with none suggested, nothing is offered.
  await render(false, session)
  assert.equal(steps(), null)
  await render(false, { ...session, nextSteps: null }, [], undefined, [], { onQueueSession: queue })
  assert.equal(steps(), null)
  await render(false, session, [], undefined, [], { onQueueSession: queue })
  assert.deepEqual([...steps()!.querySelectorAll(".next-step")].map(chip => chip.textContent), ["Add tests", "Write the docs"])

  await act(async () => step('Start "Write the docs" as a new session').click())
  assert.deepEqual(queue.mock.calls.map(call => [call.arguments[0], call.arguments[1].id]), [["Write the docs", "next-session"]])
  assert.equal(submit.mock.callCount(), 0)
  assert.match(steps()!.textContent!, /Write the docsStarted as a new session/)

  await act(async () => step("Add tests").click())
  assert.deepEqual(submit.mock.calls.map(call => call.arguments.slice(0, 2)), [["Add tests", []]])
  assert.equal(queue.mock.callCount(), 1)
  // A refresh hands over a new array with the same steps, and the started one stays started.
  await render(false, { ...session, nextSteps: [...session.nextSteps!] }, [], undefined, [], { onQueueSession: queue })
  assert.match(steps()!.textContent!, /Write the docsStarted as a new session/)
  // A session that asks before tools, or runs as a bot, only sends here: a new session would do neither.
  for (const extra of [{ permissionMode: "ask" as const }, { botId: "scout" }]) {
    await render(false, { ...session, id: `next-${Object.keys(extra)[0]}`, ...extra }, [], undefined, [], { onQueueSession: queue })
    assert.deepEqual([...steps()!.querySelectorAll("button")].map(button => button.textContent), ["Add tests", "Write the docs"])
  }
  // A checkpoint in progress refuses a send, from a chip as from the composer.
  await render(false, { ...session, id: "next-saving", status: "checkpointing" }, [], undefined, [], { onQueueSession: queue })
  assert.equal(step("Add tests").disabled, true)
  // While the agent works, the suggestions step aside.
  await render(false, { ...session, status: "running" }, [], undefined, [], { onQueueSession: queue })
  assert.equal(steps(), null)
})

function computerHarness(id: string): HarnessEntry {
  return HarnessEntrySchema.parse({ id, slug: id, name: id, version: "1", command: id, capabilities: { supportsComputerUse: true } })
}

function botChat() {
  const now = new Date().toISOString()
  const bot = BotSchema.parse({ id: "scout", name: "Scout", ownerId: "alex", createdAt: now, updatedAt: now })
  const chat = (userId: string) => SessionSchema.parse({
    id: userId, userId, botId: bot.id, title: bot.name, isBotChat: true, harnessId: bot.harnessId,
    modelId: bot.modelId, blueprintId: bot.blueprintId, createdAt: now, updatedAt: now, lastActiveAt: now,
  })
  return { bot, chat }
}

function clickButton(container: ParentNode, text: string) {
  const button = [...container.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent.trim() === text)
  assert.ok(button, `Expected a button labeled "${text}"`)
  return act(async () => button.click())
}

test("Teams settings guide manual connection, then offer install, edit and disconnect", async t => {
  const endpoint = "https://moyai.example.test/hooks/teams/messages"
  const base = { endpoint, deployment: false, oneClick: false }
  let status: { revision: string | null; clientId?: string; tenantId?: string; openUrl?: string } = { revision: null }
  const openUrl = "https://teams.microsoft.com/l/chat/0/0?tenantId=tenant&users=28%3Abot"
  const clientId = "264fd1c5-f80a-487b-9328-6b48db2d5550"
  const tenantId = "23c50c94-ab2a-4f50-afc4-f5ad09262444"
  const clientSecret = randomBytes(24).toString("hex")
  t.mock.method(globalThis, "fetch", async (path: string, init?: RequestInit) => {
    if (path === "/api/sharing-groups") return Response.json(sharingGroups)
    if (path === "/api/integrations/teams") return Response.json({ available: !!status.revision, linked: false })
    assert.equal(path, "/api/admin/integrations/teams")
    if (init?.method === "PUT") {
      assert.deepEqual(JSON.parse(String(init.body)), { revision: null, clientId, tenantId, clientSecret })
      status = { revision: "saved", clientId, tenantId, openUrl }
    } else if (init?.method === "DELETE") {
      assert.deepEqual(JSON.parse(String(init.body)), { revision: "saved" })
      status = { revision: null }
    }
    return Response.json({ ...base, ...status })
  })
  const { window, container, renderTeams } = await sessionView(t)
  await renderTeams()
  assert.match(container.textContent, /Not connected/)
  await clickButton(container, "Connect Microsoft Teams")
  const dialog = () => document.querySelector('[role="dialog"]')!
  assert.equal(dialog().querySelectorAll("ol li").length, 3)
  assert.match(dialog().textContent, /Create an Azure Bot/)
  assert.equal(dialog().querySelector<HTMLInputElement>('[aria-label="Messaging endpoint"]')?.value, endpoint)
  for (const [name, value] of Object.entries({ clientId, tenantId, clientSecret })) {
    dialog().querySelector<HTMLInputElement>(`[name="${name}"]`)!.value = value
  }
  const submitCredentials = () => act(async () => {
    dialog().querySelector("form")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }))
  })
  assert.ok([...dialog().querySelectorAll("button")].some(button => button.textContent === "Verify & connect"))
  await submitCredentials()
  assert.match(container.textContent, /Connected/)
  assert.match(container.textContent, new RegExp(clientId))
  await clickButton(container, "Install in Teams")
  assert.equal(dialog().querySelector("a[download]")?.getAttribute("href"), "/api/admin/integrations/teams/package")
  assert.equal([...dialog().querySelectorAll("a")].find(link => link.textContent === "Open in Teams")?.href, openUrl)
  await act(async () => dialog().querySelector<HTMLButtonElement>('[aria-label="Close dialog"]')!.click())
  await clickButton(container, "Edit credentials")
  assert.equal(dialog().querySelector<HTMLInputElement>('[name="clientId"]')?.value, clientId)
  assert.equal(dialog().querySelector<HTMLInputElement>('[name="clientSecret"]')?.value, "")
  await clickButton(dialog(), "Cancel")
  await clickButton(container, "Disconnect")
  assert.match(dialog().textContent, /If your deployment provides a Teams bot, Moyai will use it instead/)
  await submitCredentials()
  assert.match(container.textContent, /Not connected/)
})

test("Members open Moyai in Teams from their account settings, before and after linking", async t => {
  const openUrl = "https://teams.microsoft.com/l/chat/0/0?tenantId=tenant&users=28%3Abot"
  t.mock.method(globalThis, "fetch", async (path: string) =>
    Response.json(path === "/api/integrations/teams" ? { available: true, linked: false, openUrl } : { linked: true }))
  const { window, container, renderTeamsAccount } = await sessionView(t)
  await renderTeamsAccount()
  const link = () => [...container.querySelectorAll("a")].find(link => link.textContent === "Open in Microsoft Teams")
  assert.equal(link()?.href, openUrl)
  assert.equal(link()?.target, "_blank")
  await clickButton(container, "Link Microsoft Teams")
  await act(async () => {
    document.querySelector('[role="dialog"] form')!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }))
  })
  assert.match(container.textContent, /Account linked/)
  assert.equal(link()?.href, openUrl)
})

test("Teams settings offer Microsoft sign-in and an existing bot when available, and explain the HTTPS prerequisite", async t => {
  let oneClick = true
  let deployment = false
  const statusPath = "/api/admin/integrations/teams"
  t.mock.method(globalThis, "fetch", async (path: string, init?: RequestInit) => {
    if (path === "/api/sharing-groups") return Response.json(sharingGroups)
    if (path === statusPath) return Response.json({
      revision: null, deployment, oneClick, endpoint: `${oneClick ? "HTTPS" : "http"}://moyai.example.test/hooks/teams/messages`,
    })
    if (path === "/api/integrations/teams") return Response.json({ available: true, linked: false })
    if (path === `${statusPath}/setup/setup` && init?.method === "DELETE") return new Response(null, { status: 204 })
    assert.equal(path, `${statusPath}/setup`)
    assert.equal(init?.method, "POST")
    return Response.json({ id: "setup", state: "sign_in", userCode: "CODE", verificationUri: "https://microsoft.com/devicelogin" })
  })
  const { container, renderTeams } = await sessionView(t)
  await renderTeams()
  await clickButton(container, "Use an existing Azure Bot")
  const manual = document.querySelector('[role="dialog"]')!
  assert.equal(manual.querySelectorAll("ol li").length, 3)
  assert.ok(manual.querySelector('input[name="clientSecret"]'))
  await clickButton(manual, "Cancel")
  await clickButton(container, "Connect Microsoft Teams")
  const dialog = document.querySelector('[role="dialog"]')!
  assert.match(dialog.textContent, /Copy code & open Microsoft sign-in/)
  assert.equal(dialog.querySelector('input[name="clientSecret"]'), null)
  await act(async () => dialog.querySelector<HTMLButtonElement>('[aria-label="Close dialog"]')!.click())
  oneClick = false
  await renderTeams("http")
  assert.match(container.textContent, /Make Moyai reachable over HTTPS/)
  assert.doesNotMatch(container.textContent, /Connect Microsoft Teams/)
  assert.doesNotMatch(container.textContent, /Use an existing Azure Bot/)
  assert.match(container.textContent, /Check again/)
  deployment = true
  await renderTeams("deployment")
  assert.match(container.textContent, /Connection needs attention/)
  assert.match(container.textContent, /Make Moyai reachable over HTTPS/)
  assert.match(container.textContent, /so your Teams bot can receive messages/)
  assert.match(container.textContent, /Check again/)
})

for (const result of ["done", "failed", "choose_subscription"] as const) test(`Teams settings keep Microsoft setup open after refresh during ${result}`, async t => {
  const statusPath = "/api/admin/integrations/teams"
  const unconnected = { revision: null, deployment: false, oneClick: true, endpoint: "https://moyai.example.test/hooks/teams/messages" }
  const connected = { ...unconnected, revision: "saved" }
  let statusRequests = 0
  let startRequests = 0
  let cancelled = false
  let subscriptionRequests = 0
  let resolveRetry!: (response: Response) => void
  const retry = new Promise<Response>(resolve => { resolveRetry = resolve })
  let checkSetup!: () => void
  t.mock.method(globalThis, "fetch", async (path: string, init?: RequestInit) => {
    if (path === "/api/sharing-groups") return Response.json(sharingGroups)
    if (path === statusPath && init?.method === "PUT") return Response.json({ error: "Verification failed" }, { status: 400 })
    if (path === statusPath) {
      switch (++statusRequests) {
        case 1: return Response.json(unconnected)
        case 2: return Response.json({ error: "Teams status unavailable" }, { status: 503 })
        case 3: return retry
      }
    }
    if (path === `${statusPath}/setup` && init?.method === "POST") {
      assert.deepEqual(JSON.parse(String(init.body)), { revision: null })
      if (++startRequests > 1) {
        assert.equal(cancelled, true)
        return Response.json({ error: "Microsoft Teams settings changed. Close setup and refresh the page." }, { status: 409 })
      }
      return Response.json({ id: "setup", state: "sign_in", userCode: "CODE", verificationUri: "https://microsoft.com/devicelogin" })
    }
    if (path === `${statusPath}/setup/setup/subscription` && init?.method === "PUT") {
      subscriptionRequests++
      assert.deepEqual(JSON.parse(String(init.body)), { subscriptionId: "sub" })
      return Response.json({ id: "setup", state: "working", step: "Working" })
    }
    assert.equal(path, `${statusPath}/setup/setup`)
    if (init?.method === "DELETE") {
      cancelled = true
      return new Response(null, { status: 204 })
    }
    return Response.json(result === "done" || subscriptionRequests > 0
      ? { id: "setup", state: "done", status: connected, teamsUrl: null }
      : result === "failed" ? { id: "setup", state: "failed", error: "Setup failed. Start again." }
        : { id: "setup", state: "choose_subscription", subscriptions: [{ id: "sub", name: "Test subscription" }] })
  })
  const { window, container, renderTeams } = await sessionView(t)
  const setTimeout = window.setTimeout.bind(window)
  t.mock.method(window, "setTimeout", (callback: () => void, delay?: number) => {
    if (delay !== 2500) return setTimeout(callback, delay)
    checkSetup = callback
    return setTimeout(() => {}, delay)
  })
  const dialog = () => document.querySelector('[role="dialog"]')!
  await renderTeams()
  await clickButton(container, "Use an existing Azure Bot")
  await act(async () => dialog().querySelector("form")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })))
  assert.match(dialog().textContent, /Verification failed/)
  await clickButton(dialog(), "Cancel")
  await clickButton(container, "Retry")
  const launch = [...container.querySelectorAll("button")].find(button => button.textContent === "Connect Microsoft Teams")!
  launch.focus()
  await clickButton(container, "Connect Microsoft Teams")
  assert.match(dialog().textContent, /Waiting for you to sign in/)

  if (result === "failed") {
    await act(async () => checkSetup())
    assert.match(dialog().textContent, /Setup failed/)
    assert.match(dialog().textContent, /Start again/)
  } else if (result === "choose_subscription") {
    await act(async () => checkSetup())
    assert.ok(dialog().querySelector("form"))
    assert.match(dialog().textContent, /Continue/)
  }
  await act(async () => resolveRetry(Response.json(connected)))
  assert.match(container.textContent, /Connected/)
  assert.equal(launch.isConnected, true)
  assert.equal(launch.disabled, true)
  if (result === "failed") {
    assert.match(dialog().textContent, /Setup failed/)
    await clickButton(dialog(), "Start again")
    assert.equal(startRequests, 2)
    assert.match(dialog().textContent, /Microsoft Teams settings changed/)
    await act(async () => dialog().querySelector<HTMLButtonElement>('[aria-label="Close dialog"]')!.click())
  } else {
    if (result === "choose_subscription") {
      const select = dialog().querySelector("select")!
      await act(async () => {
        select.value = "sub"
        select.dispatchEvent(new window.Event("change", { bubbles: true }))
      })
      await clickButton(dialog(), "Continue")
      assert.equal(subscriptionRequests, 1)
      assert.match(dialog().textContent, /Working/)
    } else {
      assert.match(dialog().textContent, /Waiting for you to sign in/)
    }
    await act(async () => checkSetup())
    assert.match(dialog().textContent, /Microsoft Teams connected/)
    assert.equal(dialog().querySelector("a[download]")?.getAttribute("href"), `${statusPath}/package`)
    await clickButton(dialog(), "Done")
  }
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  assert.equal(dialog(), null)
  assert.equal(document.activeElement, container.querySelector(".management-status"))
  assert.doesNotMatch(container.textContent, /Connect Microsoft Teams/)
})

test("Teams settings retain a status refresh failure after closing dialogs and recover on retry", async t => {
  let failing = false
  let endpoint = "not a URL"
  t.mock.method(globalThis, "fetch", async (path: string) => {
    if (path === "/api/sharing-groups") return Response.json(sharingGroups)
    if (path === "/api/integrations/teams") return Response.json({ available: false, linked: false })
    assert.equal(path, "/api/admin/integrations/teams")
    if (failing) return Response.json({ error: "Teams status unavailable" }, { status: 503 })
    return Response.json({ revision: "saved", deployment: false, oneClick: false, endpoint })
  })
  const { container, renderTeams } = await sessionView(t)
  await renderTeams()
  assert.match(container.textContent, /Connection needs attention/)
  failing = true
  await clickButton(container, "Check again")
  assert.match(container.textContent, /Teams status unavailable/)
  await clickButton(container, "Install in Teams")
  await act(async () => document.querySelector<HTMLButtonElement>('[role="dialog"] [aria-label="Close dialog"]')!.click())
  assert.match(container.textContent, /Teams status unavailable/)
  await clickButton(container, "Retry")
  assert.match(container.textContent, /Teams status unavailable/)
  await clickButton(container, "Edit credentials")
  await clickButton(document.querySelector('[role="dialog"]')!, "Cancel")
  assert.match(container.textContent, /Teams status unavailable/)
  failing = false
  endpoint = "HTTPS://moyai.example.test/hooks/teams/messages"
  await clickButton(container, "Retry")
  assert.doesNotMatch(container.textContent, /Teams status unavailable|Connection needs attention/)
  assert.match(container.textContent, /Connected/)
})

const outcomeOf = (bot: { id: string; ownerId: string; createdAt: string }, change: object = {}) => ({
  id: "goal", ownerId: bot.ownerId, botId: bot.id, statement: "Support questions answered per day", state: "active", automationId: null,
  cronExpression: null, timezone: "UTC", createdAt: bot.createdAt, updatedAt: bot.createdAt, ...change,
})

test("the outcome stays closed until asked for, and session details never cover it", async t => {
  const { bot, chat } = botChat()
  const session = chat(bot.ownerId)
  let outcomes: object[] = []
  const today = new Date().toISOString().slice(0, 10)
  t.mock.method(globalThis, "fetch", async (path: string) => {
    if (path === "/api/sharing-groups") return Response.json(sharingGroups)
    if (path === "/api/bots") return Response.json({ bots: [bot] })
    if (path === "/api/outcomes") return Response.json({ outcomes })
    if (path === "/api/outcomes/goal") return Response.json({ outcome: outcomeOf(bot), botName: bot.name, sessions: [], nextRunAt: null, feed: [], data: { dashboards: [], metrics: [
      { id: "answered", name: "questions answered", unit: "", howComputed: "threads", kind: "count", target: null, isPrimary: true, counted: [], updatedAt: "", points: [{ date: today, value: 3 }] },
      { id: "passed", name: "passed to a person", unit: "", howComputed: "threads", kind: "count", target: null, isPrimary: false, counted: [], updatedAt: "", points: [{ date: today, value: 1 }] },
    ] } })
    if (path === "/api/automations") return Response.json({ automations: [] })
    if (path.endsWith("/slack")) return Response.json({ available: true, linked: true, name: null })
    return Response.json({ repositories: [] })
  })
  const { container, render } = await sessionView(t)
  const panel = () => container.querySelector('aside[aria-label="Outcome"]')
  const button = () => [...container.querySelectorAll("button")].find(item => item.textContent === "Outcome")
  const details = () => container.querySelector<HTMLButtonElement>('button[aria-label="Session details"]')
  await render(false, session)
  assert.equal(button(), undefined, "a bot without an outcome has no button")

  outcomes = [{ ...outcomeOf(bot), botName: bot.name, primary: null, lastPostAt: null },
    { ...outcomeOf(bot, { id: "other", botId: "another-bot", statement: "Someone else's" }), botName: "Other", primary: null, lastPostAt: null }]
  // The bot sets its outcome during a turn, so it shows once that turn ends.
  await render(false, { ...session, status: "running" })
  await render(false, session)
  assert.ok(button())
  assert.equal(panel(), null)
  await clickButton(container, "Outcome")
  assert.match(panel()!.textContent!, /Support questions answered per day.*3.*questions answered today, 3 in the last 7 days/)
  assert.match(panel()!.textContent!, /passed to a person1/)
  assert.match(panel()!.textContent!, /Whenever you ask/)
  assert.doesNotMatch(panel()!.textContent!, /Someone else/)

  await render(false, { ...session, botPersonalTools: true, sandboxId: "sandbox" })
  await act(async () => details()!.click())
  assert.ok(container.querySelector(".details-open"))
  assert.equal(panel(), null)
  await clickButton(container, "Outcome")
  assert.ok(panel())
  assert.equal(details()?.getAttribute("aria-pressed"), "false")
  await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Close outcome"]')!.click())
  assert.equal(panel(), null)
})

test("session toggles switch directly between visible panels even after a Computer handoff", async t => {
  const session = { ...botChat().chat("alex"), isBotChat: false, botId: null, sandboxId: "sandbox" }
  let handoff = false
  t.mock.method(globalThis, "fetch", async (path: string) => path.endsWith("/computer")
    ? Response.json({ available: true, media: [], recording: handoff, request: handoff ? { id: "confirm", reason: "Confirm" } : null })
    : Response.json({ repositories: [] }))
  const { container, render } = await sessionView(t)
  const harnesses = [computerHarness(session.harnessId)]
  const toggle = (name: string) => container.querySelector<HTMLButtonElement>(`.session-toggles [aria-label^="${name}"]`)!
  const click = (name: string) => act(async () => toggle(name).click())
  await render(false, { ...session, status: "allocating" }, harnesses)
  assert.ok(toggle("Files").disabled)
  await render(false, session, harnesses)
  await click("Files")
  assert.equal(toggle("Session details").getAttribute("aria-pressed"), "false")
  await click("Session details")
  assert.ok(container.querySelector(".details-open"))
  assert.equal(container.querySelector(".workspace-panel"), null)
  await click("Files")
  handoff = true
  await render(false, { ...session, status: "running" }, harnesses)
  assert.ok(container.querySelector(".computer-panel"))
  assert.equal(toggle("Files").getAttribute("aria-pressed"), "false")
  assert.match(toggle("Computer").getAttribute("aria-label")!, /action needed, Recording paused/)
  await click("Files")
  assert.ok(container.querySelector(".workspace-panel"))
  assert.equal(container.querySelector(".computer-panel"), null)
  await click("Computer")
  await click("Session details")
  assert.equal(container.querySelector(".computer-panel"), null)
  assert.equal(toggle("Session details").getAttribute("aria-pressed"), "true")
})

test("paused sessions show recorded changes without fetching live files or Git", async t => {
  const session = { ...botChat().chat("alex"), isBotChat: false, botId: null, status: "paused" as const }
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({}))
  const { container, render, createSessionTimeline } = await sessionView(t)
  const event = { sessionId: session.id, runId: "run", createdAt: session.createdAt }
  const edit = { path: "src/main.ts", oldText: "before", newText: "after" }
  const timeline = createSessionTimeline([
    { ...event, id: "1", seq: 1, kind: "tool_call", payload: { callId: "edit" } },
    { ...event, id: "2", seq: 2, kind: "tool_result", payload: { callId: "edit", isError: false, details: { kind: "edit", edits: [edit] } } },
  ]).snapshot()
  await render(false, session, [], undefined, [], { timeline })
  await clickButton(container, "Changes1 file")
  const workspace = container.querySelector(".workspace-panel")!
  assert.match(workspace.textContent, /src\/main.ts/)
  assert.match(workspace.querySelector("pre")!.textContent, /- before\n\+ after/)
  assert.equal(workspace.querySelector('[role="tab"]'), null)
  assert.equal(fetch.mock.callCount(), 0)
})

test("a bot chat says when its work needs an approval, and only a linked approval takes focus", async t => {
  const { bot, chat } = botChat()
  const session = { ...chat(bot.ownerId), botPersonalTools: true, sandboxId: "sandbox" }
  const child = { ...session, id: "task", isBotChat: false, taskKey: "task-key", parentSessionId: session.id }
  const approval = ApprovalSchema.parse({
    id: "ask", sessionId: child.id, runId: "run", toolName: "Review", summary: "Confirm this step", createdAt: bot.createdAt,
  })
  t.mock.method(globalThis, "fetch", async (path: string) => {
    if (path === "/api/sharing-groups") return Response.json(sharingGroups)
    if (path === "/api/bots") return Response.json({ bots: [bot] })
    return Response.json({ repositories: [], approvals: [] })
  })
  const { window, container, render } = await sessionView(t)
  Object.defineProperty(window.HTMLElement.prototype, "scrollIntoView", { value: () => {} })
  const open = t.mock.fn()
  await render(false, session, [], undefined, [session, { ...child, title: "Child task", status: "waiting_approval" }], { onSelectSession: open })
  const workspace = container.querySelector<HTMLButtonElement>('button[aria-label="Files and diff"]')!
  await act(async () => workspace.click())
  await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Close workspace"]')!.click())
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
  assert.equal(window.document.activeElement, workspace)
  await act(async () => workspace.click())
  assert.ok(container.querySelector('aside[aria-label="Workspace"]'))
  assert.match(container.textContent, /“Child task” needs your approval/)
  await clickButton(container, "Review")
  assert.deepEqual(open.mock.calls.map(call => call.arguments), [[child.id]])
  await render(false, child, [], undefined, [], { approvals: [approval] })
  assert.notEqual(document.activeElement?.id, "approval-ask")
  await render(false, session)
  await render(false, child, [], undefined, [], { initialApprovalId: approval.id, approvals: [approval] })
  assert.equal(document.activeElement?.id, "approval-ask")
  await render(false, session)
  await render(false, child, [], undefined, [], { initialApprovalId: approval.id })
  assert.match(container.textContent, /This approval was already handled/)
  await clickButton(container, "Dismiss")
  assert.doesNotMatch(container.textContent, /This approval was already handled/)
})

test("a session waits for its transcript's code, so a linked approval still takes focus when the code arrives late", async t => {
  const { bot, chat } = botChat()
  const session = { ...chat(bot.ownerId), id: "task", isBotChat: false, botId: null }
  const approval = ApprovalSchema.parse({
    id: "ask", sessionId: session.id, runId: "run", toolName: "Review", summary: "Confirm this step", createdAt: bot.createdAt,
  })
  t.mock.method(globalThis, "fetch", async () => Response.json({ repositories: [], approvals: [approval], bots: [] }))
  const { window, container, render, loadTranscript } = await sessionView(t, "/", false, false)
  Object.defineProperty(window.HTMLElement.prototype, "scrollIntoView", { value: () => {} })
  // Home needs no transcript, so it is drawn at once.
  await render(false)
  assert.ok(container.querySelector("form.composer"))
  await render(false, session, [], undefined, [], { initialApprovalId: approval.id, approvals: [approval] })
  await act(async () => { await loadTranscript() })
  assert.ok(container.querySelector(".transcript-wrap"))
  assert.equal(document.activeElement?.id, "approval-ask")
})

test("a regular parent session still opens its child from the header", async t => {
  const { bot, chat } = botChat()
  const parent = { ...chat(bot.ownerId), botId: null, isBotChat: false }
  const child = { ...parent, id: "child", title: "Child task", parentSessionId: parent.id }
  const open = t.mock.fn()
  const { container, render } = await sessionView(t)
  await render(false, parent, [], undefined, [parent, child], { onSelectSession: open })
  const children = container.querySelector('[aria-label="Child sessions"]')!
  assert.ok(children)
  await clickButton(children, "Child taskReady")
  assert.deepEqual(open.mock.calls.map(call => call.arguments), [[child.id]])
})

test("bot chat identifies the owner without exposing an account ID or offering a second setup wizard", async t => {
  const { bot, chat } = botChat()
  const patches: Partial<typeof bot>[] = []
  t.mock.method(globalThis, "fetch", async (path: string, init?: RequestInit) => {
    if (path === "/api/sharing-groups") return Response.json(sharingGroups)
    if (path === "/api/bots") return Response.json({ bots: [bot] })
    if (path === "/api/bots/scout" && init?.method === "PATCH") {
      const patch = JSON.parse(String(init.body))
      patches.push(patch)
      return Response.json({ bot: { ...bot, ...patch } })
    }
    return Response.json({ work: [], workCount: 0, pendingApprovals: [] })
  })
  const { container, render, submit } = await sessionView(t)
  await render(false, chat("sam"))
  assert.match(container.textContent, /Shared with you/)
  assert.doesNotMatch(container.textContent, /alex/)
  await render(false, chat("alex"))
  assert.doesNotMatch(container.textContent, /Shared with you/)
  assert.match(container.textContent, /What should Scout do\?/)
  assert.doesNotMatch(container.textContent, /Run in background|What should I specialize in/)
  assert.equal(patches.length, 0)
  assert.equal(submit.mock.callCount(), 0)
})

test("Home switches incognito on and chooses what the chat can use", async t => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ bots: [] }))
  const { window, container, render } = await sessionView(t)
  type Props = React.ComponentProps<typeof import("../src/components/SessionView").SessionView>
  let mode: Props["incognito"]
  const onChangeIncognito: Props["onChangeIncognito"] = next => { mode = next }
  const show = () => render(false, null, [], undefined, [], { incognito: mode, onChangeIncognito })
  const toggle = () => container.querySelector<HTMLButtonElement>('button[aria-label="Incognito"]')!
  const picker = () => container.querySelector<HTMLButtonElement>(".incognito-mode")
  await show()
  assert.equal(container.querySelector("h1")!.textContent, "What are we building?")
  assert.equal(toggle().getAttribute("aria-pressed"), "false")
  assert.equal(picker(), null)

  await act(async () => toggle().click())
  assert.equal(mode, "personalized")
  await show()
  assert.equal(toggle().getAttribute("aria-pressed"), "true")
  assert.equal(container.querySelector("h1")!.textContent, "Incognito chat")
  assert.match(container.textContent!, /can use your memory/)
  assert.match(container.textContent!, /saved in your sessions/)

  await act(async () => { picker()!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })) })
  const choices = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')]
  assert.deepEqual(choices.map(item => item.getAttribute("aria-checked")), ["true", "false"])
  await act(async () => choices[1].click())
  assert.equal(mode, "unpersonalized")
  await show()
  assert.equal(picker()!.textContent, "Unpersonalized")
  assert.match(container.textContent!, /ignores your memory/)

  await act(async () => toggle().click())
  assert.equal(mode, undefined)
})

test("an owner can edit a bot without exposing or replacing its saved blueprint", async t => {
  const { bot: original, chat } = botChat()
  const bot = { ...original, blueprintId: "custom-blueprint" }
  const patches: Record<string, unknown>[] = []
  t.mock.method(globalThis, "fetch", async (path: string, init?: RequestInit) => {
    if (path === "/api/sharing-groups") return Response.json(sharingGroups)
    if (path === "/api/bots") return Response.json({ bots: [bot] })
    if (path === "/api/bots/scout" && init?.method === "PATCH") {
      const body = JSON.parse(String(init.body))
      patches.push(body)
      return Response.json({ bot: { ...bot, ...body } })
    }
    return Response.json({ outcomes: [], available: false })
  })
  const { window, container, render } = await sessionView(t)
  await render(false, chat("alex"))
  await clickButton(container, "Settings")
  const dialog = document.querySelector('[role="dialog"]')!
  assert.doesNotMatch(dialog.textContent!, /Sandbox|custom-blueprint/)
  const name = dialog.querySelector<HTMLInputElement>("input")!
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(name, "Scout two")
    name.dispatchEvent(new window.Event("input", { bubbles: true }))
  })
  await clickButton(dialog, "Save")
  assert.deepEqual(patches.map(body => [body.name, body.expectedUpdatedAt, "blueprintId" in body]), [["Scout two", bot.updatedAt, false]])
})

test("a failed MCP lookup preserves selected tools until the owner clears Manual", async t => {
  let connected = true
  t.mock.method(globalThis, "fetch", async (path: string) => {
    if (path === "/api/sharing-groups") return Response.json(sharingGroups)
    if (path === "/api/bots") return Response.json({ bots: [] })
    if (path === "/api/integrations/mcps") return Response.json({ mcps: [{ id: "files", name: "Files" }] })
    return connected ? Response.json({ tools: [{ name: "Files-read" }, { name: "Files-list" }] })
      : Response.json({ error: "Connection failed" }, { status: 502 })
  })
  const { container, renderBots } = await sessionView(t)
  await renderBots()
  await clickButton(container, "Make your own")
  await clickButton(document, "Manual")
  const dialog = document.querySelector('[role="dialog"]')!
  const toggle = () => act(async () => dialog.querySelector<HTMLButtonElement>(".bot-connector-heading")!.click())
  await toggle()
  await clickButton(dialog, "Select all")
  await toggle()
  connected = false
  await toggle()
  assert.match(dialog.textContent, /Connection failed/)
  assert.doesNotMatch(dialog.textContent, /Unavailable/)
  assert.match(dialog.textContent, /2 tools selected/)
  await clickButton(dialog, "Clear all")
  assert.match(dialog.textContent, /No connectors selected yet/)
})

const sharingGroups = { teams: [{ id: "alpha", name: "Alpha" }, { id: "beta", name: "Beta" }], organizations: [{ id: "org-1", name: "Acme" }] }
const openAccess = (prefix = "Who can use it") => act(async () => {
  document.querySelector(`[aria-label^="${prefix}"]`)!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
})
const accessLevel = () => document.querySelector('[aria-label^="Who can use it, "]')?.getAttribute("aria-label")?.replace("Who can use it, ", "")
const menuChoice = (label: string) => act(async () => {
  const item = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"], [role="menuitemcheckbox"]')].find(value => value.textContent === label)
  assert.ok(item, label)
  item.click()
})
const closeMenu = () => act(async () => { document.querySelector('[role="menu"]')!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })) })
async function chooseAccess(label: string) { await openAccess(); await menuChoice(label) }

test("a bot is shared with chosen teams or an organization, and an older everyone share stays until changed", async t => {
  const { bot: original, chat } = botChat()
  let bot = { ...original, visibility: "organization" } as typeof original
  const patches: Record<string, unknown>[] = []
  t.mock.method(globalThis, "fetch", async (path: string, init?: RequestInit) => {
    if (path === "/api/sharing-groups") return Response.json(sharingGroups)
    if (path === "/api/bots") return Response.json({ bots: [bot] })
    if (path === "/api/bots/scout" && init?.method === "PATCH") {
      const { expectedUpdatedAt: _, ...body } = JSON.parse(String(init.body))
      patches.push(body)
      bot = { ...bot, ...body }
      return Response.json({ bot })
    }
    return Response.json({ outcomes: [], available: false })
  })
  const { container, render } = await sessionView(t)
  const levels = () => [...document.querySelectorAll('[role="menuitemradio"]')].map(item => item.textContent)
  await render(false, chat("sam"))
  await clickButton(container, "Settings")
  assert.equal(accessLevel(), undefined)
  assert.equal(document.querySelector('[role="dialog"] textarea'), null, "someone it is shared with can't edit it")
  await render(false, chat("alex"))
  await clickButton(container, "Settings")
  assert.equal(accessLevel(), "Everyone")
  await openAccess()
  assert.deepEqual(levels(), ["Only me", "Specific people", "Certain teams", "Acme", "Everyone"])
  await menuChoice("Certain teams")
  assert.deepEqual(patches, [], "nothing to save before a team is chosen")
  await openAccess("Teams, none chosen")
  await menuChoice("Alpha")
  await menuChoice("Beta")
  assert.deepEqual(patches, [], "the list saves once, when it closes")
  await closeMenu()
  assert.deepEqual(patches, [{ visibility: "groups", sharedTeamIds: ["alpha", "beta"], sharedOrganizationId: null }])
  await openAccess()
  assert.deepEqual(levels(), ["Only me", "Specific people", "Certain teams", "Acme"], "Everyone is not offered again")
  await closeMenu()

  // Unticking every team saves nothing, so the dialog must not look unshared.
  await openAccess("Teams, Alpha, Beta")
  await menuChoice("Alpha")
  await menuChoice("Beta")
  await closeMenu()
  assert.equal(patches.length, 1)
  assert.match(document.querySelector('[role="dialog"]')!.textContent, /nothing has changed\. It is still shared with Alpha, Beta\./)
  await clickButton(document, "Incognito")
  await clickButton(document, "Stop sharing")
  assert.deepEqual(patches.pop(), { visibility: "private" })
  assert.doesNotMatch(document.querySelector('[role="dialog"]')!.textContent, /Turn on incognito/, "an open question does not outlive the change")
  assert.equal(accessLevel(), "Only me")
  await chooseAccess("Certain teams")
  await openAccess("Teams, none chosen")
  assert.doesNotMatch(document.querySelector('[role="dialog"]')!.textContent, /nothing has changed/)
  await menuChoice("Alpha")
  await menuChoice("Beta")
  await closeMenu()
  assert.deepEqual(patches.pop(), { visibility: "groups", sharedTeamIds: ["alpha", "beta"], sharedOrganizationId: null })

  await act(async () => document.querySelector<HTMLInputElement>('.management-check input')!.click())
  await clickButton(document, "Let them edit")
  assert.deepEqual(patches.at(-1), { visibility: "groups_edit", sharedTeamIds: ["alpha", "beta"], sharedOrganizationId: null })
  await chooseAccess("Acme")
  assert.deepEqual(patches.at(-1), { visibility: "groups_edit", sharedTeamIds: [], sharedOrganizationId: "org-1" }, "a new audience can still edit")
  await chooseAccess("Only me")
  assert.match(document.querySelector('[role="dialog"]')!.textContent, /no longer be able to edit/)
  assert.equal(patches.length, 3)
  await clickButton(document, "Change access")
  assert.deepEqual(patches.at(-1), { visibility: "private" })
  assert.equal(accessLevel(), "Only me")
})

test("a member's edit of a public bot survives another member saving first", async t => {
  const { bot, chat } = botChat()
  const shared = { ...bot, visibility: "public" as const, systemPrompt: "Review code" }
  const latest = { ...shared, systemPrompt: "Review tests", updatedAt: new Date(Date.parse(bot.updatedAt) + 1000).toISOString() }
  const patches: Record<string, unknown>[] = []
  t.mock.method(globalThis, "fetch", async (path: string, init?: RequestInit) => {
    if (path === "/api/sharing-groups") return Response.json(sharingGroups)
    if (path === "/api/bots") return Response.json({ bots: [patches.length ? latest : shared] })
    if (path === "/api/bots/scout" && init?.method === "PATCH") {
      const body = JSON.parse(String(init.body))
      patches.push(body)
      return body.expectedUpdatedAt === latest.updatedAt ? Response.json({ bot: { ...latest, ...body } })
        : Response.json({ error: "This bot changed while you were editing." }, { status: 409 })
    }
    return Response.json({ work: [], workCount: 0, pendingApprovals: [], sandboxes: [] })
  })
  const { window, container, render } = await sessionView(t)
  await render(false, chat("sam"))
  await clickButton(container, "Settings")
  const dialog = document.querySelector('[role="dialog"]')!
  const job = () => dialog.querySelector("textarea")!
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(job(), "Review code twice")
    job().dispatchEvent(new window.Event("input", { bubbles: true }))
  })
  await clickButton(dialog, "Save")
  assert.match(dialog.textContent!, /This bot changed while you were editing.*Latest saved version.*Review tests/s)
  assert.equal(job().value, "Review code twice")
  await clickButton(dialog, "Save")
  assert.deepEqual(patches.map(patch => [patch.systemPrompt, patch.expectedUpdatedAt, "blueprintId" in patch]),
    [["Review code twice", shared.updatedAt, false], ["Review code twice", latest.updatedAt, false]])
  assert.doesNotMatch(dialog.textContent!, /Latest saved version/)
})

test("the owner's choice between versions names the workspace version shown, and leaving Public does not", async t => {
  const { bot, chat } = botChat()
  const { name, description, avatarIcon, avatarColor } = bot
  const member = { name, description, avatarIcon, avatarColor, systemPrompt: "Member text", updatedAt: "2026-01-02T00:00:00.000Z" }
  let workspaceEdit: typeof member | undefined
  const patches: Record<string, unknown>[] = []
  t.mock.method(globalThis, "fetch", async (path: string, init?: RequestInit) => {
    if (path === "/api/sharing-groups") return Response.json(sharingGroups)
    if (path === "/api/bots") return Response.json({ bots: [{ ...bot, visibility: "public", workspaceEdit }] })
    if (init?.method !== "PATCH") return Response.json({ work: [], workCount: 0, pendingApprovals: [] })
    patches.push(JSON.parse(String(init.body)))
    return Response.json({ error: "This bot changed while you were editing." }, { status: 409 })
  })
  const { container, render } = await sessionView(t)
  await render(false, chat("alex"))
  await clickButton(container, "Settings")
  // A member saves after the owner's settings loaded. Leaving Public asks first and shows that edit.
  workspaceEdit = member
  await chooseAccess("Only me")
  assert.equal(patches.length, 0)
  assert.match(document.querySelector('[role="dialog"]')!.textContent, /Member text.*Edits you haven’t used are discarded/s)
  for (const label of ["Keep my version for everyone", "Use the workspace version", "Change access"]) await clickButton(document, label)
  assert.deepEqual(patches.map(patch => [patch.expectedUpdatedAt, patch.expectedWorkspaceEdit, patch.workspaceEdit, patch.systemPrompt, patch.visibility]), [
    [bot.updatedAt, member.updatedAt, null, undefined, undefined],
    [bot.updatedAt, member.updatedAt, undefined, "Member text", undefined],
    [bot.updatedAt, undefined, undefined, undefined, "private"],
  ])
})

test("bot Settings is named after the bot alone and keeps first focus off its fields", async t => {
  const { bot, chat } = botChat()
  t.mock.method(globalThis, "fetch", async (path: string) => path === "/api/bots"
    ? Response.json({ bots: [bot] }) : Response.json({ work: [], workCount: 0, pendingApprovals: [] }))
  const { container, render } = await sessionView(t)
  const settings = () => [...container.querySelectorAll("button")].find(button => button.textContent === "Settings")!
  await render(false, chat("sam"))
  await act(async () => settings().click())
  assert.equal(document.querySelectorAll('[role="dialog"] header button').length, 1)
  await render(false, chat(bot.ownerId))
  await act(async () => settings().click())
  const dialog = document.querySelector('[role="dialog"]')!
  const title = document.getElementById(dialog.getAttribute("aria-labelledby")!)!
  assert.equal(title.textContent, bot.name)
  assert.equal(title.childElementCount, 0)
  assert.equal(document.activeElement?.getAttribute("aria-label"), "Close dialog")
})

test("hiding details preserves the repository, PR draft and newly opened PR", async t => {
  const session = { ...botChat().chat("alex"), isBotChat: false, botId: null, sandboxId: "sandbox" }
  const repositories = ["first", "second"].map(path => ({
    path, repository: `example/${path}`, branch: "feature", lastCommit: { id: "a".repeat(40), subject: "Initial title" },
  }))
  const url = "https://example.test/second/pull/1"
  let handoff = false
  t.mock.method(globalThis, "fetch", async (path: string) => {
    if (path === "/api/sharing-groups") return Response.json(sharingGroups)
    if (path.endsWith("/git")) return Response.json({ repositories, truncated: false })
    if (path.endsWith("/pull-requests")) return Response.json({ url })
    if (path.endsWith("/computer")) return Response.json({ available: true, media: [], request: handoff ? { id: "handoff", reason: "Confirm" } : null })
    return Response.json({})
  })
  const { window, container, render } = await sessionView(t)
  const harnesses = [computerHarness(session.harnessId)]
  await render(false, session, harnesses)
  const toggle = () => act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Session details"]')!.click())
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label^="Repository,"]')!.click())
  await clickButton(document, "example/second (second)")
  await clickButton(container, "Open PR")
  const title = () => document.querySelector<HTMLInputElement>('[role="dialog"] input[required]')!
  await act(() => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(title(), "Edited title")
    title().dispatchEvent(new window.Event("input", { bubbles: true }))
  })
  handoff = true
  await render(false, { ...session, status: "running" }, harnesses)
  assert.notEqual(document.body.style.pointerEvents, "none")
  await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Close computer"]')!.click())
  assert.equal(title()?.value, "Edited title")
  await clickButton(document.querySelector('[role="dialog"]')!, "Open PR")
  await toggle()
  await toggle()
  assert.equal(container.querySelector(".details-repo")?.textContent, "example/second")
  assert.equal(container.querySelector(".session-details a")?.getAttribute("href"), url)
})

test("Session presets label the runtime as a harness", async t => {
  const { renderProfiles, container } = await sessionView(t)
  await renderProfiles()
  assert.match(container.textContent!, /Save a harness and model together/)
  assert.match(container.textContent!, /reuse your favorite harness and model/)
  await renderProfiles({ profiles: { fast: { harnessId: "codex", modelId: "provider/model" } } })
  assert.ok(Array.from(container.querySelectorAll("th")).some(header => header.textContent === "Harness"))
  await act(() => container.querySelector<HTMLButtonElement>("button[aria-label='Edit fast']")!.click())
  assert.ok(document.querySelector("[role='dialog'] button[aria-label='Harness, codex (unavailable)']"))
})

test("Settings Profile changes the theme, saves the choice, and follows appearance changes", async t => {
  const { renderSettings, container, window } = await sessionView(t)
  const storage = Object.getOwnPropertyDescriptor(globalThis, "localStorage")
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: window.localStorage })
  t.after(() => storage ? Object.defineProperty(globalThis, "localStorage", storage) : Reflect.deleteProperty(globalThis, "localStorage"))
  const { setAppearance } = await import("../src/appearance")
  const account = { id: "alex", name: "Alex", email: "alex@example.test", teamId: null, role: "member", signIn: null, mode: "accounts" } as const
  const root = window.document.documentElement
  root.dataset.theme = "light"
  await renderSettings({ account, section: "profile", onSelectSection: () => {} })
  const theme = () => container.querySelector<HTMLSelectElement>('select[aria-label="Theme"]')!
  assert.equal(theme().value, "light")

  await act(() => {
    theme().value = "dark"
    theme().dispatchEvent(new window.Event("change", { bubbles: true }))
  })
  assert.equal(root.dataset.theme, "dark")
  assert.ok(root.classList.contains("dark"))
  assert.equal(window.localStorage.getItem("moyai-appearance"), "dark")
  assert.equal(theme().value, "dark")

  await act(() => setAppearance("light"))
  assert.equal(theme().value, "light")

  await renderSettings({ account, section: "connections", onSelectSection: () => {} })
  assert.equal(container.querySelector('select[aria-label="Theme"]'), null)
})

test("Settings Profile shows what this browser timed, ready to copy, and says nothing about the account", async t => {
  const { renderSettings, container } = await sessionView(t)
  const account = { id: "alex", name: "Alex", email: "alex@example.test", teamId: null, role: "member", signIn: null, mode: "accounts" } as const
  await renderSettings({ account, section: "profile", onSelectSection: () => {} })
  const heading = [...container.querySelectorAll("h2")].find(node => node.textContent === "Speed on this device")
  const section = heading?.closest("section")
  assert.ok(section, "Profile has the speed section")
  const report = section.querySelector("pre")?.textContent ?? ""
  // Nothing has been timed in this page, and a browser that cannot measure something says so.
  assert.match(report, /^Moyai speed on this device\n/)
  assert.match(report, /\nLoad: not measured\n/)
  assert.match(report, /\nSlowest input under 200 ms\.\nOver 200 ms: 0 inputs, 0 long tasks\.$/)
  assert.doesNotMatch(report, /alex/i)
  assert.ok(section.querySelector('button[aria-label="Copy speed report"]'))

  await renderSettings({ account, section: "connections", onSelectSection: () => {} })
  assert.equal([...container.querySelectorAll("h2")].some(node => node.textContent === "Speed on this device"), false)
})

test("The sidebar keeps the theme toggle only when there is no account to open Settings", async t => {
  const { container, renderSidebar, window } = await sessionView(t)
  const root = window.document.documentElement
  root.dataset.theme = "light"
  const footer = () => [...container.querySelectorAll("footer .rail-button")].map(button => button.getAttribute("aria-label"))
  await renderSidebar({ account: undefined, activeTab: "sessions", onSelectTab: () => {} })
  assert.deepEqual(footer(), ["Dark mode", "Customizations"])
  await act(async () => container.querySelector<HTMLButtonElement>('footer button[aria-label="Dark mode"]')!.click())
  assert.equal(root.dataset.theme, "dark")
  assert.deepEqual(footer(), ["Light mode", "Customizations"])
})

test("Settings groups the same authorized sections in the sidebar and mobile picker", async t => {
  const { renderSettings, container, window } = await sessionView(t)
  const onSelectSection = t.mock.fn()
  const account = { id: "alex", name: "Alex", email: "alex@example.test", teamId: null, role: "admin", signIn: null, mode: "accounts" } as const
  const expectedGroups = [
    ["Personal", "Profile", "Session preferences", "Personal credentials"],
    ["Workspace", "People & access", "Usage", "Connections"],
    ["Administration", "Session execution", "Harnesses", "AI Gateway", "Security & privacy"],
  ]
  const sidebarGroups = () => [...container.querySelectorAll('.settings-nav [role="group"]')].map(group => [
    group.getAttribute("aria-label"), ...[...group.querySelectorAll("button")].map(button => button.textContent),
  ])
  const picker = () => container.querySelector<HTMLSelectElement>('select[aria-label="Settings section"]')!
  const pickerGroups = () => [...picker().querySelectorAll("optgroup")].map(group => [
    group.label, ...[...group.querySelectorAll("option")].map(option => option.textContent),
  ])

  await renderSettings({ account, section: "profile", onSelectSection })
  assert.deepEqual(sidebarGroups(), expectedGroups)
  assert.deepEqual(pickerGroups(), expectedGroups)
  assert.equal(picker().value, "profile")
  await act(() => {
    picker().value = "connections"
    picker().dispatchEvent(new window.Event("change", { bubbles: true }))
  })
  assert.deepEqual(onSelectSection.mock.calls.map(call => call.arguments), [["connections"]])

  await renderSettings({ account, section: "connections", onSelectSection })
  assert.equal(picker().value, "connections")
  assert.equal(container.querySelector('header [aria-current="page"]')?.textContent, "Connections")

  await renderSettings({ account: { ...account, role: "member" }, section: "security-privacy", onSelectSection })
  assert.deepEqual(sidebarGroups(), expectedGroups.slice(0, 2))
  assert.deepEqual(pickerGroups(), expectedGroups.slice(0, 2))
  assert.equal(picker().value, "profile")
})

test("Settings leaves the Usage and Administration code out of what Profile loads, and fetches it once the page is idle", async t => {
  const { renderSettings, renderProfiles, container, window } = await sessionView(t)
  const server = testServers.get(window)!
  // Every section here draws its heading before its data, so a failed read is enough.
  t.mock.method(globalThis, "fetch", async () => Response.json({ error: "Unavailable" }, { status: 503 }))
  const idle: Array<(() => void) | undefined> = []
  Object.assign(window, {
    requestIdleCallback: (run: () => void) => idle.push(run) - 1,
    cancelIdleCallback: (id: number) => { idle[id] = undefined },
  })
  const sections = ["UsageAnalyticsPanel", "HarnessSettings", "GatewayModelsCard", "WorkloadIdentitySettings"]
  const loaded = async () => (await Promise.all(sections.map(async file =>
    (await server.moduleGraph.getModuleByUrl(`/components/${file}.tsx`, true))?.ssrModule ? file : null))).filter(Boolean)
  const shown = async (heading: string) => {
    for (let tries = 0; tries < 200 && ![...container.querySelectorAll("h1, h2")].some(node => node.textContent === heading); tries++) {
      await act(() => new Promise(resolve => setTimeout(resolve, 10)))
    }
    return [...container.querySelectorAll("h1, h2")].some(node => node.textContent === heading)
  }
  const account = { id: "alex", name: "Alex", email: "alex@example.test", teamId: null, role: "member", signIn: null, mode: "accounts" } as const
  const props = { section: "profile" as const, onSelectSection: () => {} }

  await renderSettings({ ...props, account })
  assert.equal(container.querySelector("h1")?.textContent, "Profile")
  assert.deepEqual(await loaded(), [], "Profile draws without the code of any other section")
  assert.equal(idle.length, 1, "of those sections a member can open only Usage, so only that is fetched ahead")

  // An old link to a section a member may not open lands on Profile without waiting for that section's code.
  await renderSettings({ ...props, account, section: "harnesses" })
  assert.equal(container.querySelector("h1")?.textContent, "Profile")
  assert.deepEqual(await loaded(), [])

  // Settings opened straight on a section waits for its code before it draws, so no loading line shows inside it.
  const admin = { ...account, role: "admin" } as const
  let loadingLines = 0
  const watch = new window.MutationObserver(() => { if (/Loading settings/.test(container.textContent ?? "")) loadingLines++ })
  await renderProfiles()
  watch.observe(container, { childList: true, subtree: true, characterData: true })
  await renderSettings({ ...props, account: admin, section: "session-execution" })
  assert.ok(await shown("Session execution"))
  assert.equal(container.querySelector('header [aria-current="page"]')?.textContent, "Session execution")
  assert.equal(loadingLines, 0)
  watch.disconnect()

  // Switching to a section before its code arrives keeps the page frame and says it is loading.
  await renderSettings({ ...props, account: admin, section: "security-privacy" })
  assert.equal(container.querySelector('header [aria-current="page"]')?.textContent, "Security & privacy")
  assert.equal(container.querySelector("h1")?.textContent, "Security & privacy")
  assert.ok(await shown("Cloud access"))

  await renderSettings({ ...props, account: admin })
  assert.deepEqual(await loaded(), ["WorkloadIdentitySettings"], "only the section that was opened")
  assert.equal(idle.filter(Boolean).length, 4, "an admin's other four sections wait for the page to be idle")
  for (const run of idle) run?.()
  for (let tries = 0; tries < 200 && (await loaded()).length < sections.length; tries++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(await loaded(), sections)

  // Fetched ahead, a section opens in the same render. The loading line is never drawn, not even for a moment.
  watch.observe(container, { childList: true, subtree: true, characterData: true })
  await renderSettings({ ...props, account: admin, section: "harnesses" })
  await act(() => new Promise(resolve => setTimeout(resolve, 20)))
  watch.disconnect()
  assert.equal(container.querySelector("h1")?.textContent, "Coding harnesses")
  assert.equal(loadingLines, 0)
})

test("clicking the current People & access sidebar item leaves the tab open", async t => {
  const { renderSettings, container } = await sessionView(t)
  const onSelectSection = t.mock.fn()
  const account = { id: "ada", name: "Ada", email: "ada@example.test", teamId: null, role: "admin", mode: "accounts", signIn: "password" } as const
  await renderSettings({ account, section: "people-and-access", peopleTab: "roles", onSelectSection })
  assert.equal(container.querySelector('[role="tab"][aria-selected="true"]')?.textContent, "Roles & permissions")
  await clickButton(container, "People & access")
  assert.equal(onSelectSection.mock.callCount(), 0)
  await clickButton(container, "Profile")
  assert.deepEqual(onSelectSection.mock.calls.map(call => call.arguments), [["profile"]])
})

test("switching People & access tabs keeps an in-progress Entra setup", { timeout: 15_000 }, async t => {
  const { renderSettings, container } = await sessionView(t)
  let finishStarted!: (signal: AbortSignal) => void
  const finishing = new Promise<AbortSignal>(resolve => { finishStarted = resolve })
  let ssoLoads = 0
  t.mock.method(globalThis, "fetch", async (path: string, init?: RequestInit) => {
    if (path === "/api/sharing-groups") return Response.json(sharingGroups)
    if (path === "/api/admin/sso") {
      ssoLoads++
      return Response.json({ configured: false })
    }
    if (path === "/api/admin/integrations/gateway") return Response.json({ method: "token-exchange" })
    if (path === "/api/admin/sso/entra/start") return Response.json({ attempt: "attempt", userCode: "test code", intervalSeconds: 0 })
    if (path === "/api/admin/sso/entra/finish") {
      const signal = init?.signal
      assert.ok(signal)
      finishStarted(signal)
      return new Promise<Response>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))
    }
    return Response.json({})
  })
  const props = {
    account: { id: "ada", name: "Ada", email: "ada@example.test", teamId: null, role: "admin", mode: "accounts", signIn: "password" } as const,
    onSelectSection: () => {},
  }
  await renderSettings({ ...props, section: "people-and-access", peopleTab: "roles" })
  assert.equal(ssoLoads, 0)
  await renderSettings({ ...props, section: "people-and-access", peopleTab: "sso" })
  await clickButton(container, "Microsoft Entra ID (Azure AD)")
  const signal = await finishing
  const code = container.querySelector('[aria-label="Microsoft code"]')
  assert.equal(code?.textContent, "test code")

  await renderSettings({ ...props, section: "people-and-access", peopleTab: "roles" })
  assert.equal(signal.aborted, false, "switching tabs must not abort the Entra finish request")
  assert.ok(code?.closest("[hidden]"))
  await renderSettings({ ...props, section: "people-and-access", peopleTab: "sso" })
  assert.equal(container.querySelector('[aria-label="Microsoft code"]'), code)
  assert.equal(code?.closest("[hidden]"), null)
  assert.equal(signal.aborted, false)

  await renderSettings({ ...props, section: "profile" })
  assert.equal(signal.aborted, true, "leaving People & access still cancels setup")
})

test("switching People & access tabs dismisses the SSO confirmation", async t => {
  const { renderSettings, container } = await sessionView(t)
  t.mock.method(globalThis, "fetch", async (path: string) => {
    if (path === "/api/sharing-groups") return Response.json(sharingGroups)
    if (path === "/api/admin/sso") return Response.json({ configured: true, issuer: "https://sso.example.test" })
    if (path === "/api/admin/integrations/gateway") return Response.json({ method: "token-exchange" })
    return Response.json({})
  })
  const props = {
    account: { id: "ada", name: "Ada", email: "ada@example.test", teamId: null, role: "admin", mode: "accounts", signIn: "password" } as const,
    section: "people-and-access" as const,
    onSelectSection: () => {},
  }
  const dialog = () => document.querySelector('[role="dialog"]')
  await renderSettings({ ...props, peopleTab: "sso" })
  await clickButton(container, "Turn off SSO")
  assert.match(dialog()?.textContent ?? "", /Turn off single sign-on\?/)
  assert.equal(container.contains(dialog()), false, "the confirmation is portaled outside Settings")

  await renderSettings({ ...props, peopleTab: "roles" })
  assert.ok(!dialog(), "leaving the SSO tab must dismiss the confirmation")
  await renderSettings({ ...props, peopleTab: "sso" })
  assert.ok(!dialog(), "returning to the SSO tab must not reopen the confirmation")
  await clickButton(container, "Turn off SSO")
  assert.match(dialog()?.textContent ?? "", /Turn off single sign-on\?/)
})

test("an empty chat with a new bot offers examples that fill the composer", async t => {
  const { bot, chat } = botChat()
  t.mock.method(globalThis, "fetch", async (path: string) => Response.json(path === "/api/bots" ? { bots: [bot] } : { outcomes: [], repositories: [] }))
  const { container, form, render, submit } = await sessionView(t)
  await render(false, chat(bot.ownerId))
  await clickButton(container, "Answers support questions in Slack")
  assert.match(form().querySelector("textarea")!.value, /Answer support questions in Slack/)
  assert.equal(submit.mock.callCount(), 0, "the person still sends it")
})

test("bot settings save in place, show what the bot saved in chat, and compare when someone else saved first", async t => {
  const { bot: original, chat } = botChat()
  let bot = { ...original, systemPrompt: "Original job" }
  const patches: Record<string, unknown>[] = []
  t.mock.method(globalThis, "fetch", async (path: string, init?: RequestInit) => {
    if (path === "/api/sharing-groups") return Response.json(sharingGroups)
    if (path === "/api/bots") return Response.json({ bots: [bot] })
    if (path === "/api/bots/scout" && init?.method === "PATCH") {
      const { expectedUpdatedAt, ...body } = JSON.parse(String(init.body))
      if (expectedUpdatedAt !== bot.updatedAt) return Response.json({ error: "This bot changed while you were editing." }, { status: 409 })
      patches.push(body)
      bot = { ...bot, ...body, updatedAt: `${bot.updatedAt}+` }
      return Response.json({ bot })
    }
    return Response.json({ outcomes: [], repositories: [], available: true, linked: true, name: null })
  })
  const { window, container, render } = await sessionView(t)
  await render(false, chat(bot.ownerId))
  const dialog = () => window.document.querySelector('[role="dialog"]')!
  const job = () => dialog().querySelector("textarea")!
  const type = (value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(job(), value)
    job().dispatchEvent(new window.Event("input", { bubbles: true }))
  })
  await clickButton(container, "Settings")
  assert.equal(job().value, "Original job")
  await clickButton(dialog(), "Done")
  bot = { ...bot, systemPrompt: "Job saved in chat", updatedAt: "2" }
  await clickButton(container, "Settings")
  assert.equal(job().value, "Job saved in chat")
  await type("My edit")
  // The bot saves again while the draft is open.
  bot = { ...bot, systemPrompt: "Changed meanwhile", updatedAt: "3" }
  await clickButton(dialog(), "Save")
  assert.match(dialog().textContent!, /Latest saved version.*Changed meanwhile/)
  assert.equal(job().value, "My edit", "the draft is kept")
  assert.equal(patches.length, 0)
  await clickButton(dialog(), "Save")
  assert.deepEqual(patches.map(patch => patch.systemPrompt), ["My edit"])
  assert.doesNotMatch(dialog().textContent!, /Latest saved version/)
})

test("only a bot's owner sees its secrets, and saved values are never shown", async t => {
  const { bot, chat } = botChat()
  const names = new Set(["API_KEY"])
  const changes: unknown[] = []
  t.mock.method(globalThis, "fetch", async (path: string, init?: RequestInit) => {
    if (path === "/api/bots") return Response.json({ bots: [bot] })
    if (path === "/api/bots/scout/secrets") {
      if (init?.method !== "PUT") return Response.json({ names: [...names] })
      const change = JSON.parse(String(init.body))
      changes.push(change)
      if (change.value === null) names.delete(change.name)
      else names.add(change.name)
      return Response.json({ ok: true })
    }
    return Response.json({ outcomes: [], repositories: [], available: true, linked: true, name: null })
  })
  const { window, container, render } = await sessionView(t)
  await render(false, chat(bot.ownerId))
  await clickButton(container, "Settings")
  const dialog = () => window.document.querySelector('[role="dialog"]')!
  await clickButton(dialog(), "Secrets")
  assert.match(dialog().textContent!, /API_KEY/)
  assert.match(dialog().textContent!, /Other people’s chats with it don’t/)
  const form = dialog().querySelector("form")!
  const [name, value] = form.querySelectorAll("input")
  name!.value = "SECOND"
  value!.value = "made-up-value"
  assert.equal(value!.type, "password")
  await act(async () => { form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })) })
  assert.match(dialog().textContent!, /SECOND/)
  assert.equal(value!.value, "")
  assert.doesNotMatch(dialog().innerHTML, /made-up-value/)
  await act(async () => dialog().querySelector<HTMLButtonElement>('[aria-label="Remove API_KEY"]')!.click())
  assert.deepEqual(changes, [{ name: "SECOND", value: "made-up-value" }, { name: "API_KEY", value: null }])
  assert.doesNotMatch(dialog().textContent!, /API_KEY/)

  await clickButton(dialog(), "Done")
  await render(false, chat("teammate"))
  await clickButton(container, "Settings")
  assert.equal([...dialog().querySelectorAll("button")].some(button => button.textContent === "Secrets"), false)
})

test("one access setting covers Moyai and Slack, and says who loses access first", async t => {
  const { bot: original, chat } = botChat()
  let bot = { ...original, chatGuests: [{ userId: "sam", email: "sam@example.test" }] } as typeof original
  let access = { revision: null, audience: "shared", members: ["U3"], allowedChannels: ["C1"] }
  const patches: Record<string, unknown>[] = []
  t.mock.method(globalThis, "fetch", async (path: string, init?: RequestInit) => {
    if (path === "/api/sharing-groups") return Response.json(sharingGroups)
    if (path === "/api/bots") return Response.json({ bots: [bot] })
    if (path === "/api/bots/scout" && init?.method === "PATCH") {
      const { expectedUpdatedAt: _, ...body } = JSON.parse(String(init.body))
      patches.push(body)
      bot = { ...bot, ...body, ...(body.chatAccess?.removeEveryone && { chatGuests: [] }) }
      return Response.json({ bot })
    }
    if (path === "/api/bots/scout/slack" && init?.method === "PATCH") { patches.push({ slack: access = JSON.parse(String(init.body)) }); return Response.json(access) }
    if (path.includes("/slack")) return Response.json({ available: true, linked: true, name: "Scout", access })
    if (path.startsWith("/api/people")) return Response.json({ people: [{ name: "Ana Ruiz", email: "ana@example.test" }, { name: "Sam", email: "sam@example.test" }] })
    return Response.json({ outcomes: [] })
  })
  const { window, container, render } = await sessionView(t)
  await render(false, chat("alex"))
  await clickButton(container, "Settings")
  const dialog = () => window.document.querySelector('[role="dialog"]')!
  assert.equal(accessLevel(), "Specific people")
  assert.match(dialog().textContent!, /sam@example\.test.*1 person added in Slack/)
  const search = dialog().querySelector<HTMLInputElement>('[aria-label="Add people"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(search, "an")
    search.dispatchEvent(new window.Event("input", { bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 200))
  })
  const found = [...dialog().querySelectorAll<HTMLButtonElement>(".bot-people-found button")]
  assert.equal(found.length, 1, "someone already added isn't offered again")
  await act(async () => found[0].click())
  assert.deepEqual(patches, [{ chatAccess: { addEmail: "ana@example.test" } }])

  patches.length = 0
  await chooseAccess("Only me")
  assert.deepEqual(patches, [], "nothing changes before confirming")
  assert.match(dialog().textContent!, /2 people you added will lose access/)
  await clickButton(dialog(), "Change access")
  assert.deepEqual(patches, [{ slack: { revision: null, audience: "shared", members: [], allowedChannels: ["C1"] } }, { chatAccess: { removeEveryone: true } }])
  assert.equal(accessLevel(), "Only me")

  patches.length = 0
  await chooseAccess("Acme")
  assert.deepEqual(patches, [{ visibility: "groups", sharedTeamIds: [], sharedOrganizationId: "org-1" }])
  await clickButton(dialog(), "Incognito")
  assert.equal(patches.length, 1)
  await clickButton(dialog(), "Turn on incognito")
  assert.deepEqual(patches[1], { incognito: true })
})

test("Add to Slack is one click, and coming back shows how to use it", async t => {
  const { bot, chat } = botChat()
  let status: object = { available: true, linked: true, authorized: true, name: null }
  const posts: unknown[] = []
  t.mock.method(globalThis, "fetch", async (path: string, init?: RequestInit) => {
    if (path === "/api/sharing-groups") return Response.json(sharingGroups)
    if (path === "/api/bots") return Response.json({ bots: [bot] })
    if (path.endsWith("/slack") && init?.method === "POST") {
      posts.push(JSON.parse(String(init.body)))
      status = { ...status, name: "Scout", workspace: "Acme", workspaceId: "T1" }
      return Response.json({ name: "Scout", appId: "A1" })
    }
    if (path.endsWith("/slack")) return Response.json(status)
    if (path.includes("/slack/choices")) return Response.json([{ id: "C1", name: "support", joined: true }, { id: "C2", name: "design", joined: false }])
    if (path.endsWith("/slack/channels")) { posts.push(JSON.parse(String(init!.body))); return Response.json({ ok: true }) }
    return Response.json({ outcomes: [] })
  })
  const { window, container, render } = await sessionView(t)
  await render(false, chat("sam"))
  assert.doesNotMatch(container.textContent, /Slack/, "only the owner can add it")
  await render(false, chat("alex"))
  await clickButton(container, "Add to Slack")
  assert.deepEqual(posts, [{ sessionId: "alex", action: "install" }])
  const dialog = window.document.querySelector('[role="dialog"]')!
  assert.match(dialog.textContent!, /In Slack.*Tag @Scout in a channel to add it there.*#support/)
  assert.doesNotMatch(dialog.textContent!, /#design/)
  await clickButton(dialog, "Add a channel")
  await clickButton(dialog, "#design")
  assert.deepEqual(posts[1], { channel: "C2" })
  assert.match(dialog.textContent!, /#support#design/)
  assert.ok([...container.querySelectorAll("button")].some(button => button.textContent === "In Slack"))
})

test("a refused Slack approval opens beside the bot with the reason", async t => {
  const { bot, chat } = botChat()
  t.mock.method(globalThis, "fetch", async (path: string) => {
    if (path === "/api/sharing-groups") return Response.json(sharingGroups)
    if (path === "/api/bots") return Response.json({ bots: [bot] })
    if (path.endsWith("/slack")) return Response.json({ available: true, linked: true, authorized: false, name: null, redirectUrl: "https://moyai.example/callback" })
    return Response.json({ outcomes: [] })
  })
  const { container, render } = await sessionView(t, "/sessions/alex?bot_slack_error=Approval+pending")
  await render(false, chat(bot.ownerId))
  const dialog = document.querySelector('[role="dialog"]')
  assert.match(dialog?.textContent ?? "", /Approval pending.*Try again.*Slack rejected the redirect URL/)
  assert.notEqual(document.activeElement, container.querySelector("textarea"))
})

test("Bots opens the last bot, and with none yet a ready-made one starts with its first message", async t => {
  const { bot } = botChat()
  let bots: object[] = [bot, { ...bot, id: "second", name: "Second" }, { ...bot, id: "theirs", ownerId: "sam", name: "Theirs" }]
  const created: Record<string, unknown>[] = []
  t.mock.method(globalThis, "fetch", async (path: string, init?: RequestInit) => {
    if (path === "/api/sharing-groups") return Response.json(sharingGroups)
    if (path === "/api/bots" && init?.method === "POST") {
      created.push(JSON.parse(String(init.body)))
      bots = [{ ...bot, id: "made", ...created[0] }]
      return Response.json({ bot: bots[0] })
    }
    if (path === "/api/integrations/mcps") return Response.json({ mcps: [] })
    const chat = /^\/api\/bots\/(\w+)\/chat$/.exec(path)
    if (chat) return Response.json({ session: { id: `chat-${chat[1]}` } })
    return Response.json({ bots })
  })
  const { window, container, renderBots } = await sessionView(t)
  const opened: unknown[] = []
  const onOpenSession = (id: string, options?: object) => { opened.push([id, options]) }
  window.localStorage.setItem("moyai.last-bot", "second")
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: window.localStorage })
  t.after(() => { Reflect.deleteProperty(globalThis, "localStorage") })
  await renderBots({ onOpenSession })
  assert.deepEqual(opened, [["chat-second", { replace: true }]])

  opened.length = 0
  bots = []
  await act(async () => { window.dispatchEvent(new window.Event("moyai:bots-updated")) })
  assert.match(container.textContent, /What should your first bot do\?/)
  assert.doesNotMatch(container.textContent, /Archived/, "nothing archived, nothing to show")
  await act(async () => [...container.querySelectorAll("button")].find(button => button.textContent.startsWith("Support Bot"))!.click())
  const form = document.querySelector<HTMLFormElement>("#new-bot")!
  assert.equal(form.querySelector("input")!.value, "Support Bot")
  assert.doesNotMatch(form.textContent!, /Description|Instructions|template/i)
  await act(async () => { form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })) })
  assert.deepEqual(created.map(({ name, visibility, incognito, description, mcpAccess }) => [name, visibility, incognito, description, mcpAccess]), [["Support Bot", "private", false, undefined, []]])
  assert.equal(opened.length, 1)
  assert.match(JSON.stringify(opened[0]), /chat-made.*Answer support questions in Slack/)
})

test("Bots opens a chat the session list holds at once, before the bot list arrives and without asking for the chat", async t => {
  const { bot, chat } = botChat()
  const second = { ...bot, id: "second", name: "Second" }
  const requests: string[] = []
  let arrive!: () => void
  const arrived = new Promise<void>(resolve => { arrive = resolve })
  let refuse = false
  t.mock.method(globalThis, "fetch", async (path: string, init?: RequestInit) => {
    requests.push(`${init?.method ?? "GET"} ${path}`)
    const asked = /^\/api\/bots\/(\w+)\/chat$/.exec(path)
    if (asked) return refuse ? Response.json({ error: "Try again later" }, { status: 503 }) : Response.json({ session: { id: `made-${asked[1]}` } })
    await arrived
    return Response.json({ bots: [bot, second] })
  })
  const { window, container, renderBots, renderBotSidebar } = await sessionView(t)
  window.localStorage.setItem("moyai.last-bot", "second")
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: window.localStorage })
  t.after(() => { Reflect.deleteProperty(globalThis, "localStorage") })
  const opened: unknown[] = []
  const onOpenSession = (id: string, options?: object) => { opened.push([id, options]) }
  const sessions = [{ ...chat("alex"), id: "first-chat" }, { ...chat("alex"), id: "second-chat", botId: "second", title: "Second" }]
  await renderBots({ sessions, onOpenSession })
  assert.deepEqual(opened, [["second-chat", { replace: true }]], "opened while the bot list is still on its way")
  arrive()
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  assert.deepEqual(requests, ["GET /api/bots"])
  assert.equal(opened.length, 1, "the list arriving does not open it again")

  // Coming back to Bots has the list from the last visit, and chooses from it as before.
  window.localStorage.removeItem("moyai.last-bot")
  await renderBotSidebar({ sessions })
  opened.length = 0
  await renderBots({ sessions, onOpenSession })
  assert.deepEqual(opened, [["first-chat", { replace: true }]])
  assert.deepEqual(requests, ["GET /api/bots"], "read moments ago, so not read again")

  // A chat the list does not hold is still asked for.
  await renderBotSidebar({ sessions })
  opened.length = 0
  await renderBots({ sessions: [sessions[1]], onOpenSession })
  assert.deepEqual(opened, [["made-scout", { replace: true }]])
  assert.deepEqual(requests.slice(1), ["POST /api/bots/scout/chat"])

  // A chat that could not be opened is tried again on Retry, though the list it reads again is the same one.
  await renderBotSidebar({ sessions })
  opened.length = 0
  refuse = true
  await renderBots({ sessions: [], onOpenSession })
  assert.match(container.textContent, /Try again later.*Retry/)
  assert.deepEqual(opened, [])
  refuse = false
  await clickButton(container, "Retry")
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  assert.deepEqual(opened, [["made-scout", { replace: true }]])
})

test("the left bar opens a listed chat without a request, and one list serves the chat, its outcome and the left bar", async t => {
  const { bot, chat } = botChat()
  const requests: string[] = []
  t.mock.method(globalThis, "fetch", async (path: string, init?: RequestInit) => {
    requests.push(`${init?.method ?? "GET"} ${path}`)
    if (path === "/api/sharing-groups") return Response.json(sharingGroups)
    if (path === "/api/bots") return Response.json({ bots: [bot] })
    if (path.endsWith("/chat")) return Response.json({ session: { id: "made" } })
    if (path.endsWith("/slack")) return Response.json({ available: false })
    return Response.json({ outcomes: [] })
  })
  const { container, render, renderBotSidebar } = await sessionView(t)
  const opened: string[] = []
  await renderBotSidebar({ sessions: [chat("alex")], onOpenSession: id => opened.push(id) })
  await clickButton(container, "Scout")
  assert.deepEqual(opened, ["alex"])
  assert.deepEqual(requests, ["GET /api/bots"])

  await render(false, chat("alex"))
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  assert.deepEqual(requests.filter(request => request === "GET /api/bots" || request === "GET /api/outcomes"), ["GET /api/bots", "GET /api/outcomes"])
  assert.deepEqual(requests.filter(request => request.startsWith("POST")), [], "its title is its bot's name, so there is nothing to ask for")
})

test("a chat opened without asking for it asks once when its bot was renamed, and never for a title edited by hand", async t => {
  const { bot, chat } = botChat()
  const requests: string[] = []
  t.mock.method(globalThis, "fetch", async (path: string, init?: RequestInit) => {
    if (init?.method) requests.push(`${init.method} ${path}`)
    if (path === "/api/bots") return Response.json({ bots: [bot] })
    if (path.endsWith("/chat")) return Response.json({ session: chat("alex") })
    return Response.json({ outcomes: [], available: false })
  })
  const { render } = await sessionView(t)
  const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  await render(false, { ...chat("alex"), title: "An older name", titleEdited: true })
  await settle()
  assert.deepEqual(requests, [])
  await render(false, { ...chat("sam"), title: "An older name", sharedBy: "alex" })
  await settle()
  assert.deepEqual(requests, [], "someone else's chat is not this person's to rename")
  await render(false, { ...chat("alex"), title: "An older name" })
  await settle()
  await render(false, { ...chat("alex"), title: "An older name", status: "running" })
  await settle()
  assert.deepEqual(requests, ["POST /api/bots/scout/chat"])
})

test("Bots stops opening a bot once its old chat has itself read a list that has it archived or gone", async t => {
  const { bot, chat } = botChat()
  let bots: object[] = [{ ...bot, enabled: false }]
  let reads = 0
  let failing = false
  let held: Promise<void> | undefined
  // Answers for the coming reads, ahead of `bots`.
  const queued: object[][] = []
  t.mock.method(globalThis, "fetch", async (path: string) => {
    if (path !== "/api/bots") return Response.json({ outcomes: [], available: false })
    reads++
    const answer = failing ? Response.json({ error: "List unavailable" }, { status: 500 }) : Response.json({ bots: queued.shift() ?? bots })
    await held
    return answer
  })
  const { window, container, render, renderBotSidebar } = await sessionView(t)
  const stored = () => window.localStorage.getItem("moyai.last-bot")
  const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  window.localStorage.setItem("moyai.last-bot", "scout")
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: window.localStorage })
  t.after(() => { Reflect.deleteProperty(globalThis, "localStorage") })
  await render(false, chat("alex"))
  assert.equal(stored(), null)

  bots = [bot]
  await act(async () => { window.dispatchEvent(new window.Event("moyai:bots-updated")) })
  assert.equal(stored(), "scout", "a restored bot is where Bots opens again")
  bots = []
  await act(async () => { window.dispatchEvent(new window.Event("moyai:bots-updated")) })
  await settle()
  assert.equal(stored(), null)

  // A list read before the chat opened may be older than its bot: here the bot comes back moments after the left bar's read.
  await renderBotSidebar()
  window.localStorage.setItem("moyai.last-bot", "scout")
  bots = [bot]
  reads = 0
  await render(false, chat("alex"))
  await settle()
  assert.equal(reads, 1, "read again before the chat calls its bot gone")
  assert.match(container.textContent, /What should Scout do\?/)
  assert.equal(stored(), "scout")

  // A read that fails says nothing about the bot.
  await renderBotSidebar()
  bots = []
  await act(async () => { window.dispatchEvent(new window.Event("moyai:bots-updated")) })
  window.localStorage.setItem("moyai.last-bot", "scout")
  failing = true
  reads = 0
  await render(false, { ...chat("alex"), id: "later" })
  await settle()
  assert.equal(reads, 1)
  assert.equal(stored(), "scout")
  failing = false

  // Nor does a read that was already on its way when the chat opened: it left before the bot came back.
  await renderBotSidebar()
  let arrive!: () => void
  held = new Promise(resolve => { arrive = resolve })
  await act(async () => { window.dispatchEvent(new window.Event("moyai:bots-updated")) })
  bots = [bot]
  reads = 0
  await render(false, { ...chat("alex"), id: "latest" })
  held = undefined
  arrive()
  await settle()
  assert.match(container.textContent, /What should Scout do\?/)
  assert.equal(stored(), "scout")

  // Having read the list itself earlier, for the bot's settings, does not make a later list the chat's own.
  await clickButton(container, "Settings")
  await settle()
  queued.push([])
  reads = 0
  await act(async () => { window.dispatchEvent(new window.Event("moyai:bots-updated")) })
  await settle()
  assert.equal(reads, 2, "the list that left the bot out, then the chat's own")
  assert.equal(stored(), "scout")
})

test("an outcome's page shows what was last read while it reads again, but never a deleted outcome", async t => {
  const { bot, chat } = botChat()
  let held: Promise<void> | undefined
  let listHeld: Promise<void> | undefined
  let reads = 0
  let deleted = false
  t.mock.method(globalThis, "fetch", async (path: string, init?: RequestInit) => {
    if (init?.method === "DELETE") { deleted = true; return Response.json({ ok: true }) }
    if (path === "/api/bots") return Response.json({ bots: [bot] })
    if (path === "/api/outcomes") {
      // The answer is the list as it was when the read left.
      const outcomes = deleted ? [] : [{ ...outcomeOf(bot), botName: bot.name, primary: null, lastPostAt: null }]
      await listHeld
      return Response.json({ outcomes })
    }
    if (path !== "/api/outcomes/goal") return Response.json({ available: false, automations: [] })
    reads++
    await held
    return deleted ? Response.json({ error: "Outcome not found" }, { status: 404 })
      : Response.json({ outcome: outcomeOf(bot), botName: bot.name, sessions: [], nextRunAt: null, feed: [], data: { dashboards: [], metrics: [] } })
  })
  const { container, render, renderOutcomePage } = await sessionView(t)
  const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  const offered = () => [...container.querySelectorAll("button")].some(item => item.textContent === "Outcome")
  await renderOutcomePage("goal")
  assert.match(container.textContent, /Support questions answered per day/)
  await renderOutcomePage()
  assert.equal(container.textContent, "")
  let arrive!: () => void
  held = new Promise(resolve => { arrive = resolve })
  await renderOutcomePage("goal")
  assert.match(container.textContent, /Support questions answered per day/)
  assert.doesNotMatch(container.textContent, /Loading outcome/)
  assert.equal(reads, 2)
  held = undefined
  arrive()
  await settle()

  // The bot's chat offers the outcome, and a turn ending sends a read of the list that is slow to answer.
  await render(false, { ...chat("alex"), status: "running" })
  await settle()
  assert.equal(offered(), true)
  let listArrives!: () => void
  listHeld = new Promise(resolve => { listArrives = resolve })
  await render(false, chat("alex"))

  await renderOutcomePage("goal")
  await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Delete outcome"]')!.click())
  await clickButton(document.querySelector('[role="dialog"]')!, "Delete outcome")
  assert.equal(deleted, true)
  await renderOutcomePage()
  // The browser's Back button returns to the page of the outcome that is gone.
  await renderOutcomePage("goal")
  await settle()
  assert.doesNotMatch(container.textContent, /Support questions answered per day/)
  assert.match(container.textContent, /Outcome not found/)

  // The slow read answers now with the list from before the delete. The chat does not offer the outcome again,
  // even before its own next read of the list has answered.
  listHeld = undefined
  listArrives()
  await settle()
  listHeld = new Promise(() => {})
  await render(false, chat("alex"))
  await settle()
  assert.equal(offered(), false)
})

test("a new bot shared with specific people adds each one, and trying again doesn't make a second bot", async t => {
  const { bot } = botChat()
  const calls: string[] = []
  const removed: string[] = []
  let refuse = true
  let saved = bot
  t.mock.method(globalThis, "fetch", async (path: string, init?: RequestInit) => {
    if (path === "/api/sharing-groups") return Response.json(sharingGroups)
    if (init?.method) calls.push(`${init.method} ${path} ${JSON.parse(String(init.body ?? "{}")).chatAccess?.addEmail ?? ""}`.trim())
    if (path === "/api/bots" && init?.method === "POST") return Response.json({ bot: saved })
    if (path === "/api/bots/scout" && init?.method === "PATCH") {
      const { chatAccess } = JSON.parse(String(init.body))
      if (chatAccess && refuse) { refuse = false; return Response.json({ error: "Try later" }, { status: 400 }) }
      if (chatAccess?.removeUserId) { removed.push(chatAccess.removeUserId); saved = { ...saved, chatGuests: [] } }
      else if (chatAccess) saved = { ...saved, chatGuests: [{ userId: "ana", email: chatAccess.addEmail }] }
      return Response.json({ bot: saved })
    }
    if (path === "/api/integrations/mcps") return Response.json({ mcps: [] })
    if (path.startsWith("/api/people")) return Response.json({ people: [{ name: "Ana Ruiz", email: "ana@example.test" }] })
    if (path.endsWith("/chat")) return Response.json({ session: { id: "chat" } })
    return Response.json({ bots: [] })
  })
  const { window, container, renderBots } = await sessionView(t)
  await renderBots()
  await act(async () => [...container.querySelectorAll("button")].find(button => button.textContent.startsWith("Test Bot"))!.click())
  const form = document.querySelector<HTMLFormElement>("#new-bot")!
  await chooseAccess("Specific people")
  const search = form.querySelector<HTMLInputElement>('[aria-label="Add people"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(search, "ana")
    search.dispatchEvent(new window.Event("input", { bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 200))
  })
  await act(async () => form.querySelector<HTMLButtonElement>(".bot-people-found button")!.click())
  const send = () => act(async () => { form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })) })
  await send()
  assert.match(form.textContent!, /Try later/)
  // Someone saved by the first try but taken off the list since must not keep access.
  saved = { ...saved, chatGuests: [{ userId: "sam", email: "sam@example.test" }] }
  await send()
  assert.equal(calls.filter(call => call === "POST /api/bots").length, 1)
  assert.equal(calls.filter(call => call.endsWith("ana@example.test")).length, 2)
  assert.deepEqual(removed, ["sam"])
  assert.equal(document.querySelector("#new-bot"), null)
})

test("the left bar puts bots on top, says which one needs you, and shows Archived only when there is one", async t => {
  const { bot, chat } = botChat()
  let bots: object[] = [bot, { ...bot, id: "shared", ownerId: "sam", name: "Shared reviewer", visibility: "organization" }]
  const requests: string[] = []
  t.mock.method(globalThis, "fetch", async (path: string, init?: RequestInit) => {
    if (path === "/api/sharing-groups") return Response.json(sharingGroups)
    if (init?.method) requests.push(`${init.method} ${path}`)
    if (init?.method === "PATCH") { bots = bots.map(item => ({ ...item, enabled: true })); return Response.json({ bot: bots[0] }) }
    return Response.json({ bots })
  })
  const { window, container, renderBotSidebar } = await sessionView(t)
  const sessions = [{ ...chat("alex"), needsYou: "Pick a region" }]
  await renderBotSidebar({ sessions, children: React.createElement("p", null, "Its sessions") })
  assert.match(container.textContent, /^BotsScoutNeeds youShared with meShared reviewerSessions from ScoutIts sessions$/)
  assert.equal(container.querySelector('[aria-current="page"]')?.textContent, "ScoutNeeds you")

  bots = [bot, { ...bot, id: "old", name: "Old bot", enabled: false }]
  await act(async () => { window.dispatchEvent(new window.Event("moyai:bots-updated")) })
  const archived = container.querySelector(".bot-archived")!
  assert.match(archived.textContent!, /^ArchivedOld botRestore$/)
  assert.equal(archived.querySelector("button")!.disabled, true, "never chatted with, so nothing to open")
  await act(async () => archived.querySelector<HTMLButtonElement>('[aria-label="Restore Old bot"]')!.click())
  assert.deepEqual(requests, ["PATCH /api/bots/old"])
  assert.equal(container.querySelector(".bot-archived"), null)
})

test("a bot's menu renames, pauses and archives it, and a shared bot offers no owner actions", async t => {
  const { bot } = botChat()
  let bots: Array<typeof bot> = [bot, { ...bot, id: "shared", ownerId: "sam", name: "Shared reviewer", visibility: "organization" },
    { ...bot, id: "open", ownerId: "sam", name: "Open reviewer", visibility: "public" }]
  const patches: object[] = []
  let failing = false
  t.mock.method(globalThis, "fetch", async (path: string, init?: RequestInit) => {
    if (path === "/api/sharing-groups") return Response.json(sharingGroups)
    if (init?.method !== "PATCH") return Response.json({ bots })
    if (failing) return Response.json({ error: "Could not save." }, { status: 500 })
    const { expectedUpdatedAt: _, ...change } = JSON.parse(String(init.body))
    patches.push(change)
    bots = bots.map(item => path.endsWith(`/${item.id}`) ? { ...item, ...change } : item)
    return Response.json({ bot: bots[0] })
  })
  const { window, container, renderBotSidebar } = await sessionView(t)
  await renderBotSidebar()
  const open = async (name: string) => {
    const trigger = container.querySelector<HTMLButtonElement>(`[aria-label="Actions for ${name}"]`)!
    await act(async () => { trigger.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })) })
    return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
  }
  // A closed menu returns focus on a timer, which would close a menu opened before it fires.
  const closed = async () => {
    for (let n = 0; n < 200 && document.activeElement === document.body; n++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)) })
    assert.notEqual(document.activeElement, document.body)
  }
  const choose = async (name: string, label: string) => {
    const item = (await open(name)).find(item => item.textContent === label)
    assert.ok(item, label)
    await act(async () => item.click())
    await closed()
  }
  const labels = async (name: string) => {
    const found = (await open(name)).map(item => item.textContent)
    await act(async () => { document.querySelector('[role="menu"]')!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })) })
    await closed()
    return found
  }
  assert.deepEqual(await labels("Scout"), ["Rename", "Change avatar", "Edit job", "Share", "Pause scheduled runs", "Archive"])
  assert.deepEqual(await labels("Shared reviewer"), ["About this bot"])
  assert.deepEqual(await labels("Open reviewer"), ["Rename", "Change avatar", "Edit job", "Pause scheduled runs"])

  await choose("Scout", "Pause scheduled runs")
  assert.match(container.textContent, /ScoutSchedule paused/)
  await choose("Scout", "Resume scheduled runs")
  assert.doesNotMatch(container.textContent, /Schedule paused/)

  await choose("Scout", "Rename")
  const input = container.querySelector<HTMLInputElement>('[aria-label="Bot name"]')!
  await act(async () => { input.value = "Ranger"; input.focus(); input.blur() })
  assert.match(container.textContent, /Ranger/)

  failing = true
  await choose("Ranger", "Pause scheduled runs")
  assert.match(container.textContent, /Could not save/)
  failing = false

  await choose("Ranger", "Archive")
  await clickButton(document.querySelector('[role="dialog"]')!, "Archive bot")
  assert.match(container.querySelector(".bot-archived")!.textContent!, /Ranger/)
  assert.deepEqual(patches, [{ schedulePaused: true }, { schedulePaused: false }, { name: "Ranger" }, { enabled: false }])
})

test("a job edited from the bot's menu shows what the bot wrote since before replacing it", async t => {
  const { bot: original } = botChat()
  let bot: typeof original = { ...original, systemPrompt: "Old job", updatedAt: "1" }
  t.mock.method(globalThis, "fetch", async (_path: string, init?: RequestInit) => {
    if (init?.method !== "PATCH") return Response.json({ bots: [bot] })
    const { expectedUpdatedAt, ...body } = JSON.parse(String(init.body))
    if (expectedUpdatedAt !== bot.updatedAt) return Response.json({ error: "This bot changed while you were editing." }, { status: 409 })
    bot = { ...bot, ...body, updatedAt: `${Number(bot.updatedAt) + 1}` }
    return Response.json({ bot })
  })
  const { window, container, renderBotSidebar } = await sessionView(t)
  await renderBotSidebar()
  await act(async () => { container.querySelector('[aria-label="Actions for Scout"]')!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })) })
  await act(async () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent === "Edit job")!.click())
  const dialog = document.querySelector('[role="dialog"]')!
  const areas = () => [...dialog.querySelectorAll("textarea")].map(area => area.value)
  await act(async () => {
    const area = dialog.querySelector("textarea")!
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(area, "My job")
    area.dispatchEvent(new window.Event("input", { bubbles: true }))
  })
  bot = { ...bot, systemPrompt: "The bot's job", updatedAt: "2" }
  await clickButton(dialog, "Save")
  assert.equal(bot.systemPrompt, "The bot's job")
  assert.deepEqual(areas(), ["My job", "The bot's job"])
  await clickButton(dialog, "Save")
  assert.equal(bot.systemPrompt, "My job")
  assert.equal(document.querySelector('[role="dialog"]'), null)
})

test("an unread Slack list never counts as empty, so access can't look more private than it is", async t => {
  const { bot: original, chat } = botChat()
  const bot = { ...original, visibility: "organization" as const }
  const patches: unknown[] = []
  let slackUp = false
  t.mock.method(globalThis, "fetch", async (path: string, init?: RequestInit) => {
    if (path === "/api/sharing-groups") return Response.json(sharingGroups)
    if (path === "/api/bots") return Response.json({ bots: [bot] })
    if (path.includes("/slack") && init?.method === "PATCH") { patches.push("slack"); return Response.json(JSON.parse(String(init.body))) }
    if (path.includes("/slack")) return slackUp ? Response.json({ available: true, linked: true, name: "Scout", access: { revision: null, audience: "shared", members: ["U3"], allowedChannels: [] } })
      : Response.json({ error: "Slack is down" }, { status: 500 })
    if (init?.method === "PATCH") { patches.push(JSON.parse(String(init.body)).visibility); return Response.json({ bot: { ...bot, visibility: "private" } }) }
    return Response.json({ outcomes: [] })
  })
  const { container, render } = await sessionView(t)
  await render(false, chat("alex"))
  await clickButton(container, "Settings")
  const dialog = () => document.querySelector('[role="dialog"]')!
  const wait = async (done: () => boolean) => { for (let n = 0; n < 300 && !done(); n++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) }); assert.ok(done(), dialog().textContent!) }
  await chooseAccess("Only me")
  await wait(() => /nothing changed/.test(dialog().textContent!))
  assert.deepEqual(patches, [])
  slackUp = true
  await chooseAccess("Only me")
  if (/you added will lose access/.test(dialog().textContent!)) await clickButton(dialog(), "Change access")
  await wait(() => patches.length === 2)
  assert.deepEqual(patches, ["slack", "private"], "Slack first, then Moyai")
})

test("saving another setting never lets an old draft undo what the bot just wrote", async t => {
  const { bot: original, chat } = botChat()
  let bot: typeof original = { ...original, systemPrompt: "Old job", updatedAt: "1" }
  const saved: string[] = []
  t.mock.method(globalThis, "fetch", async (path: string, init?: RequestInit) => {
    if (path === "/api/sharing-groups") return Response.json(sharingGroups)
    if (path === "/api/bots") return Response.json({ bots: [bot] })
    if (path === "/api/bots/scout" && init?.method === "PATCH") {
      const { expectedUpdatedAt, ...body } = JSON.parse(String(init.body))
      if (expectedUpdatedAt !== bot.updatedAt) return Response.json({ error: "This bot changed while you were editing." }, { status: 409 })
      if (body.systemPrompt !== undefined) saved.push(body.systemPrompt)
      bot = { ...bot, ...body, updatedAt: `${Number(bot.updatedAt) + 1}` }
      return Response.json({ bot })
    }
    return Response.json({ outcomes: [], available: false })
  })
  const { window, container, render } = await sessionView(t)
  await render(false, chat("alex"))
  await clickButton(container, "Settings")
  const dialog = document.querySelector('[role="dialog"]')!
  const name = dialog.querySelector<HTMLInputElement>("input")!
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(name, "Scout two")
    name.dispatchEvent(new window.Event("input", { bubbles: true }))
  })
  // The bot rewrites its job, and the page reads it as the turn ends.
  bot = { ...bot, systemPrompt: "New job", updatedAt: "2" }
  await render(false, { ...chat("alex"), status: "running" })
  await render(false, chat("alex"))
  await chooseAccess("Acme")
  assert.equal(bot.visibility, "groups")
  await clickButton(dialog, "Save")
  assert.deepEqual(saved, [], "the draft still holds the old job")
  assert.match(dialog.textContent!, /Latest saved version.*New job/)
})

test("local model choices follow the harness in personal defaults and presets", async t => {
  const { container, renderPersonalDefault, renderProfiles } = await sessionView(t)
  const saved: unknown[] = []
  t.mock.method(globalThis, "fetch", async (path: string, init?: RequestInit) => {
    if (path === "/api/sharing-groups") return Response.json(sharingGroups)
    if (path.includes("/models/efforts")) return Response.json({ efforts: [] })
    const choice = init?.body ? JSON.parse(String(init.body)).choice : undefined
    if (choice) saved.push(choice)
    return Response.json({ sessionPreference: choice })
  })
  const models = [
    { id: "native-default", provider: "local", harnessIds: ["claude-code"] },
    { id: "openai/gpt-5.4", provider: "openai", harnessIds: ["codex"] },
  ]
  const harnesses = [computerHarness("claude-code"), computerHarness("codex")]
  await renderPersonalDefault({ account: signedIn, defaultLoading: false, onAccountChange: () => {}, models, harnesses,
    defaults: { harnessId: "claude-code", modelId: "native-default" } })
  assert.deepEqual(pickerValues(container), ["claude-code", "Agent’s configured model"])
  await clickButton(container, "Agent’s configured model")
  assert.deepEqual([...document.querySelectorAll('[role="option"]')].map(option => option.textContent), ["Agent’s configured model"])
  await act(async () => document.querySelector<HTMLButtonElement>('[role="option"]')!.click())
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
  await clickButton(container, "claude-code")
  await clickButton(document.body, "codex")
  assert.deepEqual(saved.at(-1), { kind: "pair", harnessId: "codex", modelId: "openai/gpt-5.4" })

  await renderProfiles({ profiles: { local: { harnessId: "claude-code", modelId: "native-default" } }, models, harnesses })
  await clickButton(container, "Edit")
  await clickButton(document.body, "claude-code")
  await clickButton(document.body, "codex")
  assert.ok(document.querySelector('[aria-label="Model, openai/gpt-5.4"]'))
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
  await clickButton(document.body, "openai/gpt-5.4")
  assert.deepEqual([...document.querySelectorAll('[role="option"]')].map(option => option.textContent), ["openai/gpt-5.4"])
})

test("Home invites someone who has never talked to Moyai to start a call", async t => {
  const { container, render } = await sessionView(t)
  const start = t.mock.fn()
  const talk = { on: false, phase: "off", start, end() {}, mute() {} } as unknown as NonNullable<React.ComponentProps<typeof import("../src/components/SessionView").SessionView>["talk"]>
  const speech = { talk: true, dictation: true, talkUsed: false }
  const invited = () => container.querySelectorAll(".home .talk-invite").length
  await render(false, null, [], undefined, [], { talk, speech })
  assert.equal(invited(), 1)
  await act(async () => container.querySelector<HTMLButtonElement>(".talk-invite-start")!.click())
  assert.equal(start.mock.callCount(), 1)

  // Not before the server has answered, not once they have talked, and not in an incognito chat.
  await render(false, null, [], undefined, [], { talk, speech: {} })
  assert.equal(invited(), 0)
  await render(false, null, [], undefined, [], { talk, speech: { ...speech, talkUsed: true } })
  assert.equal(invited(), 0)
  await render(false, null, [], undefined, [], { talk, speech, incognito: "personalized", onChangeIncognito: () => {} })
  assert.equal(invited(), 0)
  await render(false, null, [], undefined, [], { talk, speech })
  assert.equal(invited(), 1)
})

test("nobody is invited to talk where a call cannot be started, or inside a session", async t => {
  const { container, render } = await sessionView(t)
  const talk = { on: false, phase: "off", start() {}, end() {}, mute() {} } as unknown as NonNullable<React.ComponentProps<typeof import("../src/components/SessionView").SessionView>["talk"]>
  const speech = { talk: true, dictation: true, talkUsed: false }
  await render(false, null, [], undefined, [], { speech })
  assert.ok(container.querySelector(".home"))
  assert.equal(container.querySelector(".talk-invite"), null)

  const session = SessionSchema.parse({
    id: "spoken", userId: "alex", title: "Spoken", harnessId: "claude-code", modelId: "test-model", blueprintId: "portable-default",
    status: "idle", sandboxId: "sandbox", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", lastActiveAt: "2026-01-01T00:00:00.000Z",
  })
  await render(false, session, [], undefined, [session], { talk, speech })
  assert.equal(container.querySelector(".home"), null)
  // The session still has its own button to talk with.
  assert.ok(container.querySelector(".talk-button"))
  assert.equal(container.querySelector(".talk-invite"), null)
})

test("Home marks a call in progress itself, so hiding what is under the orb costs other pages nothing", async t => {
  const { container, render } = await sessionView(t)
  const talk = { on: true, phase: "listening", mic: true, muted: false, working: false, caption: "", error: undefined,
    orb: { current: null }, start() {}, end() {}, mute() {} } as unknown as React.ComponentProps<typeof import("../src/components/SessionView").SessionView>["talk"]
  await render(false, null, [], undefined, [], { talk })
  assert.ok(container.querySelector(".home-content[data-talking] > .talk-stage"))
  const css = readFileSync(new URL("../src/components/talk.css", import.meta.url), "utf8")
  // The rule that hides the rest keys on that mark, however it is laid out in the file.
  const hiding = [...css.replace(/\/\*[^]*?\*\/|\s+/g, "").matchAll(/([^{}]+)\{([^}]*)\}/g)].filter(rule => rule[2].split(";").includes("display:none"))
  assert.ok(hiding.some(rule => /^\.home-content\[data-talking\]>:not\(([^)]+)\)$/.test(rule[1])
    && rule[1].match(/\(([^)]+)\)/)![1].split(",").sort().join() === ".home-prompt,.talk-stage"))
  await render(false, null, [], undefined, [], { talk: { ...talk!, on: false, phase: "off" } as typeof talk })
  assert.ok(container.querySelector(".home-content:not([data-talking])"))
  assert.equal(container.querySelector(".talk-stage"), null)
})

test("a session marks a call in progress itself, so looking for an approval costs a keystroke nothing", async t => {
  const { container, render } = await sessionView(t)
  const talk = { on: true, phase: "listening", mic: true, muted: false, working: false, caption: "", error: undefined,
    orb: { current: null }, start() {}, end() {}, mute() {} } as unknown as React.ComponentProps<typeof import("../src/components/SessionView").SessionView>["talk"]
  const session = SessionSchema.parse({
    id: "spoken", userId: "alex", title: "Spoken", harnessId: "claude-code", modelId: "test-model", blueprintId: "portable-default",
    status: "idle", sandboxId: "sandbox", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", lastActiveAt: "2026-01-01T00:00:00.000Z",
  })
  await render(false, session, [], undefined, [session], { talk })
  // The mark is there exactly when the orb is, which is what the rules used to search the chat for.
  assert.ok(container.querySelector(".chat[data-talking] > .composer-wrap > .talk-stage"))
  const css = readFileSync(new URL("../src/components/talk.css", import.meta.url), "utf8").replace(/\/\*[^]*?\*\//g, "")
  // Every rule that looks through the chat for an approval asks for the mark first, so without a call it is never tried.
  const searching = [...css.matchAll(/([^{};]+)\{/g)].map(rule => rule[1].trim()).filter(selector => /\.chat[^\s>]*:has\(/.test(selector))
  assert.ok(searching.length >= 5)
  for (const selector of searching) assert.match(selector, /^\.chat\[data-talking\]:not\(:has\(/, selector)
  await render(false, session, [], undefined, [session], { talk: { ...talk!, on: false, phase: "off" } as typeof talk })
  assert.ok(container.querySelector(".chat:not([data-talking])"))
  assert.equal(container.querySelector(".chat .talk-stage"), null)
})

/** Types @ti into a composer whose editor then arrives, and waits for the directory to answer. */
async function askingForTin(t: TestContext, props: Record<string, unknown>) {
  const v = await mentionScenario(t)
  await editorFocusRequests(t)
  const asked: string[] = []
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    const url = new URL(String(input instanceof Request ? input.url : input), "http://localhost")
    if (url.pathname === "/api/people") {
      asked.push(url.searchParams.get("q") ?? "")
      return Response.json({ people: [{ name: "Tin Nguyen", email: "tin@example.test" }] })
    }
    return Response.json({ mcps: [], bots: [], installed: false, available: false })
  })
  await v.render(false, v.a, [], undefined, [], { ...v.mentions, ...props })
  const plain = v.form().querySelector("textarea")!
  plain.focus()
  await v.type("@ti")
  plain.setSelectionRange(3, 3)
  const editor = (await v.editor())!
  await act(async () => {
    editor.dispatchEvent(new v.window.FocusEvent("focusin", { bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 250))
  })
  const tin = [...v.window.document.querySelectorAll<HTMLElement>('[role="option"]')].find(option => option.textContent?.includes("Tin Nguyen"))
  return { v, editor, asked, tin }
}

test("@ and a name offers teammates where people can be asked in, and a picked one is kept with the draft", async t => {
  const draft = new ComposerDraft()
  const { v, editor, asked, tin } = await askingForTin(t, { composerDraft: draft, onAskPeople: async () => {} })
  assert.deepEqual(asked, ["ti"])
  assert.ok(tin, "the teammate is offered")
  assert.match(tin.textContent!, /tin@example\.test/)
  await act(async () => tin.dispatchEvent(new v.window.MouseEvent("mousedown", { bubbles: true, cancelable: true })))
  await act(async () => tin.click())
  assert.equal(editor.querySelector(".inline-mention")?.textContent, "@Tin Nguyen")
  assert.deepEqual(draft.get().message.people, [{ name: "Tin Nguyen", email: "tin@example.test", start: 0 }])
  assert.deepEqual(draft.get().message.mentions, [])
})

test("where nobody can be asked in, @ offers no teammates and the directory is never read", async t => {
  const { editor, asked, tin } = await askingForTin(t, {})
  assert.ok(editor.getAttribute("aria-controls"), "the picker is open")
  assert.deepEqual(asked, [])
  assert.equal(tin, undefined)
})

test("without skills and connectors, @ still offers teammates and nothing else is read", async t => {
  const { v, editor, asked, tin } = await askingForTin(t, { mentionsEnabled: false, onAskPeople: async () => {} })
  assert.deepEqual(asked, ["ti"])
  assert.ok(tin, "the teammate is offered")
  assert.equal(v.window.document.querySelector('[role="listbox"]')?.getAttribute("aria-label"), "People")
  assert.equal(v.form().querySelector('button[aria-label="Skills"]'), null)
  assert.ok(v.form().querySelector('button[aria-label="People"]'))
  assert.ok(editor)
})

test("a notification opened on a phone closes the session details over the conversation", async t => {
  t.mock.method(globalThis, "fetch", async (path: string) =>
    Response.json(path.endsWith("/git") ? { repositories: [], truncated: false } : {}))
  const { container, render } = await sessionView(t, "/", true)
  const now = new Date().toISOString()
  const session = SessionSchema.parse({
    id: "phone-details", userId: "alex", title: "Publish", harnessId: "claude-code", modelId: "test-model",
    blueprintId: "chat", status: "idle", sandboxId: "sandbox-1", createdAt: now, updatedAt: now, lastActiveAt: now,
  })
  await render(false, session)
  const shade = () => container.querySelector(".details-shade")
  if (!shade()) await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Session details"]')!.click())
  assert.ok(shade(), "the details are open over the conversation")
  await render(false, session, [], undefined, [], { openOn: { seq: 2 } })
  assert.equal(shade(), null)
})

test("someone asked into a session sees its conversation, without the Slack mark or its owner's workspace", async t => {
  const v = await draftScenario(t)
  const shared = { ...v.a, sharedBy: "Tin Nguyen" }
  await v.render(false, shared)
  assert.ok(v.container.querySelector('.session-heading [aria-label="Slack"]'), "a session reached through Slack keeps its mark")
  // The workspace is up, and its card would read the checkout as the owner.
  await v.render(false, { ...shared, askedIn: true, sandboxId: "sandbox-1", status: "idle" })
  assert.equal(v.container.querySelector('.session-heading [aria-label="Slack"]'), null)
  assert.equal(v.container.querySelector(".session-details"), null)
  assert.match(v.container.querySelector(".session-heading")!.textContent!, /Tin Nguyen/)
  // What they write goes to the person who asked them, and the page says so.
  assert.equal(v.form().querySelector("textarea")?.placeholder, "Reply to Tin Nguyen…")
  assert.equal(v.form().querySelector("textarea")?.getAttribute("aria-label"), "Reply")
  assert.match(v.container.querySelector(".composer-wrap")!.textContent!, /Your reply goes to Tin Nguyen\. Moyai does not act on it\./)
})
