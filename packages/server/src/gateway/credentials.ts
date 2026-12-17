import { createHash, createHmac, randomBytes } from "node:crypto"
import { CredentialDetails } from "@moyai/shared"
import { z } from "zod"
import { findDirectoryUser } from "../auth/accounts.js"
import type { AccountLogin } from "../auth/account-login.js"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import type { GatewaySettings } from "./settings.js"

export function unavailable(statusCode = 403, message = "Credential unavailable."): never {
  throw Object.assign(new Error(message), { statusCode })
}

export interface Principal {
  user: string
  admin?: boolean
  team?: string | null
  organization?: string | null
  session?: string
  run?: string
  credential?: string
}

type Settings = NonNullable<AppConfig["credentials"]>

// A service account may authorize gateway traffic. Only the current directory record determines scope.
export async function principal(store: Store, settings: Settings, userId: string, session?: string, run?: string) {
  const user = await findDirectoryUser(store, userId)
  if (!user || user.disabled) unavailable()
  return { user: user.id, team: user.teamId, organization: settings.organization ?? null,
    admin: user.role === "admin", session, run }
}

function signed(settings: Settings, actor: Principal, purpose: "credentials" | "tool", data: object): RequestInit {
  const body = JSON.stringify(data)
  const context = Buffer.from(JSON.stringify({ ...actor, installation: settings.installation,
    nonce: randomBytes(16).toString("hex"), timestamp: Math.floor(Date.now() / 1000) })).toString("base64url")
  const digest = createHash("sha256").update(body).digest("hex")
  const signature = createHmac("sha256", settings.signingKey).update(`${purpose}.${context}.${digest}`).digest("hex")
  return { method: "POST", body, redirect: "error", signal: AbortSignal.timeout(purpose === "tool" ? 60_000 : 8000),
    headers: { "content-type": "application/json", "x-scoped-assertion": `${context}.${signature}` } }
}

const resultSchema = z.object({
  items: CredentialDetails.array().optional(), item: CredentialDetails.optional(),
  id: z.string().uuid().optional(), value: z.string().min(1).optional(),
})

export async function scoped(settings: Settings, actor: Principal, operation: object) {
  const response = await fetch(`${settings.url}/credentials/scoped`, signed(settings, actor, "credentials", operation))
    .catch(() => unavailable(503, "Credential gateway unavailable."))
  if (!response.ok) unavailable(response.status === 403 ? 403 : 502)
  const parsed = resultSchema.safeParse(await response.json().catch(() => null))
  if (!parsed.success) unavailable(502)
  return parsed.data
}

export async function callConnector(config: AppConfig, login: AccountLogin, gatewaySettings: GatewaySettings | undefined,
  userId: string, actor: Principal, data: object) {
  const settings = config.credentials
  const root = gatewaySettings ? (await gatewaySettings.current({ fresh: true }))?.url : config.litellmApiUrl
  if (!settings || root !== settings.url) unavailable(409, "The connector must use the credential gateway.")
  const response = await login.request(userId, "/mcp-rest/tools/call", signed(settings, actor, "tool", data))
  if (!response.ok) unavailable(response.status === 403 ? 403 : 502, "Connector request failed.")
  return { result: await response.json() as unknown }
}
