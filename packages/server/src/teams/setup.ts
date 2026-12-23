import { randomBytes, randomUUID } from "node:crypto"
import type { TeamsSetupView, TeamsStatus, TeamsSubscription } from "@moyai/shared"
import { stripTrailingSlashes } from "../gateway/url.js"
import { WorkspaceError } from "../workspace/messages.js"
import type { TeamsAppInput, TeamsChat } from "./index.js"
import { teamsAppPackage } from "./package.js"

// "Add to Microsoft Teams": an admin signs in with Microsoft and Moyai creates
// everything the Teams bot needs in their tenant.
//
// Self-hosted Moyai servers have arbitrary URLs, so sign-in uses the OAuth 2.0
// device authorization grant with one multi-tenant public client that BerriAI
// registers (no redirect URI per deployment). With the admin's delegated token:
//   1. Microsoft Graph creates the bot's single-tenant Entra app, a client secret
//      and its service principal.
//   2. Azure Resource Manager registers an Azure Bot (free F0 tier) with this
//      server's messaging endpoint and turns on its Microsoft Teams channel.
//      Bot registration only exists as an Azure resource for third-party apps,
//      so it needs an Azure subscription.
//   3. Graph publishes the Teams app package to the org app catalog.
//   4. TeamsChat.save() stores the credentials, as the manual form does.
// Tokens and the new secret only live in memory for the run, and never leave this module except into save().

/**
 * BerriAI's multi-tenant public client for setup ("Moyai Teams setup").
 * Empty until it is registered; MOYAI_TEAMS_SETUP_CLIENT_ID overrides it. See the README for its permissions.
 */
export const TEAMS_SETUP_CLIENT_ID = ""

const login = "https://login.microsoftonline.com"
const graph = "https://graph.microsoft.com/v1.0"
const arm = "https://management.azure.com"
/** Everything the setup client statically requests (Graph, Azure Service Management) is consented in this one sign-in. */
const signInScope = "https://graph.microsoft.com/.default offline_access"
const armScope = "https://management.azure.com/user_impersonation offline_access"
const resourceGroup = "moyai"
const resourceGroupLocation = "eastus"
const runTtlMs = 30 * 60_000
const maxRuns = 20

type Fetch = typeof fetch
type Json = Record<string, any>

/** A Microsoft API refusal. The message names the step and Microsoft's error code, never a token or secret. */
export class MicrosoftSetupError extends Error {
  constructor(readonly status: number, readonly action: string, readonly code?: string) {
    super(`Microsoft returned ${status}${code ? ` (${code})` : ""} while trying to ${action}.`)
  }
}

/** Only short identifier-like codes are echoed back, never free text from a response. */
function errorCode(body: Json): string | undefined {
  const code = typeof body.error === "object" ? body.error?.code : body.error
  if (typeof code === "string" && /^[\w.-]{1,80}$/.test(code)) return code
  const aadsts = Array.isArray(body.error_codes) ? body.error_codes[0] : undefined
  return typeof aadsts === "number" ? `AADSTS${aadsts}` : undefined
}

/** What every replica can read about a run. The device code and Microsoft tokens stay on the replica doing the work. */
export interface SharedRun {
  owner: string
  expires: number
  view: TeamsSetupView
  /** The subscription the admin chose, possibly through another replica. */
  subscription?: string
}

/** Shared run state. Deleting a run cancels it: the replica doing the work stops and rolls back at its next step. */
export interface SetupRuns {
  get(id: string): Promise<SharedRun | undefined>
  /** Atomically replaces the run. Returning undefined deletes it. */
  update(id: string, change: (run: SharedRun | undefined) => SharedRun | undefined): Promise<void>
  list(): Promise<{ id: string; run: SharedRun }[]>
}

/** The work on the replica that started the run. */
interface Run {
  id: string
  owner: string
  /** The saved Teams settings revision when the admin started, so a concurrent change isn't overwritten. */
  revision: string | null
  deviceCode?: string
  codeExpires: number
  interval: number
  tenant?: string
  /** Delegated tokens. Dropped when the run finishes. */
  tokens?: { graph: string; arm: string }
}

/** The admin cancelled the run or started another one. */
class Cancelled extends Error {}

