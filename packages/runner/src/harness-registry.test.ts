import { it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { HARNESSES, harnessInvocation } from "./harness-launch.js"

type CatalogEntry = { id: string; command: string; args: string[]; defaults?: { env?: Record<string, string> } }
// The file itself, so a list written anywhere else cannot stand in for it.
const catalog: CatalogEntry[] = JSON.parse(readFileSync(new URL("../../shared/src/harnesses.json", import.meta.url), "utf8"))

it("registers every harness in harnesses.json, and nothing else, with the launch values the file gives", () => {
  assert.ok(catalog.length > 0)
  assert.deepEqual(HARNESSES.list().map(harness => harness.id), catalog.map(entry => entry.id))
  for (const entry of catalog) {
    const harness = HARNESSES.get(entry.id)
    assert.deepEqual(harness?.launch, { executable: entry.command, args: entry.args }, entry.id)
    assert.deepEqual(harness?.env, entry.defaults?.env, entry.id)
  }
})

it("allows exactly the commands the runner launched before the registry, with the same arguments", () => {
  const before: Record<string, string[]> = {
    "claude-agent-acp": [], "claude-code-acp": [], "codex-acp": [], hermes: ["acp"], agy: ["acp"],
    opencode: ["acp"], "pi-acp": [], copilot: ["--acp"], "moyai-custom-acp": [],
  }
  for (const [command, args] of Object.entries(before)) {
    assert.deepEqual(harnessInvocation(command), { executable: command, args }, command)
  }
  assert.deepEqual([...catalog.map(entry => entry.command), "claude-agent-acp"].sort(), Object.keys(before).sort())
  assert.equal(harnessInvocation("bash"), undefined)
  assert.equal(harnessInvocation("claude-code"), undefined)
})

it("hands out launch arguments the caller can change without changing the next launch", () => {
  harnessInvocation("hermes")?.args.push("--unsafe")

  assert.deepEqual(harnessInvocation("hermes"), { executable: "hermes", args: ["acp"] })
})
