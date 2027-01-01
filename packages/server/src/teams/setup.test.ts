import assert from "node:assert/strict"
import { test } from "node:test"
import Fastify from "fastify"
import { unzipSync, strFromU8 } from "fflate"
import type { TeamsSetupView } from "@moyai/shared"
import { signSessionToken } from "../auth/auth.js"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { registerTeamsRoutes } from "../routes/teams.js"
import type { WorkspaceSessions } from "../workspace/messages.js"
import { TeamsChat } from "./index.js"
import { TeamsSetup } from "./setup.js"
import { teamsAppPackage } from "./package.js"

const setupClient = "99999999-9999-9999-9999-999999999999"
const tenant = "11111111-1111-1111-1111-111111111111"
const botAppId = "00000000-0000-0000-0000-0000000000b2"
const publicUrl = "https://moyai.example.test"
const config = loadConfig({
  MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_TEMPORAL_ENABLED: "false", MOYAI_AUTH_MODE: "dev",
  MOYAI_SESSION_SECRET: "test-only-session-secret-32-characters", MOYAI_PUBLIC_URL: publicUrl,
  MOYAI_TEAMS_SETUP_CLIENT_ID: setupClient,
})
const secrets = /graph-token|arm-token|refresh-token|new-secret|device-code-1/

interface Call { method: string; url: string; auth?: string; form?: Record<string, string>; json?: any; zip?: Uint8Array }

/** A local stand-in for Microsoft sign-in, Graph and Azure Resource Manager. */
function microsoft(options: {
  subscriptions?: { subscriptionId: string; displayName: string; state: string }[]
  catalog?: number
  channel?: number
  pendingPolls?: number
  secretWorksAfter?: number
} = {}) {
  const calls: Call[] = []
  let pending = options.pendingPolls ?? 1
  let botTokenRequests = 0
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input)
    const method = init?.method ?? "GET"
    const headers = (init?.headers ?? {}) as Record<string, string>
    const call: Call = { method, url, auth: headers.authorization }
    if (init?.body instanceof URLSearchParams) call.form = Object.fromEntries(init.body)
    else if (headers["content-type"] === "application/zip") call.zip = new Uint8Array(init!.body as Buffer)
    else if (typeof init?.body === "string") call.json = JSON.parse(init.body)
    calls.push(call)
    const json = (body: object, status = 200) => Response.json(body, { status })

    if (url === "https://login.microsoftonline.com/organizations/oauth2/v2.0/devicecode") {
      return json({ device_code: "device-code-1", user_code: "ABCD-EFGH", verification_uri: "https://microsoft.com/devicelogin", expires_in: 900, interval: 5 })
    }
    if (url.startsWith("https://login.microsoftonline.com/")) {
      const grant = call.form?.grant_type
      if (grant === "urn:ietf:params:oauth:grant-type:device_code") {
        if (pending-- > 0) return json({ error: "authorization_pending", error_description: "AADSTS70016: pending" }, 400)
        return json({ access_token: "graph-token", refresh_token: "refresh-token", expires_in: 3600 })
      }
      if (grant === "refresh_token") return json({ access_token: "arm-token", refresh_token: "refresh-token-2", expires_in: 3600 })
      // The bot's own client credentials, when Moyai verifies the new secret.
      botTokenRequests++
      if (botTokenRequests < (options.secretWorksAfter ?? 1)) return json({ error: "invalid_client", error_codes: [7000215] }, 401)
      return json({ access_token: "bot-token", expires_in: 3600 })
    }
    if (url === "https://graph.microsoft.com/v1.0/organization?$select=id") return json({ value: [{ id: tenant }] })
    if (url.startsWith("https://management.azure.com/subscriptions?")) {
      return json({ value: options.subscriptions ?? [{ subscriptionId: "sub-1", displayName: "Engineering", state: "Enabled" }] })
    }
    if (method === "DELETE") return new Response(null, { status: 204 })
    if (url === "https://graph.microsoft.com/v1.0/applications") return json({ id: "object-1", appId: botAppId }, 201)
    if (url.endsWith("/addPassword")) return json({ secretText: "new-secret", keyId: "key-1" })
    if (url.endsWith("/servicePrincipals")) return json({ id: "sp-1", appId: botAppId }, 201)
    if (url.includes("/providers/Microsoft.BotService/register")) return json({ registrationState: "Registered" })
    if (url.includes("/resourcegroups/moyai")) return method === "GET" ? json({ error: { code: "ResourceGroupNotFound" } }, 404) : json({ name: "moyai" }, 201)
    if (url.includes("/channels/MsTeamsChannel")) {
      return options.channel ? json({ error: { code: "BadRequest", message: "secret-looking text" } }, options.channel) : json({})
    }
    if (url.includes("/botServices/")) return json({}, 201)
    if (url === "https://graph.microsoft.com/v1.0/appCatalogs/teamsApps") {
      return options.catalog ? json({ error: { code: "Forbidden" } }, options.catalog) : json({ id: "catalog-app-1", externalId: botAppId }, 201)
    }
    return new Response("not found", { status: 404 })
  }
  return { fetcher, calls }
}

