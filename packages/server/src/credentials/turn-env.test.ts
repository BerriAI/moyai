import assert from "node:assert/strict"
import test from "node:test"
import { MoyaiTurnEnv } from "./turn-env.js"

test("Moyai cannot add a new grant to the agent's environment", () => {
  assert.deepEqual(MoyaiTurnEnv.parse({ MOYAI_GIT_COMMITTER: "{}" }), { MOYAI_GIT_COMMITTER: "{}" })
  assert.throws(() => MoyaiTurnEnv.parse({ MOYAI_NEW_RELAY: "hunter2" }), error => {
    assert.match(String(error), /MOYAI_NEW_RELAY/)
    assert.doesNotMatch(String(error), /hunter2/)
    return true
  })
})
