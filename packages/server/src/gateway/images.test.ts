import assert from "node:assert/strict"
import { it } from "node:test"
import { generateImage } from "./images.js"
import type { DelegatedGatewayLogin } from "./login.js"

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIW2P4//8/AwAI/AL+KDvutwAAAABJRU5ErkJggg=="

it("carries the no-log flag into every image request shape", async () => {
  const sent: Array<{ path: string; body: unknown }> = []
  const login = { request: async (_user: string, path: string, init: RequestInit) => {
    if (path === "/model/info") return Response.json({ data: [
      { model_name: "chat", model_info: { supported_endpoints: ["/v1/responses"] } },
      { model_name: "art", model_info: { mode: "image_generation", supported_endpoints: ["/v1/images/generations", "/v1/images/edits"] } },
    ] })
    if (path === "/v1/models") return Response.json({ data: [{ id: "art", mode: "image_generation" }] })
    sent.push({ path, body: init.body instanceof FormData ? init.body : JSON.parse(String(init.body)) })
    return Response.json(path.includes("/images/") ? { data: [{ b64_json: png }] }
      : { output: [{ type: "image_generation_call", result: png }] })
  } } as unknown as DelegatedGatewayLogin
  const run = (input: object, noLog: boolean) => generateImage(
    login, { userId: "u", revision: 1 } as never, "chat", { prompt: "boat", ...input } as never,
    new Headers(), new AbortController().signal, noLog)
  for (const noLog of [true, false]) {
    sent.length = 0
    await run({}, noLog)
    await run({ image_model: "art" }, noLog)
    await run({ image_model: "art", referenceBase64: png }, noLog)
    assert.deepEqual(sent.map(call => call.path), ["/v1/responses", "/v1/images/generations", "/v1/images/edits"])
    for (const { body } of sent) {
      const flag = body instanceof FormData ? body.get("no-log") : (body as Record<string, unknown>)["no-log"]
      assert.equal(flag ?? undefined, noLog ? (body instanceof FormData ? "true" : true) : undefined)
    }
  }
})
