import assert from "node:assert/strict"
import { it } from "node:test"
import { loadConfig } from "./config.js"

it("configures the main PostgreSQL connection limit per process", () => {
  assert.equal(loadConfig({}).databasePoolMax, 10)
  for (const value of ["", " \t "]) {
    assert.equal(loadConfig({ MOYAI_DATABASE_POOL_MAX: value }).databasePoolMax, 10)
  }
  assert.equal(loadConfig({ MOYAI_DATABASE_POOL_MAX: "24" }).databasePoolMax, 24)
  for (const value of ["0", "1", "2.5", "Infinity", "invalid"]) {
    assert.throws(() => loadConfig({ MOYAI_DATABASE_POOL_MAX: value }), /databasePoolMax/)
  }
})
