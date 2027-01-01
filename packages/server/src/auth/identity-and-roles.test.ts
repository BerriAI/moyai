import assert from "node:assert/strict"
import { createHmac, randomBytes } from "node:crypto"
import { describe, it } from "node:test"
import type { FastifyRequest } from "fastify"
import { ALL_PERMISSIONS, BASELINE_PERMISSIONS, GRANTABLE_PERMISSIONS } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import {
  actingUser, getRequestUser, injectAsUser, isUserScopedAuth, signSessionToken, usesDirectory, verifySessionToken, type AuthUser,
} from "./auth.js"
import {
  adminRoutePermissions, allowsAdminRoute, can, createCustomRole, CUSTOM_ROLES_KEY, readCustomRoles, resolveRolePermissions, roleExists,
} from "./roles.js"

// Characterization tests for issue #2114: they pin how a request is tied to a
// person and what a role opens, so moving this code cannot widen either.

const alice: AuthUser = { id: "alice", email: "alice@example.test", name: "Alice", role: "member", teamId: "team-1" }
const secret = () => randomBytes(32).toString("base64url")

describe("signed session tokens", () => {
  it("round-trips the signed-in person and refuses a token that was altered, re-signed or malformed", () => {
    const key = secret()
    const token = signSessionToken(alice, key)
    assert.deepEqual(verifySessionToken(token, key), alice)

    const [payload, signature] = token.split(".") as [string, string]
    const admin = Buffer.from(JSON.stringify({ ...alice, role: "admin" })).toString("base64url")
    const refused = [
      signSessionToken(alice, secret()),
      `${admin}.${signature}`,
      `${payload}.${signature.slice(0, -1)}`,
      `${payload}.${signature}x`,
      `${payload}.`,
      `.${signature}`,
      payload,
      "",
      "not-a-token",
    ]
    for (const candidate of refused) assert.equal(verifySessionToken(candidate, key), null, JSON.stringify(candidate))
  })

  it("refuses a correctly signed payload that is not a JSON identity", () => {
    const key = secret()
    const sign = (payload: string) => `${payload}.${createHmac("sha256", key).update(payload).digest("base64url")}`
    // The helper signs the way real tokens are signed, so the signature check passes and the payload is what is refused.
    const real = Buffer.from(JSON.stringify(alice)).toString("base64url")
    assert.equal(sign(real), signSessionToken(alice, key))
    assert.deepEqual(verifySessionToken(sign(real), key), alice)
    for (const text of ["not json", "{\"id\":"]) {
      assert.equal(verifySessionToken(sign(Buffer.from(text).toString("base64url")), key), null, text)
    }
  })
})

