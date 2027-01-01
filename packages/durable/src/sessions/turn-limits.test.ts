import assert from "node:assert/strict"
import { it } from "node:test"
import { MAX_TURN_DURATION_MS, RUN_CREDENTIAL_TTL_MS } from "./turn-limits.js"

it("keeps a turn's credentials valid past the end of one activity window", () => {
  assert.equal(MAX_TURN_DURATION_MS, 24 * 60 * 60_000)
  assert.ok(RUN_CREDENTIAL_TTL_MS > MAX_TURN_DURATION_MS)
})
