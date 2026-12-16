import { randomBytes } from "node:crypto"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { FastifyInstance } from "fastify"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import { GeneratedImageName, ImageRequestSchema, type RunnerStreamEvent, type RunnerTurnRequest } from "@moyai/shared"
import { configuredRelay, configuredServer } from "./relay.js"

type Emit = (event: RunnerStreamEvent) => void

function failure(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] }
}

function imageMcp(endpoint: string, credential: string, workspace: string, signal: AbortSignal, emit: Emit) {
  const server = new McpServer({ name: "images", version: "1.0.0" })
  server.registerTool("generate_image", {
    description: "Generate one image using LiteLLM. Saves a workspace file and shows a private preview in Moyai. Use the path for further work or an explicit attachment. Before retrying, check for an existing result and resolve the cause of the failure.",
    inputSchema: {
      ...ImageRequestSchema.shape,
      image_model: ImageRequestSchema.shape.image_model.describe("Only if requested, the name of a direct image deployment. Defaults to the current model’s image tool or an available image deployment."),
    },
  }, async (input, extra) => {
    const active = AbortSignal.any([signal, extra.signal])
    try {
      const response = await fetch(endpoint, {
        method: "POST", body: JSON.stringify(input), redirect: "error", signal: active,
        headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
      })
      const name = GeneratedImageName.safeParse(response.headers.get("x-moyai-image"))
      if (!response.ok || !name.success) {
        await response.body?.cancel()
        if (response.status === 401 || response.status === 403) return failure("This account or model cannot generate images. Check your LiteLLM access.")
        if (response.status === 429) return failure("LiteLLM’s image limit was reached.")
        return failure("LiteLLM couldn’t generate the image. Check Moyai for a result and retry only if you can resolve the failure without creating a duplicate.")
      }
      active.throwIfAborted()
      emit({ type: "generated_image", name: name.data })
      const path = join(workspace, name.data)
      try {
        const image = new Uint8Array(await response.arrayBuffer())
        active.throwIfAborted()
        await writeFile(path, image, { flag: "wx", mode: 0o600, signal: active })
      } catch {
        return failure("The image is in Moyai, but the workspace copy failed. Don’t regenerate it.")
      }
      return { content: [{ type: "text", text: `Saved ${path}. A private preview and download are already visible in Moyai.` }] }
    } catch {
      return failure("Image generation was interrupted. Check Moyai before trying again.")
    }
  })
  return server
}

export function registerImages(app: FastifyInstance, workspace: string, serverUrl?: string) {
  const relay = configuredRelay(serverUrl)
  let current: { token: string; done: AbortController; signal: AbortSignal; server: () => McpServer } | undefined
  app.post("/images/mcp", async (request, reply) => {
    if (!current || current.signal.aborted || request.headers.authorization !== `Bearer ${current.token}`) {
      return reply.code(403).send()
    }
    const server = current.server()
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    await server.connect(transport)
    reply.hijack()
    try { await transport.handleRequest(request.raw, reply.raw, request.body) }
    finally { await server.close() }
  })

  return {
    begin(req: RunnerTurnRequest, abort: AbortSignal, emit: Emit) {
      const address = app.server.address()
      const credential = req.gatewayImageToken
      if (!credential || !relay || relay !== configuredServer(req.gatewayBaseUrl) || !address || typeof address === "string") return
      const done = new AbortController()
      const signal = AbortSignal.any([abort, done.signal])
      const token = randomBytes(32).toString("hex")
      current = {
        token, done, signal,
        server: () => imageMcp(relay + "/images/generations", credential, workspace, signal, emit),
      }
      return { url: `http://localhost:${address.port}/images/mcp`, token }
    },
    end() {
      current?.done.abort()
      current = undefined
    },
  }
}