describe("the person behind a request", () => {
  /** Reads the identity off a request as the server's handlers do: parsed headers and cookies, no network. */
  function app(env: Record<string, string>) {
    const config = loadConfig({ MOYAI_SESSION_SECRET: secret(), ...env })
    const who = async (headers: Record<string, string> = {}, cookies: Record<string, string> = {}) => {
      const request = { headers, cookies } as unknown as FastifyRequest
      return { user: getRequestUser(request, config), acting: actingUser(request) }
    }
    return { config, who }
  }

  it("takes a signed cookie or bearer token in development, and falls back to the development admin only there", async () => {
    const { config, who } = app({ MOYAI_AUTH_MODE: "dev" })
    const token = signSessionToken(alice, config.sessionSecret)
    assert.deepEqual((await who({ authorization: `Bearer ${token}` })).user, alice)
    assert.deepEqual((await who({}, { moyai_session: token })).user, alice)
    const fallback = { id: "user-dev", email: "dev@moyai.local", name: "Moyai Developer", role: "admin", teamId: "team-default" }
    assert.deepEqual((await who()).user, fallback)
    // A bad token is not an identity: the request is the development user, never the person it names.
    const forged = signSessionToken({ ...alice, role: "admin" }, secret())
    assert.deepEqual((await who({ authorization: `Bearer ${forged}` })).user, fallback)
  })

  it("has no development fallback in local mode: an unsigned or forged request is nobody", async () => {
    const { config, who } = app({ MOYAI_AUTH_MODE: "local" })
    assert.equal(usesDirectory(config), false)
    assert.equal((await who()).user, null)
    assert.equal((await who({ authorization: `Bearer ${signSessionToken(alice, secret())}` })).user, null)
    assert.deepEqual((await who({ authorization: `Bearer ${signSessionToken(alice, config.sessionSecret)}` })).user, alice)
  })

  for (const mode of ["proxy", "litellm", "accounts"]) {
    it(`accepts no cookie, bearer token or development fallback as an identity in ${mode} mode`, async () => {
      const { config, who } = app({
        MOYAI_AUTH_MODE: mode, MOYAI_AUTH_PROXY_SECRET: secret(), MOYAI_PUBLIC_URL: "https://moyai.example.test",
        ...(mode === "litellm" && { LITELLM_API_URL: "https://gateway.example.test" }),
      })
      assert.equal(usesDirectory(config), true)
      assert.equal(isUserScopedAuth(config), mode !== "proxy")
      const token = signSessionToken({ ...alice, role: "admin" }, config.sessionSecret)
      assert.equal((await who()).user, null)
      assert.equal((await who({ authorization: `Bearer ${token}` })).user, null)
      assert.equal((await who({}, { moyai_session: token })).user, null)
      assert.equal((await who({}, { "__Host-moyai_session": token })).user, null)
    })
  }

  it("lets an in-process call act as a person only for that call, and never from a guessed header", async () => {
    const { who } = app({ MOYAI_AUTH_MODE: "accounts" })
    let used: Record<string, string> = {}
    const during = await injectAsUser(alice, async headers => {
      used = headers
      return who(headers)
    })
    assert.deepEqual(during, { user: alice, acting: alice })
    assert.deepEqual(Object.keys(used), ["x-moyai-acting-user"])
    // The token dies with the call, even when the call fails.
    assert.deepEqual(await who(used), { user: null, acting: null })
    let failed: Record<string, string> = {}
    await assert.rejects(injectAsUser(alice, async headers => {
      failed = headers
      throw new Error("the request failed")
    }), /the request failed/)
    assert.deepEqual(await who(failed), { user: null, acting: null })
    for (const guess of ["alice", "user-dev", "", randomBytes(32).toString("hex")]) {
      assert.deepEqual(await who({ "x-moyai-acting-user": guess }), { user: null, acting: null }, guess)
    }
  })

  it("gives each in-process call its own token, so one caller's call cannot act as another's person", async () => {
    const { who } = app({ MOYAI_AUTH_MODE: "accounts" })
    const bob: AuthUser = { ...alice, id: "bob", email: "bob@example.test", name: "Bob" }
    const tokens: string[] = []
    const [first, second] = await Promise.all([alice, bob].map(user => injectAsUser(user, async headers => {
      tokens.push(headers["x-moyai-acting-user"]!)
      return who(headers)
    })))
    assert.equal(first!.user?.id, "alice")
    assert.equal(second!.user?.id, "bob")
    assert.equal(new Set(tokens).size, 2)
  })
})

