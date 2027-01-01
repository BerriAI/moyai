import React from "react"
import { Mic, MicOff, X } from "lucide-react"
import { api } from "../v2-api"
import { errorMessage } from "./ManagementUI"
import type { SessionTimeline } from "./sessionTimeline"
import { latestAnswer, talkActions, talkAnswer, talkNote, talkReplies, type TalkPhase } from "./talkEvents"
import "./talk.css"

interface Call {
  peer: RTCPeerConnection
  events: RTCDataChannel
  speaker: HTMLAudioElement
  mic?: MediaStream
  meter?: AudioContext
  frame?: number
  /** Requests the voice sent that the agent has not answered yet, oldest first. */
  waiting: string[]
  /** The newest answer already handed to the voice. */
  heard?: string
}

interface TalkState {
  phase: "off" | "connecting" | TalkPhase
  /** False when the browser gave no microphone. The voice still reads answers aloud. */
  mic: boolean
  muted: boolean
  /** The agent is working on something that was said. */
  working: boolean
  caption: string
  error: string
}

const off: TalkState = { phase: "off", mic: true, muted: false, working: false, caption: "", error: "" }

interface TalkOptions {
  sessionId?: string
  timeline: SessionTimeline
  /** The agent is waiting for an approval on screen. */
  needsApproval: boolean
  onSend: (message: string) => Promise<void>
  onStop: () => Promise<void>
}

export type Talk = ReturnType<typeof useTalk>

/**
 * Talk to a session out loud. A realtime model does the listening and speaking over WebRTC.
 * It does no work itself: a request becomes an ordinary message to the session's agent,
 * and the agent's answer is handed back to be summed up aloud.
 */
