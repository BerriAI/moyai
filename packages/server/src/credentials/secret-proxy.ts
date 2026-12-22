import { createHash, createHmac, createPrivateKey, randomUUID, sign, timingSafeEqual, X509Certificate } from "node:crypto"
import type { Duplex } from "node:stream"
import type { IncomingMessage, Server } from "node:http"
import type { Run, SecretProxyGrant, Session } from "@moyai/shared"
import { connectTarget, refuseTunnel, tunnelThrough } from "@moyai/shared/connect-tunnel"
import type { FastifyInstance } from "fastify"
import { isActiveDirectoryUser } from "../auth/accounts.js"
import { usesDirectory } from "../auth/auth.js"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { assertWorkspaceEncryptionSecret, type SecretBox } from "../workspace/messages.js"
import { activeCredentialGrant, humanRunPrincipal, type CredentialGrant } from "./grants.js"
import type { PersonalSecrets } from "./personal-secrets.js"

const purpose = "secret-proxy-turn"
// Iron Proxy refuses a token that expires more than 24 hours ahead.
const TOKEN_TTL_MS = 24 * 60 * 60_000 - 60_000
// The token travels in one request header, which Node caps at 16 KB.
const MAX_FIELDS = 40
export const SECRET_PROXY_CONFIG_PATH = "/api/internal/secret-proxy/config"

/** A 1Password field a turn asked for. The value itself is never stored. */
export type FieldReference = { connectionId: string; vault: string; item: string; field: string; hosts: string[] }
type TurnGrant = CredentialGrant & { personal: boolean; fields: FieldReference[] }
type ReadField = (reference: FieldReference) => Promise<string | undefined>

export function certificateFingerprint(pem: string) {
  return new X509Certificate(pem).fingerprint256
}

function same(left: string, right: string) {
  const digest = (value: string) => createHash("sha256").update(value).digest()
  return timingSafeEqual(digest(left), digest(right))
}

const anyHost = (hosts: string[]) => hosts.length ? hosts : ["*"]

/**
 * Gives a turn placeholders instead of real secrets, and gives Iron Proxy the
 * real values. Iron Proxy treats each turn token as a tenant and asks for its
 * config, so a turn's placeholders stop working when the run ends.
 */
export class SecretProxy {
  private readonly settings: NonNullable<AppConfig["secretProxy"]> & { fingerprint: string } | undefined

  constructor(private readonly config: AppConfig, private readonly store: Store, private readonly box: SecretBox,
    private readonly personal: PersonalSecrets, private readonly readField: ReadField) {
    const settings = config.secretProxy
    // Placeholders are derived from this secret, so a guessable one would expose them.
    if (settings) assertWorkspaceEncryptionSecret(config.sessionSecret)
    this.settings = settings && { ...settings, fingerprint: certificateFingerprint(settings.caCertificate) }
  }

  get enabled() {
    return Boolean(this.settings)
  }

  /** Whether a sandbox trusts the certificate the proxy signs with. */
  trustedBy(fingerprint: string | undefined) {
    return Boolean(this.settings && fingerprint === this.settings.fingerprint)
  }

  private placeholder(runId: string, ...name: string[]) {
    return "moyai_placeholder_" + createHmac("sha256", this.config.sessionSecret)
      .update(JSON.stringify(["secret-placeholder-v1", runId, ...name])).digest("hex").slice(0, 40)
  }

  private issue(grant: TurnGrant) {
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url")
    const body = `${encode({ alg: "EdDSA", typ: "JWT" })}.${encode({
      iss: "moyai", aud: "iron-proxy", sub: grant.runId, jti: randomUUID(),
      iat: Math.floor(Date.now() / 1000), exp: Math.floor(grant.expires / 1000), grant: this.box.seal(purpose, grant),
    })}`
    return `${body}.${sign(null, Buffer.from(body), createPrivateKey(this.settings!.signingKey)).toString("base64url")}`
  }

  private open(token: string | undefined) {
    try {
      const claims = JSON.parse(Buffer.from(token?.split(".")[1] ?? "", "base64url").toString()) as { grant?: string }
      const grant = this.box.open<TurnGrant>(purpose, claims.grant)
      if (grant && grant.expires > Date.now()) return grant
    } catch { /* Not a turn token. */ }
  }

  private async live(grant: TurnGrant) {
    const active = await activeCredentialGrant(this.store, grant)
    if (!active || !grant.userId || humanRunPrincipal(active.run) !== grant.userId) return false
    return !usesDirectory(this.config) || await isActiveDirectoryUser(this.store, grant.userId)
  }

