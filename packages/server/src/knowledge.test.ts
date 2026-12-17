import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { it } from "node:test"
import { createServer } from "./index.js"
import { loadConfig } from "./config.js"
import { WarmEndpointPoolProvider } from "./runtime/opensandbox.js"
import { Knowledge, canUseMemory, targetsMemory } from "./knowledge.js"

it("uses the delegated account and only Memory v2 for listing, correcting and forgetting", async () => {
  const id = randomUUID()
  const calls: string[] = []
  const knowledge = new Knowledge({ exchange: async (user, path, init) => {
    assert.equal(user, "member")
    const [route, search] = path.split("?")
    calls.push(init!.method!)
    if (init?.method === "GET") {
      assert.equal(route, "/v2/memory")
      const params = new URLSearchParams(search)
      assert.equal(params.get("query"), "loop")
      assert.equal(params.get("scope"), "org")
      assert.equal(params.get("semantic"), "false")
      assert.equal(params.has("user_id"), false)
      return Response.json({ entries: [{ id, content: "Bot Loop", scope: "org", name: "Example", updated_at: "2026-09-01", can_edit: true }], next_offset: 50 })
    }
    assert.equal(path, `/v2/memory/${id}`)
    if (init?.method === "PATCH") assert.deepEqual(JSON.parse(String(init.body)), { content: "New definition" })
    return Response.json({ id, action: init?.method === "PATCH" ? "updated" : "forgotten" })
  } })
  const page = await knowledge.list("member", "loop", 0, "org")
  assert.equal(page.knowledge[0].name, "Example")
  assert.equal(page.nextOffset, 50)
  await knowledge.change("member", id, "New definition")
  await knowledge.change("member", id)
  assert.deepEqual(calls, ["GET", "PATCH", "DELETE"])
})

function result(value: unknown) {
  return Response.json({ content: [{ type: "text", text: JSON.stringify(value) }] })
}

it("never falls back to a shared credential or legacy storage after a denied or unsupported call", async () => {
  await assert.rejects(new Knowledge().list("member", "", 0), /Sign in/)
  for (const status of [403, 404, 500]) {
    let calls = 0
    const knowledge = new Knowledge({ exchange: async () => { calls++; return new Response(null, { status }) } })
    await assert.rejects(knowledge.list("member", "", 0), status === 500 ? /Try again/ : status === 404 ? /Memory v2.*upgrade/ : /access/)
    assert.equal(calls, 1)
  }
})

it("recognizes wrapped memory calls and revokes access as soon as steering joins", async t => {
  assert.equal(targetsMemory({ params: { arguments: { arguments: { litellm_tool_target: "litellm_memory" } } } }), true)
  assert.equal(targetsMemory({ params: { arguments: { content: "litellm_memory" } } }), false)
  const { store, orchestrator, close } = await createServer({
    config: loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false" }),
    sandboxes: new WarmEndpointPoolProvider([]),
  })
  t.after(close)
  const chat = await orchestrator.createSession({ userId: "alex", title: "Notes" })
  await store.appendEvent(chat.id, "run", "user_message", { text: "Hi" })
  assert.equal(await canUseMemory(store, chat.id, "run"), true)
  await store.updateGatewayGrant("slack:turn:run:participant:123", async () => "joined")
  assert.equal(await canUseMemory(store, chat.id, "run"), false)
})

it("uses the run's delegated revision without the service account session and withholds late results", async () => {
  const body = {
    id: 7, method: "tools/call",
    params: { name: "search_knowledge", arguments: { litellm_tool_target: "litellm_memory" } },
  }
  const access = { userId: "owner", revision: "current" }
  let permitted = true
  const knowledge = new Knowledge({ exchange: async (user, path, init, revision) => {
    assert.equal(user, access.userId)
    assert.equal(revision, access.revision)
    assert.equal(path, "/mcp-rest/tools/call")
    assert.equal(new Headers(init?.headers).has("mcp-session-id"), false)
    permitted = false
    return result({ entries: [] })
  } })
  await assert.rejects(knowledge.relay(access, body, async () => permitted), /no longer access/)
  const rpc = await knowledge.relay(access, body, async () => true)
  assert.equal(rpc.id, 7)
  assert.deepEqual(JSON.parse(rpc.result.content[0].text), { entries: [] })
})

it("normalizes direct, prefixed and virtual memory calls and rejects unrelated tools", async () => {
  const access = { userId: "owner", revision: "current" }
  const args = { litellm_tool_target: "litellm_memory", query: "recaps" }
  const call = (params: object) => knowledge.relay(access, { method: "tools/call", id: 1, params }, async () => true)
  const knowledge = new Knowledge({ exchange: async (_user, _path, init) => {
    const payload = JSON.parse(String(init?.body))
    assert.equal(payload.name, "search_knowledge")
    assert.deepEqual(payload.arguments, args)
    return result({ entries: [] })
  } })
  await call({ name: "litellm_search_memory", arguments: args })
  for (const prefix of ["", "memory-", "litellm_memory-", "memory__"]) {
    const name = prefix + "search_knowledge"
    await call({ name, arguments: args })
    await call({ name: "mcp_tool_call", arguments: { tool_name: name, arguments: args } })
  }
  for (const name of ["other-search_knowledge", "memory-unknown"]) {
    await assert.rejects(call({ name, arguments: args }))
    await assert.rejects(call({ name: "mcp_tool_call", arguments: { tool_name: name, arguments: args } }))
  }
  await assert.rejects(call({ name: "search_knowledge", arguments: {} }))
})

it("distinguishes revoked access during account exchange and propagates disconnects to writes", async () => {
  const access = { userId: "owner", revision: "current" }
  const body = {
    id: 2, method: "tools/call",
    params: { name: "save_knowledge", arguments: { litellm_tool_target: "litellm_memory", content: "Brief summaries" } },
  }
  let permitted = true
  const revoked = new Knowledge({ exchange: async (_user, _path, _init, _revision, allowed) => {
    permitted = false
    await allowed!()
    assert.fail("must not send after revocation")
  } })
  await assert.rejects(revoked.relay(access, body, async () => permitted), /no longer access/)
  const client = new AbortController()
  let aborted = false
  const disconnected = new Knowledge({ exchange: async (_user, _path, init) => {
    client.abort()
    aborted = init?.signal?.aborted === true
    init?.signal?.throwIfAborted()
    assert.fail("must not finish after disconnect")
  } })
  await assert.rejects(disconnected.relay(access, body, async () => true, client.signal))
  assert.equal(aborted, true)
})
