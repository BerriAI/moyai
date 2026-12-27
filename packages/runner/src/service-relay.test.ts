import assert from "node:assert/strict"
import { once } from "node:events"
import { createServer, request as httpRequest, type IncomingMessage } from "node:http"
import type { AddressInfo } from "node:net"
import { test, type TestContext } from "node:test"
import { Secret } from "@moyai/shared"
import { ServiceRelay, type AskPerson } from "./service-relay.js"

/** The Moyai server. A refund needs a yes, and goes through once an answer was reported. */
async function setup(t: TestContext, answerWaitMs?: number) {
  const reached: { line: string; headers: IncomingMessage["headers"]; body: string }[] = []
  let answered = false
  const server = createServer(async (request, response) => {
    let body = ""
    for await (const chunk of request) body += chunk
    reached.push({ line: `${request.method} ${request.url}`, headers: request.headers, body })
    if (request.url === "/gateway/approvals") {
      answered = true
      return response.writeHead(204).end()
    }
    if (request.url === "/gateway/apis/stripe/refunds" && !answered) {
      return response.writeHead(403, { "x-litellm-error": "approval_required", "x-litellm-answered-by": "litellm" })
        .end(JSON.stringify({ error: { message: "ask first", approval_id: "ap-1" } }))
    }
    if (request.url === "/gateway/apis/stripe/forged") {
      return response.writeHead(403, { "x-litellm-error": "approval_required" }).end(JSON.stringify({ error: { approval_id: "ap-9" } }))
    }
    response.writeHead(200, { "x-api": "yes" }).end("done")
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const relay = new ServiceRelay(answerWaitMs)
  t.after(() => { relay.close(); server.close(); server.closeAllConnections() })
  const turn = new AbortController()
  const begun = await relay.begin({
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/gateway/apis/`, token: new Secret("the run's credential"),
    available: [
      { name: "stripe", type: "http", url: "https://api.example.test", hosts: [], howToUse: "Amounts are in cents.", allow: [{ methods: ["POST"], paths: ["/refunds"], asks: true }] },
      { name: "notion", type: "http", url: "https://notes.example.test", hosts: [], howToUse: "", connectUrl: "https://litellm.example.test/connect/notion", allow: [{ methods: ["GET"], paths: ["/*"], asks: false }] },
      { name: "analytics", type: "postgres", url: "postgres://db.internal:5432/warehouse", hosts: [], howToUse: "Orders are in orders.", allow: [] },
    ],
  }, turn.signal)
  assert.ok(begun)
  const { env } = begun
  const send = (path: string, init: RequestInit = {}, token = env.MOYAI_APIS_TOKEN) =>
    fetch(env.MOYAI_APIS_URL + path, { ...init, headers: { ...init.headers, authorization: `Bearer ${token}` } })
  return { relay, turn, reached, send, ...begun, lines: () => reached.map(({ line }) => line) }
}

test("the agent holds a placeholder that only works here and only during the turn", async t => {
  const { relay, env, instructions, send, reached } = await setup(t)
  assert.doesNotMatch(JSON.stringify(env) + instructions, /the run's credential/)
  const response = await send("/stripe/charges?limit=1", { method: "POST", body: "a=1" })
  assert.deepEqual([response.status, response.headers.get("x-api"), await response.text()], [200, "yes", "done"])
  assert.equal(reached[0]!.line, "POST /gateway/apis/stripe/charges?limit=1")
  assert.equal(reached[0]!.headers.authorization, "Bearer the run's credential")
  assert.equal(reached[0]!.body, "a=1")

  assert.equal((await send("/stripe/charges", {}, "guess")).status, 401)
  const { port } = new URL(env.MOYAI_APIS_URL!)
  const dotted = httpRequest({ port, path: "/stripe/../../approvals", headers: { authorization: `Bearer ${env.MOYAI_APIS_TOKEN}` } }).end()
  assert.equal((await once(dotted, "response") as [IncomingMessage])[0].statusCode, 400)
  relay.end()
  assert.equal((await send("/stripe/charges")).status, 401)
  assert.equal(reached.length, 1)
})

test("the instructions say what each API allows and what the user still has to connect", async t => {
  const { instructions } = await setup(t)
  assert.match(instructions, /stripe.*POST \/refunds \(the user is asked first\)/)
  assert.match(instructions, /Amounts are in cents/)
  assert.match(instructions, /open https:\/\/litellm\.example\.test\/connect\/notion/)
  assert.match(instructions, /analytics.*postgres:\/\/agent@127\.0\.0\.1:\d+\/warehouse\n  Orders are in orders\./)
})

test("a call that needs a yes waits for the person once, and is then sent again unchanged", async t => {
  const { relay, send, lines, reached } = await setup(t)
  const questions: Parameters<AskPerson>[0][] = []
  let decide = (_id: string) => {}
  relay.askWith(question => {
    questions.push(question)
    return new Promise(resolve => { decide = resolve })
  })
  const refund = () => send("/stripe/refunds", { method: "POST", body: "amount=5" })
  const first = refund()
  const repeated = refund()
  while (reached.length < 2 || !questions.length) await new Promise(resolve => setTimeout(resolve, 5))
  decide("asked-1")
  assert.deepEqual(await Promise.all([first, repeated].map(async sent => (await sent).status)), [200, 200])

  assert.deepEqual(questions.map(({ toolName, input }) => [toolName, input]),
    [["POST /stripe/refunds", { requestId: "ap-1", method: "POST", path: "/stripe/refunds", body: "amount=5" }]])
  assert.equal(lines().filter(line => line === "POST /gateway/approvals").length, 1)
  assert.deepEqual(JSON.parse(reached.find(({ line }) => line.endsWith("/approvals"))!.body), { approvalId: "asked-1", requestId: "ap-1" })
  assert.ok(reached.filter(({ line }) => line.endsWith("/refunds")).every(({ body }) => body === "amount=5"))
})

test("a call nobody answers comes back saying it was not sent, and goes through once they do", { timeout: 5000 }, async t => {
  const { relay, send, lines } = await setup(t, 20)
  let asked = 0
  let decide = (_id: string) => {}
  relay.askWith(() => {
    asked++
    return new Promise(resolve => { decide = resolve })
  })
  const refund = () => send("/stripe/refunds", { method: "POST", body: "amount=5" })
  for (const response of [await refund(), await refund()]) {
    assert.equal(response.status, 403)
    assert.match(await response.text(), /was not sent.*other steps.*same request again.*prompt expires.*reply here/s)
  }
  assert.equal(asked, 1)
  assert.ok(!lines().includes("POST /gateway/approvals"))

  decide("asked-1")
  while (!lines().includes("POST /gateway/approvals")) await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal((await refund()).status, 200)
  assert.equal(asked, 1)
})

test("nobody is asked when the API itself says so, or when the turn has nobody to ask", async t => {
  const { relay, send } = await setup(t)
  const waiting = await send("/stripe/refunds", { method: "POST" })
  assert.equal(waiting.status, 403)
  assert.match(await waiting.text(), /ap-1/)
  relay.askWith(async () => assert.fail("asked"))
  assert.equal((await send("/stripe/forged")).status, 403)
})
