import { DEFAULT_HARNESSES, type HarnessEntry, type UserRole } from "@moyai/shared"
import { z } from "zod"
import { findDirectoryUser } from "./auth/accounts.js"
import { proxyTeamId } from "./auth/auth.js"
import type { AppConfig } from "./config.js"
import type { Store } from "./db/store.js"

export const DISABLED_HARNESSES_KEY = "disabled_harnesses"
export const HARNESS_PERMISSIONS_KEY = "harness_permissions"

export const HarnessPermissionsInput = z.object({ allowYolo: z.boolean() }).strict()

/**
 * Whether harness permission requests may be auto-approved (YOLO). On unless an
 * administrator turned it off, in which case every session asks before tools run.
 */
export async function readYoloAllowed(store: Pick<Store, "getSetting">): Promise<boolean> {
  return (await store.getSetting(HARNESS_PERMISSIONS_KEY))?.value?.allowYolo !== false
}

export class YoloDisabledError extends Error {
  readonly statusCode = 403

  constructor() {
    super("YOLO mode is disabled by an administrator. Approve each tool request instead.")
  }
}

const knownHarnessIds = new Set(DEFAULT_HARNESSES.map(harness => harness.id))

const HarnessId = z.string().refine(id => knownHarnessIds.has(id), id => ({ message: `Unknown harness '${id}'` }))

export const DisabledHarnessesInput = z.object({
  disabledHarnessIds: z.array(HarnessId).max(DEFAULT_HARNESSES.length),
}).strict()

export const HarnessRoleScope = z.object({
  teamId: z.string().trim().min(1).max(255),
  role: z.enum(["admin", "member"]),
}).strict()

const HarnessRoleRule = HarnessRoleScope.merge(DisabledHarnessesInput)

export type HarnessPolicyConfig = Partial<Pick<AppConfig, "authMode" | "githubOrganization">>

export interface HarnessSubject {
  userId: string
  teamId?: string | null
  isAdmin?: boolean
  automationId?: string | null
}

export function sameHarnessRole(a: z.infer<typeof HarnessRoleScope>, b: z.infer<typeof HarnessRoleScope>): boolean {
  return a.teamId === b.teamId && a.role === b.role
}

export async function readHarnessSettings(store: Pick<Store, "getSetting">) {
  const value = (await store.getSetting(DISABLED_HARNESSES_KEY))?.value
  const ids = Array.isArray(value?.disabledHarnessIds) ? value.disabledHarnessIds : []
  const global = new Set(ids.filter((id): id is string => typeof id === "string" && knownHarnessIds.has(id)))
  const roleRules = (Array.isArray(value?.roleRules) ? value.roleRules : []).flatMap(rule => {
    const parsed = HarnessRoleRule.safeParse(rule)
    return parsed.success ? [parsed.data] : []
  })
  return { global: global.size >= knownHarnessIds.size ? new Set<string>() : global, roleRules }
}

/**
 * The set of harness ids an admin disabled. Unknown ids are dropped, and a
 * stored value that would disable every harness is ignored entirely so a bad
 * write can never leave a deployment without any usable harness.
 */
export async function readDisabledHarnesses(store: Pick<Store, "getSetting">): Promise<Set<string>> {
  return (await readHarnessSettings(store)).global
}

export async function readHarnessPolicy(store: Store, subject?: HarnessSubject, config?: HarnessPolicyConfig) {
  const { global, roleRules } = await readHarnessSettings(store)
  const disabled = new Set(global)
  if (subject && roleRules.length) {
    const user = await findDirectoryUser(store, subject.userId)
    // SSO sessions use a team-scoped sign-in ID, not the person's directory row ID.
    const grantTeamId = !subject.automationId && user && user.id !== subject.userId && user.grantIds.includes(subject.userId)
      ? subject.teamId
      : undefined
    const teamId = config?.authMode === "proxy" && subject.teamId != null
      ? proxyTeamId(config)
      : grantTeamId ?? (user ? user.teamId : subject.teamId)
    const role: UserRole = user?.role ?? (subject.isAdmin ? "admin" : "member")
    for (const rule of roleRules) {
      if (rule.teamId === teamId && rule.role === role) for (const id of rule.disabledHarnessIds) disabled.add(id)
    }
  }
  return { global, disabled }
}

export function enabledHarnesses(harnesses: HarnessEntry[], disabled: ReadonlySet<string>): HarnessEntry[] {
  return harnesses.filter(harness => !disabled.has(harness.id))
}

/** The fallback when a configured or requested default harness is disabled. */
export function firstEnabledHarnessId(disabled: ReadonlySet<string>): string {
  const enabled = DEFAULT_HARNESSES.find(harness => !disabled.has(harness.id))
  return (enabled ?? DEFAULT_HARNESSES[0]).id
}

export class HarnessDisabledError extends Error {
  readonly statusCode = 400

  constructor(harnessId: string, byRole = false) {
    const name = DEFAULT_HARNESSES.find(harness => harness.id === harnessId)?.name ?? harnessId
    super(`The ${name} harness is disabled ${byRole ? "for your role on this team" : "by an administrator"}.`)
  }
}

export function assertHarnessAllowed(policy: Awaited<ReturnType<typeof readHarnessPolicy>>, harnessId: string): void {
  if (policy.disabled.has(harnessId)) throw new HarnessDisabledError(harnessId, !policy.global.has(harnessId))
}

export async function assertHarnessEnabled(store: Store, harnessId: string, subject: HarnessSubject, config: HarnessPolicyConfig): Promise<void> {
  assertHarnessAllowed(await readHarnessPolicy(store, subject, config), harnessId)
}
