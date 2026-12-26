import type { FastifyInstance, FastifyRequest } from "fastify"
import { z } from "zod"
import type { AppConfig } from "../config.js"
import { getRequestUser, type AuthUser } from "../auth/auth.js"
import { directoryId, findDirectoryUser, type Accounts, type UserChange } from "../auth/accounts.js"
import { EntraFinishInput, EntraSetup } from "../auth/entra-setup.js"
import {
  allowsAdminRoute, can, createCustomRole, deleteCustomRole, readCustomRoles,
  resolveRolePermissions, RoleError, RoleInput, roleExists, roleViews, updateCustomRole,
} from "../auth/roles.js"
import { SsoInput, type SsoConfiguration } from "../auth/sso.js"
import { GatewayInput, type GatewaySettings } from "../gateway/settings.js"
import type { AccountLogin } from "../auth/account-login.js"
import { DisplayName, Email, Password } from "./auth.js"
import type { Store } from "../db/store.js"
import { readOrganizationInstructions, readTeamInstructions, ResponsePreferenceText, writeOrganizationInstructions, writeTeamInstructions } from "../response-preferences.js"
import { deploymentSessionDefaults, readSessionDefaults, SESSION_DEFAULTS_KEY, SessionDefaultsInput } from "../session-defaults.js"
import {
  DISABLED_HARNESSES_KEY, DisabledHarnessesInput, HARNESS_PERMISSIONS_KEY, HARNESS_SETTINGS_KEY, HarnessPermissionsInput,
  HarnessRoleScope, HarnessSettingsInput, readHarnessConfigs, readHarnessSettings, readYoloAllowed, sameHarnessRole,
} from "../harness-policy.js"
import { BASELINE_PERMISSIONS, DEFAULT_HARNESSES, type Permission } from "@moyai/shared"
import { readTeamAliases, TeamAliasInput, writeTeamAlias } from "../team-aliases.js"
import { readTelemetryEnabled, writeTelemetryEnabled } from "../telemetry/index.js"

const Role = z.string().trim().min(1).max(100)
const TeamId = z.string().trim().max(255).transform(value => value || null).nullable()
const NewUser = z.object({ email: Email, name: DisplayName, role: Role, teamId: TeamId.default(null), password: Password })
const UserChangeInput = z.object({
  name: DisplayName.optional(),
  role: Role.optional(),
  teamId: TeamId.optional(),
  disabled: z.boolean().optional(),
  password: Password.optional(),
}).strict()
const Profile = z.object({ name: DisplayName })
const PasswordChange = z.object({ currentPassword: z.string().max(256), password: Password })
const TelemetryInput = z.object({ enabled: z.boolean() }).strict()
const HarnessScopeQuery = z.object({}).strict().transform(() => null).or(HarnessRoleScope)

export function registerSessionDefaultsRoutes(
  app: FastifyInstance,
  config: AppConfig,
  store: Store,
): void {
  app.register(async routes => {
    routes.addHook("onRequest", async (request, reply) => {
      const user = getRequestUser(request, config)
      if (!user) return reply.code(401).send({ error: "Not authenticated" })
      const url = request.routeOptions.url
      if (url?.startsWith("/api/admin/") && !allowsAdminRoute(user, url)) {
        return reply.code(403).send({ error: "Your role does not include this permission." })
      }
    })

    const defaultsPath = "/api/admin/settings/session-defaults"
    const defaultsView = async () => ({ ...await readSessionDefaults(store), fallback: deploymentSessionDefaults(config) })
    routes.get(defaultsPath, defaultsView)
    routes.put(defaultsPath, async request => {
      const input = SessionDefaultsInput.parse(request.body)
      return store.withDirectoryLock(async tx => {
        const previous = await readSessionDefaults(tx)
        const harnessId = input.harnessId === undefined ? previous.harnessId : input.harnessId || null
        const modelId = input.modelId === undefined ? previous.modelId : input.modelId || null
        await tx.putSetting(SESSION_DEFAULTS_KEY, harnessId || modelId ? { harnessId, modelId } : null)
        return { harnessId, modelId, fallback: deploymentSessionDefaults(config) }
      })
    })

    const instructionsPath = "/api/admin/settings/organization-instructions"
    const InstructionsInput = z.object({ text: ResponsePreferenceText.nullable() }).strict()
    routes.get(instructionsPath, async () => ({ text: await readOrganizationInstructions(store) }))
    routes.put(instructionsPath, async request => ({
      text: await writeOrganizationInstructions(store, InstructionsInput.parse(request.body).text),
    }))
  })
}

