import assert from "node:assert/strict"
import test from "node:test"
import { acceptsSubmission, composerBlocked, composerControls, submissionRefusal, submissionRefusalStands } from "../src/components/composerState"

const idle = { running: false, busy: false, submitting: false, checkpointing: false, queuesFollowUps: true }
const noQueue = { ...idle, queuesFollowUps: false }
const unknownQueue = { ...idle, queuesFollowUps: undefined }

test("submits a follow-up while running when queue support is still unknown, letting the server decide", () => {
  assert.equal(acceptsSubmission("also update the docs", { ...unknownQueue, running: true }), true)
})

test("keeps Send visible while running when queue support is still unknown", () => {
  const controls = composerControls("queued follow-up", { ...unknownQueue, running: true })
  assert.deepEqual(controls.stop, { visible: true, disabled: false })
  assert.deepEqual(controls.send, { visible: true, disabled: false })
})

test("explains a refused follow-up while running without queue support instead of staying silent", () => {
  const refusal = submissionRefusal("also update the docs", { ...noQueue, running: true })
  assert.ok(refusal)
  assert.match(refusal, /stop the task or wait/i)
})

test("gives no refusal reason when the submission is accepted or already evident in the UI", () => {
  assert.equal(submissionRefusal("hi", { ...idle, running: true }), null)
  assert.equal(submissionRefusal("hi", { ...unknownQueue, running: true }), null)
  assert.equal(submissionRefusal("hi", { ...noQueue, running: true }, true), null)
  assert.equal(submissionRefusal("   ", { ...noQueue, running: true }), null)
  assert.equal(submissionRefusal("hi", { ...noQueue, running: true, submitting: true }), null)
  assert.equal(submissionRefusal("hi", { ...noQueue, running: true, busy: true }), null)
})

test("composer with unknown queue support behaves normally while idle", () => {
  assert.equal(acceptsSubmission("hello", unknownQueue), true)
  const controls = composerControls("hello", unknownQueue)
  assert.equal(controls.stop.visible, false)
  assert.deepEqual(controls.send, { visible: true, disabled: false })
})

test("accepts a follow-up while a turn is running so it queues on the server", () => {
  assert.equal(acceptsSubmission("also update the docs", { ...idle, running: true }), true)
})

test("keeps Send usable alongside a visible Stop while a turn is running", () => {
  const controls = composerControls("queued follow-up", { ...idle, running: true })
  assert.deepEqual(controls.stop, { visible: true, disabled: false })
  assert.deepEqual(controls.send, { visible: true, disabled: false })
})

test("keeps Stop visible while a queued run is being interrupted", () => {
  const controls = composerControls("", { ...idle, running: true, busy: true })
  assert.deepEqual(controls.stop, { visible: true, disabled: true })
})

test("hides Stop when nothing is running or queued", () => {
  const controls = composerControls("hello", idle)
  assert.equal(controls.stop.visible, false)
  assert.deepEqual(controls.send, { visible: true, disabled: false })
})

test("still refuses empty, duplicate, busy, and checkpointing submissions", () => {
  assert.equal(acceptsSubmission("   ", { ...idle, running: true }), false)
  assert.equal(acceptsSubmission("hi", { ...idle, submitting: true }), false)
  assert.equal(acceptsSubmission("hi", { ...idle, running: true, submitting: true }), false)
  assert.equal(acceptsSubmission("hi", { ...idle, busy: true }), false)
  assert.equal(acceptsSubmission("hi", { ...idle, checkpointing: true }), false)
  assert.equal(composerControls("hi", { ...idle, checkpointing: true }).send.disabled, true)
})

test("keeps Stop usable while a queued follow-up is still sending", () => {
  const controls = composerControls("hi", { ...idle, running: true, submitting: true })
  assert.deepEqual(controls.stop, { visible: true, disabled: false })
  assert.deepEqual(controls.send, { visible: true, disabled: true })
})

test("refuses a foreground follow-up while running when the server cannot queue turns", () => {
  assert.equal(acceptsSubmission("also update the docs", { ...noQueue, running: true }), false)
})

test("replaces Send with Stop while running when the server cannot queue turns", () => {
  const controls = composerControls("draft", { ...noQueue, running: true })
  assert.deepEqual(controls.stop, { visible: true, disabled: false })
  assert.equal(controls.send.visible, false)
})

test("still delegates a bot background run while a turn runs without queuing", () => {
  assert.equal(acceptsSubmission("long task", { ...noQueue, running: true }, true), true)
  assert.equal(acceptsSubmission("long task", { ...noQueue, running: true, submitting: true }, true), false)
})

test("composer without queuing behaves normally while idle", () => {
  assert.equal(acceptsSubmission("hello", noQueue), true)
  const controls = composerControls("hello", noQueue)
  assert.equal(controls.stop.visible, false)
  assert.deepEqual(controls.send, { visible: true, disabled: false })
})

test("a surfaced queue refusal expires once the turn is no longer running or queued", () => {
  const refusing = { ...noQueue, running: true }
  assert.ok(submissionRefusal("also update the docs", refusing))
  assert.equal(submissionRefusalStands(refusing), true)
  assert.equal(submissionRefusalStands({ ...refusing, running: false }), false)
})

test("a surfaced queue refusal expires once the server no longer explicitly lacks queue support", () => {
  const refusing = { ...noQueue, running: true }
  assert.equal(submissionRefusalStands({ ...refusing, queuesFollowUps: undefined }), false)
  assert.equal(submissionRefusalStands({ ...refusing, queuesFollowUps: true }), false)
})

test("a surfaced queue refusal stands while its cause holds, even during in-flight actions", () => {
  const refusing = { ...noQueue, running: true }
  assert.equal(submissionRefusalStands({ ...refusing, busy: true }), true)
  assert.equal(submissionRefusalStands({ ...refusing, submitting: true }), true)
  assert.equal(submissionRefusalStands({ ...refusing, checkpointing: true }), true)
})

test("a refusal never expires at the moment it is issued", () => {
  for (const flags of [{ ...noQueue, running: true }, { ...unknownQueue, running: true }, { ...idle, running: true }, noQueue]) {
    if (submissionRefusal("follow-up", flags)) assert.equal(submissionRefusalStands(flags), true)
  }
})

test("blocked reflects in-flight work but never the running turn", () => {
  assert.equal(composerBlocked({ ...idle, running: true }), false)
  assert.equal(composerBlocked({ ...idle, busy: true }), true)
  assert.equal(composerBlocked({ ...idle, submitting: true }), true)
  assert.equal(composerBlocked({ ...idle, checkpointing: true }), true)
})
