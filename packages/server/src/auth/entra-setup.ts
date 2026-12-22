import { randomUUID } from "node:crypto"
import { setTimeout as sleep } from "node:timers/promises"
import { z } from "zod"
import type { EntraAppDetails, EntraConnectResult, EntraConnectStart } from "@moyai/shared"
import type { AppConfig } from "../config.js"
import { SecretBox } from "../workspace/messages.js"
import { AccountError } from "./accounts.js"
import { DEFAULT_SCOPES, DEFAULT_TEAM_CLAIM } from "./oidc.js"
import type { SsoConfiguration } from "./sso.js"

const AUTHORITY = "https://login.microsoftonline.com/organizations/oauth2/v2.0"
const GRAPH = "https://graph.microsoft.com/v1.0"
/** Microsoft Graph Command Line Tools: Microsoft's own public client, present in every tenant, so Moyai needs no app before it creates one. */
const SETUP_CLIENT_ID = "14d82eec-204b-4c2f-b7e8-296a70dab67e"
const SETUP_SCOPES = [
  "openid",
  "https://graph.microsoft.com/Application.ReadWrite.All",
  "https://graph.microsoft.com/DelegatedPermissionGrant.ReadWrite.All",
].join(" ")
const GRAPH_APP_ID = "00000003-0000-0000-c000-000000000000"
/** Microsoft Graph's fixed IDs for openid, profile, email and offline_access. */
const SIGN_IN_PERMISSIONS = [
  "37f7f235-527c-4136-accd-4a02d197296e", "14dad69e-099b-42c9-810b-d002981feec1",
  "64a6cdd6-aab1-4aaf-94b8-3cc8405e90d0", "7427e0e9-2fba-42fe-b0c0-848c9e6a8182",
]
const API_SCOPE = "access_as_user"
const PURPOSE = "entra-setup"

const DeviceCode = z.object({
  device_code: z.string(), user_code: z.string(), verification_uri: z.string().url(),
  expires_in: z.number(), interval: z.number().default(5),
})
const Tokens = z.object({ access_token: z.string(), id_token: z.string() })
const TokenError = z.object({ error: z.string(), error_codes: z.array(z.number()).optional() })
const Created = z.object({ id: z.string(), appId: z.string() })
const Attempt = z.object({ deviceCode: z.string(), userId: z.string(), expires: z.number(), revision: z.string().nullable() })

export const EntraFinishInput = z.object({ attempt: z.string().min(1).max(8192) })

function tenantOf(idToken: string): string {
  // Read straight from Microsoft's token endpoint over TLS, so the signature adds nothing here.
  const claims = JSON.parse(Buffer.from(idToken.split(".")[1] ?? "", "base64url").toString("utf8")) as unknown
  return z.object({ tid: z.string().uuid() }).parse(claims).tid
}

const assignUrl = (app: { principalId: string; appId: string }) =>
  `https://entra.microsoft.com/#view/Microsoft_AAD_IAM/ManagedAppMenuBlade/~/Users/objectId/${app.principalId}/appId/${app.appId}`

/**
 * Creates Moyai's Entra app after an admin approves on Microsoft's page. The admin's token is used for the
 * calls below and dropped: it is never stored, logged or sent to the browser.
 */
export class EntraSetup {
  private readonly box: SecretBox

  constructor(
    config: AppConfig, private readonly sso: Pick<SsoConfiguration, "callbackUrl" | "save" | "view">,
    /** Whether people call LiteLLM with their own token, which needs a second app for LiteLLM. */
    private readonly tokenExchange: () => Promise<boolean>,
    private readonly fetcher: typeof fetch = (...args) => fetch(...args),
    private readonly retryMs = 2_000,
  ) {
    this.box = new SecretBox(config.sessionSecret, "moyai-entra-setup-v1")
  }

