import { it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { HARNESSES, harnessForCommand, harnessInvocation } from "./harness-launch.js"

type CatalogEntry = {
  id: string; command: string; args: string[]; defaults?: { env?: Record<string, string> }
  commandAliases?: string[]; reusable?: boolean; prewarm?: boolean
}
// The file itself, so a list written anywhere else cannot stand in for it.
const catalog: CatalogEntry[] = JSON.parse(readFileSync(new URL("../../shared/src/harnesses.json", import.meta.url), "utf8"))

it("registers every harness in harnesses.json, and nothing else, with the launch values the file gives", () => {
  assert.ok(catalog.length > 0)
  assert.deepEqual(HARNESSES.list().map(harness => harness.id), catalog.map(entry => entry.id))
  for (const entry of catalog) {
    const harness = HARNESSES.get(entry.id)
    assert.deepEqual(harness?.launch, {
      executable: entry.command, args: entry.args, ...(entry.commandAliases?.length ? { aliases: entry.commandAliases } : {}),
    }, entry.id)
    assert.deepEqual([harness?.reusable ?? false, harness?.prewarm ?? false], [entry.reusable ?? false, entry.prewarm ?? false], entry.id)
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
  assert.deepEqual(catalog.flatMap(entry => [entry.command, ...entry.commandAliases ?? []]).sort(), Object.keys(before).sort())
  assert.equal(harnessInvocation("bash"), undefined)
  assert.equal(harnessInvocation("claude-code"), undefined)
})

it("finds a harness by its command or by another name harnesses.json gives that command", () => {
  for (const entry of catalog) {
    for (const command of [entry.command, ...entry.commandAliases ?? []]) {
      assert.equal(harnessForCommand(command)?.id, entry.id, command)
      assert.deepEqual(harnessInvocation(command), { executable: command, args: entry.args }, command)
    }
  }
  assert.equal(harnessForCommand("claude-agent-acp")?.id, "claude-code")
  assert.equal(harnessForCommand("moyai-smoke-no-harness"), undefined)
})

it("keeps and prewarms exactly the processes the runner did before the catalog said so", () => {
  const commands = catalog.flatMap(entry => [entry.command, ...entry.commandAliases ?? []]).sort()
  assert.deepEqual(commands.filter(command => harnessForCommand(command)?.reusable), ["claude-agent-acp", "claude-code-acp", "codex-acp"])
  assert.deepEqual(commands.filter(command => harnessForCommand(command)?.prewarm), ["claude-agent-acp", "claude-code-acp", "codex-acp", "hermes"])
})

it("hands out launch arguments the caller can change without changing the next launch", () => {
  harnessInvocation("hermes")?.args.push("--unsafe")

  assert.deepEqual(harnessInvocation("hermes"), { executable: "hermes", args: ["acp"] })
})
