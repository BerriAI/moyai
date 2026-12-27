import test from "node:test"
import assert from "node:assert/strict"
import { inspect } from "node:util"
import { z } from "zod"
import { DEFAULT_HARNESSES } from "./catalog.js"
import { RunnerTurnRequestSchema } from "./protocol.js"
import { reveal, seal, Secret, secret, secretOrEmpty, secretPaths, secretsIn } from "./secret.js"
import { withGrantsInEnv, withoutGrantsInEnv } from "./turn-grants.js"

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
    orchestration: endpoint("orchestration"), onePasswordGrant: "vault",
    secretSources: [{ id: "onepassword", label: "1Password", levels: ["vault", "item", "field"], token: "vault" }], acpPeerToken: "peer",
    attribution: { "x-moyai-user-id": "user", "x-moyai-session-id": "session", "x-moyai-run-id": "run", "x-moyai-harness-id": "claude-code" },
    restoreUrl: null, workspaceFiles: {}, env: { PLAIN: "value" }, personalSecrets: { EXAMPLE: "personal" },
    relayedSecrets: { STRIPE_KEY: { host: "api.example.com", value: "relayed" } },
    gatewayServices: {
      url: "https://moyai.example/api/internal/gateway/apis/", token: "services",
      available: [{ name: "stripe", type: "http", url: "https://api.example.com", howToUse: "", hosts: [], allow: [{ methods: ["GET"], paths: ["/*"], asks: false }] }],
    },
    computerKey: "computer", steeringKey: "steer",
    gitRelay: { baseUrl: "https://moyai.example/api/internal/git/", token: "git-token", hosts: ["gitlab.example.com"], identities: { "gitlab.example.com": { name: "a", email: "a@example.com" } } },
    gitHubApiRelay: { baseUrl: "https://moyai.example/api/internal/github/api/", token: "api-token" },
  }
  const request = RunnerTurnRequestSchema.parse(wire)
  assert.ok(!JSON.stringify(request).includes("-token") && !JSON.stringify(request).includes("gateway-key"))
  assert.deepEqual(RunnerTurnRequestSchema.encode(request), wire)
  assert.equal(secretsIn(request).length, secretPaths(RunnerTurnRequestSchema).length, "every secret field is found by value")
  assert.ok(secretsIn(request).map(reveal).includes("git-token"))

  // An older runner reads the grants from env, and an older server sends them only there.
  const both = withGrantsInEnv(RunnerTurnRequestSchema.encode(request))
  assert.deepEqual(JSON.parse(both.env.MOYAI_GIT_READ_RELAY!), wire.gitRelay)
  assert.deepEqual(JSON.parse(both.env.MOYAI_GITHUB_API_RELAY!), wire.gitHubApiRelay)
  const { gitRelay, gitHubApiRelay, ...older } = both
  assert.deepEqual(withoutGrantsInEnv(both), wire)
  assert.deepEqual(withoutGrantsInEnv(older), wire)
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

test("a grant that cannot be read from env fails without repeating it", () => {
  const field = RunnerTurnRequestSchema.shape.gitRelay
  for (const text of ["{hunter2", JSON.stringify("hunter2"), JSON.stringify({ baseUrl: "https://moyai.example/", tokn: "hunter2" })]) {
    const { gitRelay, env } = withoutGrantsInEnv({ env: { MOYAI_GIT_READ_RELAY: text } }) as { gitRelay: unknown; env: object }
    assert.deepEqual(env, {})
    const result = field.safeParse(gitRelay)
    assert.ok(!result.success && !result.error.message.includes("hunter2"))
  }
})

// Plain strings whose name sounds like a credential. Add one here only if knowing it gives no access.
const notSecret = ["condition.signature", "workspacePreparation.signature"]

test("a field that sounds like a credential is a secret", () => {
  const secrets = new Set(secretPaths(RunnerTurnRequestSchema))
  type Node = { type?: string; properties?: Record<string, Node>; items?: Node; additionalProperties?: Node | boolean; anyOf?: Node[]; oneOf?: Node[] }
  const strings = (node: Node, path: string[]): string[] => [
    ...(node.type === "string" ? [path.join(".")] : []),
    ...Object.entries(node.properties ?? {}).flatMap(([key, child]) => strings(child, [...path, key])),
    ...[node.items, node.additionalProperties].flatMap(child => child && typeof child === "object" ? strings(child, [...path, "*"]) : []),
    ...[...node.anyOf ?? [], ...node.oneOf ?? []].flatMap(child => strings(child, path)),
  ]
  const sounding = /token|key|secret|password|credential|capability|grant|signature|auth(?!or)/i
  const plain = strings(z.toJSONSchema(RunnerTurnRequestSchema, { io: "input", unrepresentable: "any" }) as Node, [])
    .filter(path => sounding.test(path.split(".").at(-1)!) && !secrets.has(path))
  assert.deepEqual([...new Set(plain)].sort(), notSecret, "declare it with secret(), as AGENTS.md describes")
})
