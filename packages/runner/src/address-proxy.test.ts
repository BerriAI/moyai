import assert from "node:assert/strict"
import { execFile, execFileSync } from "node:child_process"
import { once } from "node:events"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { createServer as createHttpServer, type IncomingMessage } from "node:http"
import { createServer, globalAgent } from "node:https"
import { connect, type AddressInfo, type Server } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, test, type TestContext } from "node:test"
import { promisify } from "node:util"
import { Secret, type RunnerTurnRequest } from "@moyai/shared"
import { ServiceRelay } from "./service-relay.js"

const run = promisify(execFile)
const scratch = mkdtempSync(join(tmpdir(), "moyai-address-proxy-"))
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

type Reached = { line: string; headers: IncomingMessage["headers"]; body: string }
type Service = NonNullable<RunnerTurnRequest["gatewayServices"]>["available"][number]

async function listen(t: TestContext, server: Server & { closeAllConnections?: () => void }) {
  server.listen(0, "localhost")
  await once(server, "listening")
  t.after(() => { server.close(); server.closeAllConnections?.() })
  return `localhost:${(server.address() as AddressInfo).port}`
}

function recorder(reached: Reached[], answer: string) {
  return async (request: IncomingMessage, response: import("node:http").ServerResponse) => {
    let body = ""
    for await (const chunk of request) body += chunk
    reached.push({ line: `${request.method} ${request.url}`, headers: request.headers, body })
    response.writeHead(200).end(answer)
  }
}

/** A real site, which has the certificate its visitors trust, and the Moyai server. */
async function setup(t: TestContext) {
  const [atSite, atMoyai]: [Reached[], Reached[]] = [[], []]
  const site = await listen(t, createServer({ key: readFileSync(key), cert: readFileSync(cert) }, recorder(atSite, "the site")))
  const moyai = await listen(t, createHttpServer(recorder(atMoyai, "through Moyai")))
  return { site, atSite, atMoyai, moyai }
}

async function begin(t: TestContext, moyai: string, services: Partial<Service>[], environment: NodeJS.ProcessEnv = {}) {
  const relay = new ServiceRelay(undefined, { SSL_CERT_FILE: cert, ...environment })
  t.after(() => relay.close())
  const start = async () => {
    const turn = await relay.begin({
      url: `http://${moyai}/gateway/apis/`, token: new Secret("the run's credential"),
      available: services.map(service => ({ name: "stripe", type: "http", url: "", hosts: [], howToUse: "", allow: [], ...service })),
    }, new AbortController().signal)
    assert.ok(turn)
    return turn
  }
  return { relay, start, ...await start() }
}

/** What a tool in the sandbox does. It knows nothing but its environment and the API's own address. These sites are on localhost, which a proxy normally skips. */
async function curl(env: Record<string, string>, ...args: string[]) {
  const { stdout } = await run("curl", ["-sS", "--max-time", "5", "--noproxy", "", ...args], { env: { PATH: process.env.PATH, ...env } })
  return stdout
}

test("a tool that calls an API at its real address reaches it through LiteLLM", async t => {
  const { site, atSite, atMoyai, moyai } = await setup(t)
  const { env } = await begin(t, moyai, [{ url: `https://${site}` }])
  const answer = await curl(env, `https://${site}/v1/charges?limit=1`, "-H", "Authorization: Bearer the tool's own key", "-d", "amount=5")
  assert.equal(answer, "through Moyai")
  const [{ line, headers, body }] = atMoyai as [Reached]
  assert.deepEqual([line, headers.authorization, body], ["POST /gateway/apis/stripe/v1/charges?limit=1", "Bearer the run's credential", "amount=5"])
  assert.equal(headers["proxy-authorization"], undefined)
  assert.equal(atSite.length, 0)
})

test("other sites are reached directly and still encrypted, also after the turn", async t => {
  const { site, atSite, atMoyai, moyai } = await setup(t)
  const { relay, env } = await begin(t, moyai, [{ url: "https://api.example.test" }])
  assert.equal(await curl(env, `https://${site}/page`), "the site")
  relay.end()
  assert.equal(await curl(env, `https://${site}/page`), "the site")
  assert.equal(atSite.length, 2)
  assert.equal(atMoyai.length, 0)
})

test("a program left over from an earlier turn reaches the real API, without LiteLLM's key", async t => {
  const { site, atMoyai, moyai } = await setup(t)
  const { start, env } = await begin(t, moyai, [{ url: `https://${site}` }])
  const next = await start()
  assert.equal(await curl(env, `https://${site}/v1`), "the site")
  assert.equal(atMoyai.length, 0)
  assert.equal(await curl(next.env, `https://${site}/v1`), "through Moyai")
})

test("the address decides which service a call belongs to", async t => {
  const { site, atMoyai, moyai } = await setup(t)
  const { env } = await begin(t, moyai, [
    { name: "google", url: `https://${site}/apis` },
    { name: "calendar", url: `https://${site}/apis/calendar` },
    { name: "files", url: "https://api.example.test/v2", hosts: ["files.example.test"] },
    { name: "live", url: "https://shared.example.test" },
    { name: "test", url: "https://shared.example.test" },
  ])
  const get = (url: string) => curl(env, url)
  await get(`https://${site}/apis/calendar/events`)
  await get(`https://${site}/apis/calendars`)
  await get("https://files.example.test/upload")
  assert.deepEqual(atMoyai.map(({ line, headers }) => [line, headers["x-litellm-service-host"]]), [
    ["GET /gateway/apis/calendar/events", undefined],
    ["GET /gateway/apis/google/calendars", undefined],
    ["GET /gateway/apis/files/upload", "files.example.test"],
  ])
  assert.equal(await get(`https://${site}/elsewhere`), "the site")
  assert.match(await get("https://shared.example.test/v1"), /live and test.*\$MOYAI_APIS_URL/s)
  assert.equal(atMoyai.length, 3)
})

test("a sandbox behind a company proxy keeps using it for other sites", async t => {
  const { site, moyai } = await setup(t)
  const asked: string[][] = []
  const company = createHttpServer()
  company.on("connect", (request, socket, head) => {
    asked.push([request.url!, request.headers["proxy-authorization"]!])
    const { hostname, port } = new URL(`https://${request.url}`)
    const remote = connect(Number(port), hostname, () => {
      socket.write("HTTP/1.1 200 OK\r\n\r\n")
      remote.write(head)
      remote.pipe(socket).pipe(remote)
    })
    remote.on("error", () => socket.destroy())
  })
  const address = await listen(t, company)
  const { env } = await begin(t, moyai, [{ url: "https://api.example.test" }],
    { HTTPS_PROXY: `http://sandbox:pass@${address}`, NO_PROXY: "internal.example.test" })
  assert.equal(await curl(env, `https://${site}/page`), "the site")
  assert.deepEqual(asked, [[site, `Basic ${Buffer.from("sandbox:pass").toString("base64")}`]])
  assert.match(env.NO_PROXY!, /internal\.example\.test/)
  assert.equal(await curl(env, "https://api.example.test/v1"), "through Moyai")
})
