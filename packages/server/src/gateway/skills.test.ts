import assert from "node:assert/strict"
import { after, before, describe, it } from "node:test"
import { SpanKind, trace } from "@opentelemetry/api"
import { InMemorySpanExporter, NodeTracerProvider, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-node"
import { RenewalUnavailable, type DelegatedGatewayLogin } from "./login.js"
import { SkillsHub } from "./skills.js"

function catalogAccount(id: string) {
  return {
    revision: "rev-1",
    user: { id, email: `${id}@example.com`, name: id, role: "user" as const, isAdmin: false, subject: `sub:${id}` },
  }
}

describe("SkillsHub diagnostics", () => {
  const exporter = new InMemorySpanExporter()
  const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
  before(() => { provider.register() })
  after(async () => {
    await provider.shutdown()
    trace.disable()
  })

  it("records source, type, status and transport code without exposing details on 502", async (t) => {
    const warn = t.mock.method(console, "warn", () => {})
    for (const scenario of [
      { source: "local", type: "Error", status: 503, code: undefined },
      { source: "upstream", type: "HTTPError", status: 503, code: undefined },
      { source: "upstream", type: "TypeError", status: undefined, code: "ECONNRESET" },
      { source: "upstream", type: "TimeoutError", status: undefined, code: undefined },
    ] as const) {
      const detail = "sensitive diagnostic detail"
      const login = {
        account: async (id: string) => catalogAccount(id),
        request: async (_userId: string, _path: string, _init: RequestInit, _revision?: string, onUpstreamRequest?: () => void) => {
          if (scenario.source === "local") throw Object.assign(new Error(detail), { statusCode: 503 })
          onUpstreamRequest?.()
          if (scenario.status) return new Response(detail, { status: scenario.status })
          if (scenario.type === "TimeoutError") throw new DOMException(detail, "TimeoutError")
          throw new TypeError(detail, { cause: Object.assign(new Error(detail), { code: scenario.code }) })
        },
      } as unknown as DelegatedGatewayLogin
      await assert.rejects(new SkillsHub(login).list("user-1", "ydrive", 0, "rev-1"), {
        message: "Couldn’t load skills from LiteLLM. Try again.", statusCode: 502,
      })
      const span = exporter.getFinishedSpans().at(-1)
      assert.equal(span?.name, "moyai.gateway.skills")
      assert.equal(span.kind, SpanKind.CLIENT)
      assert.equal(span.attributes["moyai.skills.action"], "search")
      assert.equal(span.attributes["moyai.gateway.error_source"], scenario.source)
      assert.equal(span.attributes["error.type"], scenario.type)
      assert.equal(span.attributes["moyai.gateway.error_status"], scenario.status)
      assert.equal(span.attributes["moyai.gateway.error_code"], scenario.code)
      assert.doesNotMatch(JSON.stringify(span.events), /sensitive diagnostic detail/)
      assert.deepEqual(warn.mock.calls.at(-1)?.arguments[1], {
        action: "search",
        source: scenario.source,
        type: scenario.type,
        ...(scenario.status === undefined ? {} : { status: scenario.status }),
        ...(scenario.code === undefined ? {} : { code: scenario.code }),
      })
    }
  })

  it("propagates RenewalUnavailable as 503 instead of swallowing it into a 502", async () => {
    const login = {
      account: async (id: string) => catalogAccount(id),
      request: async () => { throw new RenewalUnavailable() },
    } as unknown as DelegatedGatewayLogin
    await assert.rejects(
      new SkillsHub(login).list("user-1", "ydrive", 0, "rev-1"),
      (err: unknown) => err instanceof RenewalUnavailable && err.statusCode === 503,
    )
    const span = exporter.getFinishedSpans().at(-1)
    assert.equal(span?.name, "moyai.gateway.skills")
    assert.equal(span.attributes["moyai.skills.action"], "search")
    assert.equal(span.attributes["moyai.gateway.error_source"], "local")
    assert.equal(span.attributes["error.type"], "RenewalUnavailable")
    assert.equal(span.attributes["moyai.gateway.error_status"], 503)
  })

  it("asks again when the gateway answers 404 once, and reports a 404 that repeats", async () => {
    const listing = { skills: [], next_offset: null }
    for (const scenario of [
      { statuses: [404, 200], calls: 2 },
      { statuses: [404, 404], calls: 2 },
      { statuses: [200], calls: 1 },
    ]) {
      let calls = 0
      const signals = new Set<unknown>()
      const login = {
        account: async (id: string) => catalogAccount(id),
        request: async (_userId: string, _path: string, init: RequestInit, _revision?: string, onUpstreamRequest?: () => void) => {
          onUpstreamRequest?.()
          signals.add(init.signal)
          const status = scenario.statuses[calls++]
          return status === 200 ? Response.json(listing) : new Response("Not Found", { status })
        },
      } as unknown as DelegatedGatewayLogin
      const result = new SkillsHub(login).list("user-1", "botloop", 0, "rev-1")
      if (scenario.statuses.at(-1) === 200) assert.deepEqual(await result, { skills: [], nextOffset: null })
      else await assert.rejects(result, { message: "Skills Hub is unavailable on this gateway.", statusCode: 404 })
      assert.equal(calls, scenario.calls)
      assert.equal(signals.size, scenario.calls, "each attempt has its own deadline")
      const span = exporter.getFinishedSpans().at(-1)
      assert.equal(span?.attributes["moyai.skills.action"], "search")
      assert.equal(span.attributes["moyai.gateway.retried_status"], scenario.calls === 2 ? 404 : undefined)
      assert.equal(span.attributes["http.response.status_code"], scenario.statuses.at(-1))
    }
  })

  it("records SkillNotPortable on non-portable catalog lookups", async () => {
    const login = {
      account: async (id: string) => catalogAccount(id),
      request: async (_userId: string, _path: string, _init: RequestInit, _revision?: string, onUpstreamRequest?: () => void) => {
        onUpstreamRequest?.()
        return Response.json({
          id: "skill-ydrive",
          name: "ydrive",
          version: "1.0.0",
          updated_at: null,
          description: "Reference plugin without local archive",
          visibility: "public",
          content_url: null,
          download_url: null,
        })
      },
    } as unknown as DelegatedGatewayLogin
    await assert.rejects(
      new SkillsHub(login).archive({ userId: "user-1", revision: "rev-1" }, "ydrive"),
      { message: "This skill has no downloadable SKILL.md in LiteLLM.", statusCode: 422 },
    )
    const span = exporter.getFinishedSpans().at(-1)
    assert.equal(span?.name, "moyai.gateway.skills")
    assert.equal(span.attributes["moyai.skills.action"], "lookup")
    assert.equal(span.attributes["error.type"], "SkillNotPortable")
    assert.equal(span.attributes["moyai.gateway.error_status"], 422)
  })

  it("records publish transport diagnostics without exposing details", async (t) => {
    const warn = t.mock.method(console, "warn", () => {})
    const login = {
      account: async (id: string) => catalogAccount(id),
      request: async (_userId: string, _path: string, _init: RequestInit, _revision?: string, onUpstreamRequest?: () => void) => {
        onUpstreamRequest?.()
        throw new TypeError("sensitive publish detail", {
          cause: Object.assign(new Error("sensitive publish detail"), { code: "UND_ERR_SOCKET" }),
        })
      },
    } as unknown as DelegatedGatewayLogin
    await assert.rejects(
      new SkillsHub(login).publish("user-1", { title: "Demo Skill", description: "Desc", markdown: "Hello" }),
      { message: "Couldn’t reach LiteLLM to save this skill. Try again.", statusCode: 502 },
    )
    const span = exporter.getFinishedSpans().at(-1)
    assert.equal(span?.name, "moyai.gateway.skills")
    assert.equal(span.attributes["moyai.skills.action"], "publish")
    assert.equal(span.attributes["moyai.gateway.error_source"], "upstream")
    assert.equal(span.attributes["error.type"], "TypeError")
    assert.equal(span.attributes["moyai.gateway.error_code"], "UND_ERR_SOCKET")
    assert.doesNotMatch(JSON.stringify(span.events), /sensitive publish detail/)
    assert.deepEqual(warn.mock.calls.at(-1)?.arguments[1], {
      action: "publish",
      source: "upstream",
      type: "TypeError",
      code: "UND_ERR_SOCKET",
    })
  })

  it("keeps upstream publish rejection detail out of OTel traces", async (t) => {
    t.mock.method(console, "warn", () => {})
    for (const [upstreamStatus, expectedStatus] of [[422, 422], [500, 502]] as const) {
      exporter.reset()
      const login = {
        account: async (id: string) => catalogAccount(id),
        request: async (_userId: string, _path: string, _init: RequestInit, _revision?: string, onUpstreamRequest?: () => void) => {
          onUpstreamRequest?.()
          return Response.json({ detail: "sensitive upstream upload detail" }, { status: upstreamStatus })
        },
      } as unknown as DelegatedGatewayLogin
      await assert.rejects(
        new SkillsHub(login).publish("user-1", { title: "Demo Skill", description: "Desc", markdown: "Hello" }),
        { message: "sensitive upstream upload detail", statusCode: expectedStatus },
      )
      const span = exporter.getFinishedSpans().at(-1)
      assert.equal(span?.name, "moyai.gateway.skills")
      assert.equal(span.attributes["http.response.status_code"], upstreamStatus)
      assert.equal(span.attributes["error.type"], "HTTPError")
      assert.equal(span.attributes["moyai.gateway.error_status"], upstreamStatus)
      assert.doesNotMatch(JSON.stringify({ status: span.status, attributes: span.attributes, events: span.events }), /sensitive upstream upload detail/)
    }
  })

  it("omits error_status when reading a 200 OK Skills Hub body fails", async (t) => {
    const warn = t.mock.method(console, "warn", () => {})
    const login = {
      account: async (id: string) => catalogAccount(id),
      request: async (_userId: string, _path: string, _init: RequestInit, _revision?: string, onUpstreamRequest?: () => void) => {
        onUpstreamRequest?.()
        return new Response("not-json", { status: 200 })
      },
    } as unknown as DelegatedGatewayLogin
    await assert.rejects(
      new SkillsHub(login).list("user-1", "ydrive", 0),
      { message: "Couldn’t load skills from LiteLLM. Try again.", statusCode: 502 },
    )
    const span = exporter.getFinishedSpans().at(-1)
    assert.equal(span?.name, "moyai.gateway.skills")
    assert.equal(span.attributes["http.response.status_code"], 200)
    assert.equal(span.attributes["error.type"], "SyntaxError")
    assert.equal(span.attributes["moyai.gateway.error_source"], "upstream")
    assert.equal(span.attributes["moyai.gateway.error_status"], undefined)
    assert.deepEqual(warn.mock.calls.at(-1)?.arguments[1], {
      action: "search",
      source: "upstream",
      type: "SyntaxError",
    })
  })
})
