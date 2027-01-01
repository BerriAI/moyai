import assert from "node:assert/strict"
import { createRequire } from "node:module"
import test, { type TestContext } from "node:test"
import React, { act } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { createServer } from "./viteServer"
import { ConnectionOverview } from "../src/components/ConnectionOverview"

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string, options?: { url: string }) => { window: Window & typeof globalThis }
}

async function mountOnePassword(
  t: TestContext,
  initialVaults: string[],
  change: typeof import("../src/v2-api").api.changeOnePassword,
) {
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost/settings/connections" })
  const cleanup: (() => unknown | Promise<unknown>)[] = [() => window.close()]
  t.after(async () => {
    for (const close of cleanup.reverse()) await close()
  })

  const globals = {
    window, document: window.document, Event: window.Event, CustomEvent: window.CustomEvent,
    Element: window.Element, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement,
    Node: window.Node, NodeFilter: window.NodeFilter, MutationObserver: window.MutationObserver,
    FormData: window.FormData, getComputedStyle: window.getComputedStyle.bind(window),
    requestAnimationFrame: (callback: FrameRequestCallback) => window.setTimeout(() => callback(performance.now()), 0),
    cancelAnimationFrame: window.clearTimeout.bind(window), IS_REACT_ACT_ENVIRONMENT: true,
  }
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    cleanup.push(() => previous ? Object.defineProperty(globalThis, key, previous) : Reflect.deleteProperty(globalThis, key))
  }

  const server = await createServer({ configFile: "src/vite.config.ts", server: { middlewareMode: true, hmr: false }, appType: "custom" })
  cleanup.push(() => server.close())
  const { api } = await server.ssrLoadModule("/v2-api.ts") as typeof import("../src/v2-api")
  const load = t.mock.method(api, "onePassword", async () => ({ vaults: initialVaults }))
  const changeOnePassword = t.mock.method(api, "changeOnePassword", change)
  const { OnePasswordConnection } = await server.ssrLoadModule("/components/OnePasswordConnection.tsx") as typeof import("../src/components/OnePasswordConnection")
  const { createRoot } = await import("react-dom/client")
  const root = createRoot(window.document.querySelector("#root")!)
  cleanup.push(() => act(async () => {
    root.unmount()
    await new Promise(resolve => setTimeout(resolve, 0))
  }))
  await act(async () => root.render(React.createElement(OnePasswordConnection)))
  assert.equal(load.mock.callCount(), 1)

  const { document } = window
  function control(selector: string, label: string) {
    const element = [...document.querySelectorAll<HTMLElement>(selector)].find(item => item.textContent?.trim() === label)
    assert.ok(element, `Expected ${label} (${selector})`)
    return element
  }
  const click = (label: string) => act(async () => control("button", label).click())
  async function chooseManagementAction(label: string) {
    const trigger = control("button", "Manage connection")
    await act(async () => trigger.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })))
    assert.equal(trigger.getAttribute("aria-expanded"), "true")
    const items = [...document.querySelectorAll('[role="menu"] [role="menuitem"]')]
    assert.deepEqual(items.map(item => item.textContent), ["Replace token", "Disconnect"])
    await act(async () => control('[role="menuitem"]', label).click())
  }
  function dialog(title: string) {
    const element = document.querySelector<HTMLElement>('[role="dialog"]')
    assert.ok(element)
    assert.equal(element.querySelector("h2")?.textContent, title)
    return element
  }
  function fillToken(text: string) {
    const input = document.querySelector<HTMLInputElement>('[role="dialog"] input[name="token"]')
    assert.ok(input)
    input.value = text
  }
  const vaults = () => [...document.querySelectorAll('[aria-label="Connected vaults"] li')].map(item => item.textContent)
  return { document, click, chooseManagementAction, dialog, fillToken, vaults, changeOnePassword }
}

test("1Password loads vaults and can replace and disconnect from Manage connection", async t => {
  const view = await mountOnePassword(t, ["Engineering", "Shared services"], async token => ({
    vaults: token === null ? [] : ["Release vault"],
  }))
  assert.deepEqual(view.vaults(), ["Engineering", "Shared services"])

  await view.chooseManagementAction("Replace token")
  view.dialog("Replace service account token")
  view.fillToken("  replacement fixture  ")
  await view.click("Replace token")
  assert.deepEqual(view.vaults(), ["Release vault"])
  assert.equal(view.document.querySelector('[role="dialog"]'), null)

  await view.chooseManagementAction("Disconnect")
  view.dialog("Disconnect 1Password?")
  await view.click("Disconnect")
  assert.deepEqual(view.vaults(), [])
  assert.equal(view.document.querySelector('[role="dialog"]'), null)
  assert.equal(view.document.querySelector('[role="status"]')?.textContent, "Not connected")
  assert.deepEqual(view.changeOnePassword.mock.calls.map(call => call.arguments), [["replacement fixture"], [null]])
})

