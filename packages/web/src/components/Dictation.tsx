import React from "react"
import { ArrowUp, LoaderCircle, Square, X } from "lucide-react"
import { api } from "../v2-api"
import { errorMessage } from "./ManagementUI"
import "./talk.css"

const BARS = 64
// One bar per slice of time, so the line reads as the last few seconds of speech.
const SLICE_MS = 70

interface Recording {
  recorder: MediaRecorder
  mic: MediaStream
  meter: AudioContext
  frame: number
  chunks: Blob[]
}

export type Dictation = ReturnType<typeof useDictation>

/**
 * Speak a message instead of typing it. The recording is turned into text once, when it ends:
 * Stop puts the words in the composer to edit, Send sends them as they are.
 */
export function useDictation(onText: (text: string, send: boolean) => Promise<void> | void) {
  const [state, setState] = React.useState<{ phase: "off" | "recording" | "writing"; error: string }>({ phase: "off", error: "" })
  const recording = React.useRef<Recording | null>(null)
  const wave = React.useRef<HTMLDivElement>(null)
  const done = React.useRef(onText)
  done.current = onText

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
    if (recording.current || state.phase !== "off") return
    let mic: MediaStream
    try {
      mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } })
    } catch {
      return setState({ phase: "off", error: "Allow the microphone in your browser to dictate." })
    }
    const recorder = new MediaRecorder(mic)
    const meter = new AudioContext()
    const analyser = meter.createAnalyser()
    analyser.fftSize = 256
    meter.createMediaStreamSource(mic).connect(analyser)
    const samples = new Uint8Array(analyser.fftSize)
    const current: Recording = { recorder, mic, meter, frame: 0, chunks: [] }
    recorder.ondataavailable = event => { if (event.data.size) current.chunks.push(event.data) }
    recording.current = current
    setState({ phase: "recording", error: "" })
    recorder.start()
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
  }

  const finish = (send: boolean) => {
    const current = recording.current
    if (!current || state.phase !== "recording") return
    setState({ phase: "writing", error: "" })
    current.recorder.onstop = async () => {
      release()
      try {
        const { text } = await api.dictate(new Blob(current.chunks, { type: current.recorder.mimeType }))
        if (!text) throw new Error("Nothing was heard. Try again a little closer to the microphone.")
        await done.current(text, send)
        setState({ phase: "off", error: "" })
      } catch (error) {
        setState({ phase: "off", error: errorMessage(error) })
      }
    }
    current.recorder.stop()
  }

  const cancel = () => {
    const current = release()
    if (current) {
      current.recorder.onstop = null
      if (current.recorder.state !== "inactive") current.recorder.stop()
    }
    setState({ phase: "off", error: "" })
  }

  React.useEffect(() => () => { release() }, [])

  return { ...state, on: state.phase !== "off", wave, start: () => void start(), stop: () => finish(false), send: () => finish(true), cancel }
}

/** Takes the composer's place while recording: discard, the sound of the last few seconds, stop, send. */
export function DictationBar({ dictation }: { dictation: Dictation }) {
  const writing = dictation.phase === "writing"
  return (
    <div className="dictation" data-phase={dictation.phase} role="group" aria-label="Dictation">
      <button type="button" className="dictation-cancel" aria-label="Discard recording" title="Discard recording" onClick={dictation.cancel}><X size={16} /></button>
      <div className="dictation-wave" ref={dictation.wave} aria-hidden="true">
        {Array.from({ length: BARS }, (_, index) => <span key={index} />)}
      </div>
      <span className="sr-only" role="status">{writing ? "Writing what you said…" : "Recording"}</span>
      <button type="button" className="dictation-stop" aria-label="Stop and edit" title="Stop and edit" disabled={writing} onClick={dictation.stop}>
        <Square size={13} fill="currentColor" />
      </button>
      <button type="button" className="composer-send" aria-label={writing ? "Writing what you said…" : "Send recording"} title="Send" disabled={writing} onClick={dictation.send}>
        {writing ? <LoaderCircle size={16} className="spinning" /> : <ArrowUp size={16} />}
      </button>
    </div>
  )
}
