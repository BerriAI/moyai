import assert from "node:assert/strict"
import { readFile, stat } from "node:fs/promises"
import { dirname, join } from "node:path"
import { it } from "node:test"
import { trace } from "@opentelemetry/api"
import { InMemorySpanExporter, NodeTracerProvider, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-node"
import Fastify from "fastify"
import { zipSync, strToU8 } from "fflate"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { DEFAULT_HARNESSES, RunnerTurnRequestSchema } from "@moyai/shared"
import { turnMcpServers } from "./acp-bridge.js"
import { agentDirectoryMode, agentFileMode } from "./agent-isolation.js"
import { registerSkills } from "./skills.js"
import { registerRunnerHttpTelemetry } from "./telemetry.js"

const ref = { name: "handoff", id: "one", version: "1", updatedAt: null }
const archive = Buffer.from(zipSync({ "SKILL.md": strToU8("Use notes.txt"), "notes.txt": strToU8("Test notes") }))

// What Finder's Compress produces for a skill folder.
const wrapped = Buffer.from(zipSync({
  "handoff/": new Uint8Array(), "handoff/SKILL.md": strToU8("Use notes.txt"), "handoff/docs/": new Uint8Array(),
  "handoff/docs/notes.txt": strToU8("Test notes"), "handoff/.DS_Store": strToU8("x"), "__MACOSX/handoff/._SKILL.md": strToU8("x"),
}))

it("offers lazy discovery, isolates credentials and cleans up selected files at turn end", async t => {
  const app = Fastify()
  const calls: unknown[] = []
  let offline = false
  app.post("/api/internal/gateway/v1/skills", async (request, reply) => {
    assert.equal(request.headers.authorization, "Bearer example-skills")
    calls.push(request.body)
    const body = request.body as { action: string; skill?: { name: string } }
    if (offline || (body.action === "load" && body.skill?.name === "broken")) return reply.code(503).send("upstream detail")
    if (body.action === "load" && (body.skill as unknown) === "missing") return reply.code(404).send("upstream detail")
    if (body.action === "load" && (body.skill as unknown) === "stale") return reply.code(409).send("upstream detail")
    if (body.action === "load" && (body.skill as unknown) === "unportable") return reply.code(422).send("upstream detail")
    if (body.action === "load" && (body.skill as unknown) === "wrapped") return reply.type("application/zip").send(wrapped)
    if (body.action === "load" && (body.skill as unknown) === "garbage") return reply.type("application/zip").send(Buffer.from("not a zip archive"))
    if ((body.skill as unknown) === "dropped" || (body as { query?: string }).query === "dropped") {
      reply.hijack()
      reply.raw.writeHead(200, { "content-type": "application/zip" })
      reply.raw.write("PK")
      reply.raw.destroy()
      return reply
    }
    if (body.action === "search" && (body as { query?: string }).query === "malformed") return { skills: null }
    if ((request.body as { action: string }).action === "search") {
      return { skills: [{ ...ref, description: "Shift notes", portable: true }, { name: "legacy", portable: false }], nextOffset: 5 }
    }
    return reply.type("application/zip").send(archive)
  })
  const root = await app.listen({ port: 0, host: "localhost" })
  t.after(() => app.close())
  const runner = Fastify()
  const previous = process.env.MOYAI_INTERNAL_URL
  process.env.MOYAI_INTERNAL_URL = root + "/"
  const skills = registerSkills(runner)
  if (previous === undefined) delete process.env.MOYAI_INTERNAL_URL
  else process.env.MOYAI_INTERNAL_URL = previous
  t.after(async () => { await skills.end(); await runner.close() })
  await runner.listen({ port: 0, host: "localhost" })
  const request = RunnerTurnRequestSchema.parse({
    sessionId: "example", runId: "first", writerEpoch: 1, prompt: "Prepare a handoff",
    harness: DEFAULT_HARNESSES[0], modelId: "test", gatewayApiKey: "example-model",
    gatewayBaseUrl: root + "/api/internal/gateway/v1",
    attribution: { "x-moyai-user-id": "sample", "x-moyai-session-id": "example", "x-moyai-run-id": "first", "x-moyai-harness-id": "claude-code" },
  })
  const controller = new AbortController()
  assert.equal(await skills.begin(request, controller.signal), undefined)
  const authorized = { ...request, skills: { token: "example-skills", selected: [] } }
  const equivalent = registerSkills(Fastify(), "https://moyai.example")
  assert.ok(await equivalent.begin({
    ...authorized, gatewayBaseUrl: "https://MOYAI.example:443/api/internal/gateway/v1",
  }, controller.signal))
  await equivalent.end()
  const wrongServer = { ...authorized, gatewayBaseUrl: "https://other.example/api/internal/gateway/v1" }
  assert.equal(await skills.begin(wrongServer, controller.signal), undefined)
  await assert.rejects(skills.begin({ ...wrongServer, skills: { ...authorized.skills, selected: [ref] } }, controller.signal), /MOYAI_PUBLIC_URL/)
  const first = await skills.begin(authorized, controller.signal)
  const local = first!.skillServer!
  assert.equal(first?.prompt, request.prompt)
  assert.notEqual(local.token, authorized.skills.token)
  assert.deepEqual(turnMcpServers({ ...request, skillServer: local }), [])
  assert.deepEqual(turnMcpServers({ ...request, skillServer: local }, { mcpCapabilities: { http: true } }).map(s => s.name), ["skills"])
  assert.ok(!("skillServer" in RunnerTurnRequestSchema.parse({ ...authorized, skillServer: local })))
  const client = new Client({ name: "test", version: "1" })
  t.after(() => client.close())
  const headers = { authorization: "Bearer " + local.token }
  await client.connect(new StreamableHTTPClientTransport(new URL(local.url), { requestInit: { headers } }))
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ["search_skills", "load_skill"])
  assert.equal(calls.length, 0)
  const search = await client.callTool({ name: "search_skills", arguments: { query: "handoff", offset: 2 } })
  assert.deepEqual(calls, [{ action: "search", query: "handoff", offset: 2 }])
  assert.deepEqual(search.content, [{ type: "text", text: JSON.stringify({ skills: [{ name: "handoff", description: "Shift notes" }], nextOffset: 5 }) }])
  const load = () => client.callTool({ name: "load_skill", arguments: { name: "handoff" } })
  offline = true
  const error = await load()
  assert.equal(error.isError, true)
  assert.doesNotMatch(JSON.stringify(error), /upstream detail|example-skills/)
  assert.match((error.content as { text: string }[])[0].text, /^Moyai tool error: skills\.hub_unavailable\n/)
  const searchError = await client.callTool({ name: "search_skills", arguments: { query: "handoff", offset: 2 } })
  assert.equal(searchError.isError, true)
  assert.doesNotMatch(JSON.stringify(searchError), /upstream detail|example-skills/)
  assert.match((searchError.content as { text: string }[])[0].text, /^Moyai tool error: skills\.hub_unavailable\n/)
  offline = false
  const missing = await client.callTool({ name: "load_skill", arguments: { name: "missing" } })
  assert.equal(missing.isError, true)
  assert.doesNotMatch(JSON.stringify(missing), /upstream detail|example-skills/)
  assert.match((missing.content as { text: string }[])[0].text, /^Moyai tool error: skills\.not_found\n[^]*search_skills/)
  // A 404 also covers a private skill, so the agent is told sharing is the way out, not another load.
  assert.match((missing.content as { text: string }[])[0].text, /private and not shared with this account[^]*owner has to share it/)
  await t.test("names a missing skill and advises discovery instead of retry", () => {
    assert.match((missing.content as { text: string }[])[0].text, /Skill "\/missing"[^]*search_skills[^]*do not retry load_skill/)
  })
  const classified = async (name: string, pattern: RegExp) => {
    const failure = await client.callTool({ name: "load_skill", arguments: { name } })
    assert.equal(failure.isError, true)
    assert.doesNotMatch(JSON.stringify(failure), /upstream detail|example-skills/)
    assert.match((failure.content as { text: string }[])[0].text, pattern)
    return (failure.content as { text: string }[])[0].text
  }
  await classified("stale", /^Moyai tool error: skills\.not_found\n[^]*search_skills/)
  const unportable = await classified("unportable", /^Moyai tool error: skills\.archive_invalid\n[^]*has no loadable SKILL\.md archive in LiteLLM/)
  await t.test("tells the model not to retry a missing archive", () => {
    assert.match(unportable, /Skill "\/unportable"[^]*Do not retry load_skill or manage_skills download[^]*publisher/)
  })
  await classified("garbage", /^Moyai tool error: skills\.archive_invalid\n[^]*archive is invalid/)
  await classified("dropped", /^Moyai tool error: skills\.hub_unavailable\n/)
  // A name the schema used to reject as a bare "invalid arguments" either
  // resolves to the skill it plainly means or says what a name looks like.
  for (const name of ["/Missing", "litellm:missing", " skills/MISSING "]) {
    await classified(name, /^Moyai tool error: skills\.not_found\n/)
    assert.deepEqual(calls.at(-1), { action: "load", skill: "missing" })
  }
  const before = calls.length
  // A path with more than one prefix is not a name, even when it ends in one.
  for (const name of ["my skill", "release_notes", "", "../missing/..", "a/b/missing", "/a/b:missing", "//missing", "../missing", "a:b:missing", ":missing"]) {
    await classified(name, /^Moyai tool error: skills\.invalid_name\n[^]*lowercase letters, digits and hyphens[^]*search_skills/)
  }
  assert.equal(calls.length, before)
  const folder = await client.callTool({ name: "load_skill", arguments: { name: "wrapped" } })
  const folderText = (folder.content as { text: string }[])[0].text
  assert.match(folderText, /^Skill \/wrapped\nDirectory: .*\nFiles: SKILL\.md, docs\/notes\.txt\n\nUse notes\.txt$/)
  assert.equal(await readFile(join(/Directory: (.*)/.exec(folderText)![1], "docs/notes.txt"), "utf8"), "Test notes")
  const droppedSearch = await client.callTool({ name: "search_skills", arguments: { query: "dropped", offset: 2 } })
  assert.equal(droppedSearch.isError, true)
  assert.match((droppedSearch.content as { text: string }[])[0].text, /^Moyai tool error: skills\.hub_unavailable\n/)
  const malformedSearch = await client.callTool({ name: "search_skills", arguments: { query: "malformed", offset: 2 } })
  assert.equal(malformedSearch.isError, true)
  assert.match((malformedSearch.content as { text: string }[])[0].text, /^Moyai tool error: skills\.hub_unavailable\n/)
  const loaded = await load()
  assert.deepEqual(await load(), loaded)
  assert.equal(calls.length, 15)
  const directory = /Directory: (.+)/.exec((loaded.content as { text: string }[])[0].text)![1]
  assert.equal(await readFile(join(directory, "notes.txt"), "utf8"), "Test notes")
  const probe = () => runner.inject({ method: "POST", url: "/skills/mcp", headers, payload: {} })
  controller.abort()
  assert.equal((await probe()).statusCode, 403)
  await skills.end()
  await assert.rejects(stat(directory), { code: "ENOENT" })

  const selected = { ...request, skills: { ...authorized.skills, selected: [ref] } }
  const second = await skills.begin(selected, new AbortController().signal)
  assert.deepEqual(calls.at(-1), { action: "load", skill: ref })
  assert.match(second!.prompt, /Use notes\.txt\n\nUser request:\nPrepare a handoff/)
  assert.notEqual(second?.skillServer?.token, local.token)
  assert.equal((await probe()).statusCode, 403)
  await skills.end()
  // A newer server already marks the message.
  const marked = await skills.begin({ ...selected, prompt: "User request:\nPrepare a handoff" }, new AbortController().signal)
  assert.match(marked!.prompt, /Use notes\.txt\n\n(User request:\n)+Prepare a handoff$/)
  await skills.end()
  offline = true
  const warnings: string[] = []
  const failed = await skills.begin(selected, new AbortController().signal, message => warnings.push(message))
  assert.deepEqual(warnings, ["Couldn’t load /handoff. Select it again or send without it."])
  assert.match(failed!.prompt, /skill \/handoff failed to load.*Say so to the user in text before your next tool call\.\n\nUser request:\nPrepare a handoff/s)
  assert.doesNotMatch(failed!.prompt + warnings.join(" "), /upstream detail|example-skills/)
  assert.ok(failed?.skillServer)
  await skills.end()
  // Cancellation is not downgraded to a recoverable failed load.
  await assert.rejects(skills.begin(selected, AbortSignal.abort()), { name: "AbortError" })
  await skills.end()
  offline = false
  const mixed = { ...request, skills: { ...authorized.skills, selected: [ref, { ...ref, name: "broken", id: "two" }] } }
  const partialWarnings: string[] = []
  const partial = await skills.begin(mixed, new AbortController().signal, message => partialWarnings.push(message))
  assert.deepEqual(partialWarnings, ["Couldn’t load /broken. Select it again or send without it."])
  assert.match(partial!.prompt, /Use notes\.txt[\s\S]*skill \/broken failed to load[\s\S]*User request:\nPrepare a handoff/)
  await skills.end()
})

