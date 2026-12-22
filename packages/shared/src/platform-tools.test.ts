import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
  PLATFORM_TOOLS_CATALOG,
  PlatformToolCatalogSchema,
  resolveAllowedPlatformTools,
} from "./platform-tools.js"

describe("platform tools JSON catalog", () => {
  it("parses the declarative JSON catalog with all platform feature groups", () => {
    const parsed = PlatformToolCatalogSchema.parse(PLATFORM_TOOLS_CATALOG)
    assert.equal(parsed.version, "1.0")
    assert.deepEqual(Object.keys(parsed.features).sort(), ["api", "automations", "bots", "outcomes", "schedules", "sessions"])
    assert.ok(parsed.features.automations.tools.some((t) => t.name === "create_automation" && t.access === "write"))
    assert.ok(parsed.features.automations.tools.some((t) => t.name === "list_automations" && t.access === "read"))
  })

  it("grants interactive_user read and write access to automations", () => {
    const resolved = resolveAllowedPlatformTools("interactive_user")
    assert.equal(resolved.features.automations.read, true)
    assert.equal(resolved.features.automations.write, true)
    for (const tool of ["list_automations", "create_automation", "update_automation", "delete_automation", "run_automation"]) {
      assert.ok(resolved.allowedTools.includes(tool), `expected ${tool} to be allowed`)
    }
  })

  it("restricts bot and background callers to read-only automation tools", () => {
    for (const role of ["bot", "background"] as const) {
      const resolved = resolveAllowedPlatformTools(role)
      assert.equal(resolved.features.automations.read, true)
      assert.equal(resolved.features.automations.write, false)
      assert.ok(resolved.allowedTools.includes("list_automations"))
      for (const mutator of ["create_automation", "update_automation", "delete_automation", "run_automation"]) {
        assert.ok(!resolved.allowedTools.includes(mutator), `expected ${mutator} to be denied for ${role}`)
      }
    }
  })

  it("honors explicit enabledFeatures subsets", () => {
    const resolved = resolveAllowedPlatformTools("interactive_user", new Set(["automations"]))
    assert.deepEqual(resolved.allowedFeatures, ["automations"])
    assert.ok(resolved.allowedTools.includes("create_automation"))
    assert.ok(!resolved.allowedTools.includes("create_session"))
    assert.ok(!resolved.allowedTools.includes("delegate_to_bot"))
  })
  it("lets every caller read outcomes but only bots and background turns write them", () => {
    const writers = ["define_metric", "record_metric", "upsert_dashboard", "post_feed"]
    const person = resolveAllowedPlatformTools("interactive_user")
    for (const tool of ["list_outcomes", "outcome_state", "read_feed"]) assert.ok(person.allowedTools.includes(tool))
    for (const tool of writers) assert.ok(!person.allowedTools.includes(tool), `expected ${tool} to be denied for people`)
    for (const role of ["bot", "background"] as const) {
      const resolved = resolveAllowedPlatformTools(role)
      for (const tool of writers) assert.ok(resolved.allowedTools.includes(tool), `expected ${tool} for ${role}`)
    }
  })
  it("gives the Moyai API tools only to people's own interactive turns", () => {
    for (const tool of ["moyai_api", "moyai_api_routes"]) {
      assert.ok(resolveAllowedPlatformTools("interactive_user").allowedTools.includes(tool))
      for (const role of ["bot", "background"] as const) {
        assert.ok(!resolveAllowedPlatformTools(role).allowedTools.includes(tool), `expected ${tool} to be denied for ${role}`)
      }
    }
  })
})
