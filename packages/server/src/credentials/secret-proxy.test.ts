import assert from "node:assert/strict"
import { generateKeyPairSync, randomBytes, verify, X509Certificate } from "node:crypto"
import { once } from "node:events"
import { createServer, request as httpRequest } from "node:http"
import type { AddressInfo, Socket } from "node:net"
import { test } from "node:test"
import { ItemFieldType, ItemState } from "@1password/sdk"
import { RunSchema, SessionSchema, parseSecretHosts, type Run } from "@moyai/shared"
import Fastify from "fastify"
import pg from "pg"
import { loadConfig } from "../config.js"
import { MemoryStore, PostgresStore } from "../db/store.js"
import { registerCredentialRoutes } from "../routes/credentials.js"
import { SecretBox } from "../workspace/messages.js"
import { CredentialBroker } from "./broker.js"
import { fieldPolicy, OnePasswordSecrets } from "./onepassword.js"
import { PersonalSecrets } from "./personal-secrets.js"
import { SECRET_PROXY_CONFIG_PATH, SecretProxy } from "./secret-proxy.js"

// A self-signed CA used only by these tests. Its private key was discarded.
const caCertificate = `-----BEGIN CERTIFICATE-----
MIIBhzCCAS2gAwIBAgIUcnVen3Qf1mQ1Q84BlFshNVLwy9IwCgYIKoZIzj0EAwIw
GDEWMBQGA1UEAwwNTW95YWkgdGVzdCBDQTAgFw0yNjEyMjIwOTAyMjJaGA8yMTI2
MTEyODA5MDIyMlowGDEWMBQGA1UEAwwNTW95YWkgdGVzdCBDQTBZMBMGByqGSM49
AgEGCCqGSM49AwEHA0IABHWfifGFTUY0y33AAH2qdt42g3OnfeuhQ2D+2mhmgUeP
P4I3ENEvJ8aXnIYehPWEoBPwIAf7xHARBjB9p2WUPeWjUzBRMB0GA1UdDgQWBBQL
uv47IvR4BhxDLkGts/nTvQX56TAfBgNVHSMEGDAWgBQLuv47IvR4BhxDLkGts/nT
vQX56TAPBgNVHRMBAf8EBTADAQH/MAoGCCqGSM49BAMCA0gAMEUCIQDljbV2VmKc
PoFXlAMAgfEC0nowUUcYwltw7cO1H29pBQIgRBROuRHpRS6fbOqKHti6EGaz8sIF
42BoQZIHmrKN60M=
-----END CERTIFICATE-----`
const { privateKey, publicKey } = generateKeyPairSync("ed25519")
const proxyToken = randomBytes(32).toString("hex")

async function fixture(url = "http://127.0.0.1:1") {
  const config = loadConfig({
    MOYAI_AUTH_MODE: "accounts", MOYAI_SESSION_SECRET: randomBytes(32).toString("hex"),
    MOYAI_SECRET_PROXY_URL: url, MOYAI_SECRET_PROXY_TOKEN: proxyToken, MOYAI_SECRET_PROXY_CA_CERTIFICATE: caCertificate,
    MOYAI_SECRET_PROXY_SIGNING_KEY: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  })
  const store = new MemoryStore()
  const now = new Date().toISOString()
  await store.createUser({
    id: "member", name: "Member", role: "member", email: "member@example.test", disabled: false,
    grantIds: [], teamId: null, createdAt: now, lastSignInAt: null, sessionEpoch: 0, passwordHash: null,
  })
  const session = await store.createSession(SessionSchema.parse({
    id: "thread", userId: "member", title: "Thread", harnessId: "codex", modelId: "model",
    blueprintId: "portable", sandboxId: "sandbox", writerEpoch: 1, status: "running",
    createdAt: now, updatedAt: now, lastActiveAt: now,
  }))
  const turn = (id: string, initiator: Partial<Run> = {}) => store.createRun(RunSchema.parse({
    ...session, id, sessionId: session.id, operationKey: id, initiatorUserId: "member",
    initiatorSource: "web", startedAt: now, prompt: "work", ...initiator,
  }))
  const box = new SecretBox(config.sessionSecret)
  const personalSecrets = new PersonalSecrets(config, store, box)
  const item = {
    category: "ApiCredentials" as never, tags: [] as string[],
    fields: [
      { id: "key", title: "credential", value: "real-item-key", fieldType: ItemFieldType.Concealed },
      { id: "user", title: "username", value: "robot", fieldType: ItemFieldType.Text },
    ],
  }
  let reads = 0
  const onePassword = new OnePasswordSecrets(config, store, box, async () => ({
    vaults: { list: async () => [{ id: "v", title: "Vault" }] },
    items: {
      list: async () => [{ id: "i", title: "Item", state: ItemState.Active }],
      get: async () => { reads++; return item },
    },
  }))
  await onePassword.change("ops_token")
  const secretProxy = new SecretProxy(config, store, box, personalSecrets, reference => onePassword.readField(reference))
  const app = Fastify()
  registerCredentialRoutes(app, config, { personalSecrets, onePassword, secretProxy } as unknown as CredentialBroker)
  const ask = (token: string, options: { hash?: string; bearer?: string } = {}) => app.inject({
    method: "POST", url: SECRET_PROXY_CONFIG_PATH, payload: { config_hash: options.hash ?? "" },
    headers: { authorization: `Bearer ${options.bearer ?? proxyToken}`, "x-iron-tenant-token": token },
  })
  return { app, ask, config, item, onePassword, personalSecrets, reads: () => reads, secretProxy, session, store, turn }
}

