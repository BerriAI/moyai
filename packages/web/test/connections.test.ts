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
    admin: true, allowOnePassword: true, onSelect: noop, githubReturn: emptyReturn, onGitHubReturnHandled: noop,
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
    { ...provider, admin: false }, { ...provider, allowOnePassword: false }, { provider: provider.provider },
  ]
  for (const props of unavailable) {
    const hidden = document(props)
    assert.equal(hidden.querySelector("h1")?.textContent, "Connections")
    assert.equal(hidden.querySelector(".onepassword-connection"), null)
    if (props.admin === false || props.allowOnePassword === false) {
      assert.equal(hidden.querySelector('[aria-label="Configure 1Password"]'), null)
    }
  }
})
