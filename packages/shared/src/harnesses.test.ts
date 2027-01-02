import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { DEFAULT_HARNESSES, harnessDefaults } from "./catalog.js"

describe("harness catalog (harnesses.json)", () => {
  it("gives every built-in harness explicit defaults, defaulting to yolo", () => {
    assert.ok(DEFAULT_HARNESSES.length > 0)
    for (const harness of DEFAULT_HARNESSES) {
      assert.ok(harness.defaults, `${harness.id} has no defaults block`)
      assert.equal(harness.defaults.permissionMode, "yolo", `${harness.id} should default to yolo`)
    }
    assert.equal(new Set(DEFAULT_HARNESSES.map(harness => harness.id)).size, DEFAULT_HARNESSES.length)
  })

  it("disables Claude Code auto-memory by default", () => {
    assert.equal(harnessDefaults("claude-code").env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, "1")
  })

  it("keeps launch env defaults in the catalog and falls back for unknown harnesses", () => {
    assert.deepEqual(harnessDefaults("claude-code").env, {
      MCP_TOOL_TIMEOUT: "900000", CLAUDE_CODE_EFFORT_LEVEL: "medium", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
    })
    assert.deepEqual(JSON.parse(harnessDefaults("codex").env.CODEX_CONFIG!), { sandbox_workspace_write: { network_access: true } })
    assert.deepEqual(harnessDefaults("not-a-harness"), { permissionMode: "yolo", env: {} })
  })
})