type ProxyConfig = {
  config_hash: string; rules: { host: string }[]
  secrets: { source: { value: string }; replace: { proxy_value: string }; rules: { host: string; require_tls: boolean }[] }[]
}

test("a turn gets placeholders for tokens and only the proxy can exchange them, until the run ends", async () => {
  const { ask, personalSecrets, secretProxy, session, store, turn } = await fixture()
  await personalSecrets.change("member", "STRIPE_KEY", "real-stripe", { hosts: ["api.stripe.com"] })
  await personalSecrets.change("member", "OTHER_KEY", "real-other")
  await personalSecrets.change("member", "DATABASE_URL", "postgres://user:password@db/app")
  const run = await turn("run")
  const result = await secretProxy.forTurn(session, run, { personal: true, fields: false })
  assert.ok(result?.grant)
  assert.deepEqual(result.values, { DATABASE_URL: "postgres://user:password@db/app" })
  assert.deepEqual(result.placeholders.map(({ name, hosts }) => ({ name, hosts })), [
    { name: "OTHER_KEY", hosts: [] }, { name: "STRIPE_KEY", hosts: ["api.stripe.com"] },
  ])
  assert.deepEqual(result.grant.hosts, ["*", "api.stripe.com"])
  assert.doesNotMatch(JSON.stringify([result.placeholders, result.grant]), /real-/)

  const [header, claims, signature] = result.grant.token.split(".")
  assert.ok(verify(null, Buffer.from(`${header}.${claims}`), publicKey, Buffer.from(signature!, "base64url")))
  const { iss, aud, sub, exp } = JSON.parse(Buffer.from(claims!, "base64url").toString())
  assert.deepEqual({ iss, aud, sub }, { iss: "moyai", aud: "iron-proxy", sub: "run" })
  assert.ok(exp * 1000 < Date.now() + 24 * 60 * 60_000)

  const config = (await ask(result.grant.token)).json<ProxyConfig>()
  assert.deepEqual(config.secrets.map(secret => [secret.source.value, secret.replace.proxy_value, secret.rules]),
    result.placeholders.map(({ name, value }) => name === "STRIPE_KEY"
      ? ["real-stripe", value, [{ host: "api.stripe.com", require_tls: true }]] : ["real-other", value, [{ host: "*", require_tls: true }]]))
  assert.deepEqual((await ask(result.grant.token, { hash: config.config_hash })).json(), { config_hash: config.config_hash })
  // A turn token alone, which a sandbox relays, must never fetch real values.
  assert.equal((await ask(result.grant.token, { bearer: result.grant.token })).statusCode, 401)
  assert.equal((await ask("not-a-token")).statusCode, 403)

  const next = await secretProxy.forTurn(session, await turn("next"), { personal: true, fields: false })
  assert.notEqual(next?.placeholders[0]!.value, result.placeholders[0]!.value)
  await store.updateRun("run", { status: "completed", finishedAt: new Date().toISOString() })
  assert.equal((await ask(result.grant.token)).statusCode, 403)
  assert.equal((await ask(next!.grant!.token)).statusCode, 200)
  await store.updateUser("member", { disabled: true })
  assert.equal((await ask(next!.grant!.token)).statusCode, 403)
})

