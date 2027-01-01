import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { WebClient } from "@slack/web-api"
import { WorkspaceError } from "../workspace/messages.js"
import { registerSearch } from "./search.js"
import { checkMembership } from "./thread.js"

async function setup(t: TestContext, origin?: string) {
  const pages: (Response | (() => Response))[] = []
  const requests: Array<{ method: string; params: URLSearchParams }> = []
  const bot = new WebClient(undefined, {
    retryConfig: { retries: 0 }, rejectRateLimitedCalls: true,
    fetch: async (url, init) => {
      requests.push({ method: new URL(url).pathname.split("/").at(-1)!, params: new URLSearchParams(String(init?.body)) })
      const response = pages.shift()
      if (!response) throw new Error("Unexpected Slack request")
      return typeof response === "function" ? response() : response
    },
  })
  const shared = new Set(["C1", "C5", "G1"])
  const server = new McpServer({ name: "slack", version: "1.0.0" })
  registerSearch(server, {
    binding: { botUserId: "UBOT" }, fromSlack: Boolean(origin), origin: origin ? { channel: origin } : undefined,
    readChannel: (_channel, action) => action(),
    async channel(id) {
      if (!shared.has(id) || (origin?.startsWith("C") && id === "G1")) throw new WorkspaceError("Channel access denied.", 403)
      return bot
    },
  })
  const client = new Client({ name: "test", version: "1.0.0" })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  t.after(async () => { await client.close(); await server.close() })
  const search = async (args: Record<string, string>, rejected = false) => {
    const response = await client.callTool({ name: "search_messages", arguments: args })
    assert.equal(Boolean(response.isError), rejected)
    const content = response.content as { text: string }[]
    return rejected ? content[0].text : JSON.parse(content[0].text)
  }
  return { pages, requests, search, shared }
}

test("search follows empty pages and preserves earlier thread roots when the parent did not match", async t => {
  const { pages, requests, search } = await setup(t, "C1")
  pages.push(Response.json({ ok: true, messages: [
    { ts: "15.2", text: "Root", reply_count: 2 },
    { ts: "14.2", text: "(aside) roadmap" },
    { ts: "13.2", text: "roadmap", hidden: true },
    { ts: "12.2", text: "roadmap", subtype: "message_deleted" },
  ], response_metadata: { next_cursor: "older" } }))
  pages.push(Response.json({ ok: true, messages: [
    { ts: "11.2", user: "U1", text: "The ROADMAP", edited: { ts: "11.9" }, metadata: { unrelated: "omit" } },
  ] }))
  const second = await search({ query: "roadmap" })
  assert.deepEqual(second.threads, [{ threadTs: "15.2", replies: 2 }])
  assert.equal(requests.length, 2)
  assert.equal(requests[1].method, "conversations.history")
  assert.equal(requests[1].params.get("cursor"), "older")
  assert.equal(requests[1].params.get("channel"), "C1")
  assert.deepEqual(second.matches, [{
    ts: "11.2", senderId: "U1", author: "U1", text: "The ROADMAP", edited: true,
    threadTs: "11.2", url: "https://slack.com/archives/C1/p112",
  }])
  pages.push(Response.json({ ok: true, messages: [
    { ts: "15.2", text: "Root" },
    { ts: "15.3", thread_ts: "15.2", user: "UBOT", text: "Roadmap v2" },
    { ts: "15.4", thread_ts: "14.5", text: "roadmap in another thread" },
    { ts: "15.5", thread_ts: "15.2", text: "roadmap v3" },
  ] }))
  const replies = await search({ query: "roadmap", threadTs: second.threads[0].threadTs, oldest: "15.2", latest: "15.5" })
  assert.equal(requests[2].method, "conversations.replies")
  assert.equal(requests[2].params.get("ts"), "15.2")
  assert.equal(requests[2].params.get("oldest"), "15.2")
  assert.equal(requests[2].params.get("latest"), "15.5")
  assert.deepEqual(replies.matches.map((m: { author: string }) => m.author), ["Moyai"])
  assert.equal(replies.matches[0].url, "https://slack.com/archives/C1/p153?thread_ts=15.2&cid=C1")
})

