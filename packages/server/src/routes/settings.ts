import type { FastifyInstance } from "fastify"
import { z } from "zod"
import type { AppConfig } from "../config.js"
import { getRequestUser } from "../auth/auth.js"
import type { Accounts } from "../auth/accounts.js"
import { SsoInput, type SsoConfiguration } from "../auth/sso.js"
import { GatewayInput, type GatewaySettings } from "../gateway/settings.js"
import type { AccountLogin } from "../auth/account-login.js"
import { DisplayName, Email, Password } from "./auth.js"
import type { Store } from "../db/store.js"
import { deploymentSessionDefaults, readSessionDefaults, SESSION_DEFAULTS_KEY, SessionDefaultsInput } from "../session-defaults.js"
import {
  DISABLED_HARNESSES_KEY, DisabledHarnessesInput, readDisabledHarnesses,
  readTeamHarnessPolicies, TeamHarnessPolicyInput, writeTeamHarnessPolicy,
} from "../harness-policy.js"
import { DEFAULT_HARNESSES } from "@moyai/shared"
import { readTeamAliases, TeamAliasInput, writeTeamAlias } from "../team-aliases.js"

const Role = z.enum(["admin", "member"])
const TeamId = z.string().trim().max(255).transform(value => value || null).nullable()
const NewUser = z.object({ email: Email, name: DisplayName, role: Role, teamId: TeamId.default(null), password: Password })
const UserChange = z.object({
  name: DisplayName.optional(),
  role: Role.optional(),
  teamId: TeamId.optional(),
  disabled: z.boolean().optional(),
  password: Password.optional(),
}).strict()
const Profile = z.object({ name: DisplayName })
const PasswordChange = z.object({ currentPassword: z.string().max(256), password: Password })