  /** Splits a user's secrets into values the turn receives as they are and placeholders for the rest. */
  async forTurn(session: Session, run: Run, options: { personal: boolean; fields: boolean }) {
    const userId = humanRunPrincipal(run)
    if (!this.settings || !userId || !session.sandboxId) return
    const secrets = options.personal ? await this.personal.list(userId) : []
    const tokens = secrets.filter(secret => secret.type === "token")
    const values = Object.fromEntries(secrets.filter(secret => secret.type !== "token").map(({ name, value }) => [name, value]))
    if (!tokens.length && !options.fields) return { values, placeholders: [] }
    const token = this.issue({
      runId: run.id, sessionId: session.id, userId, sandboxId: session.sandboxId, writerEpoch: session.writerEpoch,
      expires: Date.now() + TOKEN_TTL_MS, personal: options.personal, fields: [],
    })
    const grant: SecretProxyGrant = { token, hosts: [...new Set(tokens.flatMap(secret => anyHost(secret.hosts)))] }
    return {
      values, grant,
      placeholders: tokens.map(({ name, hosts }) => ({ name, hosts, value: this.placeholder(run.id, "personal", name) })),
    }
  }

  /** Extends a turn's grant with one 1Password field and returns the field's placeholder. */
  addField(token: string | undefined, runId: string, reference: FieldReference) {
    const grant = this.open(token)
    if (!this.settings || !grant || grant.runId !== runId) return
    const { hosts, ...id } = reference
    const others = grant.fields.filter(({ hosts: _, ...field }) => JSON.stringify(field) !== JSON.stringify(id))
    if (others.length >= MAX_FIELDS) return
    const next = this.issue({ ...grant, fields: [...others, reference] })
    // The sealed list can still be long when many fields have many hosts.
    if (next.length > 12_000) return
    return { value: this.fieldPlaceholder(runId, reference), secretProxy: { token: next, hosts: anyHost(hosts) } }
  }

  private fieldPlaceholder(runId: string, { vault, item, field }: FieldReference) {
    return this.placeholder(runId, "onepassword", vault, item, field)
  }

  /** The config Iron Proxy applies to one turn, or undefined once the turn may no longer use its secrets. */
  async turnConfig(token: string | undefined) {
    const grant = this.open(token)
    if (!this.settings || !grant || !await this.live(grant)) return
    const entries: { placeholder: string; value: string; hosts: string[] }[] = []
    if (grant.personal) {
      for (const secret of await this.personal.list(grant.userId!)) {
        if (secret.type !== "token") continue
        entries.push({ placeholder: this.placeholder(grant.runId, "personal", secret.name), value: secret.value, hosts: anyHost(secret.hosts) })
      }
    }
    for (const reference of grant.fields) {
      const value = await this.readField(reference)
      if (value) entries.push({ placeholder: this.fieldPlaceholder(grant.runId, reference), value, hosts: anyHost(reference.hosts) })
    }
    const body = {
      rules: [...new Set(entries.flatMap(entry => entry.hosts))].map(host => ({ host })),
      secrets: entries.map(({ placeholder, value, hosts }) => ({
        source: { type: "control_plane", value },
        // Every header is scanned, because services use many names besides Authorization.
        replace: { proxy_value: placeholder, match_headers: [] },
        rules: hosts.map(host => ({ host, require_tls: true })),
      })),
      transforms: [],
    }
    return { config_hash: `sha256:${createHash("sha256").update(JSON.stringify(body)).digest("hex")}`, ...body }
  }

  isProxy(authorization: string | undefined) {
    return Boolean(this.settings && authorization && same(authorization, `Bearer ${this.settings.token}`))
  }

  registerConfig(app: FastifyInstance) {
    if (!this.settings) return
    app.post<{ Body: { config_hash?: unknown } | null }>(SECRET_PROXY_CONFIG_PATH, { bodyLimit: 4096 }, async (request, reply) => {
      reply.header("cache-control", "no-store")
      if (!this.isProxy(request.headers.authorization)) return reply.code(401).send()
      const token = request.headers["x-iron-tenant-token"]
      let current
      try {
        current = await this.turnConfig(typeof token === "string" ? token : undefined)
      } catch {
        // Iron Proxy keeps a recent config through an outage, but not through a refusal.
        return reply.code(502).send()
      }
      if (!current) return reply.code(403).send()
      return request.body?.config_hash === current.config_hash ? { config_hash: current.config_hash } : current
    })
  }

  /** Lets sandboxes reach Iron Proxy through the port they already use for Moyai. */
  relayTunnels(server: Server, track: (request: IncomingMessage, socket: Duplex) => void) {
    const settings = this.settings
    if (!settings) return
    server.on("connect", (request, socket, head) => {
      track(request, socket)
      const token = /^Bearer (\S+)$/i.exec(request.headers["proxy-authorization"] ?? "")?.[1]
      const target = connectTarget(request.url)
      // Iron Proxy checks the signature and asks for the run's config. This only keeps strangers out.
      if (!token || !this.open(token)) return refuseTunnel(socket, "407 Proxy Authentication Required")
      if (!target) return refuseTunnel(socket, "400 Bad Request")
      tunnelThrough(socket, head, new URL(settings.url), target.authority, token)
    })
  }
}
