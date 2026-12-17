import assert from "node:assert/strict"
import { test } from "node:test"
import { attachPreparedMcp } from "./claude-acp-prepared-mcp.mjs"

function relay(name) {
  return { name, type: "http", url: `http://127.0.0.1:1234/${"a".repeat(43)}/mcp/${name}`, headers: [] }
}

function fixture(t, options = {}) {
  const servers = [relay("slack"), relay("slack_files")]
  const configs = Object.fromEntries(servers.map(({ name, type, url }) => [name, { type, url }]))
  const existing = [{ name: "existing", status: "connected" }]
  const connected = Object.entries(configs).map(([name, config]) => ({ name, config, status: "connected" }))
  const status = t.mock.fn()
  status.mock.mockImplementationOnce(async () => options.before ?? existing)
  status.mock.mockImplementation(async () => options.after?.(connected) ?? [...existing, ...connected])
  const set = t.mock.fn(async () => {
    if (options.throw) throw new Error("upstream diagnostic")
    return { added: Object.keys(configs), removed: [], errors: {}, ...options.result }
  })
  const sessions = {
    native: { creationParams: { cwd: "/workspace", mcpServers: [] }, query: { mcpServerStatus: status, setMcpServers: set } },
  }
  const session = sessions.native
  const teardown = t.mock.fn(async id => { delete sessions[id] })
  const convert = t.mock.fn(async () => ({ configs, unserved: [] }))
  const agent = { sessions, assertNoChildSession() {}, teardownSession: teardown }
  const deps = { sdkMcpServers: convert, computeSessionFingerprint: () => "updated",
    internalError: (_, message) => new Error(message) }
  return { attach: (params = { sessionId: "native", mcpServers: servers }) => attachPreparedMcp(agent, params, deps),
    session, sessions, servers, configs, set, teardown, convert }
}

test("attaches exactly the authorized relay configs and updates the existing session", async t => {
  const f = fixture(t)
  assert.deepEqual(await f.attach(), { attached: true, servers: ["slack", "slack_files"] })
  assert.deepEqual(f.set.mock.calls.map(call => call.arguments), [[f.configs]])
  assert.equal(f.sessions.native, f.session)
  assert.deepEqual(f.session.creationParams, { cwd: "/workspace", mcpServers: f.servers })
  assert.equal(f.session.sessionFingerprint, "updated")
  assert.equal(f.teardown.mock.callCount(), 0)
})

test("rejects invalid and unauthorized relay definitions before mutation", async t => {
  const f = fixture(t)
  const [slack] = f.servers
  for (const mcpServers of [null, [], [null], [slack, slack],
    [{ ...slack, type: "stdio" }], [{ ...slack, headers: [{}] }],
    [{ ...slack, url: slack.url.replace(":1234", ":4321") }, f.servers[1]],
    [{ ...slack, url: slack.url.replace("127.0.0.1", "example.invalid") }],
    [{ ...slack, url: slack.url + "/../computer" }],
  ]) assert.deepEqual(await f.attach({ sessionId: "native", mcpServers }), { attached: false })
  assert.deepEqual(await f.attach({ sessionId: "missing", mcpServers: f.servers }), { attached: false })
  assert.equal(f.convert.mock.callCount(), 0)
  assert.equal(f.set.mock.callCount(), 0)
  assert.equal(f.teardown.mock.callCount(), 0)
})

test("exact attachment rejects a pre-existing extra route", async t => {
  const f = fixture(t)
  await assert.rejects(f.attach({ sessionId: "native", mcpServers: f.servers, exact: true }),
    { message: "Could not attach the authorized MCP servers" })
  assert.equal(f.set.mock.callCount(), 0)
  assert.equal(f.sessions.native, undefined)
})

test("exact extension tears down if a retained route changes", async t => {
  const f = fixture(t, { before: [], after: connected => connected })
  const exact = mcpServers => f.attach({ sessionId: "native", mcpServers, exact: true })
  assert.deepEqual(await exact(f.servers), { attached: true, servers: ["slack", "slack_files"] })
  const commit = relay("commit")
  const configs = { ...f.configs, commit }
  f.convert.mock.mockImplementation(async () => ({ configs, unserved: [] }))
  f.set.mock.mockImplementation(async () => ({ added: ["commit"], removed: [], errors: {} }))
  f.session.query.mcpServerStatus.mock.mockImplementationOnce(async () =>
    Object.entries(f.configs).map(([name, config]) => ({ name, config, status: "connected" })))
  f.session.query.mcpServerStatus.mock.mockImplementation(async () =>
    Object.entries(configs).map(([name, config]) => ({
      name, config: name === "slack" ? { ...config, url: "wrong" } : config, status: "connected",
    })))
  await assert.rejects(exact([...f.servers, commit]), { message: "Could not attach the authorized MCP servers" })
  assert.equal(f.set.mock.callCount(), 2)
  assert.equal(f.sessions.native, undefined)
})

test("refuses a non-prepared session or a collision without changing the query", async t => {
  const f = fixture(t, { before: [{ name: "slack", status: "connected" }] })
  f.session.turnQueue = [{}]
  assert.deepEqual(await f.attach(), { attached: false })
  assert.equal(f.convert.mock.callCount(), 0)
  f.session.turnQueue = []
  assert.deepEqual(await f.attach(), { attached: false })
  assert.equal(f.set.mock.callCount(), 0)
  assert.equal(f.teardown.mock.callCount(), 0)
})

for (const [name, options] of [
  ["transport failure", { throw: true }],
  ["reported failure", { result: { errors: { slack: "failed" } } }],
  ["partial addition", { result: { added: ["slack"] } }],
  ["wrong URL", { after: connected => connected.map(s => ({ ...s, config: { ...s.config, url: "wrong" } })) }],
  ["unexpected route", { after: connected => [...connected, { name: "computer" }] }],
]) test(`tears down without publishing a session on ${name}`, async t => {
  const f = fixture(t, options)
  await assert.rejects(f.attach(), { message: "Could not attach the authorized MCP servers" })
  assert.deepEqual(f.teardown.mock.calls.map(call => call.arguments), [["native"]])
  assert.equal(f.sessions.native, undefined)
  assert.deepEqual(f.session.creationParams.mcpServers, [])
})
