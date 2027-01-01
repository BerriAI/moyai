import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import { GatewayClient } from "./client.js"

function capture(t: TestContext) {
  const calls: { url: string; init: RequestInit }[] = []
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    return new Response("{}")
  })
  return calls
}

test("a gateway address with or without /v1 gives the same root", () => {
  for (const gateway of ["https://gateway.example", "https://gateway.example/", "https://gateway.example/v1", " https://gateway.example/v1// "]) {
    assert.equal(new GatewayClient({ gateway }).root, "https://gateway.example")
  }
  assert.equal(new GatewayClient({ gateway: "https://host.example/litellm/v1" }).root, "https://host.example/litellm")
})

test("requests go to the gateway root with the key", async t => {
  const calls = capture(t)
  const client = new GatewayClient({ gateway: "https://gateway.example/v1", apiKey: "sk-test" })
  await client.request("/model/info", { headers: { "x-litellm-tags": "moyai" }, redirect: "error" })
  assert.equal(calls[0].url, "https://gateway.example/model/info")
  assert.equal(calls[0].init.redirect, "error")
  const headers = new Headers(calls[0].init.headers)
  assert.equal(headers.get("authorization"), "Bearer sk-test")
  assert.equal(headers.get("x-litellm-tags"), "moyai")
})

test("models are listed under the address as given", async t => {
  const calls = capture(t)
  await new GatewayClient({ gateway: "https://gateway.example/v1/" }).models()
  await new GatewayClient({ gateway: "http://litellm:4000" }).models()
  assert.deepEqual(calls.map(call => call.url), ["https://gateway.example/v1/models", "http://litellm:4000/models"])
})

test("no key means no authorization header, and the caller's headers are left alone", async t => {
  const calls = capture(t)
  const headers = new Headers({ authorization: "Bearer caller" })
  await new GatewayClient({ gateway: "https://gateway.example" }).request("/v1/models", { headers })
  assert.equal(new Headers(calls[0].init.headers).get("authorization"), "Bearer caller")
  await new GatewayClient({ gateway: "https://gateway.example", apiKey: "sk-test" }).request("/v1/models", { headers })
  assert.equal(new Headers(calls[1].init.headers).get("authorization"), "Bearer sk-test")
  assert.equal(headers.get("authorization"), "Bearer caller")
})
