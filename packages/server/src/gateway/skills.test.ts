import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { after, before, describe, it } from "node:test"
import { SpanKind, trace } from "@opentelemetry/api"
import { InMemorySpanExporter, NodeTracerProvider, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-node"
import { RenewalUnavailable, type DelegatedGatewayLogin } from "./login.js"
import { buildSkillArchive } from "@moyai/shared/skill-archive"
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

// A hub that enforces what LiteLLM does: one skill per name, and an admin sees every skill.
function fakeHub() {
  interface Entry { id: string; version: string; created_by: string; visibility: string; text: string }
  const entries = new Map<string, Entry>()
  let ids = 0
  const put = (name: string, created_by: string, text: string, version = "1") => {
    entries.set(name, { id: `id-${++ids}`, version, created_by, visibility: "public", text })
  }
  const shown = (name: string, entry: Entry) => ({
    id: entry.id, name, version: entry.version, updated_at: "2026-10-12", description: entry.text,
    visibility: entry.visibility, created_by: entry.created_by, namespace: null,
    content_url: "unused", download_url: "unused",
  })
  const requests: string[] = []
  const login = (matcher = true) => ({
    account: async (id: string) => catalogAccount(id),
    ...(matcher && {
      gatewayUserMatcher: async (user: { subject?: string }) => (gatewayUserId: string) => `sub:${gatewayUserId}` === user.subject,
    }),
    request: async (userId: string, path: string, init: RequestInit = {}) => {
      const url = new URL("https://hub.example" + path)
      const [name, part] = url.pathname.slice("/skill-hub/skills/".length).split("/")
      requests.push(`${userId} ${init.method ?? "GET"} ${name}${part ? "/" + part : ""}`)
      if (init.method === "POST") {
        const upload = JSON.parse(String((init.body as FormData).get("metadata"))) as { name: string; description: string }
        if (entries.has(upload.name)) {
          return Response.json({ detail: `A skill named '${upload.name}' already exists. Update the existing skill instead.` }, { status: 409 })
        }
        put(upload.name, userId, upload.description)
        return Response.json(shown(upload.name, entries.get(upload.name)!))
      }
      if (!name) {
        const query = url.searchParams.get("query") ?? ""
        const skills = [...entries].filter(([key]) => key.includes(query)).sort().map(([key, entry]) => shown(key, entry))
        return Response.json({ skills, next_offset: null })
      }
      const entry = entries.get(name)
      if (!entry) return Response.json({ detail: "Skill not found" }, { status: 404 })
      return part === "archive"
        ? new Response(new Uint8Array(buildSkillArchive({ "SKILL.md": `---\nname: ${name}\ndescription: d\n---\n\n${entry.text}\n` })))
        : Response.json(shown(name, entry))
    },
  }) as unknown as DelegatedGatewayLogin
  return { entries, put, requests, hub: new SkillsHub(login()), plain: new SkillsHub(login(false)) }
}

const stored = (name: string, userId: string) =>
  `${name}--${createHash("sha256").update(`sub:${userId}`).digest("hex").slice(0, 12)}`
const rev = (userId: string) => ({ userId, revision: "rev-1" })
const draft = { title: "Deploy", description: "Alex deploy", markdown: "Alex steps" }

describe("personal skill overrides", () => {
  it("offers an override when the name is taken and resolves it only for its owner", async () => {
    const { hub, put, entries } = fakeHub()
    put("deploy", "admin", "Team steps")
    await assert.rejects(hub.publish("alex", draft), {
      statusCode: 409, message: "A skill named “deploy” already exists. Save yours as a personal override to use it in its place.",
    })
    const saved = await hub.publish("alex", { ...draft, override: true })
    assert.equal(saved.skill?.name, "deploy")
    assert.equal(saved.skill?.override, stored("deploy", "alex"))
    assert.equal(entries.get(stored("deploy", "alex"))?.created_by, "alex")
    await assert.rejects(hub.publish("alex", { ...draft, override: true }), { statusCode: 409, message: /already have a personal override/ })

    const mine = await hub.inspect("alex", "deploy")
    assert.match(mine.instructions, /Alex deploy/)
    assert.equal(mine.skill.name, "deploy")
    assert.equal(mine.skill.override, stored("deploy", "alex"))
    const shared = await hub.inspect("sam", "deploy")
    assert.match(shared.instructions, /Team steps/)
    assert.equal(shared.skill.override, undefined)
    assert.equal(shared.skill.id, entries.get("deploy")?.id)
  })

  it("falls back to the shared skill and keeps a selection pinned to what was resolved", async () => {
    const { hub, put, entries } = fakeHub()
    put("deploy", "admin", "Team steps")
    const shared = (await hub.inspect("alex", "deploy")).skill
    assert.equal(shared.override, undefined)
    const mention = (skill: typeof shared) => [{ kind: "skill" as const, start: 0, skill }]
    assert.ok(await hub.select("alex", "/deploy", mention(shared)))

    await hub.publish("alex", { ...draft, override: true })
    // The earlier pick named the shared skill. It is never swapped for the override behind the user's back.
    await assert.rejects(hub.select("alex", "/deploy", mention(shared)), { statusCode: 409 })
    await assert.rejects(hub.archive(rev("alex"), shared), { statusCode: 409 })
    assert.ok(await hub.select("sam", "/deploy", mention(shared)))
    assert.ok(await hub.archive(rev("sam"), shared))

    const mine = (await hub.inspect("alex", "deploy")).skill
    assert.ok(await hub.select("alex", "/deploy", mention(mine)))
    assert.ok(await hub.archive(rev("alex"), mine))
    await assert.rejects(hub.archive(rev("sam"), mine), { statusCode: 409 })

    const entry = entries.get(stored("deploy", "alex"))!
    entries.set(stored("deploy", "alex"), { ...entry, version: "2" })
    await assert.rejects(hub.archive(rev("alex"), mine), { statusCode: 409 })
    entries.set(stored("deploy", "alex"), { ...entry, text: "Edited" })
    await assert.rejects(hub.archive(rev("alex"), mine), { statusCode: 409 })

    entries.delete(stored("deploy", "alex"))
    await assert.rejects(hub.archive(rev("alex"), mine), { statusCode: 409 })
    assert.match((await hub.inspect("alex", "deploy")).instructions, /Team steps/)
  })

  it("never lists or loads another person's override, or one planted under the user's key", async () => {
    const { hub, put, requests } = fakeHub()
    put("deploy", "admin", "Team steps")
    put("lint", "admin", "Team lint")
    await hub.publish("alex", { ...draft, override: true })
    // Sam publishes under the name Alex's override would use. The hub records Sam as its creator.
    put(stored("lint", "alex"), "sam", "Planted lint")

    assert.match((await hub.inspect("alex", "lint")).instructions, /Team lint/)
    assert.equal(Buffer.compare(await hub.archive(rev("alex"), "lint"), await hub.archive(rev("sam"), "lint")), 0)
    for (const userId of ["alex", "sam"]) {
      for (const name of [stored("deploy", "alex"), stored("lint", "alex")]) {
        const before = requests.length
        await assert.rejects(hub.inspect(userId, name), { statusCode: 404 })
        await assert.rejects(hub.archive(rev(userId), name), { statusCode: 404 })
        assert.equal(requests.length, before)
      }
    }
    assert.ok(!requests.some(request => request.startsWith("sam") && request.endsWith(stored("deploy", "alex") + "/archive")))
  })

  it("lists one entry per name and marks the user's override", async () => {
    const { hub, plain, put, entries } = fakeHub()
    put("deploy", "admin", "Team steps")
    put("lint", "admin", "Team lint")
    await hub.publish("alex", { ...draft, override: true })
    put(stored("lint", "alex"), "sam", "Planted lint")
    const view = async (userId: string, query = "") =>
      (await hub.list(userId, query, 0)).skills.map(skill => [skill.name, skill.id, skill.override])

    const override = entries.get(stored("deploy", "alex"))!.id
    assert.deepEqual(await view("alex"), [["deploy", override, stored("deploy", "alex")], ["lint", entries.get("lint")!.id, undefined]])
    assert.deepEqual(await view("sam"), [["deploy", entries.get("deploy")!.id, undefined], ["lint", entries.get("lint")!.id, undefined]])
    assert.deepEqual(await view("alex", "deploy"), [["deploy", override, stored("deploy", "alex")]])
    assert.deepEqual(await view("sam", "deploy"), [["deploy", entries.get("deploy")!.id, undefined]])
    // The relay lists with the run's revision and must apply the same rules.
    assert.deepEqual((await hub.list("alex", "", 0, "rev-1")).skills.map(skill => skill.name), ["deploy", "lint"])

    // Without the person's own gateway sign-in there is no layering, and names stay as the hub has them.
    assert.equal((await plain.list("alex", "", 0)).skills.length, 4)
    await assert.rejects(plain.publish("alex", { ...draft, override: true }), { statusCode: 422 })
    assert.match((await plain.inspect("alex", "deploy")).instructions, /Team steps/)
  })
})
