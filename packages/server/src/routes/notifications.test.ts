import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { it, type TestContext } from "node:test"
import pg from "pg"
import type { AskedPerson, Session, SessionEvent, SessionNotifications } from "@moyai/shared"
import { injectAsUser, signSessionToken, type AuthUser } from "../auth/auth.js"
import { loadConfig } from "../config.js"
import { MemoryStore, PostgresStore } from "../db/store.js"
import { createServer } from "../index.js"
import { botStore } from "../plugins/bots/store.js"
import { WarmEndpointPoolProvider } from "../runtime/opensandbox.js"

const databaseUrl = process.env.MOYAI_TEST_DATABASE_URL
type Method = "GET" | "POST" | "PATCH" | "DELETE"

// A server on Postgres sweeps the whole database for abandoned runs when it starts, so it
// gets a database of its own and never touches a run another test file left unfinished.
async function ownDatabase() {
  const admin = new pg.Pool({ connectionString: databaseUrl })
  const database = `moyai_notifications_${randomUUID().replaceAll("-", "")}`
  await admin.query(`CREATE DATABASE "${database}"`)
  const url = new URL(databaseUrl!)
  url.pathname = `/${database}`
  const drop = async () => {
    try { await admin.query(`DROP DATABASE "${database}"`) } finally { await admin.end() }
  }
  return { store: new PostgresStore(url.toString()), drop }
}

async function serve(t: TestContext, backend: string) {
  const config = loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false" })
  const database = backend === "postgres" ? await ownDatabase() : undefined
  const { app, store, orchestrator, close } = await createServer({
    config, sandboxes: new WarmEndpointPoolProvider([]), store: database?.store ?? new MemoryStore(),
  }).catch(async error => {
    await database?.drop().catch(() => {})
    throw error
  })
  t.after(async () => {
    try { await close() } finally { await database?.drop() }
  })
  /** Someone in the directory who can sign in. */
  const person = async (name: string, extra: { disabled?: boolean; emailVerified?: boolean; teamId?: string | null } = {}): Promise<AuthUser> => {
    const id = `${name.toLowerCase().replace(/\W+/g, "-")}-${randomUUID()}`
    const user: AuthUser = { id, email: `${id}@example.test`, name, role: "member", teamId: extra.teamId ?? "team-default" }
    await store.createUser({
      ...user, passwordHash: null, emailVerified: extra.emailVerified ?? true, disabled: extra.disabled ?? false,
      sessionEpoch: 0, grantIds: [], createdAt: new Date().toISOString(), lastSignInAt: null,
    })
    return user
  }
  const call = (as: AuthUser, method: Method, url: string, payload?: object, headers: Record<string, string> = {}) =>
    app.inject({ method, url, headers: { authorization: `Bearer ${signSessionToken(as, config.sessionSecret)}`, ...headers }, payload })
  const chat = (owner: AuthUser, title = "Pricing page", extra: object = {}) =>
    orchestrator.createSession({ userId: owner.id, teamId: owner.teamId, title, ...extra })
  /** A comment that names each person once, in order, after `text`. */
  const ask = (owner: AuthUser, session: Session, people: AuthUser[], text = "can you check this?", extra: object = {}) => {
    let content = ""
    const mentions = people.map(one => {
      const start = content.length
      content += `@${one.name} `
      return { start, email: one.email }
    })
    return call(owner, "POST", `/api/sessions/${session.id}/messages`, { content: content + text, people: mentions, ...extra })
  }
  const say = (as: AuthUser, session: Session, content: string, extra: object = {}) =>
    call(as, "POST", `/api/sessions/${session.id}/messages`, { content, ...extra })
  const notifications = async (as: AuthUser) => {
    const listed = await call(as, "GET", "/api/notifications")
    assert.equal(listed.statusCode, 200, listed.body)
    return listed.json() as SessionNotifications
  }
  const listed = async (as: AuthUser) => ((await call(as, "GET", "/api/sessions")).json().sessions as Session[]).map(session => session.id)
  return { app, store, orchestrator, config, person, call, chat, ask, say, notifications, listed }
}

