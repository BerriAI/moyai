import assert from "node:assert/strict"
import test from "node:test"
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { FileText } from "lucide-react"
import { appRouteUrl, defaultRoute, parseAppRoute, type AppRoute } from "../src/appRoute"
import { NavTabView, mobileTabs, railTabs, type BuiltInTabViews } from "../src/builtInTabs"
import { navTab } from "../src/navTab"
import { pageForRoute } from "../src/pageUsage"

const builtIn = ["sessions", "bots", "automations", "notifications", "board", "artifacts", "customizations", "settings"]
const views = Object.fromEntries(builtIn.map(tab => [tab, () => React.createElement("p", null, `built-in ${tab}`)])) as unknown as BuiltInTabViews
const page = (route: AppRoute) => renderToStaticMarkup(React.createElement(NavTabView, { route, views }))

test("every built-in tab is registered and keeps its place in the navigation", () => {
  assert.deepEqual(navTab.list().map(tab => tab.id), builtIn)
  assert.deepEqual(railTabs("main").map(tab => tab.label), ["Bots", "Automations", "Notifications"])
  assert.deepEqual(railTabs("footer").map(tab => tab.label), ["Customizations"])
  assert.deepEqual(mobileTabs().map(tab => tab.label), ["Bots", "Automations", "Notifications", "Board", "Customizations"])
  for (const tab of builtIn) assert.equal(page(defaultRoute(tab)), `<p>built-in ${tab}</p>`)
})

test("a plugin adds a tab: it is listed, has an address and shows its page", () => {
  assert.deepEqual(parseAppRoute("/plugin/reports"), { tab: "sessions", sessionId: null })
  const remove = navTab.register({ id: "reports", label: "Reports", icon: FileText, component: () => React.createElement("h1", null, "Weekly reports") })
  try {
    assert.deepEqual(railTabs("main").map(tab => tab.label), ["Bots", "Automations", "Notifications", "Reports"])
    assert.deepEqual(mobileTabs().map(tab => tab.label), ["Bots", "Automations", "Notifications", "Board", "Customizations", "Reports"])
    const route = parseAppRoute("/plugin/reports")
    assert.deepEqual(route, { tab: "plugin", id: "reports" })
    assert.deepEqual(defaultRoute("reports"), route)
    assert.equal(appRouteUrl(route), "/plugin/reports")
    assert.equal(page(route), "<h1>Weekly reports</h1>")
    assert.equal(pageForRoute(route), null)
    for (const path of ["/reports", "/plugin", "/plugin/other"]) assert.deepEqual(parseAppRoute(path), { tab: "sessions", sessionId: null }, path)
  } finally {
    remove()
  }
  assert.deepEqual(parseAppRoute("/plugin/reports"), { tab: "sessions", sessionId: null })
  assert.equal(page({ tab: "plugin", id: "reports" }), "")
})

test("a plugin's tab cannot collide with a built-in or former address", () => {
  // A built-in tab is not a plugin page, however its address is spelled.
  for (const path of ["/plugin/bots", "/plugin/%62ots", "/%62ots"]) assert.deepEqual(parseAppRoute(path), { tab: "sessions", sessionId: null }, path)
  const remove = navTab.register({ id: "connectors", label: "Connectors", icon: FileText, component: () => React.createElement("h1", null, "Mine") })
  try {
    assert.deepEqual(parseAppRoute("/connectors"), { tab: "customizations", section: "mcp", q: "" })
    const route = parseAppRoute(appRouteUrl(defaultRoute("connectors")))
    assert.deepEqual(route, { tab: "plugin", id: "connectors" })
    assert.equal(page(route), "<h1>Mine</h1>")
  } finally {
    remove()
  }
})

test("an id that needs encoding keeps its address", () => {
  const remove = navTab.register({ id: "my reports/q1", label: "Q1", icon: FileText, component: () => null })
  try {
    const route = defaultRoute("my reports/q1")
    assert.equal(appRouteUrl(route), "/plugin/my%20reports%2Fq1")
    assert.deepEqual(parseAppRoute(appRouteUrl(route)), route)
  } finally {
    remove()
  }
})
