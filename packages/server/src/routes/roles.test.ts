import assert from "node:assert/strict"
import { describe, it, type TestContext } from "node:test"
import { ALL_PERMISSIONS, BASELINE_PERMISSIONS } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { createServer } from "../index.js"

const config = loadConfig({
  MOYAI_CHECKPOINT_STORAGE: "local",
  MOYAI_AUTH_MODE: "accounts",
  MOYAI_PUBLIC_URL: "https://moyai.example.test",
  MOYAI_SESSION_SECRET: ["custom", "roles", "test", "session", "secret", "32", "chars"].join("-"),
  LITELLM_API_URL: "https://gateway.example.test",
  LITELLM_API_KEY: ["deployment", "gateway", "credential"].join("-"),
  MOYAI_TEMPORAL_ENABLED: "false",
})

const adminPassword = "correct horse battery"
const memberPassword = "member password 42"

async function moyai(t: TestContext) {
  const store = new MemoryStore()
  const server = await createServer({ config, store })
  t.after(() => server.close())
  const { app } = server
  const call = async (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, cookies: Record<string, string> = {}, payload?: object) =>
    app.inject({ method, url, cookies, ...(payload ? { payload } : {}) })
  const cookieFrom = (response: Awaited<ReturnType<typeof call>>, name: string) => {
    const cookie = response.cookies.find(c => c.name === name)
    assert.ok(cookie, `expected ${name} cookie`)
    return { [name]: cookie.value }
  }
  const signIn = async (email: string, password: string) =>
    cookieFrom(await call("POST", "/api/auth/password", {}, { email, password }), "__Host-moyai_account")
  const admin = cookieFrom(await call("POST", "/api/auth/setup", {}, { name: "Ada", email: "ada@example.test", password: adminPassword }), "__Host-moyai_account")
  const addUser = async (name: string, role = "member") => {
    const created = await call("POST", "/api/admin/users", admin,
      { name, email: `${name.toLowerCase()}@example.test`, role, teamId: "team-alpha", password: memberPassword })
    assert.equal(created.statusCode, 201, created.body)
    return created.json().user
  }
  return { call, cookieFrom, signIn, admin, addUser, store }
}