describe("roles and the admin route gate", () => {
  const member = { role: "member" }
  const admin = { role: "admin" }

  it("gives an admin every permission and a member only the baseline", () => {
    for (const permission of ALL_PERMISSIONS) {
      assert.equal(can(admin, permission), true, permission)
      assert.equal(can(member, permission), BASELINE_PERMISSIONS.includes(permission), permission)
    }
    assert.ok(GRANTABLE_PERMISSIONS.length > 0)
  })

  it("fails closed to the baseline for a role it cannot resolve, and trusts resolved permissions over the role name", () => {
    for (const permission of GRANTABLE_PERMISSIONS) {
      assert.equal(can({ role: "role-deleted" }, permission), false, permission)
      assert.equal(can({ role: "Admin" }, permission), false, permission)
      // A directory identity carries its resolved permissions: the role name alone opens nothing.
      assert.equal(can({ role: "admin", permissions: [...BASELINE_PERMISSIONS] }, permission), false, permission)
    }
    assert.equal(can({ role: "role-custom", permissions: ["users.manage"] }, "users.manage"), true)
    assert.equal(can({ role: "role-custom", permissions: ["users.manage"] }, "roles.manage"), false)
  })

  it("opens each admin route only to holders of one of its permissions", () => {
    const routes: [string, string[]][] = [
      ["/api/admin/users", ["users.manage", "roles.manage"]],
      ["/api/admin/roles", ["roles.manage"]],
      ["/api/admin/teams", ["teams.manage", "harnesses.manage"]],
      ["/api/admin/sso", ["sso.manage"]],
      ["/api/admin/settings/harnesses", ["harnesses.manage"]],
      ["/api/admin/settings/harness-permissions", ["harnesses.manage"]],
      ["/api/admin/settings/session-defaults", ["defaults.manage"]],
      ["/api/admin/integrations/gateway", ["gateway.manage"]],
      ["/api/admin/settings/gateway-options", ["gateway.manage"]],
      ["/api/admin/settings/a2a-gateway", ["gateway.manage"]],
      ["/api/admin/settings/speech", ["gateway.manage"]],
      ["/api/admin/integrations/slack", ["slack.manage"]],
      ["/api/admin/integrations/github", ["github.manage"]],
      ["/api/admin/workload-identity", ["cloud.manage"]],
    ]
    for (const [route, permissions] of routes) {
      assert.deepEqual(adminRoutePermissions(route), permissions, route)
      assert.deepEqual(adminRoutePermissions(`${route}/:id`), permissions, route)
      assert.equal(allowsAdminRoute(member, route), false, `a member on ${route}`)
      assert.equal(allowsAdminRoute(admin, route), true, `an admin on ${route}`)
      for (const permission of GRANTABLE_PERMISSIONS) {
        const holder = { role: "role-custom", permissions: [...BASELINE_PERMISSIONS, permission] }
        assert.equal(allowsAdminRoute(holder, route), permissions.includes(permission), `${permission} on ${route}`)
      }
    }
  })

  it("keeps an unmapped admin route to the Admin role itself, whatever permissions the caller holds", () => {
    const everything = { role: "role-custom", permissions: [...ALL_PERMISSIONS] }
    for (const route of ["/api/admin/anything-new", "/api/admin", "/api/admin/usersx", "/api/admin/settings", undefined]) {
      assert.equal(adminRoutePermissions(route), null, String(route))
      assert.equal(allowsAdminRoute(everything, route), false, String(route))
      assert.equal(allowsAdminRoute(member, route), false, String(route))
      assert.equal(allowsAdminRoute(admin, route), true, String(route))
    }
  })

  it("resolves a stored role to the baseline plus its known permissions, and a missing role to the baseline only", async () => {
    const store = new MemoryStore()
    assert.deepEqual(await resolveRolePermissions(store, "admin"), [...ALL_PERMISSIONS])
    assert.deepEqual(await resolveRolePermissions(store, "member"), [...BASELINE_PERMISSIONS])
    const role = await createCustomRole(store, { name: "User managers", description: "", permissions: ["users.manage"] })
    const granted = await resolveRolePermissions(store, role.id)
    assert.deepEqual([...granted].sort(), [...BASELINE_PERMISSIONS, "users.manage"].sort())
    assert.equal(await roleExists(store, role.id), true)

    assert.deepEqual(await resolveRolePermissions(store, "role-never-made"), [...BASELINE_PERMISSIONS])
    assert.equal(await roleExists(store, "role-never-made"), false)
    assert.equal(await roleExists(store, "admin"), true)
    assert.equal(await roleExists(store, "member"), true)
  })

  it("never lets stored role data redefine a built-in role or grant a permission that does not exist", async () => {
    const store = new MemoryStore()
    await store.putSetting(CUSTOM_ROLES_KEY, { roles: [
      { id: "member", name: "Member", description: "", permissions: [...ALL_PERMISSIONS] },
      { id: "admin", name: "Admin", description: "", permissions: [] },
      { id: "role-odd", name: "Odd", description: "", permissions: ["everything.manage", "roles.manage"] },
      { name: "No id", permissions: [...ALL_PERMISSIONS] },
      "not a role",
    ] })
    const roles = await readCustomRoles(store)
    assert.deepEqual([...roles.keys()], ["role-odd"])
    assert.deepEqual([...roles.get("role-odd")!.permissions].sort(), [...BASELINE_PERMISSIONS, "roles.manage"].sort())
    assert.deepEqual(await resolveRolePermissions(store, "member"), [...BASELINE_PERMISSIONS])
    assert.deepEqual(await resolveRolePermissions(store, "admin"), [...ALL_PERMISSIONS])

    await store.putSetting(CUSTOM_ROLES_KEY, { roles: "corrupt" })
    assert.equal((await readCustomRoles(store)).size, 0)
    assert.deepEqual(await resolveRolePermissions(store, "role-odd"), [...BASELINE_PERMISSIONS])
  })
})
