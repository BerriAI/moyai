import assert from "node:assert/strict"
import { execFile, execFileSync } from "node:child_process"
import { once } from "node:events"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import type { IncomingMessage } from "node:http"
import { createServer, globalAgent } from "node:https"
import { connect } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, test, type TestContext } from "node:test"
import { promisify } from "node:util"
import { Secret } from "@moyai/shared"
import { isRelayPort } from "./loopback-relay.js"
import { UserSecretRelay } from "./user-secret-relay.js"

const run = promisify(execFile)
const scratch = mkdtempSync(join(tmpdir(), "moyai-user-secrets-"))
const [key, cert] = ["key.pem", "cert.pem"].map(name => join(scratch, name)) as [string, string]
const trusted = globalAgent.options.ca

before(() => {
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-keyout", key, "-out", cert, "-days", "1", "-nodes",
    "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"], { stdio: "ignore" })
  globalAgent.options.ca = readFileSync(cert)
})
after(() => {
  globalAgent.options.ca = trusted
  rmSync(scratch, { recursive: true, force: true })
})

/** An API the user has a key for. It records what reaches it. */
async function api(t: TestContext) {
  const reached: { line: string; headers: IncomingMessage["headers"]; body: string }[] = []
  const server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, async (request, response) => {
    let body = ""
    for await (const chunk of request) body += chunk
    reached.push({ line: `${request.method} ${request.url}`, headers: request.headers, body })
    response.writeHead(201, { "x-api": "yes" }).end("made")
  })
  server.listen(0, "localhost")
  await once(server, "listening")
  t.after(() => { server.close(); server.closeAllConnections() })
  return { host: `localhost:${(server.address() as { port: number }).port}`, reached }
}

async function begin(t: TestContext, secrets: Record<string, { host: string; value: string }>) {
  const relay = new UserSecretRelay()
  t.after(() => relay.close())
  const start = async () => {
    const turn = await relay.begin(Object.fromEntries(
      Object.entries(secrets).map(([name, { host, value }]) => [name, { host, value: new Secret(value) }])))
    assert.ok(turn)
    return turn
  }
  return { relay, start, ...await start() }
}

test("a tool that sends the placeholder reaches the host with the real key", async t => {
  const { host, reached } = await api(t)
  const { env, instructions } = await begin(t, { STRIPE_KEY: { host, value: "real key" } })
  assert.ok(!JSON.stringify({ env, instructions }).includes("real key"))
  for (const part of ["MOYAI_SECRET_STRIPE_KEY", "MOYAI_SECRETS_URL", `https://${host}`]) assert.ok(instructions.includes(part), part)
  assert.ok(isRelayPort(Number(new URL(env.MOYAI_SECRETS_URL!).port)), "previews cannot open the relay")

  const shell = (command: string) => run("sh", ["-c", command], { env: { ...process.env, ...env } }).then(({ stdout }) => stdout)
  const base = 'curl -s "$MOYAI_SECRETS_URL/v1/a%2Fb?x=1" -d body='
  assert.equal(await shell(base + '1 -w " %{http_code}" -H "Authorization: Bearer $MOYAI_SECRET_STRIPE_KEY"'), "made 201")
  await shell(base + '2 -H "X-Api-Key: $MOYAI_SECRET_STRIPE_KEY"')
  await shell(base + '3 -u "$MOYAI_SECRET_STRIPE_KEY:"')
  assert.deepEqual(reached.map(({ line, body, headers }) => [line, body, headers.host]),
    [1, 2, 3].map(n => ["POST /v1/a%2Fb?x=1", `body=${n}`, host]))
  assert.deepEqual([reached[0]!.headers.authorization, reached[1]!.headers["x-api-key"], reached[2]!.headers.authorization],
    ["Bearer real key", "real key", `Basic ${Buffer.from("real key:").toString("base64")}`])
})

test("a key goes only to its own host", async t => {
  const [one, two] = [await api(t), await api(t)]
  const { env } = await begin(t, {
    ONE: { host: one.host, value: "first $& key" }, ONE_APP: { host: one.host, value: "first app" }, TWO: { host: two.host, value: "second key" },
  })
  const send = (headers: Record<string, string>) =>
    fetch(env.MOYAI_SECRETS_URL!, { headers }).then(response => response.status)
  assert.equal(await send({ "x-key": env.MOYAI_SECRET_ONE!, "x-app": env.MOYAI_SECRET_ONE_APP! }), 201)
  assert.equal(await send({ "x-key": env.MOYAI_SECRET_TWO!, host: one.host, "x-forwarded-host": one.host }), 201)
  assert.equal(await send({ "x-key": env.MOYAI_SECRET_ONE!, "x-app": env.MOYAI_SECRET_TWO! }), 400, "two hosts in one request")
  assert.equal(await send({ "x-key": "guess" }), 401)
  assert.deepEqual(one.reached.map(({ headers }) => [headers["x-key"], headers["x-app"]]), [["first $& key", "first app"]])
  assert.deepEqual(two.reached.map(({ headers }) => headers["x-key"]), ["second key"])
})

