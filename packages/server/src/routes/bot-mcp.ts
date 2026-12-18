import { GATEWAY_REQUEST_BYTES, type BotMcpAccess } from "@moyai/shared"
import { EventSourceParserStream } from "eventsource-parser/stream"
import { z } from "zod"

type Selection = Exclude<BotMcpAccess, "all">
const listResponse = z.object({
  result: z.object({ tools: z.array(z.object({ name: z.string() }).passthrough()) }).passthrough().optional(),
}).passthrough()

// Never send an empty x-mcp-servers header. The gateway treats it as all.
export function botMcpServers(selection: Selection, method: string | undefined, body: unknown) {
  if (method === "tools/call") {
    const name = (body as { params?: { name?: unknown } }).params?.name
    return typeof name === "string" ? selection.find(entry => entry.tools.includes(name))?.serverId : undefined
  }
  switch (method) {
    case "initialize":
    case "notifications/initialized":
    case "notifications/cancelled":
    case "ping":
    case "tools/list":
      return selection.map(entry => entry.serverId).join(",")
  }
}

// MCP Streamable HTTP allows either JSON or SSE. Return just the matching
// JSON-RPC response, preserving pagination and the gateway's tool schemas.
export async function selectedToolList(response: Response, selection: Selection, id: unknown) {
  const allowed = new Set(selection.flatMap(entry => entry.tools))
  function filter(raw: unknown) {
    const message = listResponse.parse(raw)
    if (message.result) message.result.tools = message.result.tools.filter(tool => allowed.has(tool.name))
    return message
  }
  if (response.body && response.headers.get("content-type")?.toLowerCase().startsWith("text/event-stream")) {
    const events = response.body.pipeThrough(new TextDecoderStream())
      .pipeThrough(new EventSourceParserStream({ maxBufferSize: GATEWAY_REQUEST_BYTES }))
    for await (const event of events) {
      if (!event.data) continue
      const message = JSON.parse(event.data)
      if (message.id === id && ("result" in message || "error" in message)) return filter(message)
    }
    throw new Error("Missing gateway MCP tool list.")
  }
  return filter(await response.json())
}
