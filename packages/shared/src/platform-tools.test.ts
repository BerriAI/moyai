import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
  moyaiApiErrorClassPattern,
  moyaiApiErrorStatus,
  orchestrationToolErrorClasses,
  PLATFORM_TOOLS_CATALOG,
  PlatformToolCatalogSchema,
  resolveAllowedPlatformTools,
} from "./platform-tools.js"

describe("platform tools JSON catalog", () => {
  it("declares the orchestration input validation class", () => {
    assert.ok(orchestrationToolErrorClasses.some(errorClass => String(errorClass) === "orchestration.invalid_input"))
  })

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
    const writers = ["set_outcome", "define_metric", "record_metric", "count_metric"]
    const person = resolveAllowedPlatformTools("interactive_user")
    for (const tool of ["list_outcomes", "outcome_state", "read_feed"]) assert.ok(person.allowedTools.includes(tool))
    for (const tool of writers) assert.ok(!person.allowedTools.includes(tool), `expected ${tool} to be denied for people`)
    for (const role of ["bot", "background"] as const) {
      const resolved = resolveAllowedPlatformTools(role)
      for (const tool of writers) assert.ok(resolved.allowedTools.includes(tool), `expected ${tool} for ${role}`)
    }
  })
  it("matches moyai_api error classes carrying method, route slug and HTTP status or a failed terminal", () => {
    for (const errorClass of [
      "orchestration.moyai_api.get.sessions_id.404",
      "orchestration.moyai_api.post.bots.500",
      "orchestration.moyai_api.post.bots_id_slack_channels.slack_channel_not_allowed.403",
      "orchestration.moyai_api.delete.automations_id.failed",
      "orchestration.moyai_api.put.unknown.failed",
      "orchestration.moyai_api.get.unknown.route_not_found.404",
      "orchestration.moyai_api.get.sessions_id.session_not_found.404",
      "orchestration.moyai_api.get.sessions_id.folder_not_found.404",
      "orchestration.moyai_api.get.sessions_id.file_not_found.404",
      "orchestration.moyai_api.get.sessions_id.bot_not_found.404",
      "orchestration.moyai_api.get.sessions_id.parent_session_not_found.404",
      "orchestration.moyai_api.get.sessions_id.project_not_found.404",
    ]) {
      assert.ok(moyaiApiErrorClassPattern.test(errorClass), errorClass)
    }
    for (const errorClass of [
      "orchestration.moyai_api.get.sessions_id.200",
      "orchestration.moyai_api.get.sessions_id.error",
      "orchestration.moyai_api.head.bots.404",
      "orchestration.moyai_api.get..failed",
      "orchestration.moyai_api.get." + "a".repeat(65) + ".404",
      "orchestration.moyai_api.post.bots.slack_channel_not_allowed.500",
      "orchestration.moyai_api.post.bots.unsanitized_cause.403",
      "orchestration.moyai_api.get.bots.unsanitized_cause.404",
      "orchestration.moyai_api.get.bots.bot_not_found.403",
      "orchestration.moyai_api.get.bots.slack_channel_not_allowed.404",
      "orchestration.operation_failed",
    ]) {
      assert.ok(!moyaiApiErrorClassPattern.test(errorClass), errorClass)
    }
  })

  it("extracts the HTTP status only from status-terminated moyai_api error classes", () => {
    assert.equal(moyaiApiErrorStatus("orchestration.moyai_api.get.sessions_id.404"), 404)
    assert.equal(moyaiApiErrorStatus("orchestration.moyai_api.post.bots.503"), 503)
    assert.equal(moyaiApiErrorStatus("orchestration.moyai_api.post.bots_id_slack_channels.slack_channel_not_allowed.403"), 403)
    assert.equal(moyaiApiErrorStatus("orchestration.moyai_api.get.unknown.route_not_found.404"), 404)
    assert.equal(moyaiApiErrorStatus("orchestration.moyai_api.get.bots.failed"), undefined)
    assert.equal(moyaiApiErrorStatus("orchestration.moyai_api.get.bots.200"), undefined)
    assert.equal(moyaiApiErrorStatus("orchestration.scope_denied"), undefined)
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
