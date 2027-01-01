import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import Fastify from "fastify"
import { ZodError } from "zod"
import { SessionSchema } from "@moyai/shared"
import { signSessionToken, type AuthUser } from "../auth/auth.js"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import type { SkillsHub } from "../gateway/skills.js"
import { PostHogFeedback } from "../posthog-feedback.js"
import type { SessionOrchestrator } from "../runtime/lifecycle.js"
import { registerPostHogSettingsRoutes } from "./app-settings.js"
import { registerSessionRoutes } from "./sessions.js"

const projectKey = randomUUID()
const host = "https://eu.i.posthog.com"
const settingsPath = "/api/admin/settings/posthog"
const config = loadConfig({ MOYAI_AUTH_MODE: "local" })
const owner: AuthUser = {
  id: "session-owner", subject: "directory-owner", email: "owner@example.test",
  name: "Session Owner", role: "admin", teamId: "team-1",
}
const session = SessionSchema.parse({
  id: "sess-1", title: "Private session title", userId: owner.id, teamId: owner.teamId,
  harnessId: "claude-code", blueprintId: "portable-default", modelId: "model-1",
  lastActiveAt: "2026-12-16T00:00:00.000Z", createdAt: "2026-12-16T00:00:00.000Z", updatedAt: "2026-12-16T00:00:00.000Z",
})
const report = { expectations: "It should have fixed the test", userId: owner.id, surface: "web" } as const

function fixture(send?: typeof fetch) {
  const app = Fastify()
  const store = new MemoryStore()
  const postHog = new PostHogFeedback(config, store, send)
  app.setErrorHandler((err, _req, reply) => {
    const status = err instanceof ZodError ? 400 : (err as { statusCode?: number }).statusCode ?? 500
    return reply.status(status).send({ error: err instanceof Error ? err.message : String(err) })
  })
  registerPostHogSettingsRoutes(app, config, postHog)
  registerSessionRoutes(app, config, store, {} as SessionOrchestrator, {} as SkillsHub, async () => null, undefined, undefined, postHog)
  return { app, store, postHog }
}

const signed = (user: AuthUser) => ({ authorization: `Bearer ${signSessionToken(user, config.sessionSecret)}` })

test("only admins manage PostHog settings, and the saved key is encrypted and write-only", async t => {
  const { app, store, postHog } = fixture()
  t.after(() => app.close())
  const headers = signed(owner)
  const member = signed({ ...owner, role: "member" })
  const get = () => app.inject({ method: "GET", url: settingsPath, headers })
  const save = (payload: object) => app.inject({ method: "PUT", url: settingsPath, headers, payload })

  for (const method of ["GET", "PUT"] as const) {
    assert.equal((await app.inject({ method, url: settingsPath })).statusCode, 401)
    assert.equal((await app.inject({ method, url: settingsPath, headers: member })).statusCode, 403)
  }
  assert.deepEqual((await get()).json(), { enabled: false, host: "https://us.i.posthog.com", hasProjectKey: false })
  assert.equal((await save({ enabled: true, host })).statusCode, 400)
  assert.equal((await save({ enabled: false, host: "http://posthog.example.test" })).statusCode, 400)
  const view = { enabled: true, host, hasProjectKey: true }
  assert.deepEqual((await save({ enabled: true, host: host + "/", projectKey })).json(), view)
  const stored = await store.getSetting("posthog_feedback")
  assert.ok(stored)
  assert.equal(JSON.stringify(stored).includes(projectKey), false)
  assert.deepEqual((await get()).json(), view)
  assert.deepEqual(await postHog.view(), view)
  assert.deepEqual((await save({ enabled: false, host })).json(), { ...view, enabled: false })
  assert.deepEqual((await save({ enabled: false, host, projectKey: null })).json(), { ...view, enabled: false, hasProjectKey: false })
  assert.equal((await app.inject({ method: "GET", url: "/api/admin/feedback", headers })).statusCode, 404)
})

test("the web capture route sends only the submitted comment and context for an accessible session", async t => {
  const send = t.mock.fn<typeof fetch>(async () => new Response(null, { status: 200 }))
  const { app, store, postHog } = fixture(send)
  t.after(() => app.close())
  await store.createSession(session)
  await store.createSession({ ...session, id: "sess-2", userId: "someone-else" })
  await store.appendEvent(session.id, null, "user_message", { text: "Private transcript" })
  await postHog.save({ enabled: true, host, projectKey })
  const submit = (id: string, expectations: string) => app.inject({
    method: "POST", url: `/api/sessions/${id}/feedback`, headers: signed(owner), payload: { expectations },
  })
  assert.equal((await submit("sess-2", "nope")).statusCode, 404)
  assert.equal((await submit(session.id, " ")).statusCode, 400)
  assert.deepEqual((await submit(session.id, `  ${report.expectations}  `)).json(), { outcome: "sent" })
  assert.equal(send.mock.callCount(), 1)
  const [url, request] = send.mock.calls[0].arguments
  assert.equal(url, host + "/i/v0/e/")
  assert.equal(request?.method, "POST")
  assert.equal(request?.redirect, "error")
  assert.deepEqual(JSON.parse(String(request?.body)), {
    api_key: projectKey,
    event: "moyai_session_feedback",
    properties: {
      distinct_id: owner.id, $process_person_profile: false,
      expectations: report.expectations, surface: "web", session_id: session.id,
      team_id: session.teamId, harness_id: session.harnessId, model_id: session.modelId,
    },
  })
})

test("capture makes no request when disabled or when the key cannot be read", async t => {
  const send = t.mock.fn<typeof fetch>()
  const { app, store, postHog } = fixture(send)
  t.after(() => app.close())
  assert.equal(await postHog.capture(session, report), "disabled")
  await postHog.save({ enabled: false, host, projectKey })
  assert.equal(await postHog.capture(session, report), "disabled")
  await postHog.save({ enabled: true, host })
  const rekeyed = new PostHogFeedback({ sessionSecret: randomUUID() }, store, send)
  assert.equal(await rekeyed.capture(session, report), "disabled")
  assert.equal(send.mock.callCount(), 0)
})

test("capture returns a failure outcome on both network errors and PostHog rejections", async t => {
  const send = t.mock.fn<typeof fetch>(async () => new Response(null, { status: 503 }))
  send.mock.mockImplementationOnce(async () => { throw new Error("Network failure") })
  const { app, store, postHog } = fixture(send)
  t.after(() => app.close())
  await store.createSession(session)
  await postHog.save({ enabled: true, host, projectKey })
  for (const failure of ["network error", "PostHog rejection"]) {
    const response = await app.inject({
      method: "POST", url: "/api/sessions/sess-1/feedback", headers: signed(owner), payload: { expectations: report.expectations },
    })
    assert.equal(response.statusCode, 200, failure)
    assert.deepEqual(response.json(), { outcome: "failed" }, failure)
  }
  assert.equal(send.mock.callCount(), 2)
})