test("1Password shows a connection error and connects successfully on retry", async t => {
  const view = await mountOnePassword(t, [], async token => {
    if (token === "invalid fixture") throw new Error("The service account could not be verified.")
    return { vaults: ["Workspace vault"] }
  })
  await view.click("Connect 1Password")
  view.dialog("Connect 1Password")
  view.fillToken("invalid fixture")
  await view.click("Connect vaults")
  assert.equal(view.dialog("Connect 1Password").querySelector('[role="alert"]')?.textContent, "The service account could not be verified.")
  assert.deepEqual(view.vaults(), [])

  view.fillToken("valid fixture")
  await view.click("Connect vaults")
  assert.deepEqual(view.vaults(), ["Workspace vault"])
  assert.equal(view.document.querySelector('[role="dialog"]'), null)
  assert.equal(view.document.querySelector('[role="status"]')?.textContent, "Connected")
  assert.deepEqual(view.changeOnePassword.mock.calls.map(call => call.arguments), [["invalid fixture"], ["valid fixture"]])
})

test("1Password can cancel Connect without changing the connection", async t => {
  const view = await mountOnePassword(t, [], async () => ({ vaults: [] }))
  await view.click("Connect 1Password")
  view.dialog("Connect 1Password")
  view.fillToken("unsaved fixture")
  await view.click("Cancel")
  assert.equal(view.document.querySelector('[role="dialog"]'), null)
  assert.equal(view.document.querySelector('[role="status"]')?.textContent, "Not connected")
  assert.equal(view.changeOnePassword.mock.callCount(), 0)
})

test("1Password can cancel Replace and Disconnect without changing the vaults", async t => {
  const view = await mountOnePassword(t, ["Engineering"], async () => ({ vaults: [] }))
  await view.chooseManagementAction("Replace token")
  view.dialog("Replace service account token")
  view.fillToken("unsaved fixture")
  await view.click("Cancel")
  assert.equal(view.document.querySelector('[role="dialog"]'), null)

  await view.chooseManagementAction("Disconnect")
  view.dialog("Disconnect 1Password?")
  await view.click("Cancel")
  assert.equal(view.document.querySelector('[role="dialog"]'), null)
  assert.deepEqual(view.vaults(), ["Engineering"])
  assert.equal(view.changeOnePassword.mock.callCount(), 0)
})

test("Connections groups providers and renders each connection status beside Configure", () => {
  const html = renderToStaticMarkup(React.createElement(ConnectionOverview, {
    statuses: { github: "connected", gitlab: "disconnected", slack: "loading", "microsoft-teams": "unavailable" },
    onSelect: () => {},
    TeamsIcon: () => React.createElement("svg"),
  }))
  const { window } = new JSDOM(html)
  try {
    for (const [group, rows] of [
      ["Git providers", [["GitHub", "Connected"], ["GitLab", "Not connected"]]],
      ["Communication", [["Slack", "Checking connection…"], ["Microsoft Teams", "Status unavailable"]]],
    ] as const) {
      const buttons = window.document.querySelectorAll(`section[aria-label="${group}"] button`)
      assert.equal(buttons.length, rows.length)
      rows.forEach(([provider, status], index) => {
        assert.equal(buttons[index].getAttribute("aria-label"), `Configure ${provider}`)
        assert.equal(buttons[index].querySelector(".management-status")?.textContent, status)
      })
    }
  } finally {
    window.close()
  }
})

test("Connections renders a monochrome Microsoft Teams mark beside the provider name", async t => {
  const server = await createServer({ configFile: "src/vite.config.ts", server: { middlewareMode: true }, appType: "custom" })
  t.after(() => server.close())
  const { TeamsLogo } = await server.ssrLoadModule("/components/TeamsSetup.tsx") as typeof import("../src/components/TeamsSetup")
  const html = renderToStaticMarkup(React.createElement(ConnectionOverview, {
    statuses: { github: "loading", gitlab: "loading", slack: "loading", "microsoft-teams": "loading" },
    onSelect: () => {},
    TeamsIcon: TeamsLogo,
  }))
  const { window } = new JSDOM(html)
  try {
    const icon = window.document.querySelector('button[aria-label="Configure Microsoft Teams"] > svg')
    assert.equal(icon?.getAttribute("fill"), "currentColor")
    assert.equal(icon?.getAttribute("aria-hidden"), "true")
    assert.ok(icon?.querySelector("path[d]"))
  } finally {
    window.close()
  }
})

