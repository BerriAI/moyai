// Characterization tests for the launch facts the catalog publishes per built-in harness:
// the command line, the launch defaults, and which harnesses may keep a local sign-in.
import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { DEFAULT_HARNESSES, harnessDefaults, supportsLocalHarnessAuth } from "./catalog.js"

const LAUNCH: Record<string, { command: string; args: string[]; env: Record<string, string>; settingsFile?: string; localAuth: boolean }> = {
  "claude-code": {
    command: "claude-code-acp", args: [], settingsFile: ".claude/settings.json", localAuth: true,
    env: { MCP_TOOL_TIMEOUT: "900000", CLAUDE_CODE_EFFORT_LEVEL: "medium", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" },
  },
  codex: {
    command: "codex-acp", args: [], localAuth: true,
    env: { CODEX_CONFIG: '{"sandbox_workspace_write":{"network_access":true}}' },
  },
  hermes: { command: "hermes", args: ["acp"], env: {}, localAuth: false },
  antigravity: { command: "agy", args: ["acp"], env: {}, localAuth: true },
  opencode: { command: "opencode", args: ["acp"], env: {}, localAuth: false },
  pi: { command: "pi-acp", args: [], env: {}, localAuth: false },
  copilot: { command: "copilot", args: ["--acp"], env: { COPILOT_AUTO_UPDATE: "false" }, localAuth: true },
  custom: { command: "moyai-custom-acp", args: [], env: {}, localAuth: false },
}

describe("built-in harness launch catalog", () => {
  it("lists exactly the eight built-in harnesses, in order", () => {
    assert.deepEqual(DEFAULT_HARNESSES.map(harness => harness.id), Object.keys(LAUNCH))
  })

  for (const [id, expected] of Object.entries(LAUNCH)) {
    const harness = () => DEFAULT_HARNESSES.find(harness => harness.id === id)!

    it(`${id} launches as ${[expected.command, ...expected.args].join(" ")} over ACP`, () => {
      const { command, args, adapterType, settingsFile } = harness()
      assert.deepEqual({ command, args, adapterType, settingsFile },
        { command: expected.command, args: expected.args, adapterType: "acp", settingsFile: expected.settingsFile })
    })

    it(`${id} defaults to yolo with ${Object.keys(expected.env).join(", ") || "no"} launch variables`, () => {
      assert.deepEqual(harnessDefaults(id), { permissionMode: "yolo", env: expected.env })
      assert.deepEqual(harness().defaults, harnessDefaults(id))
    })

    it(`${id} ${expected.localAuth ? "may" : "may not"} keep an existing local sign-in`, () => {
      assert.equal(supportsLocalHarnessAuth(harness()), expected.localAuth)
      // A different command line under the same id never qualifies.
      assert.equal(supportsLocalHarnessAuth({ ...harness(), args: [...expected.args, "--extra"] }), false)
      assert.equal(supportsLocalHarnessAuth({ ...harness(), command: "moyai-custom-acp" }), false)
    })
  }

  it("claude-code may keep a local sign-in under the adapter's upstream command name too", () => {
    const claude = DEFAULT_HARNESSES.find(harness => harness.id === "claude-code")!
    assert.equal(supportsLocalHarnessAuth({ ...claude, command: "claude-agent-acp" }), true)
  })

  it("an id outside the catalog gets the built-in defaults and no local sign-in", () => {
    assert.deepEqual(harnessDefaults("not-a-harness"), { permissionMode: "yolo", env: {} })
    for (const id of ["not-a-harness", "__proto__", "constructor"]) {
      assert.equal(supportsLocalHarnessAuth({ id, command: "claude-code-acp", args: [] }), false, id)
    }
  })
})
