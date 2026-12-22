import assert from "node:assert/strict"
import { test } from "node:test"
import { personalSecretNamesLoader, savePersonalSecret, secretSettings } from "./personalSecrets.js"

test("keeps the secret form intact until a save succeeds", async () => {
  let resets = 0
  const reset = () => { resets++ }
  await assert.rejects(savePersonalSecret(async () => { throw new Error("Save failed") }, reset), /Save failed/)
  assert.equal(resets, 0)
  let complete!: () => void
  const saved = new Promise<void>(resolve => { complete = resolve })
  const pending = savePersonalSecret(() => saved, reset)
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
    value => names.push(value.names),
    () => assert.fail("Unexpected list failure"),
  )
  const initial = loader.reload()
  const change = async () => {}
  const save = savePersonalSecret(change, undefined, loader.reload)
  await Promise.resolve()
  responses[1]!({ names: ["NEW", "EXISTING"] })
  await save
  responses[0]!({ names: ["OLD"] })
  await initial
  const remove = savePersonalSecret(change, undefined, loader.reload)
  await Promise.resolve()
  responses[2]!({ names: ["EXISTING"] })
  await remove
  assert.deepEqual(names, [["NEW", "EXISTING"], ["EXISTING"]])
})

test("a secret's hosts accept pasted URLs and reject anything that is not a host", () => {
  const form = new FormData()
  form.set("hosts", "https://api.example.com/v1, *.example.com")
  form.set("type", "")
  assert.deepEqual(secretSettings(form), { hosts: ["api.example.com", "*.example.com"] })
  form.set("type", "database")
  form.set("hosts", "")
  assert.deepEqual(secretSettings(form), { hosts: [], type: "database" })
  form.set("hosts", "not a host!")
  assert.throws(() => secretSettings(form), /Enter hosts/)
})
