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

it("lists each library view from the gateway scope that holds it", async () => {
  const page = (title: string, owner: string, fields: object = {}) => ({
    artifact_id: crypto.randomUUID(), title, updated_at: null, visibility: "private", can_edit: owner === "me",
    owner_user_id: owner, owner_user_email: owner + "@example.com", in_explore: false, shared_via: null, shared_with: [], ...fields,
  })
  const own = [page("draft", "me"), page("invited", "me", { shared_with: [{ user_id: "ana", user_email: null }] }),
    page("published", "me", { visibility: "everyone", in_explore: true })]
  const received = [page("direct", "ana", { shared_via: { kind: "direct" } }),
    page("team", "bo", { visibility: "team", shared_via: { kind: "team", team_id: "t", team_alias: "Core" } })]
  const open = page("open", "ana", { visibility: "everyone", in_explore: true })
  const hidden = page("someone else's draft", "bo")
  const scopes: Record<string, object[]> = {
    accessible: [...own, ...received, open, hidden], library: [...own, ...received], shared: received, manage: [...own, ...received, open, hidden],
  }
  let admin = true, signedOut = false
  const requests: URLSearchParams[] = []
  const app = Fastify()
  registerArtifacts(app, { authMode: "accounts" } as never, { login: {
    account: async () => ({ revision: "r1" }),
    connectorRequest: async (_user: string, path: string) => {
      const params = new URL(path, "https://gateway.example").searchParams
      requests.push(params)
      if (signedOut) return Response.json({ detail: "Invalid token" }, { status: 401 })
      if (params.get("scope") === "manage" && !admin) return Response.json({ detail: "Only a proxy admin can manage all artifacts" }, { status: 403 })
      return Response.json({ artifacts: scopes[params.get("scope")!], next_offset: 100, viewer_policy: admin && params.get("scope") === "library" ? {} : null })
    },
  } } as never)
  const get = (query: string) => injectAsUser({ id: "reader" } as never, headers => app.inject({ url: "/api/artifacts?" + query, headers }))
  const titles = async (query: string) => (await get(query)).json().artifacts.map((item: { title: string }) => item.title)

  assert.deepEqual(await titles(""), ["draft", "invited", "published"], "an admin opens on their own pages")
  assert.deepEqual(await titles("view=manage"), ["draft", "invited", "published", "direct", "team", "open", "someone else's draft"])
  assert.deepEqual(await titles("view=manage&owner=bo"), ["team", "someone else's draft"])
  assert.deepEqual(await titles("view=manage&owner=BO"), ["team", "someone else's draft"], "owner also matches the email shown in the list")
  assert.equal((await get("")).json().can_manage, true)
  admin = false
  assert.equal((await get("")).json().can_manage, false)
  const refused = await get("view=manage")
  assert.deepEqual([refused.statusCode, refused.json().error], [403, "Only a gateway admin can see everyone’s artifacts."])
  signedOut = true
  const expired = await get("view=manage")
  assert.deepEqual([expired.statusCode, expired.json().error], [403, "Artifacts are unavailable for this gateway account."], "a rejected sign-in is not called a missing role")
  signedOut = false
  assert.deepEqual(await titles("view=mine"), ["draft", "invited", "published"])
  assert.deepEqual(await titles("view=shared-by-me"), ["invited", "published"])
  assert.deepEqual(await titles("view=shared-with-me"), ["direct", "team"])
  assert.deepEqual(await titles("view=everyone"), ["published", "open"])
  assert.deepEqual(await titles("view=shared-with-me&owner=ana"), ["direct"])
  assert.notEqual((await get("view=all")).statusCode, 200, "there is no list of everything in reach")

  // A page without matches still says where the next one starts.
  const none = await get("view=shared-with-me&owner=nobody&offset=200&search=plan")
  assert.deepEqual(none.json(), { artifacts: [], next_offset: 100, can_manage: false })
  assert.deepEqual([requests.at(-1)!.get("offset"), requests.at(-1)!.get("search")], ["200", "plan"])
  const sent = requests.length
  assert.notEqual((await get("view=admin")).statusCode, 200)
  assert.equal(requests.length, sent, "an unknown view never reaches the gateway")
  await app.close()
})
