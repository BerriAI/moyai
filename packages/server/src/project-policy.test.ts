import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { DEFAULT_BLUEPRINTS, DEFAULT_HARNESSES } from "@moyai/shared"
import { MemoryStore } from "./db/store.js"
import { DISABLED_HARNESSES_KEY } from "./harness-policy.js"
import { agentAvailability, AgentPolicyError, assertAgentAllowed, resolveDisabledSubjects } from "./project-policy.js"

const scope = { teamId: "team-alpha", projectId: "project-1" }

describe("project policy", () => {
  it("defaults to allowing everything and drops unknown subject ids", async () => {
    const store = new MemoryStore()
    await store.setAgentPolicies("team", "team-alpha", "harness", ["not-a-harness"])
    assert.deepEqual(await resolveDisabledSubjects(store, "harness", scope), new Map())
    assert.deepEqual(await resolveDisabledSubjects(store, "sandbox_image", scope), new Map())
    await assertAgentAllowed(store, { ...scope, harnessId: "claude-code", blueprintId: "portable-default" })
  })

  it("tightens only, reporting the widest scope that disabled a subject", async () => {
    const store = new MemoryStore()
    await store.putSetting(DISABLED_HARNESSES_KEY, { disabledHarnessIds: ["codex"] })
    await store.setAgentPolicies("team", "team-alpha", "harness", ["codex", "hermes"])
    await store.setAgentPolicies("project", "project-1", "harness", ["hermes", "claude-code"])
    const disabled = await resolveDisabledSubjects(store, "harness", scope)
    assert.equal(disabled.get("codex"), "org")
    assert.equal(disabled.get("hermes"), "team")
    assert.equal(disabled.get("claude-code"), "project")
    // Another team's rows never leak into this scope.
    assert.deepEqual(await resolveDisabledSubjects(store, "harness", { teamId: "team-beta", projectId: null }),
      new Map([["codex", "org"]]))
  })

  it("drops only the scope whose harness rows would disable every harness", async () => {
    const store = new MemoryStore()
    const ids = DEFAULT_HARNESSES.map(harness => harness.id)
    await store.putSetting(DISABLED_HARNESSES_KEY, { disabledHarnessIds: ids.slice(0, 1) })
    await store.setAgentPolicies("team", "team-alpha", "harness", ids.slice(1))
    // The team rows cross the floor, so they are ignored; the org disable stands.
    assert.deepEqual(await resolveDisabledSubjects(store, "harness", scope), new Map([[ids[0], "org"]]))
    // Sandbox images have no such floor: disabling all of them stands.
    await store.setAgentPolicies("team", "team-alpha", "sandbox_image", DEFAULT_BLUEPRINTS.map(blueprint => blueprint.id))
    assert.equal((await resolveDisabledSubjects(store, "sandbox_image", scope)).size, DEFAULT_BLUEPRINTS.length)
  })

  it("applies the policy of the team a project is attached to, whoever the caller is", async () => {
    const store = new MemoryStore()
    const folder = await store.saveFolder("user-1", "Software Factory", undefined, "team-beta")
    assert.ok(folder)
    await store.setAgentPolicies("team", "team-beta", "harness", ["codex"])
    // A caller from another team (or with none) still gets the project team's locks.
    const disabled = await resolveDisabledSubjects(store, "harness", { teamId: null, projectId: folder.id })
    assert.equal(disabled.get("codex"), "team")
    await assert.rejects(
      assertAgentAllowed(store, { teamId: "team-alpha", projectId: folder.id, harnessId: "codex" }),
      /disabled by your team's policy/)
  })

  it("names the disabling scope when an agent or image is rejected", async () => {
    const store = new MemoryStore()
    await store.setAgentPolicies("team", "team-alpha", "harness", ["codex"])
    await store.setAgentPolicies("project", "project-1", "sandbox_image", ["fast-sandbox-kvm"])
    await assert.rejects(assertAgentAllowed(store, { ...scope, harnessId: "codex" }), (error: AgentPolicyError) => {
      assert.equal(error.statusCode, 400)
      assert.match(error.message, /Codex harness is disabled by your team's policy/)
      return true
    })
    await assert.rejects(assertAgentAllowed(store, { ...scope, blueprintId: "fast-sandbox-kvm" }),
      /sandbox image is disabled by this project's policy/)
    const availability = await agentAvailability(store, scope)
    assert.deepEqual(availability.find(row => row.id === "codex"),
      { kind: "harness", id: "codex", name: "Codex", allowed: false, lockedBy: "team" })
    assert.deepEqual(availability.find(row => row.id === "fast-sandbox-kvm"),
      { kind: "sandbox_image", id: "fast-sandbox-kvm", name: DEFAULT_BLUEPRINTS[1].name, allowed: false, lockedBy: "project" })
    assert.ok(availability.filter(row => row.allowed).length > 0)
  })
})