test("a sandbox that does not trust the proxy goes without protected secrets instead of getting real values", async () => {
  const { config, session, store, turn } = await fixture()
  const broker = new CredentialBroker(config, store, {} as never, {} as never)
  await broker.personalSecrets.change("member", "KEY", "real-key", { hosts: ["api.example.com"] })
  await broker.personalSecrets.change("member", "DATABASE_URL", "postgres://db/app")
  const run = await turn("run")
  const bundle = (trusted: boolean) => broker.turnBundle(session, run, "codex",
    { promptPrefix: "", workspaceFiles: {}, env: {}, repositories: [] }, { gatewayApiKey: "", gatewayBaseUrl: "https://gateway.example" },
    undefined, undefined, { trusted, fields: true })
  const old = await bundle(broker.secretProxy.trustedBy(undefined))
  assert.deepEqual(old.credentials.personalSecrets, { DATABASE_URL: "postgres://db/app" })
  assert.equal(old.credentials.secretProxy, undefined)
  assert.deepEqual(old.withheldSecrets, ["KEY"])
  const current = await bundle(broker.secretProxy.trustedBy(new X509Certificate(caCertificate).fingerprint256))
  assert.match(current.credentials.personalSecrets.KEY!, /^moyai_placeholder_/)
  assert.ok(current.credentials.secretProxy)
  assert.deepEqual([current.placeholders, current.withheldSecrets], [[{ name: "KEY", hosts: ["api.example.com"] }], []])
  assert.doesNotMatch(JSON.stringify(current.credentials), /real-key/)
  // A host can echo the real value, so the server still redacts it.
  assert.ok(current.redactions.includes("real-key"))
})

test("an automation or unlinked turn gets nothing to exchange", async () => {
  const { personalSecrets, secretProxy, session, turn } = await fixture()
  await personalSecrets.change("member", "KEY", "real-key")
  const automation = await turn("automation", { initiatorSource: "automation" })
  assert.equal(await secretProxy.forTurn(session, automation, { personal: true, fields: true }), undefined)
  const unlinked = await turn("unlinked", { initiatorUserId: null })
  assert.equal(await secretProxy.forTurn(session, unlinked, { personal: true, fields: true }), undefined)
})

test("replacing a token with a database login never hands the old token over as a real value", async () => {
  const { personalSecrets } = await fixture()
  await personalSecrets.change("member", "KEY", "real-token", { type: "token" })
  for (let i = 0; i < 20; i++) {
    const [seen] = await Promise.all([
      personalSecrets.list("member"),
      personalSecrets.change("member", "KEY", i % 2 ? "real-token" : "postgres://db", { type: i % 2 ? "token" : "database" }),
      personalSecrets.list("member"),
    ])
    assert.equal(seen[0]!.type === "token", seen[0]!.value === "real-token")
  }
})

test("concurrent secret reads finish on a small PostgreSQL pool", { skip: !process.env.MOYAI_TEST_DATABASE_URL }, async t => {
  const pool = new pg.Pool({ connectionString: process.env.MOYAI_TEST_DATABASE_URL, max: 2, connectionTimeoutMillis: 10_000 })
  const store = new PostgresStore(pool)
  const user = `user-${randomBytes(8).toString("hex")}`
  await store.init()
  const { config } = await fixture()
  const secrets = new PersonalSecrets(config, store, new SecretBox(config.sessionSecret))
  t.after(async () => {
    await secrets.change(user, "KEY", null)
    await store.close()
  })
  await secrets.change(user, "KEY", "real-key", { hosts: ["api.example.com"] })
  const results = await Promise.all(Array.from({ length: 12 }, () => secrets.list(user)))
  for (const result of results) assert.deepEqual(result, [{ name: "KEY", value: "real-key", type: "token", hosts: ["api.example.com"] }])
})