for (const backend of ["memory", "postgres"]) {
  const options = { skip: backend === "postgres" && !databaseUrl }

  it(`${backend}: a mention is a comment that notifies each person named once, and nobody else`, options, async t => {
    const { store, person, call, chat, ask, notifications, listed } = await serve(t, backend)
    const [ishaan, tin, moe, bystander] = await Promise.all(["Ishaan Jaffer", "Tin", "Moe", "Bystander"].map(name => person(name)))
    const session = await chat(ishaan, "Pricing page copy for the enterprise launch")
    const before = (await store.getSession(session.id))!

    const sent = await ask(ishaan, session, [tin, moe], "which of these reads better?")
    assert.equal(sent.statusCode, 202, sent.body)
    const comment = sent.json().comment as SessionEvent
    assert.equal(comment.kind, "comment")
    assert.equal(comment.runId, null)
    assert.deepEqual(comment.payload, {
      text: "@Tin @Moe which of these reads better?",
      author: { id: ishaan.id, name: "Ishaan Jaffer" },
      people: [{ start: 0, userId: tin.id, name: "Tin" }, { start: 5, userId: moe.id, name: "Moe" }],
    })
    // The agent was not asked anything, and the owner's row is where it was.
    assert.deepEqual(await store.listRuns(session.id), [])
    const after = (await store.getSession(session.id))!
    assert.equal(after.status, before.status)
    assert.equal(after.updatedAt, before.updatedAt)
    assert.equal(after.lastActiveAt, before.lastActiveAt)
    assert.equal(after.needsYou ?? null, null)
    assert.equal(after.lastUserMessage ?? null, null)

    for (const asked of [tin, moe]) {
      const list = await notifications(asked)
      assert.equal(list.unread, 1)
      assert.equal(list.notifications.length, 1)
      const [line] = list.notifications
      assert.deepEqual({ ...line, id: "", createdAt: "" }, {
        id: "", kind: "asked", sessionId: session.id, sessionTitle: "Pricing page copy for the enterprise launch",
        from: "Ishaan Jaffer", text: "@Tin @Moe which of these reads better?", eventSeq: comment.seq, createdAt: "", read: false, answered: false,
      })
      // Nothing joins their session list.
      assert.deepEqual(await listed(asked), [])
    }
    assert.deepEqual(await notifications(bystander), { notifications: [], unread: 0 })
    assert.deepEqual(await notifications(ishaan), { notifications: [], unread: 0 })

    // Being asked in opens the conversation to read, and nothing else.
    const opened = await call(tin, "GET", `/api/sessions/${session.id}`)
    assert.equal(opened.statusCode, 200, opened.body)
    assert.equal(opened.json().session.sharedBy, "Ishaan Jaffer")
    assert.equal(opened.json().session.askedIn, true)
    assert.equal((await call(ishaan, "GET", `/api/sessions/${session.id}`)).json().session.askedIn, undefined)
    assert.deepEqual(opened.json().events.map((event: SessionEvent) => event.kind), ["comment"])
    assert.deepEqual(opened.json().asks, [{ userId: moe.id, name: "Moe", answered: false }, { userId: tin.id, name: "Tin", answered: false }])
    assert.deepEqual(opened.json().approvals, [])
    assert.equal((await call(tin, "GET", `/api/sessions/${session.id}/history?before=${comment.seq + 1}`)).statusCode, 200)
    for (const [method, path, payload] of [
      ["PATCH", "", { title: "Mine now" }], ["PATCH", "", { pinned: true }], ["DELETE", "", undefined], ["POST", "/interrupt", {}],
      ["GET", "/git", undefined], ["GET", "/workspace/files", undefined], ["DELETE", `/asks/${moe.id}`, undefined],
      ["POST", "/switch-harness", { harnessId: "codex" }],
    ] as const) {
      const refused = await call(tin, method, `/api/sessions/${session.id}${path}`, payload)
      assert.equal(refused.statusCode, 404, `${method} ${path}: ${refused.body}`)
    }
    assert.equal((await store.getSession(session.id))!.title, "Pricing page copy for the enterprise launch")
    // Someone who was not named cannot open it, and an agent acting as someone who was cannot either.
    assert.equal((await call(bystander, "GET", `/api/sessions/${session.id}`)).statusCode, 404)
    assert.equal((await call(bystander, "POST", `/api/sessions/${session.id}/messages`, { content: "hello" })).statusCode, 404)
    const acting = await injectAsUser(tin, headers => Promise.all([
      call(tin, "GET", `/api/sessions/${session.id}`, undefined, headers), call(tin, "GET", "/api/notifications", undefined, headers),
    ]))
    assert.deepEqual(acting.map(response => response.statusCode), [404, 401])
    // The owner sees who was asked too.
    assert.equal((await call(ishaan, "GET", `/api/sessions/${session.id}`)).json().asks.length, 2)
  })

  it(`${backend}: a reply goes to the owner under the replier's name and does not run the agent`, options, async t => {
    const { store, person, call, chat, ask, say, notifications } = await serve(t, backend)
    const [ishaan, tin, moe] = await Promise.all(["Ishaan", "Tin", "Moe"].map(name => person(name)))
    const session = await chat(ishaan)
    assert.equal((await ask(ishaan, session, [tin, moe])).statusCode, 202)

    const replied = await say(tin, session, "The second one.")
    assert.equal(replied.statusCode, 202, replied.body)
    const reply = replied.json().comment as SessionEvent
    assert.deepEqual(reply.payload, { text: "The second one.", author: { id: tin.id, name: "Tin" } })
    assert.deepEqual(await store.listRuns(session.id), [])

    const owner = await notifications(ishaan)
    assert.equal(owner.unread, 1)
    assert.deepEqual(owner.notifications.map(({ kind, from, text, eventSeq, read, answered }) => ({ kind, from, text, eventSeq, read, answered })),
      [{ kind: "replied", from: "Tin", text: "The second one.", eventSeq: reply.seq, read: false, answered: false }])
    const asks = (await call(ishaan, "GET", `/api/sessions/${session.id}`)).json().asks as AskedPerson[]
    assert.deepEqual(asks, [{ userId: moe.id, name: "Moe", answered: false }, { userId: tin.id, name: "Tin", answered: true }])
    // Tin replied without marking the line read first. Replying reads it.
    assert.deepEqual((({ unread, notifications: [line] }) => ({ unread, read: line.read, answered: line.answered }))(await notifications(tin)),
      { unread: 0, read: true, answered: true })
    // Moe is not told about Tin's reply.
    assert.equal((await notifications(moe)).unread, 1)
    assert.equal((await notifications(moe)).notifications.length, 1)

    // A second reply moves the owner's one line from Tin to the newer reply. It does not add another.
    const again = (await say(tin, session, "Actually the first.")).json().comment as SessionEvent
    const next = await notifications(ishaan)
    assert.equal(next.notifications.length, 1)
    assert.equal(next.notifications[0].eventSeq, again.seq)
    assert.equal((await say(moe, session, "Second for me.")).statusCode, 202)
    assert.deepEqual((await notifications(ishaan)).notifications.map(line => line.from), ["Moe", "Tin"])

    // Someone asked in can only reply: no asking others in, no files, no tools.
    const chained = await call(tin, "POST", `/api/sessions/${session.id}/messages`, { content: "@Moe look", people: [{ start: 0, email: moe.email }] })
    assert.equal(chained.statusCode, 403, chained.body)
    assert.equal((await say(tin, session, "@github look", { mentions: [{ kind: "connector", start: 0, name: "github" }] })).statusCode, 400)
    assert.equal((await say(tin, session, "x".repeat(10_001))).statusCode, 400)
    assert.deepEqual(await store.listRuns(session.id), [])
  })

  it(`${backend}: asking the same person again keeps one notification and makes it unread`, options, async t => {
    const { person, call, chat, ask, say, notifications } = await serve(t, backend)
    const [ishaan, tin] = await Promise.all(["Ishaan", "Tin Nguyen"].map(name => person(name)))
    const session = await chat(ishaan)
    // Named twice in one comment.
    const twice = await ask(ishaan, session, [tin, tin])
    assert.equal(twice.statusCode, 202, twice.body)
    let list = await notifications(tin)
    assert.equal(list.notifications.length, 1)
    const { id } = list.notifications[0]

    const read = await call(tin, "POST", "/api/notifications/read", { ids: [id] })
    assert.equal(read.statusCode, 200, read.body)
    assert.equal(read.json().unread, 0)
    assert.equal(read.json().notifications[0].read, true)
    assert.equal((await say(tin, session, "Done.")).statusCode, 202)
    assert.equal((await notifications(tin)).notifications[0].answered, true)

    const second = (await ask(ishaan, session, [tin], "one more thing")).json().comment as SessionEvent
    list = await notifications(tin)
    assert.equal(list.notifications.length, 1)
    assert.equal(list.unread, 1)
    assert.deepEqual({ id: list.notifications[0].id, seq: list.notifications[0].eventSeq, read: list.notifications[0].read, answered: list.notifications[0].answered },
      { id, seq: second.seq, read: false, answered: false })

    // The same request sent twice posts one comment.
    const key = { operationKey: `op-${randomUUID()}` }
    const first = await ask(ishaan, session, [tin], "retry me", key)
    const retried = await ask(ishaan, session, [tin], "retry me", key)
    assert.equal(first.statusCode, 202)
    assert.deepEqual(retried.json(), { deduplicated: true })
    const events = (await call(ishaan, "GET", `/api/sessions/${session.id}`)).json().events as SessionEvent[]
    assert.equal(events.filter(event => event.payload.text === "@Tin Nguyen retry me").length, 1)
  })

  it(`${backend}: refuses to ask in yourself, an account that cannot sign in, a stranger, or anyone from a private or bot session`, options, async t => {
    const { store, person, call, chat, ask, notifications } = await serve(t, backend)
    const [ishaan, tin] = await Promise.all(["Ishaan", "Tin"].map(name => person(name)))
    const disabled = await person("Dana", { disabled: true })
    const unverified = await person("Uma", { emailVerified: false })
    const session = await chat(ishaan)
    const refusal = { error: "You can ask in a teammate with an active account, and not yourself." }

    for (const who of [ishaan, disabled, unverified, { ...tin, email: "nobody@example.test" }]) {
      const refused = await ask(ishaan, session, [who])
      assert.equal(refused.statusCode, 400, refused.body)
      assert.deepEqual(refused.json(), refusal)
    }
    // One bad name refuses the whole comment, so nobody is told about a message that was not posted.
    assert.equal((await ask(ishaan, session, [tin, disabled])).statusCode, 400)
    // The text must say the name where the mention points, as skill and connector mentions must.
    const misplaced = await call(ishaan, "POST", `/api/sessions/${session.id}/messages`, { content: "hey Tin", people: [{ start: 0, email: tin.email }] })
    assert.deepEqual([misplaced.statusCode, misplaced.json().error], [400, "Invalid message mention."])
    const withTool = await call(ishaan, "POST", `/api/sessions/${session.id}/messages`, {
      content: "@Tin @github", people: [{ start: 0, email: tin.email }], mentions: [{ kind: "connector", start: 5, name: "github" }],
    })
    assert.equal(withTool.statusCode, 400, withTool.body)

    const agent = await injectAsUser(ishaan, headers => call(ishaan, "POST", `/api/sessions/${session.id}/messages`,
      { content: "@Tin look", people: [{ start: 0, email: tin.email }] }, headers))
    assert.equal(agent.statusCode, 403, agent.body)

    const secret = await chat(ishaan, "Secret", { incognito: true })
    const incognito = await ask(ishaan, secret, [tin])
    assert.deepEqual([incognito.statusCode, incognito.json().error], [400, "Incognito chats stay private, so nobody can be asked in."])
    const botId = `bot-${randomUUID()}`
    const now = new Date().toISOString()
    await botStore(store).upsertBot({
      id: botId, ownerId: ishaan.id, name: "Reviewer", description: "", systemPrompt: "", harnessId: "codex", modelId: "selected-model",
      enabled: true, visibility: "private", createdAt: now, updatedAt: now,
    } as Parameters<ReturnType<typeof botStore>["upsertBot"]>[0])
    const botChat = await chat(ishaan, "Bot chat", { botId, isBotChat: true })
    const bot = await ask(ishaan, botChat, [tin])
    assert.equal(bot.statusCode, 400, bot.body)

    assert.deepEqual(await notifications(tin), { notifications: [], unread: 0 })
    for (const one of [session, secret, botChat]) {
      assert.equal((await store.listEvents(one.id)).length, 0)
      assert.equal((await call(tin, "GET", `/api/sessions/${one.id}`)).statusCode, 404)
    }
    // Someone on another team of the same workspace can be asked, as they can be given a bot.
    const other = await person("Otto", { teamId: "team-other" })
    assert.equal((await ask(ishaan, session, [other])).statusCode, 202)
    assert.equal((await notifications(other)).unread, 1)
    assert.equal((await call(other, "GET", `/api/sessions/${session.id}`)).statusCode, 200)
  })

  it(`${backend}: only the recipient reads or clears a notification`, options, async t => {
    const { person, call, chat, ask, notifications } = await serve(t, backend)
    const [ishaan, tin, moe] = await Promise.all(["Ishaan", "Tin", "Moe"].map(name => person(name)))
    const sessions = await Promise.all(["One", "Two", "Three"].map(title => chat(ishaan, title)))
    for (const session of sessions) assert.equal((await ask(ishaan, session, [tin, moe])).statusCode, 202)

    const mine = await notifications(tin)
    assert.equal(mine.unread, 3)
    assert.deepEqual(mine.notifications.map(line => line.sessionTitle), ["Three", "Two", "One"])
    // Moe names Tin's lines. None of them change, and Moe's own stay unread.
    const foreign = await call(moe, "POST", "/api/notifications/read", { ids: mine.notifications.map(line => line.id) })
    assert.equal(foreign.statusCode, 200)
    assert.equal(foreign.json().unread, 3)
    assert.equal((await notifications(tin)).unread, 3)

    assert.equal((await call(tin, "POST", "/api/notifications/read", { ids: [mine.notifications[0].id] })).json().unread, 2)
    const all = await call(tin, "POST", "/api/notifications/read", {})
    assert.equal(all.json().unread, 0)
    assert.ok(all.json().notifications.every((line: { read: boolean }) => line.read))
    assert.equal((await notifications(moe)).unread, 3)
    // A page drawn for Tin and left open while Moe signed in marks nothing of Moe's.
    const stale = await call(moe, "POST", "/api/notifications/read", { reader: tin.id })
    assert.equal(stale.statusCode, 409)
    assert.equal((await notifications(moe)).unread, 3)
    assert.equal((await call(moe, "POST", "/api/notifications/read", { ids: [(await notifications(moe)).notifications[0].id], reader: moe.id })).json().unread, 2)
    assert.equal((await call(tin, "POST", "/api/notifications/read", { ids: [] })).statusCode, 400)
    assert.equal((await call(tin, "POST", "/api/notifications/read", { everyone: true })).statusCode, 400)
  })

  it(`${backend}: a person reached through a linked sign-in gets the notification and the session`, options, async t => {
    const { store, person, call, chat, ask, say, notifications } = await serve(t, backend)
    const [ishaan, tin] = await Promise.all(["Ishaan", "Tin"].map(name => person(name)))
    // Each has a second sign-in that their directory row holds as a grant, as a password account linked to SSO does.
    const linked = async (one: AuthUser): Promise<AuthUser> => {
      const id = `sso-${randomUUID()}`
      await store.updateUser(one.id, { addGrantId: id })
      return { ...one, id }
    }
    const [ishaanSso, tinSso] = [await linked(ishaan), await linked(tin)]
    const session = await chat(ishaanSso)

    assert.equal((await ask(ishaanSso, session, [ishaan])).statusCode, 400)
    assert.equal((await ask(ishaanSso, session, [tin])).statusCode, 202)
    assert.equal((await notifications(tinSso)).unread, 1)
    assert.equal((await notifications(tin)).unread, 1)
    assert.equal((await call(tinSso, "GET", `/api/sessions/${session.id}`)).statusCode, 200)
    assert.equal((await say(tinSso, session, "On it.")).statusCode, 202)
    const owner = await notifications(ishaanSso)
    assert.equal(owner.unread, 1)
    assert.equal(owner.notifications[0].kind, "replied")
    assert.equal((await call(ishaanSso, "DELETE", `/api/sessions/${session.id}/asks/${tin.id}`)).statusCode, 200)
    assert.equal((await call(tinSso, "GET", `/api/sessions/${session.id}`)).statusCode, 404)
  })

  it(`${backend}: someone asked in forks from the comment into a session of their own`, options, async t => {
    const { store, person, call, chat, ask, say, notifications, listed } = await serve(t, backend)
    const [ishaan, tin, moe, bystander] = await Promise.all(["Ishaan Jaffer", "Tin", "Moe", "Bystander"].map(name => person(name)))
    const session = await chat(ishaan, "Billing retry failure")
    await store.appendEvent(session.id, null, "user_message", { text: "why does the retry fail?" })
    await store.appendEvent(session.id, null, "assistant_message", { text: "The token expires first." })
    await store.appendEvent(session.id, null, "harness_switched", { linkedSessionId: "sess-other", targetHarnessId: "codex" })
    const asking = (await ask(ishaan, session, [tin, moe], "can you take the token part?")).json().comment as SessionEvent
    await store.appendEvent(session.id, null, "assistant_message", { text: "written after the comment" })
    const reply = (await say(tin, session, "on it")).json().comment as SessionEvent
    const before = (await store.getSession(session.id))!
    const fork = (seq: number, operationKey = randomUUID(), as = tin, headers?: Record<string, string>) =>
      call(as, "POST", `/api/sessions/${session.id}/fork`, { seq, operationKey }, headers)

    const key = randomUUID()
    const made = await fork(asking.seq, key)
    assert.equal(made.statusCode, 201, made.body)
    const mine = made.json().session as Session
    assert.deepEqual(
      [mine.userId, mine.teamId, mine.linkedFromSessionId, mine.title, mine.parentSessionId, mine.latestCheckpointKey, mine.sandboxId, mine.status],
      [tin.id, tin.teamId, session.id, "Billing retry failure", null, null, null, "idle"])
    // The conversation up to the comment and nothing after it, then one line that says where it came from.
    const copied = await store.listEvents(mine.id)
    assert.deepEqual(copied.map(event => [event.kind, event.runId, event.payload.text ?? event.payload.message]), [
      ["user_message", null, "why does the retry fail?"],
      ["assistant_message", null, "The token expires first."],
      ["comment", null, "@Tin @Moe can you take the token part?"],
      ["status", null, "Forked from Ishaan Jaffer’s session “Billing retry failure”. Ishaan Jaffer asked: “@Tin @Moe can you take the token part?”"],
    ])
    // The first turn of the fork is handed that conversation, as a harness switch hands its own.
    const handed = await store.recentTranscript(mine.id, mine.latestEventSeq + 1, ["user_message", "assistant_message", "status"], 10_000, "handoff")
    assert.deepEqual(handed.events.map(event => event.payload.text ?? event.payload.message), copied.filter(event => event.kind !== "comment")
      .map(event => event.payload.text ?? event.payload.message))

    // It is in their own list and nobody else's, and the owner's session is as it was.
    assert.deepEqual(await listed(tin), [mine.id])
    assert.deepEqual(await listed(ishaan), [session.id])
    assert.deepEqual(await listed(moe), [])
    for (const other of [ishaan, moe, bystander]) {
      assert.equal((await call(other, "GET", `/api/sessions/${mine.id}`)).statusCode, 404)
      assert.deepEqual((await store.participatedSessions(other.id, 50)).map(one => one.id), [])
    }
    assert.deepEqual(await store.getSession(session.id), before)
    assert.deepEqual(await notifications(ishaan).then(list => list.notifications.map(line => line.eventSeq)), [reply.seq])
    assert.equal((await call(tin, "GET", `/api/sessions/${mine.id}`)).json().session.askedIn, undefined)

    // The same press sent again finds that session. A new press makes another.
    const again = await fork(asking.seq, key)
    assert.deepEqual([again.statusCode, again.json().session.id], [201, mine.id])
    assert.equal((await store.listEvents(mine.id)).length, 4)
    const second = await fork(asking.seq)
    assert.notEqual(second.json().session.id, mine.id)
    assert.equal((await listed(tin)).length, 2)

    // Only from a comment that asked people in, and only by someone it asked.
    for (const seq of [1, reply.seq, 999]) {
      const refused = await fork(seq)
      assert.deepEqual([refused.statusCode, refused.json().error], [400, "Fork from a message that asked people in."])
    }
    assert.equal((await call(tin, "POST", `/api/sessions/${session.id}/fork`, { seq: asking.seq })).statusCode, 400)
    assert.equal((await fork(asking.seq, randomUUID(), ishaan)).statusCode, 403)
    assert.equal((await fork(asking.seq, randomUUID(), bystander)).statusCode, 404)
    assert.equal((await injectAsUser(tin, headers => fork(asking.seq, randomUUID(), tin, headers))).statusCode, 404)
    assert.equal((await injectAsUser(ishaan, headers => fork(asking.seq, randomUUID(), ishaan, headers))).statusCode, 403)
    assert.equal((await call(ishaan, "DELETE", `/api/sessions/${session.id}/asks/${tin.id}`)).statusCode, 200)
    assert.equal((await fork(asking.seq)).statusCode, 404)
    // What they forked while asked in stays theirs.
    assert.equal((await call(tin, "GET", `/api/sessions/${mine.id}`)).statusCode, 200)
    await store.updateSession(session.id, { incognito: true })
    assert.equal((await fork(asking.seq, randomUUID(), moe)).statusCode, 404)
    assert.equal((await listed(tin)).length, 2)
    assert.deepEqual(await listed(moe), [])
    // Deleting the owner's session leaves the fork.
    await store.deleteSession(session.id)
    assert.equal((await call(tin, "GET", `/api/sessions/${mine.id}`)).statusCode, 200)
  })

  it(`${backend}: removing someone, deleting the session or making it incognito ends their access and their notification`, options, async t => {
    const { store, person, call, chat, ask, say, notifications } = await serve(t, backend)
    const [ishaan, tin, moe] = await Promise.all(["Ishaan", "Tin", "Moe"].map(name => person(name)))
    const session = await chat(ishaan)
    assert.equal((await ask(ishaan, session, [tin, moe])).statusCode, 202)

    assert.equal((await call(moe, "DELETE", `/api/sessions/${session.id}/asks/${tin.id}`)).statusCode, 404)
    const removed = await call(ishaan, "DELETE", `/api/sessions/${session.id}/asks/${tin.id}`)
    assert.equal(removed.statusCode, 200, removed.body)
    assert.deepEqual(removed.json().asks, [{ userId: moe.id, name: "Moe", answered: false }])
    assert.equal((await call(ishaan, "DELETE", `/api/sessions/${session.id}/asks/${tin.id}`)).statusCode, 404)
    assert.deepEqual(await notifications(tin), { notifications: [], unread: 0 })
    assert.equal((await call(tin, "GET", `/api/sessions/${session.id}`)).statusCode, 404)
    assert.equal((await say(tin, session, "still here?")).statusCode, 404)
    assert.equal((await call(moe, "GET", `/api/sessions/${session.id}`)).statusCode, 200)

    // An incognito session is its owner's alone, whoever was asked in before.
    await store.updateSession(session.id, { incognito: true })
    assert.equal((await call(moe, "GET", `/api/sessions/${session.id}`)).statusCode, 404)
    assert.equal((await say(moe, session, "hello?")).statusCode, 404)
    assert.deepEqual(await notifications(moe), { notifications: [], unread: 0 })
    await store.updateSession(session.id, { incognito: false })
    assert.equal((await notifications(moe)).unread, 1)

    assert.equal((await say(moe, session, "Looks right.")).statusCode, 202)
    assert.equal((await notifications(ishaan)).unread, 1)
    assert.equal((await call(ishaan, "DELETE", `/api/sessions/${session.id}`)).statusCode, 200)
    assert.deepEqual(await notifications(moe), { notifications: [], unread: 0 })
    assert.deepEqual(await notifications(ishaan), { notifications: [], unread: 0 })
    assert.equal((await call(moe, "GET", `/api/sessions/${session.id}`)).statusCode, 404)
  })
}

it("requires a sign-in for notifications", async t => {
  const config = loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "accounts", MOYAI_TEMPORAL_ENABLED: "false", MOYAI_SESSION_SECRET: "s".repeat(48) })
  const { app, close } = await createServer({ config, sandboxes: new WarmEndpointPoolProvider([]), store: new MemoryStore() })
  t.after(close)
  assert.equal((await app.inject({ method: "GET", url: "/api/notifications" })).statusCode, 401)
  assert.equal((await app.inject({ method: "POST", url: "/api/notifications/read", payload: {} })).statusCode, 401)
})
