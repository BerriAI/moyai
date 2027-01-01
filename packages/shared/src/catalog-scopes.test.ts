import assert from "node:assert/strict"
import { it } from "node:test"
import { catalogAudiences, inCatalogScope } from "./catalog-scopes.js"

const team = { scope: "team" as const, id: "t1", name: "Design" }

it("calls an item nobody else was granted personal", () => {
  assert.deepEqual(catalogAudiences(undefined), [{ scope: "personal" }])
  assert.deepEqual(catalogAudiences([]), [{ scope: "personal" }])
})

it("lists the widest audience first and names global once", () => {
  assert.deepEqual(catalogAudiences([team], true), [{ scope: "global" }, team])
  assert.deepEqual(catalogAudiences([team, { scope: "global" }], true), [{ scope: "global" }, team])
  assert.deepEqual(catalogAudiences([team, { scope: "org", id: "o1" }]), [{ scope: "org", id: "o1" }, team])
})

it("filters by scope and by one team", () => {
  const audiences = catalogAudiences([team], true)
  assert.ok(inCatalogScope(audiences, { scope: "all" }))
  assert.ok(inCatalogScope(audiences, { scope: "global" }))
  assert.ok(inCatalogScope(audiences, { scope: "team", id: "t1" }))
  assert.ok(!inCatalogScope(audiences, { scope: "team", id: "t2" }))
  assert.ok(!inCatalogScope(audiences, { scope: "personal" }))
})