export interface TeamsSetupOptions {
  /** The setup client ID. Defaults to TEAMS_SETUP_CLIENT_ID. */
  clientId?: string
  publicUrl: string
  fetch?: Fetch
  /** Waits between retries while Microsoft replicates new objects. */
  sleep?: (ms: number) => Promise<void>
  /** Waits between background checks for sign-in and the admin's subscription choice. */
  pause?: (ms: number) => Promise<void>
  now?: () => number
}

type Teams = Pick<TeamsChat, "save" | "status" | "setupRuns">

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms).unref())

export class TeamsSetup {
  readonly clientId: string
  private readonly publicUrl: string
  private readonly fetcher: Fetch
  private readonly sleep: (ms: number) => Promise<void>
  private readonly pause: (ms: number) => Promise<void>
  private readonly now: () => number

  constructor(private readonly teams: Teams, options: TeamsSetupOptions) {
    this.clientId = (options.clientId ?? TEAMS_SETUP_CLIENT_ID).trim()
    this.publicUrl = stripTrailingSlashes(options.publicUrl)
    this.fetcher = options.fetch ?? fetch
    this.sleep = options.sleep ?? wait
    this.pause = options.pause ?? wait
    this.now = options.now ?? Date.now
  }

  private get runs() {
    return this.teams.setupRuns
  }

  /** Teams can only reach an HTTPS endpoint, and sign-in needs the setup client. */
  get available() {
    return !!this.clientId && this.publicUrl.startsWith("https://")
  }

  async status(): Promise<TeamsStatus> {
    return { ...await this.teams.status(), oneClick: this.available }
  }

  /** Starts a device code sign-in for this admin, cancelling any setup they already started on any replica. */
  async start(owner: string, revision: string | null): Promise<TeamsSetupView> {
    if (!this.clientId) throw new WorkspaceError("Add to Microsoft Teams isn't available on this server. Use an existing Azure Bot instead.", 503)
    if (!this.publicUrl.startsWith("https://")) throw new WorkspaceError("Microsoft Teams needs Moyai on a public HTTPS URL. Set MOYAI_PUBLIC_URL.", 400)
    const now = this.now()
    let active = 0
    for (const { id, run } of await this.runs.list()) {
      if (run.owner === owner || run.expires < now) await this.runs.update(id, () => undefined)
      else active++
    }
    if (active >= maxRuns) throw new WorkspaceError("Too many Microsoft Teams setups are in progress. Try again in a few minutes.", 429)
    const code = await this.token("organizations", "devicecode", { scope: signInScope }, "start Microsoft sign-in")
    if (typeof code.device_code !== "string" || typeof code.user_code !== "string") {
      throw new WorkspaceError("Microsoft sign-in didn't start. Try again.", 502)
    }
    const expiresIn = Number(code.expires_in) > 0 ? Number(code.expires_in) * 1000 : 15 * 60_000
    const interval = Number(code.interval) > 0 ? Number(code.interval) * 1000 : 5000
    const id = randomUUID()
    const view: TeamsSetupView = {
      id, state: "sign_in", userCode: code.user_code,
      verificationUri: typeof code.verification_uri === "string" && code.verification_uri.startsWith("https://")
        ? code.verification_uri : "https://microsoft.com/devicelogin",
      expiresAt: new Date(now + expiresIn).toISOString(),
    }
    await this.runs.update(id, () => ({ owner, expires: now + Math.max(expiresIn, runTtlMs), view }))
    const run: Run = { id, owner, revision, deviceCode: code.device_code, codeExpires: now + expiresIn, interval }
    void this.work(run)
    return view
  }

  /** The run's state, from whichever replica is doing the work. */
  async view(id: string, owner: string): Promise<TeamsSetupView> {
    return (await this.find(id, owner)).view
  }

  /** Continues with the subscription the admin chose for the Azure Bot. */
  async chooseSubscription(id: string, owner: string, subscriptionId: string): Promise<TeamsSetupView> {
    await this.find(id, owner)
    let chosen: TeamsSetupView | undefined
    await this.runs.update(id, run => {
      if (!run || run.owner !== owner) throw new WorkspaceError("This Microsoft Teams setup has ended. Start again.", 404)
      if (run.view.state !== "choose_subscription") throw new WorkspaceError("This step is already done. Refresh and try again.", 409)
      if (!run.view.subscriptions.some(subscription => subscription.id === subscriptionId)) {
        throw new WorkspaceError("Choose one of your Azure subscriptions.")
      }
      chosen = { id, state: "working", step: "Working" }
      return { ...run, subscription: subscriptionId, view: chosen }
    })
    return chosen!
  }