describe("roles and permissions", () => {
  it("shows every signed-in user the built-in roles and their permissions", async (t) => {
    const { call, signIn, addUser } = await moyai(t)
    await addUser("Grace")
    const member = await signIn("grace@example.test", memberPassword)

    const { roles } = (await call("GET", "/api/settings/roles", member)).json()
    assert.deepEqual(roles.map((role: { id: string }) => role.id), ["admin", "member"])
    assert.deepEqual(roles[0].permissions, ALL_PERMISSIONS)
    assert.deepEqual(roles[1].permissions, BASELINE_PERMISSIONS)
    assert.deepEqual(roles.map((role: { memberCount: number }) => role.memberCount), [1, 1])

    const me = (await call("GET", "/api/me", member)).json()
    assert.deepEqual(me.user.permissions, BASELINE_PERMISSIONS)
  })

  it("lets an admin create a custom role whose holders gain exactly the granted surfaces", async (t) => {
    const { call, signIn, admin, addUser } = await moyai(t)
    const grace = await addUser("Grace")

    const created = await call("POST", "/api/admin/roles", admin,
      { name: "Support", description: "Renames teams", permissions: ["teams.manage", "usage.view-all"] })
    assert.equal(created.statusCode, 201, created.body)
    const role = created.json().role
    assert.equal(role.id, "role-support")
    assert.ok(role.permissions.includes("teams.manage"))
    for (const baseline of BASELINE_PERMISSIONS) assert.ok(role.permissions.includes(baseline))

    assert.equal((await call("PATCH", `/api/admin/users/${grace.id}`, admin, { role: "role-support" })).statusCode, 200)
    const support = await signIn("grace@example.test", memberPassword)

    const me = (await call("GET", "/api/me", support)).json()
    assert.ok(me.user.permissions.includes("teams.manage"))
    assert.ok(!me.user.permissions.includes("users.manage"))

    // Granted surfaces open; everything else stays closed.
    assert.equal((await call("GET", "/api/admin/teams", support)).statusCode, 200)
    for (const [method, url] of [["GET", "/api/admin/users"], ["GET", "/api/admin/sso"],
      ["GET", "/api/admin/settings/harnesses"], ["GET", "/api/admin/workload-identity"],
      ["POST", "/api/admin/roles"]] as const) {
      assert.equal((await call(method, url, support)).statusCode, 403, url)
    }
  })

  it("opens gateway options, GitHub webhooks, and the team list to their delegated managers", async (t) => {
    const { call, signIn, admin, addUser } = await moyai(t)
    assert.equal((await call("POST", "/api/admin/roles", admin,
      { name: "Operator", description: "", permissions: ["gateway.manage", "github.manage", "harnesses.manage"] })).statusCode, 201)
    await addUser("Grace", "role-operator")
    const operator = await signIn("grace@example.test", memberPassword)

    assert.equal((await call("GET", "/api/admin/settings/gateway-options", operator)).statusCode, 200)
    assert.equal((await call("GET", "/api/admin/integrations/github/webhook", operator)).statusCode, 200)
    // Harness managers read teams to scope restrictions, but cannot edit them.
    assert.equal((await call("GET", "/api/admin/teams", operator)).statusCode, 200)
    assert.equal((await call("PUT", "/api/admin/teams/alias", operator, { teamId: "team-alpha", alias: "Alpha" })).statusCode, 403)
    assert.equal((await call("PUT", "/api/admin/teams/instructions", operator, { teamId: "team-alpha", text: "hi" })).statusCode, 403)

    await addUser("Hal")
    const member = await signIn("hal@example.test", memberPassword)
    for (const url of ["/api/admin/settings/gateway-options", "/api/admin/integrations/github/webhook", "/api/admin/teams"]) {
      assert.equal((await call("GET", url, member)).statusCode, 403, url)
    }
  })

  it("keeps user management from touching admins, roles, or anyone more privileged", async (t) => {
    const { call, signIn, admin, addUser } = await moyai(t)
    assert.equal((await call("POST", "/api/admin/roles", admin,
      { name: "IT", description: "", permissions: ["users.manage"] })).statusCode, 201)
    assert.equal((await call("POST", "/api/admin/roles", admin,
      { name: "Executive", description: "", permissions: ["sso.manage", "gateway.manage"] })).statusCode, 201)
    const grace = await addUser("Grace")
    const it_ = await addUser("Ines", "role-it")
    const executive = await addUser("Bob", "role-executive")
    const adminId = (await call("GET", "/api/admin/users", admin)).json()
      .users.find((user: { email: string }) => user.email === "ada@example.test").id
    const ines = await signIn("ines@example.test", memberPassword)

    // users.manage: can add and edit members and equal roles…
    assert.equal((await call("GET", "/api/admin/users", ines)).statusCode, 200)
    assert.equal((await call("POST", "/api/admin/users", ines,
      { name: "New", email: "new@example.test", role: "member", password: memberPassword })).statusCode, 201)
    assert.equal((await call("PATCH", `/api/admin/users/${grace.id}`, ines, { name: "Grace H" })).statusCode, 200)
    assert.equal((await call("PATCH", `/api/admin/users/${it_.id}`, ines, { name: "Ines Prime" })).statusCode, 200)
    // …but cannot change roles, create non-members, or touch an admin.
    assert.equal((await call("PATCH", `/api/admin/users/${grace.id}`, ines, { role: "role-it" })).statusCode, 403)
    assert.equal((await call("POST", "/api/admin/users", ines,
      { name: "Boss", email: "boss@example.test", role: "admin", password: memberPassword })).statusCode, 403)
    assert.equal((await call("PATCH", `/api/admin/users/${adminId}`, ines, { disabled: true })).statusCode, 403)
    assert.equal((await call("DELETE", `/api/admin/users/${adminId}`, ines)).statusCode, 403)
    // …and cannot capture an account whose role grants permissions Ines lacks.
    assert.equal((await call("PATCH", `/api/admin/users/${executive.id}`, ines, { password: "attacker chosen pw" })).statusCode, 403)
    assert.equal((await call("PATCH", `/api/admin/users/${executive.id}`, ines, { disabled: true })).statusCode, 403)
    assert.equal((await call("DELETE", `/api/admin/users/${executive.id}`, ines)).statusCode, 403)
  })

  it("stops role managers from escalating past the permissions they hold", async (t) => {
    const { call, signIn, admin, addUser } = await moyai(t)
    assert.equal((await call("POST", "/api/admin/roles", admin,
      { name: "Role manager", description: "", permissions: ["roles.manage", "users.manage"] })).statusCode, 201)
    assert.equal((await call("POST", "/api/admin/roles", admin,
      { name: "Executive", description: "Runs SSO", permissions: ["sso.manage"] })).statusCode, 201)
    const grace = await addUser("Grace")
    await addUser("Rita", "role-role-manager")
    const adminId = (await call("GET", "/api/admin/users", admin)).json()
      .users.find((user: { email: string }) => user.email === "ada@example.test").id
    const rita = await signIn("rita@example.test", memberPassword)

    // Can define roles within their own permissions and assign them.
    assert.equal((await call("POST", "/api/admin/roles", rita,
      { name: "Helper", description: "", permissions: ["users.manage"] })).statusCode, 201)
    assert.equal((await call("PATCH", `/api/admin/users/${grace.id}`, rita, { role: "role-helper" })).statusCode, 200)
    // Cannot grant what they do not hold — in a new role, an edit, or an assignment.
    assert.equal((await call("POST", "/api/admin/roles", rita,
      { name: "Shadow", description: "", permissions: ["sso.manage"] })).statusCode, 403)
    assert.equal((await call("PATCH", `/api/admin/users/${grace.id}`, rita, { role: "role-executive" })).statusCode, 403)
    // Cannot strip a permission they do not hold from someone else's role, but may
    // reword it while leaving those permissions alone.
    assert.equal((await call("PATCH", "/api/admin/roles/role-executive", rita,
      { name: "Executive", description: "Defanged", permissions: [] })).statusCode, 403)
    assert.equal((await call("PATCH", "/api/admin/roles/role-executive", rita,
      { name: "Executive", description: "Runs single sign-on", permissions: ["sso.manage"] })).statusCode, 200)
    // Cannot touch Admin or assign unknown roles.
    assert.equal((await call("PATCH", `/api/admin/users/${grace.id}`, rita, { role: "admin" })).statusCode, 403)
    assert.equal((await call("PATCH", `/api/admin/users/${adminId}`, rita, { role: "member" })).statusCode, 403)
    assert.equal((await call("PATCH", `/api/admin/users/${grace.id}`, rita, { role: "role-missing" })).statusCode, 400)
  })

  it("lets a pure role manager change roles but not users, per the split duties", async (t) => {
    const { call, signIn, admin, addUser } = await moyai(t)
    assert.equal((await call("POST", "/api/admin/roles", admin,
      { name: "Role desk", description: "", permissions: ["roles.manage"] })).statusCode, 201)
    const grace = await addUser("Grace")
    await addUser("Rita", "role-role-desk")
    const rita = await signIn("rita@example.test", memberPassword)

    assert.equal((await call("GET", "/api/admin/users", rita)).statusCode, 200)
    assert.equal((await call("PATCH", `/api/admin/users/${grace.id}`, rita, { role: "role-role-desk" })).statusCode, 200)
    assert.equal((await call("PATCH", `/api/admin/users/${grace.id}`, rita, { name: "Renamed" })).statusCode, 403)
    assert.equal((await call("POST", "/api/admin/users", rita,
      { name: "New", email: "new@example.test", role: "member", password: memberPassword })).statusCode, 403)
    assert.equal((await call("DELETE", `/api/admin/users/${grace.id}`, rita)).statusCode, 403)
  })

  it("protects built-in roles, assigned roles, and the last admin", async (t) => {
    const { call, admin, addUser } = await moyai(t)
    assert.equal((await call("POST", "/api/admin/roles", admin,
      { name: "Support", description: "", permissions: ["usage.view-all"] })).statusCode, 201)
    const grace = await addUser("Grace", "role-support")
    const adminId = (await call("GET", "/api/admin/users", admin)).json()
      .users.find((user: { email: string }) => user.email === "ada@example.test").id

    // Built-ins are immutable; duplicate names are rejected.
    assert.equal((await call("PATCH", "/api/admin/roles/admin", admin, { name: "Admin", description: "", permissions: [] })).statusCode, 404)
    assert.equal((await call("DELETE", "/api/admin/roles/member", admin)).statusCode, 404)
    assert.equal((await call("POST", "/api/admin/roles", admin, { name: "support", description: "", permissions: [] })).statusCode, 409)

    // A role in use cannot be removed; after moving its holder it can.
    assert.equal((await call("DELETE", "/api/admin/roles/role-support", admin)).statusCode, 409)
    // The last admin cannot step down onto a custom role.
    assert.equal((await call("PATCH", `/api/admin/users/${adminId}`, admin, { role: "role-support" })).statusCode, 409)
    assert.equal((await call("PATCH", `/api/admin/users/${grace.id}`, admin, { role: "member" })).statusCode, 200)
    assert.equal((await call("DELETE", "/api/admin/roles/role-support", admin)).statusCode, 200)
    const { roles } = (await call("GET", "/api/settings/roles", admin)).json()
    assert.deepEqual(roles.map((role: { id: string }) => role.id), ["admin", "member"])
  })

  it("updates a custom role in place and applies it to existing sessions", async (t) => {
    const { call, signIn, admin, addUser } = await moyai(t)
    assert.equal((await call("POST", "/api/admin/roles", admin,
      { name: "Ops", description: "", permissions: ["harnesses.manage"] })).statusCode, 201)
    await addUser("Grace", "role-ops")
    const grace = await signIn("grace@example.test", memberPassword)
    assert.equal((await call("GET", "/api/admin/settings/harnesses", grace)).statusCode, 200)
    assert.equal((await call("GET", "/api/admin/settings/session-defaults", grace)).statusCode, 403)

    const updated = await call("PATCH", "/api/admin/roles/role-ops", admin,
      { name: "Ops", description: "Session setup", permissions: ["harnesses.manage", "defaults.manage"] })
    assert.equal(updated.statusCode, 200, updated.body)
    assert.equal(updated.json().role.memberCount, 1)
    assert.equal((await call("GET", "/api/admin/settings/session-defaults", grace)).statusCode, 200)
  })

  it("blocks user managers from creating a password account for an existing SSO admin or higher-privilege user", async (t) => {
    const { call, signIn, admin, addUser, store } = await moyai(t)
    assert.equal((await call("POST", "/api/admin/roles", admin,
      { name: "IT", description: "", permissions: ["users.manage"] })).statusCode, 201)
    assert.equal((await call("POST", "/api/admin/roles", admin,
      { name: "Executive", description: "", permissions: ["sso.manage"] })).statusCode, 201)
    await addUser("Ines", "role-it")
    const ines = await signIn("ines@example.test", memberPassword)

    // Provision SSO-only users (passwordHash: null) directly in the directory.
    await store.ensureUser({
      id: "sso-admin-sub", email: "sso-admin@example.test", name: "SSO Admin", emailVerified: true,
      role: "admin", teamId: null, passwordHash: null, disabled: false, sessionEpoch: 0,
      grantIds: [], createdAt: new Date().toISOString(), lastSignInAt: null,
    })
    await store.ensureUser({
      id: "sso-exec-sub", email: "sso-exec@example.test", name: "SSO Exec", emailVerified: true,
      role: "role-executive", teamId: null, passwordHash: null, disabled: false, sessionEpoch: 0,
      grantIds: [], createdAt: new Date().toISOString(), lastSignInAt: null,
    })

    // User manager cannot create a password account matching an SSO Admin's email (even case-insensitively).
    assert.equal((await call("POST", "/api/admin/users", ines,
      { name: "Attacker", email: "SSO-ADMIN@example.test", role: "member", password: memberPassword })).statusCode, 403)
    // Nor an SSO user whose custom role grants permissions the caller lacks.
    assert.equal((await call("POST", "/api/admin/users", ines,
      { name: "Attacker", email: "sso-exec@example.test", role: "member", password: memberPassword })).statusCode, 403)
  })

  it("rechecks caller permissions inside the directory lock so queued role edits cannot restore revoked grants", async (t) => {
    const { call, signIn, admin, addUser, store } = await moyai(t)
    assert.equal((await call("POST", "/api/admin/roles", admin,
      { name: "Role manager", description: "", permissions: ["roles.manage", "gateway.manage"] })).statusCode, 201)
    assert.equal((await call("POST", "/api/admin/roles", admin,
      { name: "Target", description: "", permissions: [] })).statusCode, 201)
    await addUser("Rita", "role-role-manager")
    const rita = await signIn("rita@example.test", memberPassword)

    // Hold the directory lock while Rita's PATCH is authenticated (before the lock) and queued.
    let releaseLock!: () => void
    let lockHeld!: () => void
    const held = new Promise<void>(resolve => { lockHeld = resolve })
    const holding = store.withDirectoryLock(async tx => {
      lockHeld()
      await new Promise<void>(resolve => { releaseLock = resolve })
      // Before releasing the lock, revoke gateway.manage from Rita's role.
      const existing = await tx.getSetting("custom_roles")
      const roles = (existing?.value.roles as Array<{ id: string; permissions: string[] }>) ?? []
      await tx.putSetting("custom_roles", {
        roles: roles.map(r => r.id === "role-role-manager"
          ? { ...r, permissions: r.permissions.filter(p => p !== "gateway.manage") }
          : r),
      })
    })
    await held

    // Start Rita's PATCH while she still appeared to hold gateway.manage at auth time.
    const queuedPatch = call("PATCH", "/api/admin/roles/role-target", rita,
      { name: "Target", description: "", permissions: ["gateway.manage"] })
    // Yield so Fastify finishes auth and queues on withDirectoryLock.
    await new Promise(resolve => setTimeout(resolve, 25))
    releaseLock()
    await holding

    const res = await queuedPatch
    assert.equal(res.statusCode, 403, `Expected 403 after grant revocation, got ${res.statusCode}: ${res.body}`)
  })

  it("rejects queued mutations when the caller account is deleted before acquiring the directory lock", async (t) => {
    const { call, signIn, admin, addUser, store } = await moyai(t)
    assert.equal((await call("POST", "/api/admin/roles", admin,
      { name: "Role manager", description: "", permissions: ["roles.manage"] })).statusCode, 201)
    const ritaUser = await addUser("Rita", "role-role-manager")
    const rita = await signIn("rita@example.test", memberPassword)

    let releaseLock!: () => void
    let lockHeld!: () => void
    const held = new Promise<void>(resolve => { lockHeld = resolve })
    const holding = store.withDirectoryLock(async tx => {
      lockHeld()
      await new Promise<void>(resolve => { releaseLock = resolve })
      await tx.deleteUser(ritaUser.id)
    })
    await held

    const queuedCreate = call("POST", "/api/admin/roles", rita,
      { name: "Ghost", description: "", permissions: [] })
    await new Promise(resolve => setTimeout(resolve, 25))
    releaseLock()
    await holding

    const res = await queuedCreate
    assert.equal(res.statusCode, 403, `Expected 403 after account deletion, got ${res.statusCode}: ${res.body}`)
  })
})
