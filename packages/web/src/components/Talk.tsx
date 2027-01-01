import React from "react"
import { AudioLines, Mic, MicOff, X } from "lucide-react"
import { api } from "../v2-api"
import { errorMessage } from "./ManagementUI"
import type { SessionTimeline } from "./sessionTimeline"
import { finishedTurns, latestAnswer, talkActions, talkAnswer, talkNote, talkReplies, unheardTurns, type TalkPhase } from "./talkEvents"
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
  /** The newest finished turn already handed to the voice. */
  heard?: string
  /** The request said on Home that is starting a session. The call carries over into that session only. */
  starting?: string
  /** Those words, while the call waits to see that the session it moved into opens with them. */
  claim?: string
  /** The model is composing a reply. It refuses a second one until this one is done. */
  replying: boolean
  /** Something arrived mid-reply that still has to be spoken. */
  owed: boolean
}

const speak = { type: "response.create" }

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
  /** The session being spoken with. None on Home, where the first request starts one. */
  sessionId?: string
  timeline: SessionTimeline
  /** This page can be spoken with. A call ends when the person moves to one that cannot. */
  allowed: boolean
  /** The agent is waiting for an approval on screen. */
  needsApproval: boolean
  onSend: (message: string) => Promise<void>
  onStop: () => Promise<void>
}

const approval = talkNote("The agent is waiting for the person to allow an action. The request is on their screen. Tell them.", true)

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

  const tell = (messages: Array<{ type: string }>) => {
    const current = call.current
    if (current?.events.readyState !== "open") return
    for (const message of messages) {
      if (message.type === speak.type) {
        if (current.replying) {
          current.owed = true
          continue
        }
        current.replying = true
      }
      current.events.send(JSON.stringify(message))
    }
  }

  // Hands over every turn that ended since the last one the voice heard, in order. Waits for the channel, so none is lost.
  const report = () => {
    const current = call.current
    if (current?.events.readyState !== "open") return
    for (const turn of unheardTurns(finishedTurns(latest.current.timeline.items), current.heard)) {
      current.heard = turn.id
      const callId = current.waiting.shift()
      // A stop is news only to a request that was waiting on the turn.
      if (!turn.stopped) tell(talkAnswer(turn.text, callId))
      else if (callId) tell(talkReplies([{ callId, output: "Stopped before it finished." }]))
    }
    setState(now => now.working === current.waiting.length > 0 ? now : { ...now, working: current.waiting.length > 0 })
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
    const type = (event as { type?: unknown } | null)?.type
    if (type === "response.created") current.replying = true
    if (type === "response.done") {
      current.replying = false
      if (current.owed) {
        current.owed = false
        tell([speak])
      }
    }
    for (const action of talkActions(event)) {
      if (action.type === "phase") setState(now => ({ ...now, phase: action.phase }))
      // A new reply means the call recovered, so an earlier error from the model no longer covers the words.
      else if (action.type === "caption") setState(now => action.reset ? { ...now, caption: action.text, error: "" } : { ...now, caption: now.caption + action.text })
      else if (action.type === "error") setState(now => ({ ...now, error: action.message }))
      else if (action.type === "reply") tell(talkReplies([action]))
      else if (action.type === "send") {
        current.waiting.push(action.callId)
        if (!latest.current.sessionId) current.starting = action.message
        setState(now => ({ ...now, working: true }))
        latest.current.onSend(action.message).catch(error => {
          if (current.starting === action.message) current.starting = undefined
          current.waiting = current.waiting.filter(id => id !== action.callId)
          setState(now => ({ ...now, working: current.waiting.length > 0 }))
          if (call.current === current) tell(talkReplies([{ callId: action.callId, output: `It was not sent: ${errorMessage(error)}` }]))
        })
      } else {
        // Say it stopped only once the server has accepted the stop.
        latest.current.onStop().then(() => {
          if (call.current !== current) return
          const waiting = current.waiting
          current.waiting = []
          setState(now => ({ ...now, working: false }))
          tell(talkReplies([...waiting.map(callId => ({ callId, output: "Stopped before it finished." })), { callId: action.callId, output: "Stopped." }]))
        }, error => {
          if (call.current === current) tell(talkReplies([{ callId: action.callId, output: `It was not stopped: ${errorMessage(error)}` }]))
        })
      }
    }
  }

  const start = async () => {
    const { sessionId, timeline } = latest.current
    if (call.current) return
    const peer = new RTCPeerConnection()
    const speaker = new Audio()
    speaker.autoplay = true
    const current: Call = { peer, speaker, events: peer.createDataChannel("oai-events"), waiting: [], replying: false, owed: false, heard: finishedTurns(timeline.items).at(-1)?.id }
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
        const last = latestAnswer(timeline.items)
        if (last) tell(talkNote(`The agent's latest answer in this session, for context. Do not read it out unless asked.\n\n${last.text.slice(0, 2000)}`))
        // Whatever happened while the call was connecting comes first. Otherwise a few words show it can hear.
        report()
        if (latest.current.needsApproval) tell(approval)
        if (!current.replying) {
          current.replying = true
          current.events.send(JSON.stringify({ ...speak, response: { instructions: "Greet the person in three or four words so they know you can hear them." } }))
        }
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
  const ended = finishedTurns(options.timeline.items).at(-1)?.id
  React.useEffect(report, [ended])

  React.useEffect(() => {
    if (options.needsApproval) tell(approval)
  }, [options.needsApproval])

  // A call belongs to one session. From Home it carries over only into the session its own first request starts.
  const spokenWith = React.useRef(options.sessionId)
  React.useEffect(() => {
    const current = call.current
    const previous = spokenWith.current
    spokenWith.current = options.sessionId
    if (!current || previous === options.sessionId) return
    // From Home the call may follow into the session its own words started. That is settled below, once the
    // session's first message can be read.
    const said = current.starting
    current.starting = undefined
    if (!previous && said !== undefined) current.claim = said
    else end()
  }, [end, options.sessionId])
  // The session this call started opens with the very words that were said. Its transcript can arrive after the
  // session does, so the call waits for the first message and ends if it belongs to some other session.
  const opening = options.timeline.items.find(item => item.kind === "message" && item.event.kind === "user_message")
  React.useEffect(() => {
    const current = call.current
    if (!current || current.claim === undefined || !opening) return
    const started = opening.kind === "message" && opening.text === current.claim
    current.claim = undefined
    if (!started) end()
  }, [end, options.sessionId, opening])
  React.useEffect(() => {
    if (!options.allowed) end()
  }, [end, options.allowed])
  React.useEffect(() => () => end(), [end])

  return { ...state, on: state.phase !== "off", orb, start: () => void start(), end: () => end(), mute }
}

