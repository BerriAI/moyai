import assert from "node:assert/strict"
import { describe, it, type TestContext } from "node:test"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { createServer } from "../index.js"

const config = loadConfig({
  MOYAI_CHECKPOINT_STORAGE: "local",
  MOYAI_AUTH_MODE: "accounts",
  MOYAI_PUBLIC_URL: "https://moyai.example.test",
  MOYAI_SESSION_SECRET: ["team", "alias", "test", "session", "secret", "32", "chars"].join("-"),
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

describe("team aliases", () => {
  it("lets an admin set, trim, and clear an alias that every team response falls back through", async (t) => {
    const { call, admin, member } = await moyai(t)

    assert.deepEqual((await call("GET", "/api/admin/teams", admin)).json(),
      { teams: [{ id: "team-alpha", alias: null, memberCount: 1, instructions: null }] })

    const saved = await call("PUT", "/api/admin/teams/alias", admin, { teamId: "team-alpha", alias: "  Platform Engineering  " })
    assert.equal(saved.statusCode, 200)
    assert.deepEqual(saved.json(), { team: { id: "team-alpha", alias: "Platform Engineering" } })

    assert.deepEqual((await call("GET", "/api/admin/teams", admin)).json(),
      { teams: [{ id: "team-alpha", alias: "Platform Engineering", memberCount: 1, instructions: null }] })
    assert.deepEqual((await call("GET", "/api/admin/users", admin)).json().teamAliases,
      { "team-alpha": "Platform Engineering" })

    const team = (await call("GET", "/api/settings/team", member)).json()
    assert.deepEqual([team.id, team.alias], ["team-alpha", "Platform Engineering"])
    const me = (await call("GET", "/api/me", member)).json()
    assert.deepEqual([me.user.teamId, me.teamAlias], ["team-alpha", "Platform Engineering"])

    const cleared = await call("PUT", "/api/admin/teams/alias", admin, { teamId: "team-alpha", alias: null })
    assert.equal(cleared.statusCode, 200)
    assert.equal((await call("GET", "/api/settings/team", member)).json().alias, null)
    assert.equal((await call("GET", "/api/me", member)).json().teamAlias, null)
    assert.deepEqual((await call("GET", "/api/admin/teams", admin)).json(),
      { teams: [{ id: "team-alpha", alias: null, memberCount: 1, instructions: null }] })
  })

  it("lets only an admin save, trim, and clear a team's instructions", async (t) => {
    const { call, admin, member } = await moyai(t)
    const path = "/api/admin/teams/instructions"
    const instructions = async () => (await call("GET", "/api/admin/teams", admin)).json().teams[0].instructions

    assert.equal((await call("PUT", path, member, { teamId: "team-alpha", text: "Mine now" })).statusCode, 403)
    assert.deepEqual((await call("PUT", path, admin, { teamId: "team-alpha", text: "  Tag the on-call  " })).json(),
      { team: { id: "team-alpha", instructions: "Tag the on-call" } })
    assert.equal(await instructions(), "Tag the on-call")
    assert.equal((await call("PUT", path, admin, { teamId: "team-alpha", text: "x".repeat(4001) })).statusCode, 400)
    assert.equal((await call("PUT", path, admin, { teamId: "", text: "Fine" })).statusCode, 400)
    assert.equal(await instructions(), "Tag the on-call")
    assert.deepEqual((await call("PUT", path, admin, { teamId: "team-alpha", text: "  " })).json(),
      { team: { id: "team-alpha", instructions: null } })
    assert.equal(await instructions(), null)
  })

  it("rejects alias changes from members and aliases that are empty, blank, or too long", async (t) => {
    const { call, admin, member } = await moyai(t)

    assert.equal((await call("GET", "/api/admin/teams", member)).statusCode, 403)
    assert.equal((await call("PUT", "/api/admin/teams/alias", member, { teamId: "team-alpha", alias: "Mine now" })).statusCode, 403)
    assert.equal((await call("GET", "/api/settings/team", member)).json().alias, null)

    for (const alias of ["", "   ", "x".repeat(121)] as const) {
      assert.equal((await call("PUT", "/api/admin/teams/alias", admin, { teamId: "team-alpha", alias })).statusCode, 400, JSON.stringify(alias))
    }
    assert.equal((await call("PUT", "/api/admin/teams/alias", admin, { teamId: "team-alpha" })).statusCode, 400)
    assert.equal((await call("PUT", "/api/admin/teams/alias", admin, { teamId: "team-alpha", alias: "Fine", extra: true })).statusCode, 400)
    assert.equal((await call("GET", "/api/settings/team", member)).json().alias, null)
  })

  it("keeps an alias for a team that has no members yet", async (t) => {
    const { call, admin } = await moyai(t)
    assert.equal((await call("PUT", "/api/admin/teams/alias", admin, { teamId: "team-beta", alias: "Beta Crew" })).statusCode, 200)
    assert.deepEqual((await call("GET", "/api/admin/teams", admin)).json(), { teams: [
      { id: "team-alpha", alias: null, memberCount: 1, instructions: null },
      { id: "team-beta", alias: "Beta Crew", memberCount: 0, instructions: null },
    ] })
  })

  it("preserves aliases from concurrent saves", async (t) => {
    const { call, admin } = await moyai(t)
    const writes = await Promise.all([
      call("PUT", "/api/admin/teams/alias", admin, { teamId: "team-alpha", alias: "Alpha" }),
      call("PUT", "/api/admin/teams/alias", admin, { teamId: "team-beta", alias: "Beta" }),
    ])
    assert.deepEqual(writes.map(response => response.statusCode), [200, 200])
    assert.deepEqual((await call("GET", "/api/admin/users", admin)).json().teamAliases,
      { "team-alpha": "Alpha", "team-beta": "Beta" })
  })

  it("treats object prototype names as literal team IDs", async (t) => {
    const { call, admin } = await moyai(t)
    const me = (await call("GET", "/api/me", admin)).json().user
    for (const teamId of ["constructor", "__proto__"]) {
      assert.equal((await call("PATCH", `/api/admin/users/${me.id}`, admin, { teamId })).statusCode, 200)
      assert.equal((await call("GET", "/api/me", admin)).json().teamAlias, null)
      assert.equal((await call("PUT", "/api/admin/teams/alias", admin, { teamId, alias: "Example team" })).statusCode, 200)
      assert.equal((await call("GET", "/api/me", admin)).json().teamAlias, "Example team")
      const { teamAliases } = (await call("GET", "/api/admin/users", admin)).json()
      assert.ok(Object.hasOwn(teamAliases, teamId))
      assert.equal(teamAliases[teamId], "Example team")
      assert.equal((await call("PUT", "/api/admin/teams/alias", admin, { teamId, alias: null })).statusCode, 200)
      assert.equal((await call("GET", "/api/me", admin)).json().teamAlias, null)
    }
  })

  it("saves aliases for team IDs longer than a router parameter permits", async (t) => {
    const { call, admin } = await moyai(t)
    const teamId = "platform/研究".repeat(20)
    const saved = await call("PUT", "/api/admin/teams/alias", admin, { teamId, alias: "Platform" })
    assert.equal(saved.statusCode, 200)
    assert.deepEqual(saved.json(), { team: { id: teamId, alias: "Platform" } })
    assert.equal((await call("GET", "/api/admin/users", admin)).json().teamAliases[teamId], "Platform")
  })
})
