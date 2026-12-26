import test from "node:test"
import assert from "node:assert/strict"
import { inspect } from "node:util"
import { z } from "zod"
import { DEFAULT_HARNESSES } from "./catalog.js"
import { RunnerTurnRequestSchema } from "./protocol.js"
import { reveal, seal, Secret, secret, secretOrEmpty, secretPaths } from "./secret.js"

test("a secret never prints its value", () => {
  const key = new Secret("hunter2")
  for (const text of [JSON.stringify({ key }), inspect({ key }), inspect(key)]) assert.ok(!text.includes("hunter2"), text)
  assert.throws(() => `Bearer ${key}`, /Call reveal/)
  assert.throws(() => "Bearer " + key, /Call reveal/)
  assert.equal(reveal(key), "hunter2")
})

test("a secret field is a string on the wire and a Secret in code", () => {
  const schema = z.object({ key: secret(), spare: secretOrEmpty(), bag: z.record(z.string(), secret()).optional() })
  const parsed = schema.parse({ key: "k1", spare: "", bag: { A: "a1" } })
  assert.ok(parsed.key instanceof Secret)
  assert.equal(parsed.spare, undefined)
  assert.deepEqual(schema.encode(parsed), { key: "k1", spare: "", bag: { A: "a1" } })
  assert.equal(schema.safeParse({ key: "", spare: "" }).success, false)
})

test("sealing an empty or missing value gives no secret", () => {
  assert.equal(seal(""), undefined)
  assert.equal(seal(undefined), undefined)
  assert.equal(reveal(seal("k1")!), "k1")
})

test("a turn request survives the trip from server to runner", () => {
  const endpoint = (name: string) => ({ url: `https://moyai.example/api/internal/${name}/run`, token: `${name}-token` })
  const wire = {
    sessionId: "session", runId: "run", writerEpoch: 1, prompt: "hello", history: [], nativeSessionId: null,
    harness: DEFAULT_HARNESSES[0], modelId: "model", gatewayBaseUrl: "https://gateway.example/v1", gatewayApiKey: "gateway-key",
    nativeStateKey: "a".repeat(43), uploadToken: "upload", publication: { token: "publish", previewsEnabled: true, previewKey: "preview" },
    gitHubRefresh: { capability: "refresh", expiresAt: 1, repositories: ["acme/demo"] },
    workloadIdentity: { url: "https://moyai.example/token", capability: "workload", expiresAt: 1 },
    gatewayMcpToken: "mcp", gatewayImageToken: "image", gatewayScriptToken: "script",
    skills: { token: "skills", selected: [], management: "manage" }, slackToken: "slack",
    delegation: endpoint("delegation"), knowledge: endpoint("knowledge"), sessionLookup: endpoint("session-lookup"),
    orchestration: endpoint("orchestration"), onePasswordGrant: "vault", acpPeerToken: "peer",
    attribution: { "x-moyai-user-id": "user", "x-moyai-session-id": "session", "x-moyai-run-id": "run", "x-moyai-harness-id": "claude-code" },
    restoreUrl: null, workspaceFiles: {}, env: { PLAIN: "value" }, personalSecrets: { EXAMPLE: "personal" },
    computerKey: "computer", steeringKey: "steer",
  }
  const request = RunnerTurnRequestSchema.parse(wire)
  assert.ok(!JSON.stringify(request).includes("-token") && !JSON.stringify(request).includes("gateway-key"))
  assert.deepEqual(RunnerTurnRequestSchema.encode(request), wire)
})

test("a schema lists where its secrets are", () => {
  const schema = z.object({
    plain: z.string(), key: secret().optional(), nested: z.object({ token: secret(), url: z.string() }).optional(),
    bag: z.record(z.string(), secret()), list: z.array(z.object({ spare: secretOrEmpty() })).default([]),
  })
  assert.deepEqual(secretPaths(schema), ["key", "nested.token", "bag.*", "list.*.spare"])
})

test("a secret is listed behind a description, a check, or a union", () => {
  const schema = z.object({
    described: secret().describe("A key"), checked: secret().refine(() => true),
    either: z.union([z.object({ token: secret() }), z.object({ name: z.string() })]),
  })
  assert.deepEqual(secretPaths(schema), ["described", "checked", "either.token"])
})

test("listing secrets fails on a schema it cannot look inside", () => {
  assert.throws(() => secretPaths(z.object({ pair: z.tuple([secret(), z.string()]) })), /tuple schema at "pair"/)
  assert.throws(() => secretPaths(z.object({ key: secret().transform(value => value) })), /pipe schema at "key"/)
})
