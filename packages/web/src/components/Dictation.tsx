import React from "react"
import { ArrowUp, LoaderCircle, Square, X } from "lucide-react"
import { api } from "../v2-api"
import { errorMessage } from "./ManagementUI"
import "./speech.css"

const BARS = 64
// One bar per slice of time, so the line reads as the last few seconds of speech.
const SLICE_MS = 70
// The server takes one recording of up to 12 MB, about ten minutes. A recording ends just short of that, with its words kept.
const RECORDING_BYTES = 11 * 1024 * 1024

interface Recording {
  recorder: MediaRecorder
  mic: MediaStream
  meter: AudioContext
  frame: number
  chunks: Blob[]
  bytes: number
  /** What the person pressed. Unset when the recording ended by itself. */
  send?: boolean
  /** It ended by itself because it reached the longest recording the server takes. */
  full?: boolean
}

export type Dictation = ReturnType<typeof useDictation>

/**
 * Speak a message instead of typing it. The recording is turned into text once, when it ends:
 * Stop puts the words in the composer to edit, Send sends them as they are.
 */
export function useDictation(onText: (text: string, send: boolean, wanted: () => boolean) => Promise<void> | void) {
  const [state, setState] = React.useState<{ phase: "off" | "recording" | "writing" | "sending"; error: string }>({ phase: "off", error: "" })
  // Words that are being sent can no longer be discarded.
  const sending = React.useRef(false)
  const recording = React.useRef<Recording | null>(null)
  const wave = React.useRef<HTMLDivElement>(null)
  const done = React.useRef(onText)
  done.current = onText
  // One dictation at a time owns the microphone and the result. Discarding, or leaving the page, moves this on,
  // and anything still in flight for an earlier turn is dropped when it lands.
  const turn = React.useRef(0)

  const release = () => {
    const current = recording.current
    recording.current = null
    if (!current) return
    cancelAnimationFrame(current.frame)
    for (const track of current.mic.getTracks()) track.stop()
    void current.meter.close().catch(() => {})
    return current
  }

  const start = async () => {
    if (turn.current % 2) return
    const mine = ++turn.current
    setState({ phase: "recording", error: "" })
    let mic: MediaStream | undefined
    try {
      mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } })
      // Discarded or left while the browser was asking.
      if (turn.current !== mine) return mic.getTracks().forEach(track => track.stop())
      const recorder = new MediaRecorder(mic)
      const meter = new AudioContext()
      const analyser = meter.createAnalyser()
      analyser.fftSize = 256
      meter.createMediaStreamSource(mic).connect(analyser)
      const samples = new Uint8Array(analyser.fftSize)
      const current: Recording = { recorder, mic, meter, frame: 0, chunks: [], bytes: 0 }
      recorder.ondataavailable = event => {
        if (!event.data.size) return
        current.chunks.push(event.data)
        current.bytes += event.data.size
        if (current.bytes < RECORDING_BYTES || recorder.state === "inactive") return
        current.full = true
        recorder.stop()
      }
      // Also runs when the recording ends by itself, such as an unplugged microphone, so its words are not stranded.
      recorder.onstop = () => void write(current, mine)
      recording.current = current
      // In slices, so its size is known while it grows.
      recorder.start(1000)
      // The newest slice enters on the right and older ones slide left. Quiet slices stay dots.
      const levels: number[] = []
      let peak = 0
      let sliceStart = performance.now()
      const draw = (now: number) => {
        analyser.getByteTimeDomainData(samples)
        for (const sample of samples) peak = Math.max(peak, Math.abs(sample - 128) / 128)
        if (now - sliceStart >= SLICE_MS) {
          levels.push(Math.min(1, peak * 3))
          if (levels.length > BARS) levels.shift()
          peak = 0
          sliceStart = now
          const bars = wave.current?.children
          for (let index = 0; bars && index < bars.length; index++) {
            const level = levels[levels.length - bars.length + index] ?? 0
            ;(bars[index] as HTMLElement).style.setProperty("--level", level.toFixed(2))
          }
        }
        current.frame = requestAnimationFrame(draw)
      }
      current.frame = requestAnimationFrame(draw)
    } catch {
      if (!recording.current) for (const track of mic?.getTracks() ?? []) track.stop()
      if (turn.current !== mine) return
      release()
      turn.current++
      setState({ phase: "off", error: mic ? "Could not start recording. Try again." : "Allow the microphone in your browser to dictate." })
    }
  }

  // Turns a finished recording into words and hands them over. Stop, Send and a recording that ended by itself all land here.
  const write = async (current: Recording, mine: number) => {
    if (recording.current === current) release()
    if (turn.current !== mine) return
    setState({ phase: "writing", error: "" })
    try {
      const { text } = await api.dictate(new Blob(current.chunks, { type: current.recorder.mimeType }))
      if (turn.current !== mine) return
      if (!text) throw new Error("Nothing was heard. Try again a little closer to the microphone.")
      if (current.send) {
        sending.current = true
        setState({ phase: "sending", error: "" })
      }
      // `wanted` turns false once the person has left, so a slow send cannot put the words back somewhere else.
      await done.current(text, current.send === true, () => turn.current === mine)
      if (turn.current !== mine) return
      turn.current++
      setState({ phase: "off", error: current.full ? "That is the longest recording dictation takes. What you said is in the message." : "" })
    } catch (error) {
      if (turn.current !== mine) return
      turn.current++
      setState({ phase: "off", error: errorMessage(error) })
    } finally {
      if (current.send) sending.current = false
    }
  }

  const finish = (send: boolean) => {
    const current = recording.current
    // While the browser is still asking for the microphone nothing has been recorded, so either button ends it.
    if (!current && state.phase === "recording") return cancel()
    // Only the first of Stop and Send decides what happens to the words.
    if (!current || current.recorder.state === "inactive") return
    current.send = send
    setState({ phase: "writing", error: "" })
    current.recorder.stop()
  }

  // Works at any point: while the browser asks for the microphone, while recording, and while the words are being written.
  const cancel = () => {
    if (!(turn.current % 2) || sending.current) return
    turn.current++
    const current = release()
    if (current) {
      current.recorder.onstop = null
      if (current.recorder.state !== "inactive") current.recorder.stop()
    }
    setState({ phase: "off", error: "" })
  }

  // Leaving the page ends the turn even mid-send, so a send that fails later does not write into a composer that is gone.
  React.useEffect(() => () => {
    sending.current = false
    cancel()
  }, [])

  return { ...state, on: state.phase !== "off", wave, start: () => void start(), stop: () => finish(false), send: () => finish(true), cancel }
}

