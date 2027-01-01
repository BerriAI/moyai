import { it } from "node:test"
import assert from "node:assert/strict"
import { Moyai } from "./index.js"

it("registers a harness on the instance it was called on, and returns that instance", () => {
  const moyai = new Moyai({ gateway: "https://gateway.example.test", apiKey: "key" })
  const definition = { id: "mine", launch: { executable: "my-acp", args: ["--stdio"] }, env: { MY_MODE: "fast" } }

  assert.equal(moyai.harness(definition).harness({ id: "bare", launch: { executable: "/opt/bare", args: [] } }), moyai)

  assert.deepEqual(moyai.harnesses.get("mine"), definition)
  assert.deepEqual(moyai.harnesses.list().map(harness => harness.id), ["mine", "bare"])
  assert.equal(new Moyai({ server: "https://moyai.example.test" }).harnesses.get("mine"), undefined)
})

it("refuses an id that is already registered and a definition without an id or executable", () => {
  const moyai = new Moyai({ server: "https://moyai.example.test" }).harness({ id: "mine", launch: { executable: "my-acp", args: [] } })

  assert.throws(() => moyai.harness({ id: "mine", launch: { executable: "other", args: [] } }), /already registered/)
  assert.throws(() => moyai.harness({ id: "", launch: { executable: "my-acp", args: [] } }), /needs an id/)
  assert.throws(() => moyai.harness({ id: "other", launch: { executable: "", args: [] } }), /needs an executable/)
  assert.equal(moyai.harnesses.get("mine")?.launch.executable, "my-acp")
})
