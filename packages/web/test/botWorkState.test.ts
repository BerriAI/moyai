import assert from "node:assert/strict"
import { test } from "node:test"
import type { BotActivity } from "@moyai/shared"
import { filterBotWork, workStatus } from "../src/components/botWorkState"

test("Work keeps automation approvals actionable and moves terminal runs out of the working filter", () => {
  const tasks: BotActivity["work"] = [
    { id: "delegated", title: "Review release", status: "queued", automationId: null, updatedAt: "" },
    { id: "schedule", title: "Account brief", status: "waiting_approval", automationId: "auto", updatedAt: "" },
    { id: "failed", title: "Check a build", status: "failed", automationId: null, updatedAt: "" },
    { id: "stopped", title: "Check tests", status: "interrupted", automationId: null, updatedAt: "" },
    { id: "draft", title: "Check a repo", status: "not_started", automationId: null, updatedAt: "" },
  ]
  assert.deepEqual(filterBotWork(tasks, "working").map(item => item.id), ["delegated", "schedule"])
  assert.deepEqual(filterBotWork(tasks, "done").map(item => item.id), ["failed", "stopped"])
  assert.deepEqual(filterBotWork(tasks, "all"), tasks)
  assert.equal(workStatus[tasks[1].status], "Needs approval")
})
