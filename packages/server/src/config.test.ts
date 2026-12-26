import assert from "node:assert/strict"
import { it } from "node:test"
import { loadConfig, loadServerConfig } from "./config.js"

it("ignores removed app-level env vars because the admin UI owns them", () => {
  const defaults = loadConfig({})
  const withAppEnvs = loadConfig({
    MOYAI_DEFAULT_MODEL: "openai/gpt-5.4",
    MOYAI_GATEWAY_REQUEST_TAGS_ENABLED: "false",
    MOYAI_GATEWAY_EXTRA_REQUEST_TAGS: "team:a,env:prod",
    MOYAI_HINDSIGHT_MCP: '{"u1":{"b1":{"url":"https://h.example.com/mcp/b","token":"t"}}}',
    MOYAI_OPENSANDBOX_READY_TIMEOUT_SECONDS: "42",
    MOYAI_OPENSANDBOX_WARM_POOL_SIZE: "0",
    MOYAI_OPENSANDBOX_WARM_POOL_MIN: "5",
    MOYAI_OPENSANDBOX_WARM_POOL_MAX: "25",
    MOYAI_OPENSANDBOX_WARM_POOL_MAX_CONCURRENT_CREATES: "9",
    MOYAI_OPENSANDBOX_WARM_POOL_OVERFLOW: "create",
    MOYAI_BLUEPRINT_RESOURCES: '{"portable-default":{"cpu":"8"}}',
    MOYAI_BLUEPRINT_PREPARE_COMMANDS: '{"portable-default":["npm ci"]}',
    MOYAI_BLUEPRINT_IDLE_TIMEOUTS: '{"portable-default":0}',
    MOYAI_RELEASE_TASK_SANDBOXES_AFTER_TURN: "true",
    MOYAI_SANDBOX_IDLE_TIMEOUT_SECONDS: "123",
    MOYAI_CHECKPOINT_MAX_BYTES: "4096",
  })
  assert.deepEqual(withAppEnvs, defaults)
  // Static LiteLLM login registration remains available as an optional bootstrap fallback
  // for gateways that disable dynamic client registration before the first admin signs in.
  assert.equal(
    loadConfig({ MOYAI_GATEWAY_LOGIN_REGISTRATION: '{"gateway":"https://gw.example.com"}' }).gatewayLoginRegistration,
    '{"gateway":"https://gw.example.com"}',
  )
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

it("keeps the Teams home tenant when more tenants are allowed", () => {
  const teams = { TEAMS_APP_ID: "app", TEAMS_APP_PASSWORD: "secret" }
  assert.deepEqual(loadConfig({ ...teams, TEAMS_TENANT_ID: "home" }).teams?.allowedTenants, ["home"])
  assert.deepEqual(loadConfig({ ...teams, TEAMS_TENANT_ID: "home", TEAMS_ALLOWED_TENANTS: "partner,home" }).teams?.allowedTenants, ["home", "partner"])
  assert.deepEqual(loadConfig({ ...teams, TEAMS_ALLOWED_TENANTS: "partner" }).teams?.allowedTenants, ["partner"])
  assert.deepEqual(loadConfig(teams).teams?.allowedTenants, [])
})

it("runs the server with accounts unless another auth mode is set", () => {
  assert.equal(loadServerConfig({}).authMode, "accounts")
  assert.equal(loadServerConfig({ MOYAI_AUTH_MODE: "" }).authMode, "accounts")
  assert.equal(loadServerConfig({ LITELLM_API_URL: "https://gateway.example.com" }).litellmApiBase, "https://gateway.example.com/v1")
  assert.equal(loadServerConfig({ MOYAI_AUTH_MODE: "dev" }).authMode, "dev")
  assert.throws(() => loadServerConfig({ MOYAI_GATEWAY_LOGIN: "true" }), /Replace MOYAI_GATEWAY_LOGIN/)
})
