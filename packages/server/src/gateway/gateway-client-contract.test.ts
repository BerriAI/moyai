// Characterization tests for the thin gateway client: error mapping, URL and key
// handling, script request checks and the deployment-key model listing. They go
// through exported functions and the HTTP calls the client makes, so they should
// keep passing when these modules move to another package. Only the imports
// below name where the code lives today.
import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { NATIVE_DEFAULT_MODEL } from "@moyai/shared"
import { loadConfig, type AppConfig } from "../config.js"
import { gatewayBearerExpiry, readGatewayErrorText, sanitizeGatewayError } from "./errors.js"
import { gatewayIdentityHeaders, isDirectProvider } from "./identity.js"
import { InferenceKeys } from "./inference-keys.js"
import { LiteLLMGateway } from "./litellm.js"
import { reservedParameter, scriptInput, scriptModels } from "./script-models.js"
import { scriptTarget } from "./script-routes.js"
import { withUpstreamRequest } from "./upstream.js"
import { gatewayRoot, loopback, signInEndpoint, stripTrailingSlashes } from "./url.js"

const bytes = (text: string) => new TextEncoder().encode(text)
const streamOf = (...chunks: Uint8Array[]) => new ReadableStream<Uint8Array>({
  start(controller) {
    for (const chunk of chunks) controller.enqueue(chunk)
    controller.close()
  },
})

describe("gateway error mapping", () => {
  it("reads the error type and message from each body shape LiteLLM returns", () => {
    assert.deepEqual(sanitizeGatewayError(JSON.stringify({ error: { type: "rate_limit_error", message: "Slow down" } })),
      { type: "rate_limit_error", message: "Slow down" })
    assert.deepEqual(sanitizeGatewayError(JSON.stringify({ error: "Plain error string" })),
      { type: undefined, message: "Plain error string" })
    assert.deepEqual(sanitizeGatewayError(JSON.stringify({ message: "Top-level message" })),
      { type: undefined, message: "Top-level message" })
    assert.deepEqual(sanitizeGatewayError(JSON.stringify({ detail: "Budget exceeded" })),
      { type: undefined, message: "Budget exceeded" })
    assert.deepEqual(sanitizeGatewayError("  upstream connect error  "),
      { type: undefined, message: "upstream connect error" })
  })

  it("returns no message for an empty body or a JSON body without one", () => {
    assert.deepEqual(sanitizeGatewayError(""), {})
    assert.deepEqual(sanitizeGatewayError("  \n "), {})
    assert.deepEqual(sanitizeGatewayError(JSON.stringify({ error: { type: "api_error" } })), { type: "api_error" })
    assert.deepEqual(sanitizeGatewayError(JSON.stringify({ detail: { nested: true } })), { type: undefined })
    assert.deepEqual(sanitizeGatewayError(JSON.stringify({ error: { message: " \n " } })), { type: undefined })
  })

  it("drops an error type that is not a short identifier", () => {
    assert.deepEqual(sanitizeGatewayError(JSON.stringify({ error: { type: "bad type!", message: "m" } })),
      { type: undefined, message: "m" })
    assert.deepEqual(sanitizeGatewayError(JSON.stringify({ error: { type: "x".repeat(65), message: "m" } })),
      { type: undefined, message: "m" })
    assert.deepEqual(sanitizeGatewayError(JSON.stringify({ error: { type: 429, message: "m" } })),
      { type: undefined, message: "m" })
  })

  it("keeps only the first non-empty line and redacts credentials from it", () => {
    const cases: [string, string][] = [
      ["\n\n  first line  \nTraceback: second line", "first line"],
      ["rejected Bearer abc.def.ghi for this route", "rejected [REDACTED] for this route"],
      // Encoded at runtime: a literal Basic header in the source trips secret scanning.
      [`rejected Basic ${Buffer.from("user:pass").toString("base64")} today`, "rejected [REDACTED] today"],
      ["key sk-abcdefgh12345678 is over budget", "key [REDACTED] is over budget"],
      ["bad request api_key=sk-1 token: abc password='p w' secret=\"s s\" end", "bad request [REDACTED] [REDACTED] [REDACTED] [REDACTED] end"],
      ["control\u0000\u0007chars\u007fhere", "control chars here"],
    ]
    for (const [message, expected] of cases) {
      assert.deepEqual(sanitizeGatewayError(JSON.stringify({ error: { message } })), { type: undefined, message: expected })
    }
    // A short sk- value is not treated as a key.
    assert.equal(sanitizeGatewayError("model sk-short missing").message, "model sk-short missing")
  })

  it("cuts a long message to 300 characters ending in an ellipsis", () => {
    assert.equal(sanitizeGatewayError("a".repeat(300)).message, "a".repeat(300))
    const cut = sanitizeGatewayError("a".repeat(301)).message
    assert.equal(cut, "a".repeat(299) + "…")
    assert.equal(cut?.length, 300)
  })

  it("reads at most 4096 bytes of an upstream error body and tolerates a missing or broken one", async () => {
    assert.equal(await readGatewayErrorText(null), "")
    assert.equal(await readGatewayErrorText(streamOf(bytes("hello "), bytes("world"))), "hello world")
    const long = await readGatewayErrorText(streamOf(bytes("a".repeat(4000)), bytes("b".repeat(4000)), bytes("c")))
    assert.equal(long, "a".repeat(4000) + "b".repeat(96))
    let sent = false
    const broken = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) return controller.error(new Error("socket closed"))
        sent = true
        controller.enqueue(bytes("partial"))
      },
    })
    assert.equal(await readGatewayErrorText(broken), "partial")
  })

  it("tells an expired sign-in token from an expired virtual key, and leaves the response readable", async () => {
    const keyMessage = "Authentication Error - Expired Key. Key Expiry time 2025-01-01 and current time 2025-01-02"
    const oidc = Response.json({ detail: "Token Expired" }, { status: 401 })
    assert.equal(await gatewayBearerExpiry(oidc), "oidc")
    assert.deepEqual(await oidc.json(), { detail: "Token Expired" })
    assert.equal(await gatewayBearerExpiry(Response.json({ detail: keyMessage }, { status: 401 })), "key")
    assert.equal(await gatewayBearerExpiry(Response.json({ error: { type: "expired_key", message: keyMessage } }, { status: 401 })), "key")
    assert.equal(await gatewayBearerExpiry(Response.json({ error: { type: "expired_key", message: "Token Expired" } }, { status: 401 })), "oidc")
  })

  it("does not report an expiry for any other rejection", async () => {
    const none = [
      Response.json({ detail: "Token Expired" }, { status: 403 }),
      Response.json({ detail: "Token Expired" }, { status: 200 }),
      Response.json({ detail: "Token Expired" }, { status: 401, headers: { "www-authenticate": "Bearer" } }),
      Response.json({ detail: "Unauthorized" }, { status: 401 }),
      Response.json({ error: { type: "auth_error", message: "Token Expired" }, detail: "other" }, { status: 401 }),
      Response.json(null, { status: 401 }),
      new Response("<html>Token Expired</html>", { status: 401 }),
      new Response(null, { status: 401 }),
    ]
    for (const response of none) assert.equal(await gatewayBearerExpiry(response), undefined)
  })
})