export function registerSettingsRoutes(
  app: FastifyInstance, config: AppConfig, accounts: Accounts, store: Store, sso?: SsoConfiguration,
  gateway?: GatewaySettings, gatewayLogin?: Pick<AccountLogin, "exchange">,
): void {
  app.register(async routes => {
    routes.addHook("onRequest", async (request, reply) => {
      const user = getRequestUser(request, config)
      if (!user) return reply.code(401).send({ error: "Not authenticated" })
      if (request.routeOptions.url?.startsWith("/api/admin/") && user.role !== "admin") {
        return reply.code(403).send({ error: "Only admins can manage users and sign-in settings." })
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

    const harnessesPath = "/api/admin/settings/harnesses"
    const harnessesView = (disabled: ReadonlySet<string>) => ({
      harnesses: DEFAULT_HARNESSES.map(({ id, name, description }) => ({ id, name, description, disabled: disabled.has(id) })),
      disabledHarnessIds: DEFAULT_HARNESSES.filter(({ id }) => disabled.has(id)).map(({ id }) => id),
    })
    routes.get(harnessesPath, async () => harnessesView(await readDisabledHarnesses(store)))
    routes.put(harnessesPath, async (request, reply) => {
      const input = DisabledHarnessesInput.parse(request.body)
      const disabled = new Set(input.disabledHarnessIds)
      if (disabled.size >= DEFAULT_HARNESSES.length) {
        return reply.code(400).send({ error: "At least one agent harness must stay enabled." })
      }
      await store.putSetting(DISABLED_HARNESSES_KEY, disabled.size ? { disabledHarnessIds: [...disabled] } : null)
      return harnessesView(disabled)
    })

    routes.get("/api/settings/team", async request => accounts.team(getRequestUser(request, config)!.teamId))

    // The agents the caller's team can use, with why a disabled one is off.
    routes.get("/api/settings/team/harnesses", async request => {
      const teamId = getRequestUser(request, config)!.teamId
      const [org, policies] = await Promise.all([readDisabledHarnesses(store), readTeamHarnessPolicies(store)])
      const team = (teamId && policies.get(teamId)) || new Set<string>()
      return {
        harnesses: DEFAULT_HARNESSES.map(({ id, name, description }) => ({
          id, name, description, orgDisabled: org.has(id), teamDisabled: !org.has(id) && team.has(id),
        })),
      }
    })

    const teamHarnessesPath = "/api/admin/settings/team-harnesses"
    const teamHarnessesView = async () => {
      const [org, policies] = await Promise.all([readDisabledHarnesses(store), readTeamHarnessPolicies(store)])
      return {
        harnesses: DEFAULT_HARNESSES.map(({ id, name, description }) => ({ id, name, description, orgDisabled: org.has(id) })),
        disabledByTeam: Object.fromEntries([...policies].map(([teamId, ids]) => [teamId, [...ids]])),
      }
    }
    routes.get(teamHarnessesPath, teamHarnessesView)
    routes.put(teamHarnessesPath, async (request, reply) => {
      const input = TeamHarnessPolicyInput.parse(request.body)
      const org = await readDisabledHarnesses(store)
      const disabled = new Set([...input.disabledHarnessIds, ...org])
      if (disabled.size >= DEFAULT_HARNESSES.length) {
        return reply.code(400).send({ error: "At least one agent must stay enabled for every team." })
      }
      await store.withDirectoryLock(tx => writeTeamHarnessPolicy(tx, input.teamId, input.disabledHarnessIds))
      return teamHarnessesView()
    })

    routes.get("/api/admin/teams", async () => {
      const [users, aliases] = await Promise.all([accounts.listUsers(), readTeamAliases(store)])
      const counts = new Map<string, number>()
      for (const user of users) if (user.teamId) counts.set(user.teamId, (counts.get(user.teamId) ?? 0) + 1)
      const ids = [...new Set([...counts.keys(), ...aliases.keys()])].sort()
      return { teams: ids.map(id => ({ id, alias: aliases.get(id) ?? null, memberCount: counts.get(id) ?? 0 })) }
    })

    routes.put("/api/admin/teams/alias", async request => {
      const { teamId, alias } = TeamAliasInput.parse(request.body)
      await writeTeamAlias(store, teamId, alias)
      return { team: { id: teamId, alias } }
    })

    routes.patch("/api/settings/profile", async request => {
      const { name } = Profile.parse(request.body)
      return { user: await accounts.updateProfile(getRequestUser(request, config)!.id, name) }
    })

    routes.post("/api/settings/password", async (request, reply) => {
      const { currentPassword, password } = PasswordChange.parse(request.body)
      const session = await accounts.changePassword(getRequestUser(request, config)!.id, currentPassword, password)
      reply.setCookie(accounts.cookie, session, accounts.cookieOptions)
      return { ok: true }
    })

    routes.get("/api/admin/users", async () => ({
      users: await accounts.listUsers(),
      teamAliases: Object.fromEntries(await readTeamAliases(store)),
    }))

    routes.post("/api/admin/users", async (request, reply) => {
      const user = await accounts.createUser(NewUser.parse(request.body))
      return reply.code(201).send({ user })
    })

    routes.patch<{ Params: { id: string } }>("/api/admin/users/:id", async request => {
      return { user: await accounts.updateUser(request.params.id, UserChange.parse(request.body)) }
    })

    routes.delete<{ Params: { id: string } }>("/api/admin/users/:id", async request => {
      await accounts.deleteUser(request.params.id)
      return { ok: true }
    })

    if (sso) {
      routes.get("/api/admin/sso", async () => sso.view())
      routes.put("/api/admin/sso", async request => sso.save(SsoInput.parse(request.body)))
      routes.delete("/api/admin/sso", async () => sso.clear())
    }
    if (gateway && gatewayLogin) {
      routes.get("/api/admin/integrations/gateway", async () => gateway.view())
      routes.put("/api/admin/integrations/gateway", async request => gateway.save(GatewayInput.parse(request.body)))
      routes.post("/api/admin/integrations/gateway/test", async request => {
        const user = getRequestUser(request, config)!
        return gateway.test((path, init) => gatewayLogin.exchange(user.id, path, init))
      })
    }
  })
}
