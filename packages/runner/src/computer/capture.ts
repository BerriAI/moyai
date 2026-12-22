import { execFile, spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { rm, stat, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { promisify } from "node:util"
import { CaptureFiles } from "./files.js"
import { type Display, resolution } from "./display.js"

const run = promisify(execFile)
const flags = ["-loglevel", "error", "-nostdin"]
const input = ["-f", "x11grab", "-video_size", resolution, "-framerate", "15", "-i"]
const format = ["-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency", "-pix_fmt", "yuv420p", "-threads", "2"]

// Write playable fragments throughout the recording. There is no second
// pass over the entire video when stopping an uninterrupted recording.
const mp4 = ["-movflags", "+frag_keyframe+empty_moov+default_base_moof"]
type Part = Awaited<ReturnType<CaptureFiles["prepare"]>>

type RecordingStatus =
  | "Recording stopped during startup. Saved a partial clip in Computer."
  | "Recording could not resume. Only the earlier part was saved."
  | "Could not save the recording."
  | "Recording stopped early. The last clip may be incomplete."
  | "The recorder stopped early."
  | "Could not join the recording. Saved the clips as separate videos."

export class RecordingError extends Error {
  constructor(message: RecordingStatus | "Already recording" | "No recording in progress"
    | "Could not start the screen recorder" | "Recording contained no frames", savedClip?: Part) {
    super(message + (savedClip ? " Saved in the sandbox at " + savedClip.publish() : ""))
  }
}

export class Capture {
  readonly files: CaptureFiles
  recordingError?: RecordingStatus
  private recorder?: { stop: () => Promise<void> }
  private clip?: { source: "agent" | "user"; parts: Part[] }

  constructor(
    private readonly display: Display,
    private readonly enqueue: (work: () => Promise<void>) => void,
  ) {
    this.files = new CaptureFiles(join(display.dir, "captures"))
  }

  get recording() { return !!this.clip }
  get startedByAgent() { return this.clip?.source === "agent" }

  async screenshot(save = false) {
    const { stdout } = await run("ffmpeg", [
      ...flags, ...input, this.display.env.DISPLAY, "-frames:v", "1", "-f", "image2pipe", "-vcodec", "png", "-",
    ], { env: this.display.env, encoding: "buffer", timeout: 5000, maxBuffer: 8 * 1024 * 1024 })
    const path = save ? await this.files.save("screenshot", file => writeFile(file, stdout)) : undefined
    return { data: stdout, path }
  }

  async start(source: "agent" | "user") {
    if (this.recording) throw new RecordingError("Already recording")
    this.recordingError = undefined
    this.clip = { source, parts: [] }
    try {
      await this.resume()
    } catch (error) {
      // The first encoder may have written video before reporting readiness.
      const [part] = this.clip.parts
      this.clip = undefined
      if (part) {
        this.recordingError = "Recording stopped during startup. Saved a partial clip in Computer."
        throw new RecordingError(this.recordingError, part)
      }
      throw error
    }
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
      if (action === "resume") this.recordingError ??= "Recording could not resume. Only the earlier part was saved."
    } catch {
      this.clip = undefined
      this.recordingError = "Could not save the recording."
    }
  }

  private async resume() {
    const clip = this.clip
    if (!clip || this.recorder) return
    const { env, dir } = this.display
    const part = await this.files.prepare("recording")
    const child = spawn("ffmpeg", [
      ...flags, "-progress", "pipe:1", ...input, env.DISPLAY, ...format, "-g", "30", ...mp4, part.path,
    ], { env, cwd: dir, stdio: ["ignore", "pipe", "ignore"] })
    const closed = once(child, "close").catch(() => [1])
    let ready = false
    const recorder = { stop: async () => {
      child.kill("SIGINT")
      const timeout = setTimeout(() => child.kill("SIGKILL"), 4000)
      const [code] = await closed
      clearTimeout(timeout)
      const size = (await stat(part.path).catch(() => null))?.size
      const finished = code === 0 || code === 255
      if (!finished) this.recordingError = "Recording stopped early. The last clip may be incomplete."
      if (size && ((ready && finished) || await this.hasVideo(part.path))) clip.parts.push(part)
      else await rm(part.path, { force: true })
    } }
    this.recorder = recorder
    // A successful spawn alone does not mean there is a frame to save.
    const progress = once(child.stdout, "data", { signal: AbortSignal.timeout(5000) }).catch(() => null)
    ready = !!await Promise.race([progress, closed.then(() => null)])
    if (!ready) {
      await this.pause()
      throw new RecordingError("Could not start the screen recorder")
    }
    // A recorder that exits on its own must not block idle release.
    void closed.then(() => {
      if (this.recorder === recorder) this.enqueue(async () => {
        if (this.recorder !== recorder) return
        this.recordingError = "The recorder stopped early."
        await this.endPause("stop")
      })
    })
  }

  // A failed start or write can leave a partial video or just a file header.
  private async hasVideo(path: string) {
    const probe = await run("ffprobe", [
      "-v", "error", "-select_streams", "v:0", "-read_intervals", "%+#1",
      "-show_entries", "packet=size", "-of", "csv=p=0", path,
    ], { env: this.display.env, timeout: 5000 }).catch(() => null)
    return Number(probe?.stdout) > 0
  }

  async stop() {
    if (!this.clip) throw new RecordingError(this.recordingError ?? "No recording in progress")
    await this.pause()
    const { parts } = this.clip
    this.clip = undefined
    if (!parts.length) throw new RecordingError("Recording contained no frames")
    if (parts.length === 1) return [parts[0].publish()]

    let path: string
    try {
      path = await this.files.save("recording", output => this.combine(parts, output))
    } catch {
      this.recordingError = "Could not join the recording. Saved the clips as separate videos."
      return parts.map(part => part.publish())
    }
    await Promise.all(parts.map(part => rm(part.path, { force: true })))
    return [path]
  }

  private async combine(parts: Part[], output: string) {
    const { env, dir } = this.display
    const list = join(dirname(output), randomUUID() + ".txt")
    try {
      await writeFile(list, parts.map(part => "file " + part.name).join("\n") + "\n")
      const child = spawn("ffmpeg", [
        ...flags, "-xerror", "-progress", "pipe:1", "-f", "concat", "-safe", "1", "-i", list, "-c", "copy", ...mp4, output,
      ], { env, cwd: dir, stdio: ["ignore", "pipe", "ignore"] })
      // Bound a stalled encoder without cutting off a large, progressing join.
      const stalled = setTimeout(() => child.kill("SIGKILL"), 15000)
      child.stdout.on("data", () => stalled.refresh())
      const [code] = await once(child, "close").finally(() => clearTimeout(stalled))
      if (code !== 0) throw new Error("Could not join the recording")
    } finally {
      await rm(list, { force: true })
    }
  }
}
