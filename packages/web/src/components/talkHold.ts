declare const sampleRate: number
declare class AudioWorkletProcessor { readonly port: MessagePort }
declare function registerProcessor(name: string, processor: new () => AudioWorkletProcessor): void

/**
 * Keeps what the person says while the call is still connecting, then lets the call hear it. WebRTC sends nothing
 * before the connection is up and holds nothing back, so words said in that gap would be lost.
 *
 * It runs on the audio thread, loaded from its own source text. So it must refer to nothing outside itself.
 */
export function talkHoldProcessor() {
  const hold = (port: MessagePort) => {
    const rate = sampleRate
    const cap = 15 * rate, preroll = Math.round(0.3 * rate), enough = 0.1 * rate, lead = Math.round(0.03 * rate), hangover = 0.2 * rate
    const ring = new Float32Array(cap)
    // Counted in samples since the start. What lies between them is still to be sent.
    let read = 0, write = 0
    let phase: "holding" | "draining" | "live" = "holding"
    // Speech heard while holding: how much, where it began and where it last was.
    let loud = 0, onset = 0, last = 0
    // The level under which a block is a pause. It is the same while holding and while catching up, so nothing that
    // counted as said is later skipped as silence, however softly the person goes on.
    const quiet = 0.01
    // While draining: how long the pause has lasted, and the time spent behind.
    let still = 0, behind = 0
    const level = (from: number, length: number) => {
      let power = 0
      for (let i = from; i < from + length; i++) power += ring[i % cap] ** 2
      return Math.sqrt(power / length)
    }
    port.onmessage = () => {
      if (phase !== "holding") return
      // What was said only counts while it is still held. A line that took longer than the ring is long has lost it.
      const kept = loud > 0 && last > write - cap
      // A sound too short to count as speech is still sent, in case it is a first word cut off by the release. It
      // counts as spoken too, so a greeting is not said over the rest of the word.
      port.postMessage({ spoke: kept })
      phase = kept ? "draining" : "live"
      if (kept) read = Math.max(read, onset - preroll)
      else port.postMessage({ live: true })
    }
    return (input: Float32Array | undefined, output: Float32Array) => {
      if (phase === "live") return void (input && output.set(input))
      const n = output.length
      if (input) for (let i = 0; i < n; i++) ring[(write + i) % cap] = input[i]
      if (input) write += n
      // The oldest is dropped once the ring is full.
      read = Math.max(read, write - cap)
      if (phase === "holding") {
        if (!input) return
        const heard = level(write - n, n)
        if (heard > quiet) {
          if (!loud) onset = write - n
          loud += n, last = write
        // A click or a cough long ago is not the start of a sentence.
        } else if (loud < enough && write - last > rate / 2) loud = 0
        return
      }
      // A pause is skipped to catch up. It is listened for a little ahead of what is sent and only skipped once it
      // has lasted, so neither the start of a word nor its end is cut. At most a second a block, to stay cheap.
      const listen = () => { still = level(Math.max(read, Math.min(read + lead, write - n)), n) < quiet ? still + n : 0 }
      listen()
      for (let skipped = 0; still >= hangover + lead && write - read > n && skipped < rate; skipped += n) read += n, listen()
      // Someone who never pauses, or a noisy room, would stay behind for good. After 8 seconds the bar for a pause
      // rises until the quietest moment passes it, and after 10 the rest is dropped.
      behind += n
      const late = behind / rate - 8
      if (late > 0 && write - read > n && (late > 2 || level(read, n) < quiet * 4 ** (late * 4))) read = write - n
      for (let i = 0; i < n; i++) output[i] = read + i < write ? ring[(read + i) % cap] : 0
      read = Math.min(write, read + n)
      if (read < write) return
      phase = "live"
      port.postMessage({ live: true })
    }
  }
  class TalkHold extends AudioWorkletProcessor {
    declare step: ReturnType<typeof hold>
    constructor() {
      super()
      this.step = hold(this.port)
    }
    process(inputs: Float32Array[][], outputs: Float32Array[][]) {
      if (outputs[0]?.[0]) this.step(inputs[0]?.[0], outputs[0][0])
      return true
    }
  }
  // A second call on the same context loads this again, and the name is already taken.
  try { registerProcessor("talk-hold", TalkHold) } catch {}
}

const after = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

/**
 * Sends the microphone through the hold. `track` is what the call sends until `live`, when nothing is held any
 * more and the microphone's own track takes over. Undefined when this browser cannot, and the start is lost.
 */
export async function holdSpeech(context: AudioContext, mic: MediaStream) {
  try {
    const url = URL.createObjectURL(new Blob([`(${talkHoldProcessor})()`], { type: "text/javascript" }))
    await context.audioWorklet.addModule(url).finally(() => URL.revokeObjectURL(url))
    // A context the browser will not run would send silence for the whole call.
    await Promise.race([context.resume(), after(300)])
    if (context.state !== "running") return undefined
    const source = context.createMediaStreamSource(mic)
    const node = new AudioWorkletNode(context, "talk-hold", { channelCount: 1, channelCountMode: "explicit", outputChannelCount: [1] })
    const out = context.createMediaStreamDestination()
    source.connect(node).connect(out)
    let spoke = (_: boolean) => {}, live = () => {}
    const spoken = new Promise<boolean>(resolve => { spoke = resolve })
    const caught = new Promise<void>(resolve => { live = resolve })
    node.port.onmessage = ({ data }: MessageEvent<{ spoke?: boolean; live?: boolean }>) => {
      if (data.spoke !== undefined) spoke(data.spoke)
      if (data.live) live()
    }
    // A phone call or a closed lid stops the context, and the hold with it. The microphone's own track still works.
    context.addEventListener("statechange", () => { if (context.state !== "running") spoke(false), live() })
    return {
      track: out.stream.getAudioTracks()[0],
      /** Call when the connection is up. Resolves with whether the person had already spoken. */
      release: () => {
        node.port.postMessage("release")
        // The hold catches up within 10 seconds. Past that it has stalled.
        void after(12_000).then(() => { spoke(false), live() })
        return spoken
      },
      live: caught,
      close: () => {
        spoke(false), live()
        source.disconnect()
        node.disconnect()
        node.port.close()
        for (const track of out.stream.getTracks()) track.stop()
      },
    }
  } catch {
    return undefined
  }
}
