import { randomUUID } from "node:crypto"
import { z } from "zod"
import {
  ALL_PERMISSIONS, BASELINE_PERMISSIONS, builtInPermissions, isBuiltInRole,
  type Permission, type RoleView,
} from "@moyai/shared"
import type { Store } from "../db/store.js"
import type { AuthUser } from "./auth.js"

/**
 * Admin-defined custom roles, stored like team aliases: no schema migration, and the
 * user row's `role` column holds the custom role's id.
 */
export const CUSTOM_ROLES_KEY = "custom_roles"

const knownPermissions = new Set<string>(ALL_PERMISSIONS)
const PermissionId = z.string().refine((id): id is Permission => knownPermissions.has(id),
  id => ({ message: `Unknown permission '${id}'` }))

export const RoleInput = z.object({
  name: z.string().trim().min(1, "Name the role.").max(60, "Use at most 60 characters."),
  description: z.string().trim().max(200, "Use at most 200 characters.").default(""),
  permissions: z.array(PermissionId).max(ALL_PERMISSIONS.length),
}).strict()

export interface CustomRole {
  id: string
  name: string
  description: string
  permissions: Permission[]
}

const StoredRole = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().default(""),
  permissions: z.array(z.string()),
})

export class RoleError extends Error {
  constructor(message: string, readonly statusCode: number) { super(message) }
}

type SettingsReader = Pick<Store, "getSetting">

/** The stored custom roles, in creation order. Unknown permission ids are dropped. */
export async function readCustomRoles(store: SettingsReader): Promise<Map<string, CustomRole>> {
  const value = (await store.getSetting(CUSTOM_ROLES_KEY))?.value.roles
  if (!Array.isArray(value)) return new Map()
  const roles = new Map<string, CustomRole>()
  for (const entry of value) {
    const parsed = StoredRole.safeParse(entry)
    if (!parsed.success || isBuiltInRole(parsed.data.id)) continue
    roles.set(parsed.data.id, {
      ...parsed.data,
      permissions: dedupe(parsed.data.permissions.filter((id): id is Permission => knownPermissions.has(id))),
    })
  }
  return roles
}

function dedupe(permissions: Permission[]): Permission[] {
  return ALL_PERMISSIONS.filter(id => BASELINE_PERMISSIONS.includes(id) || permissions.includes(id))
}

async function writeCustomRoles(store: Store, roles: Map<string, CustomRole>): Promise<void> {
  await store.putSetting(CUSTOM_ROLES_KEY, roles.size ? { roles: [...roles.values()] } : null)
}

function slugify(name: string): string {
  const replaced = name.toLowerCase().replace(/[^a-z0-9]+/g, "-")
  let start = 0
  let end = replaced.length
  while (start < end && replaced[start] === "-") start++
  while (end > start && replaced[end - 1] === "-") end--
  const slug = replaced.slice(start, end).slice(0, 40)
  return slug || "custom"
}

export async function createCustomRole(
  store: Store, input: z.infer<typeof RoleInput>,
  /** Runs under the directory lock so caller permissions cannot go stale before the write. */
  authorize?: (tx: Store) => Promise<void> | void,
): Promise<CustomRole> {
  return store.withDirectoryLock(async tx => {
    await authorize?.(tx)
    const roles = await readCustomRoles(tx)
    requireUniqueName(roles, input.name)
    let id = `role-${slugify(input.name)}`
    if (isBuiltInRole(id.slice("role-".length)) || roles.has(id)) id = `${id}-${randomUUID().slice(0, 8)}`
    const role: CustomRole = { id, name: input.name, description: input.description, permissions: dedupe(input.permissions) }
    roles.set(id, role)
    await writeCustomRoles(tx, roles)
    return role
  })
}

export async function updateCustomRole(
  store: Store, id: string, input: z.infer<typeof RoleInput>,
  /** Runs under the directory lock with the stored role, so authority checks cannot race an edit. */
  authorize?: (current: CustomRole, tx: Store) => Promise<void> | void,
): Promise<CustomRole> {
  return store.withDirectoryLock(async tx => {
    const roles = await readCustomRoles(tx)
    const current = roles.get(id)
    if (!current) throw new RoleError("Role not found. Built-in roles cannot be edited.", 404)
    await authorize?.(current, tx)
    requireUniqueName(roles, input.name, id)
    const role: CustomRole = { id, name: input.name, description: input.description, permissions: dedupe(input.permissions) }
    roles.set(id, role)
    await writeCustomRoles(tx, roles)
    return role
  })
}