it("filters management schemas on discovery and refuses hidden calls after revocation", async t => {
  const app = Fastify()
  const runner = Fastify()
  const calls: object[] = []
  let allowed = ["upload", "get"]
  let mcp = ["request", "list"]
  let statuses: number[] = []
  let disconnect = false
  let discoveryUnavailable = false
  let denied: { detail?: string } | undefined
  let rejected: { status: number; detail?: string; retryAfter?: string } | undefined
  app.post("/api/internal/gateway/v1/management", async (request, reply) => {
    assert.equal(request.headers.authorization, "Bearer test-management")
    const body = request.body as { group: string }
    if (body.group === "discover") {
      if (denied) return reply.code(403).send(denied)
      if (discoveryUnavailable) {
        discoveryUnavailable = false
        return reply.code(503).send({ error: "Unavailable" })
      }
      return { skills: allowed, mcp }
    }
    calls.push(body)
    if (disconnect) {
      disconnect = false
      reply.hijack()
      reply.raw.destroy()
      return
    }
    const status = statuses.shift()
    if (status) return reply.code(status).send({ error: "Unavailable" })
    if (rejected) {
      if (rejected.retryAfter) reply.header("retry-after", rejected.retryAfter)
      return reply.code(rejected.status).send({ error: "Gateway rejected the action.", detail: rejected.detail })
    }
    if (allowed.includes("scan_submission")) return reply.code(503).send({ detail: "Security scanning is not configured" })
    if (allowed.some(action => /^download(?:$|_)/.test(action))) return reply.type("application/zip").send(archive)
    return reply.send({ status: "pending_review" })
  })
  const root = await app.listen({ port: 0, host: "localhost" })
  const skills = registerSkills(runner, root)
  t.after(async () => { await skills.end(); await runner.close(); await app.close() })
  await runner.listen({ port: 0, host: "localhost" })
  const turn = await skills.begin(RunnerTurnRequestSchema.parse({
    sessionId: "example", runId: "first", writerEpoch: 1, prompt: "Prepare notes",
    harness: DEFAULT_HARNESSES[0], modelId: "test", gatewayApiKey: "example-model",
    gatewayBaseUrl: root + "/api/internal/gateway/v1",
    skills: { token: "test-read", selected: [], management: "test-management" },
    attribution: { "x-moyai-user-id": "sample", "x-moyai-session-id": "example", "x-moyai-run-id": "first", "x-moyai-harness-id": "claude-code" },
  }), new AbortController().signal)
  const endpoint = turn!.skillServer!
  const client = new Client({ name: "test", version: "1" })
  t.after(() => client.close())
  const headers = { authorization: "Bearer " + endpoint.token }
  await client.connect(new StreamableHTTPClientTransport(new URL(endpoint.url), { requestInit: { headers } }))
  const skillTool = async () => (await client.listTools()).tools.find(tool => tool.name === "manage_skills")
  const schema = async () => (await skillTool())?.inputSchema
  const mcpSchema = async () => (await client.listTools()).tools.find(tool => tool.name === "manage_mcp")?.inputSchema
  const member = JSON.stringify(await mcpSchema())
  assert.match(member, /"request"/)
  assert.doesNotMatch(member, /"create"|"approve"|"allow_all_keys"/)
  mcp = ["create", "approve"]
  assert.match(JSON.stringify(await mcpSchema()), /"approve"/)
  const create = { action: "create", server: { server_name: "docs", url: "https://example.org/mcp" } }
  const manage = (operation = create) => client.callTool({ name: "manage_mcp", arguments: { operation } })
  await t.test("reports a discovery denial at call time without advertising either management tool", async () => {
    try {
      for (const [body, expected] of [
        [{ detail: "This account cannot manage gateway MCP servers" },
          "HTTP 403: This account cannot manage gateway MCP servers\nCheck your gateway permissions. Do not repeat this call unchanged."],
        [{}, "Gateway returned HTTP 403. Check your gateway permissions. Do not repeat this call unchanged."],
      ] as const) {
        assert.ok(await mcpSchema())
        denied = body
        const result = await manage()
        assert.equal(result.isError, true)
        assert.deepEqual(result.content, [{ type: "text", text: "Moyai tool error: skills.management_access_denied\n" + expected +
          "\nUse already-connected MCP tools, or ask a gateway admin for management access." }])
        const names = (await client.listTools()).tools.map(tool => tool.name)
        assert.deepEqual(names, ["search_skills", "load_skill"])
        denied = undefined
      }
      assert.equal(calls.length, 0)
    } finally {
      denied = undefined
    }
  })
  await t.test("suggests supported alternatives after management permissions are revoked", async () => {
    try {
      assert.ok(await mcpSchema())
      assert.ok(await schema())
      allowed = mcp = []
      for (const [result, explanation] of [
        [await manage(), /lacks gateway MCP management permissions.*already-connected MCP tools/s],
        [await client.callTool({ name: "manage_skills", arguments: { operation: { action: "upload" } } }),
          /lacks Skills Hub management permissions.*search_skills.*load_skill/s],
      ] as const) {
        assert.equal(result.isError, true)
        assert.match(JSON.stringify(result.content), /Moyai tool error: mcp\.tool_unavailable/)
        assert.match(JSON.stringify(result.content), explanation)
      }
      assert.equal(calls.length, 0)
    } finally {
      allowed = ["upload", "get"]
      mcp = ["create", "approve"]
    }
  })
  assert.ok((await manage({ ...create, server: { server_name: "blender", url: "https://github.com/blender/blender" } })).isError)
  assert.equal(calls.length, 0)
  assert.equal((await manage()).isError, false)
  assert.deepEqual(calls.pop(), { group: "mcp", operation: create })
  mcp = ["request"]
  assert.ok((await manage()).isError)
  mcp = []
  assert.equal(await mcpSchema(), undefined)
  const visible = JSON.stringify(await schema())
  assert.match(visible, /"upload"/)
  assert.doesNotMatch(visible, /"approve"|"delete"|"scan_archive"|"scan_source"|test-management/)
  assert.match((await skillTool())!.description!, /upload.*import.*without a draft scan/i)
  const operation = { action: "upload", archive: { markdown: "Sample" } }
  const invoke = () => client.callTool({ name: "manage_skills", arguments: { operation } })
  assert.match(JSON.stringify((await invoke()).content), /pending_review/)
  allowed = ["get"]
  assert.doesNotMatch(JSON.stringify(await schema()), /"upload"/)
  assert.ok((await invoke()).isError)
  assert.deepEqual(calls, [{ group: "skills", operation }])
  await t.test("types each rejected management call and says not to repeat it unchanged", async () => {
    allowed = ["upload"]
    try {
      for (const [response, errorClass, guidance] of [
        [{ status: 429, detail: "Skills Hub allows 10 uploads or imports per minute per user", retryAfter: "60" },
          "rate_limited", /Retry after 60 seconds, not sooner\..*one at a time/],
        [{ status: 429, retryAfter: new Date(Date.now() + 90_000).toUTCString() }, "rate_limited", /Retry after (?:8\d|9\d) seconds/],
        [{ status: 429 }, "rate_limited", /Wait before retrying\./],
        [{ status: 400 }, "invalid_request", /Do not repeat this call unchanged/],
        [{ status: 422, detail: "Unable to download the repository at the requested ref" }, "invalid_request", /Do not repeat this call unchanged/],
        [{ status: 409, detail: "A skill named notes already exists" }, "conflict", /Do not repeat this call unchanged.*update/],
        [{ status: 401 }, "access_denied", /Sign in with SSO again/],
        [{ status: 403, detail: "Not allowed" }, "access_denied", /Do not repeat this call unchanged/],
        [{ status: 404, detail: "Skill not found" }, "not_found", /Do not repeat this call unchanged/],
        [{ status: 500 }, "failed", /Check the current gateway state before retrying/],
      ] as const) {
        rejected = response
        const before: number = calls.length
        const result = await client.callTool({ name: "manage_skills", arguments: { operation } })
        const text = (result.content as { text: string }[])[0].text
        assert.equal(result.isError, true)
        assert.ok(text.startsWith("Moyai tool error: skills.management_" + errorClass + "\n"), text)
        assert.match(text, new RegExp("HTTP " + response.status + "\\b"))
        if ("detail" in response) assert.ok(text.includes(response.detail), text)
        assert.match(text.replaceAll("\n", " "), guidance)
        assert.equal(calls.length, before + 1)
      }
    } finally {
      rejected = undefined
    }
  })
  allowed = ["scan_submission"]
  const scan = await client.callTool({ name: "manage_skills", arguments: { operation: { action: "scan_submission", submission_id: "pending" } } })
  assert.equal(scan.isError, true)
  assert.deepEqual(scan.content, [{ type: "text", text: "Moyai tool error: skills.management_network_error\n" +
    "HTTP 503: Security scanning is not configured\nCheck the current gateway state before retrying." }])
  await t.test("retries transient Skills reads once and preserves status without retrying writes", async () => {
    allowed = ["list", "get", "upload"]
    const call = (operation: object) => client.callTool({ name: "manage_skills", arguments: { operation } })
    const before = calls.length
    statuses = [503]
    assert.equal((await call({ action: "list" })).isError, false)
    assert.equal(calls.length, before + 2)
    statuses = [502, 504, 503]
    const unavailable = await call({ action: "get", name: ref.name })
    assert.equal(unavailable.isError, true)
    assert.match(JSON.stringify(unavailable.content), /HTTP 504/)
    assert.equal(calls.length, before + 4)
    const mutation = await call(operation)
    assert.equal(mutation.isError, true)
    assert.match(JSON.stringify(mutation.content), /HTTP 503/)
    assert.equal(calls.length, before + 5)
    statuses = [403]
    assert.equal((await call({ action: "list" })).isError, true)
    assert.equal(calls.length, before + 6)
    discoveryUnavailable = true
    assert.ok(await skillTool())
    disconnect = true
    assert.equal((await call({ action: "get", name: ref.name })).isError, false)
    assert.equal(calls.length, before + 8)
    disconnect = true
    assert.match(JSON.stringify((await call(operation)).content), /network error/)
    assert.equal(calls.length, before + 9)
  })
  allowed = ["download"]
  const result = await client.callTool({ name: "manage_skills", arguments: { operation: { action: "download", name: ref.name } } })
  const text = (result.content as { text: string }[])[0].text
  const path = /^Downloaded to (.+) for this turn\.$/.exec(text)?.[1]
  assert.ok(path)
  assert.deepEqual(await readFile(path), archive)
  assert.equal((await stat(dirname(path))).mode & 0o777, agentDirectoryMode)
  assert.equal((await stat(path)).mode & 0o777, agentFileMode)
  await t.test("retries transient Skills archive downloads before saving", async () => {
    for (const operation of [
      { action: "download", name: ref.name },
      { action: "download_version", name: ref.name, version_id: ref.version },
      { action: "download_submission", submission_id: "pending" },
    ]) {
      allowed = [operation.action]
      statuses = [503]
      const before: number = calls.length
      const result = await client.callTool({ name: "manage_skills", arguments: { operation } })
      assert.equal(result.isError, false, operation.action)
      assert.deepEqual(calls.slice(before), Array(2).fill({ group: "skills", operation }))
      const text = (result.content as { text: string }[])[0].text
      const path = /^Downloaded to (.+) for this turn\.$/.exec(text)?.[1]
      assert.ok(path)
      assert.deepEqual(await readFile(path), archive)
    }
  })
  allowed = []
  assert.equal(await schema(), undefined)
  await skills.end()
  await assert.rejects(stat(path), { code: "ENOENT" })
})

