import assert from "node:assert/strict"
import { createRequire } from "node:module"
import test from "node:test"
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { createServer } from "vite"
import { ConnectionOverview } from "../src/components/ConnectionOverview"

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string) => { window: Window }
}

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