const tick = () => new Promise<void>(resolve => setTimeout(resolve, 1))

function setupWith(ms: Pick<ReturnType<typeof microsoft>, "fetcher">) {
  const store = new MemoryStore()
  const teams = new TeamsChat(undefined, store, config, {} as WorkspaceSessions, {}, ms.fetcher)
  const replica = () => new TeamsSetup(teams, { clientId: setupClient, publicUrl, fetch: ms.fetcher, sleep: async () => {}, pause: tick })
  const setup = replica()
  /** Polls like the admin's page until the run needs the admin or ends. */
  const settle = async (id: string, owner = "admin-1", on = setup) => {
    let view: TeamsSetupView
    for (let i = 0; ; i++) {
      view = await on.view(id, owner)
      assert.doesNotMatch(JSON.stringify(view), secrets)
      if (view.state !== "sign_in" && view.state !== "working") return view
      assert.ok(i < 500, "setup didn't settle")
      await tick()
    }
  }
  return { teams, setup, settle, replica }
}

const provisioning = (calls: Call[]) => calls
  .filter(call => !call.url.startsWith("https://login.microsoftonline.com/"))
  .map(call => `${call.method} ${call.url.replace(/botServices\/moyai-[0-9a-f]+/, "botServices/moyai-x")}`)

