import assert from "node:assert/strict"
import { it, type TestContext } from "node:test"
import { type Client, WorkflowContinuedAsNewError, WorkflowNotFoundError } from "@temporalio/client"
import type { DeliveredTurn } from "../db/store.js"
import { startWorkflowReconciliation } from "./workflow-reconciliation.js"

function fixture(
  t: TestContext,
  describe: (runId?: string) => string,
  result: () => never,
) {
  t.mock.timers.enable({ apis: ["setInterval"] })
  const command: DeliveredTurn = { id: "command", sessionId: "session", runId: "turn", kind: "turn", workflowRunId: "original" }
  const failures: string[] = []
  const inspected: (string | undefined)[] = []
  const client = {
    workflow: {
      getHandle: (_sessionId: string, runId?: string) => ({
        describe: async () => {
          inspected.push(runId)
          return { status: { name: describe(runId) } }
        },
        result: async () => result(),
      }),
    },
  } as unknown as Client

  async function scan() {
    const stop = startWorkflowReconciliation({
      leaseDeliveredTurns: async () => [{ ...command }],
      advanceDeliveredTurnWorkflow: async (leased, successor) => {
        assert.equal(leased.workflowRunId, command.workflowRunId)
        command.workflowRunId = successor
        return true
      },
    }, {
      failClosedWorkflowTurn: async (_command, status) => { failures.push(status) },
    }, client, fn => fn())
    t.mock.timers.tick(5_000)
    await new Promise<void>(resolve => setImmediate(resolve))
    await stop()
  }
  return { command, failures, inspected, scan }
}

it("leaves the turn unfinished when the recorded execution can no longer be described", async t => {
  const { command, failures, scan } = fixture(t, runId => {
    if (runId === "original") throw new WorkflowNotFoundError("history expired", "session", runId)
    return "RUNNING"
  }, () => { throw new Error("unexpected result call") })

  await scan()

  assert.deepEqual(failures, [])
  assert.equal(command.workflowRunId, "original")
})

it("persists a Continue-As-New successor and resumes from it on the next scan", async t => {
  let successorStatus = "RUNNING"
  const { command, failures, inspected, scan } = fixture(t,
    runId => runId === "original" ? "CONTINUED_AS_NEW" : successorStatus,
    () => { throw new WorkflowContinuedAsNewError("continued", "successor") },
  )

  await scan()
  assert.equal(command.workflowRunId, "successor")
  assert.deepEqual(failures, [])

  successorStatus = "TERMINATED"
  await scan()
  assert.deepEqual(inspected, ["original", "successor", "successor"])
  assert.deepEqual(failures, ["TERMINATED"])
})