const TeamInstructionsInput = z.object({ teamId: z.string().min(1).max(255), text: ResponsePreferenceText.nullable() }).strict()

export function registerSettingsRoutes(
  app: FastifyInstance, config: AppConfig, accounts: Accounts, store: Store, sso?: SsoConfiguration,
  gateway?: GatewaySettings, gatewayLogin?: Pick<AccountLogin, "exchange">,
  /** Whether this server runs the daily heartbeat (it needs the server's own Postgres pool). */
  telemetryAvailable = false,
): void {
  app.register(async routes => {
    routes.addHook("onRequest", async (request, reply) => {
      const user = getRequestUser(request, config)
      if (!user) return reply.code(401).send({ error: "Not authenticated" })
      const url = request.routeOptions.url
      if (url?.startsWith("/api/admin/") && !allowsAdminRoute(user, url)) {
        return reply.code(403).send({ error: "Your role does not include this permission." })
      }
    })

    const caller = (request: FastifyRequest) => getRequestUser(request, config)!

    /**
     * Reloads the caller inside the directory lock so queued mutations cannot act on
     * permissions that were revoked while waiting for the lock.
     */
    const resolveCallerInLock = async (tx: Store, requestUser: AuthUser): Promise<AuthUser> => {
      const row = await findDirectoryUser(tx, directoryId(requestUser))
      if (!row) throw new RoleError("Your Moyai account is no longer active.", 403)
      if (row.disabled) throw new RoleError("Your Moyai account is disabled. Ask an admin to restore access.", 403)
      return { ...requestUser, role: row.role, permissions: await resolveRolePermissions(tx, row.role) }
    }

    /** A change may only touch permissions its author holds, so roles never escalate anyone. */
    const requireGrantable = (user: AuthUser, permissions: Iterable<Permission>) => {
      const missing = [...permissions].filter(permission => !can(user, permission))
      if (missing.length) throw new RoleError("A role can only grant permissions you hold yourself.", 403)
    }

    /**
     * Whether `user` may assign `role` or manage someone who holds it: Admin is
     * reserved to admins, and any other role must grant nothing the caller lacks —
     * otherwise `users.manage` could capture (or hand out) a more privileged account.
     */
    const requireRoleAuthority = async (tx: Store, user: AuthUser, role: string, action: "assign" | "manage") => {
      if (role === "admin") {
        if (user.role !== "admin") throw new RoleError("Only an admin can manage the Admin role.", 403)
        return
      }
      if (action === "assign" && !(await roleExists(tx, role))) {
        throw new RoleError("This role does not exist.", 400)
      }
      requireGrantable(user, await resolveRolePermissions(tx, role))
    }


    const telemetryPath = "/api/admin/settings/telemetry"
    routes.get(telemetryPath, async () => ({ enabled: await readTelemetryEnabled(store), available: telemetryAvailable }))
    routes.put(telemetryPath, async request => {
      const { enabled } = TelemetryInput.parse(request.body)
      await writeTelemetryEnabled(store, enabled)
      return { enabled, available: telemetryAvailable }
    })

    const harnessesPath = "/api/admin/settings/harnesses"
    const harnessesView = (
      global: ReadonlySet<string>,
      configs: Record<string, Record<string, unknown>>,
      roleDisabled?: ReadonlySet<string>,
    ) => ({
      harnesses: DEFAULT_HARNESSES.map(({ id, name, description, settingsFile }) => ({
        id, name, description, disabled: global.has(id) || roleDisabled?.has(id) === true,
        ...(roleDisabled && { inherited: global.has(id) }),
        settings: configs[id] ?? null, settingsFile: settingsFile ?? null,
      })),
      disabledHarnessIds: DEFAULT_HARNESSES.filter(({ id }) => (roleDisabled ?? global).has(id)).map(({ id }) => id),
    })
    routes.get(harnessesPath, async request => {
      const scope = HarnessScopeQuery.parse(request.query)
      const [{ global, roleRules }, configs] = await Promise.all([readHarnessSettings(store), readHarnessConfigs(store)])
      return harnessesView(global, configs, scope
        ? new Set(roleRules.filter(rule => sameHarnessRole(rule, scope)).flatMap(rule => rule.disabledHarnessIds))
        : undefined)
    })
    routes.put(harnessesPath, async (request, reply) => {
      const scope = HarnessScopeQuery.parse(request.query)
      const input = DisabledHarnessesInput.parse(request.body)
      const disabled = new Set(input.disabledHarnessIds)
      const saved = await store.withDirectoryLock(async tx => {
        const current = await readHarnessSettings(tx)
        const global = scope ? current.global : disabled
        const roleRules = scope ? current.roleRules.filter(rule => !sameHarnessRole(rule, scope)) : current.roleRules
        if (scope && disabled.size) roleRules.push({ ...scope, disabledHarnessIds: [...disabled] })
        if (global.size >= DEFAULT_HARNESSES.length || roleRules.some(rule =>
          new Set([...global, ...rule.disabledHarnessIds]).size >= DEFAULT_HARNESSES.length
        )) return null
        await tx.putSetting(DISABLED_HARNESSES_KEY, global.size || roleRules.length
          ? { disabledHarnessIds: [...global], ...(roleRules.length && { roleRules }) }
          : null)
        return harnessesView(global, await readHarnessConfigs(tx), scope ? disabled : undefined)
      })
      if (!saved) {
        return reply.code(400).send({ error: "At least one harness must stay enabled. Check the global and team role settings." })
      }
      return saved
    })
    routes.put(`${harnessesPath}/:harnessId/settings`, async (request, reply) => {
      const { harnessId } = request.params as { harnessId: string }
      const harness = DEFAULT_HARNESSES.find(entry => entry.id === harnessId)
      if (!harness) {
        return reply.code(404).send({ error: `Unknown harness '${harnessId}'` })
      }
      const input = HarnessSettingsInput.parse(request.body)
      // Clearing a document is always allowed, so a harness that stops
      // supporting settings cannot strand a stale document.
      if (input.settings && Object.keys(input.settings).length > 0 && !harness.settingsFile) {
        return reply.code(400).send({ error: `The ${harness.name} harness does not apply settings yet.` })
      }
      const documents = await store.withDirectoryLock(async tx => {
        const current = Object.fromEntries(Object.entries(await readHarnessConfigs(tx))
          .map(([id, settings]) => [id, { settings }]))
        if (input.settings && Object.keys(input.settings).length > 0) current[harnessId] = { settings: input.settings }
        else delete current[harnessId]
        await tx.putSetting(HARNESS_SETTINGS_KEY, Object.keys(current).length ? current : null)
        return readHarnessConfigs(tx)
      })
      return harnessesView((await readHarnessSettings(store)).global, documents)
    })

    const permissionsPath = "/api/admin/settings/harness-permissions"
    routes.get(permissionsPath, async () => ({ allowYolo: await readYoloAllowed(store) }))
    routes.put(permissionsPath, async request => {
      const { allowYolo } = HarnessPermissionsInput.parse(request.body)
      // The default needs no stored row.
      await store.putSetting(HARNESS_PERMISSIONS_KEY, allowYolo ? null : { allowYolo })
      return { allowYolo }
    })

    routes.get("/api/settings/team", async request => accounts.team(caller(request).teamId))

    routes.get("/api/settings/roles", async () => {
      const [users, custom] = await Promise.all([accounts.listUsers(), readCustomRoles(store)])
      const counts = new Map<string, number>()
      for (const user of users) counts.set(user.role, (counts.get(user.role) ?? 0) + 1)
      return { roles: roleViews(custom, id => counts.get(id) ?? 0) }
    })

    routes.post("/api/admin/roles", async (request, reply) => {
      const input = RoleInput.parse(request.body)
      const user = caller(request)
      const role = await createCustomRole(store, input, async tx => {
        const fresh = await resolveCallerInLock(tx, user)
        if (!can(fresh, "roles.manage")) throw new RoleError("Creating roles needs the manage-roles permission.", 403)
        requireGrantable(fresh, input.permissions)
      })
      return reply.code(201).send({ role: { ...role, builtIn: false, memberCount: 0 } })
    })

    routes.patch<{ Params: { id: string } }>("/api/admin/roles/:id", async request => {
      const input = RoleInput.parse(request.body)
      const user = caller(request)
      // Only the permissions this edit changes need to be the caller's to give or take.
      const role = await updateCustomRole(store, request.params.id, input, async (current, tx) => {
        const fresh = await resolveCallerInLock(tx, user)
        if (!can(fresh, "roles.manage")) throw new RoleError("Editing roles needs the manage-roles permission.", 403)
        const before = new Set(current.permissions)
        const after = new Set(input.permissions)
        requireGrantable(fresh, new Set([
          ...input.permissions.filter(permission => !before.has(permission)),
          ...[...before].filter(permission => !after.has(permission) && !BASELINE_PERMISSIONS.includes(permission)),
        ]))
      })
      const memberCount = (await accounts.listUsers()).filter(entry => entry.role === role.id).length
      return { role: { ...role, builtIn: false, memberCount } }
    })

    routes.delete<{ Params: { id: string } }>("/api/admin/roles/:id", async request => {
      const user = caller(request)
      // Deleting a role is revoking its grants, so it follows the same authority rule as editing them.
      await deleteCustomRole(store, request.params.id, async (current, tx) => {
        const fresh = await resolveCallerInLock(tx, user)
        if (!can(fresh, "roles.manage")) throw new RoleError("Removing roles needs the manage-roles permission.", 403)
        requireGrantable(fresh, current.permissions)
      })
      return { ok: true }
    })

    routes.get("/api/admin/teams", async () => {
      const [users, aliases, { roleRules }] = await Promise.all([
        accounts.listUsers(), readTeamAliases(store), readHarnessSettings(store),
      ])
      const counts = new Map<string, number>()
      for (const user of users) if (user.teamId) counts.set(user.teamId, (counts.get(user.teamId) ?? 0) + 1)
      const ids = [...new Set([...counts.keys(), ...aliases.keys(), ...roleRules.map(rule => rule.teamId)])].sort()
      return { teams: await Promise.all(ids.map(async id => ({
        id, alias: aliases.get(id) ?? null, memberCount: counts.get(id) ?? 0, instructions: await readTeamInstructions(store, id),
      }))) }
    })

    routes.put("/api/admin/teams/instructions", async (request, reply) => {
      if (!can(caller(request), "teams.manage")) return reply.code(403).send({ error: "Your role does not include managing teams." })
      const { teamId, text } = TeamInstructionsInput.parse(request.body)
      return { team: { id: teamId, instructions: await writeTeamInstructions(store, teamId, text) } }
    })

    routes.put("/api/admin/teams/alias", async (request, reply) => {
      if (!can(caller(request), "teams.manage")) return reply.code(403).send({ error: "Your role does not include managing teams." })
      const { teamId, alias } = TeamAliasInput.parse(request.body)
      await writeTeamAlias(store, teamId, alias)
      return { team: { id: teamId, alias } }
    })

    routes.patch("/api/settings/profile", async request => {
      const { name } = Profile.parse(request.body)
      return { user: await accounts.updateProfile(caller(request).id, name) }
    })

    routes.post("/api/settings/password", async (request, reply) => {
      const { currentPassword, password } = PasswordChange.parse(request.body)
      const session = await accounts.changePassword(caller(request).id, currentPassword, password)
      reply.setCookie(accounts.cookie, session, accounts.cookieOptions)
      return { ok: true }
    })

    routes.get("/api/admin/users", async () => ({
      users: await accounts.listUsers(),
      teamAliases: Object.fromEntries(await readTeamAliases(store)),
    }))

    routes.post("/api/admin/users", async (request, reply) => {
      const input = NewUser.parse(request.body)
      const user = caller(request)
      // Validate caller permissions, role assignment, and email collision under the directory lock.
      const created = await accounts.createUser(input, async tx => {
        const fresh = await resolveCallerInLock(tx, user)
        if (!can(fresh, "users.manage")) throw new RoleError("Adding users needs the manage-users permission.", 403)
        if (input.role !== "member") {
          if (!can(fresh, "roles.manage")) throw new RoleError("Assigning roles needs the manage-roles permission.", 403)
          await requireRoleAuthority(tx, fresh, input.role, "assign")
        }
        // An SSO account with the same email merges into a password account on next sign-in;
        // block creating a password account for an existing user the caller cannot manage.
        const normalizedEmail = input.email.trim().toLowerCase()
        for (const existing of await tx.listUsers()) {
          if (existing.email.trim().toLowerCase() === normalizedEmail) {
            await requireRoleAuthority(tx, fresh, existing.role, "manage")
          }
        }
      })
      return reply.code(201).send({ user: created })
    })

    routes.patch<{ Params: { id: string } }>("/api/admin/users/:id", async request => {
      const change: UserChange = UserChangeInput.parse(request.body)
      const user = caller(request)
      const { role: assigned, ...edits } = change
      // Reload caller and check authority under the directory lock so checks cannot race a role edit.
      const updated = await accounts.updateUser(request.params.id, change, async (current, tx) => {
        const fresh = await resolveCallerInLock(tx, user)
        if (assigned !== undefined && !can(fresh, "roles.manage")) {
          throw new RoleError("Changing roles needs the manage-roles permission.", 403)
        }
        if (Object.keys(edits).length && !can(fresh, "users.manage")) {
          throw new RoleError("Editing users needs the manage-users permission.", 403)
        }
        await requireRoleAuthority(tx, fresh, current.role, "manage")
        if (assigned !== undefined) await requireRoleAuthority(tx, fresh, assigned, "assign")
      })
      return { user: updated }
    })

    routes.delete<{ Params: { id: string } }>("/api/admin/users/:id", async request => {
      const user = caller(request)
      await accounts.deleteUser(request.params.id, async (current, tx) => {
        const fresh = await resolveCallerInLock(tx, user)
        if (!can(fresh, "users.manage")) throw new RoleError("Removing users needs the manage-users permission.", 403)
        await requireRoleAuthority(tx, fresh, current.role, "manage")
      })
      return { ok: true }
    })

    if (sso) {
      routes.get("/api/admin/sso", async () => sso.view())
      routes.put("/api/admin/sso", async request => sso.save(SsoInput.parse(request.body)))
      routes.delete("/api/admin/sso", async () => sso.clear())
      const entra = new EntraSetup(config, sso, async () => (await gateway?.current())?.method === "token-exchange")
      const admin = (request: FastifyRequest) => getRequestUser(request, config)!.id
      routes.post("/api/admin/sso/entra/start", async request => entra.start(admin(request)))
      routes.post("/api/admin/sso/entra/finish", async (request, reply) => {
        // A proxy timeout cancels too: that admin sees an error, so SSO must not turn on behind it.
        const abort = new AbortController()
        reply.raw.once("close", () => abort.abort())
        return entra.finish(admin(request), EntraFinishInput.parse(request.body).attempt, abort.signal)
      })
    }
    if (gateway && gatewayLogin) {
      const personalPath = "/api/settings/gateway-key"
      routes.get(personalPath, async (request, reply) => {
        reply.header("cache-control", "private, no-store")
        const user = getRequestUser(request, config)!
        const connection = await gateway.current({ fresh: true })
        if (user.subject || connection?.method !== "personal-key") return { enabled: false }
        const saved = await gateway.personal(user.id, connection)
        return { enabled: true, url: connection.url, revision: saved?.revision ?? connection.revision, connected: !!saved }
      })
      routes.put(personalPath, async (request, reply) => {
        const user = getRequestUser(request, config)!
        if (user.subject) return reply.code(403).send({ error: "Use your password account to manage a virtual key." })
        const body = z.discriminatedUnion("action", [
          z.object({ action: z.literal("save"), accountId: z.string().min(1), revision: z.string().guid(), token: GatewayInput.shape.token.unwrap() }).strict(),
          z.object({ action: z.literal("remove"), accountId: z.string().min(1), revision: z.string().guid() }).strict(),
        ]).safeParse(request.body)
        if (!body.success) return reply.code(400).send({ error: "Check the virtual key and try again." })
        if (body.data.accountId !== user.id) return reply.code(409).send({ error: "Account changed. Reload this page." })
        return gateway.savePersonal(user.id, body.data.revision, body.data.action === "save" ? body.data.token : undefined)
      })

      routes.get("/api/admin/integrations/gateway", async () => gateway.view())
      routes.put("/api/admin/integrations/gateway", async request => gateway.save(GatewayInput.parse(request.body)))
      routes.post("/api/admin/integrations/gateway/test", async request => {
        const user = caller(request)
        return gateway.test((path, init) => gatewayLogin.exchange(user.id, path, init))
      })
    }
  })
}