test("Teams setup: device code sign-in, then the bot is created, published and saved", async () => {
  const ms = microsoft({ pendingPolls: 2 })
  const { teams, setup, settle } = setupWith(ms)
  try {
    const started = await setup.start("admin-1", null)
    assert.equal(started.state, "sign_in")
    assert.ok(started.state === "sign_in" && started.userCode === "ABCD-EFGH" && started.verificationUri === "https://microsoft.com/devicelogin")
    assert.doesNotMatch(JSON.stringify(started), secrets)
    const device = ms.calls[0]
    assert.deepEqual(device.form, { client_id: setupClient, scope: "https://graph.microsoft.com/.default offline_access" })

    const polls = () => ms.calls.filter(call => call.form?.grant_type === "urn:ietf:params:oauth:grant-type:device_code").length
    await assert.rejects(setup.view(started.id, "another-admin"), /has ended/)

    const done = await settle(started.id)
    assert.equal(done.state, "done", JSON.stringify(done))
    if (done.state !== "done") return
    assert.equal(done.teamsUrl, `https://teams.microsoft.com/l/app/catalog-app-1?tenantId=${tenant}`)
    assert.equal(done.status.clientId, botAppId)
    assert.equal(done.status.tenantId, tenant)
    assert.ok(done.status.revision)
    assert.equal(polls(), 3, "pending twice, then signed in")

    // The ARM token comes from the same sign-in.
    const refresh = ms.calls.find(call => call.form?.grant_type === "refresh_token")!
    assert.equal(refresh.url, `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`)
    assert.deepEqual(refresh.form, {
      client_id: setupClient, grant_type: "refresh_token", refresh_token: "refresh-token",
      scope: "https://management.azure.com/user_impersonation offline_access",
    })

    const sub = "https://management.azure.com/subscriptions/sub-1"
    const bot = `${sub}/resourceGroups/moyai/providers/Microsoft.BotService/botServices/moyai-x`
    assert.deepEqual(provisioning(ms.calls), [
      "GET https://graph.microsoft.com/v1.0/organization?$select=id",
      "GET https://management.azure.com/subscriptions?api-version=2022-12-01",
      "POST https://graph.microsoft.com/v1.0/applications",
      "POST https://graph.microsoft.com/v1.0/applications/object-1/addPassword",
      "POST https://graph.microsoft.com/v1.0/servicePrincipals",
      `POST ${sub}/providers/Microsoft.BotService/register?api-version=2021-04-01`,
      `GET ${sub}/resourcegroups/moyai?api-version=2021-04-01`,
      `PUT ${sub}/resourcegroups/moyai?api-version=2021-04-01`,
      `PUT ${bot}?api-version=2022-09-15`,
      `PUT ${bot}/channels/MsTeamsChannel?api-version=2022-09-15`,
      "POST https://graph.microsoft.com/v1.0/appCatalogs/teamsApps",
    ])
    const body = (fragment: string, method = "POST") => ms.calls.find(call => call.method === method && call.url.includes(fragment))!
    assert.deepEqual(body("/v1.0/applications").json, { displayName: "Moyai", signInAudience: "AzureADMyOrg" })
    assert.deepEqual(body("/servicePrincipals").json, { appId: botAppId })
    assert.equal(body("/v1.0/applications").auth, "Bearer graph-token")
    const registered = ms.calls.find(call => call.method === "PUT" && /botServices\/moyai-[0-9a-f]{12}\?/.test(call.url))!
    assert.equal(registered.auth, "Bearer arm-token")
    assert.deepEqual(registered.json, {
      location: "global", kind: "azurebot", sku: { name: "F0" },
      properties: {
        displayName: "Moyai", endpoint: "https://moyai.example.test/hooks/teams/messages",
        msaAppId: botAppId, msaAppType: "SingleTenant", msaAppTenantId: tenant,
      },
    })
    assert.deepEqual(body("/channels/MsTeamsChannel", "PUT").json, {
      location: "global", properties: { channelName: "MsTeamsChannel", properties: { isEnabled: true } },
    })
    const manifest = JSON.parse(strFromU8(unzipSync(body("/appCatalogs/teamsApps").zip!)["manifest.json"]))
    assert.equal(manifest.id, botAppId)
    assert.equal(manifest.bots[0].botId, botAppId)
    assert.deepEqual(manifest.validDomains, ["moyai.example.test"])

    // The bot's secret was verified with Microsoft and saved, so the running server answers as it.
    const verify = ms.calls.find(call => call.form?.grant_type === "client_credentials")!
    assert.equal(verify.url, `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`)
    assert.equal(verify.form?.client_id, botAppId)
    assert.equal((await teams.status()).clientId, botAppId)
    assert.ok(await teams.currentInstallation())
  } finally {
    await teams.close()
  }
})

test("Teams setup: without Teams admin rights the app isn't published, and the package is offered instead", async () => {
  const ms = microsoft({ catalog: 403, secretWorksAfter: 3 })
  const { teams, setup, settle } = setupWith(ms)
  try {
    const done = await settle((await setup.start("admin-1", null)).id)
    assert.ok(done.state === "done", JSON.stringify(done))
    assert.equal(done.teamsUrl, null)
    assert.equal((await teams.status()).clientId, botAppId, "the bot is saved; only the catalog step needs the admin")
    assert.equal(ms.calls.filter(call => call.method === "DELETE").length, 0)
    assert.equal(ms.calls.filter(call => call.form?.grant_type === "client_credentials").length, 3, "a fresh secret is retried until it works")
  } finally {
    await teams.close()
  }
})