describe("gateway URL handling", () => {
  it("normalizes a gateway root by trimming spaces, trailing slashes and one /v1 suffix", () => {
    assert.equal(gatewayRoot("https://gateway.example.test", "LITELLM_API_URL"), "https://gateway.example.test")
    assert.equal(gatewayRoot("  https://gateway.example.test/v1/  ", "LITELLM_API_URL"), "https://gateway.example.test")
    assert.equal(gatewayRoot("https://gateway.example.test/litellm/v1", "LITELLM_API_URL"), "https://gateway.example.test/litellm")
    assert.equal(gatewayRoot("https://gateway.example.test/litellm///", "LITELLM_API_URL"), "https://gateway.example.test/litellm")
    assert.equal(gatewayRoot("HTTPS://Gateway.Example.test:8443/", "LITELLM_API_URL"), "https://gateway.example.test:8443")
  })

  it("allows plain HTTP only for loopback unless the caller opts in", () => {
    for (const url of ["http://localhost:4000", "http://127.0.0.1:4000/v1", "http://[::1]:4000"]) {
      assert.doesNotThrow(() => gatewayRoot(url, "LITELLM_API_URL"))
    }
    assert.throws(() => gatewayRoot("http://gateway.internal:4000", "LITELLM_API_URL"),
      { message: "LITELLM_API_URL must be an HTTPS URL or HTTP loopback address without credentials, query or fragment." })
    assert.equal(gatewayRoot("http://gateway.internal:4000/v1", "LITELLM_API_URL", { allowHttp: true }), "http://gateway.internal:4000")
  })

  it("rejects URLs with credentials, a query, a fragment or another scheme, naming the setting", () => {
    const bad = [
      "https://user:pass@gateway.example.test", "https://user@gateway.example.test", "https://gateway.example.test?key=1",
      "https://gateway.example.test/#frag", "ftp://gateway.example.test", "gateway.example.test", "", "//gateway.example.test",
    ]
    for (const url of bad) {
      assert.throws(() => gatewayRoot(url, "MY_SETTING", { allowHttp: true }),
        { message: "MY_SETTING must be an HTTP or HTTPS URL without credentials, query or fragment." }, url)
      assert.throws(() => signInEndpoint(url, "MY_SETTING"), /^Error: MY_SETTING must be an HTTPS URL or HTTP loopback address/, url)
    }
  })

  it("keeps a sign-in endpoint's path, including /v1, and does not trim spaces", () => {
    assert.equal(signInEndpoint("https://idp.example.test/oauth/v1/", "ISSUER"), "https://idp.example.test/oauth/v1")
    assert.equal(signInEndpoint("http://localhost:8080/token", "ISSUER"), "http://localhost:8080/token")
    assert.throws(() => signInEndpoint(" https://idp.example.test", "ISSUER"))
    assert.throws(() => signInEndpoint("http://idp.example.test", "ISSUER"))
  })

  it("strips every trailing slash and recognizes loopback hosts", () => {
    assert.equal(stripTrailingSlashes("https://a.test/x///"), "https://a.test/x")
    assert.equal(stripTrailingSlashes("///"), "")
    assert.equal(stripTrailingSlashes("no-slash"), "no-slash")
    assert.deepEqual(["http://localhost:1", "http://127.0.0.1", "http://[::1]:9", "http://127.0.0.2", "https://localhost.example.test"]
      .map(url => loopback(new URL(url))), [true, true, true, false, false])
  })
})

