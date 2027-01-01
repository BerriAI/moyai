import assert from "node:assert/strict"
import test from "node:test"
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { FileText } from "lucide-react"
import { appRouteUrl, defaultRoute, parseAppRoute, type AppRoute } from "../src/appRoute"
import { NavTabView, mobileTabs, railTabs, type BuiltInTabViews } from "../src/builtInTabs"
import { navTab } from "../src/navTab"
import { pageForRoute } from "../src/pageUsage"

const builtIn = ["sessions", "bots", "automations", "board", "artifacts", "customizations", "settings"]
const views = Object.fromEntries(builtIn.map(tab => [tab, () => React.createElement("p", null, `built-in ${tab}`)])) as unknown as BuiltInTabViews
const page = (route: AppRoute) => renderToStaticMarkup(React.createElement(NavTabView, { route, views }))

test("every built-in tab is registered and keeps its place in the navigation", () => {
  assert.deepEqual(navTab.list().map(tab => tab.id), builtIn)
  assert.deepEqual(railTabs("main").map(tab => tab.label), ["Bots", "Automations"])
  assert.deepEqual(railTabs("footer").map(tab => tab.label), ["Customizations"])
  assert.deepEqual(mobileTabs().map(tab => tab.label), ["Bots", "Automations", "Board", "Customizations"])
  for (const tab of builtIn) assert.equal(page(defaultRoute(tab)), `<p>built-in ${tab}</p>`)
})

test("a plugin adds a tab: it is listed, has an address and shows its page", () => {
  assert.deepEqual(parseAppRoute("/reports"), { tab: "sessions", sessionId: null })
  const remove = navTab.register({ id: "reports", label: "Reports", icon: FileText, component: () => React.createElement("h1", null, "Weekly reports") })
  try {
    assert.deepEqual(railTabs("main").map(tab => tab.label), ["Bots", "Automations", "Reports"])
    assert.deepEqual(mobileTabs().map(tab => tab.label), ["Bots", "Automations", "Board", "Customizations", "Reports"])
    const route = parseAppRoute("/reports")
    assert.deepEqual(route, { tab: "plugin", id: "reports" })
    assert.deepEqual(defaultRoute("reports"), route)
    assert.equal(appRouteUrl(route), "/reports")
    assert.equal(page(route), "<h1>Weekly reports</h1>")
    assert.equal(pageForRoute(route), null)
    assert.deepEqual(parseAppRoute("/reports/extra"), { tab: "sessions", sessionId: null })
  } finally {
    remove()
  }
  assert.deepEqual(parseAppRoute("/reports"), { tab: "sessions", sessionId: null })
  assert.equal(page({ tab: "plugin", id: "reports" }), "")
})

test("a plugin cannot take a former address", () => {
  const remove = navTab.register({ id: "connectors", label: "Connectors", icon: FileText, component: () => null })
  try {
    assert.deepEqual(parseAppRoute("/connectors"), { tab: "customizations", section: "mcp", q: "" })
  } finally {
    remove()
  }
})