test("Teams setup: a failure midway removes what was created and saves nothing", async () => {
  const ms = microsoft({ channel: 400 })
  const { teams, setup, settle } = setupWith(ms)
  try {
    const failed = await settle((await setup.start("admin-1", null)).id)
    assert.ok(failed.state === "failed")
    assert.equal(failed.error, "Microsoft returned 400 (BadRequest) while trying to turn on the Microsoft Teams channel.")
    assert.equal((await teams.status()).revision, null)
    const deleted = ms.calls.filter(call => call.method === "DELETE").map(call => call.url.replace(/moyai-[0-9a-f]+/, "moyai-x"))
    assert.deepEqual(deleted, [
      "https://management.azure.com/subscriptions/sub-1/resourceGroups/moyai/providers/Microsoft.BotService/botServices/moyai-x?api-version=2022-09-15",
      "https://graph.microsoft.com/v1.0/applications/object-1",
    ])
    assert.equal(ms.calls.some(call => call.url.includes("appCatalogs")), false)
  } finally {
    await teams.close()
  }
})

test("Teams setup: with several subscriptions the admin picks one; with none, setup explains why", async () => {
  const ms = microsoft({ subscriptions: [
    { subscriptionId: "sub-1", displayName: "Engineering", state: "Enabled" },
    { subscriptionId: "sub-2", displayName: "Sandbox", state: "Enabled" },
    { subscriptionId: "sub-3", displayName: "Old", state: "Disabled" },
  ] })
  const { teams, setup, settle } = setupWith(ms)
  try {
    const { id } = await setup.start("admin-1", null)
    const choose = await settle(id)
    assert.deepEqual(choose, { id, state: "choose_subscription", subscriptions: [{ id: "sub-1", name: "Engineering" }, { id: "sub-2", name: "Sandbox" }] })
    await assert.rejects(setup.chooseSubscription(id, "admin-1", "sub-3"), /Choose one of your Azure subscriptions/)
    await setup.chooseSubscription(id, "admin-1", "sub-2")
    const done = await settle(id)
    assert.equal(done.state, "done")
    assert.ok(ms.calls.some(call => call.url.startsWith("https://management.azure.com/subscriptions/sub-2/resourceGroups/moyai/")))
  } finally {
    await teams.close()
  }

  const none = setupWith(microsoft({ subscriptions: [] }))
  const failed = await none.settle((await none.setup.start("admin-1", null)).id)
  assert.ok(failed.state === "failed" && /no active Azure subscription/.test(failed.error))
  await none.teams.close()
})

