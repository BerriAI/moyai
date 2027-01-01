import assert from "node:assert/strict"
import test from "node:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { SessionActivity } from "../src/components/SessionActivity"
import { workspaceRelativePath } from "../src/components/artifactTabs"
import { createSessionTimeline, selectLiveActivity, type ToolStep } from "../src/components/sessionTimeline"
import { transcriptTool } from "../src/components/transcriptTool"

const command: ToolStep = { id: "a", name: "Run command", state: "pending", details: { command: "npm test", output: "Running specs" } }
const read: ToolStep = { id: "b", name: "Read", state: "done", details: { path: "src/app.ts" } }

test("one click reveals the command and its live output only once", () => {
  const html = renderToStaticMarkup(createElement(SessionActivity, {
    tools: [command], omitted: 0, running: true, active: true, thought: "Checking specs.",
  }))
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

test("compact groups expose named files, failed commands, reasoning and plans on demand", () => {
  const html = renderToStaticMarkup(createElement(SessionActivity, {
    tools: [read, { ...command, state: "failed", details: { command: "npm test", stderr: "Missing dependency", exitCode: 1 } }],
    omitted: 0, running: false, thought: "Check the package.", plan: [{ content: "Run tests", status: "in_progress" }],
    reasoningTokens: 355,
  }))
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

test("read and edited files open from the drilldown when they are in the workspace", () => {
  const render = (step: ToolStep, onOpenFile?: () => void) => renderToStaticMarkup(createElement(SessionActivity, {
    tools: [step], omitted: 0, running: false, onOpenFile,
  }))
  const at = (path: string, name = "Read"): ToolStep => ({ id: path, name, state: "done", details: { path } })
  const open = () => {}
  assert.match(render(at("/workspace/b-rows.png"), open), /<button[^>]*title="Open \/workspace\/b-rows.png"/)
  assert.match(render({ id: "e", name: "Edit", state: "done", details: { edits: [{ path: "/workspace/src/app.ts", oldText: "a", newText: "b" }] } }, open),
    /<button[^>]*title="Open \/workspace\/src\/app.ts"/)
  for (const step of [at("/tmp/shot.png"), at("src/app.ts"), at("/workspace/src", "Search")]) assert.doesNotMatch(render(step, open), /<button/)
  assert.doesNotMatch(render(at("/workspace/b-rows.png")), /<button/)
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
  const render = () => renderToStaticMarkup(createElement(SessionActivity, { tools: [deploy, read], omitted: 0, running: false }))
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
    assert.match(renderToStaticMarkup(createElement(SessionActivity, { tools, omitted: 0, running: false })), /<p>Rolled out nothing<\/p>/)
  }
  // And one that says a call opens to nothing is not drawn, alone beside reasoning or in a group.
  t.after(transcriptTool.register({
    id: "quiet", noun: ["ping", "pings"], match: step => step.name === "Ping", hasBody: () => false,
    title: () => ({ label: "Pinged" }), component: () => createElement("p", null, "Never shown"),
  }))
  const ping: ToolStep = { id: "p", name: "Ping", state: "done" }
  for (const tools of [[ping], [ping, read]]) {
    const quiet = renderToStaticMarkup(createElement(SessionActivity, { tools, omitted: 0, running: false, thought: "Checking." }))
    assert.match(quiet, /Pinged/)
    assert.doesNotMatch(quiet, /Never shown/)
  }
})
