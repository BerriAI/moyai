import assert from "node:assert/strict"
import { it } from "node:test"
import { catalogAudiences, inCatalogScope } from "./catalog-scopes.js"

const team = { scope: "team" as const, id: "t1", name: "Design" }
const all = { complete: true }

it("calls an item nobody else was granted personal", () => {
  assert.deepEqual(catalogAudiences(all, undefined), [{ scope: "personal" }])
  assert.deepEqual(catalogAudiences(all, []), [{ scope: "personal" }])
})

it("lists the widest audience first and names global once", () => {
  assert.deepEqual(catalogAudiences(all, [team], true), [{ scope: "global" }, team])
  assert.deepEqual(catalogAudiences(all, [team, { scope: "global" }], true), [{ scope: "global" }, team])
  assert.deepEqual(catalogAudiences(all, [team, { scope: "org", id: "o1" }]), [{ scope: "org", id: "o1" }, team])
})

it("leaves an ungranted item unlabelled when the grants are incomplete", () => {
  const some = { complete: false }
  assert.equal(catalogAudiences(some, undefined), undefined)
  assert.deepEqual(catalogAudiences(some, [team]), [team])
  assert.deepEqual(catalogAudiences(some, undefined, true), [{ scope: "global" }])
  assert.ok(inCatalogScope(undefined, { scope: "all" }))
  assert.ok(!inCatalogScope(undefined, { scope: "personal" }))
})

it("filters by scope and by one team", () => {
  const audiences = catalogAudiences(all, [team], true)!
  assert.ok(inCatalogScope(audiences, { scope: "all" }))
  assert.ok(inCatalogScope(audiences, { scope: "global" }))
  assert.ok(inCatalogScope(audiences, { scope: "team", id: "t1" }))
  assert.ok(!inCatalogScope(audiences, { scope: "team", id: "t2" }))
  assert.ok(!inCatalogScope(audiences, { scope: "personal" }))
})
