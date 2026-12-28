import { randomBytes } from "node:crypto"
import { createServer } from "node:http"
import { existsSync, readFileSync } from "node:fs"
import { complete } from "./gateway.mjs"

const dir = "node_modules/.cache/moyai-local"
const files = ["app.js", "app.css", "shell.js", "javascript.js"]
if (files.some((file) => !existsSync(`${dir}/${file}`))) await import("./build.mjs")
const assets = new Map(files.map((file) => [`/${file}`, readFileSync(`${dir}/${file}`)]))
assets.set(
  "/",
  `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Moyai Local</title><link rel="stylesheet" href="/app.css"><div id="root"></div><script type="module" src="/app.js"></script></html>`,
)
const token = randomBytes(32).toString("hex")
const model = process.env.MOYAI_LOCAL_MODEL || "gpt-5.4"
const server = createServer(async (req, res) => {
  const host = `127.0.0.1:${server.address().port}`
  res.setHeader("Cache-Control", "no-store")
  res.setHeader("Referrer-Policy", "no-referrer")
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'none'; script-src 'self'; worker-src 'self'; style-src 'self'; img-src data:; font-src data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
  )
  if (req.url === "/shell.js") {
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'none'",
    )
  }
  const reject = (status) => res.writeHead(status).end()
  if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== `http://${host}`)) return reject(403)
  if (req.method === "GET" && assets.has(req.url)) {
    const type = req.url === "/" ? "html" : req.url.endsWith(".css") ? "css" : "javascript"
    return res.writeHead(200, { "Content-Type": `text/${type}; charset=utf-8` }).end(assets.get(req.url))
  }
  if (req.headers.authorization !== `Bearer ${token}`) return reject(403)
  if (req.method === "GET" && req.url === "/api/local") {
    return res
      .writeHead(200, { "Content-Type": "application/json" })
      .end(JSON.stringify({ model, configured: !!process.env.OPENAI_API_KEY }))
  }
  if (req.method !== "POST" || req.url !== "/api/chat") return reject(404)
  const controller = new AbortController()
  res.on("close", () => controller.abort())
  try {
    const chunks = []
    let size = 0
    for await (const chunk of req) {
      size += chunk.length
      if (size > 2 ** 20) return reject(413)
      chunks.push(chunk)
    }
    const messages = JSON.parse(Buffer.concat(chunks).toString())
    if (!Array.isArray(messages)) return reject(400)
    const message = await complete(messages, model, controller.signal)
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(message))
  } catch (error) {
    reject(error instanceof SyntaxError ? 400 : 502)
  }
})
server.listen(0, "127.0.0.1", () => {
  console.log(`Open http://127.0.0.1:${server.address().port}/#${token}`)
})
