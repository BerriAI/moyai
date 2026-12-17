import { describe, it } from "node:test"
import assert from "node:assert/strict"
import Fastify from "fastify"
import { ZodError } from "zod"
import { SessionSchema, type AtifTrajectory } from "@commit/shared"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import type { SkillsHub } from "../gateway/skills.js"
import type { SessionOrchestrator } from "../runtime/lifecycle.js"
import type { Authenticator } from "../auth/auth.js"
import { captureSessionFeedback, harborBundle } from "../session-feedback.js"
import { registerSessionRoutes } from "./sessions.js"
import { registerFeedbackRoutes } from "./feedback.js"

const timestamp = "2026-12-16T00:00:00.000Z"

function session(patch: Partial<Parameters<typeof SessionSchema.parse>[0]> = {}) {
  return SessionSchema.parse({
    id: "sess-1", title: "Fix the flaky test", userId: "user-dev", harnessId: "claude-code",
    blueprintId: "portable-default", modelId: "anthropic/claude-fable-5",
    lastActiveAt: timestamp, createdAt: timestamp, updatedAt: timestamp, ...patch,
  })
}

async function seed(store: MemoryStore) {
  const created = await store.createSession(session())
  await store.appendEvent(created.id, "run-1", "user_message", { text: "Fix the flaky test" })
  await store.appendEvent(created.id, "run-1", "tool_call", { callId: "c1", name: "Bash", input: { command: "pytest" } })
  await store.appendEvent(created.id, "run-1", "tool_result", { callId: "c1", output: "1 failed" })
  await store.appendEvent(created.id, "run-1", "assistant_message", { text: "Done.", usage: { input_tokens: 10, output_tokens: 2 } })
  return (await store.getSession(created.id))!
}

function adminApp(store: MemoryStore) {
  const app = Fastify()
  registerFeedbackRoutes(app, loadConfig({ COMMIT_AUTH_MODE: "dev" }), store)
  return app
}

describe("session feedback", () => {
  it("freezes the session so far and lists it without the trajectory", async () => {
    const store = new MemoryStore()
    const snapshot = await seed(store)
    const filed = await captureSessionFeedback(store, snapshot, {
      expectations: "It should have fixed the test", reporter: "U7", surface: "slack",
    })
    // Later activity must not change the filed report.
    await store.appendEvent(snapshot.id, "run-2", "user_message", { text: "try again" })

    assert.equal(filed.snapshotSeq, 4)
    const trajectory = filed.trajectory as unknown as AtifTrajectory
    assert.equal(trajectory.steps.length, 2)
    assert.equal(trajectory.steps[1].message, "Done.")

    const listed = await store.listSessionFeedback()
    assert.equal(listed.length, 1)
    assert.equal(listed[0].sessionTitle, "Fix the flaky test")
    assert.equal(listed[0].status, "new")
    assert.ok(!("trajectory" in listed[0]))
    const kept = await store.getSessionFeedback(filed.id)
    assert.equal((kept?.trajectory as unknown as AtifTrajectory).steps.length, 2)
  })

  it("keeps automatic follow-ups in the trace but out of the task instructions", async () => {
    const store = new MemoryStore()
    const original = await seed(store)
    await store.appendEvent(original.id, "run-2", "user_message", { text: "Continue after delegation.", automatic: true })
    const filed = await captureSessionFeedback(store, (await store.getSession(original.id))!, {
      expectations: "Fix the test", reporter: "U7", surface: "slack",
    })
    const files = harborBundle(filed)
    assert.equal(files["task/instruction.md"], "Fix the flaky test\n")
    assert.match(files["trajectory.json"], /Continue after delegation/)
  })

  it("serves admin list, status changes and the Harbor bundle", async t => {
    const store = new MemoryStore()
    const filed = await captureSessionFeedback(store, await seed(store), {
      expectations: "It should have fixed the test", reporter: "reporter@example.com", surface: "web",
    })
    const app = adminApp(store)
    t.after(() => app.close())

    const list = await app.inject({ method: "GET", url: "/api/admin/feedback" })
    assert.equal(list.statusCode, 200)
    assert.equal(list.json().feedback[0].id, filed.id)

    const patched = await app.inject({
      method: "PATCH", url: `/api/admin/feedback/${filed.id}`, payload: { status: "triaged" },
    })
    assert.equal(patched.statusCode, 200)
    assert.equal(patched.json().feedback.status, "triaged")
    assert.equal((await app.inject({
      method: "PATCH", url: "/api/admin/feedback/missing", payload: { status: "triaged" },
    })).statusCode, 404)

    const bundle = await app.inject({ method: "GET", url: `/api/admin/feedback/${filed.id}/bundle` })
    assert.equal(bundle.statusCode, 200)
    const { files } = bundle.json() as { files: Record<string, string> }
    assert.equal(files["task/instruction.md"], "Fix the flaky test\n")
    assert.equal(files["task/tests/expectations.md"], "It should have fixed the test\n")
    assert.match(files["task/task.toml"], /commit_session_id = "sess-1"/)
    assert.match(files["task/tests/test.sh"], /reward\.txt/)
    assert.match(files["task/task.toml"], /LITELLM_PROXY_API_BASE/)
    assert.match(files["task/task.toml"], /LITELLM_PROXY_API_KEY/)
    assert.match(files["task/tests/judge.py"], /chat\/completions/)
    assert.equal(JSON.parse(files["trajectory.json"]).schema_version, "ATIF-v1.8")
  })

  it("accepts /feedback from the session owner over the web API", async t => {
    const store = new MemoryStore()
    await seed(store)
    await store.createSession(session({ id: "sess-2", userId: "someone-else" }))
    const app = Fastify()
    // Mirrors the deployment handler in index.ts, which turns ZodError into 400.
    app.setErrorHandler((err: unknown, _req, reply) =>
      reply.status(err instanceof ZodError ? 400 : 500).send({ error: err instanceof Error ? err.message : String(err) }))
    registerSessionRoutes(
      app, loadConfig({ COMMIT_AUTH_MODE: "dev" }), store,
      {} as SessionOrchestrator, {} as SkillsHub, (async () => null) as unknown as Authenticator,
    )
    t.after(() => app.close())

    const filed = await app.inject({
      method: "POST", url: "/api/sessions/sess-1/feedback", payload: { expectations: "  It should have fixed the test  " },
    })
    assert.equal(filed.statusCode, 201)
    assert.equal(filed.json().feedback.expectations, "It should have fixed the test")
    assert.equal(filed.json().feedback.surface, "web")
    assert.equal((await store.listSessionFeedback()).length, 1)

    // Someone else's session is invisible, matching every other session route.
    assert.equal((await app.inject({
      method: "POST", url: "/api/sessions/sess-2/feedback", payload: { expectations: "nope" },
    })).statusCode, 404)
    // Empty expectations are rejected before anything is stored.
    assert.equal((await app.inject({
      method: "POST", url: "/api/sessions/sess-1/feedback", payload: { expectations: "   " },
    })).statusCode, 400)
    assert.equal((await store.listSessionFeedback()).length, 1)
  })
})