/** Takes the composer's place while recording: discard, the sound of the last few seconds, stop, send. */
export function DictationBar({ dictation }: { dictation: Dictation }) {
  const sending = dictation.phase === "sending"
  const writing = dictation.phase === "writing" || sending
  return (
    <div className="dictation" data-phase={dictation.phase} role="group" aria-label="Dictation">
      <button type="button" className="dictation-cancel" aria-label="Discard recording" title="Discard recording" disabled={sending} onClick={dictation.cancel}><X size={16} /></button>
      <div className="dictation-wave" ref={dictation.wave} aria-hidden="true">
        {Array.from({ length: BARS }, (_, index) => <span key={index} />)}
      </div>
      <span className="sr-only" role="status">{sending ? "Sending…" : writing ? "Writing what you said…" : "Recording"}</span>
      <button type="button" className="dictation-stop" aria-label="Stop and edit" title="Stop and edit" disabled={writing} onClick={dictation.stop}>
        <Square size={13} fill="currentColor" />
      </button>
      <button type="button" className="composer-send" aria-label={sending ? "Sending…" : writing ? "Writing what you said…" : "Send recording"} title="Send" disabled={writing} onClick={dictation.send}>
        {writing ? <LoaderCircle size={16} className="spinning" /> : <ArrowUp size={16} />}
      </button>
    </div>
  )
}