  /**
   * Ends a run. The replica doing the work stops at its next check and removes anything it created. The admin's page
   * can lag behind, so this also ends a run that has just started creating resources.
   */
  async cancel(id: string, owner: string) {
    await this.runs.update(id, run => run?.owner === owner ? undefined : run)
  }

  // Background work --------------------------------------------------------------

  /** Signs in, then provisions. Runs on the replica that started the run; every step first checks it wasn't cancelled. */
  private async work(run: Run) {
    try {
      const signedIn = await this.signIn(run)
      await this.step(run, "Checking your Azure subscriptions")
      const organization = await this.call(signedIn.graph, "GET", `${graph}/organization?$select=id`, undefined, "read your organization")
      const tenant = organization.value?.[0]?.id
      if (typeof tenant !== "string" || !/^[0-9a-f-]{36}$/i.test(tenant)) throw new WorkspaceError("Microsoft didn't return your organization.")
      run.tenant = tenant
      // The same sign-in, redeemed for Azure Resource Manager.
      const armToken = await this.token(tenant, "token", {
        grant_type: "refresh_token", refresh_token: signedIn.refresh, scope: armScope,
      }, "sign in to Azure")
      if (typeof armToken.access_token !== "string") throw new WorkspaceError("Microsoft didn't grant access to Azure. Start again.")
      run.tokens = { graph: signedIn.graph, arm: armToken.access_token }
      const listed = await this.call(run.tokens.arm, "GET", `${arm}/subscriptions?api-version=2022-12-01`, undefined, "list your Azure subscriptions")
      const subscriptions: TeamsSubscription[] = (Array.isArray(listed.value) ? listed.value : [])
        .filter((s: Json) => s.state === "Enabled" && typeof s.subscriptionId === "string")
        .map((s: Json) => ({ id: s.subscriptionId, name: typeof s.displayName === "string" ? s.displayName : s.subscriptionId }))
      if (!subscriptions.length) {
        throw new WorkspaceError("Your Microsoft account has no active Azure subscription. Azure Bot needs one (its Teams channel is free on the F0 tier). Create one at portal.azure.com, then start again.")
      }
      let subscription = subscriptions[0].id
      if (subscriptions.length > 1) {
        await this.publish(run, { id: run.id, state: "choose_subscription", subscriptions })
        subscription = await this.chosen(run)
      }
      await this.provision(run, subscription)
    } catch (error) {
      if (!(error instanceof Cancelled)) {
        await this.publish(run, { id: run.id, state: "failed", error: error instanceof MicrosoftSetupError || error instanceof WorkspaceError
          ? error.message : "Microsoft Teams setup failed. Start again." }).catch(() => undefined)
      }
    } finally {
      run.deviceCode = undefined
      run.tokens = undefined
    }
  }

  /** Polls Microsoft at its interval until the admin finishes the device code sign-in. */
  private async signIn(run: Run): Promise<{ graph: string; refresh: string }> {
    for (;;) {
      await this.pause(run.interval)
      await this.check(run)
      if (this.now() > run.codeExpires) throw new WorkspaceError("The sign-in code expired. Start again.")
      const response = await this.fetcher(`${login}/organizations/oauth2/v2.0/token`, this.form({
        grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: run.deviceCode!,
      })).catch(() => undefined)
      // A network blip: try again on the next poll.
      if (!response) continue
      const body = await response.json().catch(() => ({})) as Json
      if (!response.ok) {
        if (body.error === "authorization_pending") continue
        if (body.error === "slow_down") { run.interval += 5000; continue }
        if (body.error === "authorization_declined") throw new WorkspaceError("Microsoft sign-in was cancelled. Start again.")
        if (body.error === "expired_token") throw new WorkspaceError("The sign-in code expired. Start again.")
        const code = errorCode(body)
        throw new WorkspaceError(`Microsoft sign-in failed${code ? ` (${code})` : ""}. Sign in as an admin who can consent for your organization, then start again.`)
      }
      run.deviceCode = undefined
      // The admin may have cancelled while Microsoft answered.
      await this.check(run)
      if (typeof body.access_token !== "string" || typeof body.refresh_token !== "string") {
        throw new WorkspaceError("Microsoft sign-in didn't return the access Moyai needs. Start again.")
      }
      return { graph: body.access_token, refresh: body.refresh_token }
    }
  }

