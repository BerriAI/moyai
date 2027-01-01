import assert from "node:assert/strict"
import { it } from "node:test"
import { catalogScopes } from "./catalog-scopes.js"

const server = (server_id: string, allow_all_keys = false) => ({ server_id, allow_all_keys, url: "https://example.org/mcp" })
const member = (teams: string[], user_role = "internal_user") => ({ user_id: "ana", user_role, teams })
const reader = (routes: Record<string, unknown>, paths: string[] = []) => async (path: string) => { paths.push(path); return routes[path] }

it("reads membership and team grants from the gateway's own routes", async () => {
  const paths: string[] = []
  const routes: Record<string, unknown> = {
    "/v2/user/info": member(["t1", "t2"]),
    "/v1/mcp/server": [server("everyone", true), server("design-only"), server("mine")],
    "/team/info?team_id=t1&include_members=false": { team_info: {
      team_alias: "Design", object_permission: { skills: ["brand", "shared"] }, access_group_skill_names: ["from-group", "brand"],
    } },
    "/v1/mcp/server?team_id=t1": [server("everyone", true), server("design-only")],
    "/team/info?team_id=t2&include_members=false": { team_info: { team_alias: null, object_permission: null, access_group_skill_names: ["shared"] } },
    "/v1/mcp/server?team_id=t2": { data: [server("everyone", true)] },
  }
  const scopes = await catalogScopes(reader(routes, paths))
  const design = { scope: "team", id: "t1", name: "Design" }
  const unnamed = { scope: "team", id: "t2", name: "t2" }
  assert.deepEqual(scopes.skills, { brand: [design], shared: [design, unnamed], "from-group": [design] })
  // A global server is not also listed under each team, and an ungranted one has no entry.
  assert.deepEqual(scopes.mcps, { everyone: [{ scope: "global" }], "design-only": [design] })
  assert.equal(scopes.complete, true)
  assert.deepEqual(paths.sort(), Object.keys(routes).sort())
})

it("skips a team the gateway no longer has", async () => {
  const scopes = await catalogScopes(reader({ "/v2/user/info": member(["gone"]), "/v1/mcp/server": [server("mine")] }))
  assert.deepEqual(scopes, { skills: {}, mcps: {}, complete: true })
})

it("says the answer is incomplete for an admin and for more teams than it reads", async () => {
  const admin = await catalogScopes(reader({ "/v2/user/info": member([], "proxy_admin"), "/v1/mcp/server": [] }))
  assert.equal(admin.complete, false)
  const paths: string[] = []
  const many = Array.from({ length: 26 }, (_, index) => `t${index}`)
  const crowded = await catalogScopes(reader({ "/v2/user/info": member(many), "/v1/mcp/server": [] }, paths))
  assert.equal(crowded.complete, false)
  assert.equal(paths.filter(path => path.startsWith("/team/info")).length, 25)
})

it("fails instead of guessing when the gateway refuses or lacks a read", async () => {
  const base = { "/v2/user/info": member(["t1"]), "/v1/mcp/server": [] }
  await assert.rejects(catalogScopes(async path => {
    if (path.startsWith("/team/info")) throw new Error("refused")
    return reader(base)(path)
  }), /refused/)
  // No membership answer is a failure too.
  await assert.rejects(catalogScopes(reader({ "/v1/mcp/server": [] })))
})

it("still answers for skills when the gateway has no MCP registry, on the older path too", async () => {
  const team = { "/team/info?team_id=t1&include_members=false": { team_info: { team_alias: "Design", object_permission: { skills: ["brand"] } } } }
  const design = { scope: "team", id: "t1", name: "Design" }
  const none = await catalogScopes(reader({ "/v2/user/info": member(["t1"]), ...team }))
  assert.deepEqual(none, { skills: { brand: [design] }, complete: true })
  // A team read that goes missing leaves every server unlabelled instead of calling that team's personal.
  const half = await catalogScopes(reader({ "/v2/user/info": member(["t1"]), ...team, "/v1/mcp/server": [server("a", true)] }))
  assert.equal(half.mcps, undefined)
  const older = await catalogScopes(reader({
    "/v2/user/info": member(["t1"]), ...team, "/mcp/server": [server("a", true), server("b")], "/mcp/server?team_id=t1": [server("b")],
  }))
  assert.deepEqual(older.mcps, { a: [{ scope: "global" }], b: [design] })
})
