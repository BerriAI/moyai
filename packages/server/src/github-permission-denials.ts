import { AsyncLocalStorage } from "node:async_hooks"
import { trace } from "@opentelemetry/api"
import type { Store } from "./db/store.js"

export type AppPermissionScope = { repository: string; appId: string; installationIds?: number[] }

type Denial = {
  scope: AppPermissionScope
  installationId: number
  permission: string
  cached?: boolean
}

const active = new AsyncLocalStorage<{
  store: Store; runId: string; action: string; entries?: Promise<Record<string, string>>
  verified: Set<string>
}>()

export function withGitHubPermissionDenials<T>(store: Store, runId: string, action: string, run: () => Promise<T>) {
  return active.run({ store, runId, action, verified: new Set() }, run)
}

export function githubPermissionDenialsActive() {
  return active.getStore() !== undefined
}

function scopeKey(scope: AppPermissionScope) {
  return [scope.repository.toLowerCase(), scope.appId]
}

function permissionKey(permission: string) {
  return permission.split(" or ").map(group => group.split(" and ").sort().join(" and ")).sort().join(" or ")
}

export async function cachedGitHubPermission(scope: AppPermissionScope, permissions: readonly string[]): Promise<Denial | undefined> {
  const context = active.getStore()
  if (!context || !permissions.length) return
  const [repo, app] = scopeKey(scope)
  const required = permissions.map(permissionKey)
  const entries = await (context.entries ??= context.store.githubPermissionDenials(context.runId))
  for (const [key, permission] of Object.entries(entries)) {
    if (typeof permission !== "string") continue
    const [storedRepo, storedApp, storedRequired, installationId] = JSON.parse(key) as [string, string, string, number]
    if (storedRepo === repo && storedApp === app && required.includes(storedRequired) &&
        (!scope.installationIds || scope.installationIds.includes(installationId))) {
      return { scope, installationId, permission, cached: true }
    }
  }
}

export async function saveGitHubPermissionDenial(denial: Denial, required: string) {
  const context = active.getStore()
  if (!context || denial.cached) return
  const key = scopedPermissionKey(denial.scope, required, denial.installationId)
  if (context.verified.has(key)) return
  await context.store.recordGitHubPermissionDenial(context.runId, key, denial.permission)
  context.entries = undefined
}

function scopedPermissionKey(scope: AppPermissionScope, required: string, installationId: number) {
  return JSON.stringify([...scopeKey(scope), permissionKey(required), installationId])
}

export function verifyGitHubPermission(scope: AppPermissionScope, required: string, installationId: number) {
  active.getStore()?.verified.add(scopedPermissionKey(scope, required, installationId))
}

export function reportGitHubPermissionDenial(denial: Denial, message: string) {
  const context = active.getStore()
  if (!context) return
  trace.getActiveSpan()?.setAttributes({
    "moyai.github.repository": denial.scope.repository,
    "moyai.github.installation_id": denial.installationId,
    "moyai.github.permission": denial.permission,
    "moyai.github.sub_action": context.action,
    "moyai.github.permission_denial_cached": denial.cached ?? false,
  })
  return {
    outcome: "permission_required",
    repository: denial.scope.repository,
    installationId: denial.installationId,
    permission: denial.permission,
    cached: denial.cached ?? false,
    message,
  }
}

export type GitHubPermissionDenial = Denial
