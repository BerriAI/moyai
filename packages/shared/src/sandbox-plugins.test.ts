import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, it } from "node:test"
import {
  DEFAULT_SANDBOX_PLUGINS,
  SANDBOX_PLUGIN_ID_PATTERN,
  SandboxPluginIdSchema,
  parseSandboxPluginYaml,
  resolveSandboxPluginManifest,
  sandboxPluginToBlueprint,
} from "./sandbox-plugins.js"

const repoRoot = resolve(import.meta.dirname, "../../..")

describe("sandbox-plugins manifest & resolution", () => {
  it("uses the same plugin ID rules with the browser pattern flag and the API schema", () => {
    const browserPattern = new RegExp(`^(?:${SANDBOX_PLUGIN_ID_PATTERN})$`, "v")
    for (const [value, valid] of [
      ["a1", true],
      ["finance-", true],
      ["a".repeat(63), true],
      ["a".repeat(64), false],
      ["a", false],
      ["-finance", false],
      ["Finance", false],
    ] as const) {
      assert.equal(browserPattern.test(value), valid, value)
      assert.equal(SandboxPluginIdSchema.safeParse(value).success, valid, value)
    }
  })

  it("parses and validates the shipped ubuntu-dev, ubuntu-restricted, and starter-template manifests", () => {
    for (const rel of [
      "sandboxes/ubuntu-dev/sandbox.yaml",
      "sandboxes/ubuntu-restricted/sandbox.yaml",
      "sandboxes/starter-template/sandbox.yaml",
    ]) {
      const raw = readFileSync(resolve(repoRoot, rel), "utf8")
      const manifest = parseSandboxPluginYaml(raw)
      assert.equal(manifest.apiVersion, "moyai.ai/v1")
      assert.equal(manifest.kind, "SandboxPlugin")
      assert.ok(manifest.id.length >= 2)
    }
  })

  it("resolves config-only inheritance from a built-in template and merges env", () => {
    const base = DEFAULT_SANDBOX_PLUGINS.find(p => p.id === "ubuntu-restricted")
    assert.ok(base)
    const manifest = parseSandboxPluginYaml(`
apiVersion: moyai.ai/v1
kind: SandboxPlugin
id: finance-restricted
name: Finance (Non-Root)
extends: ubuntu-restricted
placement:
  runtimeClassName: gvisor
  nodePool: finance-pool
network:
  mode: restricted
  egressAllowlist:
    - internal-api.corp.local
lifecycle:
  cleanupMode: after_turn
env:
  CORP_REGION: us-west
`)
    const plugin = resolveSandboxPluginManifest(manifest, base, {
      source: "custom",
      repoUrl: "https://github.com/acme/finance-sandbox",
      commitSha: "a".repeat(40),
    })

    assert.equal(plugin.id, "finance-restricted")
    assert.equal(plugin.imageRef, base.imageRef)
    assert.equal(plugin.security.runAsRoot, false)
    assert.equal(plugin.security.allowSudo, false)
    assert.equal(plugin.placement.runtimeClassName, "gvisor")
    assert.equal(plugin.placement.nodePool, "finance-pool")
    assert.equal(plugin.network.mode, "restricted")
    assert.deepEqual(plugin.network.egressAllowlist, ["internal-api.corp.local"])
    assert.equal(plugin.lifecycle.cleanupMode, "after_turn")
    assert.equal(plugin.env.CORP_REGION, "us-west")
    assert.equal(plugin.env.MISE_DATA_DIR, "/workspace/.local/share/mise")

    const bp = sandboxPluginToBlueprint(plugin)
    assert.equal(bp.id, "finance-restricted")
    assert.equal(bp.pluginSource, "custom")
    assert.equal(bp.cleanupMode, "after_turn")
    assert.equal(bp.placement?.runtimeClassName, "gvisor")
    assert.deepEqual(bp.network?.egressAllowlist, ["internal-api.corp.local"])
  })

  it("rejects invalid plugin IDs and missing required fields", () => {
    assert.throws(() => parseSandboxPluginYaml("not: valid: [yaml"), /YAML|Expected|Invalid/i)
    assert.throws(
      () => parseSandboxPluginYaml(`
apiVersion: moyai.ai/v1
kind: SandboxPlugin
id: UPPER_CASE_BAD
name: Bad
`),
      /lowercase/i,
    )
  })
})