  /** Waits for the admin to choose a subscription, which another replica may record. */
  private async chosen(run: Run) {
    for (;;) {
      await this.pause(2000)
      const shared = await this.check(run)
      if (shared.subscription) return shared.subscription
    }
  }

  // Provisioning ----------------------------------------------------------------

  /** Creates the bot, publishes the app, then saves. On failure it removes what it created and nothing is saved. */
  private async provision(run: Run, subscription: string) {
    const { graph: graphToken, arm: armToken } = run.tokens!
    const tenant = run.tenant!
    const undo: { action: string; url: string; token: string }[] = []
    let stored = false
    try {
      await this.step(run, "Creating the Moyai app in Microsoft Entra")
      const application = await this.call(graphToken, "POST", `${graph}/applications`, {
        displayName: "Moyai", signInAudience: "AzureADMyOrg",
      }, "create the Moyai app")
      const { id: objectId, appId } = application as { id: string; appId: string }
      if (typeof objectId !== "string" || typeof appId !== "string") throw new WorkspaceError("Microsoft didn't return the new app.")
      undo.push({ action: "remove the Moyai app", url: `${graph}/applications/${objectId}`, token: graphToken })
      const password = await this.call(graphToken, "POST", `${graph}/applications/${objectId}/addPassword`, {
        passwordCredential: { displayName: "Moyai Teams bot" },
      }, "create the bot secret")
      const clientSecret = password.secretText
      if (typeof clientSecret !== "string") throw new WorkspaceError("Microsoft didn't return the bot secret.")
      // A new app can take a few seconds to replicate.
      await this.retry(() => this.call(graphToken, "POST", `${graph}/servicePrincipals`, { appId }, "create the bot's service principal"))

      await this.step(run, "Registering the Azure Bot")
      const sub = `${arm}/subscriptions/${encodeURIComponent(subscription)}`
      let provider = await this.call(armToken, "POST", `${sub}/providers/Microsoft.BotService/register?api-version=2021-04-01`, undefined, "enable Azure Bot Service")
      for (let i = 0; provider.registrationState !== "Registered" && i < 20; i++) {
        await this.sleep(3000)
        provider = await this.call(armToken, "GET", `${sub}/providers/Microsoft.BotService?api-version=2021-04-01`, undefined, "enable Azure Bot Service")
      }
      const group = `${sub}/resourcegroups/${resourceGroup}?api-version=2021-04-01`
      const existing = await this.fetcher(group, { headers: { authorization: `Bearer ${armToken}` }, signal: AbortSignal.timeout(30_000) })
      if (existing.status === 404) {
        await this.call(armToken, "PUT", group, { location: resourceGroupLocation, tags: { createdBy: "moyai" } }, "create the moyai resource group")
      } else if (!existing.ok) {
        throw new MicrosoftSetupError(existing.status, "read the moyai resource group", errorCode(await existing.json().catch(() => ({})) as Json))
      }
      const bot = `${sub}/resourceGroups/${resourceGroup}/providers/Microsoft.BotService/botServices/moyai-${randomBytes(6).toString("hex")}`
      await this.retry(() => this.call(armToken, "PUT", `${bot}?api-version=2022-09-15`, {
        location: "global", kind: "azurebot", sku: { name: "F0" },
        properties: {
          displayName: "Moyai", endpoint: `${this.publicUrl}/hooks/teams/messages`,
          msaAppId: appId, msaAppType: "SingleTenant", msaAppTenantId: tenant,
        },
      }, "register the Azure Bot"))
      undo.push({ action: "remove the Azure Bot", url: `${bot}?api-version=2022-09-15`, token: armToken })

      await this.step(run, "Turning on the Microsoft Teams channel")
      await this.call(armToken, "PUT", `${bot}/channels/MsTeamsChannel?api-version=2022-09-15`, {
        location: "global", properties: { channelName: "MsTeamsChannel", properties: { isEnabled: true } },
      }, "turn on the Microsoft Teams channel")

      await this.step(run, "Adding Moyai to your Teams apps")
      let catalogId: string | undefined
      const published = await this.fetcher(`${graph}/appCatalogs/teamsApps`, {
        method: "POST", headers: { authorization: `Bearer ${graphToken}`, "content-type": "application/zip" },
        body: Buffer.from(teamsAppPackage(appId, this.publicUrl)), signal: AbortSignal.timeout(30_000),
      })
      if (published.ok) {
        catalogId = (await published.json().catch(() => ({})) as Json).id
        if (typeof catalogId === "string") undo.push({ action: "remove the Teams app", url: `${graph}/appCatalogs/teamsApps/${catalogId}`, token: graphToken })
        else catalogId = undefined
      } else if (published.status !== 401 && published.status !== 403) {
        throw new MicrosoftSetupError(published.status, "add Moyai to your Teams apps", errorCode(await published.json().catch(() => ({})) as Json))
      }
      // Without Teams admin rights the admin uploads the package from Settings instead.

      await this.step(run, "Checking the bot with Microsoft")
      // Once the credentials are stored the bot must not be deleted.
      const status = await this.save(run, { clientId: appId, clientSecret, tenantId: tenant }, () => { stored = true })
      await this.publish(run, {
        id: run.id, state: "done", status: { ...status, oneClick: this.available },
        teamsUrl: catalogId ? `https://teams.microsoft.com/l/app/${encodeURIComponent(catalogId)}?tenantId=${tenant}` : null,
      }, false)
    } catch (error) {
      // Only roll back when nothing was stored, including when the database rejects the write.
      if (stored) throw error
      for (const { url, token } of undo.reverse()) {
        await this.fetcher(url, { method: "DELETE", headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) })
          .catch(() => undefined)
      }
      throw error
    }
  }

  /** A new secret can take a minute to work, so verification is retried before giving up. */
  private async save(run: Run, app: TeamsAppInput, onStored: () => void) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.teams.save(run.revision, app, { beforeStore: () => this.check(run), onStored })
      } catch (error) {
        const unverified = error instanceof WorkspaceError && error.statusCode === 400
        if (!unverified || attempt >= 12) throw error
        await this.sleep(5000)
        await this.check(run)
      }
    }
  }

  /** Retries a call Microsoft may refuse with 400/404 until a new object has replicated. */
  private async retry<T>(call: () => Promise<T>) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await call()
      } catch (error) {
        const replicating = error instanceof MicrosoftSetupError && (error.status === 400 || error.status === 404)
        if (!replicating || attempt >= 6) throw error
        await this.sleep(5000)
      }
    }
  }

  // Helpers -------------------------------------------------------------------

  private form(fields: Record<string, string>): RequestInit {
    return {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: this.clientId, ...fields }), signal: AbortSignal.timeout(30_000),
    }
  }

  private async token(tenant: string, endpoint: "devicecode" | "token", fields: Record<string, string>, action: string) {
    const response = await this.fetcher(`${login}/${encodeURIComponent(tenant)}/oauth2/v2.0/${endpoint}`, this.form(fields))
    const body = await response.json().catch(() => ({})) as Json
    if (!response.ok) throw new MicrosoftSetupError(response.status, action, errorCode(body))
    return body
  }

  private async call(token: string, method: string, url: string, body: object | undefined, action: string): Promise<Json> {
    const response = await this.fetcher(url, {
      method, signal: AbortSignal.timeout(30_000),
      headers: { authorization: `Bearer ${token}`, ...(body && { "content-type": "application/json" }) },
      ...(body && { body: JSON.stringify(body) }),
    })
    const json = await response.json().catch(() => ({})) as Json
    if (!response.ok) throw new MicrosoftSetupError(response.status, action, errorCode(json))
    return json
  }

  private async find(id: string, owner: string) {
    const run = await this.runs.get(id)
    if (!run || run.owner !== owner || run.expires < this.now()) throw new WorkspaceError("This Microsoft Teams setup has ended. Start again.", 404)
    return run
  }

  /** Whether the worker may continue. Matches find(), so work stops once the admin's page says the run has ended. */
  private live(run: Run, shared: SharedRun | undefined): shared is SharedRun {
    return !!shared && shared.owner === run.owner && shared.expires >= this.now()
  }

  /** Throws Cancelled once the run was cancelled, replaced or expired. */
  private async check(run: Run) {
    const shared = await this.runs.get(run.id)
    if (!this.live(run, shared)) throw new Cancelled()
    return shared
  }

  /** Shows a new state to every replica. Throws Cancelled if the run is gone, unless `strict` is false. */
  private async publish(run: Run, view: TeamsSetupView, strict = true) {
    let found = false
    await this.runs.update(run.id, shared => {
      found = this.live(run, shared)
      return found ? { ...shared!, view } : shared
    })
    if (!found && strict) throw new Cancelled()
  }

  private async step(run: Run, step: string) {
    await this.publish(run, { id: run.id, state: "working", step })
  }
}
