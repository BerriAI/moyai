import { buffer } from "node:stream/consumers"
import crc32 from "crc-32"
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

export interface SkillArchiveEntry {
  path: string
  content: Buffer | string
  executable?: boolean
}

function isSafeArchivePath(path: string): boolean {
  const parts = path.split("/")
  return parts.length > 0 && parts.every(part => Boolean(part) && part !== "." && part !== ".." && !/[\\:\0]/.test(part))
}

export function packSkillArchive(entries: ReadonlyArray<SkillArchiveEntry>): Buffer {
  if (entries.length === 0 || entries.length > 1000) throw new Error("Invalid skill archive entry count.")
  const seen = new Set<string>()
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  let total = 0

  for (const entry of entries) {
    if (!isSafeArchivePath(entry.path) || seen.has(entry.path)) throw new Error(`Invalid skill file path: ${entry.path}`)
    seen.add(entry.path)
    const nameBytes = Buffer.from(entry.path, "utf8")
    if (nameBytes.byteLength > 1024) throw new Error(`Skill file path is too long: ${entry.path}`)
    const data = typeof entry.content === "string" ? Buffer.from(entry.content, "utf8") : entry.content
    total += data.byteLength
    if (total > unpackedLimit || data.byteLength > (entry.path === "SKILL.md" ? 1 : 10) * MiB) {
      throw new Error("Skill exceeds LiteLLM’s archive size limit.")
    }
    const checksum = crc32.buf(data) >>> 0
    const mode = ((entry.executable ? 0o100755 : 0o100644) << 16) >>> 0

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(0, 8)
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0x5821, 12)
    local.writeUInt32LE(checksum, 14)
    local.writeUInt32LE(data.byteLength, 18)
    local.writeUInt32LE(data.byteLength, 22)
    local.writeUInt16LE(nameBytes.byteLength, 26)
    local.writeUInt16LE(0, 28)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE((3 << 8) | 20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(0, 10)
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0x5821, 14)
    central.writeUInt32LE(checksum, 16)
    central.writeUInt32LE(data.byteLength, 20)
    central.writeUInt32LE(data.byteLength, 24)
    central.writeUInt16LE(nameBytes.byteLength, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(mode, 38)
    central.writeUInt32LE(offset, 42)

    locals.push(local, nameBytes, data)
    centrals.push(central, nameBytes)
    offset += local.byteLength + nameBytes.byteLength + data.byteLength
  }

  if (!seen.has("SKILL.md")) throw new Error("Missing SKILL.md.")
  const centralDir = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralDir.byteLength, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)
  return Buffer.concat([...locals, centralDir, eocd])
}
