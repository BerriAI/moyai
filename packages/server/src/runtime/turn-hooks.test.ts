import assert from "node:assert/strict"
import test from "node:test"
import type { Run, Session } from "@moyai/shared"
import { WorkspaceAccessRevoked } from "../workspace/messages.js"
import { createTurnHooks, workspaceForTurn, type TurnHookPayload } from "./turn-hooks.js"

const turn = (): TurnHookPayload => ({
  session: { id: "sess-1" } as Session, run: { id: "run-1" } as Run,
  actor: { userId: "u1", teamId: null, interactive: true }, source: { kind: "slack" },
})

test("a turn with no before hook runs without a workspace grant", async () => {
  assert.equal(await workspaceForTurn(createTurnHooks(), turn()), undefined)
})

test("a before(\"turn\") hook supplies the workspace grant and sees the turn it is for", async () => {
  const hooks = createTurnHooks()
  const seen: unknown[] = []
  hooks.before("turn", payload => {
    seen.push(payload.run.id, payload.source)
    return { ...payload, workspace: { slackToken: "xoxb-test", instructions: "use the thread" } }
  })
  assert.deepEqual(await workspaceForTurn(hooks, turn()), { slackToken: "xoxb-test", instructions: "use the thread" })
  assert.deepEqual(seen, ["run-1", { kind: "slack" }])
})

test("a before(\"turn\") hook that throws blocks the turn with its own error", async () => {
  const hooks = createTurnHooks()
  hooks.before("turn", () => { throw new WorkspaceAccessRevoked() })
  hooks.before("turn", payload => ({ ...payload, workspace: { instructions: "never reached" } }))
  await assert.rejects(workspaceForTurn(hooks, turn()), WorkspaceAccessRevoked)
})
