import { randomBytes } from "node:crypto"
import { createServer } from "node:http"
import { Readable } from "node:stream"

const hopHeaders = new Set(["host", "connection", "keep-alive", "content-length", "transfer-encoding", "expect", "authorization", "x-api-key", "accept-encoding"])

// Agents hold the relay's token, so it opens model calls and nothing else the provider key can do.
const relayed = {
  "/messages": "anthropic", "/messages/count_tokens": "anthropic",
  "/responses": "openai", "/responses/compact": "openai", "/chat/completions": "openai",
  "/images/generations": "openai", "/images/edits": "openai",
}

/**
 * The model service harnesses call. A LiteLLM gateway is used as is. Otherwise
 * provider keys stay in this process: harnesses get a per-run token for a
 * loopback relay that forwards Anthropic and OpenAI requests unchanged.
 */
export async function startGateway(env) {
  if (env.LITELLM_API_BASE) return { base: env.LITELLM_API_BASE, key: env.LITELLM_API_KEY ?? "", close() {} }
  const providers = {
    anthropic: env.ANTHROPIC_API_KEY && {
      root: (env.ANTHROPIC_BASE_URL || "https://api.anthropic.com").replace(/\/+$/, ""),
      headers: { "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
    },
    openai: env.OPENAI_API_KEY && {
      root: (env.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/+$/, "").replace(/\/v1$/, ""),
      headers: { authorization: `Bearer ${env.OPENAI_API_KEY}` },
    },
  }
  if (!providers.anthropic && !providers.openai) return undefined
  const token = randomBytes(32).toString("hex")

  async function models() {
    const lists = await Promise.all(Object.entries(providers).map(async ([owner, provider]) => {
      if (!provider) return []
      // One provider being down must not hide the other's models.
      try {
        const response = await fetch(`${provider.root}/v1/models?limit=1000`, { headers: provider.headers, signal: AbortSignal.timeout(10_000) })
        if (!response.ok) return []
        const { data = [] } = await response.json()
        return data
          .filter(({ id }) => owner === "anthropic" || /^(gpt-|o\d|codex)/.test(id) && !/audio|realtime|image|tts|transcribe|instruct|search/.test(id))
          .map(({ id }) => ({ id, object: "model", owned_by: owner }))
      } catch {
        return []
      }
    }))
    return { object: "list", data: lists.flat() }
  }

  const server = createServer(async (req, res) => {
    try {
      const supplied = req.headers["x-api-key"] ?? req.headers.authorization?.replace(/^Bearer /, "")
      if (supplied !== token) return res.writeHead(401).end()
      const path = req.url.replace(/^\/v1(?=\/)/, "")
      if (req.method === "GET" && path.split("?")[0] === "/models") {
        return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(await models()))
      }
      const owner = req.method === "POST" && Object.hasOwn(relayed, path.split("?")[0]) && relayed[path.split("?")[0]]
      if (!owner) return res.writeHead(404).end()
      const provider = providers[owner]
      if (!provider) {
        const missing = owner === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY"
        return res.writeHead(400, { "content-type": "application/json" })
          .end(JSON.stringify({ error: { message: `Set ${missing} and restart Moyai to use this model.` } }))
      }
      const headers = Object.fromEntries(Object.entries(req.headers).filter(([name]) => !hopHeaders.has(name)))
      const abort = new AbortController()
      res.on("close", () => abort.abort())
      const upstream = await fetch(`${provider.root}/v1${path}`, {
        method: "POST", headers: { ...headers, ...provider.headers }, body: Readable.toWeb(req), duplex: "half", signal: abort.signal,
      })
      const reply = Object.fromEntries([...upstream.headers].filter(([name]) => !["content-encoding", "content-length", "transfer-encoding", "connection"].includes(name)))
      res.writeHead(upstream.status, reply)
      if (upstream.body) Readable.fromWeb(upstream.body).on("error", () => res.destroy()).pipe(res)
      else res.end()
    } catch {
      if (res.headersSent) res.destroy()
      else res.writeHead(502).end()
    }
  })
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  return { base: `http://127.0.0.1:${server.address().port}/v1`, key: token, close: () => server.close() }
}
