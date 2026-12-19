import assert from "node:assert/strict"
import { createRequire } from "node:module"
import test from "node:test"
import React, { act } from "react"
import { createServer } from "vite"
import type { SessionGoal } from "@moyai/shared"

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string) => { window: Window & typeof globalThis }
}

const goal: SessionGoal = {
  objective: "Fix failing CI on main and get the release approved",
  criteria: ["CI on main is green", "release PR is approved"],
  state: "active",
  note: "CI green; waiting on approval",
  ticks: 3,
  maxTicks: null,
  expiresAt: null,
  updatedAt: "2026-12-17T10:20:00.000Z",
}

test("the goal card shows the objective and state, and expands to criteria and the note", async t => {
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
  const { SessionGoal: Card } = await server.ssrLoadModule("/components/SessionGoal.tsx") as typeof import("../src/components/SessionGoal")
  const { createRoot } = await import("react-dom/client")
  const container = document.querySelector("#root")!
  const root = createRoot(container)
  cleanup.push(() => act(() => root.unmount()))
  const render = (value: SessionGoal) => act(() => root.render(React.createElement(Card, { goal: value })))

  await render(goal)
  const card = container.querySelector<HTMLDetailsElement>("details.session-goal")!
  assert.equal(card.dataset.state, "active")
  assert.match(card.querySelector(".goal-objective")!.textContent!, /Fix failing CI/)
  assert.equal(card.querySelector(".goal-state")!.textContent, "Active")
  assert.equal(card.querySelector(".goal-budget")!.textContent, "3 turns")
  const criteria = [...card.querySelectorAll(".goal-criteria li")].map(item => item.textContent)
  assert.deepEqual(criteria, ["CI on main is green", "release PR is approved"])
  assert.equal(card.querySelector(".goal-note")!.textContent, "CI green; waiting on approval")

  await render({ ...goal, state: "blocked", note: "need release manager approval on PR #41" })
  assert.equal(container.querySelector<HTMLDetailsElement>("details.session-goal")!.dataset.state, "blocked")
  assert.equal(container.querySelector(".goal-state")!.textContent, "Blocked")

  await render({ ...goal, maxTicks: 6 })
  assert.equal(container.querySelector(".goal-budget")!.textContent, "3/6 turns")

  await render({ ...goal, state: "cancelled" })
  assert.equal(container.querySelector("details.session-goal"), null)
})

test("sidebar goals list shows active, blocked, and paused goals and opens the selected session", async t => {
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
  const { SidebarGoals } = await server.ssrLoadModule("/components/SessionGoal.tsx") as typeof import("../src/components/SessionGoal")
  const { createRoot } = await import("react-dom/client")
  const container = document.querySelector("#root")!
  const root = createRoot(container)
  cleanup.push(() => act(() => root.unmount()))

  const opened: string[] = []
  const mkSession = (id: string, sessionGoal?: SessionGoal) => ({ id, goal: sessionGoal }) as never
  await act(() => root.render(React.createElement(SidebarGoals, {
    sessions: [
      mkSession("s-active", goal),
      mkSession("s-blocked", { ...goal, objective: "Migrate billing to v2", state: "blocked" }),
      mkSession("s-done", { ...goal, objective: "Already finished", state: "done" }),
      mkSession("s-plain"),
    ],
    selected: "s-active",
    onOpen: id => opened.push(id),
  })))

  const links = [...container.querySelectorAll<HTMLButtonElement>("button.sidebar-goal-link")]
  assert.equal(links.length, 2)
  assert.equal(links[0].getAttribute("aria-current"), "page")
  assert.match(links[0].textContent!, /Fix failing CI.*3\/200/)
  assert.match(links[1].textContent!, /Migrate billing to v2.*Blocked/)

  await act(() => { links[1].click() })
  assert.deepEqual(opened, ["s-blocked"])
})
