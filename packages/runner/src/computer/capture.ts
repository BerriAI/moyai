import { execFile, spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { rm, stat, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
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
// One spoken line: where it starts in the video, how long it takes to say, and its audio file.
// `free` is when the audio track is clear again after this line, whether or not it was spoken.
type Line = { clip: Clip; at: number; seconds: number; free: number; path?: string; done?: Promise<void> }
// `sealed`: the stop has chosen its lines. A line that comes back later is not on the video.
type Clip = { source: "agent" | "user"; parts: Part[]; lines: Line[]; sealed?: boolean }
// A line is at most a few sentences, so a stop never waits long for the last one.
const LAST_LINE_WAIT_MS = 60_000
// A stop holds the desktop this long, like any other desktop action, for a line still at the gateway.
const PENDING_LINE_WAIT_MS = 25_000

type RecordingStatus =
  | "Recording stopped during startup. Saved a partial clip in Computer."
  | "Recording could not resume. Only the earlier part was saved."
  | "Could not save the recording."
  | "Recording stopped early. The last clip may be incomplete."
  | "The recorder stopped early."
  | "Could not join the recording. Saved the clips as separate videos."

export class RecordingError extends Error {
  constructor(message: RecordingStatus | "Already recording" | "No recording in progress"
    | "Could not start the screen recorder" | "Recording contained no frames" | "Could not read the narration audio"
    | "A person started this recording, so it stays silent. Narrate only a recording you started.", savedClip?: Part) {
    super(message + (savedClip ? " Saved in the sandbox at " + savedClip.publish() : ""))
  }
}

export class Capture {
  readonly files: CaptureFiles
  recordingError?: RecordingStatus
  // Whether the last finished recording carries its narration. Never report narration without it.
  narrated = false
  private recorder?: { stop: () => Promise<void> }
  private clip?: Clip
  // Length of the finished parts, so a line lands where it was said even after a handoff pause.
  private recordedMs = 0
  private rolling?: number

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
    this.narrated = false
    this.recordedMs = 0
    this.clip = { source, parts: [], lines: [] }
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
    const started = this.rolling
    this.rolling = undefined
    if (!active) return
    const stopped = performance.now()
    const saved = this.clip?.parts.length
    await active.stop()
    // The joined video places the next part after this one's real length, which includes
    // frames written while the encoder shut down. Fall back to the clock if it saved nothing.
    const part = this.clip && this.clip.parts.length !== saved ? this.clip.parts.at(-1) : undefined
    const seconds = part ? await this.seconds(part.path) : 0
    this.recordedMs += seconds ? seconds * 1000 : stopped - (started ?? stopped)
  }

  private elapsed() {
    return (this.recordedMs + (this.rolling === undefined ? 0 : performance.now() - this.rolling)) / 1000
  }

  private async seconds(path: string) {
    const probe = await run("ffprobe", [
      "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path,
    ], { env: this.display.env, timeout: 5000 }).catch(() => null)
    return Number(probe?.stdout) || 0
  }

  // Timing is when the agent speaks: a line starts at the moment it is marked, or right
  // after the line marked before it if that one is still being said. Lines keep the order
  // they were marked in, however long each takes to come back from the gateway.
  mark(): Line {
    const clip = this.clip
    if (!clip || !this.recorder) throw new RecordingError("No recording in progress")
    if (clip.source !== "agent") {
      throw new RecordingError("A person started this recording, so it stays silent. Narrate only a recording you started.")
    }
    const line: Line = { clip, at: this.elapsed(), seconds: 0, free: 0 }
    clip.lines.push(line)
    return line
  }

  // Runs off the desktop queue: it touches no desktop, so a slow gateway never blocks the
  // desktop and a person taking control cannot drop a line that was already spoken. The audio
  // stays private to the runner until stop() puts it on the video.
  voice(line: Line, audio: Promise<Buffer>) {
    const { clip } = line
    const before = clip.lines[clip.lines.indexOf(line) - 1]
    const gone = () => new RecordingError("No recording in progress")
    const done = (async () => {
      const [spoken] = await Promise.all([audio, before?.done])
      if (this.clip !== clip || clip.sealed) throw gone()
      const path = join(this.display.dir, "narration-" + randomUUID())
      await writeFile(path, spoken, { mode: 0o600 })
      const seconds = await this.seconds(path)
      if (this.clip !== clip || clip.sealed || !seconds) {
        await rm(path, { force: true })
        throw seconds ? gone() : new RecordingError("Could not read the narration audio")
      }
      line.at = Math.max(line.at, before?.free ?? 0)
      line.seconds = seconds
      line.free = line.at + seconds + 0.25
      line.path = path
      return { at: line.at, seconds }
    })()
    // A line that failed takes no time: the next one still waits for the last line that was spoken,
    // which is only known once the line before this one has settled.
    line.done = done.then(() => {}, async () => {
      await before?.done
      line.free = before?.free ?? 0
    })
    return done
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
    this.rolling = performance.now()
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

  // An agent's stop passes its signal and lets the last line finish, so the video never ends
  // mid-sentence. Stop task aborts the wait and the mix: the recording ends at once.
  async stop(settle?: AbortSignal) {
    if (!this.clip) throw new RecordingError(this.recordingError ?? "No recording in progress")
    const clip = this.clip
    const { parts } = clip
    if (settle && this.recorder) {
      // The whole stop runs on the desktop queue, so no other stop, start or line can slip in.
      const wait = (ms: number, ref = true) => sleep(ms, undefined, { signal: settle, ref }).catch(() => {})
      await Promise.race([Promise.all(clip.lines.map(line => line.done)), wait(PENDING_LINE_WAIT_MS, false)])
      // Check again after each wait: a line that came back meanwhile needs the screen for longer.
      const giveUp = performance.now() + LAST_LINE_WAIT_MS
      for (;;) {
        const left = Math.min((Math.max(0, ...clip.lines.map(line => line.free)) - this.elapsed()) * 1000, giveUp - performance.now())
        if (left <= 0 || settle.aborted) break
        await wait(left)
      }
    }
    // Only lines spoken by now, chosen while the screen is still recording so each has had its
    // time. A line that comes back later is told the recording is over.
    const lines = clip.lines.flatMap(({ at, path }) => path ? [{ at, path }] : [])
    clip.sealed = true
    await this.pause()
    this.clip = undefined
    try {
      if (!parts.length) throw new RecordingError("Recording contained no frames")
      // Nothing is published until the final video exists, so Computer never lists a copy that is about to be replaced.
      let silent = parts[0]
      if (parts.length > 1) {
        const joined = await this.files.prepare("recording")
        try {
          await this.combine(parts, joined.path)
        } catch {
          await rm(joined.path, { force: true })
          this.recordingError = "Could not join the recording. Saved the clips as separate videos."
          return parts.map(part => part.publish())
        }
        await Promise.all(parts.map(part => rm(part.path, { force: true })))
        silent = joined
      }
      if (lines.length) {
        // A failed mix still leaves the silent video to deliver.
        const path = await this.files.save("recording", output => this.mix(silent.path, lines, output, settle)).catch(() => undefined)
        if (path) {
          await rm(silent.path, { force: true })
          this.narrated = true
          return [path]
        }
      }
      return [silent.publish()]
    } finally {
      await Promise.all(lines.map(line => rm(line.path, { force: true })))
    }
  }

  // Copy the video untouched and lay each line on one audio track at its start time.
  private async mix(video: string, lines: { at: number; path: string }[], output: string, signal?: AbortSignal) {
    const delayed = lines.map((line, i) => `[${i + 1}:a]adelay=${Math.round(line.at * 1000)}:all=1[a${i}]`)
    const mixed = lines.map((_, i) => `[a${i}]`).join("") + `amix=inputs=${lines.length}:normalize=0[a]`
    await run("ffmpeg", [
      ...flags, "-i", video, ...lines.flatMap(line => ["-i", line.path]),
      "-filter_complex", [...delayed, mixed].join(";"), "-map", "0:v", "-map", "[a]",
      "-c:v", "copy", "-c:a", "aac", ...mp4, output,
    ], { env: this.display.env, cwd: this.display.dir, timeout: 120_000, signal })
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
