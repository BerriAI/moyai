import assert from "node:assert/strict"
import { createRequire } from "node:module"
import test from "node:test"
import React, { act } from "react"
import { createServer } from "vite"
import type { ConnectorFilter } from "../src/connectorCatalog"

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string) => { window: Window & typeof globalThis }
}

const facets = {
  categories: [{ name: "Developer tools", count: 2 }, { name: "Other", count: 1 }],
  auths: [{ name: "oauth2", count: 2 }, { name: "api_key", count: 1 }],
}

test("the filter bar shows counts, reports changes, and clears", async t => {
  const { window } = new JSDOM('<div id="root"></div>')
  const cleanup: (() => unknown | Promise<unknown>)[] = [() => window.close()]
  t.after(async () => {
    for (const close of cleanup.reverse()) await close()
  })
  const globals = { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true }
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    cleanup.push(() => previous ? Object.defineProperty(globalThis, key, previous) : Reflect.deleteProperty(globalThis, key))
  }
  const server = await createServer({ configFile: "src/vite.config.ts", server: { middlewareMode: true }, appType: "custom" })
  cleanup.push(() => server.close())
  const { ConnectorFilterBar, CatalogUnavailable } = await server.ssrLoadModule("/components/ConnectorCatalog.tsx") as typeof import("../src/components/ConnectorCatalog")
  const { createRoot } = await import("react-dom/client")
  const container = document.querySelector("#root")!
  const root = createRoot(container)
  cleanup.push(() => act(() => root.unmount()))

  const changes: ConnectorFilter[] = []
  let cleared = 0
  const render = (filter: ConnectorFilter, extra: { catalogStates?: boolean; shown?: number } = {}) => act(() => root.render(
    React.createElement(ConnectorFilterBar, {
      filter, facets, catalogStates: extra.catalogStates ?? true, shown: extra.shown ?? 3, total: 3,
      onChange: next => changes.push(next), clear: () => { cleared++ },
    })))
  const button = (label: RegExp) => [...container.querySelectorAll("button")].find(item => label.test(item.textContent ?? ""))!

  await render({})
  assert.equal(container.querySelector("[role=status]")!.textContent, "3 connectors")
  assert.equal(container.querySelector("button[aria-pressed=true]")!.textContent, "All")
  assert.equal(button(/Clear filters/), undefined)

  await act(() => button(/^Requestable$/).click())
  assert.deepEqual(changes.at(-1), { state: "requestable" })
  await act(() => button(/^Developer tools/).click())
  assert.deepEqual(changes.at(-1), { category: "Developer tools" })
  await act(() => button(/^All categories$/).click())
  assert.deepEqual(changes.at(-1), { category: undefined })
  const select = container.querySelector("select")!
  await act(() => {
    select.value = "api_key"
    select.dispatchEvent(new window.Event("change", { bubbles: true }))
  })
  assert.deepEqual(changes.at(-1), { auth: "api_key" })

  await render({ state: "available", auth: "oauth2" }, { shown: 1 })
  assert.equal(container.querySelector("[role=status]")!.textContent, "1 of 3 connectors")
  assert.equal(button(/^Available$/).getAttribute("aria-pressed"), "true")
  assert.equal(container.querySelector("select")!.value, "oauth2")
  await act(() => button(/Clear filters/).click())
  assert.equal(cleared, 1)

  // Without a catalog only Installed can match, and the other state chips say so.
  await render({}, { catalogStates: false })
  assert.equal(button(/^Available$/).disabled, true)
  assert.equal(button(/^Requestable$/).disabled, true)
  assert.equal(button(/^Installed$/).disabled, false)

  await act(() => root.render(React.createElement(CatalogUnavailable)))
  assert.match(container.querySelector("[role=status]")!.textContent!, /catalog isn't available/)
})
