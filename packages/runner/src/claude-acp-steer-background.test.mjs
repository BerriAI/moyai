import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import {
  armSteerBackgrounding,
  backgroundSteerBlockedTask,
  markSteerPromotedToolCall,
  steerHoldsTurnOpen,
  steerPromotedExitUpdate,
} from "./claude-acp-steer-background.mjs"

const OPT_IN = { _meta: { steering: { idleBehavior: "promptRequired", foregroundTasks: "background" } } }

function fixture(t, options = {}) {
  const calls = []
  const query = {
    backgroundTasks: t.mock.fn(async toolUseId => {
      calls.push(toolUseId)
      if (options.throw) throw new Error("background tasks are disabled")
      return true
    }),
  }
  const turn = { settled: false, steeredEchoes: new Set(["steer-uuid"]), steeredUuids: new Set(["steer-uuid"]) }
  const session = {
    query,
    turnQueue: [turn],
    liveBackgroundTasks: new Map([
      ["task-fg", { parentToolUseId: "toolu_fg", isSubagent: false, backgrounded: false }],
      ["task-bg", { parentToolUseId: "toolu_bg", isSubagent: false, backgrounded: true }],
      ["task-agent", { parentToolUseId: "toolu_agent", isSubagent: true, backgrounded: false }],
    ]),
  }
  const errors = []
  const logger = { error: message => errors.push(String(message)), log: () => {} }
  return { session, turn, query, calls, errors, logger }
}

test("an opted-in steer arms the turn, records the live foreground shells, and backgrounds them", t => {
  const f = fixture(t)
  armSteerBackgrounding(f.session, f.turn, OPT_IN, f.logger)
  assert.equal(f.turn.moyaiBackgroundsForegroundTasks, true)
  // Only the foreground shell is recorded: backgrounded tasks are not blocking,
  // and foreground subagents already hold the turn through the adapter's gate.
  assert.deepEqual([...f.turn.moyaiSteerPromoted.keys()], ["task-fg"])
  assert.equal(f.turn.moyaiSteerPromoted.get("task-fg").toolUseId, "toolu_fg")
  assert.deepEqual(f.calls, [undefined])
})

test("a steer without the opt-in leaves the turn and the query untouched", t => {
  const f = fixture(t)
  for (const params of [
    {},
    { _meta: {} },
    { _meta: { steering: { idleBehavior: "promptRequired" } } },
    { _meta: { steering: { foregroundTasks: "wait" } } },
    { _meta: { steering: null } },
    null,
    undefined,
  ]) armSteerBackgrounding(f.session, f.turn, params, f.logger)
  assert.equal("moyaiBackgroundsForegroundTasks" in f.turn, false)
  assert.equal("moyaiSteerPromoted" in f.turn, false)
  assert.deepEqual(f.calls, [])
})

test("arming survives a query without backgroundTasks and a refusing CLI", async t => {
  const f = fixture(t, { throw: true })
  armSteerBackgrounding(f.session, f.turn, OPT_IN, f.logger)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.turn.moyaiBackgroundsForegroundTasks, true)
  assert.equal(f.errors.length, 1)
  assert.match(f.errors[0], /disabled/)
  armSteerBackgrounding({ query: {}, turnQueue: [f.turn] }, f.turn, OPT_IN, f.logger)
  armSteerBackgrounding({ turnQueue: [f.turn] }, f.turn, OPT_IN, f.logger)
  assert.equal(f.errors.length, 1)
})

test("a foreground task that registers while the armed steer waits is backgrounded and recorded", t => {
  const f = fixture(t)
  armSteerBackgrounding(f.session, f.turn, OPT_IN, f.logger)
  backgroundSteerBlockedTask(f.session, { task_id: "task-late", tool_use_id: "toolu_late", is_backgrounded: false }, f.logger)
  assert.deepEqual(f.calls, [undefined, "toolu_late"])
  assert.equal(f.turn.moyaiSteerPromoted.get("task-late").toolUseId, "toolu_late")
  // A late subagent is backgrounded but holds through the adapter's own gate.
  backgroundSteerBlockedTask(f.session, { task_id: "task-sub", tool_use_id: "toolu_sub", subagent_type: "explore" }, f.logger)
  assert.deepEqual(f.calls, [undefined, "toolu_late", "toolu_sub"])
  assert.equal(f.turn.moyaiSteerPromoted.has("task-sub"), false)
})

test("tasks that are already backgrounded, nested in another task, or late are left alone", t => {
  const f = fixture(t)
  armSteerBackgrounding(f.session, f.turn, OPT_IN, f.logger)
  backgroundSteerBlockedTask(f.session, { task_id: "t", tool_use_id: "toolu_1", is_backgrounded: true }, f.logger)
  backgroundSteerBlockedTask(f.session, { task_id: "t", tool_use_id: "toolu_1", parent_task_id: "parent" }, f.logger)
  f.turn.steeredEchoes.clear() // the echo replay or a result consumed the steer
  backgroundSteerBlockedTask(f.session, { task_id: "t", tool_use_id: "toolu_2" }, f.logger)
  f.turn.steeredEchoes.add("second-steer")
  f.turn.settled = true
  backgroundSteerBlockedTask(f.session, { task_id: "t", tool_use_id: "toolu_3" }, f.logger)
  assert.deepEqual(f.calls, [undefined])
})