export async function deleteCustomRole(
  store: Store, id: string,
  /** Runs under the directory lock with the stored role, so authority checks cannot race an edit. */
  authorize?: (current: CustomRole, tx: Store) => Promise<void> | void,
): Promise<void> {
  await store.withDirectoryLock(async tx => {
    const roles = await readCustomRoles(tx)
    const current = roles.get(id)
    if (!current) throw new RoleError("Role not found. Built-in roles cannot be removed.", 404)
    await authorize?.(current, tx)
    if ((await tx.listUsers()).some(user => user.role === id)) {
      throw new RoleError("Move everyone with this role to another role first.", 409)
    }
    roles.delete(id)
    await writeCustomRoles(tx, roles)
  })
}

function requireUniqueName(roles: Map<string, CustomRole>, name: string, exceptId?: string): void {
  const wanted = name.trim().toLowerCase()
  if (["admin", "member"].includes(wanted)
    || [...roles.values()].some(role => role.id !== exceptId && role.name.trim().toLowerCase() === wanted)) {
    throw new RoleError("A role with this name already exists.", 409)
  }
}

/** Whether a role id may be assigned to a user. */
export async function roleExists(store: SettingsReader, role: string): Promise<boolean> {
  return isBuiltInRole(role) || (await readCustomRoles(store)).has(role)
}

/**
 * The permissions a role resolves to. A custom role always keeps the baseline; an id
 * that no longer resolves fails closed to the baseline.
 */
export async function resolveRolePermissions(store: SettingsReader, role: string): Promise<Permission[]> {
  const builtIn = builtInPermissions(role)
  if (builtIn) return [...builtIn]
  const custom = (await readCustomRoles(store)).get(role)
  return custom ? [...custom.permissions] : [...BASELINE_PERMISSIONS]
}

/**
 * Whether an authenticated user holds a permission. Identities that never passed
 * through the directory (dev mode, signed static sessions) carry only built-in
 * roles, so the built-in mapping covers them; anything else fails closed to the
 * baseline.
 */
export function can(user: Pick<AuthUser, "role" | "permissions">, permission: Permission): boolean {
  const permissions = user.permissions ?? builtInPermissions(user.role) ?? BASELINE_PERMISSIONS
  return permissions.includes(permission)
}

/** Role definitions as the settings API presents them: built-ins first, then custom roles. */
export function roleViews(custom: Map<string, CustomRole>, countFor: (roleId: string) => number): RoleView[] {
  return [
    { id: "admin", name: "Admin", description: "Full workspace administration.", permissions: [...ALL_PERMISSIONS], builtIn: true, memberCount: countFor("admin") },
    { id: "member", name: "Member", description: "Standard workspace member.", permissions: [...BASELINE_PERMISSIONS], builtIn: true, memberCount: countFor("member") },
    ...[...custom.values()].map(role => ({ ...role, builtIn: false, memberCount: countFor(role.id) })),
  ]
}

/**
 * The permissions that open each admin route (any one suffices; handlers enforce
 * per-field rules). An admin route without a mapping fails closed to requiring the
 * Admin role itself. Role managers reach the user routes to change roles, but every
 * other user mutation still needs `users.manage` in the handler.
 */
const ADMIN_ROUTE_PERMISSIONS: Array<[string, Permission[]]> = [
  ["/api/admin/users", ["users.manage", "roles.manage"]],
  ["/api/admin/roles", ["roles.manage"]],
  // Harness managers read the team list to scope restrictions; team edits check `teams.manage` in the handler.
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

export function adminRoutePermissions(url: string | undefined): Permission[] | null {
  if (!url) return null
  const match = ADMIN_ROUTE_PERMISSIONS.find(([prefix]) =>
    url === prefix || url.startsWith(prefix + "/"))
  return match?.[1] ?? null
}

/** The gate for an admin route: any of its mapped permissions, or the Admin role when unmapped. */
export function allowsAdminRoute(user: Pick<AuthUser, "role" | "permissions">, url: string | undefined): boolean {
  const permissions = adminRoutePermissions(url)
  return permissions ? permissions.some(permission => can(user, permission)) : user.role === "admin"
}