describe("gateway request identity headers", () => {
  it("tags requests with moyai, the harness, the session and deduplicated extra tags", () => {
    const options = { gatewayRequestTagsEnabled: true, gatewayExtraRequestTags: ["env:qa", "moyai", "env:qa"] }
    assert.deepEqual(gatewayIdentityHeaders(options), { "x-litellm-tags": "moyai,env:qa", "user-agent": "Moyai" })
    assert.deepEqual(gatewayIdentityHeaders(options, "claude-code", "session-1"),
      { "x-litellm-tags": "moyai,moyai-harness:claude-code,moyai-session:session-1,env:qa", "user-agent": "Moyai" })
  })

  it("sends no identity headers when request tags are turned off", () => {
    assert.deepEqual(gatewayIdentityHeaders({ gatewayRequestTagsEnabled: false, gatewayExtraRequestTags: ["env:qa"] }, "codex", "s"), {})
  })

  it("treats only the OpenAI and Anthropic API hosts as direct providers", () => {
    assert.deepEqual([
      "https://api.openai.com/v1", " https://api.anthropic.com ", "https://gateway.example.test/v1",
      "https://api.openai.com.evil.test/v1", "not a url", "",
    ].map(isDirectProvider), [true, true, false, false, false, false])
  })
})

describe("upstream request hook", () => {
  it("passes the caller's signal when there is no hook or the hook returns nothing", async () => {
    const signal = new AbortController().signal
    assert.equal(await withUpstreamRequest(async received => received, signal), signal)
    assert.equal(await withUpstreamRequest(async received => received, signal, () => {}), signal)
    assert.equal(await withUpstreamRequest(async received => received), undefined)
  })

  it("uses the signal a hook supplies and always finishes a hook attempt", async () => {
    const callerSignal = new AbortController().signal
    const hookSignal = new AbortController().signal
    assert.equal(await withUpstreamRequest(async received => received, callerSignal, () => hookSignal), hookSignal)
    let finished = 0
    const hook = () => ({ signal: hookSignal, finish: () => { finished++ } })
    assert.equal(await withUpstreamRequest(async received => received, callerSignal, hook), hookSignal)
    assert.equal(finished, 1)
    await assert.rejects(withUpstreamRequest(async () => { throw new Error("upstream down") }, callerSignal, hook), /upstream down/)
    assert.equal(finished, 2)
  })

  it("does not call the upstream when the hook refuses the request", async () => {
    let called = false
    await assert.rejects(withUpstreamRequest(async () => { called = true }, undefined, () => { throw new Error("deadline") }), /deadline/)
    assert.equal(called, false)
  })
})

describe("script relay targets", () => {
  const target = (path: string) => scriptTarget("/api/internal/gateway/scripts" + path)

  it("returns the requested gateway path and query unchanged for inference routes", () => {
    assert.deepEqual(target("/v1/chat/completions"), { path: "/v1/chat/completions", search: "" })
    assert.deepEqual(target("/v1/videos/video_1?after=a?b"), { path: "/v1/videos/video_1", search: "?after=a?b" })
    assert.deepEqual(target("/bedrock/model/anthropic.claude%3A0/invoke"), { path: "/bedrock/model/anthropic.claude%3A0/invoke", search: "" })
    assert.deepEqual(target("/key/generate"), { path: "/key/generate", search: "" })
  })

  it("refuses MCP, agent, skill and token routes, which have their own relays", () => {
    for (const path of [
      "/mcp", "/mcp/", "/v1/mcp/server", "/anything/mcp-rest/tools", "/agents", "/v1/agents/a", "/skill-hub/x", "/v1/skill-hub",
      "/claude-code/plugins", "/token", "/v1/token", "/introspect",
    ]) assert.equal(target(path), undefined, path)
    // Only whole path segments count.
    assert.ok(target("/v1/agentsmith"))
    assert.ok(target("/v1/mcpx"))
  })

  it("refuses paths that could be read as another route once decoded", () => {
    for (const path of [
      "", "v1/models", "/v1//models", "/v1/../key/generate", "/v1/./models", "/v1/..", "/v1/%2e%2e/key", "/%6dcp", "/v1/a%5Cb",
      "/v1/a%0Ab", "/v1/%zz", "/v1/%2F/models",
    ]) assert.equal(target(path), undefined, path)
  })
})

