import assert from "node:assert/strict"
import { it } from "node:test"
import { catalogScopes } from "./catalog-scopes.js"

const groups = { teams: [{ id: "t1", name: "Design" }, { id: "t2", name: "Support" }], organizations: [{ id: "o1", name: "Acme" }] }
const server = (server_id: string, allow_all_keys = false) => ({ server_id, allow_all_keys, url: "https://example.org/mcp" })

it("reads team grants from the gateway's own team routes", async () => {
  const paths: string[] = []
  const routes: Record<string, unknown> = {
    "/v1/mcp/server": [server("everyone", true), server("design-only"), server("mine")],
    "/team/info?team_id=t1&include_members=false": { team_info: {
      object_permission: { skills: ["brand", "shared"] }, access_group_skill_names: ["from-group", "brand"],
    } },
    "/v1/mcp/server?team_id=t1": [server("everyone", true), server("design-only")],
    "/team/info?team_id=t2&include_members=false": { team_info: { object_permission: null, access_group_skill_names: ["shared"] } },
    "/v1/mcp/server?team_id=t2": { data: [server("everyone", true)] },
  }
  const scopes = await catalogScopes(async path => { paths.push(path); return routes[path] }, groups)
  const design = { scope: "team", id: "t1", name: "Design" }
  const support = { scope: "team", id: "t2", name: "Support" }
  assert.deepEqual(scopes.skills, { brand: [design], shared: [design, support], "from-group": [design] })
  // A global server is not also listed under each team, and an ungranted one has no entry.
  assert.deepEqual(scopes.mcps, { everyone: [{ scope: "global" }], "design-only": [design] })
  assert.deepEqual(paths.sort(), Object.keys(routes).sort())
})

it("skips a team the gateway does not know", async () => {
  const paths: string[] = []
  const scopes = await catalogScopes(async path => {
    paths.push(path)
    return path === "/v1/mcp/server" ? [server("mine")] : undefined
  }, { teams: [{ id: "local", name: "Local" }], organizations: [] })
  assert.deepEqual(scopes, { skills: {}, mcps: {} })
  assert.deepEqual(paths.sort(), ["/team/info?team_id=local&include_members=false", "/v1/mcp/server"])
})

it("fails instead of calling shared items personal when the gateway refuses a read", async () => {
  await assert.rejects(catalogScopes(async path => {
    if (path.startsWith("/team/info")) throw new Error("refused")
    return []
  }, groups), /refused/)
  await assert.rejects(catalogScopes(async () => ({ unexpected: true }), groups))
})
