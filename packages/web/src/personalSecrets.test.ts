import assert from "node:assert/strict"
import { test } from "node:test"
import { savePersonalSecret } from "./personalSecrets.js"

test("keeps the secret form intact until a save succeeds", async () => {
  let resets = 0
  const reset = () => { resets++ }
  await assert.rejects(savePersonalSecret(async () => { throw new Error("Save failed") }, "EXAMPLE", "value", reset), /Save failed/)
  assert.equal(resets, 0)
  let complete!: () => void
  const saved = new Promise<void>(resolve => { complete = resolve })
  const pending = savePersonalSecret(() => saved, "EXAMPLE", "value", reset)
  assert.equal(resets, 0)
  complete()
  await pending
  assert.equal(resets, 1)
})
