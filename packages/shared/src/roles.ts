/** The built-in roles every deployment has. Admin holds every permission; Member holds the baseline. */
export type BuiltInRole = "admin" | "member"

/** A role id: a built-in role or a custom role's generated `role-…` id. */
export type UserRole = BuiltInRole | (string & {})

export type Permission =
  | "sessions.start"
  | "models.use"
  | "bots.create"
  | "team.view"
  | "users.manage"
  | "roles.manage"
  | "teams.manage"
  | "usage.view-all"
  | "feedback.review"
  | "harnesses.manage"
  | "defaults.manage"
  | "sso.manage"
  | "gateway.manage"
  | "slack.manage"
  | "github.manage"
  | "cloud.manage"

export interface PermissionDefinition {
  id: Permission
  label: string
  /** What membership itself means. Every role has the baseline; it cannot be revoked. */
  baseline: boolean
}

/** The whole catalog, in the order the Roles & permissions page shows it. */
export const PERMISSIONS: readonly PermissionDefinition[] = [
  { id: "sessions.start", label: "Start sessions and chat with bots", baseline: true },
  { id: "models.use", label: "Use the team’s LiteLLM models and MCP tools", baseline: true },
  { id: "bots.create", label: "Create bots and automations", baseline: true },
  { id: "team.view", label: "See their team and its members", baseline: true },
  { id: "users.manage", label: "Add, edit, disable, and remove users", baseline: false },
  { id: "roles.manage", label: "Create custom roles and change anyone’s role", baseline: false },
  { id: "teams.manage", label: "Rename teams with display aliases", baseline: false },
  { id: "usage.view-all", label: "See usage across the whole workspace", baseline: false },
  { id: "feedback.review", label: "Review flagged session feedback", baseline: false },
  { id: "harnesses.manage", label: "Choose which coding agents are available", baseline: false },
  { id: "defaults.manage", label: "Set session defaults", baseline: false },
  { id: "sso.manage", label: "Configure single sign-on", baseline: false },
  { id: "gateway.manage", label: "Configure the AI Gateway", baseline: false },
  { id: "slack.manage", label: "Connect the Slack workspace", baseline: false },
  { id: "github.manage", label: "Configure GitHub", baseline: false },
  { id: "cloud.manage", label: "Configure cloud access", baseline: false },
]

export const ALL_PERMISSIONS: readonly Permission[] = PERMISSIONS.map(permission => permission.id)
export const BASELINE_PERMISSIONS: readonly Permission[] =
  PERMISSIONS.filter(permission => permission.baseline).map(permission => permission.id)
export const GRANTABLE_PERMISSIONS: readonly Permission[] =
  PERMISSIONS.filter(permission => !permission.baseline).map(permission => permission.id)

export function isBuiltInRole(role: string): role is BuiltInRole {
  return role === "admin" || role === "member"
}

/** The permission set a built-in role resolves to, or null for a custom role id. */
export function builtInPermissions(role: string): readonly Permission[] | null {
  if (role === "admin") return ALL_PERMISSIONS
  if (role === "member") return BASELINE_PERMISSIONS
  return null
}

/** A role as the settings API presents it: built-ins first, then custom roles. */
export interface RoleView {
  id: string
  name: string
  description: string
  permissions: Permission[]
  builtIn: boolean
  memberCount: number
}

export interface RoleInputBody {
  name: string
  description?: string
  permissions: Permission[]
}