test("a request line cannot pick another host, and TRACE cannot read the key back", async t => {
  const { host, reached } = await api(t)
  const { env } = await begin(t, { KEY: { host, value: "real key" } })
  const raw = async (line: string) => {
    const socket = connect(Number(new URL(env.MOYAI_SECRETS_URL!).port), "127.0.0.1")
    socket.write(`${line} HTTP/1.1\r\nHost: relay\r\nX-Key: ${env.MOYAI_SECRET_KEY}\r\nConnection: close\r\n\r\n`)
    let reply = ""
    for await (const chunk of socket) reply += chunk
    return Number(reply.split(" ")[1])
  }
  assert.equal(await raw("GET https://other.example/x"), 400)
  assert.equal(await raw("TRACE /x"), 400)
  assert.deepEqual(reached, [])
  assert.equal(await raw("GET //other.example/x"), 201)
  assert.deepEqual(reached.map(({ line }) => line), ["GET //other.example/x"])
})

test("a placeholder stops working when its turn ends", async t => {
  const { host, reached } = await api(t)
  const { relay, start, env } = await begin(t, { KEY: { host, value: "real key" } })
  const send = (placeholder: string) => fetch(env.MOYAI_SECRETS_URL!, { headers: { "x-key": placeholder } }).then(response => response.status)
  relay.end()
  assert.equal(await send(env.MOYAI_SECRET_KEY!), 401)
  const next = await start()
  assert.equal(await send(env.MOYAI_SECRET_KEY!), 401)
  assert.equal(await send(next.env.MOYAI_SECRET_KEY!), 201)
  assert.equal(reached.length, 1)
  assert.equal(await relay.begin({}), undefined)
})

test("a host that is down or a key that cannot be a header fails the request, not the runner", async t => {
  const { host } = await api(t)
  const { env } = await begin(t, { DOWN: { host: "localhost:1", value: "real key" }, LINES: { host, value: "two\nlines" } })
  const send = (placeholder: string) => fetch(env.MOYAI_SECRETS_URL!, { headers: { "x-key": placeholder } }).then(response => response.status)
  assert.equal(await send(env.MOYAI_SECRET_DOWN!), 502)
  assert.equal(await send(env.MOYAI_SECRET_LINES!), 400)
})

test("a host with a certificate the runner does not trust never sees the key", async t => {
  const { host, reached } = await api(t)
  const { env } = await begin(t, { KEY: { host, value: "real key" } })
  globalAgent.options.ca = trusted
  t.after(() => { globalAgent.options.ca = readFileSync(cert) })
  const response = await fetch(env.MOYAI_SECRETS_URL!, { headers: { "x-key": env.MOYAI_SECRET_KEY! } })
  assert.equal(response.status, 502)
  assert.deepEqual(reached, [])
})

test("a secret the agent asks for during the turn works beside the others until the turn ends", async t => {
  const [one, two] = [await api(t), await api(t)]
  const { relay, env } = await begin(t, { ONE: { host: one.host, value: "first key" } })
  const turn = new AbortController()
  const { placeholder, url } = await relay.hold({ host: two.host, value: new Secret("vault key") }, turn.signal)
  const send = (headers: Record<string, string>) => fetch(url, { headers }).then(response => response.status)
  assert.equal(await send({ "x-key": env.MOYAI_SECRET_ONE! }), 201)
  assert.equal(await send({ "x-key": placeholder }), 201)
  assert.equal(await send({ "x-key": env.MOYAI_SECRET_ONE!, "x-app": placeholder }), 400)
  assert.deepEqual([one, two].map(({ reached }) => reached.map(({ headers }) => headers["x-key"])), [["first key"], ["vault key"]])
  turn.abort()
  relay.end()
  assert.equal(await send({ "x-key": placeholder }), 401)
  await assert.rejects(relay.hold({ host: two.host, value: new Secret("late key") }, turn.signal), "a lookup that ends after its turn adds nothing")
})