describe("script relay input", () => {
  it("forwards nothing for an absent body and passes a JSON object through with its model", async () => {
    assert.deepEqual(await scriptInput(undefined), {})
    assert.deepEqual(await scriptInput(null), {})
    assert.deepEqual(await scriptInput(Buffer.alloc(0)), {})
    const body = { model: "gpt-x", messages: [{ role: "user", content: "hi" }], temperature: 0 }
    assert.deepEqual(await scriptInput(body), { model: "gpt-x", input: body })
    assert.deepEqual(await scriptInput({ prompt: "no model" }), { input: { prompt: "no model" } })
    assert.deepEqual(await scriptInput({ model: null, n: 1 }), { input: { model: null, n: 1 } })
  })

  it("refuses bodies that are not an object or that name an unusable model", async () => {
    for (const body of [[], [{ model: "m" }], "text", 7, true, { model: "" }, { model: "   " }, { model: 5 }, { model: ["m"] }, { model: "a\nb" }]) {
      assert.equal(await scriptInput(body), undefined, JSON.stringify(body))
    }
  })

  it("refuses parameters that would redirect the call or swap credentials, in any letter case", async () => {
    const reserved = [
      "api_base", "api_key", "base_url", "api_version", "azure_endpoint", "aws_access_key_id", "aws_secret_access_key",
      "vertex_credentials", "credentials", "client", "custom_llm_provider", "deployment_id", "model_list", "fallbacks",
      "context_window_fallbacks", "content_policy_fallbacks", "extra_body", "extra_headers", "headers", "litellm_params",
      "litellm_metadata", "proxy_server_request", "router_settings", "user_api_key_dict", "mock_response", "metadata",
      "deployment", "specific_deployment", "user_config", "request_timeout",
    ]
    for (const name of reserved) {
      assert.equal(reservedParameter(name), true, name)
      assert.equal(reservedParameter(name.toUpperCase()), true, name)
      assert.equal(await scriptInput({ model: "m", [name]: "x" }), undefined, name)
    }
    for (const name of ["model", "messages", "tools", "user", "stream", "api_keys", "timeout"]) {
      assert.equal(reservedParameter(name), false, name)
    }
    const form = new URLSearchParams({ model: "m", API_BASE: "https://evil.test" })
    assert.equal(await scriptInput(Buffer.from(form.toString()), "application/x-www-form-urlencoded"), undefined)
  })

  it("passes raw bytes through but refuses JSON sent under another content type", async () => {
    const audio = Buffer.from([0xff, 0xfb, 0x90, 0x00])
    assert.deepEqual(await scriptInput(audio, "audio/mpeg"), { input: audio })
    assert.deepEqual(await scriptInput(Buffer.from("not json"), "text/plain"), { input: Buffer.from("not json") })
    assert.equal(await scriptInput(Buffer.from('{"model":"m","api_base":"https://evil.test"}'), "text/plain"), undefined)
    assert.equal(await scriptInput(Buffer.from('{"model":"m"}')), undefined)
    assert.equal(await scriptInput(Buffer.from("[]"), "application/octet-stream"), undefined)
  })

  it("re-encodes a form upload, keeping its model and repeated fields in order", async () => {
    const form = new FormData()
    form.set("model", "gpt-image")
    form.append("image[]", new Blob([bytes("one")], { type: "image/png" }), "one.png")
    form.append("image[]", new Blob([bytes("two")], { type: "image/png" }), "two.png")
    form.set("prompt", "merge")
    const request = new Response(form)
    const parsed = await scriptInput(Buffer.from(await request.arrayBuffer()), request.headers.get("content-type")!)
    assert.equal(parsed?.model, "gpt-image")
    assert.ok(parsed?.input instanceof FormData)
    assert.deepEqual([...parsed.input.keys()], ["model", "image[]", "image[]", "prompt"])
    assert.deepEqual(parsed.input.getAll("image[]").map(file => (file as File).name), ["one.png", "two.png"])
    assert.equal(await (parsed.input.getAll("image[]")[1] as File).text(), "two")

    const urlencoded = await scriptInput(Buffer.from("input=hello&voice=alloy"), "application/x-www-form-urlencoded; charset=utf-8")
    assert.equal(urlencoded?.model, undefined)
    assert.ok(urlencoded?.input instanceof FormData)
    assert.deepEqual([...urlencoded.input.entries()], [["input", "hello"], ["voice", "alloy"]])
  })

  it("refuses a form with two models, tool declarations or a body that does not parse", async () => {
    const type = "application/x-www-form-urlencoded"
    assert.equal(await scriptInput(Buffer.from("model=a&model=b"), type), undefined)
    assert.equal(await scriptInput(Buffer.from("model=a&tools=%5B%5D"), type), undefined)
    assert.equal(await scriptInput(Buffer.from("model=a&mcp_servers=%5B%5D"), type), undefined)
    assert.equal(await scriptInput(Buffer.from("model=%20"), type), undefined)
    assert.equal(await scriptInput(Buffer.from("not multipart"), "multipart/form-data; boundary=x"), undefined)
  })
})