  async start(userId: string): Promise<EntraConnectStart> {
    const { updatedAt: revision } = await this.sso.view()
    const response = await this.form("/devicecode", { client_id: SETUP_CLIENT_ID, scope: SETUP_SCOPES })
    if (!response.ok) throw new AccountError("Microsoft did not start the sign-in. Try again.", 502)
    const code = DeviceCode.parse(await response.json())
    const expires = Date.now() + code.expires_in * 1000
    return {
      userCode: code.user_code,
      verificationUrl: code.verification_uri,
      intervalSeconds: code.interval,
      attempt: this.box.seal(PURPOSE, { deviceCode: code.device_code, userId, expires, revision } satisfies z.infer<typeof Attempt>),
    }
  }

  /** `signal` aborts when the admin leaves the page, so an abandoned attempt creates and saves nothing. */
  async finish(userId: string, sealed: string, signal: AbortSignal): Promise<EntraConnectResult> {
    const attempt = Attempt.safeParse(this.box.open(PURPOSE, sealed))
    if (!attempt.success || attempt.data.userId !== userId || attempt.data.expires <= Date.now()) {
      throw new AccountError("This code expired. Get a new one.", 410)
    }
    const response = await this.form("/token", {
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      client_id: SETUP_CLIENT_ID, device_code: attempt.data.deviceCode,
    })
    if (!response.ok) {
      const failure = TokenError.safeParse(await response.json().catch(() => null))
      const error = failure.success ? failure.data.error : ""
      if (error === "authorization_pending" || error === "slow_down") return { status: "pending" }
      if (error === "expired_token") throw new AccountError("This code expired. Get a new one.", 410)
      if (error === "authorization_declined") throw new AccountError("The request was declined in Microsoft.", 409)
      console.warn("Entra setup sign-in failed", { error, codes: failure.success ? failure.data.error_codes : undefined })
      throw new AccountError("Microsoft blocked this sign-in. Your organization may not allow device codes. Enter the details by hand instead.", 409)
    }
    const tokens = Tokens.parse(await response.json())
    return this.connect(tokens.access_token, tenantOf(tokens.id_token), attempt.data.revision, signal)
  }

  private async connect(token: string, tenantId: string, revision: string | null, signal: AbortSignal): Promise<EntraConnectResult> {
    const created: string[] = []
    try {
      const api = await this.tokenExchange() ? await this.createApi(token, created, signal) : undefined
      const app = await this.createApp(token, created, signal, {
        displayName: "Moyai",
        web: { redirectUris: [this.sso.callbackUrl] },
        requiredResourceAccess: [
          { resourceAppId: GRAPH_APP_ID, resourceAccess: SIGN_IN_PERMISSIONS.map(id => ({ id, type: "Scope" })) },
          ...(api ? [{ resourceAppId: api.appId, resourceAccess: [{ id: api.scopeId, type: "Scope" }] }] : []),
        ],
      })
      const graph = z.object({ id: z.string() }).parse(await this.graph(token, "GET", `/servicePrincipals(appId='${GRAPH_APP_ID}')?$select=id`, undefined, signal))
      await this.consent(token, signal, app.principalId, graph.id, DEFAULT_SCOPES)
      if (api) await this.consent(token, signal, app.principalId, api.principalId, API_SCOPE)
      const secret = z.object({ secretText: z.string(), endDateTime: z.string() })
        .parse(await this.graph(token, "POST", `/applications/${app.id}/addPassword`, { passwordCredential: { displayName: "Moyai" } }, signal))
      const details: EntraAppDetails = {
        assignUrl: assignUrl(app), secretExpiresAt: secret.endDateTime,
        ...(api && { api: {
          assignUrl: assignUrl(api),
          environment: [
            `JWT_PUBLIC_KEY_URL=https://login.microsoftonline.com/${tenantId}/discovery/v2.0/keys`,
            `JWT_ISSUER=https://login.microsoftonline.com/${tenantId}/v2.0`,
            `JWT_AUDIENCE=${api.appId}`,
          ].join("\n"),
        } }),
      }
      const settings = await this.sso.save({
        issuer: `https://login.microsoftonline.com/${tenantId}/v2.0`,
        clientId: app.appId,
        clientSecret: secret.secretText,
        scopes: api ? `${DEFAULT_SCOPES} api://${api.appId}/${API_SCOPE}` : DEFAULT_SCOPES,
        teamClaim: DEFAULT_TEAM_CLAIM,
      }, { details, revision, signal })
      return { status: "connected", settings }
    } catch (error) {
      // Leave nothing half-configured in the customer's tenant.
      for (const id of created.reverse()) {
        await this.graph(token, "DELETE", `/applications/${id}`).catch(() => console.warn("Entra setup could not remove an app it created", { id }))
      }
      if (error instanceof AccountError) throw error
      console.warn("Entra setup failed", { message: error instanceof Error ? error.message : "unknown" })
      throw new AccountError("Moyai could not create the Entra app. Sign in as a Cloud Application Administrator and try again.", 502)
    }
  }

