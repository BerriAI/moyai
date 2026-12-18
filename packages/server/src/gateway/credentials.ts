import { CredentialService, type Credential } from "@moyai/shared"
import { z } from "zod"
import { AccountError } from "../auth/accounts.js"
import { SignInRequired } from "./login.js"

export function unavailable(statusCode = 403, message = "Credential unavailable."): never {
  throw Object.assign(new Error(message), { statusCode })
}

/** Sends the request as the signed-in user. A shared deployment key must never reach these routes. */
export type UserRequest = (userId: string, path: string, init?: RequestInit) => Promise<Response>

const id = z.string().uuid()
const saved = z.object({ id })
const listing = z.object({
  resolver: z.string().url().nullable(),
  teams: z.array(z.string()),
  organizations: z.array(z.string()),
  targets: CredentialService.array(),
  credentials: z.array(z.object({
    id, name: z.string(), target: z.string(), team_id: z.string().nullable(), organization_id: z.string().nullable(),
    expires: z.string().nullable(), manage: z.boolean(),
  }).transform(({ team_id, organization_id, ...item }): Credential =>
    ({ ...item, shared: organization_id ? "organization" : team_id ? "team" : null }))),
})
const granted = z.object({
  resolver: z.string().url().nullable(),
  rules: z.array(z.object({ id, host: z.string(), method: z.string(), path: z.string() })),
})
export type ExchangeRule = z.infer<typeof granted>["rules"][number]

// LiteLLM stores each value and decides who may use it. Moyai only names the user, session and sandbox.
export class ScopedCredentials {
  constructor(private readonly request: UserRequest) {}

  private async call<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, userId: string, path = "", method = "GET", body?: object): Promise<T> {
    const response = await this.request(userId, `/scoped-credentials${path}`, {
      method, signal: AbortSignal.timeout(8000),
      ...(body && { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
    }).catch(error => {
      if (error instanceof SignInRequired) throw error
      if (error instanceof AccountError) unavailable(403, "Sign in with single sign-on to use credentials.")
      return unavailable(503, "Couldn’t reach LiteLLM. Try again.")
    })
    const data = response.ok ? schema.safeParse(await response.json().catch(() => null)) : undefined
    if (data?.success) return data.data
    await response.body?.cancel().catch(() => undefined)
    if (response.status === 401 || response.status === 403) unavailable(403, "Your LiteLLM account can’t use this credential.")
    if (response.status === 400) unavailable(400, "Check the credential value.")
    if (response.status === 404) unavailable(404, "This credential is no longer available.")
    return unavailable(502, "Couldn’t load credentials from LiteLLM. Try again.")
  }

  list(userId: string, session?: string) {
    return this.call(listing, userId, session ? `?session_id=${encodeURIComponent(session)}` : "")
  }

  create(userId: string, body: { name: string; target: string; value: string; team_id?: string; organization_id?: string; session_id?: string }) {
    return this.call(saved, userId, "", "POST", body)
  }

  rotate(userId: string, credential: string, value: string) {
    return this.call(saved, userId, `/${credential}`, "PATCH", { value })
  }

  remove(userId: string, credential: string) {
    return this.call(saved, userId, `/${credential}`, "DELETE")
  }

  /** Replaces what this user lets the sandbox use. LiteLLM drops anything the user can no longer use. */
  grant(userId: string, sandbox: string, session: string, credentials: { id: string; resource?: string }[]) {
    return this.call(granted, userId, `/sandboxes/${encodeURIComponent(sandbox)}`, "PUT", { session_id: session, credentials })
  }
}