test("web and DMs require explicit channels and shared-channel requests respect the read policy", async t => {
  for (const origin of [undefined, "D1", "C1"]) {
    const { pages, requests, search, shared } = await setup(t, origin)
    if (origin !== "C1") await search({ query: "report" }, true)
    await search({ query: "report", channel: "D1" }, true)
    await search({ query: "report", channel: "C2" }, true)
    assert.equal(requests.length, 0)
    const args = { query: "report", channel: "G1" }
    if (origin === "C1") {
      await search(args, true)
      assert.equal(requests.length, 0)
      pages.push(Response.json({ ok: true, messages: [{ ts: "1.1", text: "report" }] }))
      assert.equal((await search({ ...args, channel: "C5" })).matches.length, 1)
      assert.equal(requests[0].params.get("channel"), "C5")
      continue
    }
    pages.push(Response.json({ ok: true, messages: [{ ts: "1.1", text: "report" }] }))
    assert.equal((await search(args)).matches.length, 1)
    shared.delete("G1")
    await search(args, true)
    assert.equal(requests.length, 1)
  }
})

test("revocation while reading discards the result, and Slack failures do not expose the API response", async t => {
  const { pages, search, shared } = await setup(t, "D1")
  const args = { channel: "G1", query: "plan" }
  pages.push(() => {
    shared.clear()
    return Response.json({ ok: true, messages: [{ ts: "2.0", text: "private plan" }] })
  })
  assert.doesNotMatch(await search(args, true), /private plan/)
  shared.add("G1")
  pages.push(Response.json({ ok: false, error: "missing_scope", warning: "private warning" }))
  const message = await search(args, true)
  assert.match(message, /permission/i)
  assert.doesNotMatch(message, /private warning/)
  pages.push(new Response(null, { status: 429, headers: { "retry-after": "60" } }))
  assert.match(await search(args, true), /60/)
  pages.push(Response.json({ ok: true, has_more: true, messages: [{ ts: "3.2", text: "more" }] }))
  const continued = await search(args)
  assert.equal(continued.partial, true)
  assert.deepEqual(continued.nextWindow, { latest: "3.2" })
})

test("a throttled scan resumes at the interrupted page and a repeated cursor cannot loop", async t => {
  const { pages, requests, search } = await setup(t, "C1")
  const args = { query: "release" }
  pages.push(Response.json({ ok: true, messages: [{ ts: "5.1", text: "notes", reply_count: 2 }], response_metadata: { next_cursor: "older" } }))
  pages.push(new Response(null, { status: 429, headers: { "retry-after": "60" } }))
  const interrupted = await search(args)
  assert.deepEqual(interrupted, {
    channel: "C1", partial: true, nextCursor: "older", retryAfterSeconds: 60,
    threads: [{ threadTs: "5.1", replies: 2 }],
  })
  pages.push(Response.json({ ok: true, messages: [], response_metadata: { next_cursor: "oldest" } }))
  pages.push(Response.json({ ok: true, messages: [{ ts: "3.4", text: "release" }], response_metadata: { next_cursor: "older" } }))
  const resumed = await search({ ...args, cursor: interrupted.nextCursor })
  assert.equal(resumed.matches.length, 1)
  assert.equal(resumed.nextCursor, undefined)
  assert.deepEqual(resumed.nextWindow, { latest: "3.4" })
  assert.deepEqual(requests.map(r => r.params.get("cursor")), [null, "older", "older", "oldest"])
})

