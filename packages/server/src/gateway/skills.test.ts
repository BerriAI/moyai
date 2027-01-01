import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { buildSkillArchive, readSkillArchive } from "@moyai/shared/skill-archive"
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

it("previews and loads a managed plugin through the signed gateway route only", async () => {
  let zip = buildSkillArchive({ "skills/ydrive/SKILL.md": "Review", "hooks/hooks.json": "{}" })
  const hash = createHash("sha256").update(zip).digest("hex")
  const route = `/claude-code/plugins/ydrive/archive/${hash}.zip`
  const item = { id: "plugin", name: "ydrive", visibility: "public", download_url: `https://ignored.invalid${route}` }
  const login = {
    account: catalogAccount,
    request: async (_userId: string, path: string) => {
      if (path.startsWith("/skill-hub/skills?")) return Response.json({ skills: [item], next_offset: null })
      if (path === "/skill-hub/skills/ydrive") return Response.json(item)
      assert.equal(path, route)
      return new Response(new Uint8Array(zip))
    },
  } as unknown as DelegatedGatewayLogin
  const hub = new SkillsHub(login)
  const auth = { userId: "user", revision: "rev-1" }
  assert.equal((await hub.list("user", "ydrive", 0)).skills[0].portable, true)
  const preview = await hub.inspect("user", "ydrive")
  assert.deepEqual(preview.files, ["SKILL.md"])
  assert.equal((await readSkillArchive(await hub.archive(auth, preview.skill))).instructions, "Review")
  await assert.rejects(hub.archive(auth, { ...preview.skill, digest: "0".repeat(64) }), { statusCode: 409 })
  zip = buildSkillArchive({ "SKILL.md": "changed" })
  await assert.rejects(hub.archive(auth, "ydrive"), { statusCode: 409 })
  item.download_url = route.replace("ydrive", "other")
  await assert.rejects(hub.archive(auth, "ydrive"), { statusCode: 422 })
})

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

  it("records the requested name for a missing catalog lookup", async () => {
    const login = {
      request: async () => Response.json({ detail: "private upstream detail" }, { status: 404 }),
    } as unknown as DelegatedGatewayLogin
    await assert.rejects(new SkillsHub(login).archive({ userId: "user-1", revision: "rev-1" }, "missing"), {
      statusCode: 404, message: "This skill is no longer available.",
    })
    const span = exporter.getFinishedSpans().at(-1)
    assert.equal(span?.attributes["moyai.skills.action"], "lookup")
    assert.equal(span.attributes["moyai.skills.name"], "missing")
    assert.doesNotMatch(JSON.stringify(span.events), /private upstream detail/)
  })

  it("distinguishes an absent stored archive from other archive 404s", async () => {
    const path = "/skill-hub/skills/reference"
    const item = { id: "ref", name: "reference", visibility: "public", content_url: path + "/content", download_url: path + "/archive" }
    for (const [body, statusCode] of [
      [JSON.stringify({ detail: "This skill has no stored Agent Skills archive" }), 422],
      [JSON.stringify({ detail: "Skill not found" }), 404],
      ["not JSON", 404],
      [null, 404],
    ] as const) {
      const login = {
        request: async (_userId: string, requested: string) => {
          if (requested === path) return Response.json(item)
          assert.equal(requested, item.download_url)
          return new Response(body, { status: 404 })
        },
      } as unknown as DelegatedGatewayLogin
      await assert.rejects(new SkillsHub(login).archive({ userId: "user-1", revision: "rev-1" }, item.name), {
        statusCode,
        message: statusCode === 422 ? "This skill has no downloadable SKILL.md in LiteLLM." : "This skill is no longer available.",
      })
      const span = exporter.getFinishedSpans().at(-1)
      assert.equal(span?.attributes["moyai.skills.action"], "archive")
      assert.equal(span.attributes["moyai.skills.name"], item.name)
      assert.equal(span.attributes["http.response.status_code"], 404)
      if (statusCode === 422) {
        assert.equal(span.attributes["error.type"], "SkillArchiveMissing")
        assert.equal(span.attributes["moyai.gateway.error_status"], 422)
      }
      assert.doesNotMatch(JSON.stringify(span.events), /no stored Agent Skills archive/)
    }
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
    assert.equal(span.attributes["moyai.skills.name"], "demo-skill")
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
