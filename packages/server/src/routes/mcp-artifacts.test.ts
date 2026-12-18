import assert from "node:assert/strict"
import test from "node:test"
import { Readable } from "node:stream"
import type { GatewayArtifact } from "@moyai/shared"
import { artifactPublishCall, extractPublishedArtifact, observeArtifactPublish } from "./mcp-artifacts.js"

const ARTIFACT_ID = "30cee653-60ee-447f-a5b5-4645b8487b0c"
const ARTIFACT_URL = `https://gateway.example.com/ui/artifact?id=${ARTIFACT_ID}`

function publishRequest(overrides: Record<string, unknown> = {}) {
  return {
    jsonrpc: "2.0",
    id: 7,
    method: "tools/call",
    params: {
      name: "litellm_publish_artifact",
      arguments: { title: "Lens mockup", visibility: "team", format: "html", content: "<p>hi</p>" },
    },
    ...overrides,
  }
}

function publishResponse(text: string, extra: Record<string, unknown> = {}) {
  return JSON.stringify({ jsonrpc: "2.0", id: 7, result: { content: [{ type: "text", text }], ...extra } })
}

test("artifactPublishCall matches only artifact publish tool calls with an id", () => {
  const call = artifactPublishCall(publishRequest())
  assert.deepEqual(call, { id: 7, title: "Lens mockup", visibility: "team" })
  assert.equal(artifactPublishCall(publishRequest({ method: "tools/list" })), undefined)
  assert.equal(artifactPublishCall(publishRequest({ id: undefined })), undefined)
  assert.equal(artifactPublishCall({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "litellm_list_artifacts" } }), undefined)
  assert.equal(artifactPublishCall(undefined), undefined)
  // Missing or malformed arguments still capture the publish, with no title.
  assert.deepEqual(artifactPublishCall({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "litellm_publish_artifact" } }),
    { id: 2, title: undefined, visibility: undefined })
})

test("extractPublishedArtifact reads the link from a JSON tool result", () => {
  const call = { id: 7 as const, title: "Lens mockup", visibility: "team" }
  const artifact = extractPublishedArtifact(publishResponse(`Published. View it at ${ARTIFACT_URL}`), false, call)
  assert.deepEqual(artifact, { artifactId: ARTIFACT_ID, url: ARTIFACT_URL, title: "Lens mockup", visibility: "team" })
})

test("extractPublishedArtifact reads the link from an SSE tool result and ignores other ids", () => {
  const body = [
    `data: ${JSON.stringify({ jsonrpc: "2.0", id: 99, result: { content: [{ type: "text", text: "other https://gateway.example.com/ui/artifact?id=ffffffff-0000-0000-0000-000000000000" }] } })}`,
    "",
    `data: ${publishResponse(`Done: ${ARTIFACT_URL}`)}`,
    "",
  ].join("\n")
  const artifact = extractPublishedArtifact(body, true, { id: 7, title: "Lens mockup" })
  assert.equal(artifact?.artifactId, ARTIFACT_ID)
  assert.equal(artifact?.title, "Lens mockup")
  assert.equal(artifact?.visibility, undefined)
})

test("extractPublishedArtifact skips failed calls, missing links, and non-HTTP links", () => {
  const call = { id: 7 as const, title: "Lens mockup" }
  assert.equal(extractPublishedArtifact(publishResponse(`refused ${ARTIFACT_URL}`, { isError: true }), false, call), undefined)
  assert.equal(extractPublishedArtifact(publishResponse("Published, no link."), false, call), undefined)
  assert.equal(extractPublishedArtifact("not json", false, call), undefined)
  assert.equal(extractPublishedArtifact(
    JSON.stringify({ jsonrpc: "2.0", id: 7, error: { code: -32000, message: "failed" } }), false, call), undefined)
})

test("extractPublishedArtifact falls back to structuredContent and an untitled publish", () => {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 7, result: { content: [], structuredContent: { url: ARTIFACT_URL } } })
  const artifact = extractPublishedArtifact(body, false, { id: 7 })
  assert.equal(artifact?.url, ARTIFACT_URL)
  assert.equal(artifact?.title, "Untitled artifact")
})

test("observeArtifactPublish forwards bytes unchanged and reports the artifact once finished", async () => {
  const chunks = [publishResponse(`See ${ARTIFACT_URL}`).slice(0, 25), publishResponse(`See ${ARTIFACT_URL}`).slice(25)]
  const seen: GatewayArtifact[] = []
  const stream = observeArtifactPublish(Readable.from(chunks.map(part => Buffer.from(part))), false,
    { id: 7, title: "Lens mockup", visibility: "team" }, artifact => seen.push(artifact))
  let forwarded = ""
  for await (const chunk of stream) forwarded += chunk.toString()
  assert.equal(forwarded, publishResponse(`See ${ARTIFACT_URL}`))
  assert.equal(seen.length, 1)
  assert.deepEqual(seen[0], { artifactId: ARTIFACT_ID, url: ARTIFACT_URL, title: "Lens mockup", visibility: "team" })
})

test("observeArtifactPublish skips capture on oversized responses but still forwards them", async () => {
  const big = Buffer.alloc(300 * 1024, "a")
  const seen: GatewayArtifact[] = []
  const stream = observeArtifactPublish(Readable.from([big, Buffer.from(publishResponse(ARTIFACT_URL))]), false,
    { id: 7 }, artifact => seen.push(artifact))
  let forwarded = 0
  for await (const chunk of stream) forwarded += chunk.length
  assert.equal(forwarded, big.length + publishResponse(ARTIFACT_URL).length)
  assert.equal(seen.length, 0)
})

test("observeArtifactPublish rewrites the forwarded link to Moyai while recording the gateway address", async () => {
  const seen: GatewayArtifact[] = []
  const rewrite = (id: string) => `https://moyai.example.com/artifacts/${id}`
  const stream = observeArtifactPublish(Readable.from([Buffer.from(publishResponse(`See ${ARTIFACT_URL} now`))]), false,
    { id: 7, title: "Lens mockup" }, artifact => seen.push(artifact), rewrite)
  let forwarded = ""
  for await (const chunk of stream) forwarded += chunk.toString()
  assert.equal(forwarded, publishResponse(`See https://moyai.example.com/artifacts/${ARTIFACT_ID} now`))
  assert.equal(seen[0]?.url, ARTIFACT_URL)
})

test("observeArtifactPublish rewrites SSE frames and leaves non-publish bodies unchanged", async () => {
  const sse = `data: ${publishResponse(`Done: ${ARTIFACT_URL}`)}\n\n`
  const rewrite = (id: string) => `https://moyai.example.com/artifacts/${id}`
  const rewritten = observeArtifactPublish(Readable.from([Buffer.from(sse)]), true, { id: 7 }, () => {}, rewrite)
  let body = ""
  for await (const chunk of rewritten) body += chunk.toString()
  assert.equal(body, `data: ${publishResponse(`Done: https://moyai.example.com/artifacts/${ARTIFACT_ID}`)}\n\n`)

  // A failed publish is forwarded untouched, so the adapter sees the gateway's own error.
  const failed = publishResponse(`refused ${ARTIFACT_URL}`, { isError: true })
  const untouched = observeArtifactPublish(Readable.from([Buffer.from(failed)]), false, { id: 7 }, () => assert.fail("no artifact"), rewrite)
  let out = ""
  for await (const chunk of untouched) out += chunk.toString()
  assert.equal(out, failed)
})
