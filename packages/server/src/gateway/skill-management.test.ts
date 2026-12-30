import assert from "node:assert/strict"
import Fastify from "fastify"
import { zipSync } from "fflate"
import { it } from "node:test"
import { setImmediate } from "node:timers/promises"
import { readSkillArchive } from "@moyai/shared/skill-archive"
import { skillActions, skillOperation } from "@moyai/shared"
import { skillRequest } from "./skill-management.js"
import { manageGateway } from "./management.js"

it("offers direct uploads and imports without a scanner and never forwards draft scans", async t => {
  const app = Fastify()
  t.after(() => app.close())
  const paths: string[] = []
  app.post("/management", (request, reply) => manageGateway(request.body, async path => {
    paths.push(path)
    if (path === "/user/info?admin_mcp=true") return Response.json({ user_info: { user_role: "internal_user", user_id: "alice" } })
    if (path === "/skill-hub/skills/scan") return Response.json({ detail: "Security scanning is not configured" }, { status: 503 })
    return Response.json({ status: "pending_review" })
  }, reply, async () => true, { enabled: false, team: false, personalKey: false, tools: async () => [] }))
  const call = (payload: object) => app.inject({ method: "POST", url: "/management", payload })
  const discover = await call({ group: "discover" })
  assert.equal(discover.statusCode, 200)
  assert.ok(discover.json().skills.includes("upload"))
  assert.ok(discover.json().skills.includes("import"))
  assert.ok(!discover.json().skills.includes("scan_archive"))
  assert.ok(!discover.json().skills.includes("scan_source"))
  const archive = { markdown: "---\nname: notes\ndescription: Notes\n---\nTake notes." }
  const source = { url: "https://github.com/example/skills" }
  for (const operation of [{ action: "scan_archive", archive }, { action: "scan_source", source }]) {
    const response = await call({ group: "skills", operation })
    assert.equal(response.statusCode, 403)
    assert.match(response.json().detail, /upload.*import/i)
  }
  for (const operation of [{ action: "upload", archive }, { action: "import", source }]) {
    const response = await call({ group: "skills", operation })
    assert.equal(response.statusCode, 200)
    assert.equal(response.json().status, "pending_review")
  }
  assert.deepEqual(paths.filter(path => path.startsWith("/skill-hub/")), [
    "/skill-hub/skills/upload", "/skill-hub/skills/import",
  ])
})

it("backs off on LiteLLM Skills 429s but stops on other errors or after exhausting retries", async t => {
  const app = Fastify()
  const gateway = Fastify()
  t.after(async () => { await app.close(); await gateway.close() })
  const attempts: number[] = []
  let responses: Array<{ status: number; retryAfter?: string }> = []
  gateway.get("/user/info", () => ({ user_info: { user_role: "internal_user", user_id: "alice" } }))
  gateway.get("/skill-hub/skills/notes", (_request, reply) => {
    attempts.push(performance.now())
    const { status, retryAfter } = responses.shift() ?? { status: 200 }
    if (retryAfter) reply.header("retry-after", retryAfter)
    return reply.code(status).send({ name: "notes" })
  })
  const base = await gateway.listen({ host: "127.0.0.1", port: 0 })
  app.post("/management", (request, reply) => manageGateway(request.body, (path, init) =>
    fetch(base + path, init), reply, async () => true, {
      enabled: false, team: false, tools: async () => [],
    }))
  const call = async (...replies: typeof responses) => {
    attempts.length = 0
    responses = replies
    return app.inject({ method: "POST", url: "/management", payload: {
      group: "skills", operation: { action: "get", name: "notes" },
    } })
  }

  const recovered = await call({ status: 429, retryAfter: "1" }, { status: 429 })
  assert.equal(recovered.statusCode, 200)
  assert.equal(attempts.length, 3)
  assert.ok(attempts[1] - attempts[0] >= 1000, "honor Retry-After")
  assert.ok(attempts[2] - attempts[1] >= 500, "back off when Retry-After is absent")
  const limited = await call({ status: 429, retryAfter: "60" })
  assert.equal(limited.statusCode, 429)
  assert.equal(limited.headers["retry-after"], "60", "tell the runner how long to wait")
  assert.equal(attempts.length, 1, "do not retry sooner than a Retry-After beyond the budget")
  assert.equal((await call({ status: 503 })).statusCode, 503)
  assert.equal(attempts.length, 1)
  assert.equal((await call({ status: 429 }, { status: 429 }, { status: 429 })).statusCode, 429)
  assert.equal(attempts.length, 3)
})

