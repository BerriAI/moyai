import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"

export interface AppState {
  origin?: string
  bounds?: { x: number; y: number; width: number; height: number }
  maximized?: boolean
  /** The UI's last background color, so the next launch paints it before the page loads. */
  background?: string
}

export class StateFile {
  private state: AppState = {}

  constructor(private readonly path: string) {
    try {
      const saved: unknown = JSON.parse(readFileSync(path, "utf8"))
      if (saved && typeof saved === "object") this.state = saved
    } catch { /* First launch, or an unreadable file: start fresh. */ }
  }

  get current(): Readonly<AppState> { return this.state }

  update(patch: AppState) {
    this.state = { ...this.state, ...patch }
    mkdirSync(dirname(this.path), { recursive: true })
    writeFileSync(this.path + ".tmp", JSON.stringify(this.state))
    renameSync(this.path + ".tmp", this.path)
  }
}
