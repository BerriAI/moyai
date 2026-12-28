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
export function buildSkillArchive(files: Record<string, string | Buffer>, executables = new Set<string>()): Buffer {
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
    central.writeUInt32LE(((executables.has(path) ? 0o100755 : 0o100644) << 16) >>> 0, 38)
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

// Finder and Explorer add these beside the real files. They are never unpacked.
const isOsMetadata = (name: string) => name.startsWith("__MACOSX/") || /(?:^|\/)(?:\.DS_Store|Thumbs\.db|desktop\.ini)$/.test(name)

// The control plane only previews the manifest. Only the sandbox writes files.
export async function readSkillArchive(data: Buffer, save?: SaveFile, pluginName?: string) {
  const zip = await fromBufferPromise(data, { lazyEntries: true, strictFileNames: true, autoClose: false })
  const files = new Set<string>()
  let instructions = ""
  let total = 0
  try {
    if (zip.entryCount > 1000) throw new Error("Too many skill files.")
    // Every entry is checked, including the ones that are skipped below.
    const entries = []
    for await (const entry of zip.eachEntry()) {
      const mode = entry.externalFileAttributes >>> 16
      const type = mode & 0o170000
      // `zip -r` and most GUI tools record each folder as an empty entry ending in "/".
      const directory = entry.fileName.endsWith("/")
      const name = directory ? entry.fileName.slice(0, -1) : entry.fileName
      total += entry.uncompressedSize
      if (entry.isEncrypted() || (type !== 0 && type !== (directory ? 0o040000 : 0o100000))
        || (directory && entry.uncompressedSize !== 0)
        || name.split("/").some(part => !part || part === "." || part === ".." || /[\\:\0]/.test(part))
        || total > unpackedLimit) {
        throw new Error("Invalid skill archive.")
      }
      if (!directory && !isOsMetadata(name)) entries.push({ entry, name, executable: Boolean(mode & 0o111) })
    }
    // Zipping the skill's folder instead of its contents puts everything under
    // one top-level directory. Without a root SKILL.md, that directory is the root.
    let prefix = ""
    if (!entries.some(({ name }) => name === "SKILL.md")) {
      const wrapper = entries[0]?.name.split("/", 1)[0] + "/"
      if (entries.length && entries.every(({ name }) => name.startsWith(wrapper))
        && entries.some(({ name }) => name === wrapper + "SKILL.md")) prefix = wrapper
    }
    const pluginRoot = pluginName && entries.some(({ name }) => name === prefix + "SKILL.md")
    if (pluginName && !pluginRoot) {
      const candidates = entries.filter(({ name }) => /^(?:[^/]+\/)?skills\/[^/]+\/SKILL\.md$/.test(name))
      const matches = candidates.filter(({ name }) => name.endsWith(`skills/${pluginName}/SKILL.md`))
      const selected = matches.length ? matches : candidates
      if (selected.length !== 1) throw new Error("Missing or ambiguous plugin skill.")
      prefix = selected[0].name.slice(0, -"SKILL.md".length)
    }
    for (const { entry, name: full, executable } of entries) {
      if (!full.startsWith(prefix)) continue
      const name = full.slice(prefix.length)
      if (pluginRoot && /^(?:\.claude-plugin|hooks|commands|agents|skills|\.mcp\.json|\.lsp\.json)(?:\/|$)/.test(name)) continue
      // Portable archives contain regular files relative to a root SKILL.md.
      if (files.has(name) || entry.uncompressedSize > (name === "SKILL.md" ? 1 : 10) * MiB) {
        throw new Error("Invalid skill archive.")
      }
      files.add(name)
      if (!save && name !== "SKILL.md") continue
      const content = await buffer(await zip.openReadStreamPromise(entry))
      if ((crc32.buf(content) >>> 0) !== entry.crc32) throw new Error("Corrupt skill file.")
      if (name === "SKILL.md") instructions = new TextDecoder("utf-8", { fatal: true }).decode(content)
      await save?.(name, content, executable)
    }
    if (!instructions.trim()) throw new Error("Missing SKILL.md.")
    return { instructions, files: [...files] }
  } finally {
    zip.close()
  }
}

export async function pluginSkillArchive(data: Buffer, pluginName: string) {
  const files: Record<string, Buffer> = Object.create(null)
  const executables = new Set<string>()
  await readSkillArchive(data, async (path, content, executable) => {
    files[path] = content
    if (executable) executables.add(path)
  }, pluginName)
  return buildSkillArchive(files, executables)
}
