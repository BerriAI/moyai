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

// A minimal stored-entry ZIP writer for hub uploads, so publishing a skill
// written in the editor needs no archiver dependency. readSkillArchive and
// LiteLLM's unpacker both accept the output.
export function buildSkillArchive(files: Record<string, string | Buffer>): Buffer {
  const chunks: Buffer[] = []
  const directory: Buffer[] = []
  let offset = 0
  const entries = Object.entries(files)
  for (const [path, content] of entries) {
    const name = Buffer.from(path, "utf-8")
    const data = typeof content === "string" ? Buffer.from(content, "utf-8") : content
    const crc = crc32.buf(data) >>> 0
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4) // minimum version
    local.writeUInt16LE(0x0800, 6) // UTF-8 names
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(data.length, 18) // stored, so both sizes match
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    chunks.push(local, name, data)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20 | (3 << 8), 4) // made by Unix, so external attrs carry the mode
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38) // regular, non-executable file
    central.writeUInt32LE(offset, 42)
    directory.push(central, name)
    offset += 30 + name.length + data.length
  }
  const tail = Buffer.concat(directory)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(tail.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...chunks, tail, end])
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