  private async createApi(token: string, created: string[], signal: AbortSignal) {
    const scopeId = randomUUID()
    const app = await this.createApp(token, created, signal, {
      displayName: "Moyai LiteLLM API",
      api: {
        requestedAccessTokenVersion: 2,
        oauth2PermissionScopes: [{
          id: scopeId, value: API_SCOPE, type: "User", isEnabled: true,
          adminConsentDisplayName: "Call LiteLLM as the signed-in person",
          adminConsentDescription: "Lets Moyai call LiteLLM as the signed-in person.",
        }],
      },
    })
    await this.graph(token, "PATCH", `/applications/${app.id}`, { identifierUris: [`api://${app.appId}`] }, signal)
    return { ...app, scopeId }
  }

  private async createApp(token: string, created: string[], signal: AbortSignal, body: Record<string, unknown>) {
    const claims = [{ name: "email" }, { name: "groups" }]
    const app = Created.parse(await this.graph(token, "POST", "/applications", {
      signInAudience: "AzureADMyOrg",
      // Only groups assigned to the app, so people never carry unrelated groups into Moyai.
      groupMembershipClaims: "ApplicationGroup",
      optionalClaims: { idToken: claims, accessToken: claims },
      ...body,
    }, signal))
    created.push(app.id)
    const principal = Created.parse(await this.graph(token, "POST", "/servicePrincipals", {
      appId: app.appId, appRoleAssignmentRequired: true, tags: ["WindowsAzureActiveDirectoryIntegratedApp"],
    }, signal))
    return { ...app, principalId: principal.id }
  }

  private consent(token: string, signal: AbortSignal, clientId: string, resourceId: string, scope: string) {
    return this.graph(token, "POST", "/oauth2PermissionGrants", { clientId, consentType: "AllPrincipals", resourceId, scope }, signal)
  }

  /** New directory objects take a few seconds to reach every Graph replica, which answers 400 or 404 until then. */
  private async graph(token: string, method: "GET" | "POST" | "PATCH" | "DELETE", path: string, body?: object, signal?: AbortSignal): Promise<unknown> {
    for (let attempt = 1; ; attempt++) {
      if (signal?.aborted) throw new AccountError("Entra setup was cancelled.", 409)
      const response = await this.fetcher(GRAPH + path, {
        method, redirect: "error", signal: AbortSignal.timeout(15_000),
        headers: { authorization: `Bearer ${token}`, ...(body && { "content-type": "application/json" }) },
        ...(body && { body: JSON.stringify(body) }),
      })
      if (response.ok) return response.status === 204 ? null : response.json()
      const failure = z.object({ error: z.object({ code: z.string() }) }).safeParse(await response.json().catch(() => null))
      const settling = path !== "/applications" && [400, 404].includes(response.status)
      if (!settling || attempt === 5) {
        throw new Error(`Graph ${method} ${path.split(/[/(]/)[1]} returned ${response.status} ${failure.success ? failure.data.error.code : ""}`)
      }
      await sleep(this.retryMs)
    }
  }

  private form(path: string, body: Record<string, string>) {
    return this.fetcher(AUTHORITY + path, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(15_000), body: new URLSearchParams(body),
    })
  }
}