test("cursorless pages advance past hidden messages in both Slack sort orders", async t => {
  const { pages, search } = await setup(t, "C1")
  const args = { query: "release" }
  pages.push(Response.json({ ok: true, has_more: true, messages: [
    { ts: "3.2", text: "!aside release" },
    { ts: "3.1", hidden: true, text: "private release" },
  ] }))
  const history = await search(args)
  assert.deepEqual(history.matches, [])
  assert.deepEqual(history.nextWindow, { latest: "3.1" })
  pages.push(Response.json({ ok: true, messages: [{ ts: "2.2", text: "release" }] }))
  assert.equal((await search({ ...args, ...history.nextWindow })).matches.length, 1)

  const thread = { ...args, threadTs: "2.2" }
  pages.push(Response.json({ ok: true, has_more: true, messages: [
    { ts: "2.3", thread_ts: thread.threadTs, subtype: "message_deleted" },
  ] }))
  const replies = await search(thread)
  assert.deepEqual(replies.matches, [])
  assert.deepEqual(replies.nextWindow, { oldest: "2.3" })
  pages.push(Response.json({ ok: true, messages: [{ ts: "2.4", thread_ts: thread.threadTs, text: "release" }] }))
  assert.equal((await search({ ...thread, ...replies.nextWindow })).matches.length, 1)
})

test("a deleted thread root still points to its visible replies", async t => {
  const { pages, search } = await setup(t, "C1")
  pages.push(Response.json({ ok: true, messages: [
    { ts: "4.2", thread_ts: "4.2", subtype: "tombstone", hidden: true, text: "deleted release", reply_count: 1 },
  ] }))
  const result = await search({ query: "release" })
  assert.deepEqual(result.matches, [])
  assert.deepEqual(result.threads, [{ threadTs: "4.2", replies: 1 }])
  pages.push(Response.json({ ok: true, messages: [
    { ts: "4.2", subtype: "tombstone", hidden: true, text: "deleted release" },
    { ts: "4.3", thread_ts: "4.2", text: "visible release" },
  ] }))
  const reply = await search({ query: "release", threadTs: result.threads[0].threadTs })
  assert.equal(reply.matches.length, 1)
  assert.equal(reply.matches[0].text, "visible release")
})

test("throttled reads with revoked access never return earlier thread roots", async t => {
  const { pages, search, shared } = await setup(t, "C1")
  pages.push(Response.json({ ok: true, messages: [{ ts: "5.1", text: "notes", reply_count: 2 }], response_metadata: { next_cursor: "older" } }))
  pages.push(() => {
    shared.clear()
    return new Response(null, { status: 429, headers: { "retry-after": "60" } })
  })
  assert.doesNotMatch(await search({ query: "release" }, true), /5\.1|notes/)
})

test("file-only messages match visible filenames, never private file metadata", async t => {
  const { pages, search } = await setup(t, "C1")
  const file = { id: "F1", name: "Release.txt", preview: "private snippet" }
  pages.push(Response.json({ ok: true, messages: [{ ts: "4.2", files: [file] }] }))
  const result = await search({ query: "release" })
  assert.equal(result.matches.length, 1)
  assert.match(JSON.stringify(result), /Release.txt/)
  assert.doesNotMatch(JSON.stringify(result), /private snippet/)
})

test("search matches a captioned filename in a channel or reply and ignores private previews", async t => {
  const { pages, search } = await setup(t, "C1")
  for (const threadTs of [undefined, "4.2"]) {
    const files = [{ id: "F1", name: "RELEASE.txt", preview: "private snippet" }]
    const message = { ts: "4.3", thread_ts: threadTs, text: "For review", files }
    pages.push(Response.json({ ok: true, messages: [
      message,
      { ...message, ts: "4.4", text: "!aside private note" },
      { ...message, ts: "4.5", hidden: true },
    ] }))
    const result = await search({ query: "release", ...(threadTs && { threadTs }) })
    assert.equal(result.matches.length, 1)
    assert.equal(result.matches[0].text, "For review")
    assert.match(JSON.stringify(result), /RELEASE.txt/)
    assert.doesNotMatch(JSON.stringify(result), /private/)
    pages.push(Response.json({ ok: true, messages: [message] }))
    assert.deepEqual((await search({ query: "private", ...(threadTs && { threadTs }) })).matches, [])
  }
})

