import { it } from "node:test"
import assert from "node:assert/strict"
import { HarnessRegistry, builtinHarnesses } from "./harness.js"

it("returns a registered harness by id and lists harnesses in registration order", () => {
  const registry = new HarnessRegistry()
    .register({ id: "one", launch: { executable: "one-acp", args: [] } })
    .register({ id: "two", launch: { executable: "two", args: ["acp"] }, env: { TWO_MODE: "acp" } })

  assert.deepEqual(registry.get("two"), { id: "two", launch: { executable: "two", args: ["acp"] }, env: { TWO_MODE: "acp" } })
  assert.equal(registry.get("three"), undefined)
  assert.deepEqual(registry.list().map(harness => harness.id), ["one", "two"])
})

it("refuses a second harness with an id that is already registered", () => {
  const registry = new HarnessRegistry().register({ id: "one", launch: { executable: "one-acp", args: [] } })

  assert.throws(() => registry.register({ id: "one", launch: { executable: "other", args: [] } }), /already registered/)
  assert.equal(registry.get("one")?.launch.executable, "one-acp")
})

it("refuses a harness without an id or an executable", () => {
  const registry = new HarnessRegistry()

  assert.throws(() => registry.register({ id: "", launch: { executable: "one-acp", args: [] } }), /needs an id/)
  assert.throws(() => registry.register({ id: "one", launch: { executable: "", args: [] } }), /needs an executable/)
  assert.deepEqual(registry.list(), [])
})

it("keeps what it launches when the caller later changes the object it registered", () => {
  const args = ["acp"]
  const env = { MODE: "acp" }
  const registry = new HarnessRegistry().register({ id: "one", launch: { executable: "one", args }, env })
  args.push("--unsafe")
  env.MODE = "changed"

  assert.deepEqual(registry.get("one"), { id: "one", launch: { executable: "one", args: ["acp"] }, env: { MODE: "acp" } })
})

it("ships Claude Code and hands each caller its own registry", () => {
  const first = builtinHarnesses()
  first.register({ id: "mine", launch: { executable: "mine-acp", args: [] } })

  assert.deepEqual(first.get("claude-code")?.launch, { executable: "claude-code-acp", args: [] })
  assert.equal(builtinHarnesses().get("mine"), undefined)
})