test("1Password shows a monochrome mark, vault count, and Configure action", () => {
  for (const [status, vaultCount, expectedLabel] of [
    ["disconnected", 0, "Not connected"],
    ["connected", 1, "Connected · 1 vault"],
    ["connected", 3, "Connected · 3 vaults"],
    ["loading", undefined, "Checking connection…"],
    ["unavailable", undefined, "Status unavailable"],
  ] as const) {
    const html = renderToStaticMarkup(React.createElement(ConnectionOverview, {
      statuses: { github: "loading", gitlab: "loading", slack: "loading", "microsoft-teams": "loading" },
      onePassword: { status, vaultCount },
      onSelect: () => {},
      TeamsIcon: () => React.createElement("svg"),
    }))
    const { window } = new JSDOM(html)
    try {
      const row = window.document.querySelector('section[aria-label="Secrets managers"] button[aria-label="Configure 1Password"]')
      assert.ok(row)
      assert.equal(row.querySelector(".management-status")?.textContent, expectedLabel)
      assert.equal(row.querySelector("svg")?.getAttribute("fill"), "currentColor")
      assert.ok(row.querySelector("svg > path[d]"))
    } finally {
      window.close()
    }
  }
})

test("1Password is available only in the supported admin workspace view", async t => {
  const server = await createServer({ configFile: "src/vite.config.ts", server: { middlewareMode: true }, appType: "custom" })
  t.after(() => server.close())
  const { Connections } = await server.ssrLoadModule("/components/Connections.tsx") as typeof import("../src/components/Connections")
  const emptyReturn = { result: null, error: null }
  const noop = () => {}
  const defaults = {
    workspaceApps: true as boolean | ReadonlySet<"github" | "gitlab" | "slack" | "microsoft-teams" | "onepassword">, allowOnePassword: true, onSelect: noop, githubReturn: emptyReturn, onGitHubReturnHandled: noop,
    gitLabReturn: emptyReturn, slackError: null, onSlackReturnHandled: noop,
  }
  function document(props: Partial<React.ComponentProps<typeof Connections>> = {}) {
    const { window } = new JSDOM(renderToStaticMarkup(React.createElement(Connections, { ...defaults, ...props })))
    t.after(() => window.close())
    return window.document
  }
  const overview = document()
  assert.ok(overview.querySelector('[aria-label="Workspace apps"] [aria-label="Configure 1Password"]'))
  assert.equal(overview.querySelector('[aria-label="Your accounts"] [aria-label="Secrets managers"]'), null)
  const provider = { provider: "onepassword", workspace: true } as const
  const detail = document(provider)
  assert.equal(detail.querySelector("h1")?.textContent, "1Password")
  assert.equal(detail.querySelector(".onepassword-mark svg")?.getAttribute("fill"), "currentColor")
  const unavailable: Array<Partial<React.ComponentProps<typeof Connections>>> = [
    { ...provider, workspaceApps: false }, { ...provider, allowOnePassword: false }, { provider: provider.provider },
  ]
  for (const props of unavailable) {
    const hidden = document(props)
    assert.equal(hidden.querySelector("h1")?.textContent, "Connections")
    assert.equal(hidden.querySelector(".onepassword-connection"), null)
    if (props.workspaceApps === false || props.allowOnePassword === false) {
      assert.equal(hidden.querySelector('[aria-label="Configure 1Password"]'), null)
    }
  }

  // A custom role with only github.manage sees the GitHub workspace app and nothing else.
  const scoped = document({ workspaceApps: new Set(["github"] as const) })
  const workspaceApps = scoped.querySelector('[aria-label="Workspace apps"]')
  assert.ok(workspaceApps?.querySelector('[aria-label="Configure GitHub"]'))
  for (const name of ["GitLab", "Slack", "Microsoft Teams", "1Password"]) {
    assert.equal(workspaceApps?.querySelector(`[aria-label="Configure ${name}"]`), null, name)
  }
  assert.equal(document({ workspaceApps: new Set(["github"] as const), provider: "onepassword", workspace: true })
    .querySelector(".onepassword-connection"), null)
})
