import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdtemp, readFile, rm, symlink, truncate, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it } from "node:test"
import Fastify from "fastify"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { DEFAULT_HARNESSES, GATEWAY_REQUEST_BYTES, RunnerTurnRequestSchema, Secret, type RunnerStreamEvent } from "@moyai/shared"
import { turnMcpServers } from "./acp-bridge.js"
import { registerImages } from "./images.js"

it("gives HTTP adapters a turn-local image tool, a file path and no image bytes", async t => {
  const workspace = await mkdtemp(join(tmpdir(), "moyai-images-"))
  const app = Fastify()
  const runner = Fastify()
  const bytes = Buffer.from("test-only raster bytes")
  let name = `image-${randomUUID()}.png`
  let status = 200
  let failureReason: string | undefined
  let calls = 0
  let referenceBase64: string | string[] | undefined
  app.post("/api/internal/gateway/v1/images/generations", async (request, reply) => {
    calls++
    assert.equal(request.headers.authorization, "Bearer example-image")
    assert.deepEqual(request.body, { prompt: "A paper boat", quality: "low", ...(referenceBase64 && { referenceBase64 }) })
    if (failureReason) reply.header("x-moyai-image-error", failureReason)
    if (status !== 200) return reply.code(status).send("upstream detail")
    return reply.type("image/png").header("x-moyai-image", name).send(bytes)
  })
  const root = await app.listen({ port: 0, host: "localhost" })
  const images = registerImages(runner, workspace, root)
  t.after(async () => {
    images.end()
    await Promise.all([runner.close(), app.close()])
    await rm(workspace, { recursive: true, force: true })
  })
  await runner.listen({ port: 0, host: "localhost" })
  const events: RunnerStreamEvent[] = []
  const emit = (event: RunnerStreamEvent) => { events.push(event) }
  const base = RunnerTurnRequestSchema.parse({
    sessionId: "example", runId: "first", writerEpoch: 1, prompt: "Draw a paper boat",
    harness: DEFAULT_HARNESSES[0], modelId: "test", gatewayApiKey: "example-model",
    gatewayBaseUrl: root + "/api/internal/gateway/v1",
    attribution: { "x-moyai-user-id": "sample", "x-moyai-session-id": "example", "x-moyai-run-id": "first", "x-moyai-harness-id": "codex" },
  })
  const controller = new AbortController()
  const req = { ...base, gatewayImageToken: new Secret("example-image") }
  const untrusted = { ...req, gatewayBaseUrl: "https://other.example.test/api/internal/gateway/v1" }
  assert.equal(images.begin(untrusted, controller.signal, emit), undefined)
  assert.equal(images.begin(base, controller.signal, emit), undefined)
  const imageServer = images.begin(req, controller.signal, emit)!
  assert.notEqual(imageServer.token, req.gatewayImageToken)
  const additionalServers = { images: imageServer }
  assert.deepEqual(turnMcpServers({ ...base, additionalServers }), [])
  const http = { mcpCapabilities: { http: true } }
  assert.deepEqual(turnMcpServers({ ...base, additionalServers }, http).map(s => s.name), ["images"])
  assert.ok(!("additionalServers" in RunnerTurnRequestSchema.parse({ ...RunnerTurnRequestSchema.encode(req), additionalServers })))
  const client = new Client({ name: "example", version: "1" })
  t.after(() => client.close())
  const headers = { authorization: "Bearer " + imageServer.token }
  await client.connect(new StreamableHTTPClientTransport(new URL(imageServer.url), { requestInit: { headers } }))
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ["generate_image"])
  assert.equal(calls, 0)
  const generate = () => client.callTool({ name: "generate_image", arguments: { prompt: "A paper boat", quality: "low" } })
  const result = await generate()
  assert.equal(calls, 1)
  assert.deepEqual(await readFile(join(workspace, name)), bytes)
  assert.deepEqual(events, [{ type: "generated_image", name }])
  assert.ok(JSON.stringify(result).includes(join(workspace, name)))
  assert.ok(!JSON.stringify([result, events]).includes(bytes.toString("base64")))
  assert.doesNotMatch(JSON.stringify(result), /example-image/)
  const original = join(workspace, "original")
  await writeFile(original, "do not replace")
  name = `image-${randomUUID()}.png`
  await symlink(original, join(workspace, name))
  const copyError = await generate()
  assert.equal(copyError.isError, true)
  assert.match(JSON.stringify(copyError), /Moyai tool error: image\.workspace_copy_failed.*Don’t regenerate/)
  assert.equal(await readFile(original, "utf8"), "do not replace")
  name = "../original"
  assert.equal((await generate()).isError, true)
  assert.equal(events.length, 2)
  status = 403
  const denied = await generate()
  assert.equal(denied.isError, true)
  assert.doesNotMatch(JSON.stringify(denied), /upstream detail|example-image/)
  assert.equal(calls, 4)
  status = 200
  name = `image-${randomUUID()}.png`
  const edit = (reference_image: string) => client.callTool({
    name: "generate_image", arguments: { prompt: "A paper boat", quality: "low", reference_image },
  })
  const schema = (await client.listTools()).tools[0].inputSchema.properties!
  assert.ok(schema.reference_image)
  assert.ok(schema.reference_images)
  assert.ok(!schema.referenceBase64)
  const source = join(workspace, "source.png")
  const buffer = Buffer.from("sample reference bytes")
  await writeFile(source, buffer)
  referenceBase64 = buffer.toString("base64")
  const edited = await edit(source)
  assert.ok(!edited.isError)
  assert.equal(calls, 5)
  assert.deepEqual(await readFile(join(workspace, name)), bytes)
  assert.ok(!JSON.stringify([edited, events]).includes(referenceBase64))
  await symlink(source, join(workspace, "linked.png"))
  await writeFile(join(workspace, ".private.png"), buffer)
  for (const path of ["missing.png", "../source.png", ".private.png", "linked.png", "https://example.org/image.png"]) {
    assert.equal((await edit(path)).isError, true)
  }
  await truncate(source, GATEWAY_REQUEST_BYTES)
  assert.equal((await edit(source)).isError, true)
  assert.equal(calls, 5)
  referenceBase64 = undefined
  status = 502
  failureReason = "no_image"
  const failed = JSON.stringify(await generate())
  assert.match(failed, /HTTP 502.*Responses endpoint returned no image/)
  assert.doesNotMatch(failed, /upstream detail/)
  failureReason = "private-detail"
  assert.doesNotMatch(JSON.stringify(await generate()), /private-detail|upstream detail/)
  failureReason = undefined
  const unclassifiedFailure = await generate()
  assert.equal(unclassifiedFailure.isError, true)
  assert.match(JSON.stringify(unclassifiedFailure), /Moyai tool error: image\.relay_failed/)
  assert.match(JSON.stringify(unclassifiedFailure), /resolve the failure without creating a duplicate/)
  assert.equal(calls, 8)
  status = 403
  failureReason = "no_model"
  const unsupported = JSON.stringify(await generate())
  assert.match(unsupported, /No image request was sent/)
  assert.doesNotMatch(unsupported, /403|blocked|denied|upstream detail/)
  failureReason = "denied"
  assert.match(JSON.stringify(await generate()), /HTTP 403.*LiteLLM access/)

  const combine = (reference_images: string[], reference_image?: string) => client.callTool({
    name: "generate_image", arguments: { prompt: "A paper boat", quality: "low", reference_images, reference_image },
  })
  status = 200
  failureReason = undefined
  name = `image-${randomUUID()}.png`
  const second = Buffer.from("second reference")
  await writeFile(source, buffer)
  await writeFile(join(workspace, "second.png"), second)
  referenceBase64 = [second.toString("base64"), buffer.toString("base64")]
  const before = calls
  const combined = await combine(["second.png", source])
  assert.ok(!combined.isError)
  assert.equal(calls, before + 1)
  for (const encoded of referenceBase64) assert.ok(!JSON.stringify([combined, events]).includes(encoded))
  assert.ok((await combine([source], "second.png")).isError)
  assert.ok((await combine([])).isError)
  assert.ok((await combine(Array(17).fill(source))).isError)
  assert.ok((await combine([source, "linked.png"])).isError)
  // Each fits alone. Together the base64 bytes fill the budget before the JSON envelope.
  await truncate(source, GATEWAY_REQUEST_BYTES * 3 / 8)
  assert.ok((await combine([source, source])).isError)
  assert.equal(calls, before + 1, "never send a partial set of references")

  const probe = () => runner.inject({ method: "POST", url: "/images/mcp", headers, payload: {} })
  controller.abort()
  assert.equal((await probe()).statusCode, 403)
  images.end()
  const next = images.begin({ ...req, runId: "second" }, new AbortController().signal, emit)
  assert.notEqual(next?.token, imageServer.token)
  assert.equal((await probe()).statusCode, 403)
})
