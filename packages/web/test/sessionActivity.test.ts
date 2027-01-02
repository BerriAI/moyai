import assert from "node:assert/strict"
import { createRequire } from "node:module"
import test, { type TestContext } from "node:test"
import { act, createElement, type ComponentProps } from "react"
import { createRoot } from "react-dom/client"
import { renderToStaticMarkup } from "react-dom/server"
import { SessionActivity } from "../src/components/SessionActivity"
import { workspaceRelativePath } from "../src/components/artifactTabs"
import { createSessionTimeline, selectLiveActivity, type ToolStep } from "../src/components/sessionTimeline"
import { transcriptTool } from "../src/components/transcriptTool"

/** Mounts an activity in a page. What is inside a row is drawn when the row is opened, so a test that reads it opens the rows first. */
function mount(t: TestContext, props: ComponentProps<typeof SessionActivity>) {
  const { JSDOM } = createRequire(import.meta.url)("jsdom") as { JSDOM: new (html: string) => { window: Window & typeof globalThis } }
  const { window } = new JSDOM("<div id='root'></div>")
  const globals = globalThis as Record<string, unknown>
  const previous = { window: globals.window, document: globals.document, IS_REACT_ACT_ENVIRONMENT: globals.IS_REACT_ACT_ENVIRONMENT }
  Object.assign(globals, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true })
  const container = window.document.getElementById("root")!
  const root = createRoot(container)
  const render = (next: ComponentProps<typeof SessionActivity>) => act(() => root.render(createElement(SessionActivity, next)))
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    act(() => root.unmount())
    Object.assign(globals, previous)
    window.close()
  }
  t.after(close)
  render(props)
  const row = (selector: string) => container.querySelector<HTMLDetailsElement>(selector)!
  const toggle = (details: HTMLDetailsElement) => act(() => details.querySelector("summary")!.click())
  /** Opens every closed row and the ones inside it, as a reader drilling down would, and returns the markup. */
  const opened = () => {
    for (let next; (next = row("details:not([open])"));) toggle(next)
    return container.innerHTML
  }
  return { window, container, render, row, toggle, opened, close }
}

const command: ToolStep = { id: "a", name: "Run command", state: "pending", details: { command: "npm test", output: "Running specs" } }
const read: ToolStep = { id: "b", name: "Read", state: "done", details: { path: "src/app.ts" } }

test("one click reveals the command and its live output only once", t => {
  const { container, opened } = mount(t, { tools: [command], omitted: 0, running: true, active: true, thought: "Checking specs." })
  assert.equal(container.querySelectorAll("summary").length, 1)
  const html = opened()
  assert.equal(html.match(/<details/g)?.length, 1)
  assert.equal(html.match(/Running specs/g)?.length, 1)
  assert.equal(html.match(/role="status"/g)?.length, 1)
  assert.match(html, /Running <code>npm test/)
  assert.doesNotMatch(html, /Thinking|Working|live-tool-preview/)
})

test("compaction suppresses the live activity spinner without removing prior tools", () => {
  const base = { sessionId: "session", runId: "run", createdAt: "2026-01-01T00:00:00Z" }
  const { items, compactions } = createSessionTimeline([
    { ...base, id: "read", seq: 1, kind: "tool_call", payload: { callId: "read", name: "Read" } },
    { ...base, id: "compact", seq: 2, kind: "tool_call", payload: { callId: "compact", name: "Compact conversation" } },
    { ...base, id: "thought", seq: 3, kind: "thought_delta", payload: { text: "Checking specs." } },
  ]).snapshot()
  const activity = items.at(-1)
  assert.ok(activity?.kind === "activity")
  const startedAt = compactions.get(base.runId)?.startedAt
  assert.ok(startedAt)
  const render = (compactionStartedAt?: string) => renderToStaticMarkup(createElement(SessionActivity, {
    tools: activity.tools, omitted: activity.omitted, running: true, thinking: activity.thinking,
    active: selectLiveActivity(activity, true, false, compactionStartedAt) === activity,
  }))
  assert.match(render(), /spinning/)
  const compacting = render(startedAt)
  assert.doesNotMatch(compacting, /spinning/)
  assert.match(compacting, /Read/)
})

test("compact groups expose named files, failed commands, reasoning and plans on demand", t => {
  const html = mount(t, {
    tools: [read, { ...command, state: "failed", details: { command: "npm test", stderr: "Missing dependency", exitCode: 1 } }],
    omitted: 0, running: false, thought: "Check the package.", plan: [{ content: "Run tests", status: "in_progress" }],
    reasoningTokens: 355,
  }).opened()
  assert.match(html, /1 read, 1 command/)
  assert.match(html, /1 failed/)
  assert.match(html, /Read <code>app.ts/)
  assert.match(html, /src\/app.ts/)
  assert.match(html, /Ran <code>npm test/)
  assert.match(html, /Missing dependency/)
  assert.match(html, /Run tests/)
  assert.match(html, /Check the package/)
  assert.match(html, /355 reasoning tokens/)
  assert.doesNotMatch(html, /spinning|Thinking|Working|Completed/)
})

