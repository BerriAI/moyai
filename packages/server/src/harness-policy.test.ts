import assert from "node:assert/strict"
import { describe, it } from "node:test"
import type { HarnessEntry } from "@moyai/shared"
import { loadConfig } from "./config.js"
import { MemoryStore } from "./db/store.js"
import { createServer } from "./index.js"
import { DISABLED_HARNESSES_KEY, HARNESS_SETTINGS_KEY, harnessSettingsFor, readDisabledHarnesses, readHarnessConfigs, readHarnessPolicy } from "./harness-policy.js"
import { resolveSessionDefaults } from "./session-defaults.js"

const config = loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false" })

describe("disabled harness policy", () => {
  it("drops unknown ids and ignores a stored value that would disable every harness", async () => {
    const store = new MemoryStore()
    await store.putSetting(DISABLED_HARNESSES_KEY, { disabledHarnessIds: ["codex", "warp", 7] })
    assert.deepEqual([...await readDisabledHarnesses(store)], ["codex"])
    await store.putSetting(DISABLED_HARNESSES_KEY, { disabledHarnessIds: ["claude-code", "codex", "hermes", "antigravity", "opencode", "pi", "copilot", "custom"] })
    assert.deepEqual([...await readDisabledHarnesses(store)], [])
    await store.putSetting(DISABLED_HARNESSES_KEY, { disabledHarnessIds: "codex" })
    assert.deepEqual([...await readDisabledHarnesses(store)], [])
  })

  it("reads only well-formed settings documents for known harnesses", async () => {
    const store = new MemoryStore()
    assert.deepEqual(await readHarnessConfigs(store), {})
    const settings = { extraKnownMarketplaces: { internal: { source: { source: "git", url: "https://git.example.test/plugins.git" } } } }
    await store.putSetting(HARNESS_SETTINGS_KEY, {
      "claude-code": { settings },
      codex: { settings: {} },
      hermes: { settings: ["not", "an", "object"] },
      warp: { settings: { model: "unknown-harness" } },
      antigravity: "not a document",
    })
    assert.deepEqual(await readHarnessConfigs(store), { "claude-code": settings })
    assert.deepEqual(await harnessSettingsFor(store, "claude-code"), settings)
    assert.equal(await harnessSettingsFor(store, "codex"), undefined)
  })

  it("falls back to the first enabled harness when the default harness is disabled", async () => {
    const store = new MemoryStore()
    await store.putSetting(DISABLED_HARNESSES_KEY, { disabledHarnessIds: ["claude-code"] })
    assert.deepEqual(await resolveSessionDefaults(store, config), { harnessId: "codex", modelId: config.defaultModel })
    await store.putSetting("session_defaults", { harnessId: "codex", modelId: "openai/gpt-5.4" })
    await store.putSetting(DISABLED_HARNESSES_KEY, { disabledHarnessIds: ["claude-code", "codex"] })
    assert.deepEqual(await resolveSessionDefaults(store, config), { harnessId: "hermes", modelId: "openai/gpt-5.4" })
  })

  it("uses the directory role but retains the team bound to a grant", async () => {
    const store = new MemoryStore()
    await store.createUser({
      id: "person", email: "person@example.test", name: "Person", teamId: "team-beta", role: "admin",
      passwordHash: null, disabled: false, sessionEpoch: 0, grantIds: ["grant-alpha", "grant-beta"],
      createdAt: new Date().toISOString(), lastSignInAt: null,
    })
    await store.putSetting(DISABLED_HARNESSES_KEY, {
      disabledHarnessIds: [],
      roleRules: [
        { teamId: "team-alpha", role: "admin", disabledHarnessIds: ["codex"] },
        { teamId: "team-alpha", role: "member", disabledHarnessIds: ["hermes"] },
        { teamId: "team-beta", role: "admin", disabledHarnessIds: ["claude-code"] },
      ],
    })
    const alpha = await readHarnessPolicy(store, { userId: "grant-alpha", teamId: "team-alpha" })
    const beta = await readHarnessPolicy(store, { userId: "grant-beta", teamId: "team-beta" })
    assert.deepEqual([...alpha.disabled], ["codex"])
    assert.deepEqual([...beta.disabled], ["claude-code"])
    assert.deepEqual([...(await readHarnessPolicy(store, {
      userId: "grant-alpha", teamId: "team-alpha", isAdmin: false,
    })).disabled], ["codex"])
    assert.deepEqual([...(await readHarnessPolicy(store, { userId: "person", teamId: null })).disabled], ["claude-code"])
    assert.deepEqual([...(await readHarnessPolicy(store, { userId: "grant-alpha" })).disabled], ["claude-code"])
    assert.deepEqual([...(await readHarnessPolicy(store, {
      userId: "grant-alpha", teamId: "team-alpha", automationId: "auto-1",
    })).disabled], ["claude-code"])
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
    assert.deepEqual((catalog.json().harnesses as HarnessEntry[]).map(harness => harness.id), ["claude-code", "hermes", "antigravity", "opencode", "pi", "copilot", "custom"])
    assert.equal(catalog.json().defaults.harnessId, "claude-code")

    const created = await server.app.inject({ method: "POST", url: "/api/sessions", payload: { harnessId: "codex" } })
    assert.equal(created.statusCode, 400)
    assert.match(created.json().error, /The Codex harness is disabled by an administrator\./)

    const source = (await server.app.inject({ method: "POST", url: "/api/sessions" })).json().session
    assert.equal(source.harnessId, "claude-code")
    const switched = await server.app.inject({
      method: "POST", url: `/api/sessions/${source.id}/switch-harness`, payload: { harnessId: "codex" },
    })
    assert.equal(switched.statusCode, 400)
    assert.match(switched.json().error, /The Codex harness is disabled by an administrator\./)

    const turn = await server.app.inject({
      method: "POST", url: `/api/sessions/${existing.id}/messages`, payload: { content: "continue" },
    })
    assert.equal(turn.statusCode, 400)
    assert.match(turn.json().error, /The Codex harness is disabled by an administrator\./)
    assert.deepEqual(await server.store.listRuns(existing.id), [])

    // Disabling the deployment default routes new sessions to the first enabled harness.
    await server.store.putSetting(DISABLED_HARNESSES_KEY, { disabledHarnessIds: ["claude-code"] })
    const fallback = (await server.app.inject({ method: "POST", url: "/api/sessions" })).json().session
    assert.equal(fallback.harnessId, "codex")
  })
})
