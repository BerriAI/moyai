import assert from "node:assert/strict"
import { describe, it, type TestContext } from "node:test"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { createServer } from "../index.js"
import { WarmEndpointPoolProvider } from "../runtime/opensandbox.js"

const config = loadConfig({
  MOYAI_CHECKPOINT_STORAGE: "local",
  MOYAI_AUTH_MODE: "accounts",
  MOYAI_PUBLIC_URL: "https://moyai.example.test",
  MOYAI_SESSION_SECRET: ["governance", "test", "session", "secret", "32", "chars"].join("-"),
  LITELLM_API_URL: "https://gateway.example.test",
  LITELLM_API_KEY: ["deployment", "gateway", "credential"].join("-"),
  MOYAI_TEMPORAL_ENABLED: "false",
})

const adminPassword = "correct horse battery"
const memberPassword = "member password 42"

async function moyai(t: TestContext) {
  const store = new MemoryStore()
  const server = await createServer({ config, store, sandboxes: new WarmEndpointPoolProvider([]) })
  t.after(() => server.close())
  const { app } = server
  const call = async (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, cookies: Record<string, string> = {}, payload?: object) =>
    app.inject({ method, url, cookies, ...(payload ? { payload } : {}) })
  const cookieFrom = (response: Awaited<ReturnType<typeof call>>, name: string) => {
    const cookie = response.cookies.find(c => c.name === name)
    assert.ok(cookie, `expected ${name} cookie`)
    return { [name]: cookie.value }
  }
  const admin = cookieFrom(await call("POST", "/api/auth/setup", {}, { name: "Ada", email: "ada@example.test", password: adminPassword }), "__Host-moyai_account")
  await call("POST", "/api/admin/users", admin, { name: "Grace", email: "grace@example.test", role: "member", teamId: "team-alpha", password: memberPassword })
  const member = cookieFrom(await call("POST", "/api/auth/password", {}, { email: "grace@example.test", password: memberPassword }), "__Host-moyai_account")
  return { call, admin, member, store }
}

