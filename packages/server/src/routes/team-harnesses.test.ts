import assert from "node:assert/strict"
import { describe, it, type TestContext } from "node:test"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { createServer } from "../index.js"

const config = loadConfig({
  MOYAI_CHECKPOINT_STORAGE: "local",
  MOYAI_AUTH_MODE: "accounts",
  MOYAI_PUBLIC_URL: "https://moyai.example.test",
  MOYAI_SESSION_SECRET: ["team", "harness", "test", "session", "secret", "32", "chars"].join("-"),
  LITELLM_API_URL: "https://gateway.example.test",
  LITELLM_API_KEY: ["deployment", "gateway", "credential"].join("-"),
  MOYAI_TEMPORAL_ENABLED: "false",
})

const adminPassword = "correct horse battery"
const memberPassword = "member password 42"

async function moyai(t: TestContext) {
  const server = await createServer({ config, store: new MemoryStore() })
  t.after(() => server.close())
  const { app } = server
  const call = async (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, cookies: Record<string, string> = {}, payload?: object) =>
    app.inject({ method, url, cookies, ...(payload ? { payload } : {}) })
  const cookieFrom = (response: Awaited<ReturnType<typeof call>>, name: string) => {
    const cookie = response.cookies.find(c => c.name === name)
    assert.ok(cookie, `expected ${name} cookie`)
    return { [name]: cookie.value }
  }
  const admin = cookieFrom(await call("POST", "/api/auth/setup", {}, { name: "Ada", email: "ada@example.test", password: adminPassword }), "__Host-moyai_account")
  await call("POST", "/api/admin/users", admin, { name: "Grace", email: "grace@example.test", role: "member", teamId: "team-alpha", password: memberPassword })
  const member = cookieFrom(await call("POST", "/api/auth/password", {}, { email: "grace@example.test", password: memberPassword }), "__Host-moyai_account")
  return { call, admin, member }
}

describe("team harness policies", () => {
  it("lets an admin set a per-team policy that members see and only admins can edit", async (t) => {
    const { call, admin, member } = await moyai(t)

    const empty = await call("GET", "/api/admin/settings/team-harnesses", admin)
    assert.equal(empty.statusCode, 200)
    assert.deepEqual(empty.json().disabledByTeam, {})

    const denied = await call("PUT", "/api/admin/settings/team-harnesses", admin,
      { teamId: "team-alpha", disabledHarnessIds: ["claude-code", "codex", "hermes", "antigravity", "custom"] })
    assert.equal(denied.statusCode, 400)
    assert.match(denied.json().error, /At least one agent must stay enabled for every team\./)

    const saved = await call("PUT", "/api/admin/settings/team-harnesses", admin,
      { teamId: "team-alpha", disabledHarnessIds: ["codex"] })
    assert.equal(saved.statusCode, 200)
    assert.deepEqual(saved.json().disabledByTeam, { "team-alpha": ["codex"] })

    const forbidden = await call("PUT", "/api/admin/settings/team-harnesses", member,
      { teamId: "team-alpha", disabledHarnessIds: [] })
    assert.equal(forbidden.statusCode, 403)

    const mine = await call("GET", "/api/settings/team/harnesses", member)
    assert.equal(mine.statusCode, 200)
    const codex = mine.json().harnesses.find((harness: { id: string }) => harness.id === "codex")
    assert.deepEqual([codex.orgDisabled, codex.teamDisabled], [false, true])

    const catalog = await call("GET", "/api/harnesses", member)
    assert.ok(!catalog.json().harnesses.some((harness: { id: string }) => harness.id === "codex"))
    const adminCatalog = await call("GET", "/api/harnesses", admin)
    assert.ok(adminCatalog.json().harnesses.some((harness: { id: string }) => harness.id === "codex"))

    // An org-wide disable shows as orgDisabled, not teamDisabled, and clearing a team policy removes its entry.
    await call("PUT", "/api/admin/settings/harnesses", admin, { disabledHarnessIds: ["hermes"] })
    const merged = (await call("GET", "/api/settings/team/harnesses", member)).json()
    const hermes = merged.harnesses.find((harness: { id: string }) => harness.id === "hermes")
    assert.deepEqual([hermes.orgDisabled, hermes.teamDisabled], [true, false])

    const cleared = await call("PUT", "/api/admin/settings/team-harnesses", admin, { teamId: "team-alpha", disabledHarnessIds: [] })
    assert.deepEqual(cleared.json().disabledByTeam, {})
  })
})
