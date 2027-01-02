import { readdir, readFile } from "node:fs/promises"
import { extname, posix, relative, resolve, sep } from "node:path"
import fastifyStatic from "@fastify/static"
import type { FastifyInstance, FastifyReply } from "fastify"
import type { PostgresWebAssets } from "./db/web-assets.js"

const encodings = [
  { name: "br", suffix: ".br" },
  { name: "gzip", suffix: ".gz" },
  { name: "identity", suffix: "" },
] as const
const contentTypes = new Map([
  [".html", "text/html; charset=utf-8"],
  [".js", "application/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".png", "image/png"],
  [".svg", "image/svg+xml"],
  [".woff2", "font/woff2"],
])
const sidecar = /\.(?:br|gz)$/
const serverPath = /^(?:api|hooks|v1)(?:\/|$)/
const spaDetailPath = /^\/(?:sessions|skills|plugin)\/[^/]+\/?$/
const fingerprintedAsset = /^assets\/[^/]+-[\w-]{8}\.(?:js|css|png|svg|woff2)$/
const immutable = "public, max-age=31536000, immutable"

function rankEncodings(header: string | undefined, available: readonly typeof encodings[number][]) {
  const qualities = new Map<string, number>()
  for (const entry of header?.toLowerCase().split(",") ?? []) {
    const [name, ...params] = entry.split(";").map(part => part.trim())
    const weight = params.find(param => /^q\s*=/.test(param))
    const quality = weight === undefined ? 1 : Number(weight.split("=")[1])
    if (quality >= 0 && quality <= 1) qualities.set(name, Math.max(quality, qualities.get(name) ?? 0))
  }
  const wildcard = qualities.get("*")
  const weight = (name: string) => qualities.get(name) ??
    (name === "identity" ? (wildcard === 0 ? 0 : Number.MIN_VALUE) : (wildcard ?? 0))
  return available.filter(encoding => weight(encoding.name) > 0).sort((a, b) => weight(b.name) - weight(a.name))
}

function varyByEncoding(reply: FastifyReply) {
  const vary = reply.getHeader("vary")
  reply.header("vary", vary ? `${vary}, Accept-Encoding` : "Accept-Encoding")
}

export async function registerStaticWeb(app: FastifyInstance, dir: string, previewDomain?: string, shared?: PostgresWebAssets, pluginDomain?: string) {
  // The app page may frame previews and plugin panels, each only on the domain the operator set for it.
  const frames = [previewDomain, pluginDomain].filter(Boolean).map(domain => `https://*.${domain}`).join(" ") || "'none'"
  const root = resolve(dir)
  const files = new Set((await readdir(root, { recursive: true, withFileTypes: true }))
    .filter(entry => entry.isFile())
    .map(entry => relative(root, resolve(entry.parentPath, entry.name)).split(sep).join("/")))
  if (shared) {
    const assetPaths = [...files].filter(path => fingerprintedAsset.test(path.replace(sidecar, "")))
    if (assetPaths.length) {
      const publish = async () => shared.publish(await Promise.all(assetPaths.map(async path => ({
        path, body: await readFile(resolve(root, path)),
      }))))
      await publish()
      let refresh: Promise<void> | undefined
      const timer = setInterval(() => {
        refresh ??= publish().catch((err: unknown) => {
          console.warn("Failed to renew shared web assets", err)
        }).finally(() => { refresh = undefined })
      }, 12 * 60 * 60 * 1000)
      timer.unref()
      app.addHook("onClose", async () => {
        clearInterval(timer)
        await refresh
      })
    }
  }
  await app.register(fastifyStatic, { root, serve: false, cacheControl: false, dotfiles: "ignore" })
  app.get<{ Params: { "*": string } }>("/*", {
    async onSend(_req, reply, payload) {
      if (reply.statusCode >= 400) {
        reply.removeHeader("content-encoding")
        // A 404 for a chunk of an in-flight deploy is transient; without an
        // explicit no-store, CDNs apply a default edge TTL to the error.
        reply.header("cache-control", "no-store")
      }
      return payload
    },
  }, async (req, reply) => {
    const path = req.params["*"]
    const existingFile = files.has(path)
    const spaDetail = spaDetailPath.test(req.url.split("?", 1)[0])
    if (serverPath.test(path) || (sidecar.test(path) && (existingFile || !spaDetail))) return reply.callNotFound()
    const file = existingFile ? path : spaDetail || path === "" || (!path.startsWith("assets/")
      && path !== "assets" && !posix.extname(path)) ? "index.html" : null
    if (!file || !files.has(file)) {
      if (!shared || !fingerprintedAsset.test(path)) return reply.callNotFound()
      const preferred = rankEncodings(req.headers["accept-encoding"], encodings)
      const asset = await shared.find(encodings.map(encoding => path + encoding.suffix),
        preferred.map(encoding => path + encoding.suffix))
      if (!asset) return reply.callNotFound()
      varyByEncoding(reply)
      if (asset.body === null) return reply.code(406).send({ error: "No acceptable content encoding" })
      const encoding = preferred.find(item => path + item.suffix === asset.path)
      if (encoding?.suffix) reply.header("content-encoding", encoding.name)
      return reply.header("cache-control", immutable).type(contentTypes.get(extname(path))!).send(asset.body)
    }

    const type = contentTypes.get(extname(file))
    const available = encodings.filter(encoding => !encoding.suffix || (type && files.has(file + encoding.suffix)))
    varyByEncoding(reply)
    const [encoding] = rankEncodings(req.headers["accept-encoding"], available)
    if (!encoding) return reply.code(406).send({ error: "No acceptable content encoding" })

    if (file.endsWith(".html")) {
      reply.header("content-security-policy", `frame-src ${frames}`)
    }
    reply.header("cache-control", file.endsWith(".html") ? "no-cache" : fingerprintedAsset.test(file)
      ? immutable : "public, max-age=0")
    if (encoding.suffix && type) {
      reply.header("content-encoding", encoding.name).type(type)
    }
    return reply.sendFile(file + encoding.suffix, { contentType: !encoding.suffix })
  })
  app.setNotFoundHandler((_req, reply) =>
    reply.code(404).header("cache-control", "no-store").send({ error: "Not found" }))
}