export function useTalk(options: TalkOptions) {
  const [state, setState] = React.useState(off)
  const call = React.useRef<Call | null>(null)
  const orb = React.useRef<HTMLSpanElement>(null)
  const latest = React.useRef(options)
  latest.current = options

  const tell = (messages: object[]) => {
    const events = call.current?.events
    if (events?.readyState === "open") for (const message of messages) events.send(JSON.stringify(message))
  }

  const end = React.useCallback((error = "") => {
    const current = call.current
    if (!current) return
    call.current = null
    if (current.frame) cancelAnimationFrame(current.frame)
    for (const track of current.mic?.getTracks() ?? []) track.stop()
    current.speaker.srcObject = null
    current.events.close()
    current.peer.close()
    void current.meter?.close().catch(() => {})
    setState({ ...off, error })
  }, [])

  // The orb follows whoever is louder, the person or the voice. It moves without rendering.
  const follow = (current: Call, streams: MediaStream[]) => {
    const meter = current.meter ??= new AudioContext()
    const levels = streams.map(stream => {
      const analyser = meter.createAnalyser()
      analyser.fftSize = 256
      meter.createMediaStreamSource(stream).connect(analyser)
      return { analyser, samples: new Uint8Array(analyser.fftSize) }
    })
    if (current.frame) cancelAnimationFrame(current.frame)
    const draw = () => {
      let peak = 0
      for (const { analyser, samples } of levels) {
        analyser.getByteTimeDomainData(samples)
        for (const sample of samples) peak = Math.max(peak, Math.abs(sample - 128) / 128)
      }
      orb.current?.style.setProperty("--talk-level", Math.min(1, peak * 2.5).toFixed(2))
      current.frame = requestAnimationFrame(draw)
    }
    draw()
  }

  const hear = (current: Call, event: unknown) => {
    const stopped: Array<{ callId: string; output: string }> = []
    for (const action of talkActions(event)) {
      if (action.type === "phase") setState(now => ({ ...now, phase: action.phase }))
      else if (action.type === "caption") setState(now => ({ ...now, caption: action.reset ? action.text : now.caption + action.text }))
      else if (action.type === "error") setState(now => ({ ...now, error: action.message }))
      else if (action.type === "reply") tell(talkReplies([action]))
      else if (action.type === "send") {
        current.waiting.push(action.callId)
        setState(now => ({ ...now, working: true }))
        latest.current.onSend(action.message).catch(error => {
          current.waiting = current.waiting.filter(id => id !== action.callId)
          setState(now => ({ ...now, working: current.waiting.length > 0 }))
          if (call.current === current) tell(talkReplies([{ callId: action.callId, output: `It was not sent: ${errorMessage(error)}` }]))
        })
      } else {
        stopped.push(...current.waiting.map(callId => ({ callId, output: "Stopped before it finished." })),
          { callId: action.callId, output: "Stopped." })
        current.waiting = []
        setState(now => ({ ...now, working: false }))
        void latest.current.onStop().catch(() => {})
      }
    }
    tell(talkReplies(stopped))
  }

  const start = async () => {
    const { sessionId, timeline } = latest.current
    if (call.current || !sessionId) return
    const peer = new RTCPeerConnection()
    const speaker = new Audio()
    speaker.autoplay = true
    const current: Call = { peer, speaker, events: peer.createDataChannel("oai-events"), waiting: [], heard: latestAnswer(timeline.items)?.id }
    call.current = current
    setState({ ...off, phase: "connecting" })
    try {
      const mic = await navigator.mediaDevices?.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }).catch(() => undefined)
      if (call.current !== current) return mic?.getTracks().forEach(track => track.stop())
      current.mic = mic
      if (mic) for (const track of mic.getAudioTracks()) peer.addTrack(track, mic)
      else peer.addTransceiver("audio", { direction: "recvonly" })
      peer.ontrack = ({ streams: [voice] }) => {
        if (!voice || call.current !== current) return
        speaker.srcObject = voice
        try { follow(current, mic ? [voice, mic] : [voice]) } catch {}
      }
      peer.onconnectionstatechange = () => {
        if (peer.connectionState === "failed" && call.current === current) end("The call dropped. Start Talk again.")
      }
      current.events.onmessage = message => {
        if (call.current !== current) return
        try { hear(current, JSON.parse(String(message.data))) } catch {}
      }
      current.events.onopen = () => {
        if (call.current !== current) return
        setState(now => ({ ...now, phase: "listening", mic: Boolean(mic) }))
        // Enough to answer "where were we?" without asking the agent again.
        const last = latestAnswer(latest.current.timeline.items)
        if (last) tell(talkNote(`The agent's latest answer in this session, for context. Do not read it out unless asked.\n\n${last.text.slice(0, 2000)}`))
        tell([{ type: "response.create", response: { instructions: "Greet the person in three or four words so they know you can hear them." } }])
      }
      await peer.setLocalDescription(await peer.createOffer())
      const { sdp } = await api.talk(sessionId, peer.localDescription?.sdp ?? "")
      if (call.current === current) await peer.setRemoteDescription({ type: "answer", sdp })
    } catch (error) {
      if (call.current === current) end(errorMessage(error))
    }
  }

  const mute = () => setState(now => {
    const muted = !now.muted
    for (const track of call.current?.mic?.getAudioTracks() ?? []) track.enabled = !muted
    return { ...now, muted }
  })

  // Every answer that finishes while the call is up is spoken, whether the request was said or typed.
  const answer = latestAnswer(options.timeline.items)
  React.useEffect(() => {
    const current = call.current
    if (!current || !answer || answer.id === current.heard) return
    current.heard = answer.id
    tell(talkAnswer(answer.text, current.waiting.shift()))
    setState(now => ({ ...now, working: current.waiting.length > 0 }))
  }, [answer?.id])

  React.useEffect(() => {
    if (options.needsApproval) tell(talkNote("The agent is waiting for the person to allow an action. The request is on their screen. Tell them.", true))
  }, [options.needsApproval])

  React.useEffect(() => () => end(), [end, options.sessionId])

  return { ...state, orb, start: () => void start(), end: () => end(), mute }
}

export function TalkBar({ talk }: { talk: Talk }) {
  if (talk.phase === "off") return null
  const word = talk.phase === "connecting" ? "Connecting…" : talk.phase === "speaking" ? "Speaking"
    : talk.working ? "Working" : !talk.mic ? "Microphone off" : talk.muted ? "Muted" : "Listening"
  const hint = talk.error || talk.caption
    || (talk.phase !== "connecting" && !talk.mic ? "Allow the microphone to speak. Answers are still read aloud." : "")
  return (
    <div className="talk-bar" data-phase={talk.phase} role="group" aria-label="Talk to Moyai">
      <span className="talk-orb" ref={talk.orb} aria-hidden="true" />
      <span className="talk-state" role="status">{word}</span>
      {/* The words are already spoken, so a screen reader does not repeat them. */}
      <span className="talk-caption" data-error={talk.error ? "" : undefined} aria-hidden={talk.error ? undefined : true}><span>{hint}</span></span>
      {talk.mic && talk.phase !== "connecting" &&
        <button type="button" aria-label={talk.muted ? "Unmute microphone" : "Mute microphone"} aria-pressed={talk.muted}
          title={talk.muted ? "Unmute microphone" : "Mute microphone"} onClick={talk.mute}>
          {talk.muted ? <MicOff size={16} /> : <Mic size={16} />}
        </button>}
      <button type="button" aria-label="End Talk" title="End Talk" onClick={talk.end}><X size={16} /></button>
    </div>
  )
}