/** Whether this person's gateway has a voice to talk with and a model to take dictation. */
export function useSpeech(accountId?: string, revision = 0) {
  const [speech, setSpeech] = React.useState<{ talk?: boolean; dictation?: boolean }>({})
  const known = React.useRef(accountId)
  React.useEffect(() => {
    let current = true
    // A failed check keeps what was known, so a call that is up never loses its controls to a network blip.
    const load = () => api.speech().then(found => { if (current) setSpeech(found) }, () => {})
    if (known.current !== accountId) setSpeech({})
    known.current = accountId
    void load()
    // A lookup that failed, or a gateway that gained a model since, is asked again when the person comes back to the tab.
    const retry = () => { if (document.visibilityState === "visible") void load() }
    document.addEventListener("visibilitychange", retry)
    return () => {
      current = false
      document.removeEventListener("visibilitychange", retry)
    }
  }, [accountId, revision])
  return speech
}

/** Said when someone reaches for speech their gateway cannot serve yet, so they know who can fix it and where. */
export function SpeechMissing({ kind, admin, onOpenSettings, onDismiss }: {
  kind: "talk" | "dictation"; admin?: boolean; onOpenSettings?: () => void; onDismiss: () => void
}) {
  const need = kind === "talk" ? "Voice needs a realtime model" : "Dictation needs a speech-to-text model"
  return <p className="composer-hint speech-missing" role="status">
    {need} on your AI gateway. {admin && onOpenSettings ? "Add one there, or name one in settings." : "Ask an admin to add one."}
    {admin && onOpenSettings && <button type="button" onClick={onOpenSettings}>Open settings</button>}
    <button type="button" onClick={onDismiss}>Dismiss</button>
  </p>
}

/** The round button that starts and ends a call, at the top right of Home and of a session. */
export function TalkButton({ talk, onUnavailable }: { talk: Talk; onUnavailable?: () => void }) {
  return (
    <button type="button" className="talk-button" aria-pressed={talk.on} aria-label={talk.on ? "End voice" : "Talk to Moyai"}
      title={talk.on ? "End voice" : "Talk to Moyai"} onClick={talk.on ? talk.end : onUnavailable ?? talk.start}>
      <AudioLines size={16} />
    </button>
  )
}

const words = { connecting: "Connecting…", speaking: "Speaking", working: "Working on it", noMic: "Microphone is off", muted: "Muted", listening: "Listening" }

/**
 * The call itself: a blue orb that moves with whoever is speaking, and the words being said under it.
 * Large on Home, where it is the page. Small above the composer in a session, where the transcript stays in view.
 */
export function TalkStage({ talk, size }: { talk: Talk; size: "large" | "small" }) {
  if (!talk.on) return talk.error ? <p className="talk-failed" role="alert">{talk.error}</p> : null
  const word = talk.phase === "connecting" ? words.connecting : talk.phase === "speaking" ? words.speaking
    : talk.working ? words.working : !talk.mic ? words.noMic : talk.muted ? words.muted : words.listening
  const line = talk.error || talk.caption
    || (talk.phase !== "connecting" && !talk.mic ? "Allow the microphone to speak. Answers are still read aloud." : "")
  return (
    <div className="talk-stage" data-size={size} data-phase={talk.phase} data-working={talk.working || undefined} role="group" aria-label="Talking with Moyai">
      <span className="talk-orb" ref={talk.orb} aria-hidden="true" />
      <span className="talk-state" role="status">{word}</span>
      {/* The words are already spoken, so a screen reader does not repeat them. */}
      <p className="talk-caption" data-error={talk.error ? "" : undefined} aria-hidden={talk.error ? undefined : true}><span>{line}</span></p>
    </div>
  )
}

/** Mute and end, beside the composer while a call is up. */
export function TalkControls({ talk }: { talk: Talk }) {
  return <>
    {talk.mic && talk.phase !== "connecting" &&
      <button type="button" className="talk-mute" aria-label={talk.muted ? "Unmute microphone" : "Mute microphone"} aria-pressed={talk.muted}
        title={talk.muted ? "Unmute microphone" : "Mute microphone"} onClick={talk.mute}>
        {talk.muted ? <MicOff size={16} /> : <Mic size={16} />}
      </button>}
    <button type="button" className="talk-end" aria-label="End voice" title="End voice" onClick={talk.end}><X size={16} /></button>
  </>
}
