import assert from "node:assert/strict"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { resolve } from "node:path"
import { test } from "node:test"

const { JSDOM } = createRequire(import.meta.url)("jsdom")
const src = resolve(import.meta.dirname, "../src")
const head = new JSDOM(readFileSync(resolve(src, "index.html"), "utf8")).window.document.head
const publicFile = (href: string) => resolve(src, "public", href.replace(/^\//, ""))

/** Width, height and whether the PNG can carry transparency, read from its IHDR chunk. */
function png(href: string) {
  const bytes = readFileSync(publicFile(href))
  assert.equal(bytes.subarray(1, 4).toString("latin1"), "PNG", `${href} is a PNG`)
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), alpha: [4, 6].includes(bytes[25]) || bytes.includes("tRNS") }
}

test("the page gives iOS an opaque 180px PNG Home Screen icon and an app name", () => {
  const icon = head.querySelector('link[rel="apple-touch-icon"]')?.getAttribute("href")
  assert.equal(icon, "/apple-touch-icon.png")
  assert.deepEqual(png(icon), { width: 180, height: 180, alpha: false })
  const meta = (name: string) => head.querySelector(`meta[name="${name}"]`)?.getAttribute("content")
  assert.equal(meta("apple-mobile-web-app-title"), "Moyai")
})

// A standalone launch leaves the app to reach the identity provider, which can lose the login flow cookie on iOS.
test("the Home Screen shortcut opens in the browser, where SSO sign-in keeps its cookies", () => {
  assert.equal(head.querySelector('meta[name="apple-mobile-web-app-capable"]'), null)
  assert.equal(head.querySelector('meta[name="mobile-web-app-capable"]'), null)
  assert.equal(JSON.parse(readFileSync(publicFile("/manifest.webmanifest"), "utf8")).display, "browser")
})

test("the page links a manifest with the Moyai name, colors and icons", () => {
  const href = head.querySelector('link[rel="manifest"]')?.getAttribute("href")
  assert.equal(href, "/manifest.webmanifest")
  assert.ok(existsSync(publicFile(href)), "manifest is a public file")
  const manifest = JSON.parse(readFileSync(publicFile(href), "utf8"))
  assert.equal(manifest.name, "Moyai")
  assert.equal(manifest.short_name, "Moyai")
  assert.equal(manifest.start_url, "/")
  assert.equal(manifest.theme_color, head.querySelector('meta[name="theme-color"]')?.getAttribute("content"))
  assert.equal(manifest.background_color, manifest.theme_color)
  const icons = manifest.icons as { src: string, sizes: string, type: string }[]
  assert.deepEqual(icons.map(icon => icon.sizes), ["192x192", "512x512"])
  for (const icon of icons) {
    const size = Number(icon.sizes.split("x")[0])
    assert.equal(icon.type, "image/png")
    assert.deepEqual(png(icon.src), { width: size, height: size, alpha: false })
  }
})

// The mark is drawn 18 to 38px wide: on the loading and sign-in screens and beside every reply. It is fetched on
// every cold load, alongside the text font, so the app takes a copy sized for that and not the 1384px original.
test("every Moyai mark the app shows is a small picture", () => {
  const used = new Map<string, string[]>()
  for (const file of readdirSync(src, { recursive: true, encoding: "utf8" })) {
    if (!/\.(tsx?|html|css)$/.test(file) || file.includes(".test.")) continue
    for (const [, asset] of readFileSync(resolve(src, file), "utf8").matchAll(/assets\/(moyai-mark[\w-]*\.png)/g)) used.set(asset, [...used.get(asset) ?? [], file])
  }
  assert.ok([...used.values()].flat().includes("index.html") && [...used.values()].flat().includes("brand.tsx"), "the loading screen and the brand show the mark")
  for (const [asset, files] of used) {
    const bytes = readFileSync(resolve(src, "assets", asset))
    assert.ok(bytes.length < 6000, `${asset} is ${bytes.length} bytes, used by ${files.join(", ")}`)
    // Sharp at 38px on a screen with three device pixels to one.
    assert.ok(bytes.readUInt32BE(16) >= 114 && bytes.readUInt32BE(16) === bytes.readUInt32BE(20), `${asset} is square and at least 114px`)
  }
})