describe("governance routes", () => {
  it("lets only admins write policies and keeps one harness enabled", async (t) => {
    const { call, admin, member } = await moyai(t)

    assert.equal((await call("GET", "/api/admin/governance", member)).statusCode, 403)
    assert.equal((await call("PUT", "/api/admin/governance/policies", member,
      { scopeType: "team", scopeId: "team-alpha", kind: "harness", disabledSubjectIds: ["codex"] })).statusCode, 403)

    const initial = (await call("GET", "/api/admin/governance", admin)).json()
    assert.deepEqual(initial.policies, [])
    assert.ok(initial.subjects.harness.some((subject: { id: string }) => subject.id === "claude-code"))
    assert.ok(initial.subjects.sandbox_image.some((subject: { id: string }) => subject.id === "portable-default"))

    const everyHarness = initial.subjects.harness.map((subject: { id: string }) => subject.id)
    const rejected = await call("PUT", "/api/admin/governance/policies", admin,
      { scopeType: "org", kind: "harness", disabledSubjectIds: everyHarness })
    assert.equal(rejected.statusCode, 400)
    assert.equal((await call("PUT", "/api/admin/governance/policies", admin,
      { scopeType: "team", kind: "harness", disabledSubjectIds: ["codex"] })).statusCode, 400)

    const saved = await call("PUT", "/api/admin/governance/policies", admin,
      { scopeType: "team", scopeId: "team-alpha", kind: "harness", disabledSubjectIds: ["codex", "unknown-harness", "codex"] })
    assert.equal(saved.statusCode, 200)
    assert.deepEqual(saved.json().policies,
      [{ scopeType: "team", scopeId: "team-alpha", kind: "harness", subjectId: "codex", allowed: false }])

    // A slice that is fine alone still cannot disable the last harness an org policy left open.
    const [first, ...rest] = everyHarness
    assert.equal((await call("PUT", "/api/admin/governance/policies", admin,
      { scopeType: "org", kind: "harness", disabledSubjectIds: [first] })).statusCode, 200)
    const combined = await call("PUT", "/api/admin/governance/policies", admin,
      { scopeType: "team", scopeId: "team-alpha", kind: "harness", disabledSubjectIds: rest })
    assert.equal(combined.statusCode, 400)
    assert.match(combined.json().error, /At least one harness must stay enabled/)
  })

  it("resolves availability for the member's team and enforces policy at session create", async (t) => {
    const { call, admin, member, store } = await moyai(t)
    await call("PUT", "/api/admin/governance/policies", admin,
      { scopeType: "team", scopeId: "team-alpha", kind: "harness", disabledSubjectIds: ["codex"] })

    const availability = (await call("GET", "/api/governance/availability", member)).json().availability
    assert.deepEqual(availability.find((row: { id: string }) => row.id === "codex"),
      { kind: "harness", id: "codex", name: "Codex", allowed: false, lockedBy: "team" })
    assert.ok(availability.find((row: { id: string }) => row.id === "claude-code").allowed)
    // The admin has no team, so nothing is locked for them.
    assert.ok((await call("GET", "/api/governance/availability", admin)).json()
      .availability.every((row: { allowed: boolean }) => row.allowed))

    const blocked = await call("POST", "/api/sessions", member, { title: "Blocked", harnessId: "codex", modelId: "gpt-5" })
    assert.equal(blocked.statusCode, 400)
    assert.match(blocked.json().error, /Codex harness is disabled by your team's policy/)
    const allowed = await call("POST", "/api/sessions", member, { title: "Allowed", harnessId: "claude-code", modelId: "claude" })
    assert.equal(allowed.statusCode, 201)
    t.after(() => store.deleteSession(allowed.json().session.id))

    // A project policy locks sessions created in that project without touching the rest of the team.
    const project = (await call("POST", "/api/session-folders", member, { name: "Software Factory", teamId: "team-alpha" })).json().folder
    assert.equal(project.teamId, "team-alpha")
    await call("PUT", "/api/admin/governance/policies", admin,
      { scopeType: "project", scopeId: project.id, kind: "sandbox_image", disabledSubjectIds: ["portable-default"] })
    const scoped = (await call("GET", `/api/governance/availability?projectId=${project.id}`, member)).json().availability
    assert.equal(scoped.find((row: { id: string }) => row.id === "portable-default").lockedBy, "project")
    const inProject = await call("POST", "/api/sessions", member, { title: "In project", harnessId: "claude-code", modelId: "claude", folderId: project.id })
    assert.equal(inProject.statusCode, 400)
    assert.match(inProject.json().error, /sandbox image is disabled by this project's policy/)
    const elsewhere = await call("POST", "/api/sessions", member, { title: "Outside", harnessId: "claude-code", modelId: "claude" })
    assert.equal(elsewhere.statusCode, 201)
    t.after(() => store.deleteSession(elsewhere.json().session.id))
  })

  it("enforces the project's team for callers outside it and falls back from a team-disabled default harness", async (t) => {
    const { call, admin, member, store } = await moyai(t)

    // The admin has no team, yet a project attached to team-beta carries that team's locks.
    const project = (await call("POST", "/api/session-folders", admin, { name: "Factory", teamId: "team-beta" })).json().folder
    await call("PUT", "/api/admin/governance/policies", admin,
      { scopeType: "team", scopeId: "team-beta", kind: "harness", disabledSubjectIds: ["codex"] })
    const scoped = (await call("GET", `/api/governance/availability?projectId=${project.id}`, admin)).json().availability
    assert.equal(scoped.find((row: { id: string }) => row.id === "codex").lockedBy, "team")
    const blocked = await call("POST", "/api/sessions", admin, { title: "Blocked", harnessId: "codex", modelId: "gpt-5", folderId: project.id })
    assert.equal(blocked.statusCode, 400)
    assert.match(blocked.json().error, /disabled by your team's policy/)

    // A defaulted create falls back to a harness the member's team allows instead of failing.
    await call("PUT", "/api/admin/governance/policies", admin,
      { scopeType: "team", scopeId: "team-alpha", kind: "harness", disabledSubjectIds: ["claude-code"] })
    const defaulted = await call("POST", "/api/sessions", member, { title: "Defaulted" })
    assert.equal(defaulted.statusCode, 201)
    assert.notEqual(defaulted.json().session.harnessId, "claude-code")
    t.after(() => store.deleteSession(defaulted.json().session.id))
  })

  it("lets only admins detach a project from its team", async (t) => {
    const { call, admin, member } = await moyai(t)
    const project = (await call("POST", "/api/session-folders", member, { name: "Governed", teamId: "team-alpha" })).json().folder

    const detached = await call("PATCH", `/api/session-folders/${project.id}`, member, { name: "Governed", teamId: null })
    assert.equal(detached.statusCode, 403)
    assert.match(detached.json().error, /Only an admin can detach/)
    // A rename without touching the team still works for the member.
    assert.equal((await call("PATCH", `/api/session-folders/${project.id}`, member, { name: "Still governed" })).statusCode, 200)

    const adminProject = (await call("POST", "/api/session-folders", admin, { name: "Admin owned", teamId: "team-beta" })).json().folder
    const adminDetach = await call("PATCH", `/api/session-folders/${adminProject.id}`, admin, { name: "Admin owned", teamId: null })
    assert.equal(adminDetach.statusCode, 200)
    assert.equal(adminDetach.json().folder.teamId, null)
  })

  it("keeps name-only project creation working and guards team attachment", async (t) => {
    const { call, admin, member } = await moyai(t)
    const plain = await call("POST", "/api/session-folders", member, { name: "Just a name" })
    assert.equal(plain.statusCode, 200)
    assert.equal(plain.json().folder.teamId, null)

    assert.equal((await call("POST", "/api/session-folders", member, { name: "Foreign", teamId: "team-beta" })).statusCode, 403)
    const adminOwned = await call("POST", "/api/session-folders", admin, { name: "Any team", teamId: "team-beta" })
    assert.equal(adminOwned.statusCode, 200)
    assert.equal(adminOwned.json().folder.teamId, "team-beta")

    const projects = (await call("GET", "/api/admin/governance", admin)).json().projects
    assert.deepEqual(projects.map((project: { name: string; teamId: string }) => [project.name, project.teamId]),
      [["Any team", "team-beta"]])

    // A rename keeps the team attachment.
    const renamed = await call("PATCH", `/api/session-folders/${adminOwned.json().folder.id}`, admin, { name: "Renamed team project" })
    assert.equal(renamed.json().folder.teamId, "team-beta")
  })
})
