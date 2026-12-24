import assert from "node:assert/strict"
import { it } from "node:test"
import Fastify from "fastify"
import { injectAsUser } from "../auth/auth.js"
import { publishedArtifact, registerArtifacts } from "./artifacts.js"

for (const stream of [true, false]) it("captures a completed gateway publish, stream=" + stream, async () => {
  const artifact_id = crypto.randomUUID()
  const url = "https://example.org/ui/artifact?id=" + artifact_id
  const content = [{ type: "text", text: JSON.stringify({ artifact_id, url }) }]
  const messages: string[] = []
  const call = (isError: boolean) => {
    const message = { jsonrpc: "2.0", id: 1, result: { content, isError } }
    const response = stream ? new Response("data: " + JSON.stringify(message) + "\n\n", {
      headers: { "content-type": "text/event-stream" },
    }) : Response.json(message)
    return publishedArtifact(response, 1, "https://example.com", async id => { messages.push(id) })
  }
  await call(true)
  assert.equal(messages.length, 0)
  const page = await call(false)
  assert.deepEqual(messages, [artifact_id])
  assert.ok(JSON.stringify(page).includes("https://example.com/artifacts/" + artifact_id))
  assert.ok(!JSON.stringify(page).includes(url))
})

it("lists every page in reach and narrows it to one owner", async () => {
  const page = (title: string, owner: string, fields: object = {}) => ({
    artifact_id: crypto.randomUUID(), title, updated_at: null, visibility: "private", can_edit: owner === "me",
    owner_user_id: owner, owner_user_email: owner + "@example.com", in_explore: false, shared_via: null, shared_with: [], ...fields,
  })
  const accessible = [page("draft", "me"), page("direct", "ana", { shared_via: { kind: "direct" } }),
    page("team", "bo", { visibility: "team", shared_via: { kind: "team", team_id: "t", team_alias: "Core" } }),
    page("open", "ana", { visibility: "everyone", in_explore: true }),
    page("no email", "Cy", { owner_user_email: null, shared_via: { kind: "direct" } })]
  let signedOut = false
  const requests: URLSearchParams[] = []
  const app = Fastify()
  registerArtifacts(app, { authMode: "accounts" } as never, { login: {
    account: async () => ({ revision: "r1" }),
    connectorRequest: async (_user: string, path: string) => {
      const params = new URL(path, "https://gateway.example").searchParams
      requests.push(params)
      if (signedOut) return Response.json({ detail: "Invalid token" }, { status: 401 })
      return Response.json({ artifacts: params.get("scope") === "accessible" ? accessible : [], next_offset: 100, viewer_policy: null })
    },
  } } as never)
  const get = (query: string) => injectAsUser({ id: "reader" } as never, headers => app.inject({ url: "/api/artifacts?" + query, headers }))
  const titles = async (query: string) => (await get(query)).json().artifacts.map((item: { title: string }) => item.title)

  assert.deepEqual(await titles(""), ["draft", "direct", "team", "open", "no email"], "everything this person can open, in one list")
  assert.deepEqual(await titles("owner=ana"), ["direct", "open"])
  assert.deepEqual(await titles("owner=BO"), ["team"], "owner also matches the email shown in the list")
  assert.deepEqual(await titles("owner=cy"), ["no email"], "ids match regardless of case even without an email")
  assert.deepEqual(await titles("view=manage"), ["draft", "direct", "team", "open", "no email"], "old section links still open the list")
  signedOut = true
  const expired = await get("")
  assert.deepEqual([expired.statusCode, expired.json().error], [403, "Artifacts are unavailable for this gateway account."])
  signedOut = false

  // A page without matches still says where the next one starts.
  const none = await get("owner=nobody&offset=200&search=plan")
  assert.deepEqual(none.json(), { artifacts: [], next_offset: 100 })
  assert.deepEqual([requests.at(-1)!.get("offset"), requests.at(-1)!.get("search")], ["200", "plan"])
  await app.close()
})