test("changing a secret's type or hosts keeps its value and applies to the running turn", async () => {
  const { app, ask, personalSecrets, secretProxy, session, store, turn } = await fixture()
  await personalSecrets.change("member", "KEY", "real-key", { hosts: ["api.example.com"] })
  const run = await turn("run")
  const grant = (await secretProxy.forTurn(session, run, { personal: true, fields: false }))!.grant!
  assert.equal(await personalSecrets.change("member", "MISSING", undefined, { type: "database" }), false)
  await personalSecrets.change("member", "KEY", "rotated-key")
  assert.deepEqual(await personalSecrets.list("member"), [{ name: "KEY", value: "rotated-key", type: "token", hosts: ["api.example.com"] }])
  assert.equal((await ask(grant.token)).json<ProxyConfig>().secrets[0]!.source.value, "rotated-key")
  await personalSecrets.change("member", "KEY", undefined, { type: "database" })
  assert.deepEqual((await ask(grant.token)).json<ProxyConfig>().secrets, [])
  // A new secret under an old name must not inherit the removed one's settings.
  await personalSecrets.change("member", "KEY", null)
  assert.equal(await store.getGatewayGrant("user-secret-settings:member"), null)
  await app.close()
})

test("a 1Password field becomes a placeholder that survives alongside others and needs a turn token", async t => {
  const { app, ask, config: appConfig, item, onePassword, reads, secretProxy, session, store, turn } = await fixture()
  const run = await turn("run")
  const onePasswordGrant = await onePassword.forTurn(session, run)
  const { grant } = (await secretProxy.forTurn(session, run, { personal: true, fields: true }))!
  const use = (field: string, token?: string) => app.inject({
    method: "POST", url: "/api/internal/onepassword", payload: { vault: "v", item: "i", field },
    headers: { authorization: `Bearer ${onePasswordGrant}`, ...(token && { "x-moyai-secret-proxy": token }) },
  })
  assert.equal((await use("key")).statusCode, 403)
  assert.deepEqual((await use("user", grant!.token)).json(), { value: "robot" })

  const first = (await use("key", grant!.token)).json<{ value: string; secretProxy: { token: string; hosts: string[] } }>()
  assert.match(first.value, /^moyai_placeholder_/)
  assert.deepEqual(first.secretProxy.hosts, ["*"])
  item.fields.push({ id: "second", title: "secret", value: "real-second", fieldType: ItemFieldType.Concealed },
    { id: "hosts", title: "Allowed hosts", value: "https://api.example.com/", fieldType: ItemFieldType.Text })
  const second = (await use("second", first.secretProxy.token)).json<typeof first>()
  assert.deepEqual(second.secretProxy.hosts, ["api.example.com"])

  const config = (await ask(second.secretProxy.token)).json<ProxyConfig>()
  assert.deepEqual(config.secrets.map(secret => [secret.replace.proxy_value, secret.source.value, secret.rules.map(rule => rule.host)]),
    [[first.value, "real-item-key", ["api.example.com"]], [second.value, "real-second", ["api.example.com"]]])
  // A connection that was open before the second field was requested picks it up too.
  assert.deepEqual((await ask(grant!.token)).json(), (await ask(second.secretProxy.token)).json())
  const before = reads()
  await ask(second.secretProxy.token)
  assert.equal(reads(), before)

  // Tightening the hosts reaches the running turn, and an invalid list stops the item entirely.
  const later = (minutes: number) => { t.mock.timers.setTime(Date.now() + minutes * 60_000) }
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() })
  item.fields.find(field => field.id === "hosts")!.value = "narrow.example.com"
  later(2)
  assert.deepEqual((await ask(second.secretProxy.token)).json<ProxyConfig>().rules, [{ host: "narrow.example.com" }])
  item.fields.find(field => field.id === "hosts")!.value = "not a host!"
  later(2)
  assert.deepEqual((await ask(second.secretProxy.token)).json<ProxyConfig>().secrets, [])
  item.fields.find(field => field.id === "hosts")!.value = "api.example.com"
  later(2)

  const other = await turn("other")
  const foreign = (await secretProxy.forTurn(session, other, { personal: true, fields: true }))!.grant!
  assert.equal((await use("key", foreign.token)).statusCode, 403)
  assert.deepEqual((await ask(foreign.token)).json<ProxyConfig>().secrets, [])
  // The newer run's field survives a late request from the older one, even if its server's clock is behind.
  t.mock.timers.setTime(Date.now() - 60_000)
  const newest = await turn("newest")
  const newestGrant = (await secretProxy.forTurn(session, newest, { personal: true, fields: true }))!.grant!
  const { id: connectionId } = new SecretBox(appConfig.sessionSecret).open<{ id: string }>("organization:onepassword", await store.getGatewayGrant("organization:onepassword"))!
  const reference = { connectionId, vault: "v", item: "i", field: "key" }
  assert.ok(await secretProxy.addField(newestGrant.token, "newest", reference, []))
  assert.ok(await secretProxy.addField(foreign.token, "other", { ...reference, field: "second" }, []))
  assert.deepEqual((await ask(newestGrant.token)).json<ProxyConfig>().secrets.map(secret => secret.source.value), ["real-item-key"])
  assert.deepEqual((await ask(foreign.token)).json<ProxyConfig>().secrets.map(secret => secret.source.value), ["real-second"])

  const withoutFields = (await secretProxy.forTurn(session, run, { personal: true, fields: false }))!
  assert.equal(withoutFields.grant, undefined)
  await onePassword.change(null)
  assert.deepEqual((await ask(second.secretProxy.token)).json<ProxyConfig>().secrets, [])
  await app.close()
})

