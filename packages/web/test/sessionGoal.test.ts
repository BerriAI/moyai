import assert from "node:assert/strict"
import { createRequire } from "node:module"
import test from "node:test"
import React, { act } from "react"
import { createServer } from "./viteServer"
import type { SessionGoal } from "@moyai/shared"

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string) => { window: Window & typeof globalThis }
}

const goal: SessionGoal = {
  objective: "Fix failing CI on main and get the release approved",
  criteria: [
    { text: "CI on main is green", status: "passed", evidence: "CI run 1832 green" },
    { text: "release PR is approved", status: "pending" },
  ],
  state: "active",
  note: "CI green; waiting on approval",
  ticks: 3,
  maxTicks: null,
  expiresAt: null,
  updatedAt: "2026-12-17T10:20:00.000Z",
}

test("the goal bar shows the objective and state, and opens to criteria and collapsed agent notes", async t => {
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
  const card = container.querySelector<HTMLElement>(".session-goal")!
  assert.equal(card.dataset.state, "active")
  assert.match(card.querySelector(".goal-objective")!.textContent!, /Fix failing CI/)
  assert.equal(card.querySelector(".goal-state")!.textContent, "Working on goal")
  assert.equal(card.querySelector(".goal-progress")!.textContent!.trim(), "1 of 2 done")
  assert.equal(card.querySelector<HTMLElement>(".goal-progress")!.title, "3 turns so far")

  const toggle = card.querySelector<HTMLButtonElement>(".goal-toggle")!
  const body = card.querySelector<HTMLElement>(".goal-body")!
  assert.equal(body.hidden, true)
  assert.equal(toggle.getAttribute("aria-expanded"), "false")
  await act(() => toggle.click())
  assert.equal(body.hidden, false)
  assert.equal(toggle.getAttribute("aria-expanded"), "true")

  const items = [...card.querySelectorAll<HTMLLIElement>(".goal-criteria li")]
  assert.deepEqual(items.map(item => item.dataset.status), ["passed", "pending"])
  assert.match(items[0].textContent!, /CI on main is green/)
  assert.deepEqual(items.map(item => item.querySelector(".goal-mark")!.getAttribute("aria-label")), ["passed", "pending"])
  assert.equal(items[0].querySelector(".goal-evidence")!.textContent, "CI run 1832 green")
  assert.match(items[1].textContent!, /release PR is approved/)
  assert.equal(items[1].querySelector(".goal-evidence"), null)
  const notes = card.querySelector<HTMLDetailsElement>(".goal-notes")!
  assert.equal(notes.open, false)
  assert.equal(notes.querySelector("p")!.textContent, "CI green; waiting on approval")
  assert.equal(card.querySelector(".goal-needs"), null)

  await render({ ...goal, state: "blocked", note: "need release manager approval on PR #41" })
  assert.equal(container.querySelector<HTMLElement>(".session-goal")!.dataset.state, "blocked")
  assert.equal(container.querySelector(".goal-state")!.textContent, "Goal needs you")
  assert.equal(container.querySelector(".goal-needs")!.textContent, "need release manager approval on PR #41")
  assert.equal(container.querySelector(".goal-notes"), null)

  await render({ ...goal, state: "verifying" })
  assert.equal(container.querySelector(".goal-state")!.textContent, "Checking the result")

  await render({ ...goal, maxTicks: 6 })
  assert.equal(container.querySelector<HTMLElement>(".goal-progress")!.title, "3 of 6 turns so far")

  const goalControls = () => [...container.querySelectorAll(".goal-footer > button, .goal-bar > button:not(.goal-toggle)")]
    .map(button => button.getAttribute("aria-label") ?? button.textContent)
  assert.deepEqual(goalControls(), [])
  // With a session id the owner gets the same controls as Slack's !goal commands.
  await act(() => root.render(React.createElement(Card, { goal, sessionId: "s1" })))
  assert.deepEqual(goalControls(), ["Cancel goal", "Pause goal"])
  await act(() => root.render(React.createElement(Card, { goal: { ...goal, state: "paused" }, sessionId: "s1" })))
  assert.deepEqual(goalControls(), ["Cancel goal", "Resume goal"])

  await render({ ...goal, state: "cancelled" })
  assert.equal(container.querySelector(".session-goal"), null)

  // Clicking a goal control passes the updated goal back to the caller so buttons refresh immediately.
  const pausedGoal: SessionGoal = { ...goal, state: "paused", updatedAt: "2026-12-17T10:25:00.000Z" }
  const originalFetch = globalThis.fetch
  cleanup.push(() => { globalThis.fetch = originalFetch })
  globalThis.fetch = (async () => new Response(JSON.stringify({ ok: true, goal: pausedGoal }), {
    status: 200,
    headers: { "content-type": "application/json" },
  })) as typeof fetch
  let received: SessionGoal | null | undefined
  await act(() => root.render(React.createElement(Card, {
    goal,
    sessionId: "s1",
    onChange: next => { received = next },
  })))
  const pauseBtn = container.querySelector<HTMLButtonElement>("[aria-label='Pause goal']")!
  await act(async () => { pauseBtn.click(); await Promise.resolve() })
  assert.deepEqual(received, pausedGoal)
})
