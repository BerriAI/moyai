// Characterization tests for the platform tool catalog: the tools each feature
// ships and which caller roles may read or write each feature. They pin today's
// access table before the tools are registered through a plugin API.
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
  orchestrationToolErrorClasses,
  PLATFORM_TOOLS_CATALOG,
  PlatformCallerRoleSchema,
  PlatformFeatureIdSchema,
  PlatformToolCatalogSchema,
  PlatformToolSpecSchema,
  resolveAllowedPlatformTools,
  type PlatformCallerRole,
  type PlatformFeatureId,
  type PlatformToolCatalog,
} from "./platform-tools.js"

const ROLES: PlatformCallerRole[] = ["interactive_user", "bot", "background"]
const FEATURES: PlatformFeatureId[] = ["automations", "schedules", "sessions", "bots", "outcomes", "api"]

// Every shipped tool, in catalog order, with the access it needs.
const SHIPPED: Record<PlatformFeatureId, Array<[name: string, access: "read" | "write"]>> = {
  automations: [
    ["list_automations", "read"], ["create_automation", "write"], ["update_automation", "write"],
    ["delete_automation", "write"], ["run_automation", "write"],
  ],
  schedules: [
    ["schedule_task", "write"], ["watch", "write"], ["list_scheduled_tasks", "read"], ["cancel_scheduled_task", "write"],
    ["goal_create", "write"], ["goal_update", "write"], ["goal_status", "read"],
  ],
  sessions: [
    ["create_session", "write"], ["list_sessions", "read"], ["get_session", "read"], ["send_message", "write"],
    ["read_session", "read"], ["read_attached_file", "read"], ["interrupt_session", "write"], ["delete_session", "write"],
    ["set_session_title", "write"], ["set_needs_you", "write"], ["set_next_steps", "write"], ["set_result", "write"],
  ],
  bots: [["list_bots", "read"], ["delegate_to_bot", "write"]],
  outcomes: [
    ["list_outcomes", "read"], ["outcome_state", "read"], ["read_feed", "read"], ["set_outcome", "write"],
    ["define_metric", "write"], ["record_metric", "write"], ["count_metric", "write"],
  ],
  api: [["moyai_api_routes", "read"], ["moyai_api", "write"]],
}

// [read, write] per feature for each caller role.
const ACCESS: Record<PlatformCallerRole, Record<PlatformFeatureId, [read: boolean, write: boolean]>> = {
  interactive_user: {
    automations: [true, true], schedules: [true, true], sessions: [true, true], bots: [true, true], outcomes: [true, false], api: [true, true],
  },
  bot: {
    automations: [true, false], schedules: [true, true], sessions: [true, true], bots: [true, true], outcomes: [true, true], api: [false, false],
  },
  background: {
    automations: [true, false], schedules: [true, true], sessions: [true, true], bots: [true, true], outcomes: [true, true], api: [false, false],
  },
}

const names = (feature: PlatformFeatureId, keep: (access: "read" | "write") => boolean) =>
  SHIPPED[feature].filter(([, access]) => keep(access)).map(([name]) => name)