it("records sanitized relay status and transport error attributes on the active span", async t => {
  const exporter = new InMemorySpanExporter()
  const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
  provider.register()
  t.after(async () => {
    await provider.shutdown()
    trace.disable()
  })

  const app = Fastify()
  let mode: "502" | "reset" = "502"
  app.post("/api/internal/gateway/v1/skills", async (_request, reply) => {
    if (mode === "502") return reply.code(502).send("sensitive upstream detail")
    reply.hijack()
    reply.raw.destroy()
    return reply
  })
  const root = await app.listen({ port: 0, host: "localhost" })
  t.after(() => app.close())

  const runner = Fastify()
  registerRunnerHttpTelemetry(runner)
  const previous = process.env.MOYAI_INTERNAL_URL
  process.env.MOYAI_INTERNAL_URL = root + "/"
  const skills = registerSkills(runner)
  if (previous === undefined) delete process.env.MOYAI_INTERNAL_URL
  else process.env.MOYAI_INTERNAL_URL = previous
  t.after(async () => { await skills.end(); await runner.close() })
  await runner.listen({ port: 0, host: "localhost" })

  const request = RunnerTurnRequestSchema.parse({
    sessionId: "diag", runId: "r1", writerEpoch: 1, prompt: "Check skills",
    harness: DEFAULT_HARNESSES[0], modelId: "test", gatewayApiKey: "example-model",
    gatewayBaseUrl: root + "/api/internal/gateway/v1",
    attribution: { "x-moyai-user-id": "sample", "x-moyai-session-id": "diag", "x-moyai-run-id": "r1", "x-moyai-harness-id": "claude-code" },
    skills: { token: "example-skills", selected: [] },
  })
  const started = await skills.begin(request, new AbortController().signal)
  const local = started!.skillServer!
  const client = new Client({ name: "test", version: "1" })
  t.after(() => client.close())
  await client.connect(new StreamableHTTPClientTransport(new URL(local.url), {
    requestInit: { headers: { authorization: "Bearer " + local.token } },
  }))

  exporter.reset()
  await client.callTool({ name: "search_skills", arguments: { query: "ydrive" } })
  const statusSpan = exporter.getFinishedSpans().find(s => s.name === "POST /skills/mcp")
  assert.equal(statusSpan?.attributes["moyai.skills.relay_status"], 502)

  exporter.reset()
  const browseResult = await client.callTool({ name: "search_skills", arguments: { query: "" } })
  assert.notEqual(browseResult.isError, true)
  const browseSpan = exporter.getFinishedSpans().find(s => s.name === "POST /skills/mcp")
  assert.equal(browseSpan?.attributes["moyai.skills.relay_status"], 502)
  assert.equal(browseSpan?.attributes["moyai.skills.name"], undefined)

  exporter.reset()
  await client.callTool({ name: "load_skill", arguments: { name: " skills/MISSING " } })
  const loadSpan = exporter.getFinishedSpans().find(s => s.name === "POST /skills/mcp")
  assert.equal(loadSpan?.attributes["moyai.skills.name"], "missing")

  exporter.reset()
  await client.callTool({ name: "load_skill", arguments: { name: "../not-a-name" } })
  const invalidSpan = exporter.getFinishedSpans().find(s => s.name === "POST /skills/mcp")
  assert.equal(invalidSpan?.attributes["moyai.skills.name"], undefined)

  mode = "reset"
  exporter.reset()
  await client.callTool({ name: "search_skills", arguments: { query: "ydrive" } })
  const resetSpan = exporter.getFinishedSpans().find(s => s.name === "POST /skills/mcp")
  assert.equal(resetSpan?.attributes["moyai.skills.transport_error"], "TypeError")
  assert.ok(typeof resetSpan?.attributes["moyai.skills.transport_code"] === "string")
})
