import assert from "node:assert/strict"
import test from "node:test"
import { createCatalogRefresher, saveAndRefreshCatalog } from "../src/catalogRefresh.js"

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

test("a failed newer catalog request cannot discard an older successful request", async () => {
  const older = deferred<string>()
  const newer = deferred<string>()
  const requests = [older.promise, newer.promise]
  const applied: string[] = []
  const refresh = createCatalogRefresher(() => requests.shift()!, result => applied.push(result))

  const first = refresh()
  const second = refresh()
  newer.reject(new Error("Refresh failed"))
  await assert.rejects(second, /Refresh failed/)
  older.resolve("enabled catalog")
  await first
  assert.deepEqual(applied, ["enabled catalog"])
})

test("an older catalog response cannot overwrite a newer successful one", async () => {
  const older = deferred<string>()
  const newer = deferred<string>()
  const requests = [older.promise, newer.promise]
  const applied: string[] = []
  const refresh = createCatalogRefresher(() => requests.shift()!, result => applied.push(result))

  const first = refresh()
  const second = refresh()
  newer.resolve("updated catalog")
  await second
  older.resolve("stale catalog")
  await first
  assert.deepEqual(applied, ["updated catalog"])
})

test("a settings save that persisted but failed to refresh reports the stale catalog instead of success", async () => {
  const defaults = { harnessId: "claude-code", modelId: "anthropic/claude-fable-5" }
  const reload = deferred<void>()
  const refreshing = deferred<void>()
  let saved: typeof defaults | undefined
  const save = saveAndRefreshCatalog(async () => defaults, value => { saved = value }, () => {
    refreshing.resolve()
    return reload.promise
  })

  await refreshing.promise
  assert.deepEqual(saved, defaults)
  const failure = new Error("Catalog request failed")
  reload.reject(failure)
  await assert.rejects(save, error => {
    assert.ok(error instanceof Error)
    assert.match(error.message, /Settings were saved, but the harness catalog could not be refreshed/)
    assert.equal(error.cause, failure)
    return true
  })
})
