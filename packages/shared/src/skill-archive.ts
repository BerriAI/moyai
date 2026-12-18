import { buffer } from "node:stream/consumers"
import crc32 from "crc-32"
import { strToU8, zipSync } from "fflate"
import { fromBufferPromise } from "yauzl"

// Mirror LiteLLM's agent_skills_archive.py. The hub repacks uploads, so the
// wire bound allows for both the unpacked files and the upload's ZIP headers.
const MiB = 1024 * 1024
const unpackedLimit = 50 * MiB
const wireLimit = unpackedLimit + 10 * MiB

export async function readSkillZip(response: Response): Promise<Buffer> {
  if (!response.body || !response.ok) {
    await response.body?.cancel()
    throw new Error("Skill download failed.")
  }
  const chunks: Uint8Array[] = []
  let bytes = 0
  for await (const chunk of response.body) {
    bytes += chunk.byteLength
    if (bytes > wireLimit) throw new Error("Skill exceeds LiteLLM’s archive size limit.")
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, bytes)
}

type SaveFile = (path: string, data: Buffer, executable: boolean) => Promise<void>

// The control plane only previews the manifest. Only the sandbox writes files.
export async function readSkillArchive(data: Buffer, save?: SaveFile) {
  const zip = await fromBufferPromise(data, { lazyEntries: true, strictFileNames: true })
  const files = new Set<string>()
  let instructions = ""
  let total = 0
  try {
    if (zip.entryCount > 1000) throw new Error("Too many skill files.")
    for await (const entry of zip.eachEntry()) {
      const name = entry.fileName
      const mode = entry.externalFileAttributes >>> 16
      const type = mode & 0o170000
      total += entry.uncompressedSize
      // Portable archives contain regular files relative to a root SKILL.md.
      if (entry.isEncrypted() || (type !== 0 && type !== 0o100000)
        || name.split("/").some(part => !part || part === "." || part === ".." || /[\\:\0]/.test(part))
        || files.has(name) || total > unpackedLimit || entry.uncompressedSize > (name === "SKILL.md" ? 1 : 10) * MiB) {
        throw new Error("Invalid skill archive.")
      }
      files.add(name)
      if (!save && name !== "SKILL.md") continue
      const content = await buffer(await zip.openReadStreamPromise(entry))
      if ((crc32.buf(content) >>> 0) !== entry.crc32) throw new Error("Corrupt skill file.")
      if (name === "SKILL.md") instructions = new TextDecoder("utf-8", { fatal: true }).decode(content)
      await save?.(name, content, Boolean(mode & 0o111))
    }
    if (!instructions.trim()) throw new Error("Missing SKILL.md.")
    return { instructions, files: [...files] }
  } finally {
    zip.close()
  }
}

// The hub repacks uploads, so entries stay stored. Callers validate the
// result with readSkillArchive before it leaves the control plane.
export function buildSkillZip(files: Record<string, string>): Buffer {
  const entries = Object.fromEntries(Object.entries(files).map(([name, text]) => [name, strToU8(text)]))
  return Buffer.from(zipSync(entries, { level: 0 }))
}
