import { randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { mkdir, open, readdir, rm } from "node:fs/promises"
import { join } from "node:path"
import type { ComputerMedia } from "@commit/shared"

// Agents can copy or remove saved captures with their normal filesystem tools.
// Only files published by this desktop can be downloaded through Computer.
export class CaptureFiles {
  private readonly saved = new Map<string, { item: ComputerMedia; name: string }>()

  constructor(private readonly dir: string) {}

  // Prepare the path before recording so publishing a finished clip works
  // even if there is no disk space left to join it with other clips.
  async prepare(kind: ComputerMedia["kind"]) {
    const id = randomUUID()
    const name = id + (kind === "screenshot" ? ".png" : ".mp4")
    const path = join(this.dir, name)
    await mkdir(this.dir, { recursive: true })
    return {
      name, path,
      publish: () => {
        this.saved.set(id, { name, item: { id, kind, createdAt: new Date().toISOString() } })
        return path
      },
    }
  }

  async save(kind: ComputerMedia["kind"], write: (path: string) => Promise<unknown>) {
    const file = await this.prepare(kind)
    try {
      await write(file.path)
      return file.publish()
    } catch (error) {
      await rm(file.path, { force: true })
      throw error
    }
  }

  async list() {
    if (!this.saved.size) return []
    const snapshot = [...this.saved.values()]
    const files = await readdir(this.dir, { withFileTypes: true }).catch(error => {
      if (error.code === "ENOENT") return []
      throw error
    })
    const names = new Set(files.filter(f => f.isFile()).map(f => f.name))
    for (const { name, item } of snapshot) {
      if (!names.has(name)) this.saved.delete(item.id)
    }
    return [...this.saved.values()].map(f => f.item)
  }

  readPath(path: string) {
    for (const [id, file] of this.saved) {
      if (path === join(this.dir, file.name)) return this.read(id)
    }
  }

  async read(id: string) {
    const file = this.saved.get(id)
    if (!file) return
    const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    const handle = await open(join(this.dir, file.name), flags).catch(() => undefined)
    if (!handle) return
    const info = await handle.stat().catch(() => undefined)
    if (!info?.isFile() || info.nlink !== 1) {
      await handle.close()
      return
    }
    return { handle, size: info.size, type: file.item.kind === "screenshot" ? "image/png" : "video/mp4" }
  }
}
