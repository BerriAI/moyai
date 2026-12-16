import assert from "node:assert/strict"
import { it } from "node:test"
import { loadConfig } from "./config.js"

it("requires explicit blueprint and QA bot opt-ins and a dedicated database for sandbox test services", () => {
  const url = "postgres://qa-db.example.test:5432/moyai_test"
  const address = "qa-temporal.example.test:7233"
  const bots = { MOYAI_SANDBOX_TEST_SERVICES_BOTS: "bot-qa" }
  assert.equal(loadConfig({}).sandboxTestServices, undefined)
  assert.equal(loadConfig({ MOYAI_SANDBOX_TEST_SERVICES_BLUEPRINTS: "portable-default", ...bots }).sandboxTestServices, undefined)
  assert.throws(() => loadConfig({ MOYAI_SANDBOX_TEST_DATABASE_URL: url, ...bots }), /MOYAI_SANDBOX_TEST_SERVICES_BLUEPRINTS/)
  assert.throws(() => loadConfig({ MOYAI_SANDBOX_TEST_TEMPORAL_ADDRESS: address, ...bots }), /MOYAI_SANDBOX_TEST_SERVICES_BLUEPRINTS/)
  assert.throws(() => loadConfig({
    MOYAI_SANDBOX_TEST_DATABASE_URL: url,
    MOYAI_SANDBOX_TEST_SERVICES_BLUEPRINTS: "portable-default",
  }), /MOYAI_SANDBOX_TEST_SERVICES_BOTS/)
  assert.throws(() => loadConfig({
    MOYAI_SANDBOX_TEST_DATABASE_URL: url,
    MOYAI_SANDBOX_TEST_SERVICES_BLUEPRINTS: "unknown-blueprint",
    ...bots,
  }), /Unknown blueprint/)
  assert.throws(() => loadConfig({
    DATABASE_URL: url,
    MOYAI_SANDBOX_TEST_DATABASE_URL: url,
    MOYAI_SANDBOX_TEST_SERVICES_BLUEPRINTS: "portable-default",
    ...bots,
  }), /control-plane DATABASE_URL/)
  assert.deepEqual(loadConfig({
    MOYAI_SANDBOX_TEST_DATABASE_URL: url,
    MOYAI_SANDBOX_TEST_TEMPORAL_ADDRESS: address,
    MOYAI_SANDBOX_TEST_SERVICES_BLUEPRINTS: "portable-default, fast-sandbox-kvm",
    MOYAI_SANDBOX_TEST_SERVICES_BOTS: "bot-qa, bot-qa-nightly",
  }).sandboxTestServices, {
    blueprints: ["portable-default", "fast-sandbox-kvm"],
    bots: ["bot-qa", "bot-qa-nightly"],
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
