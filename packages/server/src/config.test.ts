import assert from "node:assert/strict"
import { it } from "node:test"
import { loadConfig } from "./config.js"

it("uses the default for blank gateway request tagging settings", () => {
  for (const value of ["", "   "]) {
    assert.equal(loadConfig({ MOYAI_GATEWAY_REQUEST_TAGS_ENABLED: value }).gatewayRequestTagsEnabled, true)
  }
  assert.equal(loadConfig({ MOYAI_GATEWAY_REQUEST_TAGS_ENABLED: "false" }).gatewayRequestTagsEnabled, false)
})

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

it("rejects test database URLs that reach the control-plane database under any equivalent spelling", () => {
  function env(testUrl: string, controlUrl: string) {
    return {
      DATABASE_URL: controlUrl,
      MOYAI_SANDBOX_TEST_DATABASE_URL: testUrl,
      MOYAI_SANDBOX_TEST_SERVICES_BLUEPRINTS: "portable-default",
      MOYAI_SANDBOX_TEST_SERVICES_BOTS: "bot-qa",
    }
  }
  const controlPlane = "postgres://control-plane.example.test:5432/moyai"
  const equivalents = [
    // Implied default port.
    "postgres://control-plane.example.test/moyai",
    // Scheme alias and hostname case.
    "postgresql://CONTROL-PLANE.example.test:5432/moyai",
    // Connection-only options never change the target.
    "postgres://control-plane.example.test:5432/moyai?sslmode=disable&application_name=qa",
    "postgres://control-plane.example.test/moyai?host=CONTROL-PLANE.example.test&port=05432",
    // A different role still reaches the same database.
    "postgres://qa_reader@control-plane.example.test:5432/moyai",
    // pg defaults the database to the user name when the URL names none.
    "postgres://moyai@control-plane.example.test:5432",
  ]
  for (const url of equivalents) {
    assert.throws(() => loadConfig(env(url, controlPlane)), (error: unknown) => {
      assert.match((error as Error).message, /control-plane DATABASE_URL/)
      assert.ok(!(error as Error).message.includes("example.test"), "error must not leak URL values")
      return true
    }, url)
  }
  const dedicated = [
    "postgres://control-plane.example.test:5432/moyai_test",
    "postgres://control-plane.example.test:6432/moyai",
    "postgres://qa-db.example.test:5432/moyai",
  ]
  for (const url of dedicated) {
    assert.equal(loadConfig(env(url, controlPlane)).sandboxTestServices?.databaseUrl, url, url)
  }
  const socket = "socket:/var/run/postgresql?db=moyai"
  assert.throws(() => loadConfig(env("socket:/var/run/postgresql?db=moyai&encoding=utf8", socket)), /control-plane DATABASE_URL/)
  assert.equal(
    loadConfig(env("socket:/var/run/postgresql?db=moyai_test", socket)).sandboxTestServices?.databaseUrl,
    "socket:/var/run/postgresql?db=moyai_test",
  )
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

it("merges operator-defined custom blueprints with catalog defaults", () => {
  const config = loadConfig({
    MOYAI_CUSTOM_BLUEPRINTS: JSON.stringify([{
      id: "java-21",
      name: "Java 21 Sandbox",
      description: "Sandbox image with the Java 21 toolchain",
      imageRef: "registry.example.com/moyai-sandbox-java:21",
      env: { JAVA_HOME: "/usr/lib/jvm/java-21" },
    }]),
  })
  assert.equal(config.customBlueprints?.length, 1)
  const blueprint = config.customBlueprints![0]
  assert.equal(blueprint.imageRef, "registry.example.com/moyai-sandbox-java:21")
  assert.equal(blueprint.runtimeProfile, "portable")
  assert.equal(blueprint.cpuLimit, "2")
  assert.equal(blueprint.memoryLimit, "4Gi")
  assert.equal(blueprint.idleTimeoutSeconds, 900)
  assert.deepEqual(blueprint.prepareCommands, [])
  assert.deepEqual(blueprint.env, { JAVA_HOME: "/usr/lib/jvm/java-21" })
})

it("rejects malformed custom blueprint lists", () => {
  const entry = { id: "java-21", name: "Java 21", imageRef: "registry.example.com/img:1" }
  const env = (blueprints: unknown) => ({ MOYAI_CUSTOM_BLUEPRINTS: JSON.stringify(blueprints) })
  assert.throws(() => loadConfig({ MOYAI_CUSTOM_BLUEPRINTS: "{" }), /MOYAI_CUSTOM_BLUEPRINTS/)
  assert.throws(() => loadConfig(env([{ ...entry, id: "portable-default" }])), /built-in/)
  assert.throws(() => loadConfig(env([entry, entry])), /Duplicate/)
  assert.throws(() => loadConfig(env([{ ...entry, id: "Java 21" }])))
  assert.throws(() => loadConfig(env([{ ...entry, imageRef: " " }])))
  assert.throws(() => loadConfig(env([{ ...entry, cpuLimit: "4" }])))
})

it("validates per-blueprint overrides against the merged blueprint catalog", () => {
  const custom = JSON.stringify([{ id: "java-21", name: "Java 21", imageRef: "registry.example.com/img:1" }])
  const config = loadConfig({
    MOYAI_CUSTOM_BLUEPRINTS: custom,
    MOYAI_BLUEPRINT_RESOURCES: JSON.stringify({ "java-21": { cpu: "4", cpuRequest: "500m", memory: "8Gi" } }),
    MOYAI_BLUEPRINT_IDLE_TIMEOUTS: JSON.stringify({ "java-21": 0 }),
    MOYAI_BLUEPRINT_PREPARE_COMMANDS: JSON.stringify({ "java-21": ["npm ci"] }),
  })
  assert.deepEqual(config.blueprintResources?.["java-21"], { cpu: "4", cpuRequest: "500m", memory: "8Gi" })
  assert.equal(config.blueprintIdleTimeouts?.["java-21"], 0)
  assert.deepEqual(config.blueprintPrepareCommands?.["java-21"], ["npm ci"])
  assert.throws(() => loadConfig({ MOYAI_BLUEPRINT_RESOURCES: JSON.stringify({ nope: { cpu: "1" } }) }), /Unknown blueprint/)
  assert.throws(() => loadConfig({ MOYAI_BLUEPRINT_IDLE_TIMEOUTS: JSON.stringify({ nope: 0 }) }), /Unknown blueprint/)
  assert.throws(() => loadConfig({ MOYAI_BLUEPRINT_PREPARE_COMMANDS: JSON.stringify({ nope: ["x"] }) }), /Unknown blueprint/)
  // The CPU request cross-check covers built-in defaults and custom blueprints alike.
  assert.throws(() => loadConfig({
    MOYAI_BLUEPRINT_RESOURCES: JSON.stringify({ "portable-default": { cpuRequest: "2" } }),
  }), /CPU request must not exceed/)
  assert.throws(() => loadConfig({
    MOYAI_CUSTOM_BLUEPRINTS: custom,
    MOYAI_BLUEPRINT_RESOURCES: JSON.stringify({ "java-21": { cpu: "1", cpuRequest: "1500m" } }),
  }), /CPU request must not exceed/)
})
