import { execFile, spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { rm, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"
import type { ComputerMedia } from "@moyai/shared"
import { type Display, resolution } from "./display.js"

const run = promisify(execFile)
const maxBytes = 64 * 1024 * 1024
const flags = ["-loglevel", "error", "-nostdin"]
const input = ["-f", "x11grab", "-video_size", resolution, "-framerate", "15", "-i"]
const format = ["-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency", "-pix_fmt", "yuv420p", "-threads", "2"]

export class Capture {
  readonly media: ComputerMedia[] = []
  recordingError?: string
  private recorder?: { stop: () => Promise<void> }
  private clip?: { source: "agent" | "user"; parts: string[]; remaining: number }

  constructor(
    private readonly display: Display,
    private readonly enqueue: (work: () => Promise<void>) => void,
  ) {}

  get recording() { return !!this.clip }
  get startedByAgent() { return this.clip?.source === "agent" }

  path(id: string) {
    const item = this.media.find(m => m.id === id)
    if (item) return join(this.display.dir, item.id + (item.kind === "screenshot" ? ".png" : ".mp4"))
  }

  private async publish(id: string, kind: ComputerMedia["kind"]) {
    const item = { id, kind, createdAt: new Date().toISOString() }
    if (this.media.length >= 20) {
      await rm(this.path(this.media[0].id)!, { force: true })
      this.media.shift()
    }
    this.media.push(item)
    return item
  }

  async screenshot(save = false) {
    const { stdout } = await run("ffmpeg", [
      ...flags, ...input, this.display.env.DISPLAY, "-frames:v", "1", "-f", "image2pipe", "-vcodec", "png", "-",
    ], { env: this.display.env, encoding: "buffer", timeout: 5000, maxBuffer: 8 * 1024 * 1024 })
    if (save) {
      const id = randomUUID()
      await writeFile(join(this.display.dir, id + ".png"), stdout)
      await this.publish(id, "screenshot")
    }
    return stdout
  }

  async start(source: "agent" | "user") {
    if (this.recording) throw new Error("Already recording")
    this.recordingError = undefined
    this.clip = { source, parts: [], remaining: maxBytes }
    await this.resume()
  }

  // Close the encoder before any private input. Pausing a live encoder would
  // leave queued X frames that could reappear when it resumes.
  async pause() {
    const active = this.recorder
    this.recorder = undefined
    await active?.stop()
  }

  // Settle the handoff even if the encoder fails. Keep any usable footage.
  async endPause(action: "resume" | "stop") {
    if (!this.clip) return
    if (action === "resume") {
      try {
        await this.resume()
        return
      } catch {
        // Finalize the parts recorded before the handoff.
      }
    }
    try {
      await this.stop()
      if (action === "resume") this.recordingError = "Recording could not resume. Only the earlier part was saved."
    } catch {
      this.clip = undefined
      this.recordingError = "Could not save the recording."
    }
  }

  private async resume() {
    const clip = this.clip
    if (!clip || this.recorder) return
    if (clip.remaining <= 0) {
      await this.stop()
      return
    }
    const { env, dir } = this.display
    const name = randomUUID() + ".mp4"
    const child = spawn("ffmpeg", [
      ...flags, "-progress", "pipe:1", ...input, env.DISPLAY, ...format, "-fs", String(clip.remaining), name,
    ], { env, cwd: dir, stdio: ["ignore", "pipe", "ignore"] })
    const closed = once(child, "close").catch(() => [1])
    const recorder = { stop: async () => {
      child.kill("SIGINT")
      const timeout = setTimeout(() => child.kill("SIGKILL"), 4000)
      const [code] = await closed
      clearTimeout(timeout)
      const file = join(dir, name)
      const size = (await stat(file).catch(() => null))?.size
      if (size && (code === 0 || code === 255)) {
        clip.remaining -= size
        clip.parts.push(name)
      } else {
        await rm(file, { force: true })
      }
    } }
    this.recorder = recorder
    // A successful spawn alone does not mean there is a frame to save.
    const ready = once(child.stdout, "data", { signal: AbortSignal.timeout(5000) }).catch(() => null)
    if (!await Promise.race([ready, closed.then(() => null)])) {
      await this.pause()
      if (!clip.parts.length) this.clip = undefined
      throw new Error("Could not start the screen recorder")
    }
    // Reaching the file limit must finish the clip and unblock idle release.
    void closed.then(() => {
      if (this.recorder === recorder) this.enqueue(async () => {
        if (this.recorder === recorder) await this.stop()
      })
    })
  }

  async stop() {
    if (!this.clip) throw new Error("No recording in progress")
    await this.pause()
    const { env, dir } = this.display
    const { parts } = this.clip
    this.clip = undefined
    if (!parts.length) throw new Error("Recording contained no frames")
    const id = randomUUID()
    const list = join(dir, id + ".txt")
    try {
      await writeFile(list, parts.map(name => "file " + name).join("\n") + "\n")
      await run("ffmpeg", [...flags, "-f", "concat", "-safe", "1", "-i", list, "-c", "copy",
        "-movflags", "+faststart", id + ".mp4"], { env, cwd: dir, timeout: 15000 })
      return await this.publish(id, "recording")
    } finally {
      await Promise.all([list, ...parts.map(name => join(dir, name))].map(path => rm(path, { force: true })))
    }
  }
}