test("search uses Slack's visible text and decodes escapes once, without rewriting filenames", async t => {
  const { pages, search } = await setup(t, "C1")
  const messages = [
    { ts: "4.2", text: "R&amp;D &lt;v2&gt; &amp;lt;next&amp;gt;" },
    { ts: "4.3", text: "No &amp; escapes" },
    { ts: "4.4", files: [{ name: "R&amp;D.txt" }] },
  ]
  pages.push(Response.json({ ok: true, messages }), Response.json({ ok: true, messages }))
  const phrase = await search({ query: "r&d <v2>" })
  assert.deepEqual(phrase.matches.map((m: { text: string }) => m.text), ["R&D <v2> &lt;next&gt;"])
  const literal = await search({ query: "amp" })
  assert.deepEqual(literal.matches.map((m: { text: string }) => m.text), ["R&amp;D.txt"])
})

test("one paginated membership scan must find all requesters", async () => {
  let calls = 0
  const bot = new WebClient(undefined, { fetch: async (_url, init) => {
    calls++
    const next = new URLSearchParams(String(init?.body)).get("cursor")
    return Response.json(next ? { ok: true, members: ["U2"] }
      : { ok: true, members: ["U1"], response_metadata: { next_cursor: "more" } })
  } })
  await checkMembership(bot, "C1", "U1", "U2")
  assert.equal(calls, 2)
  await assert.rejects(checkMembership(bot, "C1", "U1", "U3"), { statusCode: 403 })
})

test("a long miss returns the collected roots and resumes at the next page", async t => {
  t.mock.timers.enable({ apis: ["Date"] })
  const { pages, requests, search } = await setup(t, "C1")
  pages.push(() => {
    t.mock.timers.tick(10_000)
    return Response.json({ ok: true, messages: [{ ts: "10.1", text: "Notes", reply_count: 3 }],
      response_metadata: { next_cursor: "more" } })
  })
  pages.push(Response.json({ ok: true, messages: [{ ts: "9.1", text: "release" }] }))
  const query = { query: "release" }
  const first = await search(query)
  assert.equal(requests.length, 1)
  assert.deepEqual(first.threads, [{ threadTs: "10.1", replies: 3 }])
  assert.equal(first.partial, true)
  assert.equal(first.nextWindow, undefined)
  assert.equal(first.nextCursor, "more")
  const resumed = await search({ ...query, cursor: first.nextCursor })
  assert.equal(resumed.partial, undefined)
  assert.equal(resumed.matches[0].text, "release")
  assert.equal(requests[1].params.get("cursor"), "more")
})

test("search requires a channel in its schema when the conversation has none to default to", async t => {
  const schema = async (origin?: string) => {
    const server = new McpServer({ name: "slack", version: "1.0.0" })
    registerSearch(server, {
      binding: { botUserId: "UBOT" }, fromSlack: Boolean(origin), origin: origin ? { channel: origin } : undefined,
      readChannel: (_channel, action) => action(),
      async channel() { throw new WorkspaceError("Channel access denied.", 403) },
    })
    const client = new Client({ name: "test", version: "1.0.0" })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    await client.connect(clientTransport)
    t.after(async () => { await client.close(); await server.close() })
    const [tool] = (await client.listTools()).tools
    const input = tool.inputSchema as unknown as { required?: string[]; properties: { channel: { description: string } } }
    return { client, required: input.required ?? [], description: input.properties.channel.description }
  }
  const inChannel = await schema("C1")
  assert.deepEqual(inChannel.required, ["query"])
  assert.match(inChannel.description, /Defaults to the invoking channel/)
  // A Moyai chat and a Slack DM have no channel to search by default.
  for (const origin of [undefined, "D1"]) {
    const { client, required, description } = await schema(origin)
    assert.deepEqual(required.sort(), ["channel", "query"])
    assert.match(description, /Required: this conversation has no channel to default to/)
    const response = await client.callTool({ name: "search_messages", arguments: { query: "roadmap" } })
    assert.equal(response.isError, true)
    assert.match((response.content as { text: string }[])[0].text, /channel/)
  }
})
