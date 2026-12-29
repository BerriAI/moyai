import assert from "node:assert/strict"
import { createRequire } from "node:module"
import test, { type TestContext } from "node:test"
import React, { act } from "react"
import { createServer } from "vite"
import { BotSchema, type Bot, type GatewayMcpServer } from "@moyai/shared"

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string, options?: { url: string }) => { window: Window & typeof globalThis }
}

const now = new Date().toISOString()
const bot = (id: string, name: string): Bot => BotSchema.parse({ id, name, ownerId: "admin", createdAt: now, updatedAt: now })

async function mount(t: TestContext, id: "jira" | "linear", servers: GatewayMcpServer[],
  mocks: Partial<Record<"jiraStatus" | "linearStatus" | "listBots" | "setJiraBot" | "setLinearBot", (...args: never[]) => Promise<unknown>>>) {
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
  const mocked = Object.fromEntries(Object.entries(mocks).map(([name, impl]) =>
    [name, t.mock.method(api, name as keyof typeof api, impl as never)]))
  const { TrackerAccess } = await server.ssrLoadModule("/components/TrackerAccess.tsx") as typeof import("../src/components/TrackerAccess")
  const { createRoot } = await import("react-dom/client")
  const root = createRoot(window.document.querySelector("#root")!)
  cleanup.push(() => act(async () => {
    root.unmount()
    await new Promise(resolve => setTimeout(resolve, 0))
  }))
  await act(async () => root.render(React.createElement(TrackerAccess, { id, servers, onToolsChanged: async () => {} })))

  const { document } = window
  function button(label: string) {
    const element = [...document.querySelectorAll<HTMLElement>("button")].find(item => item.textContent?.trim() === label)
    assert.ok(element, `Expected a "${label}" button`)
    return element
  }
  const click = (label: string) => act(async () => button(label).click())
  const rowStatus = () => document.querySelector('section[aria-label] [role="status"]')?.textContent
  return { document, button, click, rowStatus, mocked }
}

test("Jira: failed checks retry, a missing sign-in shows, and a second site stays reachable", async t => {
  let checks = 0
  const view = await mount(t, "jira", [
    // The gateway reports the user still has to connect, but gives no detailed authStatus.
    { id: "srv-jira", name: "Jira", url: "https://mcp.atlassian.com/v2/mcp", authType: "oauth2", userConnection: "needed" },
  ], {
    jiraStatus: async () => {
      if (++checks === 1) throw new Error("The gateway is unreachable.")
      return { canManage: true, installUrl: "https://marketplace.test/moyai", sites: [
        // The connected site runs the second owned bot, so a saved "Change bot" must keep it.
        { cloudId: "c1", siteUrl: "https://acme.atlassian.net", botId: "bot-2", botName: "Helper", botAvailable: true, installedAt: now },
        { cloudId: "c2", siteUrl: null, botId: null, botName: null, botAvailable: false, installedAt: now },
      ] }
    },
    listBots: async () => ({ bots: [bot("bot-1", "Fixer"), bot("bot-2", "Helper")] }),
    setJiraBot: async () => ({ ok: true }),
  })

  // A failed first check shows the error and a Retry action instead of "Checking" forever.
  assert.equal(view.rowStatus(), "The gateway is unreachable.")
  await view.click("Retry")

  // Mentions are on, but the unconnected gateway sign-in keeps tools off.
  assert.equal(view.rowStatus(), "Mentions are on. Jira tools are off.")
  await view.click("Manage")
  view.button("Sign in to Jira")

  // The second, still unlinked site keeps its connect action even though the first works,
  // and the button names the site being bound so an admin never links one blind.
  view.button("Finish connecting Jira site 2")
  // Connected sites are identified by their own address.
  const place = [...view.document.querySelectorAll(".tracker-place span")].find(item => item.textContent?.includes("acme.atlassian.net"))
  assert.equal(place?.textContent, "acme.atlassian.net: Helper")

  // The bot behind a connected site can be changed without disconnecting it, and saving
  // without touching the select keeps the site's current bot instead of the first one.
  await view.click("Change bot")
  const select = view.document.querySelector<HTMLSelectElement>('select[aria-label="Bot for acme.atlassian.net"]')
  assert.equal(select?.value, "bot-2")
  await view.click("Save")
  assert.deepEqual(view.mocked.setJiraBot!.mock.calls.map(call => call.arguments), [["c1", "bot-2"]])
})

test("Linear: one connected workspace still offers adding another, and a gateway server without a url is found by name", async t => {
  const view = await mount(t, "linear", [
    // Gateways may omit the server's url; the connector name still identifies it.
    { id: "srv-linear", name: "Linear", authType: "oauth2", userConnection: "connected" },
  ], {
    linearStatus: async () => ({ available: true, canManage: true, webhookUrl: "", redirectUrl: "", installations: [
      { organizationId: "org-1", organizationName: "Acme", botId: "bot-1", botName: "Fixer", botAvailable: true, installedAt: now },
    ] }),
    listBots: async () => ({ bots: [bot("bot-1", "Fixer")] }),
  })
  assert.equal(view.rowStatus(), "Mentions and Linear tools are on.")
  await view.click("Manage")
  view.button("Add another workspace")
})
