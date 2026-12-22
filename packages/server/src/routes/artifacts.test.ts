import assert from "node:assert/strict"
import { it } from "node:test"
import { publishedArtifact } from "./artifacts.js"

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
