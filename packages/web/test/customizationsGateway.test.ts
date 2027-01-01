import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { MemoryRouter } from "react-router"
import { createServer } from "vite"
import type { CustomizationsGateway } from "../src/components/CustomizationsGateway"

async function customizations(t: TestContext) {
  const server = await createServer({ configFile: "src/vite.config.ts", server: { middlewareMode: true, hmr: false }, appType: "custom" })
  t.after(() => server.close())
  const { Customizations } = await server.ssrLoadModule("/components/Customizations.tsx") as typeof import("../src/components/Customizations")
  return (section: "knowledge" | "skills" | "mcp" | "agents", gateway?: CustomizationsGateway) =>
    renderToStaticMarkup(React.createElement(MemoryRouter, null,
      React.createElement(Customizations, { section, hasAccount: true, skillsEnabled: true, gateway, children: "The page" })))
}

const modelsUrl = "/settings/session-preferences"
const settingsUrl = "/settings/gateway"

test("a connected gateway is named as the source and links to what lives in Settings", async t => {
  const render = await customizations(t)
  const member = render("mcp", { connected: true, modelsUrl })
  assert.match(member, /Served by your AI Gateway/)
  assert.match(member, /<small data-connected="true">Connected<\/small>/)
  assert.match(member, /href="\/settings\/session-preferences"/)
  assert.ok(member.includes("The page"))
  // Gateway settings are admin only, so a member gets the status without a link to them.
  assert.ok(!member.includes(settingsUrl))

  const admin = render("mcp", { connected: true, modelsUrl, settingsUrl })
  assert.equal(admin.split(`href="${settingsUrl}"`).length - 1, 2)
})

test("without a gateway the gateway-served pages offer to connect one", async t => {
  const render = await customizations(t)
  const connect = React.createElement("form", null, "Gateway URL")
  for (const section of ["skills", "mcp", "agents"] as const) {
    const admin = render(section, { connected: false, modelsUrl, settingsUrl, connect })
    assert.match(admin, /<small data-connected="false">Not connected<\/small>/)
    assert.match(admin, /Gateway URL/)
    assert.ok(!admin.includes("The page"), section)
    assert.ok(!admin.includes("Served by your AI Gateway"))

    const member = render(section, { connected: false, modelsUrl })
    assert.match(member, /No AI Gateway connected/)
    assert.match(member, /Ask an admin to connect one/)
    assert.ok(!member.includes("The page"), section)
  }
  // Knowledge has its own setup page.
  assert.ok(render("knowledge", { connected: false, modelsUrl }).includes("The page"))
})

test("a deployment that cannot say whether a gateway is connected shows no gateway status", async t => {
  const html = (await customizations(t))("mcp")
  assert.ok(html.includes("The page"))
  assert.ok(!html.includes("AI Gateway"))
})