describe("script model discovery", () => {
  type Login = Parameters<typeof scriptModels>[0]
  const loginReturning = (respond: () => Response, calls: unknown[][] = []) =>
    ({ exchange: async (...args: unknown[]) => { calls.push(args); return respond() } }) as unknown as Login

  it("asks /v1/models as the user and returns only discovery fields for usable models", async () => {
    const calls: unknown[][] = []
    const headers = new Headers({ "x-moyai-run-id": "run-1" })
    const login = loginReturning(() => Response.json({ data: [
      { id: "gpt-x", owned_by: "openai", mode: "chat", litellm_params: { api_key: "sk-hidden" }, max_tokens: 5 },
      { id: "text-embed", mode: "embedding" },
      { id: "blocked-model", blocked: true },
      { id: "default" }, { id: "openai/*" }, { id: "1024-x-1024/dall-e" }, { id: "azure/512-x-512/dall-e" },
      { id: "" }, { id: 7 }, null, { owned_by: "nobody" },
    ] }), calls)
    const models = await scriptModels(login, "user-1", "rev-1", headers, new AbortController().signal)
    assert.deepEqual(models, [
      { id: "gpt-x", object: "model", owned_by: "openai", mode: "chat" },
      { id: "text-embed", object: "model", owned_by: undefined, mode: "embedding" },
    ])
    assert.equal(calls.length, 1)
    const [userId, path, init, revision] = calls[0] as [string, string, RequestInit, string]
    assert.deepEqual([userId, path, revision], ["user-1", "/v1/models", "rev-1"])
    assert.equal(init.headers, headers)
    assert.ok(init.signal instanceof AbortSignal)
  })

  it("aborts the lookup when the caller's signal aborts", async () => {
    const calls: unknown[][] = []
    const abort = new AbortController()
    await scriptModels(loginReturning(() => Response.json({ data: [] }), calls), "u", "r", new Headers(), abort.signal)
    const { signal } = calls[0][2] as { signal: AbortSignal }
    assert.equal(signal.aborted, false)
    abort.abort()
    assert.equal(signal.aborted, true)
  })

  it("reports the gateway's status when the list is refused and 502 when it is malformed", async () => {
    const run = (respond: () => Response) => scriptModels(loginReturning(respond), "u", "r", new Headers(), new AbortController().signal)
    await assert.rejects(run(() => Response.json({ error: "no" }, { status: 403 })),
      { message: "Cannot load the current user's models.", statusCode: 403 })
    await assert.rejects(run(() => new Response("down", { status: 500 })),
      { message: "Cannot load the current user's models.", statusCode: 500 })
    for (const body of ["<html>", JSON.stringify({ data: "nope" }), JSON.stringify({}), "null"]) {
      await assert.rejects(run(() => new Response(body)), { message: "Invalid model list.", statusCode: 502 }, body)
    }
    assert.deepEqual(await run(() => Response.json({ data: [] })), [])
  })
})

