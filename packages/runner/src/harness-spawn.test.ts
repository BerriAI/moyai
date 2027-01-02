import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { it } from "node:test"
import {
  HARNESS_SPAWN_IDS, harnessIdEnvironment, harnessPrewarmProfile, harnessSpawnEnvironment, type HarnessSpawnContext,
} from "./harness-spawn.js"

// The file itself, so a list written anywhere else cannot stand in for it.
const catalog: { id: string; command: string; commandAliases?: string[]; defaults?: { env?: Record<string, string> } }[] =
  JSON.parse(readFileSync(new URL("../../shared/src/harnesses.json", import.meta.url), "utf8"))

const context: HarnessSpawnContext = {
  model: "gpt-5.4", gateway: "https://gateway.test/v1", gatewayKey: "key",
  moyaiGateway: false, relay: false, ask: false, overrides: {},
}
const spawned = (command: string, overrides: Partial<HarnessSpawnContext> = {}) =>
  harnessSpawnEnvironment(command, { BASE: "1" }, { ...context, ...overrides })

it("gives spawn behaviour only to harnesses harnesses.json lists", () => {
  const ids = catalog.map(entry => entry.id)
  for (const id of HARNESS_SPAWN_IDS) assert.ok(ids.includes(id), id)
})

it("adds only a harness's own variables to the environment every harness gets", () => {
  assert.deepEqual(spawned("claude-code-acp", { moyaiGateway: true, relay: true }), { BASE: "1" })
  assert.deepEqual(spawned("claude-agent-acp", { moyaiGateway: true, relay: true }), { BASE: "1" })
  assert.deepEqual(spawned("moyai-custom-acp", { moyaiGateway: true, relay: true }), { BASE: "1" })
  assert.deepEqual(spawned("hermes"), { BASE: "1" })
  assert.deepEqual(spawned("hermes", { moyaiGateway: true }), { BASE: "1", CUSTOM_BASE_URL: context.gateway })
  assert.deepEqual(spawned("agy"), { BASE: "1" })
  assert.deepEqual(spawned("agy", { relay: true }), { BASE: "1", GOOGLE_GEMINI_BASE_URL: "https://gateway.test" })
  assert.deepEqual(spawned("copilot"), {
    BASE: "1", COPILOT_PROVIDER_BASE_URL: context.gateway, COPILOT_PROVIDER_BEARER_TOKEN: "key", COPILOT_MODEL: "gpt-5.4",
  })
  assert.deepEqual(spawned("codex-acp"), { BASE: "1" })
  assert.deepEqual(JSON.parse(spawned("codex-acp", { moyaiGateway: true, model: "anthropic/claude-fable-5" }).CODEX_CONFIG!), {
    model_context_window: 200_000, model_auto_compact_token_limit: 170_000,
  })
})

it("gives OpenCode a generated config unless the turn or the runner supplies one", () => {
  // A config in the developer's own environment counts as supplied, so it is set aside here.
  const own = process.env.OPENCODE_CONFIG_CONTENT
  delete process.env.OPENCODE_CONFIG_CONTENT
  try {
    assert.equal(JSON.parse(spawned("opencode").OPENCODE_CONFIG_CONTENT!).model, "moyai/gpt-5.4")
    // No search provider can be chosen in a headless session, so the tool is left out.
    for (const ask of [false, true]) assert.equal(JSON.parse(spawned("opencode", { ask }).OPENCODE_CONFIG_CONTENT!).websearch, false)
    assert.deepEqual(spawned("opencode", { overrides: { OPENCODE_CONFIG_CONTENT: "{}" } }), { BASE: "1" })
    process.env.OPENCODE_CONFIG_CONTENT = "{}"
    assert.deepEqual(spawned("opencode"), { BASE: "1" })
  } finally {
    if (own === undefined) delete process.env.OPENCODE_CONFIG_CONTENT
    else process.env.OPENCODE_CONFIG_CONTENT = own
  }
})

it("gives Claude Code its MCP startup wait by the turn's harness id, on Moyai's gateway or a local sign-in only", () => {
  const byId = (id: string, env: NodeJS.ProcessEnv, moyaiGateway: boolean, localHarnessAuth: boolean) =>
    harnessIdEnvironment(id, env, { moyaiGateway, localHarnessAuth })
  const wait = { BASE: "1", CLAUDE_CODE_MCP_STARTUP_WAIT_MS: "500" }
  assert.deepEqual(byId("claude-code", { BASE: "1" }, true, false), wait)
  assert.deepEqual(byId("claude-code", { BASE: "1" }, false, true), wait)
  assert.deepEqual(byId("claude-code", { BASE: "1" }, false, false), { BASE: "1" })
  // A value the turn or the runner already set is kept, an empty one included.
  for (const set of ["2000", ""]) {
    assert.deepEqual(byId("claude-code", { CLAUDE_CODE_MCP_STARTUP_WAIT_MS: set }, true, true), { CLAUDE_CODE_MCP_STARTUP_WAIT_MS: set })
  }
  for (const id of ["codex", "hermes", "custom", "claude-code-acp", "not-a-harness", "__proto__", "constructor"]) {
    assert.deepEqual(byId(id, { BASE: "1" }, true, true), { BASE: "1" }, id)
  }
  // The catalog's own launch defaults never set it, so where the check sits among them does not matter.
  for (const entry of catalog) assert.equal(entry.defaults?.env?.CLAUDE_CODE_MCP_STARTUP_WAIT_MS, undefined, entry.id)
})

it("leaves a command that is not a harness exactly as it was given", () => {
  for (const command of ["moyai-smoke-no-harness", "bash", "hermes-acp", "__proto__", "constructor"]) {
    assert.deepEqual(spawned(command, { moyaiGateway: true, relay: true }), { BASE: "1" }, command)
    assert.equal(harnessPrewarmProfile(command, {}, "gpt-5.4", context.gateway), undefined, command)
  }
})

it("prewarms only Hermes from a generated profile, and a managed Hermes keeps its own", () => {
  const managed = { HERMES_MANAGED_DIR: "/managed" }
  for (const command of catalog.flatMap(entry => [entry.command, ...entry.commandAliases ?? []])) {
    assert.equal(harnessPrewarmProfile(command, managed, "gpt-5.4", context.gateway), undefined, command)
  }
})
