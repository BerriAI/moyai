import { DEFAULT_BLUEPRINTS, DEFAULT_HARNESSES, type AgentAvailability, type PolicyKind, type PolicyScopeType } from "@moyai/shared"
import type { Store } from "./db/store.js"
import { readDisabledHarnesses } from "./harness-policy.js"

export type PolicyScope = { teamId?: string | null; projectId?: string | null }

type PolicyStore = Pick<Store, "getSetting" | "listAgentPolicies" | "getFolderTeamId">

const SUBJECTS: Record<PolicyKind, Array<{ id: string; name: string }>> = {
  harness: DEFAULT_HARNESSES.map(({ id, name }) => ({ id, name })),
  sandbox_image: DEFAULT_BLUEPRINTS.map(({ id, name }) => ({ id, name })),
}

export function knownSubjectIds(kind: PolicyKind): Set<string> {
  return new Set(SUBJECTS[kind].map(subject => subject.id))
}

/**
 * Subjects of `kind` disabled for a session scope, mapped to the widest scope
 * that disabled them. Resolution is tighten-only: org, team, and project rows
 * can each only remove subjects, and no scope grants anything back. The team
 * scope covers both the caller's team and the team the project is attached
 * to, so moving a user between teams never loosens a project's policy.
 * Unknown subject ids are dropped, and a scope's harness rows are ignored
 * when applying them would leave every harness disabled, so a bad write can
 * only void its own scope and never an outer one.
 */
export async function resolveDisabledSubjects(
  store: PolicyStore, kind: PolicyKind, scope: PolicyScope,
): Promise<Map<string, PolicyScopeType>> {
  const known = knownSubjectIds(kind)
  const disabled = new Map<string, PolicyScopeType>()
  if (kind === "harness") {
    for (const id of await readDisabledHarnesses(store)) disabled.set(id, "org")
  }
  const policies = await store.listAgentPolicies()
  const projectTeamId = scope.projectId ? await store.getFolderTeamId(scope.projectId) : null
  const teamIds = new Set([scope.teamId, projectTeamId].filter((id): id is string => Boolean(id)))
  for (const scopeType of ["org", "team", "project"] as const) {
    const added: string[] = []
    for (const policy of policies) {
      if (policy.kind !== kind || policy.allowed || policy.scopeType !== scopeType) continue
      const inScope = scopeType === "org" ? policy.scopeId === ""
        : scopeType === "team" ? teamIds.has(policy.scopeId)
          : policy.scopeId === scope.projectId
      if (!inScope || !known.has(policy.subjectId) || disabled.has(policy.subjectId)) continue
      disabled.set(policy.subjectId, scopeType)
      added.push(policy.subjectId)
    }
    if (kind === "harness" && disabled.size >= known.size) {
      for (const id of added) disabled.delete(id)
    }
  }
  return disabled
}

/** Every harness and sandbox image with whether this scope may use it and which scope locked it. */
export async function agentAvailability(store: PolicyStore, scope: PolicyScope): Promise<AgentAvailability[]> {
  const rows: AgentAvailability[] = []
  for (const kind of ["harness", "sandbox_image"] as const) {
    const disabled = await resolveDisabledSubjects(store, kind, scope)
    for (const { id, name } of SUBJECTS[kind]) {
      const lockedBy = disabled.get(id) ?? null
      rows.push({ kind, id, name, allowed: !lockedBy, lockedBy })
    }
  }
  return rows
}

const SCOPE_LABEL: Record<PolicyScopeType, string> = {
  org: "an administrator", team: "your team's policy", project: "this project's policy",
}

export class AgentPolicyError extends Error {
  readonly statusCode = 400

  constructor(kind: PolicyKind, subjectId: string, scopeType: PolicyScopeType) {
    const name = SUBJECTS[kind].find(subject => subject.id === subjectId)?.name ?? subjectId
    super(kind === "harness"
      ? `The ${name} harness is disabled by ${SCOPE_LABEL[scopeType]}.`
      : `The ${name} sandbox image is disabled by ${SCOPE_LABEL[scopeType]}.`)
  }
}

export async function assertAgentAllowed(
  store: PolicyStore, params: PolicyScope & { harnessId?: string; blueprintId?: string },
): Promise<void> {
  const checks: Array<[PolicyKind, string | undefined]> = [["harness", params.harnessId], ["sandbox_image", params.blueprintId]]
  for (const [kind, subjectId] of checks) {
    if (!subjectId) continue
    const scopeType = (await resolveDisabledSubjects(store, kind, params)).get(subjectId)
    if (scopeType) throw new AgentPolicyError(kind, subjectId, scopeType)
  }
}
