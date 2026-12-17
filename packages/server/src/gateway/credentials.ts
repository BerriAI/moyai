import { createHash, createHmac, createPrivateKey, createPublicKey, diffieHellman, hkdfSync, randomBytes } from "node:crypto"
import { CredentialDetails, CredentialService } from "@moyai/shared"
import { z } from "zod"
import { findDirectoryUser } from "../auth/accounts.js"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { isDirectProvider } from "./identity.js"
import type { GatewaySettings } from "./settings.js"
import { gatewayRoot, stripTrailingSlashes } from "./url.js"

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
  sandbox?: string
  version?: number
  credential?: string
}

interface Connection {
  gatewayId: string
  url: string
  installation: string
  signingKey: string
}

export type CredentialGateway = NonNullable<AppConfig["credentials"]> & {
  publicKey: string
  connection(): Promise<Connection>
}

const peerKey = z.object({ publicKey: z.string().regex(/^[a-f0-9]{64}$/), installation: z.string() })

export function credentialGateway(config: AppConfig, gateway?: GatewaySettings): CredentialGateway | undefined {
  if (!config.credentials) return
  // RFC 8410 PKCS#8 wraps a 32-byte X25519 key. All replicas derive the same
  // private key without persisting or exchanging the session secret.
  const seed = createHmac("sha256", config.sessionSecret).update("moyai-credentials-x25519-v1").digest()
  const privateKey = createPrivateKey({ format: "der", type: "pkcs8",
    key: Buffer.concat([Buffer.from("302e020100300506032b656e04220420", "hex"), seed]) })
  const jwk = createPublicKey(privateKey).export({ format: "jwk" })
  const publicKey = Buffer.from(jwk.x!, "base64url").toString("hex")
  const installation = createHash("sha256").update(`${stripTrailingSlashes(config.publicUrl)}@${publicKey}`).digest("hex")
  let cached: { url: string; expires: number; result: Promise<Connection> } | undefined

  async function discover(url: string): Promise<Connection> {
    const response = await fetch(`${url}/credentials/public-key`, { redirect: "error", signal: AbortSignal.timeout(2500) })
      .catch(() => unavailable(503, "Could not reach the AI gateway."))
    if (!response.ok) unavailable(503, "Connect Moyai in LiteLLM Gateway to use credentials.")
    const peer = peerKey.safeParse(await response.json().catch(() => null))
    if (!peer.success || peer.data.installation !== installation) unavailable(503, "Check the Moyai URL connected in LiteLLM Gateway.")
    const x = Buffer.from(peer.data.publicKey, "hex").toString("base64url")
    const remote = createPublicKey({ format: "jwk", key: { kty: "OKP", crv: "X25519", x } })
    const shared = diffieHellman({ privateKey, publicKey: remote })
    const signingKey = Buffer.from(hkdfSync("sha256", shared, installation, "litellm-scoped-credentials-v1", 32)).toString("hex")
    const gatewayId = createHash("sha256").update(`${url}@${peer.data.publicKey}`).digest("hex")
    return { url, installation, signingKey, gatewayId }
  }

  return {
    ...config.credentials, publicKey,
    async connection() {
      const base = gateway ? (await gateway.current({ fresh: true }))?.url : config.litellmApiUrl
      if (!base || isDirectProvider(base)) unavailable(503, "Connect LiteLLM in Settings → AI Gateway to use credentials.")
      let url: string
      try { url = gatewayRoot(base, "AI gateway") }
      catch { unavailable(503, "Credentials require an HTTPS gateway or a local development gateway.") }
      if (cached?.url === url && cached.expires > Date.now()) return cached.result
      const result = discover(url)
      cached = { url, expires: Date.now() + 60_000, result }
      void result.catch(() => { if (cached?.result === result) cached.expires = Date.now() + 5000 })
      return result
    },
  }
}

// A service account may authorize gateway traffic. Only the current directory record determines scope.
export async function principal(store: Store, settings: CredentialGateway, userId: string, session?: string, run?: string) {
  const user = await findDirectoryUser(store, userId)
  if (!user || user.disabled) unavailable()
  return { user: user.id, team: user.teamId, organization: settings.organization ?? null,
    admin: user.role === "admin", session, run }
}

export function signed(settings: Connection, actor: Principal, purpose: "credentials" | "tool", data: object): RequestInit {
  const body = JSON.stringify(data)
  const context = Buffer.from(JSON.stringify({ ...actor, installation: settings.installation,
    nonce: randomBytes(16).toString("hex"), timestamp: Math.floor(Date.now() / 1000) })).toString("base64url")
  const digest = createHash("sha256").update(body).digest("hex")
  const signature = createHmac("sha256", settings.signingKey).update(`${purpose}.${context}.${digest}`).digest("hex")
  return { method: "POST", body, redirect: "error", signal: AbortSignal.timeout(purpose === "tool" ? 60_000 : 8000),
    headers: { "content-type": "application/json", "x-scoped-assertion": `${context}.${signature}` } }
}

const resultSchema = z.object({
  resolver: z.string().url().refine(value => {
    const url = new URL(value)
    return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash
  }).nullish(),
  items: CredentialDetails.array().optional(), item: CredentialDetails.optional(),
  id: z.string().uuid().optional(), targets: CredentialService.array().optional(),
  version: z.number().optional(), policy: z.string().optional(),
})

export async function scoped(gateway: CredentialGateway, actor: Principal, operation: object, expectedGateway?: string) {
  const settings = await gateway.connection()
  // Compare and send on the same snapshot so an open form cannot follow a gateway change.
  if (expectedGateway && expectedGateway !== settings.gatewayId) {
    unavailable(409, "The AI gateway changed. Reopen Credentials and try again.")
  }
  const response = await fetch(`${settings.url}/credentials/scoped`, signed(settings, actor, "credentials", operation))
    .catch(() => unavailable(503, "Credential gateway unavailable."))
  if (!response.ok) unavailable(response.status === 403 ? 403 : 502)
  const parsed = resultSchema.safeParse(await response.json().catch(() => null))
  if (!parsed.success) unavailable(502)
  return { ...parsed.data, gatewayId: settings.gatewayId }
}

export async function services(settings: CredentialGateway, actor: Principal) {
  const { targets, resolver, gatewayId } = await scoped(settings, actor, { action: "targets" })
  if (!targets) unavailable(502)
  const shell = resolver && settings.egress?.length
  return { gatewayId, resolver, targets: shell ? targets : targets.filter(target => target.use === "tool") }
}
