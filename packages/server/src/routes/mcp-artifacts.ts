import { Transform, type Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { JSONRPCResponseSchema, type RequestId } from "@modelcontextprotocol/sdk/types.js"
import { GatewayArtifactSchema, type GatewayArtifact } from "@moyai/shared"

// Gateway-managed MCP tools whose successful result names a browsable artifact page.
const ARTIFACT_PUBLISH_TOOLS = new Set(["litellm_publish_artifact"])
// Publish results are a short confirmation with a link. Skip capture on anything larger.
const MAX_CAPTURE_BYTES = 256 * 1024
const ARTIFACT_URL = /https?:\/\/[^\s"'<>()[\]\\]+\/ui\/artifact\?id=([0-9a-fA-F-]{8,64})/

export interface ArtifactPublishCall {
  id: RequestId
  title?: string
  visibility?: string
}

/** The request half of a gateway artifact publish, when `rpc` is one. */
export function artifactPublishCall(rpc: unknown): ArtifactPublishCall | undefined {
  if (!rpc || typeof rpc !== "object") return undefined
  const { method, id, params } = rpc as { method?: unknown; id?: RequestId; params?: { name?: unknown; arguments?: unknown } }
  if (method !== "tools/call" || id === undefined) return undefined
  if (typeof params?.name !== "string" || !ARTIFACT_PUBLISH_TOOLS.has(params.name)) return undefined
  const args = params.arguments as { title?: unknown; visibility?: unknown } | undefined
  return {
    id,
    title: typeof args?.title === "string" ? args.title : undefined,
    visibility: typeof args?.visibility === "string" ? args.visibility : undefined,
  }
}

function resultStrings(result: Record<string, unknown>): string[] {
  const texts: string[] = []
  if (Array.isArray(result.content)) {
    for (const item of result.content) {
      if (item && typeof item === "object" && (item as { type?: unknown }).type === "text") {
        const text = (item as { text?: unknown }).text
        if (typeof text === "string") texts.push(text)
      }
    }
  }
  if (result.structuredContent !== undefined) {
    try { texts.push(JSON.stringify(result.structuredContent)) } catch { /* non-serializable */ }
  }
  return texts
}

/** Extract the published artifact from a raw MCP Streamable HTTP response body. */
export function extractPublishedArtifact(body: string, isEventStream: boolean, call: ArtifactPublishCall): GatewayArtifact | undefined {
  const payloads: unknown[] = []
  if (isEventStream) {
    for (const frame of body.split(/\r?\n\r?\n/)) {
      const data = frame.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5).trim()).join("\n")
      if (!data) continue
      try { payloads.push(JSON.parse(data)) } catch { /* non-JSON SSE data */ }
    }
  } else {
    try { payloads.push(JSON.parse(body)) } catch { return undefined }
  }
  for (const payload of payloads) {
    const { data } = JSONRPCResponseSchema.safeParse(payload)
    if (!data || data.id !== call.id || !("result" in data)) continue
    const result = data.result as Record<string, unknown>
    if (result.isError === true) return undefined
    for (const text of resultStrings(result)) {
      const match = ARTIFACT_URL.exec(text)
      if (!match) continue
      const parsed = GatewayArtifactSchema.safeParse({
        artifactId: match[1].toLowerCase(),
        url: match[0],
        title: call.title ?? "Untitled artifact",
        visibility: call.visibility,
      })
      if (parsed.success) return parsed.data
    }
    return undefined
  }
  return undefined
}

/**
 * Tee the relayed MCP response and report the artifact a successful
 * `litellm_publish_artifact` call produced. With `rewriteUrl`, the forwarded
 * body links the adapter to Moyai's artifact page instead of the gateway's;
 * the recorded artifact keeps the gateway address. An oversized response is
 * forwarded unchanged.
 */
export function observeArtifactPublish(
  source: Readable,
  isEventStream: boolean,
  call: ArtifactPublishCall,
  onArtifact: (artifact: GatewayArtifact) => void,
  rewriteUrl?: (artifactId: string) => string,
): Readable {
  const chunks: Buffer[] = []
  let size = 0
  let overflow = false
  const stream = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      if (overflow) {
        this.push(chunk)
        return done()
      }
      size += chunk.length
      if (size > MAX_CAPTURE_BYTES) {
        overflow = true
        for (const held of chunks) this.push(held)
        chunks.length = 0
        this.push(chunk)
        return done()
      }
      chunks.push(chunk)
      // Without a rewrite, forward each byte as it arrives and only observe.
      if (!rewriteUrl) this.push(chunk)
      done()
    },
    flush(done) {
      if (overflow) return done()
      let body = Buffer.concat(chunks).toString("utf8")
      try {
        const artifact = extractPublishedArtifact(body, isEventStream, call)
        if (artifact) onArtifact(artifact)
        // Replacing the URL inside JSON strings and SSE data lines is safe:
        // artifact links contain no quotes, escapes or line breaks.
        if (rewriteUrl && artifact) {
          body = body.replaceAll(new RegExp(ARTIFACT_URL, "g"), (_match, id: string) => rewriteUrl(id.toLowerCase()))
        }
      } catch { /* never fail the relayed response over capture */ }
      if (rewriteUrl) this.push(Buffer.from(body, "utf8"))
      done()
    },
  })
  pipeline(source, stream).catch(() => {})
  return stream
}