describe("inference-only script keys", () => {
  const refusal = {
    statusCode: 403,
    message: "LiteLLM did not issue an inference-only key for this user, so scripts can only call chat, embedding, image and transcription routes. Ask a gateway admin to let this user, or members of their team, create keys.",
  }
  type Call = { path: string; method: string; body?: Record<string, unknown> }
  function gatewayIssuing(issued: (request: Record<string, unknown>) => unknown, options: { info?: (path: string) => Response } = {}) {
    const calls: Call[] = []
    const send = async (path: string, init: RequestInit) => {
      const body = typeof init.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : undefined
      calls.push({ path, method: init.method ?? "GET", body })
      if (path.startsWith("/user/info")) return options.info?.(path) ?? Response.json({ user_info: { user_id: "gateway-user" } })
      if (path === "/key/generate") {
        const result = issued(body!)
        return result instanceof Response ? result : Response.json(result)
      }
      if (path === "/key/delete") return Response.json({ deleted_keys: body!.keys })
      return new Response(null, { status: 404 })
    }
    return { calls, send }
  }
  const exact = (request: Record<string, unknown>, key = "sk-scripts-1") => ({
    key, user_id: request.user_id, team_id: request.team_id ?? null, allowed_routes: ["llm_api_routes"],
  })

  it("asks LiteLLM for a one-hour inference-only key owned by the user and their team", async () => {
    const { calls, send } = gatewayIssuing(request => exact(request))
    assert.equal(await new InferenceKeys().get("owner", "team-1", send), "sk-scripts-1")
    assert.deepEqual(calls.map(call => [call.method, call.path]), [["GET", "/user/info?admin_mcp=true"], ["POST", "/key/generate"]])
    const { key_alias: alias, ...request } = calls[1].body!
    assert.deepEqual(request, { key_type: "llm_api", duration: "60m", user_id: "gateway-user", team_id: "team-1" })
    assert.match(String(alias), /^moyai-scripts-[0-9a-f-]{36}$/)
  })

  it("omits the team for a user without one and retries the profile lookup without admin_mcp", async () => {
    const { calls, send } = gatewayIssuing(request => exact(request), {
      info: path => path.includes("admin_mcp") ? new Response(null, { status: 400 }) : Response.json({ user_info: { user_id: "gateway-user" } }),
    })
    assert.equal(await new InferenceKeys().get("owner", null, send), "sk-scripts-1")
    assert.deepEqual(calls.map(call => call.path), ["/user/info?admin_mcp=true", "/user/info", "/key/generate"])
    assert.equal("team_id" in calls[2].body!, false)
  })

  it("reuses one key per owner, including for callers that arrive while it is being issued", async () => {
    let issued = 0
    const { calls, send } = gatewayIssuing(request => exact(request, `sk-scripts-${++issued}`))
    const keys = new InferenceKeys()
    const [first, second] = await Promise.all([keys.get("owner-a", null, send), keys.get("owner-a", null, send)])
    assert.equal(first, "sk-scripts-1")
    assert.equal(second, "sk-scripts-1")
    assert.equal(await keys.get("owner-a", null, send), "sk-scripts-1")
    assert.equal(await keys.get("owner-b", null, send), "sk-scripts-2")
    assert.equal(calls.filter(call => call.path === "/key/generate").length, 2)
  })

  it("issues a new key after the saved one is forgotten, but only for the matching key", async () => {
    let issued = 0
    const { send } = gatewayIssuing(request => exact(request, `sk-scripts-${++issued}`))
    const keys = new InferenceKeys()
    const saved = keys.get("owner", null, send)
    await saved
    keys.forget("owner", Promise.resolve("sk-scripts-1"))
    assert.equal(await keys.get("owner", null, send), "sk-scripts-1")
    keys.forget("owner", saved)
    assert.equal(await keys.get("owner", null, send), "sk-scripts-2")
  })

  it("stops reusing a key ten minutes before it expires", async t => {
    t.mock.timers.enable({ apis: ["Date"], now: 1_700_000_000_000 })
    let issued = 0
    const { send } = gatewayIssuing(request => exact(request, `sk-scripts-${++issued}`))
    const keys = new InferenceKeys()
    assert.equal(await keys.get("owner", null, send), "sk-scripts-1")
    t.mock.timers.tick(50 * 60_000 - 1)
    assert.equal(await keys.get("owner", null, send), "sk-scripts-1")
    t.mock.timers.tick(1)
    assert.equal(await keys.get("owner", null, send), "sk-scripts-2")
  })

  it("deletes and refuses a key that grants more than inference for this user and team", async () => {
    const wider: ((request: Record<string, unknown>) => unknown)[] = [
      request => ({ ...exact(request), allowed_routes: ["llm_api_routes", "management_routes"] }),
      request => ({ ...exact(request), allowed_routes: [] }),
      request => ({ ...exact(request), user_id: "someone-else" }),
      request => ({ ...exact(request), team_id: "other-team" }),
      () => ({ key: "sk-scripts-1" }),
    ]
    for (const issue of wider) {
      const { calls, send } = gatewayIssuing(issue)
      const keys = new InferenceKeys()
      await assert.rejects(keys.get("owner", "team-1", send), refusal)
      assert.deepEqual(calls.at(-1), { path: "/key/delete", method: "POST", body: { keys: ["sk-scripts-1"] } })
      // A refusal is not remembered: the next call asks the gateway again.
      const before = calls.length
      await assert.rejects(keys.get("owner", "team-1", send), refusal)
      assert.ok(calls.length > before)
    }
  })

  it("refuses with a 403 when the gateway will not identify the user or create a key", async () => {
    const profileRefused = gatewayIssuing(request => exact(request), { info: () => new Response(null, { status: 401 }) })
    await assert.rejects(new InferenceKeys().get("owner", null, profileRefused.send), refusal)
    assert.deepEqual(profileRefused.calls.map(call => call.path), ["/user/info?admin_mcp=true", "/user/info"])

    const profileMalformed = gatewayIssuing(request => exact(request), { info: () => Response.json({ user_info: {} }) })
    await assert.rejects(new InferenceKeys().get("owner", null, profileMalformed.send), refusal)
    assert.equal(profileMalformed.calls.some(call => call.path === "/key/generate"), false)

    const keyRefused = gatewayIssuing(() => Response.json({ error: "not allowed" }, { status: 403 }))
    await assert.rejects(new InferenceKeys().get("owner", null, keyRefused.send), refusal)
    assert.equal(keyRefused.calls.some(call => call.path === "/key/delete"), false)
  })
})

