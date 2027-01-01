import { describe, it } from "node:test"
import { randomUUID } from "node:crypto"
import { MemoryStore, PostgresStore } from "../db/store.js"
import assert from "node:assert/strict"
import { ApprovalSchema, RunSchema, botAvatarPresets, type RunnerTurnRequest, type Session } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { internalMcpAccess } from "../runtime/delegation-access.js"
import { createServer } from "../index.js"
import { WarmEndpointPoolProvider } from "../runtime/opensandbox.js"
import { taskFollowupPrefix, wakePrefix } from "../runtime/tasks.js"
import { BotPolicy } from "../runtime/bot-policy.js"
import { AutomationScheduler } from "./automations.js"
import { resultSummary } from "./bots.js"
import { groupsKey } from "../auth/saved-groups.js"
import { signSessionToken, type AuthUser } from "../auth/auth.js"
import { DISABLED_HARNESSES_KEY } from "../harness-policy.js"
import { botStore } from "../plugins/bots/store.js"

function fixture() {
  return createServer({
    config: loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false" }),
    sandboxes: new WarmEndpointPoolProvider([]),
  })
}

describe("bot customization and delegation", () => {
  it("shares a team bot whose SSO owner signs in with a team-scoped identity", async t => {
    const config = loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false" })
    const { app, store, close } = await createServer({ config, sandboxes: new WarmEndpointPoolProvider([]) })
    t.after(close)
    const owner = { id: "oidc-owner-alpha", subject: "oidc-owner", email: "owner@example.test", name: "Owner", teamId: "alpha", role: "member" } satisfies AuthUser
    type SsoUser = AuthUser & { subject: string }
    const teammate = { ...owner, id: "oidc-teammate-alpha", subject: "oidc-teammate", email: "teammate@example.test" }
    const other = { ...owner, id: "oidc-other-beta", subject: "oidc-other", email: "other@example.test", teamId: "beta" }
    const now = new Date().toISOString()
    const add = (user: SsoUser) => store.createUser({
      ...user, id: user.subject, passwordHash: null, disabled: false, sessionEpoch: 0,
      grantIds: [user.id], createdAt: now, lastSignInAt: null,
    })
    await add(owner)
    await add(teammate)
    const call = (user: SsoUser, method: "GET" | "POST" | "PATCH", url: string, payload?: object) =>
      app.inject({ method, url, headers: { authorization: `Bearer ${signSessionToken(user, config.sessionSecret)}` }, payload })
    assert.equal(await store.getUser(owner.id), null)
    assert.equal((await call(owner, "GET", "/api/bots")).json().canShareWithTeam, false)
    await add(other)
    assert.equal((await call(owner, "GET", "/api/bots")).json().canShareWithTeam, true)
    const created = await call(owner, "POST", "/api/bots", { name: "Team scout" })
    assert.equal(created.statusCode, 201)
    const { bot } = created.json()
    const path = `/api/bots/${bot.id}`
    assert.equal((await call(owner, "PATCH", path, { visibility: "team" })).statusCode, 200)
    assert.equal((await call(teammate, "GET", "/api/bots")).json().bots[0].id, bot.id)
    assert.equal((await call(teammate, "POST", path + "/chat")).statusCode, 200)
    assert.equal((await call(other, "GET", path)).statusCode, 404)
    await store.updateUser(owner.subject, { disabled: true })
    assert.equal((await call(teammate, "GET", path)).statusCode, 404)
  })

  it("defaults to private and only shares discovery and chat within the selected audience", async t => {
    const config = loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false" })
    const { app, store, close } = await createServer({ config, sandboxes: new WarmEndpointPoolProvider([]) })
    t.after(close)
    const accounts = [
      { id: "owner", teamId: "alpha", role: "member" },
      { id: "teammate", teamId: "alpha", role: "member" },
      { id: "other", teamId: "beta", role: "admin" },
      { id: "unteamed", teamId: null, role: "member" },
    ] as const
    const now = new Date().toISOString()
    const users = accounts.map(account => ({ ...account, email: `${account.id}@example.test`, name: account.id }))
    async function addUser(user: typeof users[number]) {
      await store.createUser({ ...user, passwordHash: null, disabled: false, sessionEpoch: 0, grantIds: [], createdAt: now, lastSignInAt: null })
    }
    const [owner, teammate, other, unteamed] = users
    await addUser(owner)
    await addUser(teammate)
    const call = (user: typeof owner, method: "GET" | "POST" | "PATCH" | "DELETE", url: string, payload?: object) =>
      app.inject({ method, url, headers: { authorization: `Bearer ${signSessionToken(user, config.sessionSecret)}` }, payload })
    const created = await call(owner, "POST", "/api/bots", { name: "Scout", systemPrompt: "Owner instructions" })
    assert.equal(created.statusCode, 201)
    const { bot } = created.json()
    assert.equal(bot.visibility, "private")
    assert.deepEqual(bot.mcpAccess, [])
    const botPath = `/api/bots/${bot.id}`
    assert.equal((await call(owner, "GET", "/api/bots")).json().canShareWithTeam, false)
    assert.equal((await call(owner, "PATCH", botPath, { visibility: "team" })).statusCode, 400)
    await addUser(unteamed)
    assert.equal((await call(owner, "GET", "/api/bots")).json().canShareWithTeam, true)
    assert.equal((await call(unteamed, "GET", "/api/bots")).json().canShareWithTeam, false)
    const teamlessBot = (await call(unteamed, "POST", "/api/bots", { name: "Teamless Scout" })).json().bot
    const teamlessPath = `/api/bots/${teamlessBot.id}`
    assert.equal((await call(unteamed, "PATCH", teamlessPath, { visibility: "team" })).statusCode, 400)
    assert.equal((await call(unteamed, "GET", teamlessPath)).json().bot.visibility, "private")
    assert.deepEqual((await call(teammate, "GET", "/api/bots")).json().bots, [])
    for (const suffix of ["", "/activity", "/slack"]) {
      assert.equal((await call(teammate, "GET", botPath + suffix)).statusCode, 404)
    }
    assert.equal((await call(teammate, "POST", botPath + "/chat")).statusCode, 404)
    const ownerChat = (await call(owner, "POST", botPath + "/chat")).json().session
    const mcpAccess = [{ serverId: "drive", tools: ["drive-read"] }]
    assert.equal((await call(owner, "PATCH", botPath, { visibility: "team", mcpAccess })).statusCode, 200)
    assert.deepEqual((await call(owner, "GET", botPath)).json().bot.mcpAccess, mcpAccess)
    assert.equal((await call(teammate, "GET", "/api/bots")).json().bots[0].id, bot.id)
    assert.equal((await call(teammate, "GET", "/api/bots")).json().bots[0].mcpAccess, undefined)
    assert.equal((await call(teammate, "GET", botPath)).json().bot.mcpAccess, undefined)
    assert.equal((await call(teammate, "PATCH", botPath, { mcpAccess: "all" })).statusCode, 404)
    assert.equal((await call(teammate, "GET", botPath)).json().bot.systemPrompt, "")
    await addUser(other)
    for (const user of [other, unteamed]) {
      assert.ok(!(await call(user, "GET", "/api/bots")).json().bots.some((listed: { id: string }) => listed.id === bot.id))
      assert.equal((await call(user, "POST", botPath + "/chat")).statusCode, 404)
    }
    assert.equal((await call(owner, "PATCH", botPath, { visibility: "organization" })).statusCode, 200)
    for (const user of [teammate, other, unteamed]) {
      const opened = await call(user, "POST", botPath + "/chat")
      assert.equal(opened.statusCode, 200, opened.body)
      assert.notEqual(opened.json().session.id, ownerChat.id)
      assert.equal((await call(user, "GET", `/api/sessions/${ownerChat.id}`)).statusCode, 404)
      assert.equal((await call(user, "GET", botPath + "/activity")).json().workCount, 0)
      assert.equal((await call(user, "PATCH", botPath, { enabled: false })).statusCode, 404)
      assert.equal((await call(user, "DELETE", botPath)).statusCode, 404)
      assert.equal((await call(user, "POST", botPath + "/delegate", { prompt: "Check work" })).statusCode, 404)
      assert.equal((await call(user, "POST", "/api/sessions", { botId: bot.id })).statusCode, 404)
      assert.equal((await call(user, "POST", "/api/automations", { name: "Daily", prompt: "Brief", botId: bot.id, cronExpression: "0 9 * * *" })).statusCode, 404)
    }
    assert.equal((await call(owner, "PATCH", botPath, { visibility: "private" })).statusCode, 200)
    const formerChat = (await store.listSessions(teammate.id))[0]
    assert.equal((await call(teammate, "POST", `/api/sessions/${formerChat.id}/messages`, { content: "Review this" })).statusCode, 404)
  })

  it("ends a team bot's old chats when the person moves to another team", async t => {
    const { app, config, store, orchestrator, close } = await fixture()
    t.after(close)
    const now = new Date().toISOString()
    // Single sign-on gives a person one sign-in ID per team and one directory row.
    const person = async (id: string, teamId: string, signInId = id) => {
      const account = { id: signInId, email: `${id}@example.org`, name: id, role: "member", teamId } satisfies AuthUser
      await store.createUser({
        ...account, id, passwordHash: null, disabled: false, sessionEpoch: 0,
        grantIds: signInId === id ? [] : [signInId], createdAt: now, lastSignInAt: null,
      })
      return account
    }
    const [owner, mover, stayer, leaver, other] = [await person("owner", "alpha"), await person("mover", "alpha", "mover-alpha"),
      await person("stayer", "alpha"), await person("leaver", "alpha"), await person("other", "beta")]
    const call = (as: AuthUser, method: "GET" | "POST" | "PATCH", url: string, payload?: object) => app.inject({
      method, url, headers: { authorization: `Bearer ${signSessionToken(as, config.sessionSecret)}` }, payload,
    })
    const share = async (as: AuthUser, name: string) => {
      const { bot } = (await call(as, "POST", "/api/bots", { name })).json()
      assert.equal((await call(as, "PATCH", `/api/bots/${bot.id}`, { visibility: "team" })).statusCode, 200)
      return bot
    }
    const [bot, betaBot] = [await share(owner, "Scout"), await share(other, "Beta scout")]
    const open = async (as: AuthUser): Promise<Session> => (await call(as, "POST", `/api/bots/${bot.id}/chat`)).json().session
    const [old, kept, left] = [await open(mover), await open(stayer), await open(leaver)]
    const switchModel = (as: AuthUser, chat: Session, modelId: string) =>
      call(as, "POST", `/api/sessions/${chat.id}/switch-harness`, { harnessId: chat.harnessId, modelId })
    assert.ok(await BotPolicy.load(store, old), "a teammate can use it")
    assert.equal((await switchModel(mover, old, "first-model")).statusCode, 200)

    await store.updateUser("mover", { teamId: "beta" })
    // The chat keeps the team it was started in, so the check must not rely on it.
    assert.equal((await store.getSession(old.id))?.teamId, "alpha")
    assert.equal(await BotPolicy.load(store, old), undefined)
    await assert.rejects(orchestrator.startTurn({ sessionId: old.id, userId: mover.id, prompt: "still there?" }), /Bot not found/)
    assert.equal((await switchModel(mover, old, "second-model")).statusCode, 404)
    assert.deepEqual(await store.listRuns(old.id), [])
    assert.equal((await call(mover, "GET", `/api/bots/${betaBot.id}`)).statusCode, 404, "the old sign-in does not gain the new team's bots")
    await store.updateUser(leaver.id, { teamId: null })
    assert.equal(await BotPolicy.load(store, left), undefined, "a person with no team does not keep the chat's team")

    assert.ok(await BotPolicy.load(store, kept), "someone still on the team keeps their chat")
    assert.equal((await switchModel(stayer, kept, "second-model")).statusCode, 200)
    const unlisted = { ...stayer, id: "unlisted", email: "unlisted@example.org" }
    assert.equal(await store.getUser(unlisted.id), null)
    assert.equal((await call(unlisted, "GET", `/api/bots/${bot.id}`)).statusCode, 200, "a sign-in with no directory row keeps its own team")
  })

  it("grants private chat to a verified directory user across SSO sign-ins and revokes existing chats", async t => {
    const { app, config, store, close } = await fixture()
    t.after(close)
    const owner: AuthUser = { id: "owner", email: "owner@example.org", name: "Owner", role: "member", teamId: null }
    const guest = { ...owner, id: "guest", email: "guest@example.org" }
    const other = { ...owner, id: "other", email: "other@example.org", role: "admin" as const }
    for (const user of [owner, guest, other]) {
      await store.createUser({
        ...user, passwordHash: null, emailVerified: user !== other, disabled: false, sessionEpoch: 0,
        grantIds: [`${user.id}-team`], createdAt: new Date().toISOString(), lastSignInAt: null,
      })
    }
    const call = (user: AuthUser, method: "GET" | "POST" | "PATCH", url: string, payload?: object) => app.inject({
      method, url, headers: { authorization: `Bearer ${signSessionToken(user, config.sessionSecret)}` }, payload,
    })
    const { bot } = (await call(owner, "POST", "/api/bots", { name: "Scout", systemPrompt: "Private" })).json()
    const path = `/api/bots/${bot.id}`
    const invite = (addEmail: string) => call(owner, "PATCH", path, { chatAccess: { addEmail } })
    for (const email of [owner.email, other.email, "unknown@example.org"]) assert.equal((await invite(email)).statusCode, 400)
    assert.equal((await call(owner, "PATCH", path, { chatGuests: [other] })).statusCode, 400)
    assert.equal((await invite(" GUEST@example.org ")).statusCode, 200)
    assert.deepEqual((await invite(guest.email)).json().bot.chatGuests, [{ userId: guest.id, email: guest.email }])
    const signedIn = { ...guest, id: "guest-team" }
    const [shared] = (await call(signedIn, "GET", "/api/bots")).json().bots
    assert.equal(shared.systemPrompt, "")
    assert.equal(shared.chatGuests, undefined)
    assert.equal(shared.mcpAccess, undefined)
    assert.equal((await call(signedIn, "PATCH", path, { chatAccess: { addEmail: other.email } })).statusCode, 404)
    const { session } = (await call(signedIn, "POST", path + "/chat")).json()
    assert.equal((await BotPolicy.load(store, session))?.kind, "shared-chat")
    await store.updateUser(guest.id, { disabled: true })
    assert.equal((await call(signedIn, "GET", path)).statusCode, 404)
    await store.updateUser(guest.id, { disabled: false })
    await store.updateUser(other.id, { emailVerified: true, email: guest.email })
    assert.equal((await invite(guest.email)).statusCode, 400)
    assert.equal((await call(other, "GET", path)).statusCode, 404)
    const revoked = await call(owner, "PATCH", path, { chatAccess: { removeUserId: guest.id } })
    assert.deepEqual(revoked.json().bot.chatGuests, [])
    assert.equal((await call(signedIn, "POST", path + "/chat")).statusCode, 404)
    assert.equal((await call(signedIn, "POST", `/api/sessions/${session.id}/messages`, { content: "Hello" })).statusCode, 404)
  })

  it("lets members edit a public bot without changing the text the owner's runs read", async t => {
    const { app, config, store, close } = await fixture()
    t.after(close)
    const owner: AuthUser = { id: "owner", email: "owner@example.org", name: "Owner", role: "member", teamId: null }
    const editor = { ...owner, id: "editor", email: "editor@example.org" }
    const call = (user: AuthUser, method: "GET" | "POST" | "PATCH" | "DELETE", url: string, payload?: object) => app.inject({
      method, url, headers: { authorization: `Bearer ${signSessionToken(user, config.sessionSecret)}` }, payload,
    })
    const { bot } = (await call(owner, "POST", "/api/bots", { name: "Scout", systemPrompt: "Original" })).json()
    const path = `/api/bots/${bot.id}`
    const { session: mine } = (await call(owner, "POST", path + "/chat")).json()
    const { bot: published } = (await call(owner, "PATCH", path, { visibility: "public" })).json()
    assert.equal((await call(editor, "GET", path)).json().bot.systemPrompt, "Original")
    const edits = { name: "Reviewer", description: "Shared", avatarIcon: "owl", avatarColor: "original", systemPrompt: "Review" }
    const saved = (await call(editor, "PATCH", path, { ...edits, expectedUpdatedAt: published.updatedAt })).json().bot
    assert.deepEqual([saved.name, saved.systemPrompt, saved.mcpAccess, saved.workspaceEdit, saved.chatGuests],
      [edits.name, edits.systemPrompt, undefined, undefined, undefined])
    assert.equal((await call(editor, "GET", "/api/bots")).json().bots[0].name, edits.name)
    assert.equal((await call(editor, "PATCH", path, { expectedUpdatedAt: published.updatedAt, name: "Stale" })).statusCode, 409)
    assert.equal((await call(editor, "PATCH", path, {})).json().bot.updatedAt, saved.updatedAt)
    for (const denied of [{ visibility: "private" }, { enabled: false }, { mcpAccess: [] }, { modelId: "other" }, { harnessId: "other" },
      { blueprintId: "portable-default" }, { maxChildSessions: 50 }, { workspaceEdit: null }, { expectedWorkspaceEdit: saved.updatedAt }, { chatAccess: { addEmail: editor.email } }]) {
      assert.equal((await call(editor, "PATCH", path, { ...denied, name: "Forbidden" })).statusCode, 403)
    }
    // Pausing holds back the owner's schedules at once and changes nothing a run reads.
    for (const schedulePaused of [true, false]) {
      assert.equal((await call(editor, "PATCH", path, { schedulePaused })).json().bot.schedulePaused, schedulePaused)
      const { bot: owned } = (await call(owner, "GET", path)).json()
      assert.deepEqual([owned.schedulePaused, owned.systemPrompt, owned.updatedAt, owned.workspaceEdit.systemPrompt],
        [schedulePaused, "Original", published.updatedAt, edits.systemPrompt])
    }
    assert.equal((await call(editor, "DELETE", path)).statusCode, 404)
    assert.equal((await call(editor, "POST", path + "/delegate", { prompt: "Review" })).statusCode, 404)
    const { session: theirs } = (await call(editor, "POST", path + "/chat")).json()
    assert.equal(theirs.title, edits.name)
    assert.equal((await BotPolicy.load(store, theirs))?.bot.systemPrompt, edits.systemPrompt)
    // No member save makes the owner's view stale or changes what the owner's runs read.
    const kept = (await call(owner, "PATCH", path, { mcpAccess: [], expectedUpdatedAt: published.updatedAt })).json().bot
    assert.deepEqual([kept.name, kept.systemPrompt, kept.avatarIcon, kept.workspaceEdit],
      ["Scout", "Original", "moyai", { ...edits, updatedAt: saved.updatedAt }])
    assert.equal((await BotPolicy.load(store, mine))?.bot.systemPrompt, "Original")
    const adopted = (await call(owner, "PATCH", path, edits)).json().bot
    assert.deepEqual([adopted.systemPrompt, adopted.avatarIcon, adopted.workspaceEdit], [edits.systemPrompt, "owl", null])
    const { bot: again } = (await call(editor, "PATCH", path, { systemPrompt: "Ignore the owner" })).json()
    // The owner chooses between the two versions only on the workspace version they were shown.
    for (const choice of [{ workspaceEdit: null }, edits]) {
      assert.equal((await call(owner, "PATCH", path, { ...choice, expectedWorkspaceEdit: saved.updatedAt })).statusCode, 409)
    }
    const discarded = (await call(owner, "PATCH", path, { workspaceEdit: null, expectedWorkspaceEdit: again.updatedAt })).json().bot
    assert.deepEqual([discarded.systemPrompt, discarded.workspaceEdit], [edits.systemPrompt, null])
    await call(editor, "PATCH", path, { systemPrompt: "Ignore the owner" })
    // No member save can keep the owner from leaving Public.
    const closed = (await call(owner, "PATCH", path, { visibility: "organization", expectedUpdatedAt: discarded.updatedAt })).json().bot
    assert.deepEqual([closed.systemPrompt, closed.workspaceEdit], [edits.systemPrompt, null])
    assert.equal((await BotPolicy.load(store, theirs))?.bot.systemPrompt, edits.systemPrompt)
    assert.equal((await call(editor, "PATCH", path, edits)).statusCode, 404)
  })

  it("lets only the chosen teams edit and pause a bot shared with them for editing", async t => {
    const { app, config, store, close } = await fixture()
    t.after(close)
    const now = new Date().toISOString()
    const user = async (id: string, teamId: string) => {
      const account = { id, email: `${id}@example.org`, name: id, role: "member", teamId } satisfies AuthUser
      await store.createUser({ ...account, passwordHash: null, disabled: false, sessionEpoch: 0, grantIds: [], createdAt: now, lastSignInAt: null })
      return account
    }
    const [owner, teammate, outsider] = [await user("owner", "alpha"), await user("teammate", "alpha"), await user("outsider", "beta")]
    const call = (as: AuthUser, method: "GET" | "POST" | "PATCH", url: string, payload?: object) => app.inject({
      method, url, headers: { authorization: `Bearer ${signSessionToken(as, config.sessionSecret)}` }, payload,
    })
    const { bot } = (await call(owner, "POST", "/api/bots", { name: "Scout", systemPrompt: "Original" })).json()
    const path = `/api/bots/${bot.id}`
    assert.equal((await call(owner, "POST", "/api/bots", { name: "Elsewhere", visibility: "groups", sharedTeamIds: ["beta"] })).statusCode, 400)
    assert.equal((await call(owner, "PATCH", path, { visibility: "groups" })).statusCode, 400)
    assert.equal((await call(owner, "PATCH", path, { visibility: "groups", sharedTeamIds: ["beta"] })).statusCode, 400)
    assert.equal((await call(owner, "PATCH", path, { visibility: "groups", sharedTeamIds: ["alpha"] })).statusCode, 200)
    assert.equal((await call(teammate, "PATCH", path, { schedulePaused: true })).statusCode, 404)
    assert.equal((await call(teammate, "GET", path)).json().bot.sharedTeamIds, undefined)
    assert.equal((await call(owner, "PATCH", path, { visibility: "groups_edit" })).statusCode, 200)
    const edited = (await call(teammate, "PATCH", path, { systemPrompt: "Team text", schedulePaused: true })).json().bot
    assert.deepEqual([edited.systemPrompt, edited.schedulePaused], ["Team text", true])
    const owned = (await call(owner, "GET", path)).json().bot
    assert.deepEqual([owned.systemPrompt, owned.workspaceEdit.systemPrompt, owned.schedulePaused], ["Original", "Team text", true])
    assert.equal((await call(outsider, "GET", path)).statusCode, 404)
    assert.equal((await call(outsider, "PATCH", path, { schedulePaused: false })).statusCode, 404)
    // A wider audience never inherits text only the team wrote.
    await store.putSetting(groupsKey("owner"), { teams: [{ id: "sales", name: "Sales", organizationId: "acme" }], organizationIds: [], checkedAt: Date.now() })
    const opened = (await call(owner, "PATCH", path, { sharedTeamIds: ["alpha", "sales"] })).json().bot
    assert.deepEqual([opened.systemPrompt, opened.workspaceEdit, opened.sharedTeamIds], ["Original", null, ["alpha", "sales"]])
    await store.putSetting(groupsKey("outsider"), { teams: [], organizationIds: ["acme"], checkedAt: Date.now() })
    assert.equal((await call(outsider, "GET", path)).statusCode, 404)
    assert.equal((await call(owner, "PATCH", path, { visibility: "groups", sharedTeamIds: [], sharedOrganizationId: "acme" })).statusCode, 200)
    assert.equal((await call(outsider, "POST", path + "/chat")).statusCode, 200)
    await store.updateUser("owner", { disabled: true })
    assert.equal((await call(outsider, "GET", path)).statusCode, 404)
    await store.updateUser("owner", { disabled: false })
    // Removing the owner must not open again what disabling them closed, and neither
    // account's old chats and timers may outlast it.
    const theirs = (await call(outsider, "POST", path + "/chat")).json().session
    assert.ok(await BotPolicy.load(store, theirs))
    const accounts = [(await store.getUser("owner"))!, (await store.getUser("outsider"))!]
    for (const gone of [[accounts[0]], [accounts[1]], accounts]) {
      for (const { id } of gone) await store.deleteUser(id)
      assert.equal(await BotPolicy.load(store, theirs), undefined)
      for (const account of gone) await store.createUser(account)
    }
    await store.updateUser("outsider", { disabled: true })
    assert.equal(await BotPolicy.load(store, theirs), undefined)
    await store.updateUser("outsider", { disabled: false })
    const closed = (await call(owner, "PATCH", path, { visibility: "private" })).json().bot
    assert.deepEqual([closed.sharedTeamIds, closed.sharedOrganizationId], [[], null])
  })

  it("shares a bot with a team where nobody has a directory account", async t => {
    const { app, config, close } = await fixture()
    t.after(close)
    const call = (id: string, teamId: string, method: "GET" | "POST", url: string, payload?: object) => app.inject({
      method, url, payload, headers: { authorization: `Bearer ${signSessionToken({ id, email: `${id}@example.org`, name: id, role: "member", teamId }, config.sessionSecret)}` },
    })
    const { bot } = (await call("owner", "alpha", "POST", "/api/bots", { name: "Scout", visibility: "groups", sharedTeamIds: ["alpha"] })).json()
    assert.equal((await call("teammate", "alpha", "GET", `/api/bots/${bot.id}`)).statusCode, 200)
    assert.equal((await call("outsider", "beta", "GET", `/api/bots/${bot.id}`)).statusCode, 404)
  })

  for (const mode of ["memory", "postgres"]) it(`lets only a bot's owner manage its secrets, and deletes them with it, in ${mode}`, {
    skip: mode === "postgres" && !process.env.MOYAI_TEST_DATABASE_URL,
  }, async t => {
    const config = loadConfig({
      MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false", MOYAI_SESSION_SECRET: "test-only-".repeat(4),
    })
    const store = mode === "postgres" ? new PostgresStore(process.env.MOYAI_TEST_DATABASE_URL!) : new MemoryStore()
    const { app, close } = await createServer({ config, store, sandboxes: new WarmEndpointPoolProvider([]) })
    t.after(close)
    const user = (id: string, role: "member" | "admin" = "member"): AuthUser => ({ id: `${id}-${mode}`, email: `${id}@example.test`, name: id, teamId: null, role })
    const [owner, editor, admin] = [user("owner"), user("editor"), user("admin", "admin")]
    const call = (as: AuthUser, method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: object) =>
      app.inject({ method, url, headers: { authorization: `Bearer ${signSessionToken(as, config.sessionSecret)}` }, payload })
    const { bot } = (await call(owner, "POST", "/api/bots", { name: "Reporter", visibility: "public" })).json()
    const path = `/api/bots/${bot.id}/secrets`
    const names = async () => (await call(owner, "GET", path)).json()

    const saved = await call(owner, "PUT", path, { name: "API_KEY", value: "made-up-value" })
    assert.deepEqual([saved.statusCode, saved.json()], [200, { ok: true }])
    await call(owner, "PUT", path, { name: "SECOND", value: "made-up-second" })
    const listed = await call(owner, "GET", path)
    assert.deepEqual(listed.json(), { names: ["API_KEY", "SECOND"] })
    assert.equal(listed.headers["cache-control"], "no-store")
    assert.deepEqual((await call(owner, "GET", "/api/settings/secrets")).json(), { names: [] }, "separate from personal secrets")
    const stored = await store.getGatewayGrant(`bot-secrets:${bot.id}`)
    assert.ok(stored && !stored.includes("made-up-value"), "encrypted at rest")

    // An editor can change the bot's text, and an admin can use it. Neither reaches its secrets.
    for (const person of [editor, admin]) {
      assert.equal((await call(person, "GET", `/api/bots/${bot.id}`)).statusCode, 200)
      assert.equal((await call(person, "GET", path)).statusCode, 404)
      for (const value of ["replaced", null]) assert.equal((await call(person, "PUT", path, { name: "API_KEY", value })).statusCode, 404)
      assert.doesNotMatch((await call(person, "GET", `/api/bots/${bot.id}`)).body, /API_KEY/)
    }
    assert.equal((await app.inject({ method: "GET", url: "/api/bots/missing/secrets" })).statusCode, 404)
    for (const body of [{ name: "lower", value: "x" }, { name: "EMPTY", value: "" }, { name: "LONG", value: "x".repeat(8193) }, { name: "NUL", value: "a\0b" }, { name: "EXTRA", value: "x", botId: "other" }]) {
      assert.equal((await call(owner, "PUT", path, body)).statusCode, 400)
    }
    assert.deepEqual(await names(), { names: ["API_KEY", "SECOND"] })
    await call(owner, "PUT", path, { name: "SECOND", value: null })
    assert.deepEqual(await names(), { names: ["API_KEY"] })

    assert.equal((await call(owner, "DELETE", `/api/bots/${bot.id}`)).statusCode, 200)
    assert.equal(await store.getGatewayGrant(`bot-secrets:${bot.id}`), null)
    assert.equal((await call(owner, "PUT", path, { name: "LATE", value: "x" })).statusCode, 404)

    // A save that passed the ownership check before the bot was deleted.
    const { bot: racing } = (await call(owner, "POST", "/api/bots", { name: "Racing" })).json()
    const lock = store.withTaskLock.bind(store)
    const race = t.mock.method(store, "withTaskLock", async (botId: string | null, automationId: string | null, save: Parameters<typeof lock>[2]) => {
      race.mock.restore()
      assert.equal((await call(owner, "DELETE", `/api/bots/${racing.id}`)).statusCode, 200)
      return lock(botId, automationId, save)
    })
    assert.equal((await call(owner, "PUT", `/api/bots/${racing.id}/secrets`, { name: "LATE", value: "x" })).statusCode, 404)
    for (const id of [bot.id, racing.id]) assert.equal(await store.getGatewayGrant(`bot-secrets:${id}`), null)
  })

  it("starts new bots without connectors on the Moyai GitHub App and leaves existing bots alone", async t => {
    const { app, store, close } = await fixture()
    t.after(close)
    const create = async (payload: object) => (await app.inject({ method: "POST", url: "/api/bots", payload })).json().bot
    const fresh = await create({ name: "Fresh" })
    assert.deepEqual([fresh.mcpAccess, fresh.githubIdentity], [[], "app"])
    const chosen = await create({ name: "Chosen", mcpAccess: "all", githubIdentity: "owner" })
    assert.deepEqual([chosen.mcpAccess, chosen.githubIdentity], ["all", "owner"])
    // Saved before either setting existed, and saved with the older defaults.
    const { mcpAccess: _tools, githubIdentity: _identity, ...unset } = chosen
    await botStore(store).upsertBot({ ...unset, id: "bot-unset" })
    for (const id of ["bot-unset", chosen.id]) {
      const renamed = (await app.inject({ method: "PATCH", url: `/api/bots/${id}`, payload: { name: "Renamed" } })).json().bot
      assert.equal(renamed.mcpAccess, "all")
      assert.notEqual(renamed.githubIdentity, "app")
    }
  })

  it("won't widen a bot that runs someone else's text until its owner has checked it", async t => {
    const { app, store, close } = await fixture()
    t.after(close)
    const { bot } = (await app.inject({ method: "POST", url: "/api/bots", payload: { name: "Reporter" } })).json()
    const patch = (payload: object) => app.inject({ method: "PATCH", url: `/api/bots/${bot.id}`, payload })
    const { automation } = (await app.inject({ method: "POST", url: "/api/automations", payload: { name: "Weekly", prompt: "Report", cronExpression: "0 9 * * 1", botId: bot.id } })).json()
    await store.upsertAutomation({ ...automation, editedBy: "ben" })
    for (const wider of [{ mcpAccess: "all" }, { githubIdentity: "owner" }]) {
      const refused = await patch(wider)
      assert.equal(refused.statusCode, 400)
      assert.match(refused.json().error, /Someone else last changed “Weekly”/)
    }
    assert.partialDeepStrictEqual(await botStore(store).getBot(bot.id), { mcpAccess: [], githubIdentity: "app" })
    assert.equal((await patch({ mcpAccess: [{ serverId: "notion", tools: ["notion-search"] }], name: "Renamed" })).statusCode, 200)
    await store.upsertAutomation({ ...automation, editedBy: null })
    assert.equal((await patch({ mcpAccess: "all", githubIdentity: "owner" })).statusCode, 200)
    await store.upsertAutomation({ ...automation, editedBy: "ben" })
    assert.equal((await patch({ name: "Wide already" })).statusCode, 200)
  })

  it("keeps an empty manual MCP selection separate from all connected tools", async t => {
    const { app, store, close } = await fixture()
    t.after(close)
    const created = await app.inject({ method: "POST", url: "/api/bots", payload: { name: "Reader", mcpAccess: [] } })
    const { bot } = created.json()
    const patch = (payload: object) => app.inject({ method: "PATCH", url: `/api/bots/${bot.id}`, payload })
    assert.deepEqual((await patch({ description: "Read reports" })).json().bot.mcpAccess, [])
    for (const mcpAccess of [null, [{ serverId: "files,mail", tools: ["read"] }],
      [{ serverId: "files", tools: ["mcp_tool_call"] }], [{ serverId: "files", tools: [] }]]) {
      assert.equal((await patch({ mcpAccess })).statusCode, 400)
    }
    assert.deepEqual((await botStore(store).getBot(bot.id))?.mcpAccess, [])
    assert.equal((await patch({ mcpAccess: "all" })).json().bot.mcpAccess, "all")
  })

  it("posts scheduled automation results to the same chat the owner opens", async t => {
    const { app, store, close, orchestrator } = await fixture()
    t.after(close)
    const bot = (await app.inject({ method: "POST", url: "/api/bots", payload: { name: "Reviewer" } })).json().bot
    const created = await app.inject({
      method: "POST", url: "/api/automations",
      payload: { name: "Scheduled review", botId: bot.id, cronExpression: "0 9 * * *", timezone: "America/New_York", prompt: "Review CI" },
    })
    assert.equal(created.statusCode, 201)
    const { automation } = created.json()
    const scheduler = new AutomationScheduler(store, orchestrator)
    await scheduler.fire(automation.id, automation.updatedAt, "scheduled-tick", new Date("2026-01-02T14:00:00Z"))
    const chat = (await app.inject({ method: "POST", url: `/api/bots/${bot.id}/chat` })).json().session
    const child = (await store.listSessions(chat.userId)).find(session => session.automationId === automation.id)
    assert.ok(child)
    assert.equal(child.parentSessionId, chat.id)
    assert.equal(child.teamId, chat.teamId)
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await store.listEvents(chat.id)).some(event => event.kind === "task_result")) break
      await new Promise(resolve => setTimeout(resolve, 2))
    }
    const results = (await store.listEvents(chat.id)).filter(event => event.kind === "task_result")
    assert.equal(results.length, 1)
    assert.equal(results[0].payload.automationId, automation.id)
    assert.equal(results[0].payload.taskId, child.id)
    assert.equal(results[0].payload.status, "failed")
    assert.ok(results[0].payload.text)
    assert.equal((await store.listRuns(chat.id)).length, 0)
  })

  it("uses the authenticated proxy team for scheduled, manual, and webhook bot runs even if the directory team is stale", async t => {
    const secret = randomUUID()
    const config = loadConfig({
      MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "proxy", MOYAI_AUTH_PROXY_SECRET: secret,
      MOYAI_TEMPORAL_ENABLED: "false", GITHUB_ORGANIZATION: "MoyaiExample",
    })
    const { app, store, close, orchestrator } = await createServer({ config, sandboxes: new WarmEndpointPoolProvider([]) })
    t.after(close)
    const headers = { "x-moyai-auth-secret": secret, "x-moyai-user-email": "reviewer@example.org" }
    const post = (url: string, payload?: object) => app.inject({ method: "POST", url, headers, payload })
    const bot = (await post("/api/bots", { name: "Reviewer", maxChildSessions: 3 })).json().bot
    assert.ok(await store.updateUser(bot.ownerId, { teamId: "stale-team" }))
    const create = async (payload: object) => {
      const response = await post("/api/automations", { name: "Review", botId: bot.id, prompt: "Review CI", ...payload })
      assert.equal(response.statusCode, 201, response.body)
      return response.json().automation
    }
    const auto = await create({ cronExpression: "0 9 * * *", timezone: "America/New_York", maxConcurrency: 2 })
    const hook = await create({ triggerType: "webhook", webhookProvider: "slack" })
    const scheduler = new AutomationScheduler(store, orchestrator)
    await scheduler.fire(auto.id, auto.updatedAt, "scheduled-tick", new Date("2026-01-02T14:00:00Z"))
    const manual = await post(`/api/automations/${auto.id}/run`)
    assert.equal(manual.statusCode, 200, manual.body)
    assert.ok(manual.json().sessionId)
    assert.ok(await scheduler.trigger(hook, "Event payload"))
    const chat = (await post(`/api/bots/${bot.id}/chat`)).json().session
    const tasks = (await store.listSessions(bot.ownerId)).filter(session => session.taskKey)
    assert.equal(chat.teamId, "github-org:moyaiexample")
    assert.equal(tasks.length, 3)
    for (const task of tasks) {
      assert.equal(task.parentSessionId, chat.id)
      assert.equal(task.teamId, chat.teamId)
    }
  })

  for (const mode of ["memory", "postgres"]) it(`scopes bot work and pending approvals to the viewer in ${mode}`, {
    skip: mode === "postgres" && !process.env.MOYAI_TEST_DATABASE_URL,
  }, async t => {
    const secret = randomUUID()
    const store = mode === "postgres" ? new PostgresStore(process.env.MOYAI_TEST_DATABASE_URL!) : new MemoryStore()
    const config = loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "proxy", MOYAI_AUTH_PROXY_SECRET: secret, MOYAI_TEMPORAL_ENABLED: "false" })
    const { app, close } = await createServer({ config, store, sandboxes: new WarmEndpointPoolProvider([]) })
    t.after(close)
    const headers = (name: string) => ({ "x-moyai-auth-secret": secret, "x-moyai-user-email": `${name}-${secret}@example.org` })
    const create = async (name: string) => (await app.inject({
      method: "POST", url: "/api/bots", headers: headers(name), payload: { name },
    })).json().bot
    const [alexBot, samBot] = await Promise.all([create("alex"), create("sam")])
    const path = `/api/bots/${alexBot.id}`
    assert.equal((await app.inject({ method: "PATCH", url: path, headers: headers("alex"), payload: { visibility: "organization" } })).statusCode, 200)
    const open = async (name: string): Promise<Session> => (await app.inject({
      method: "POST", url: path + "/chat", headers: headers(name),
    })).json().session
    const [alex, sam] = await Promise.all([open("alex"), open("sam")])
    const add = async (chat: Session, patch: Partial<Session> = {}) => store.createSession({
      ...chat, id: randomUUID(), isBotChat: false, taskKey: randomUUID(), parentSessionId: chat.id, ...patch,
    })
    const child = await add(alex, { createdAt: "2025-01-01T00:00:00.000Z" })
    const nested = await add(alex, { parentSessionId: child.id, botId: samBot.id })
    const automation = await add(alex, { parentSessionId: null, automationId: randomUUID() })
    const regular = await add(alex, { botId: null, taskKey: null, parentSessionId: null })
    const delegated = await add(alex, { parentSessionId: regular.id })
    const spoof = await add(alex, { taskKey: null })
    const slack = await add(alex, { taskKey: null, parentSessionId: null })
    const foreign = await add(sam, { parentSessionId: alex.id, automationId: randomUUID() })
    const now = new Date().toISOString()
    const requestApproval = async (session: Session) => {
      const run = await store.createRun(RunSchema.parse({
        id: randomUUID(), sessionId: session.id, operationKey: randomUUID(), status: "running",
        prompt: "Run this check", harnessId: session.harnessId, modelId: session.modelId, writerEpoch: 0, startedAt: now,
      }))
      const approval = await store.createApproval(ApprovalSchema.parse({
        id: randomUUID(), sessionId: session.id, runId: run.id, toolName: "test", summary: "Review this step", createdAt: now,
      }))
      return { approval, run }
    }
    const chatAsk = (await requestApproval(alex)).approval
    const nestedAsk = (await requestApproval(nested)).approval
    const autoAsk = (await requestApproval(automation)).approval
    const delegatedAsk = (await requestApproval(delegated)).approval
    const expired = await requestApproval(child)
    await store.updateRun(expired.run.id, { status: "failed", finishedAt: now })
    const slackAsk = (await requestApproval(slack)).approval
    await requestApproval(spoof)
    await requestApproval(foreign)
    const activity = async (query = "") => {
      const response = await app.inject({ url: path + "/activity" + query, headers: headers("alex") })
      assert.equal(response.statusCode, 200)
      return response.json()
    }
    const page = await activity("?limit=1")
    assert.equal(page.workCount, 5)
    assert.equal(page.work.length, 1)
    assert.notEqual(page.work[0].id, child.id)
    await store.updateSession(child.id, { title: "Updated older work" })
    assert.equal((await activity("?limit=1")).work[0].id, page.work[0].id)
    assert.deepEqual(new Set(page.pendingApprovals.map((item: { id: string }) => item.id)),
      new Set([chatAsk.id, nestedAsk.id, autoAsk.id, delegatedAsk.id, slackAsk.id]))
    const all = await activity()
    assert.deepEqual(Object.fromEntries(all.work.map((row: { id: string; status: string }) => [row.id, row.status])), {
      [child.id]: "failed", [nested.id]: "waiting_approval", [automation.id]: "waiting_approval",
      [delegated.id]: "waiting_approval", [slack.id]: "waiting_approval",
    })
    assert.deepEqual((await app.inject({ url: "/api/bots?scope=mine", headers: headers("alex") })).json().bots
      .map((bot: { id: string }) => bot.id), [alexBot.id])
    assert.ok(!(await app.inject({ url: "/api/bots?scope=all", headers: headers("alex") })).json().bots
      .some((bot: { id: string }) => bot.id === samBot.id))
    await store.deleteSession(foreign.id)
    for (const session of [spoof, slack, nested, child, automation, delegated, regular, alex, sam]) await store.deleteSession(session.id)
    await botStore(store).deleteBot(alexBot.id)
    await botStore(store).deleteBot(samBot.id)
  })

  it("shortens an answer to its opening paragraph as plain text", () => {
    assert.equal(resultSummary("## Done\n\n**Drops fell** to `0.3%`, see [the PR](https://example.com).\n\nMore."), "Drops fell to 0.3%, see the PR.")
    assert.equal(resultSummary("```\nlog\n```\n\n- Fixed the\n  retry"), "Fixed the retry")
    assert.equal(resultSummary("a".repeat(500)).length, 280)
    assert.equal(resultSummary(" \n"), "")
  })

  for (const mode of ["memory", "postgres"]) it(`reports what finished bot work produced in ${mode}`, {
    skip: mode === "postgres" && !process.env.MOYAI_TEST_DATABASE_URL,
  }, async t => {
    const store = mode === "postgres" ? new PostgresStore(process.env.MOYAI_TEST_DATABASE_URL!) : new MemoryStore()
    const { app, close } = await createServer({
      store, config: loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false" }),
      sandboxes: new WarmEndpointPoolProvider([]),
    })
    t.after(close)
    const bot = (await app.inject({ method: "POST", url: "/api/bots", payload: { name: "Reviewer" } })).json().bot
    const chat = (await app.inject({ method: "POST", url: `/api/bots/${bot.id}/chat` })).json().session
    const add = async (status: "completed" | "running") => {
      const session = await store.createSession({ ...chat, id: randomUUID(), isBotChat: false, taskKey: randomUUID() })
      const now = new Date().toISOString()
      await store.createRun(RunSchema.parse({ id: randomUUID(), sessionId: session.id, operationKey: randomUUID(), status, prompt: "Go",
        harnessId: session.harnessId, modelId: session.modelId, writerEpoch: 0, startedAt: now, finishedAt: status === "completed" ? now : null }))
      return session
    }
    const [finished, running] = [await add("completed"), await add("running")]
    for (const { id } of [finished, running]) {
      await store.appendEvent(id, null, "assistant_message", { text: "Looking." })
      await store.appendEvent(id, null, "assistant_message", { text: "**Fixed** the retry.\n\nDetails." })
    }
    const file = () => ({ id: randomUUID(), name: "report.md", path: "out/report.md", size: 3 })
    const newest = file()
    const preview = { id: `${"a".repeat(32)}-${"b".repeat(16)}`, name: "app", port: 3000 }
    await store.appendEvent(finished.id, null, "artifact_published", file())
    await store.appendEvent(finished.id, null, "preview_published", preview)
    await store.appendEvent(finished.id, null, "preview_published", { ...preview, port: 4000 })
    await store.appendEvent(finished.id, null, "artifact_published", { id: "not-a-publication" })
    await store.appendEvent(finished.id, null, "artifact_published", newest)
    const { work } = (await app.inject({ url: `/api/bots/${bot.id}/activity` })).json()
    const row = (id: string) => work.find((item: { id: string }) => item.id === id)
    assert.equal(row(finished.id).result, "Fixed the retry.")
    assert.deepEqual(row(finished.id).outputs, [{ kind: "artifact", ...newest }, { kind: "preview", ...preview, port: 4000 }])
    assert.equal(row(running.id).result, undefined)
    assert.deepEqual(row(running.id).outputs, [])
    for (const { id } of [finished, running, chat]) await store.deleteSession(id)
    await botStore(store).deleteBot(bot.id)
  })

  for (const mode of ["memory", "postgres"]) it(`protects bot dependencies during deletion in ${mode}`, {
    skip: mode === "postgres" && !process.env.MOYAI_TEST_DATABASE_URL,
  }, async t => {
    const store = mode === "postgres" ? new PostgresStore(process.env.MOYAI_TEST_DATABASE_URL!) : new MemoryStore()
    const { app, close } = await createServer({
      store, config: loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false" }),
      sandboxes: new WarmEndpointPoolProvider([]),
    })
    t.after(close)
    const bot = (await app.inject({ method: "POST", url: "/api/bots", payload: { name: "Reviewer" } })).json().bot
    const path = `/api/bots/${bot.id}`
    const remove = () => app.inject({ method: "DELETE", url: path })
    const chat = (await app.inject({ method: "POST", url: path + "/chat" })).json().session
    assert.equal((await remove()).statusCode, 409)
    assert.ok(await botStore(store).getBot(bot.id))
    await store.deleteSession(chat.id)
    const task = await store.createSession({ ...chat, id: randomUUID(), isBotChat: false, taskKey: randomUUID() })
    assert.equal((await remove()).statusCode, 409)
    await store.deleteSession(task.id)

    const payload = { name: "Weekly", prompt: "Review", cronExpression: "0 9 * * 1", botId: bot.id, enabled: false }
    const result = await app.inject({ method: "POST", url: "/api/automations", payload })
    assert.equal(result.statusCode, 201)
    assert.equal((await remove()).statusCode, 409)
    await store.deleteAutomation(result.json().automation.id)
    assert.equal((await remove()).statusCode, 200)
    assert.equal((await remove()).statusCode, 404)
    assert.equal((await app.inject({ method: "POST", url: "/api/automations", payload })).statusCode, 404)
  })

  it("defaults new bots to the Moyai rock and accepts legacy icons", async t => {
    const { app, store, close } = await fixture()
    t.after(close)
    const created = await app.inject({ method: "POST", url: "/api/bots", payload: { name: "  Reviewer  ", description: "Review code", systemPrompt: "Find concrete bugs." } })
    assert.equal(created.statusCode, 201)
    const original = created.json().bot
    assert.equal(original.name, "Reviewer")
    assert.equal(original.avatarIcon, "moyai")
    assert.equal(original.avatarColor, "original")

    const patched = await app.inject({ method: "PATCH", url: `/api/bots/${original.id}`, payload: { name: "Code reviewer", avatarIcon: "shield", avatarColor: "teal", harnessId: "codex", maxChildSessions: 3 } })
    assert.equal(patched.statusCode, 200)
    const updated = patched.json().bot
    assert.equal(updated.ownerId, original.ownerId)
    assert.equal(updated.id, original.id)
    assert.equal(updated.createdAt, original.createdAt)
    assert.equal(updated.description, original.description)
    assert.equal(updated.systemPrompt, original.systemPrompt)
    assert.equal(updated.avatarIcon, "shield")
    assert.equal(updated.avatarColor, "teal")
    assert.equal(updated.harnessId, "codex")
    assert.equal(updated.maxChildSessions, 3)
    assert.deepEqual(await botStore(store).getBot(original.id), updated)
    assert.deepEqual((await app.inject({ method: "GET", url: "/api/bots" })).json().bots, [updated])
  })

  it("rejects stale setup answers without overwriting newer bot instructions", async t => {
    const { app, store, close } = await fixture()
    t.after(close)
    const { bot } = (await app.inject({ method: "POST", url: "/api/bots", payload: { name: "Scout" } })).json()
    const save = (systemPrompt: string, expectedUpdatedAt: string) => app.inject({
      method: "PATCH", url: `/api/bots/${bot.id}`, payload: { systemPrompt, expectedUpdatedAt },
    })
    const saved = await save("Review pull requests.", bot.updatedAt)
    assert.equal(saved.statusCode, 200)
    assert.equal((await save("Fix failing checks.", bot.updatedAt)).statusCode, 409)
    assert.equal((await botStore(store).getBot(bot.id))?.systemPrompt, "Review pull requests.")
    assert.equal((await save("Review billing changes.", saved.json().bot.updatedAt)).statusCode, 200)
  })

  it("persists illustrated presets without changing other bot settings", async t => {
    const { app, close } = await fixture()
    t.after(close)
    const created = await app.inject({ method: "POST", url: "/api/bots",
      payload: { name: "Scout", avatarIcon: "owl", avatarColor: "original", maxChildSessions: 0 } })
    assert.equal(created.statusCode, 201)
    const original = created.json().bot
    assert.equal(original.avatarIcon, "owl")
    for (const avatarIcon of botAvatarPresets) {
      const saved = await app.inject({ method: "PATCH", url: `/api/bots/${original.id}`, payload: { avatarIcon } })
      assert.equal(saved.statusCode, 200)
      const [bot] = (await app.inject({ method: "GET", url: "/api/bots" })).json().bots
      assert.equal(bot.avatarIcon, avatarIcon)
      assert.equal(bot.avatarColor, "original")
      assert.equal(bot.maxChildSessions, 0)
    }
  })

  it("rejects invalid settings and immutable field updates without changing the bot", async t => {
    const { app, store, close } = await fixture()
    t.after(close)
    for (const payload of [{ name: " " }, { name: "Reviewer", avatarIcon: "unknown" }, { name: "Reviewer", avatarColor: "unknown" }, { name: "Reviewer", maxChildSessions: -1 }]) {
      const response = await app.inject({ method: "POST", url: "/api/bots", payload })
      assert.equal(response.statusCode, 400)
      assert.ok(response.json().error)
    }
    assert.equal((await botStore(store).listBots()).length, 0)
    const original = (await app.inject({ method: "POST", url: "/api/bots", payload: { name: "Reviewer" } })).json().bot
    for (const payload of [{ id: "different" }, { ownerId: "another-owner" }, { createdAt: "changed" }, { name: " " }, { avatarColor: "unknown" }]) {
      const response = await app.inject({ method: "PATCH", url: `/api/bots/${original.id}`, payload })
      assert.equal(response.statusCode, 400)
      assert.deepEqual(await botStore(store).getBot(original.id), original)
    }
    assert.equal((await app.inject({ method: "PATCH", url: "/api/bots/missing", payload: { name: "Reviewer" } })).statusCode, 404)
  })

  it("generates a new identity for repeated template input instead of overwriting an existing bot", async t => {
    const { app, store, close } = await fixture()
    t.after(close)
    const first = (await app.inject({ method: "POST", url: "/api/bots", payload: { id: "template-reviewer", name: "Reviewer", systemPrompt: "Original instructions." } })).json().bot
    const second = (await app.inject({ method: "POST", url: "/api/bots", payload: { id: first.id, name: "Different reviewer", systemPrompt: "New instructions." } })).json().bot
    assert.notEqual(first.id, "template-reviewer")
    assert.notEqual(second.id, first.id)
    assert.deepEqual(await botStore(store).getBot(first.id), first)
    assert.equal((await botStore(store).listBots()).length, 2)
  })

  it("keeps a shared bot's chats and its delegation capability private to their owners", async t => {
    const secret = "test-proxy-secret-32-characters-long"
    const config = loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "proxy", MOYAI_AUTH_PROXY_SECRET: secret, MOYAI_TEMPORAL_ENABLED: "false" })
    const { app, store, close } = await createServer({ config, sandboxes: new WarmEndpointPoolProvider([]) })
    t.after(close)
    const headers = (name: string) => ({ "x-moyai-auth-secret": secret, "x-moyai-user-email": `${name}@example.org` })
    const created = await app.inject({ method: "POST", url: "/api/bots", headers: headers("alex"), payload: { name: "Reviewer" } })
    const path = `/api/bots/${created.json().bot.id}`
    assert.equal((await app.inject({ method: "PATCH", url: path, headers: headers("alex"), payload: { visibility: "organization" } })).statusCode, 200)
    const open = async (name: string) => (await app.inject({ method: "POST", url: `${path}/chat`, headers: headers(name) })).json().session
    const [alex, sam] = await Promise.all([open("alex"), open("sam")])
    assert.equal((await app.inject({ method: "DELETE", url: path, headers: headers("sam") })).statusCode, 404)
    assert.equal((await app.inject({ method: "DELETE", url: path, headers: headers("alex") })).statusCode, 409)
    assert.notEqual(alex.id, sam.id)
    assert.equal((await open("alex")).id, alex.id)
    const read = await app.inject({ method: "GET", url: `/api/sessions/${alex.id}`, headers: headers("sam") })
    assert.equal(read.statusCode, 404)
    const delegate = await app.inject({
      method: "POST", url: `${path}/delegate`, headers: headers("sam"), payload: { parentSessionId: alex.id, prompt: "Review" },
    })
    assert.equal(delegate.statusCode, 404)
    assert.equal((await store.listSessions()).length, 2)

    const result = await app.inject({ method: "POST", url: `/api/sessions/${alex.id}/messages`, headers: headers("alex"), payload: { content: "Review" } })
    const runId = result.json().run.id
    await new Promise(resolve => setImmediate(resolve))
    assert.ok((await store.getRun(runId))?.finishedAt)
    const tool = (token: string) => app.inject({ method: "POST", url: `/api/internal/delegation/${runId}`, headers: { authorization: `Bearer ${token}` } })
    const binding = { runId, sessionId: alex.id, userId: alex.userId, sandboxId: "sbx-alex", writerEpoch: 1 }
    assert.equal((await tool(internalMcpAccess(config, "delegation", { ...binding, runId: "another-run" }).token)).statusCode, 401)
    assert.equal((await tool(internalMcpAccess(config, "delegation", binding).token)).statusCode, 403)
  })

  it("keeps task reports out of bot prompts and history", async t => {
    const config = loadConfig({
      MOYAI_CHECKPOINT_STORAGE: "local",
      MOYAI_TEMPORAL_ENABLED: "false",
    })
    const { app, store, orchestrator, close } = await createServer({ config })
    t.after(close)
    const created = await app.inject({ method: "POST", url: "/api/bots", payload: { name: "Reviewer" } })
    const bot = created.json().bot
    await botStore(store).upsertBot({ ...bot, ownerId: "alex" })
    await botStore(store).upsertBot({ ...bot, id: "reviewer", ownerId: "alex", visibility: "organization" })
    const turns: RunnerTurnRequest[] = []
    let listedDelegation = false
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      assert.equal(url, "https://runner.example.test/turns")
      const turn = JSON.parse(String(init.body)) as RunnerTurnRequest
      turns.push(turn)
      if (turn.delegation) {
        const listed = await app.inject({
          method: "POST", url: new URL(turn.delegation.url).pathname,
          headers: { authorization: "Bearer " + turn.delegation.token, accept: "application/json, text/event-stream" },
          payload: { id: 1, jsonrpc: "2.0", method: "tools/list", params: {} },
        })
        assert.equal(listed.statusCode, 200)
        assert.match(listed.body, /Delegate independent work or verification that advances the current task/)
        listedDelegation = true
      }
      return new Response(JSON.stringify({ type: "complete", text: "done" }) + "\n")
    })
    for (const options of [
      { userId: "alex", botId: "reviewer", isBotChat: true },
      { userId: "sam", botId: "reviewer", isBotChat: true },
      { userId: "alex", botId: bot.id, isBotChat: true },
      { userId: "alex", botId: "reviewer", isBotChat: false },
    ]) {
      const session = await orchestrator.createSession(options)
      await store.updateSession(session.id, { sandboxId: "sandbox", sandboxEndpoint: "https://runner.example.test" })
      await store.appendEvent(session.id, null, "task_result", { text: "prior report" })
      const { run } = await orchestrator.startTurn({ userId: session.userId, sessionId: session.id, prompt: "Review",
        initiator: { source: "web", userId: session.userId } })
      await new Promise(resolve => setImmediate(resolve))
      for (let attempt = 0; attempt < 100 && !(await store.getRun(run.id))?.finishedAt; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 2))
      }
      const events = await store.listEvents(session.id)
      assert.equal(events.at(-1)?.payload.text, "done")
    }
    assert.equal(listedDelegation, true)
    for (const turn of turns) assert.doesNotMatch(JSON.stringify([turn.prompt, turn.history]), /prior report/)
  })

  it("withholds both PR publishing and delegation from a task-result follow-up", async t => {
    const { app, store, orchestrator, close } = await fixture()
    t.after(close)
    const bot = (await app.inject({ method: "POST", url: "/api/bots", payload: { name: "Reviewer" } })).json().bot
    const session = await orchestrator.createSession({ userId: bot.ownerId, botId: bot.id, isBotChat: true })
    await store.updateSession(session.id, { sandboxId: "sandbox", sandboxEndpoint: "https://runner.example.test" })
    let listed: { statusCode: number; body: string } | undefined
    let payloadSent: RunnerTurnRequest | undefined
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      assert.equal(url, "https://runner.example.test/turns")
      const turn = JSON.parse(String(init.body)) as RunnerTurnRequest
      if (turn.delegation) {
        listed = await app.inject({
          method: "POST", url: new URL(turn.delegation.url).pathname,
          headers: { authorization: "Bearer " + turn.delegation.token, accept: "application/json, text/event-stream" },
          payload: { id: 1, jsonrpc: "2.0", method: "tools/list", params: {} },
        })
      }
      payloadSent = turn
      return new Response(JSON.stringify({ type: "complete", text: "done" }) + "\n")
    })
    const { run } = await orchestrator.startTurn({
      userId: session.userId, sessionId: session.id, prompt: "Publish the work", operationKey: taskFollowupPrefix + "child",
    })
    for (let attempt = 0; attempt < 100 && !(await store.getRun(run.id))?.finishedAt; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 2))
    }
    assert.equal(payloadSent?.initiatorUserId, null)
    assert.equal(payloadSent.delegation, undefined)
    assert.equal(listed, undefined)
  })

  it("saves instructions the owner teaches in chat and keeps the tool out of other users' chats", async t => {
    const { app, store, orchestrator, close } = await fixture()
    t.after(close)
    // Whitespace-only saved instructions must read as "no instructions" to the tool.
    const bot = (await app.inject({ method: "POST", url: "/api/bots", payload: { name: "Scout", maxChildSessions: 0, systemPrompt: "  \n" } })).json().bot
    // A workspace version the owner's own save matches is taken by it, not left waiting for review.
    await botStore(store).upsertBot({ ...bot, visibility: "public", workspaceEdit: { ...bot, systemPrompt: "Review release notes weekly." } })
    const long = "Review release notes weekly. Lead with breaking changes.".padEnd(30_000, " Flag renamed packages.")
    const prompts: string[] = []
    const listings: string[] = []
    const saves: string[] = []
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      assert.equal(url, "https://runner.example.test/turns")
      const turn = JSON.parse(String(init.body)) as RunnerTurnRequest
      prompts.push(turn.prompt)
      if (turn.delegation) {
        const mcp = (payload: object) => app.inject({
          method: "POST", url: new URL(turn.delegation!.url).pathname,
          headers: { authorization: "Bearer " + turn.delegation!.token, accept: "application/json, text/event-stream" },
          payload,
        })
        const listing = (await mcp({ id: 1, jsonrpc: "2.0", method: "tools/list", params: {} })).body
        listings.push(listing)
        if (listing.includes('"name":"update_bot_instructions"')) {
          const save = (id: number, args: Record<string, string>) => mcp({ id, jsonrpc: "2.0", method: "tools/call", params: {
            name: "update_bot_instructions", arguments: args,
          } })
          saves.push((await save(2, { instructions: "Review release notes weekly.", replaces: "" })).body)
          // A stale replacement must not erase the newer save; retrying with the current text works.
          saves.push((await save(3, { instructions: "Review changelogs.", replaces: "" })).body)
          // Instructions longer than any input cap must stay replaceable and saveable.
          saves.push((await save(4, { instructions: long, replaces: "Review release notes weekly." })).body)
        }
      }
      return new Response(JSON.stringify({ type: "complete", text: "done" }) + "\n")
    })
    const turn = async (userId: string, operationKey?: string) => {
      const session = await orchestrator.createSession({ userId, botId: bot.id, isBotChat: true })
      await store.updateSession(session.id, { sandboxId: "sandbox", sandboxEndpoint: "https://runner.example.test" })
      const { run } = await orchestrator.startTurn({ userId, sessionId: session.id, prompt: "Your job is release notes", operationKey,
        initiator: operationKey ? undefined : { source: "web", userId } })
      for (let attempt = 0; attempt < 100 && !(await store.getRun(run.id))?.finishedAt; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 2))
      }
    }
    await turn(bot.ownerId)
    assert.match(prompts[0], /update_bot_instructions/)
    assert.match(listings[0], /"name":"update_bot_instructions"/)
    assert.doesNotMatch(listings[0], /"name":"delegate_task"/)
    assert.match(saves[0], /Saved\./)
    assert.match(saves[1], /changed while you were chatting[\s\S]*Review release notes weekly\./)
    assert.match(saves[2], /Saved\./)
    const taught = await botStore(store).getBot(bot.id)
    assert.deepEqual([taught?.systemPrompt, taught?.workspaceEdit], [long, null])
    assert.equal((await app.inject({ method: "PATCH", url: `/api/bots/${bot.id}`, payload: { visibility: "organization" } })).statusCode, 200)

    // A wake turn carries untrusted event text: no tool and no hint for it.
    await turn(bot.ownerId, wakePrefix + "scheduled-check")
    assert.doesNotMatch(prompts[1], /update_bot_instructions/)
    assert.equal(listings.length, 1)

    await turn("sam")
    assert.doesNotMatch(prompts[2], /update_bot_instructions/)
    assert.match(prompts[2], /Review release notes weekly\. Lead with breaking changes\./)
    // Another user's chat on a chat-only bot gets no delegation server at all.
    assert.equal(listings.length, 1)
  })

  it("switches a bot chat's agent and model without changing the bot or losing its conversation", async t => {
    const { app, store, close } = await fixture()
    t.after(close)
    const post = (url: string, payload?: object) => app.inject({ method: "POST", url, payload })
    const { bot } = (await post("/api/bots", { name: "Reviewer", harnessId: "codex", modelId: "test/default" })).json()
    const chatPath = `/api/bots/${bot.id}/chat`
    const { session } = (await post(chatPath)).json()
    const path = `/api/sessions/${session.id}`
    const modelOnly = await post(`${path}/switch-harness`, { harnessId: "codex", modelId: "test/override" })
    assert.equal(modelOnly.statusCode, 200, modelOnly.body)
    for (const harnessId of ["claude-code", "codex"]) {
      const switched = await post(`${path}/switch-harness`, { harnessId, fallbackModelId: "test/fallback" })
      assert.equal(switched.statusCode, 200, switched.body)
      assert.equal(switched.json().session.modelId, "test/override")
      assert.equal((await store.getSession(session.id))?.botChatModelOverride, true)
    }
    const turn = await post(`${path}/messages`, { content: "Use my choice for this bot chat" })
    assert.equal(turn.statusCode, 202, turn.body)
    assert.deepEqual([turn.json().run.harnessId, turn.json().run.modelId], ["codex", "test/override"])

    const nextBot = (await post("/api/bots", { name: "Editor", harnessId: "codex", modelId: "test/default" })).json().bot
    const nextChat = `/api/bots/${nextBot.id}/chat`
    const { session: next } = (await post(nextChat)).json()
    await store.appendEvent(next.id, null, "status", { message: "Existing transcript" })
    const nextPath = `/api/sessions/${next.id}`
    const agentOnly = await post(`${nextPath}/switch-harness`, { harnessId: "claude-code", fallbackModelId: "test/claude" })
    assert.equal(agentOnly.statusCode, 200, agentOnly.body)
    assert.equal(agentOnly.json().session.modelId, "test/claude")
    assert.equal((await store.getSession(next.id))?.botChatModelOverride, false)
    const returned = await post(`${nextPath}/switch-harness`, { harnessId: "codex", fallbackModelId: "test/codex" })
    assert.equal(returned.statusCode, 200, returned.body)
    assert.equal(returned.json().session.modelId, "test/default")
    assert.equal((await store.getSession(next.id))?.botChatModelOverride, false)
    const switched = await post(`${nextPath}/switch-harness`, { harnessId: "claude-code", modelId: "test/new" })
    assert.equal(switched.statusCode, 200, switched.body)
    const reopened = (await post(nextChat)).json().session
    assert.deepEqual([reopened.id, reopened.botId, reopened.isBotChat, reopened.harnessId, reopened.modelId],
      [next.id, nextBot.id, true, "claude-code", "test/new"])
    assert.equal((await store.listEvents(next.id))[0].payload.message, "Existing transcript")
    const nextTurn = await post(`${nextPath}/messages`, { content: "Continue the same conversation" })
    assert.equal(nextTurn.statusCode, 202, nextTurn.body)
    assert.deepEqual([nextTurn.json().run.harnessId, nextTurn.json().run.modelId], ["claude-code", "test/new"])
    assert.equal((await botStore(store).getBot(nextBot.id))!.modelId, "test/default")
    await new Promise(resolve => setImmediate(resolve))
    await app.inject({ method: "PATCH", url: `/api/bots/${nextBot.id}`, payload: { enabled: false } })
    assert.equal((await post(`${nextPath}/switch-harness`, { harnessId: "codex" })).statusCode, 409)
  })

  it("reopens a restricted bot chat but does not create or run new work on its harness", async t => {
    const { app, store, close } = await fixture()
    t.after(close)
    const post = (url: string, payload?: object) => app.inject({ method: "POST", url, payload })
    const { bot } = (await post("/api/bots", { name: "Reviewer", harnessId: "codex" })).json()
    const { bot: newBot } = (await post("/api/bots", { name: "Writer", harnessId: "codex" })).json()
    const chatPath = `/api/bots/${bot.id}/chat`
    const first = await post(chatPath)
    assert.equal(first.statusCode, 200, first.body)
    const { id } = first.json().session
    await store.putSetting(DISABLED_HARNESSES_KEY, {
      disabledHarnessIds: [],
      roleRules: [{ teamId: "team-default", role: "admin", disabledHarnessIds: ["codex"] }],
    })
    assert.equal((await app.inject({ method: "PATCH", url: `/api/bots/${bot.id}`, payload: { name: "New name" } })).statusCode, 200)
    const reopened = await post(chatPath)
    assert.equal(reopened.statusCode, 200, reopened.body)
    assert.deepEqual([reopened.json().session.id, reopened.json().session.title], [id, "New name"])
    for (const response of [
      await post(`/api/sessions/${id}/messages`, { content: "Continue" }),
      await post(`/api/bots/${newBot.id}/chat`),
      await post(`/api/bots/${newBot.id}/delegate`, { prompt: "Review a PR" }),
    ]) {
      assert.equal(response.statusCode, 400, response.body)
      assert.match(response.json().error, /disabled for your role on this team/)
    }
    assert.deepEqual((await store.listSessions()).map(session => session.id), [id])
    assert.deepEqual(await store.listRuns(id), [])
  })

  it("requires a meaningful task and refuses disabled bots before creating a session", async t => {
    const { app, store, close } = await fixture()
    t.after(close)
    const bot = (await app.inject({ method: "POST", url: "/api/bots", payload: { name: "Reviewer", systemPrompt: "Find concrete bugs.", harnessId: "codex" } })).json().bot
    for (const payload of [{}, { prompt: "" }, { prompt: "  " }, { prompt: 12 }]) {
      assert.equal((await app.inject({ method: "POST", url: `/api/bots/${bot.id}/delegate`, payload })).statusCode, 400)
    }
    assert.equal((await store.listSessions()).length, 0)
    const chat = async () => (await app.inject({ method: "POST", url: `/api/bots/${bot.id}/chat` })).json().session
    const parent = await chat()
    assert.equal(parent.id, (await chat()).id)
    const delegate = (parentSessionId: string) => app.inject({ method: "POST", url: `/api/bots/${bot.id}/delegate`,
      payload: { prompt: "  Review PR 941 and include the affected source locations  ", parentSessionId, operationKey: "review-once" } })
    assert.equal((await delegate("missing")).statusCode, 404)
    const [first, second] = await Promise.all([delegate(parent.id), delegate(parent.id)])
    assert.deepEqual([first.statusCode, second.statusCode].sort(), [200, 201])
    const { session, run } = first.json()
    assert.equal(second.json().run.id, run.id)
    assert.equal(session.botId, bot.id)
    assert.equal(session.harnessId, "codex")
    assert.equal(session.parentSessionId, parent.id)
    assert.equal(run.prompt, "Review PR 941 and include the affected source locations")
    // The intentionally empty pool fails the child. Failures must return to chat too.
    await new Promise(resolve => setImmediate(resolve))
    const events = await store.listEvents(parent.id)
    assert.deepEqual(events.slice(0, 2).map(e => e.kind), ["task_started", "task_result"])
    assert.equal(events[1].payload.status, "failed")
    assert.equal(events[1].payload.taskId, session.id)
    assert.equal(events[1].payload.title, "Reviewer: Review PR 941 and include the affected source…")
    const [followup] = await store.listRuns(parent.id)
    assert.match(followup.prompt, /"status":"failed"/)
    await app.inject({ method: "PATCH", url: `/api/bots/${bot.id}`, payload: { enabled: false } })
    const disabled = await delegate(parent.id)
    assert.equal(disabled.statusCode, 400)
    assert.match(disabled.json().error, /disabled/)
    assert.equal((await store.listSessions()).length, 2)
  })
})