test("1Password items set their own type and hosts, and a bad host list fails closed", () => {
  const field = { title: "credential", value: "value", fieldType: "Concealed" }
  const policy = (item: object) => fieldPolicy({ fields: [], ...item } as never, field)
  const hosts = (value: string) => ({ category: "ApiCredentials", fields: [{ id: "h", title: "Allowed Hosts", value }] })
  assert.deepEqual(policy({ category: "ApiCredentials" }), { placeholder: true, hosts: [] })
  assert.equal(policy({ category: "Login" }).placeholder, false)
  assert.equal(policy({ category: "Login", tags: ["moyai-placeholder"] }).placeholder, true)
  assert.equal(policy({ category: "ApiCredentials", tags: ["moyai-real-value"] }).placeholder, false)
  assert.deepEqual(policy(hosts("api.example.com, *.example.org")).hosts, ["api.example.com", "*.example.org"])
  assert.throws(() => policy(hosts("api example!")))
  assert.throws(() => policy(hosts("  ")))
  assert.equal(parseSecretHosts("*"), undefined)
})

test("the server forwards only a turn's tunnels to the proxy", async t => {
  const upstream = createServer()
  const seen: { url?: string; token?: string }[] = []
  upstream.on("connect", (request, socket: Socket) => {
    seen.push({ url: request.url, token: request.headers["proxy-authorization"] })
    socket.write("HTTP/1.1 200 OK\r\n\r\n")
    socket.pipe(socket)
  })
  await once(upstream.listen(0, "127.0.0.1"), "listening")
  const { app, personalSecrets, secretProxy, session, turn } = await fixture(`http://127.0.0.1:${(upstream.address() as AddressInfo).port}`)
  const tracked = new Set<unknown>()
  secretProxy.relayTunnels(app.server, (_request, socket) => tracked.add(socket))
  await app.listen({ host: "127.0.0.1", port: 0 })
  t.after(async () => {
    for (const socket of tracked) (socket as Socket).destroy()
    upstream.close()
    await app.close()
  })
  await personalSecrets.change("member", "KEY", "real-key")
  const { token } = (await secretProxy.forTurn(session, await turn("run"), { personal: true, fields: false }))!.grant!
  const open = async (path: string, authorization?: string) => {
    const request = httpRequest({
      host: "127.0.0.1", port: (app.server.address() as AddressInfo).port, method: "CONNECT", path,
      headers: authorization ? { "proxy-authorization": authorization } : {},
    }).end()
    const [response, socket] = await once(request, "connect") as [{ statusCode: number }, Socket]
    return { status: response.statusCode, socket }
  }
  assert.equal((await open("api.example.com:443")).status, 407)
  assert.equal((await open("api.example.com:443", `Bearer ${token.slice(0, -90)}x.y`)).status, 407)
  assert.equal((await open("api.example.com", `Bearer ${token}`)).status, 400)
  assert.deepEqual(seen, [])
  const { status, socket } = await open("api.example.com:443", `Bearer ${token}`)
  assert.equal(status, 200)
  socket.write("ping")
  assert.equal(String((await once(socket, "data"))[0]), "ping")
  assert.deepEqual(seen, [{ url: "api.example.com:443", token: `Bearer ${token}` }])
})