test("Teams setup: declined or expired sign-in ends the run", async () => {
  const ms = microsoft()
  const declined: typeof fetch = async (input, init) => init?.body instanceof URLSearchParams && init.body.get("device_code")
    ? Response.json({ error: "authorization_declined" }, { status: 400 }) : ms.fetcher(input, init)
  const { teams, setup, settle } = setupWith({ ...ms, fetcher: declined })
  const unused = new TeamsSetup(teams, { clientId: "", publicUrl, fetch: declined })
  try {
    const failed = await settle((await setup.start("admin-1", null)).id)
    assert.deepEqual(failed.state === "failed" && failed.error, "Microsoft sign-in was cancelled. Start again.")
    assert.equal(unused.available, false)
    await assert.rejects(unused.start("admin-1", null), /isn't available on this server/)
    assert.equal(new TeamsSetup(teams, { clientId: setupClient, publicUrl: "http://localhost:3000" }).available, false)
  } finally {
    await teams.close()
  }
})

test("Teams setup: another replica can show, continue and cancel a run", async () => {
  const ms = microsoft({ subscriptions: [
    { subscriptionId: "sub-1", displayName: "Engineering", state: "Enabled" },
    { subscriptionId: "sub-2", displayName: "Sandbox", state: "Enabled" },
  ] })
  const { teams, setup, settle, replica } = setupWith(ms)
  const other = replica()
  try {
    const { id } = await setup.start("admin-1", null)
    assert.equal((await other.view(id, "admin-1")).state, "sign_in")
    assert.equal((await settle(id, "admin-1", other)).state, "choose_subscription")
    await other.chooseSubscription(id, "admin-1", "sub-2")
    const done = await settle(id, "admin-1", other)
    assert.equal(done.state, "done", JSON.stringify(done))
    assert.equal((await teams.status()).clientId, botAppId)

    const next = await setup.start("admin-1", (await teams.status()).revision)
    await other.cancel(next.id, "admin-1")
    await assert.rejects(setup.view(next.id, "admin-1"), /has ended/)
  } finally {
    await teams.close()
  }
})

test("Teams setup: cancelling while Microsoft finishes sign-in creates and saves nothing", async () => {
  const ms = microsoft({ pendingPolls: 0 })
  let release!: () => void
  const released = new Promise<void>(resolve => { release = resolve })
  let signingIn!: () => void
  const inFlight = new Promise<void>(resolve => { signingIn = resolve })
  const held: typeof fetch = async (input, init) => {
    if (init?.body instanceof URLSearchParams && init.body.get("device_code")) { signingIn(); await released }
    return ms.fetcher(input, init)
  }
  const { teams, setup } = setupWith({ fetcher: held })
  try {
    const { id } = await setup.start("admin-1", null)
    await inFlight
    await setup.cancel(id, "admin-1")
    release()
    for (let i = 0; i < 20; i++) await tick()
    assert.equal(ms.calls.some(call => call.url.startsWith("https://graph.microsoft.com/")), false)
    assert.equal((await teams.status()).revision, null)
    await assert.rejects(setup.view(id, "admin-1"), /has ended/)
  } finally {
    await teams.close()
  }
})

test("Teams setup: starting again stops the earlier run and rolls back what it created", async () => {
  const ms = microsoft({ pendingPolls: 0 })
  let release!: () => void
  const released = new Promise<void>(resolve => { release = resolve })
  let creating!: () => void
  const inFlight = new Promise<void>(resolve => { creating = resolve })
  let first = true
  const held: typeof fetch = async (input, init) => {
    if (first && String(input).endsWith("/servicePrincipals")) { first = false; creating(); await released }
    return ms.fetcher(input, init)
  }
  const { teams, setup, settle } = setupWith({ fetcher: held })
  try {
    const old = await setup.start("admin-1", null)
    await inFlight
    const fresh = await setup.start("admin-1", null)
    release()
    await assert.rejects(setup.view(old.id, "admin-1"), /has ended/)
    const done = await settle(fresh.id)
    assert.equal(done.state, "done", JSON.stringify(done))
    assert.deepEqual(ms.calls.filter(call => call.method === "DELETE").map(call => call.url), ["https://graph.microsoft.com/v1.0/applications/object-1"])
    assert.equal(ms.calls.filter(call => call.method === "POST" && call.url.endsWith("/v1.0/applications")).length, 2)
  } finally {
    await teams.close()
  }
})

test("Teams setup: a bot whose credentials were saved isn't rolled back when a later read fails", async () => {
  const ms = microsoft({ pendingPolls: 0 })
  const { teams, setup, settle } = setupWith(ms)
  const status = teams.status.bind(teams)
  let saved = false
  const save = teams.save.bind(teams)
  teams.save = async (revision, app, hooks) => { saved = true; return save(revision, app, hooks) }
  teams.status = async () => { if (saved) throw new Error("database unavailable"); return status() }
  try {
    const failed = await settle((await setup.start("admin-1", null)).id)
    assert.equal(failed.state, "failed")
    assert.equal(ms.calls.filter(call => call.method === "DELETE").length, 0)
    teams.status = status
    assert.equal((await teams.status()).clientId, botAppId)
  } finally {
    await teams.close()
  }
})

test("Teams setup: a credential write the database rejects still removes what was created", async () => {
  const ms = microsoft({ pendingPolls: 0 })
  const { teams, setup, settle } = setupWith(ms)
  teams.save = async () => { throw new Error("database unavailable") }
  try {
    const failed = await settle((await setup.start("admin-1", null)).id)
    assert.equal(failed.state, "failed")
    const deleted = ms.calls.filter(call => call.method === "DELETE").map(call => call.url.replace(/moyai-[0-9a-f]+/, "moyai-x"))
    assert.ok(deleted.includes("https://graph.microsoft.com/v1.0/applications/object-1"), JSON.stringify(deleted))
    assert.ok(deleted.some(url => url.includes("botServices/moyai-x")), JSON.stringify(deleted))
  } finally {
    await teams.close()
  }
})

for (const ending of ["cancelled", "expired"] as const) {
  for (const at of ["/servicePrincipals", "client_credentials"]) {
    test(`Teams setup: a run ${ending} during ${at} is rolled back and never saved`, async () => {
      const ms = microsoft({ pendingPolls: 0 })
      let release!: () => void
      const released = new Promise<void>(resolve => { release = resolve })
      let reached!: () => void
      const inFlight = new Promise<void>(resolve => { reached = resolve })
      const held: typeof fetch = async (input, init) => {
        const grant = init?.body instanceof URLSearchParams ? init.body.get("grant_type") : undefined
        if (String(input).endsWith(at) || grant === at) { reached(); await released }
        return ms.fetcher(input, init)
      }
      const { teams } = setupWith({ fetcher: held })
      let now = Date.now()
      const setup = new TeamsSetup(teams, { clientId: setupClient, publicUrl, fetch: held, sleep: async () => {}, pause: tick, now: () => now })
      try {
        const { id } = await setup.start("admin-1", null)
        await inFlight
        if (ending === "cancelled") await setup.cancel(id, "admin-1")
        else now += 31 * 60_000
        await assert.rejects(setup.view(id, "admin-1"), /has ended/)
        release()
        const removed = () => ms.calls.some(call => call.method === "DELETE" && call.url.endsWith("/applications/object-1"))
        for (let i = 0; i < 200 && !removed(); i++) await tick()
        assert.ok(removed(), "the Entra app is removed")
        assert.equal((await teams.status()).revision, null)
      } finally {
        await teams.close()
      }
    })
  }
}

test("Teams setup routes: a refused sign-in names Microsoft's error", async () => {
  const refused: typeof fetch = async () => Response.json({ error: "unauthorized_client", error_description: "private text" }, { status: 400 })
  const teams = new TeamsChat(undefined, new MemoryStore(), config, {} as WorkspaceSessions, {}, refused)
  const app = Fastify()
  registerTeamsRoutes(app, config, teams, { fetch: refused, sleep: async () => {}, pause: tick })
  try {
    const response = await app.inject({
      method: "POST", url: "/api/admin/integrations/teams/setup", payload: { revision: null },
      headers: { authorization: `Bearer ${signSessionToken({
        id: "admin-1", subject: "admin", teamId: "team", name: "admin", email: "admin@example.test", role: "admin",
      }, config.sessionSecret)}` },
    })
    assert.equal(response.statusCode, 502)
    assert.equal(response.json().error, "Microsoft returned 400 (unauthorized_client) while trying to start Microsoft sign-in.")
  } finally {
    await teams.close()
    await app.close()
  }
})

test("Teams setup routes: admins only; start, poll, package download", async () => {
  const ms = microsoft({ pendingPolls: 0 })
  const store = new MemoryStore()
  const teams = new TeamsChat(undefined, store, config, {} as WorkspaceSessions, {}, ms.fetcher)
  const app = Fastify()
  registerTeamsRoutes(app, config, teams, { fetch: ms.fetcher, sleep: async () => {}, pause: tick })
  const session = (role: "admin" | "member") => `Bearer ${signSessionToken({
    id: `${role}-1`, subject: role, teamId: "team", name: role, email: `${role}@example.test`, role,
  }, config.sessionSecret)}`
  const call = (method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: object, authorization = session("admin")) =>
    app.inject({ method, url: `/api/admin/integrations/teams${url}`, headers: { authorization }, ...(payload && { payload }) })
  try {
    assert.equal((await call("GET", "")).json().oneClick, true)
    assert.equal((await call("POST", "/setup", { revision: null }, session("member"))).statusCode, 403)
    assert.equal((await call("GET", "/package")).statusCode, 409)
    const started = await call("POST", "/setup", { revision: null })
    assert.equal(started.statusCode, 200, started.body)
    assert.equal(started.json().userCode, "ABCD-EFGH")
    assert.doesNotMatch(started.body, secrets)
    let view = started.json()
    for (let i = 0; i < 200 && (view.state === "sign_in" || view.state === "working"); i++) {
      await new Promise(resolve => setTimeout(resolve, 5))
      const polled = await call("GET", `/setup/${view.id}`)
      assert.doesNotMatch(polled.body, secrets)
      view = polled.json()
    }
    assert.equal(view.state, "done", JSON.stringify(view))
    assert.equal((await call("GET", "")).json().clientId, botAppId)
    const staleStart = await call("POST", "/setup", { revision: null })
    assert.equal(staleStart.statusCode, 409)
    assert.match(staleStart.json().error, /Microsoft Teams settings changed/)
    assert.equal((await call("GET", `/setup/${view.id}`)).json().state, "done")
    const zip = await call("GET", "/package")
    assert.equal(zip.headers["content-type"], "application/zip")
    assert.equal(JSON.parse(strFromU8(unzipSync(zip.rawPayload)["manifest.json"])).id, botAppId)
    assert.equal((await call("GET", `/setup/${view.id}`, undefined, session("member"))).statusCode, 403)
    assert.equal((await call("DELETE", `/setup/${view.id}`)).statusCode, 204)
    assert.equal((await call("GET", `/setup/${view.id}`)).statusCode, 404)
  } finally {
    await teams.close()
    await app.close()
  }
})

test("Teams app package: manifest and icons for the bot", () => {
  const files = unzipSync(teamsAppPackage(botAppId, `${publicUrl}/`))
  assert.deepEqual(Object.keys(files).sort(), ["color.png", "manifest.json", "outline.png"])
  const manifest = JSON.parse(strFromU8(files["manifest.json"]))
  assert.equal(manifest.webApplicationInfo.id, botAppId)
  assert.equal(manifest.developer.privacyUrl, publicUrl)
  // Teams rejects the upload ("UnableToParseTeamsAppManifest") when channel message access comes without this.
  assert.equal(manifest.supportsChannelFeatures, "tier1")
  assert.equal(manifest.manifestVersion, "1.25")
  // PNG signature.
  assert.deepEqual([...files["color.png"].subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47])
})

test("Teams app package: each later download is a higher version Teams accepts", () => {
  const versions = ["2026-12-30T00:00:00Z", "2026-12-30T00:00:09Z", "2026-12-30T09:05:01Z", "2026-12-30T23:59:59Z", "2027-01-01T00:00:00Z"].map(at =>
    JSON.parse(strFromU8(unzipSync(teamsAppPackage(botAppId, publicUrl, new Date(at)))["manifest.json"])).version as string)
  assert.deepEqual(versions, ["1.20261230.0", "1.20261230.9", "1.20261230.32701", "1.20261230.86399", "1.20270101.0"])
  // The version pattern in the manifest v1.25 schema.
  for (const version of versions) assert.match(version, /^([0-9]|[1-9]+[0-9]*)\.([0-9]|[1-9]+[0-9]*)\.([0-9]|[1-9]+[0-9]*)$/)
  // The version only follows the clock: the same second gives the same version, and an earlier time a lower one.
  const at = (time: string) => JSON.parse(strFromU8(unzipSync(teamsAppPackage(botAppId, publicUrl, new Date(time)))["manifest.json"])).version as string
  assert.equal(at("2026-12-30T09:05:01.100Z"), at("2026-12-30T09:05:01.900Z"))
  assert.equal(at("2026-12-30T09:05:00Z"), "1.20261230.32700")
})