test("a task started under an unarmed steer or with no steer pending is left alone", t => {
  const f = fixture(t)
  backgroundSteerBlockedTask(f.session, { task_id: "t", tool_use_id: "toolu_1" }, f.logger)
  const unarmed = { query: f.query, turnQueue: [{ settled: false, steeredEchoes: new Set(["steer"]) }] }
  backgroundSteerBlockedTask(unarmed, { task_id: "t", tool_use_id: "toolu_1" }, f.logger)
  backgroundSteerBlockedTask({ query: f.query }, { task_id: "t", tool_use_id: "toolu_1" }, f.logger)
  assert.deepEqual(f.calls, [])
})

test("a promoted task holds the turn open until it leaves the registry", t => {
  const f = fixture(t)
  armSteerBackgrounding(f.session, f.turn, OPT_IN, f.logger)
  assert.equal(steerHoldsTurnOpen(f.session, f.turn), true)
  // endedPerLevel records do not hold, mirroring turnAwaitingSubagents.
  f.session.liveBackgroundTasks.get("task-fg").endedPerLevel = true
  assert.equal(steerHoldsTurnOpen(f.session, f.turn), false)
  delete f.session.liveBackgroundTasks.get("task-fg").endedPerLevel
  assert.equal(steerHoldsTurnOpen(f.session, f.turn), true)
  // The task settled: the registry entry is pruned and the hold releases.
  f.session.liveBackgroundTasks.delete("task-fg")
  assert.equal(steerHoldsTurnOpen(f.session, f.turn), false)
  // A settled or unarmed turn never holds.
  assert.equal(steerHoldsTurnOpen(f.session, { settled: false }), false)
  f.turn.settled = true
  f.turn.moyaiSteerPromoted.set("task-bg", { toolUseId: "toolu_bg" })
  assert.equal(steerHoldsTurnOpen(f.session, f.turn), false)
})

test("only a confirmed promotion's synthetic result is marked, and only once backgrounded", t => {
  const f = fixture(t)
  armSteerBackgrounding(f.session, f.turn, OPT_IN, f.logger)
  const notification = update => ({ sessionId: "s", update })
  const synthetic = notification({ sessionUpdate: "tool_call_update", toolCallId: "toolu_fg", status: "completed" })
  // The command won the race and finished in the foreground: no marker.
  assert.equal(markSteerPromotedToolCall(f.session, synthetic), synthetic)
  // The is_backgrounded flip precedes the synthetic result; now it marks.
  f.session.liveBackgroundTasks.get("task-fg").backgrounded = true
  const marked = markSteerPromotedToolCall(f.session, synthetic)
  assert.equal(marked.update._meta.moyaiSteerBackgrounded, true)
  assert.equal(marked.update.status, "completed")
  // Unrelated updates and tool calls pass through untouched.
  const other = notification({ sessionUpdate: "tool_call_update", toolCallId: "toolu_other" })
  assert.equal(markSteerPromotedToolCall(f.session, other), other)
  const start = notification({ sessionUpdate: "tool_call", toolCallId: "toolu_fg" })
  assert.equal(markSteerPromotedToolCall(f.session, start), start)
})

test("the task notification closes a confirmed promotion with real exit and output, once", async t => {
  const f = fixture(t)
  const dir = await mkdtemp(join(tmpdir(), "moyai-steer-exit-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const outputFile = join(dir, "task.output")
  await writeFile(outputFile, "line1\nBOOM\n\n[exited with code 3]\n")
  armSteerBackgrounding(f.session, f.turn, OPT_IN, f.logger)
  f.session.liveBackgroundTasks.get("task-fg").backgrounded = true
  markSteerPromotedToolCall(f.session, { sessionId: "s", update: { sessionUpdate: "tool_call_update", toolCallId: "toolu_fg" } })
  const failed = {
    task_id: "task-fg", status: "failed", output_file: outputFile,
    summary: 'Background command "boom" failed with exit code 3',
  }
  const close = await steerPromotedExitUpdate(f.session, "s", failed)
  assert.equal(close.update.toolCallId, "toolu_fg")
  assert.equal(close.update.status, "failed")
  assert.deepEqual(close.update._meta.terminal_exit, { terminal_id: "toolu_fg", exit_code: 3, signal: null })
  assert.equal(close.update._meta.terminal_output.data, "line1\nBOOM\n\n[exited with code 3]\n")
  assert.equal(close.update._meta.moyaiSteerBackgrounded, true)
  // A repeated notification must not close the call twice.
  assert.equal(await steerPromotedExitUpdate(f.session, "s", failed), null)
})

test("a completed notification closes with exit 0 and survives a missing output file", async t => {
  const f = fixture(t)
  armSteerBackgrounding(f.session, f.turn, OPT_IN, f.logger)
  f.session.liveBackgroundTasks.get("task-fg").backgrounded = true
  markSteerPromotedToolCall(f.session, { sessionId: "s", update: { sessionUpdate: "tool_call_update", toolCallId: "toolu_fg" } })
  const close = await steerPromotedExitUpdate(f.session, "s", {
    task_id: "task-fg", status: "completed", output_file: "/nonexistent/task.output",
    summary: 'Background command "ok" completed',
  })
  assert.equal(close.update.status, "completed")
  assert.deepEqual(close.update._meta.terminal_exit, { terminal_id: "toolu_fg", exit_code: 0, signal: null })
  assert.equal("terminal_output" in close.update._meta, false)
})

test("notifications for unpromoted or unconfirmed tasks close nothing", async t => {
  const f = fixture(t)
  assert.equal(await steerPromotedExitUpdate(f.session, "s", { task_id: "task-fg", status: "completed" }), null)
  armSteerBackgrounding(f.session, f.turn, OPT_IN, f.logger)
  // Promotion never confirmed: the command finished in the foreground.
  assert.equal(await steerPromotedExitUpdate(f.session, "s", { task_id: "task-fg", status: "completed" }), null)
})
