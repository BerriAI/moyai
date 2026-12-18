import assert from "node:assert/strict"
import { test } from "node:test"
import { personalSecretNamesLoader, savePersonalSecret } from "./personalSecrets.js"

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

test("save and removal reload authoritative names and ignore the delayed initial list", async () => {
  const responses: ((result: { names: string[] }) => void)[] = []
  const names: string[][] = []
  const loader = personalSecretNamesLoader(
    () => new Promise(resolve => { responses.push(resolve) }),
    value => names.push(value),
    () => assert.fail("Unexpected list failure"),
  )
  const initial = loader.reload()
  const change = async () => {}
  const save = savePersonalSecret(change, "NEW", "value", undefined, loader.reload)
  await Promise.resolve()
  responses[1]!({ names: ["NEW", "EXISTING"] })
  await save
  responses[0]!({ names: ["OLD"] })
  await initial
  const remove = savePersonalSecret(change, "NEW", null, undefined, loader.reload)
  await Promise.resolve()
  responses[2]!({ names: ["EXISTING"] })
  await remove
  assert.deepEqual(names, [["NEW", "EXISTING"], ["EXISTING"]])
})