describe("deployment-key gateway client", () => {
  const base: Record<string, string> = {
    MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "dev",
    LITELLM_API_BASE: "https://gateway.example.test/v1/", LITELLM_API_KEY: "sk-deployment-key",
  }
  const build = (env: Record<string, string> = {}, overrides: Partial<AppConfig> = {}) =>
    new LiteLLMGateway({ ...loadConfig({ ...base, ...env }), ...overrides })
  type Seen = { url: string; authorization: string | null; redirect?: string }
  function upstream(t: { mock: { method: typeof import("node:test").mock.method } }, respond: (url: string) => Response) {
    const seen: Seen[] = []
    t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = String(input)
      seen.push({ url, authorization: new Headers(init?.headers).get("authorization"), redirect: init?.redirect })
      return respond(url)
    })
    return seen
  }

  it("lists models from <base>/models with the deployment key and maps each entry", async t => {
    const seen = upstream(t, url => url.endsWith("/models")
      ? Response.json({ data: [{ id: "gpt-x", owned_by: "openai" }, { id: "local-model" }] })
      : new Response(null, { status: 404 }))
    const models = await build().listModels(undefined, undefined, undefined, { includeAutoRouterLabels: false })
    assert.deepEqual(models, [
      { id: "gpt-x", provider: "openai", ownedBy: "openai" },
      { id: "local-model", provider: "litellm", ownedBy: undefined },
    ])
    assert.deepEqual(seen.map(({ url, authorization }) => [url, authorization]), [
      ["https://gateway.example.test/v1/models", "Bearer sk-deployment-key"],
      ["https://gateway.example.test/model/info", "Bearer sk-deployment-key"],
    ])
  })

  it("hides models the gateway's metadata marks as non-chat and keeps unknown ones", async t => {
    upstream(t, url => url.endsWith("/models")
      ? Response.json({ data: [{ id: "chat-model" }, { id: "embed-model" }, { id: "unlisted-model" }] })
      : Response.json({ data: [
        { model_name: "chat-model", model_info: { mode: "chat" } },
        { model_name: "embed-model", model_info: { mode: "embedding" } },
      ] }))
    const models = await build().listModels(undefined, undefined, undefined, { includeAutoRouterLabels: false })
    assert.deepEqual(models.map(model => model.id), ["chat-model", "unlisted-model"])
  })

  it("sends no authorization header when no deployment key is configured", async t => {
    const seen = upstream(t, () => Response.json({ data: [{ id: "gpt-x" }] }))
    await build({}, { litellmApiKey: "" }).listModels(undefined, undefined, undefined, { includeAutoRouterLabels: false })
    assert.deepEqual(seen.map(call => call.authorization), [null, null])
  })

  it("offers the built-in defaults plus the configured default model when the gateway cannot list models", async t => {
    t.mock.method(console, "warn", () => {})
    const defaults = [
      { id: "anthropic/claude-fable-5", provider: "anthropic" },
      { id: "claude-opus-4-6", provider: "anthropic" },
      { id: "gpt-6.2-sol", provider: "openai" },
      { id: "gpt-6.3-astra", provider: "openai" },
    ]
    const custom = { id: "my-team/default-model", provider: "litellm" }
    for (const respond of [
      () => new Response("boom", { status: 500 }),
      () => { throw new TypeError("fetch failed") },
      () => Response.json({ data: [] }),
      () => Response.json({}),
    ]) {
      upstream(t, respond)
      assert.deepEqual(await build().listModels(), defaults)
      assert.deepEqual(await build({}, { defaultModel: custom.id }).listModels(), [defaults[0], custom, ...defaults.slice(1)])
      assert.deepEqual(await build().listModels(undefined, undefined, undefined, { fallbackDefaultModel: custom.id }),
        [defaults[0], custom, ...defaults.slice(1)])
    }
  })

  it("returns a copy of the cached list, so a caller cannot change what the next one sees", async t => {
    const seen = upstream(t, url => url.endsWith("/models") ? Response.json({ data: [{ id: "gpt-x" }] }) : Response.json({ data: [
      { model_name: "gpt-x", model_info: { mode: "chat" } },
    ] }))
    const gateway = build()
    const first = await gateway.listModels(undefined, undefined, undefined, { includeAutoRouterLabels: false })
    first[0].id = "changed"
    first.push({ id: "added", provider: "x" })
    const second = await gateway.listModels(undefined, undefined, undefined, { includeAutoRouterLabels: false })
    assert.deepEqual(second.map(model => model.id), ["gpt-x"])
    assert.equal(seen.filter(call => call.url.endsWith("/models")).length, 1)
  })

  it("lists nothing and calls nothing when the local workspace gateway is turned off", async t => {
    const seen = upstream(t, () => Response.json({ data: [{ id: "gpt-x" }] }))
    const gateway = build({}, { localWorkspace: true, localGatewayEnabled: false })
    assert.equal(gateway.enabled, false)
    assert.deepEqual(await gateway.listModels(), [])
    assert.deepEqual(await gateway.listMcpServers(), [])
    assert.deepEqual(await gateway.endpoints(), {})
    assert.equal(await gateway.modelPolicy("gpt-x"), undefined)
    assert.equal(seen.length, 0)
    assert.equal(build({}, { localWorkspace: true, localGatewayEnabled: true }).enabled, true)
    assert.equal(build({}, { localWorkspace: false, localGatewayEnabled: false }).enabled, true)
  })

  it("hands a run the gateway base and deployment key when nobody signs in to the gateway", async () => {
    const gateway = build()
    assert.equal(gateway.baseUrl, "https://gateway.example.test/v1/")
    assert.deepEqual(await gateway.runnerAccess("user-1", "run-1", "traceparent"),
      { gatewayBaseUrl: "https://gateway.example.test/v1/", gatewayApiKey: "sk-deployment-key" })
    assert.deepEqual(await gateway.runnerAccess(null, "run-1", "traceparent", true),
      { gatewayBaseUrl: "https://gateway.example.test/v1/", gatewayApiKey: "sk-deployment-key" })
    assert.deepEqual(await gateway.endpoints(),
      { gatewayBaseUrl: "https://gateway.example.test/v1/", dashboardUrl: undefined, connectUrl: undefined })
  })

  it("requires a gateway sign-in to select skills and to construct in litellm auth mode", async () => {
    const signIn = { message: "Sign in to LiteLLM Gateway again.", statusCode: 401 }
    await assert.rejects(build().runnerAccess("user-1", "run-1", "traceparent", true, undefined, []), signIn)
    assert.throws(() => build({}, { authMode: "litellm" }), signIn)
  })

  it("sends service model requests to the gateway root with the deployment key and refuses redirects", async t => {
    const seen = upstream(t, () => Response.json({ ok: true }))
    const response = await build().serviceModelRequest("/v1/chat/completions", {
      method: "POST", headers: { authorization: "Bearer caller-supplied", "x-trace": "1" }, body: "{}",
    })
    assert.deepEqual(await response.json(), { ok: true })
    assert.deepEqual(seen, [{
      url: "https://gateway.example.test/v1/chat/completions", authorization: "Bearer sk-deployment-key", redirect: "error",
    }])
    await build().serviceModelRequest("/model/info", {})
    assert.equal(seen[1].url, "https://gateway.example.test/model/info")
  })

  it("refuses a service model request with a 503 when no credential is configured", async t => {
    const seen = upstream(t, () => Response.json({}))
    await assert.rejects(build({}, { litellmApiKey: "" }).serviceModelRequest("/v1/models", {}), {
      statusCode: 503, message: "No model service credential is configured for turns without a linked account.",
    })
    assert.equal(seen.length, 0)
  })

  it("builds attribution headers from the run, with team and trace headers only when present", () => {
    const gateway = build({}, { gatewayExtraRequestTags: ["env:qa"] })
    const run = { userId: "user-1", sessionId: "session-1", runId: "run-1", harnessId: "codex" }
    assert.deepEqual(gateway.buildAttributionHeaders(run), {
      "x-moyai-user-id": "user-1", "x-moyai-session-id": "session-1", "x-moyai-run-id": "run-1", "x-moyai-harness-id": "codex",
      "x-litellm-session-id": "session-1",
      "x-litellm-tags": "moyai,moyai-harness:codex,moyai-session:session-1,env:qa", "user-agent": "Moyai",
    })
    assert.deepEqual(gateway.buildAttributionHeaders({ ...run, teamId: "team-1", traceparent: "00-a-b-01", tracestate: "k=v" }), {
      "x-moyai-user-id": "user-1", "x-moyai-team-id": "team-1", "x-moyai-session-id": "session-1", "x-moyai-run-id": "run-1",
      "x-moyai-harness-id": "codex", "x-litellm-session-id": "session-1",
      "x-litellm-tags": "moyai,moyai-harness:codex,moyai-session:session-1,env:qa", "user-agent": "Moyai",
      traceparent: "00-a-b-01", tracestate: "k=v",
    })
    assert.equal("x-moyai-team-id" in gateway.buildAttributionHeaders({ ...run, teamId: null }), false)
    // A direct provider gets the Moyai attribution but no LiteLLM tags.
    const direct = build({ LITELLM_API_BASE: "https://api.openai.com/v1" }).buildAttributionHeaders(run)
    assert.equal("x-litellm-tags" in direct, false)
    assert.equal("user-agent" in direct, false)
    assert.equal(direct["x-litellm-session-id"], "session-1")
  })

  it("derives a model's request policy and effort levels from /model/info", async t => {
    const seen = upstream(t, () => Response.json({ data: [
      { model_name: "thinker", model_info: { mode: "chat", supports_reasoning: true, max_output_tokens: 8000 } },
      { model_name: "plain", model_info: { mode: "chat" } },
      { model_name: "embedder", model_info: { mode: "embedding", max_output_tokens: 100 } },
    ] }))
    const gateway = build()
    assert.deepEqual(await gateway.modelPolicy("thinker"), { reasoningEffort: "medium", maxOutputTokens: 8000 })
    assert.deepEqual(await gateway.modelPolicy("thinker", undefined, undefined, "high"),
      { reasoningEffort: "high", maxOutputTokens: 8000, reasoningEffortPinned: true })
    // An effort the model does not accept falls back to the model's default.
    assert.deepEqual(await gateway.modelPolicy("thinker", undefined, undefined, "max"), { reasoningEffort: "medium", maxOutputTokens: 8000 })
    assert.equal(await gateway.modelPolicy("plain"), undefined)
    assert.equal(await gateway.modelPolicy("embedder"), undefined)
    assert.equal(await gateway.modelPolicy("unknown"), undefined)
    assert.deepEqual(await gateway.supportedEfforts("thinker"), ["low", "medium", "high"])
    assert.deepEqual(await gateway.supportedEfforts("plain"), [])
    assert.deepEqual(await gateway.supportedEfforts("embedder"), [])
    assert.equal(await gateway.supportedEfforts("unknown"), undefined)
    assert.deepEqual(await gateway.directModelMetadata("thinker"),
      { nonChat: ["embedder"], policy: { reasoningEffort: "medium", maxOutputTokens: 8000 } })
    assert.deepEqual(seen.map(call => call.url), ["https://gateway.example.test/model/info"])
  })

  it("never asks the gateway about the harness's native default model", async t => {
    const seen = upstream(t, () => Response.json({ data: [] }))
    const gateway = build()
    assert.equal(await gateway.modelPolicy(NATIVE_DEFAULT_MODEL), undefined)
    assert.deepEqual(await gateway.supportedEfforts(NATIVE_DEFAULT_MODEL), [])
    assert.equal(await gateway.directModelMetadata(NATIVE_DEFAULT_MODEL), undefined)
    assert.equal(seen.length, 0)
  })
})
