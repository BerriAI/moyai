import assert from "node:assert/strict"
import { describe, it } from "node:test"
import type { HarnessEntry } from "@moyai/shared"
import { loadConfig } from "./config.js"
import { MemoryStore } from "./db/store.js"
import { createServer } from "./index.js"
import { DISABLED_HARNESSES_KEY, TEAM_HARNESS_POLICIES_KEY, readDisabledHarnesses } from "./harness-policy.js"
import { resolveSessionDefaults } from "./session-defaults.js"

const config = loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false" })

describe("disabled harness policy", () => {
  it("drops unknown ids and ignores a stored value that would disable every harness", async () => {
    const store = new MemoryStore()
    await store.putSetting(DISABLED_HARNESSES_KEY, { disabledHarnessIds: ["codex", "warp", 7] })
    assert.deepEqual([...await readDisabledHarnesses(store)], ["codex"])
    await store.putSetting(DISABLED_HARNESSES_KEY, { disabledHarnessIds: ["claude-code", "codex", "hermes", "antigravity", "custom"] })
    assert.deepEqual([...await readDisabledHarnesses(store)], [])
    await store.putSetting(DISABLED_HARNESSES_KEY, { disabledHarnessIds: "codex" })
    assert.deepEqual([...await readDisabledHarnesses(store)], [])
  })

  it("merges a team's policy over the org policy and never lets either disable everything", async () => {
    const store = new MemoryStore()
    await store.putSetting(DISABLED_HARNESSES_KEY, { disabledHarnessIds: ["codex"] })
    await store.putSetting(TEAM_HARNESS_POLICIES_KEY, {
      teams: { payments: ["hermes", "warp", 7], infra: ["claude-code", "codex", "hermes", "antigravity", "custom"] },
    })
    assert.deepEqual([...await readDisabledHarnesses(store)], ["codex"])
    assert.deepEqual([...await readDisabledHarnesses(store, "payments")].sort(), ["codex", "hermes"])
    // A team policy that would leave the team with nothing is ignored; the org policy still applies.
    assert.deepEqual([...await readDisabledHarnesses(store, "infra")], ["codex"])
    // A team whose policy merged with the org policy disables everything falls back to the org policy too.
    await store.putSetting(TEAM_HARNESS_POLICIES_KEY, { teams: { payments: ["claude-code", "hermes", "antigravity", "custom"] } })
    assert.deepEqual([...await readDisabledHarnesses(store, "payments")], ["codex"])
    assert.deepEqual([...await readDisabledHarnesses(store, "unknown-team")], ["codex"])
  })

  it("enforces a team policy on the team's sessions, switches and catalog", async t => {
    const server = await createServer({ config })
    t.after(() => server.close())
    // The dev-mode user belongs to "team-default".
    await server.store.putSetting(TEAM_HARNESS_POLICIES_KEY, { teams: { "team-default": ["codex"] } })

    const catalog = await server.app.inject("/api/harnesses")
    assert.deepEqual((catalog.json().harnesses as HarnessEntry[]).map(harness => harness.id), ["claude-code", "hermes", "antigravity", "custom"])

    const created = await server.app.inject({ method: "POST", url: "/api/sessions", payload: { harnessId: "codex" } })
    assert.equal(created.statusCode, 400)
    assert.match(created.json().error, /The Codex agent is disabled for your team by an administrator\./)

    const source = (await server.app.inject({ method: "POST", url: "/api/sessions" })).json().session
    const switched = await server.app.inject({
      method: "POST", url: `/api/sessions/${source.id}/switch-harness`, payload: { harnessId: "codex" },
    })
    assert.equal(switched.statusCode, 400)
    assert.match(switched.json().error, /disabled for your team/)
  })

  it("falls back to the first enabled harness when the default harness is disabled", async () => {
    const store = new MemoryStore()
    await store.putSetting(DISABLED_HARNESSES_KEY, { disabledHarnessIds: ["claude-code"] })
    assert.deepEqual(await resolveSessionDefaults(store, config), { harnessId: "codex", modelId: config.defaultModel })
    await store.putSetting("session_defaults", { harnessId: "codex", modelId: "openai/gpt-5.4" })
    await store.putSetting(DISABLED_HARNESSES_KEY, { disabledHarnessIds: ["claude-code", "codex"] })
    assert.deepEqual(await resolveSessionDefaults(store, config), { harnessId: "hermes", modelId: "openai/gpt-5.4" })
  })

  it("omits disabled harnesses from the catalog and rejects creating, switching and running turns on them", async t => {
    const server = await createServer({ config })
    t.after(() => server.close())
    // This session predates the policy change; its turns must stop once its harness is disabled.
    const existing = (await server.app.inject({ method: "POST", url: "/api/sessions", payload: { harnessId: "codex" } }))
      .json().session
    await server.store.putSetting(DISABLED_HARNESSES_KEY, { disabledHarnessIds: ["codex"] })

    const catalog = await server.app.inject("/api/harnesses")
    assert.equal(catalog.statusCode, 200)
    assert.deepEqual((catalog.json().harnesses as HarnessEntry[]).map(harness => harness.id), ["claude-code", "hermes", "antigravity", "custom"])
    assert.equal(catalog.json().defaults.harnessId, "claude-code")

    const created = await server.app.inject({ method: "POST", url: "/api/sessions", payload: { harnessId: "codex" } })
    assert.equal(created.statusCode, 400)
    assert.match(created.json().error, /The Codex agent is disabled by an administrator\./)

    const source = (await server.app.inject({ method: "POST", url: "/api/sessions" })).json().session
    assert.equal(source.harnessId, "claude-code")
    const switched = await server.app.inject({
      method: "POST", url: `/api/sessions/${source.id}/switch-harness`, payload: { harnessId: "codex" },
    })
    assert.equal(switched.statusCode, 400)
    assert.match(switched.json().error, /The Codex agent is disabled by an administrator\./)

    const turn = await server.app.inject({
      method: "POST", url: `/api/sessions/${existing.id}/messages`, payload: { content: "continue" },
    })
    assert.equal(turn.statusCode, 400)
    assert.match(turn.json().error, /The Codex agent is disabled by an administrator\./)
    assert.deepEqual(await server.store.listRuns(existing.id), [])

    // Disabling the deployment default routes new sessions to the first enabled harness.
    await server.store.putSetting(DISABLED_HARNESSES_KEY, { disabledHarnessIds: ["claude-code"] })
    const fallback = (await server.app.inject({ method: "POST", url: "/api/sessions" })).json().session
    assert.equal(fallback.harnessId, "codex")
  })
})
