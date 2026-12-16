import assert from "node:assert/strict"
import { it } from "node:test"
import { loadConfig } from "./config.js"

it("requires an explicit blueprint opt-in and a dedicated database for sandbox test services", () => {
  const url = "postgres://qa-db.example.test:5432/moyai_test"
  const address = "qa-temporal.example.test:7233"
  assert.equal(loadConfig({}).sandboxTestServices, undefined)
  assert.equal(loadConfig({ MOYAI_SANDBOX_TEST_SERVICES_BLUEPRINTS: "portable-default" }).sandboxTestServices, undefined)
  assert.throws(() => loadConfig({ MOYAI_SANDBOX_TEST_DATABASE_URL: url }), /MOYAI_SANDBOX_TEST_SERVICES_BLUEPRINTS/)
  assert.throws(() => loadConfig({ MOYAI_SANDBOX_TEST_TEMPORAL_ADDRESS: address }), /MOYAI_SANDBOX_TEST_SERVICES_BLUEPRINTS/)
  assert.throws(() => loadConfig({
    MOYAI_SANDBOX_TEST_DATABASE_URL: url,
    MOYAI_SANDBOX_TEST_SERVICES_BLUEPRINTS: "unknown-blueprint",
  }), /Unknown blueprint/)
  assert.throws(() => loadConfig({
    DATABASE_URL: url,
    MOYAI_SANDBOX_TEST_DATABASE_URL: url,
    MOYAI_SANDBOX_TEST_SERVICES_BLUEPRINTS: "portable-default",
  }), /control-plane DATABASE_URL/)
  assert.deepEqual(loadConfig({
    MOYAI_SANDBOX_TEST_DATABASE_URL: url,
    MOYAI_SANDBOX_TEST_TEMPORAL_ADDRESS: address,
    MOYAI_SANDBOX_TEST_SERVICES_BLUEPRINTS: "portable-default, fast-sandbox-kvm",
  }).sandboxTestServices, {
    blueprints: ["portable-default", "fast-sandbox-kvm"],
    databaseUrl: url,
    temporalAddress: address,
  })
})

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
