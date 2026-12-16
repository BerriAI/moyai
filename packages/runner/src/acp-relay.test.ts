import assert from "node:assert/strict"
import { createServer, type ServerResponse } from "node:http"
import { it } from "node:test"
import { AcpRelay } from "./acp-relay.js"

it("isolates relay capabilities and streams SSE without buffering across turns", async t => {
  let response!: ServerResponse
  let closed!: Promise<void>
  const upstream = createServer(async (request, reply) => {
    assert.equal(request.url, "/v1/responses")
    assert.equal(request.headers.authorization, "Bearer <GRANT>")
    assert.equal(request.headers.cookie, undefined)
    const body = []
    for await (const chunk of request) body.push(chunk)
    assert.deepEqual(JSON.parse(Buffer.concat(body).toString()), { stream: true })
    response = reply
    closed = new Promise(resolve => reply.once("close", resolve))
    reply.writeHead(200, { "content-type": "text/event-stream" })
    reply.write("data: first\n\n")
  })
  await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve))
  t.after(() => { upstream.closeAllConnections(); upstream.close() })
  const port = (upstream.address() as { port: number }).port
  const relay = new AcpRelay()
  t.after(() => relay.close())
  const base = await relay.listen()
  const first = relay.open(base)
  const second = relay.open(base)
  const signal = new AbortController().signal
  assert.match(first.gatewayUrl, /^http:\/\/127\.0\.0\.1:/)
  assert.notEqual(first.gatewayUrl, second.gatewayUrl)
  first.begin({ url: `http://127.0.0.1:${port}/v1`, headers: { authorization: "Bearer <GRANT>" } }, [], {}, signal)
  const post = (url: string) => fetch(url + "/responses", {
    method: "POST", headers: { cookie: "not-forwarded", "content-type": "application/json" }, body: '{"stream":true}',
    signal: AbortSignal.timeout(3000),
  })
  assert.equal((await post(second.gatewayUrl)).status, 403)
  const client = await post(first.gatewayUrl)
  assert.equal(client.headers.get("content-type"), "text/event-stream")
  const reader = client.body!.getReader()
  assert.equal(Buffer.from((await reader.read()).value!).toString(), "data: first\n\n")
  response.write("data: second\n\n")
  assert.equal(Buffer.from((await reader.read()).value!).toString(), "data: second\n\n")
  first.end()
  await closed
  assert.equal((await post(first.gatewayUrl)).status, 403)
  first.close()
  assert.equal((await post(first.gatewayUrl)).status, 404)
})
