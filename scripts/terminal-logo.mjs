import { createRequire } from "node:module"
import { writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

// Regenerate with: node scripts/terminal-logo.mjs
// sharp is used only to regenerate these rows; the terminal logo has no dependencies.
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const out = resolve(root, "interfaces/cli/src")
const require = createRequire(resolve(root, "package.json"))
const sharp = require("sharp")
const source = resolve(root, "packages/web/src/assets/moyai-mark.png")
const { data, info } = await sharp(source).flatten({ background: "#000" }).greyscale().raw().toBuffer({ resolveWithObject: true })
let left = info.width, top = info.height, right = 0, bottom = 0
for (let y = 0; y < info.height; y++) for (let x = 0; x < info.width; x++) {
  if (data[y * info.width + x] <= 127) continue
  left = Math.min(left, x); top = Math.min(top, y)
  right = Math.max(right, x); bottom = Math.max(bottom, y)
}
const rowsAt = async (width, height) => {
  const pixels = await sharp(source).flatten({ background: "#000" }).greyscale()
    .extract({ left, top, width: right - left + 1, height: bottom - top + 1 })
    .resize(width, height, { fit: "fill", kernel: "lanczos3" }).raw().toBuffer()
  return Array.from({ length: height / 2 }, (_, row) => Array.from({ length: width }, (_, column) => {
    const upper = pixels[row * 2 * width + column] > 127
    const lower = pixels[(row * 2 + 1) * width + column] > 127
    return upper ? (lower ? "█" : "▀") : lower ? "▄" : " "
  }).join(""))
}
const regular = await rowsAt(28, 34), compact = await rowsAt(20, 24)
const array = rows => `[\n${rows.map(row => `  ${JSON.stringify(row)},`).join("\n")}\n]`
writeFileSync(resolve(out, "logo.mjs"), `// Generated from packages/web/src/assets/moyai-mark.png by scripts/terminal-logo.mjs.\n// Two square image pixels occupy one terminal cell; keep trailing spaces for centering.\nconst REGULAR = ${array(regular)}\n\nconst COMPACT = ${array(compact)}\n\n/** The shared Moyai mark, available before the app is built. */\nexport const mascot = (compact = false) => [...(compact ? COMPACT : REGULAR)]\n`)
writeFileSync(resolve(out, "logo.d.mts"), "/** The Moyai mark: 28 columns × 17 rows, or 20 columns × 12 rows when compact. */\nexport function mascot(compact?: boolean): string[]\n")