describe("platform tool catalog access table", () => {
  it("knows exactly three caller roles and six features", () => {
    assert.deepEqual(PlatformCallerRoleSchema.options, ROLES)
    assert.deepEqual(PlatformFeatureIdSchema.options, FEATURES)
    assert.deepEqual(Object.keys(PLATFORM_TOOLS_CATALOG.features), FEATURES)
    for (const role of ["admin", "user", ""]) assert.equal(PlatformCallerRoleSchema.safeParse(role).success, false, role)
  })

  it("ships each tool once, under one feature, with a fixed read or write access", () => {
    for (const feature of FEATURES) {
      assert.deepEqual(PLATFORM_TOOLS_CATALOG.features[feature].tools.map(tool => [tool.name, tool.access]), SHIPPED[feature], feature)
    }
    const all = FEATURES.flatMap(feature => SHIPPED[feature].map(([name]) => name))
    assert.equal(new Set(all).size, all.length)
    assert.equal(all.length, 35)
  })

  it("names the roles that may read and write each feature", () => {
    for (const feature of FEATURES) {
      const spec = PLATFORM_TOOLS_CATALOG.features[feature]
      assert.deepEqual(spec.readAllowed, ROLES.filter(role => ACCESS[role][feature][0]), `${feature} readers`)
      assert.deepEqual(spec.writeAllowed, ROLES.filter(role => ACCESS[role][feature][1]), `${feature} writers`)
    }
  })

  for (const role of ROLES) {
    it(`resolves ${role} to the read and write tools its role allows, feature by feature`, () => {
      const resolved = resolveAllowedPlatformTools(role)
      assert.equal(resolved.role, role)
      assert.equal(resolved.version, "1.0")
      assert.deepEqual(Object.keys(resolved.features), FEATURES)
      const expected: string[] = []
      for (const feature of FEATURES) {
        const [read, write] = ACCESS[role][feature]
        const entry = resolved.features[feature]
        assert.equal(entry.read, read, `${feature} read`)
        assert.equal(entry.write, write, `${feature} write`)
        assert.equal(entry.label, PLATFORM_TOOLS_CATALOG.features[feature].label)
        assert.equal(entry.description, PLATFORM_TOOLS_CATALOG.features[feature].description)
        const allowed = names(feature, access => (access === "write" ? write : read))
        assert.deepEqual(entry.tools.map(tool => tool.name), allowed, feature)
        expected.push(...allowed)
      }
      // One flat list, in feature order then catalog order.
      assert.deepEqual(resolved.allowedTools, expected)
      assert.deepEqual(resolved.allowedFeatures, FEATURES.filter(feature => ACCESS[role][feature][0] || ACCESS[role][feature][1]))
    })
  }

  it("refuses bot and background callers every tool a person's own turn alone may use", () => {
    const person = new Set(resolveAllowedPlatformTools("interactive_user").allowedTools)
    const personOnly = ["create_automation", "update_automation", "delete_automation", "run_automation", "moyai_api_routes", "moyai_api"]
    for (const role of ["bot", "background"] as const) {
      const allowed = new Set(resolveAllowedPlatformTools(role).allowedTools)
      assert.deepEqual([...person].filter(tool => !allowed.has(tool)), personOnly, role)
      // The only tools a person's own turn lacks are the outcome writes.
      assert.deepEqual([...allowed].filter(tool => !person.has(tool)), ["set_outcome", "define_metric", "record_metric", "count_metric"], role)
    }
    assert.deepEqual(resolveAllowedPlatformTools("bot").allowedTools, resolveAllowedPlatformTools("background").allowedTools)
  })

  it("allows nothing outside the enabled features, while still describing every feature", () => {
    const none = resolveAllowedPlatformTools("interactive_user", new Set())
    assert.deepEqual(none.allowedFeatures, [])
    assert.deepEqual(none.allowedTools, [])
    assert.deepEqual(Object.keys(none.features), FEATURES)
    for (const feature of FEATURES) {
      assert.deepEqual({ ...none.features[feature], label: undefined, description: undefined },
        { label: undefined, description: undefined, read: false, write: false, tools: [] }, feature)
    }

    const some = resolveAllowedPlatformTools("bot", new Set<PlatformFeatureId>(["sessions", "automations", "api"]))
    // Enabling a feature never widens what the role may do in it.
    assert.deepEqual(some.allowedFeatures, ["automations", "sessions"])
    assert.deepEqual(some.allowedTools, ["list_automations", ...SHIPPED.sessions.map(([name]) => name)])
    assert.deepEqual(some.features.bots, { ...some.features.bots, read: false, write: false, tools: [] })
  })

  it("resolves against a supplied catalog, giving read and write access independently", () => {
    const feature = (tools: PlatformToolCatalog["features"]["api"]["tools"], readAllowed: PlatformCallerRole[], writeAllowed: PlatformCallerRole[]) =>
      ({ label: "Feature", description: "A feature.", readAllowed, writeAllowed, tools })
    const empty = feature([], [], [])
    const catalog = PlatformToolCatalogSchema.parse({
      version: "test",
      features: {
        automations: empty, schedules: empty, bots: empty, outcomes: empty, api: empty,
        sessions: feature([
          { name: "peek", access: "read", description: "Read." },
          { name: "poke", access: "write", description: "Write." },
        ], ["bot"], ["background"]),
      },
    })

    const reader = resolveAllowedPlatformTools("bot", undefined, catalog)
    assert.equal(reader.version, "test")
    assert.deepEqual(reader.allowedTools, ["peek"])
    assert.deepEqual([reader.features.sessions.read, reader.features.sessions.write], [true, false])
    // A role with write but not read access gets the write tools only.
    const writer = resolveAllowedPlatformTools("background", undefined, catalog)
    assert.deepEqual(writer.allowedTools, ["poke"])
    assert.deepEqual([writer.features.sessions.read, writer.features.sessions.write], [false, true])
    const neither = resolveAllowedPlatformTools("interactive_user", undefined, catalog)
    assert.deepEqual(neither.allowedTools, [])
    assert.deepEqual(neither.allowedFeatures, [])
    // The shipped catalog is untouched by resolving against another one.
    assert.ok(resolveAllowedPlatformTools("interactive_user").allowedTools.includes("create_session"))
  })

  it("rejects a catalog with a missing feature, an unknown role or a malformed tool", () => {
    const { features } = PLATFORM_TOOLS_CATALOG
    const { api: _api, ...withoutApi } = features
    const invalid: unknown[] = [
      { version: "1.0", features: withoutApi },
      { version: "", features },
      { version: "1.0", features: { ...features, api: { ...features.api, readAllowed: ["admin"] } } },
      { version: "1.0", features: { ...features, api: { ...features.api, writeAllowed: "interactive_user" } } },
      { version: "1.0", features: { ...features, api: { ...features.api, tools: [{ name: "x", access: "admin", description: "d" }] } } },
    ]
    for (const catalog of invalid) assert.equal(PlatformToolCatalogSchema.safeParse(catalog).success, false)
    for (const tool of [{ name: "", access: "read", description: "d" }, { name: "x", access: "read", description: "" }, { name: "x", access: "read" }]) {
      assert.equal(PlatformToolSpecSchema.safeParse(tool).success, false)
    }
    assert.equal(PlatformToolCatalogSchema.safeParse(PLATFORM_TOOLS_CATALOG).success, true)
  })

  it("declares the fixed set of orchestration tool error classes", () => {
    assert.deepEqual([...orchestrationToolErrorClasses], [
      "orchestration.turn_ended", "orchestration.scope_denied", "orchestration.invalid_schedule",
      "orchestration.webhook_unconfigured", "orchestration.pr_access_unverified", "orchestration.pr_closed",
      "orchestration.not_found_or_inaccessible", "orchestration.invalid_target", "orchestration.task_limit",
      "orchestration.operation_conflict", "orchestration.operation_failed", "orchestration.invalid_input",
    ])
  })
})
