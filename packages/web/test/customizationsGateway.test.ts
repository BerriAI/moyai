import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { MemoryRouter } from "react-router"
import { createServer } from "./viteServer"
import type { CustomizationsGateway } from "../src/components/CustomizationsGateway"

async function customizations(t: TestContext) {
  const server = await createServer({ configFile: "src/vite.config.ts", server: { middlewareMode: true, hmr: false }, appType: "custom" })
  t.after(() => server.close())
  const { Customizations } = await server.ssrLoadModule("/components/Customizations.tsx") as typeof import("../src/components/Customizations")
  return (section: "knowledge" | "skills" | "mcp" | "agents", gateway?: CustomizationsGateway) =>
    renderToStaticMarkup(React.createElement(MemoryRouter, null,
      React.createElement(Customizations, { section, hasAccount: true, skillsEnabled: true, gateway, children: "The page" })))
}

const settingsUrl = "/settings/gateway"

test("a connected gateway shows its status in the navigation and nothing above the page", async t => {
  const render = await customizations(t)
  const member = render("mcp", { connected: true })
  assert.match(member, /<small data-connected="true">Connected<\/small>/)
  assert.ok(!member.includes("customizations-source"))
  assert.ok(member.includes("The page"))
  // Gateway settings are admin only, so a member gets the status without a link to them.
  assert.ok(!member.includes(settingsUrl))

  const admin = render("mcp", { connected: true, settingsUrl })
  assert.equal(admin.split(`href="${settingsUrl}"`).length - 1, 1)
})

test("without a gateway the gateway-served pages offer to connect one", async t => {
  const render = await customizations(t)
  const connect = React.createElement("form", null, "Gateway URL")
  for (const section of ["knowledge", "skills", "mcp", "agents"] as const) {
    const admin = render(section, { connected: false, settingsUrl, connect })
    assert.match(admin, /<small data-connected="false">Not connected<\/small>/)
    assert.match(admin, /Gateway URL/)
    assert.ok(!admin.includes("The page"), section)

    const member = render(section, { connected: false })
    assert.match(member, /No AI Gateway connected/)
    assert.match(member, /Ask an admin to connect one/)
    assert.ok(!member.includes("The page"), section)
  }
})

test("a deployment that cannot say whether a gateway is connected shows no gateway status", async t => {
  const html = (await customizations(t))("mcp")
  assert.ok(html.includes("The page"))
  assert.ok(!html.includes("AI Gateway"))
})
