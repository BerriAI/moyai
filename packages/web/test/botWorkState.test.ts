import assert from "node:assert/strict"
import { test } from "node:test"
import { botState, groupBotWork, outcomeProgress, workStatus, type BotWork } from "../src/components/botWorkState"

test("work lands in exactly one group: open pull requests to review, live work, or finished", () => {
  const pr = (status: string) => [{ repository: "acme/app", prNumber: 1, branch: "fix", status }]
  const item = (id: string, status: BotWork["status"], pullRequests?: BotWork["pullRequests"]): BotWork =>
    ({ id, title: id, status, automationId: null, updatedAt: "", pullRequests })
  const groups = groupBotWork([
    item("queued", "queued"), item("asks", "waiting_approval"), item("draft", "not_started"),
    item("open", "completed", pr("open")), item("still-pushing", "running", pr("open")),
    item("merged", "completed", pr("merged")), item("failed", "failed"), item("stopped", "interrupted"),
  ])
  const ids = (work: BotWork[]) => work.map(row => row.id)
  assert.deepEqual(ids(groups.review), ["open"])
  assert.deepEqual(ids(groups.working), ["queued", "asks", "draft", "still-pushing"])
  assert.deepEqual(ids(groups.done), ["merged", "failed", "stopped"])
  assert.equal(workStatus.waiting_approval, "Needs approval")
})

test("a goal's progress comes only from its recorded numbers, in whichever direction it started", () => {
  const label = (values: number[], target: number | null) =>
    outcomeProgress("active", { target, points: values.map((value, day) => ({ date: `2026-12-0${day + 1}`, value })) }).label
  assert.equal(label([1.9, 0.9], 0.5), "Getting closer to target")
  assert.equal(label([1.9, 2.4], 0.5), "Moving away from target")
  assert.equal(label([10, 40], 50), "Getting closer to target")
  assert.equal(label([10, 4], 50), "Moving away from target")
  assert.equal(label([1.9, 0.3], 0.5), "Target reached")
  assert.equal(label([10, 60], 50), "Target reached")
  assert.equal(label([10, 10], 50), "No change yet")
  assert.equal(label([10], 50), "Not at target yet")
  assert.equal(label([10, 20], null), "No target set")
  assert.equal(label([], 50), "Not measured yet")
  assert.equal(outcomeProgress("active").label, "Not measured yet")
  assert.equal(outcomeProgress("paused").label, "Paused")
})

test("a bot's sidebar line puts a waiting approval ahead of running work", () => {
  assert.equal(botState([{ status: "running" }, { status: "waiting_approval" }]), "Needs you")
  assert.equal(botState([{ status: "idle" }, { status: "running" }]), "Working")
  assert.equal(botState([{ status: "checkpointing" }]), undefined)
  assert.equal(botState([{ status: "idle" }]), undefined)
})