test("read and edited files open from the drilldown when they are in the workspace", t => {
  const render = (step: ToolStep, onOpenFile?: () => void) => {
    const { opened, close } = mount(t, { tools: [step], omitted: 0, running: false, onOpenFile })
    const html = opened()
    // One page at a time: the next step mounts in a page of its own.
    close()
    return html
  }
  const at = (path: string, name = "Read"): ToolStep => ({ id: path, name, state: "done", details: { path } })
  const open = () => {}
  assert.match(render(at("/workspace/b-rows.png"), open), /<button[^>]*title="Open \/workspace\/b-rows.png"/)
  assert.match(render({ id: "e", name: "Edit", state: "done", details: { edits: [{ path: "/workspace/src/app.ts", oldText: "a", newText: "b" }] } }, open),
    /<button[^>]*title="Open \/workspace\/src\/app.ts"/)
  for (const step of [at("/tmp/shot.png"), at("src/app.ts"), at("/workspace/src", "Search")]) assert.doesNotMatch(render(step, open), /<button/)
  assert.doesNotMatch(render(at("/workspace/b-rows.png")), /<button/)
})

test("a closed row draws nothing inside it until it is opened, then keeps it and follows live output", t => {
  const tools = [read, command]
  const props = { tools, omitted: 0, running: true, active: true, thought: "Check the package." }
  // A conversation opens with every row closed, so this is all it has to build for a group of steps.
  const closed = renderToStaticMarkup(createElement(SessionActivity, props))
  assert.match(closed, /Running <code>npm test/)
  assert.doesNotMatch(closed, /activity-body|tool-card|Check the package|Running specs/)
  const { render, row, toggle } = mount(t, props)
  const group = row("details.session-activity")
  assert.ok(!group.querySelector(".activity-body"), "nothing is drawn inside a closed row")
  toggle(group)
  assert.equal(group.open, true)
  assert.match(group.textContent!, /Check the package/)
  assert.equal(group.querySelectorAll("details.tool-card").length, 2)
  assert.ok(!group.querySelector("pre[aria-label=Output]"), "a step's own output waits for the step to be opened")
  const card = [...group.querySelectorAll<HTMLDetailsElement>("details.tool-card")].at(-1)!
  toggle(card)
  assert.equal(card.querySelector("pre[aria-label=Output]")?.textContent, "Running specs")
  render({ ...props, tools: [read, { ...command, details: { command: "npm test", output: "Running specs\n3 passed" } }] })
  assert.equal(card.querySelector("pre[aria-label=Output]")?.textContent, "Running specs\n3 passed")
  // Closing hides the steps without discarding them, so the open card is still open when the group is opened again.
  toggle(group)
  assert.equal(group.open, false)
  assert.equal(card.isConnected && card.open, true)
})

test("a row opened without a click draws its content too", t => {
  const { window, row } = mount(t, { tools: [read, command], omitted: 0, running: false })
  const group = row("details.session-activity")
  assert.ok(!group.querySelector(".activity-body"), "nothing is drawn inside a closed row")
  act(() => {
    group.open = true
    group.dispatchEvent(new window.Event("toggle"))
  })
  assert.equal(group.querySelectorAll("details.tool-card").length, 2)
})

test("tool paths resolve to workspace files only", () => {
  assert.equal(workspaceRelativePath("/workspace/repo/a b.png"), "repo/a b.png")
  for (const path of ["/workspace", "/workspace/", "/workspace/../etc/passwd", "/tmp/a.png", "../a.png", "src/app.ts", "./src/app.ts", ""]) {
    assert.equal(workspaceRelativePath(path), undefined, path)
  }
})

test("every built-in tool card is registered, and a renderer added later draws the calls it matches", t => {
  assert.deepEqual(transcriptTool.list().map(slot => slot.id), ["tool", "search", "read", "edit", "command"])
  const deploy: ToolStep = { id: "d", name: "Deploy", state: "done", details: { output: "3 pods" } }
  // A card's title and body are drawn once its rows are opened, so each case is read from a page with them open.
  const open = (props: ComponentProps<typeof SessionActivity>) => {
    const { opened, close } = mount(t, props)
    const html = opened()
    close()
    return html
  }
  const render = () => open({ tools: [deploy, read], omitted: 0, running: false })
  assert.match(render(), /1 tool, 1 read/)
  t.after(transcriptTool.register({
    id: "deploy", noun: ["deploy", "deploys"], match: step => step.name === "Deploy", hasBody: () => true,
    title: () => ({ label: "Deployed", subject: "web" }),
    component: ({ step }) => createElement("p", null, `Rolled out ${step.details?.output ?? "nothing"}`),
  }))
  const html = render()
  assert.match(html, /1 deploy, 1 read/)
  assert.match(html, /Deployed <code>web<\/code>/)
  assert.match(html, /<p>Rolled out 3 pods<\/p>/)
  assert.match(html, /Read <code>app.ts/)
  // A renderer decides for itself whether a call opens to anything, so one with no details still shows its body.
  const bare: ToolStep = { id: "n", name: "Deploy", state: "done" }
  for (const tools of [[bare], [bare, read]]) {
    assert.match(open({ tools, omitted: 0, running: false }), /<p>Rolled out nothing<\/p>/)
  }
  // And one that says a call opens to nothing is not drawn, alone beside reasoning or in a group.
  t.after(transcriptTool.register({
    id: "quiet", noun: ["ping", "pings"], match: step => step.name === "Ping", hasBody: () => false,
    title: () => ({ label: "Pinged" }), component: () => createElement("p", null, "Never shown"),
  }))
  const ping: ToolStep = { id: "p", name: "Ping", state: "done" }
  for (const tools of [[ping], [ping, read]]) {
    const quiet = open({ tools, omitted: 0, running: false, thought: "Checking." })
    assert.match(quiet, /Pinged/)
    assert.doesNotMatch(quiet, /Never shown/)
  }
})
