import assert from "node:assert/strict"
import { it } from "node:test"
import { RepositoryPageCache } from "./repository-page-cache.js"

it("revalidates a repository page at expiry and renews freshness without losing pagination", async () => {
  let now = 0
  const cache = new RepositoryPageCache(10, 4, () => now)
  const value = { repositories: ["alpha"], next: "page-2" }
  assert.deepEqual(await cache.read("account", "page-1", async validator => {
    assert.equal(validator, undefined)
    return { value, validator: "first" }
  }), { value, cacheHit: false })
  now = 9
  assert.deepEqual(await cache.read("account", "page-1", async () => assert.fail("still fresh")), { value, cacheHit: true })
  now = 10
  assert.deepEqual(await cache.read("account", "page-1", async validator => {
    assert.equal(validator, "first")
    return null
  }), { value, cacheHit: true })
  now = 19
  assert.deepEqual(await cache.read("account", "page-1", async () => assert.fail("revalidated")), { value, cacheHit: true })
})

it("isolates credential scopes and does not retain failed or unvalidated pages", async () => {
  const cache = new RepositoryPageCache(10, 4, () => 0)
  await cache.read("account-a", "page-1", async () => ({ value: [], validator: "first" }))
  await cache.read("account-b", "page-1", async validator => {
    assert.equal(validator, undefined)
    return { value: ["beta"], validator: "second" }
  })
  cache.evictScope("account-a")
  await assert.rejects(cache.read("account-a", "page-1", async validator => {
    assert.equal(validator, undefined)
    throw new Error("Provider unavailable")
  }), /Provider unavailable/)
  assert.deepEqual(await cache.read("account-a", "page-1", async validator => {
    assert.equal(validator, undefined)
    return { value: [], validator: null }
  }), { value: [], cacheHit: false })
  assert.deepEqual(await cache.read("account-a", "page-1", async validator => {
    assert.equal(validator, undefined)
    return { value: [], validator: null }
  }), { value: [], cacheHit: false })
  assert.deepEqual(await cache.read("account-b", "page-1", async () => assert.fail("other scope retained")),
    { value: ["beta"], cacheHit: true })
})
