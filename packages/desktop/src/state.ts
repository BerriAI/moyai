import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"

export interface AppState {
  origin?: string
  bounds?: { x: number; y: number; width: number; height: number }
  maximized?: boolean
  /** The UI's last background color, so the next launch paints it before the page loads. */
  background?: string
  /** Identifies this computer to Moyai, which derives one id from it for each account. */
  computerId?: string
  /** Servers the person has allowed to run sessions here. */
  localServers?: string[]
}

/** A small JSON file of settings. The CLI keeps its sign-in in one, so only its owner can read it. */
export class StateFile<State extends object = AppState> {
  private state = {} as State

  constructor(private readonly path: string) {
    try {
      const saved: unknown = JSON.parse(readFileSync(path, "utf8"))
      if (saved && typeof saved === "object") this.state = saved as State
    } catch { /* First launch, or an unreadable file: start fresh. */ }
  }

  get current(): Readonly<State> { return this.state }

  update(patch: Partial<State>) {
    this.state = { ...this.state, ...patch }
    mkdirSync(dirname(this.path), { recursive: true })
    writeFileSync(this.path + ".tmp", JSON.stringify(this.state), { mode: 0o600 })
    renameSync(this.path + ".tmp", this.path)
  }
}