it("does not resend a Skills action if the grant or request ends during 429 backoff", async t => {
  for (const interruption of ["grant revoked", "client aborted"]) {
    await t.test(interruption, { timeout: 5000 }, async t => {
      const app = Fastify()
      t.after(() => app.close())
      const client = new AbortController()
      let startBackoff!: () => void
      const backoff = new Promise<void>(resolve => { startBackoff = resolve })
      let finish!: (status: number) => void
      const finished = new Promise<number>(resolve => { finish = resolve })
      let active = true
      let grantChecks = 0
      const attempts: string[] = []
      app.post("/management", async (request, reply) => {
        await manageGateway(request.body, async path => {
          if (path === "/user/info?admin_mcp=true") {
            return Response.json({ user_info: { user_role: "internal_user", user_id: "alice" } })
          }
          attempts.push(path)
          if (attempts.length > 1) return Response.json({ name: "notes" })
          return new Response(new ReadableStream({ cancel: startBackoff }), {
            status: 429, headers: { "retry-after": "1" },
          })
        }, reply, async () => {
          grantChecks++
          return active
        }, { enabled: false, team: false, tools: async () => [] })
        finish(reply.statusCode)
        return reply
      })
      const base = await app.listen({ host: "127.0.0.1", port: 0 })
      const response = fetch(base + "/management", {
        method: "POST", headers: { "content-type": "application/json" }, signal: client.signal,
        body: JSON.stringify({ group: "skills", operation: { action: "get", name: "notes" } }),
      })
      await backoff
      await setImmediate()
      assert.equal(grantChecks, 1)
      if (interruption === "grant revoked") {
        active = false
        const denied = await response
        assert.equal(denied.status, 403)
        assert.deepEqual(await denied.json(), { error: "Inactive management grant." })
        assert.equal(grantChecks, 2)
      } else {
        client.abort()
        await assert.rejects(response, { name: "AbortError" })
        assert.equal(await finished, 502)
        assert.equal(grantChecks, 1, "cancel the backoff before rechecking the grant")
      }
      assert.deepEqual(attempts, ["/skill-hub/skills/notes"])
    })
  }
})

it("packages a portable archive and keeps review and version preconditions", async () => {
  const archive = { markdown: "---\nname: notes\ndescription: Notes\n---\nRead guide.md.", files: [{ path: "guide.md", text: "A guide" }] }
  const request = await skillRequest({ action: "replace_submission_archive", submission_id: "pending", expected_revision: 0, archive })
  assert.equal(request.path, "/skill-hub/submissions/pending/upload")
  assert.equal(request.method, "PUT")
  assert.ok(request.body instanceof FormData)
  assert.equal(request.body.get("expected_revision"), "0")
  const file = request.body.get("file")
  assert.ok(file instanceof Blob)
  const result = await readSkillArchive(Buffer.from(await file.arrayBuffer()))
  assert.deepEqual(result.files, ["SKILL.md", "guide.md"])
  assert.equal(result.instructions, archive.markdown)
  await assert.rejects(skillRequest({ action: "upload", archive: { ...archive, files: [{ path: "../invalid", text: "" }] } }))
  const zip = Buffer.from(zipSync({ "notes/SKILL.md": Buffer.from(archive.markdown) }))
  const replacement = { action: "replace_archive", name: "notes", archive: { zip_base64: zip.toString("base64") } }
  assert.ok(!skillOperation.safeParse({ ...replacement, expected_updated_at: null }).success)
  const date = new Date().toISOString()
  assert.ok(!skillOperation.safeParse({ ...replacement, expected_updated_at: " " }).success)
  assert.ok(skillOperation.safeParse({ ...replacement, expected_updated_at: "2026-09-20T09:00:00" }).success)
  const form = (await skillRequest(skillOperation.parse({ ...replacement, expected_updated_at: date }))).body
  assert.ok(form instanceof FormData)
  assert.equal(form.get("expected_updated_at"), date)
  const filePart = form.get("file")
  assert.ok(filePart instanceof Blob)
  assert.deepEqual(Buffer.from(await filePart.arrayBuffer()), zip)
  const review = await skillRequest({ action: "reject", submission_id: "pending", expected_revision: 3, reason: "Needs tests" })
  assert.deepEqual(JSON.parse(String(review.body)), { expected_revision: 3, reason: "Needs tests" })
  const restore = await skillRequest({
    action: "restore", name: "notes", version_id: "older", expected_skill_id: "current", expected_updated_at: null,
  })
  assert.equal(restore.path, "/skill-hub/skills/notes/versions/older/restore")
  assert.deepEqual(JSON.parse(String(restore.body)), { expected_skill_id: "current", expected_updated_at: null })
})

it("offers only applicable review actions and rejects paths or identity overrides", () => {
  assert.ok(skillActions("admin").includes("scan_submission"))
  assert.ok(skillActions("admin").includes("withdraw"))
  assert.ok(!skillActions("member").includes("scan_submission"))
  assert.ok(skillActions("member").includes("withdraw"))
  assert.ok(!skillActions("viewer").includes("withdraw"))
  for (const input of [
    { action: "approve", submission_id: "../skills", expected_revision: 2 },
    { action: "approve", submission_id: "pending" },
    { action: "get", name: "notes", user_id: "other" },
    { action: "import", source: { url: "https://example.org/repo", headers: {} } },
  ]) assert.equal(skillOperation.safeParse(input).success, false)
})
