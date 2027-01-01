import assert from "node:assert/strict"
import test from "node:test"
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { FileText } from "lucide-react"
import { appRouteUrl, parseAppRoute } from "../src/appRoute"
import { SettingsSectionView, settingsGroups, type BuiltInSettingsViews } from "../src/builtInSettingsSections"
import { settingsSection, type SettingsViewer } from "../src/settingsSection"

const builtIn = [
  "profile", "session-preferences", "personal-credentials", "notifications", "people-and-access", "usage", "connections",
  "session-execution", "harnesses", "gateway", "security-privacy",
]
const views = Object.fromEntries(builtIn.map(id => [id, () => React.createElement("p", null, `built-in ${id}`)])) as unknown as BuiltInSettingsViews
const page = (id: string) => renderToStaticMarkup(React.createElement(SettingsSectionView, { id, views }))

const member: SettingsViewer = { admin: false, can: () => false, directory: false, desktop: false }
const admin: SettingsViewer = { admin: true, can: () => true, directory: true, desktop: true }
const listed = (viewer: SettingsViewer) => settingsGroups(viewer).map(group => [group.label, group.items.map(item => item.id)])

test("every built-in settings section is registered, grouped and hidden as before", () => {
  assert.deepEqual(settingsSection.list().map(section => section.id), builtIn)
  assert.deepEqual(listed(member), [
    ["Personal", ["profile", "session-preferences", "personal-credentials"]],
    ["Workspace", ["usage", "connections"]],
  ])
  assert.deepEqual(listed(admin), [
    ["Personal", ["profile", "session-preferences", "personal-credentials"]],
    ["Desktop App", ["notifications"]],
    ["Workspace", ["people-and-access", "usage", "connections"]],
    ["Administration", ["session-execution", "harnesses", "gateway", "security-privacy"]],
  ])
  const can = (...held: string[]): SettingsViewer => ({ ...member, can: permission => held.includes(permission) })
  assert.deepEqual(listed(can("defaults.manage"))[2], ["Administration", ["harnesses"]])
  assert.deepEqual(listed(can("gateway.manage", "cloud.manage"))[2], ["Administration", ["gateway", "security-privacy"]])
  for (const id of builtIn) assert.equal(page(id), `<p>built-in ${id}</p>`)
})

test("a plugin adds a settings section: it is listed, has an address and shows its page", () => {
  assert.deepEqual(parseAppRoute("/settings/audit"), { tab: "settings", section: "profile" })
  const removals = [
    settingsSection.register({
      id: "audit", label: "Audit log", icon: FileText, group: "Administration", when: viewer => viewer.admin,
      component: () => React.createElement("h1", null, "Audit log"),
    }),
    settingsSection.register({ id: "billing", label: "Billing", icon: FileText, component: () => null }),
  ]
  try {
    assert.deepEqual(listed(admin)[3], ["Administration", ["session-execution", "harnesses", "gateway", "security-privacy", "audit"]])
    assert.deepEqual(listed(member), [
      ["Personal", ["profile", "session-preferences", "personal-credentials"]],
      ["Workspace", ["usage", "connections", "billing"]],
    ])
    const route = parseAppRoute("/settings/audit")
    assert.deepEqual(route, { tab: "settings", section: "audit" })
    assert.equal(appRouteUrl(route), "/settings/audit")
    assert.equal(page("audit"), "<h1>Audit log</h1>")
  } finally {
    for (const remove of removals) remove()
  }
  assert.deepEqual(parseAppRoute("/settings/audit"), { tab: "settings", section: "profile" })
})

test("a plugin's section owns its address, ahead of a former one, and an id that needs encoding keeps its address", () => {
  assert.deepEqual(parseAppRoute("/settings/teams"), { tab: "settings", section: "people-and-access", peopleTab: "teams" })
  const removals = ["teams", "audit/log"].map(id => settingsSection.register({ id, label: id, icon: FileText, component: () => null }))
  try {
    assert.deepEqual(parseAppRoute("/settings/teams"), { tab: "settings", section: "teams" })
    assert.equal(appRouteUrl({ tab: "settings", section: "audit/log" }), "/settings/audit%2Flog")
    assert.deepEqual(parseAppRoute("/settings/audit%2Flog"), { tab: "settings", section: "audit/log" })
    // Built-in sections keep their own parsing.
    assert.deepEqual(parseAppRoute("/settings/connections", "?provider=github&view=account"), { tab: "settings", section: "connections", provider: "github" })
  } finally {
    for (const remove of removals) remove()
  }
  assert.deepEqual(parseAppRoute("/settings/teams"), { tab: "settings", section: "people-and-access", peopleTab: "teams" })
})
