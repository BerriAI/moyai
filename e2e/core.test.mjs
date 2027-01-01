import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { promisify } from "node:util"

// The script imports the built @moyai/core and nothing else from this repo.
test("a script runs one agent turn with @moyai/core alone", async () => {
  const script = fileURLToPath(new URL("../packages/core/examples/fake-turn.mjs", import.meta.url))
  const { stdout } = await promisify(execFile)(process.execPath, [script], { timeout: 30_000 })
  assert.equal(stdout, "Hello from the fake harness.\n[end_turn]\n")
})
