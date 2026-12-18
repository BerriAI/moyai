import { randomUUID } from "node:crypto"
import type { Session } from "@moyai/shared"
import { MemoryStore, type Store } from "../db/store.js"
import { ScopedCredentials, type ExchangeRule, type UserRequest } from "../gateway/credentials.js"
import { SessionCredentials } from "./credential-attachments.js"
import type { SandboxProvider } from "./opensandbox.js"

export const targets = [
  { id: "orders", host: "staging.example.com", method: "GET", path: "/orders/{id}" },
  { id: "models", host: "api.example.com", method: "GET", path: "/v1/models" },
]

export const session = { id: "session-1", userId: "alex", teamId: "red", sandboxId: "box-1", status: "idle" } as Session

/** Stands in for LiteLLM: it owns the rows and decides which of them the calling user may grant. */
export function gateway(resolver: string | null = "https://gateway.example.com", given?: Store) {
  const rows = new Map<string, { name: string; target: string; team_id: string | null; organization_id: string | null; expires: string | null; user: string; session?: string }>()
  const grants = new Map<string, { id: string; resource?: string }[]>()
  /** The organizations LiteLLM lets the caller save for. */
  const organizations: string[] = []
  const store = given ?? new MemoryStore()
  if (!given) void store.createSession(session)
  const update = store.updateGatewayGrant.bind(store)
  let locked = false
  store.updateGatewayGrant = (key, change) => update(key, async (data, tx) => {
    locked = true
    return change(data, tx).finally(() => { locked = false })
  })
  const request: UserRequest = async (user, path, init = {}) => {
    // Signing in as the user reads the database, and the lock already holds a connection.
    if (locked) throw new Error("LiteLLM was called inside the session lock")
    const url = new URL(path, "https://gateway.example.com")
    const [first, second] = url.pathname.split("/").slice(2)
    const body = init.body ? JSON.parse(String(init.body)) : {}
    if (init.method === "PUT") {
      const usable = (body.credentials as { id: string; resource?: string }[]).filter(item => rows.get(item.id)?.user === user)
      grants.set(second, usable)
      return Response.json({ resolver, rules: usable.map(item => {
        const target = targets.find(service => service.id === rows.get(item.id)!.target)!
        return { id: item.id, host: target.host, method: target.method, path: target.path.replace("{id}", item.resource ?? "") }
      }) })
    }
    if (init.method === "POST") {
      const id = randomUUID()
      rows.set(id, { name: body.name, target: body.target, team_id: body.team_id ?? null, organization_id: body.organization_id ?? null,
        user, session: body.session_id,
        expires: body.session_id ? "2030-01-01T00:00:00Z" : null })
      return Response.json({ id })
    }
    if (init.method === "DELETE") return rows.delete(first) ? Response.json({ id: first }) : Response.json({}, { status: 404 })
    const within = url.searchParams.get("session_id")
    return Response.json({ resolver, teams: ["red"], organizations, targets, credentials: [...rows].filter(([, row]) => row.user === user && (!row.session || row.session === within))
      .map(([id, { name, target, team_id, organization_id, expires }]) => ({ id, name, target, team_id, organization_id, expires, manage: true })) })
  }
  const synced: { sandbox: string; resolver: string; rules: ExchangeRule[] }[] = []
  const outage = { sandbox: false }
  // An outage is the worst kind: the update reaches the sandbox and the answer is lost.
  const sandboxes = { syncCredentials: async (sandbox: string, endpoint: string, rules: ExchangeRule[]) => {
    synced.push({ sandbox, resolver: endpoint, rules })
    if (outage.sandbox) throw new Error("sandbox unavailable")
  } }
  const client = new ScopedCredentials(request)
  const credentials = new SessionCredentials(store, client, "test session secret", sandboxes as unknown as SandboxProvider)
  const save = async (target: string) => (await client.create("alex", { name: target, target, value: "value" })).id
  return { rows, grants, organizations, synced, outage, request, sandboxes, client, credentials, save, store }
}
