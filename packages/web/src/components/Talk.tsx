import React from "react"
import { AudioLines, Mic, MicOff, X } from "lucide-react"
import { api } from "../v2-api"
import { errorMessage } from "./ManagementUI"
import { closeMicrophone, openMicrophone } from "./microphone"
import type { SessionTimeline } from "./sessionTimeline"
import { holdSpeech } from "./talkHold"
import { finishedTurns, latestAnswer, talkActions, talkAnswer, talkNote, talkReplies, unheardTurns, type TalkPhase } from "./talkEvents"
import { talkLive, talkOpening, talkUpdate, type TalkTold } from "./talkEvents"
import "./talk.css"

interface Call {
  peer: RTCPeerConnection
  events: RTCDataChannel
  speaker: HTMLAudioElement
  mic?: MediaStream
  /** Keeps what is said before the line is up, and sends it once it is. */
  hold?: Awaited<ReturnType<typeof holdSpeech>>
  /** The voice, once the model sends it. */
  voice?: MediaStream
  meter?: AudioContext
  frame?: number
  /** Says so when the line is taking unusually long to open. */
  slow?: number
  /** What was said before the line was up has not been answered yet, so news waits. */
  unanswered?: boolean
  /** Stops waiting for that answer, some time after the last of those words was sent. */
  due?: number
  /** Muted before the microphone arrived, so it starts muted. */
  muted: boolean
  /** Gives up the request for a line when the call ends first, so a tap taken back does not open one. */
  asking: AbortController
  /** Tool calls the model is still waiting on. It is not asked to speak until they are answered. */
  open: number
  /** The newest finished turn already handed to the voice. */
  heard?: string
  /** What the voice has been told, in silence, of the turn under way. */
  told: TalkTold
  /** Requests said on Home that were not refused. The call carries over only into a session one of them starts. */
  starting: Array<{ callId: string; message: string }>
  /** Those words, while the call waits to see that the session it moved into opens with them. */
  claim?: string[]
  /** The approval now waiting on screen has been mentioned. */
  asked: boolean
  /** The model is composing a reply. It refuses a second one until this one is done. */
  replying: boolean
  /** Something arrived mid-reply that still has to be spoken. */
  owed: boolean
}

const speak = { type: "response.create" }

interface TalkState {
  /** A call is live from the tap. It is "connecting" only when the line is unusually slow to open. */
  phase: "off" | "connecting" | TalkPhase
  /** The line to the model is up. */
  up: boolean
  /** What is said before the line is up is being kept for it, so it is already listening. */
  kept: boolean
  /** True once the microphone is on the line, false when the browser gave none. The voice still reads answers aloud. */
  mic?: boolean
  muted: boolean
  /** Requests that were said and are still being sent. */
  sending: number
  /** The browser would not play the voice. Said for the rest of the call, since every reply is as silent. */
  silent: boolean
  caption: string
  error: string
}

const off: TalkState = { phase: "off", up: false, kept: false, muted: false, sending: 0, silent: false, caption: "", error: "" }

interface TalkOptions {
  /** The session being spoken with. None on Home, where the first request starts one. */
  sessionId?: string
  timeline: SessionTimeline
  /** This page can be spoken with. A call ends when the person moves to one that cannot. */
  allowed: boolean
  /** The agent is working in this session, or has work queued. */
  busy: boolean
  /** The agent is waiting for an approval on screen. */
  needsApproval: boolean
  /** Resolves once the session shows the request running or queued, so `busy` takes over without a gap. */
  onSend: (message: string) => Promise<void>
  /** Rejects when there was nothing to stop. The server decides, since a run can start before this page hears of it. */
  onStop: () => Promise<void>
}

// A line opens in about a second, and in under three on a slow phone. Past this the wait is not normal, so it is named.
const SLOW = 4000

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
        if (current.replying || current.open) {
          current.owed = true
          continue
        }
        current.replying = true
        // One reply covers all the news that was waiting to be spoken.
        current.owed = false
      }
      current.events.send(JSON.stringify(message))
    }
  }

  // Speaks what was held back, once the model is free to.
  const flush = (current: Call) => {
    if (!current.owed || current.replying || current.open) return
    current.owed = false
    tell([speak])
  }
  // Answers a tool call that took a while. `aloud` has the model say so.
  const answer = (current: Call, callId: string, output: string, aloud = true) => {
    current.open--
    if (call.current !== current) return
    tell(talkReplies([{ callId, output }], aloud))
    flush(current)
  }

  // Hands over every turn that ended since the last one the voice heard, in order. Waits for the channel, so none
  // is lost, and for the call to be known to belong to this session, so none goes to the wrong one.
  const report = () => {
    const current = call.current
    if (current?.events.readyState !== "open" || current.claim !== undefined) return
    for (const turn of unheardTurns(finishedTurns(latest.current.timeline.items), current.heard)) {
      current.heard = turn.id
      // A stop is news like an answer, whether it was asked for by voice or pressed on screen.
      tell(turn.stopped ? talkNote("The agent was stopped before it finished.", true) : talkAnswer(turn.text))
    }
  }
  // Mentions an approval that is waiting, once, and only to a call that belongs to this session.
  const ask = () => {
    const current = call.current
    if (!current) return
    if (!latest.current.needsApproval) current.asked = false
    else if (!current.asked && current.claim === undefined && current.events.readyState === "open") {
      current.asked = true
      tell(approval)
    }
  }
  // What a call needs to hear when it joins a session: what finished meanwhile, and an approval that is waiting.
  const brief = () => {
    report()
    ask()
  }

  // Keeps the voice's picture of the session current without a word said, so it can answer "what are we working
  // on?" itself. A call that joins a session is told where it stands. After that it hears of a turn that starts and,
  // now and then, the step it is on. Returns how long until a step that was held back may be told.
  const inform = (joining = false) => {
    const current = call.current
    const { sessionId, timeline, busy, needsApproval } = latest.current
    if (!sessionId || current?.events.readyState !== "open" || current.claim !== undefined) return
    const live = talkLive(timeline, busy, needsApproval)
    const { told, note, wait } = talkUpdate(current.told, live, Date.now())
    current.told = told
    const text = joining ? talkOpening(live, latestAnswer(timeline.items)?.text) : note
    if (text) tell(talkNote(text))
    return wait
  }

  const end = React.useCallback((error = "") => {
    const current = call.current
    if (!current) return
    call.current = null
    if (current.frame) cancelAnimationFrame(current.frame)
    clearTimeout(current.slow)
    clearTimeout(current.due)
    current.asking.abort()
    try { current.hold?.close() } catch {}
    if (current.mic) closeMicrophone(current.mic)
    current.speaker.srcObject = null
    current.events.close()
    current.peer.close()
    void current.meter?.close().catch(() => {})
    setState({ ...off, error })
  }, [])

  // The orb follows whoever is louder, the person or the voice. It moves without rendering. The person is followed
  // as soon as there is a microphone, before the line is open, so the call answers them from the first moment.
  const follow = (current: Call) => {
    const meter = current.meter
    const streams = [current.voice, current.mic].filter(stream => stream !== undefined)
    if (!meter || !streams.length) return
    // It was made on the click that started the call. Some browsers still hold it until asked.
    void meter.resume().catch(() => {})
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
    if (type === "response.created") {
      current.replying = true
      current.unanswered = false
      clearTimeout(current.due)
    }
    if (type === "response.done") current.replying = false
    const actions = talkActions(event)
    // Counted before any is handled, so a quick answer to one call cannot ask for speech while another is open.
    current.open += actions.filter(action => action.type === "send" || action.type === "stop").length
    for (const action of actions) {
      if (action.type === "phase") setState(now => ({ ...now, phase: action.phase }))
      // A new reply means the call recovered, so an earlier error from the model no longer covers the words.
      else if (action.type === "caption") setState(now => action.reset ? { ...now, caption: action.text, error: "" } : { ...now, caption: now.caption + action.text })
      else if (action.type === "error") setState(now => ({ ...now, error: action.message }))
      else if (action.type === "reply") tell(talkReplies([action]))
      else if (action.type === "send") {
        if (!latest.current.sessionId) current.starting.push({ callId: action.callId, message: action.message })
        setState(now => ({ ...now, sending: now.sending + 1 }))
        const settled = () => { if (call.current === current) setState(now => ({ ...now, sending: Math.max(0, now.sending - 1) })) }
        // The call is answered once the request is on its way. The agent's answer follows on its own, as every
        // finished turn does, so no answer has to be matched to the request that asked for it.
        latest.current.onSend(action.message).then(() => {
          settled()
          answer(current, action.callId, "Sent. The agent's answer will follow.", false)
        }, error => {
          current.starting = current.starting.filter(said => said.callId !== action.callId)
          settled()
          answer(current, action.callId, `It was not sent: ${errorMessage(error)}`)
        })
      // The stopped turn is what gets said, as every turn that ends is, so a stop is never said twice.
      } else latest.current.onStop().then(
        () => answer(current, action.callId, "The stop was sent.", false),
        error => answer(current, action.callId, `It was not stopped: ${errorMessage(error)}`))
    }
    // News that arrived mid-reply is spoken now, after this reply's own tool calls are answered.
    if (type === "response.done") flush(current)
  }

  const start = async () => {
    const { sessionId, timeline } = latest.current
    if (call.current) return
    const peer = new RTCPeerConnection()
    const speaker = new Audio()
    speaker.autoplay = true
    // Made here, on the click, so the browser lets the orb's meter run.
    let meter: AudioContext | undefined
    try { meter = new AudioContext() } catch {}
    const current: Call = { peer, speaker, meter, events: peer.createDataChannel("oai-events"), open: 0, starting: [], asked: false, replying: false, owed: false, muted: false, asking: new AbortController(), heard: finishedTurns(timeline.items).at(-1)?.id, told: { at: 0, notes: 0 } }
    call.current = current
    // The call is live at once. The line opens underneath, and the wait is only named when it runs long.
    setState({ ...off, phase: "listening" })
    current.slow = window.setTimeout(() => {
      if (call.current === current && current.events.readyState !== "open") setState(now => ({ ...now, phase: "connecting" }))
    }, SLOW)
    try {
      // The line is offered with room for the microphone before there is one, so neither the browser's question nor
      // a slow microphone holds up the call. It joins the line when it arrives.
      const line = peer.addTransceiver("audio", { direction: "sendrecv" })
      // One track after another, so the one asked for last is the one the line ends up sending.
      let sent: Promise<unknown> = Promise.resolve()
      const send = (track: MediaStreamTrack) => (sent = sent.catch(() => {}).then(() => line.sender.replaceTrack(track)))
      // The microphone is here but the hold for it is still being made.
      let making = false
      void openMicrophone().catch(() => undefined).then(async mic => {
        if (call.current !== current) return mic && closeMicrophone(mic)
        current.mic = mic
        const [track] = mic?.getAudioTracks() ?? []
        if (!track) return setState(now => ({ ...now, mic: false }))
        track.enabled = !current.muted
        try { follow(current) } catch {}
        // Until the line is up nothing said would reach the model. It is kept, and sent once the line is there.
        making = true
        const hold = meter && current.events.readyState !== "open" ? await holdSpeech(meter, mic!) : undefined
        making = false
        if (call.current !== current) return hold?.close()
        // The line came up meanwhile, so there is nothing to keep.
        if (current.events.readyState === "open") hold?.close()
        else current.hold = hold
        // A hold that is muted sends nothing it has kept either.
        if (hold) hold.track.enabled = !current.muted
        const kept = current.hold
        if (kept) {
          // The microphone's own track takes over once nothing is kept any more: everything was sent, or the hold
          // stopped, which can be before the line is up. The hold is only closed once that track is on the line,
          // since until then the hold's track is what carries the person.
          void kept.live.then(async () => {
            if (call.current !== current || current.hold !== kept) return
            await send(track)
            try { kept.close() } catch {}
            current.hold = undefined
            setState(now => ({ ...now, kept: false }))
          }).catch(() => {
            // A microphone that cannot be put back on the line is let go with its hold, and the call says so.
            if (call.current !== current || current.hold !== kept) return
            current.hold = undefined
            try { kept.close() } catch {}
            for (const track of current.mic?.getTracks() ?? []) track.stop()
            setState(now => ({ ...now, mic: false, kept: false }))
          })
          // A hold whose track cannot join the line is dropped for the microphone's own. If that cannot join either,
          // there is no microphone on the call.
          await send(kept.track).catch(() => {
            current.hold = undefined
            try { kept.close() } catch {}
            return send(track)
          })
        } else await send(track)
        if (call.current !== current) return
        setState(now => ({ ...now, mic: true, kept: Boolean(current.hold) }))
        // Some browsers only play a voice that arrived before the microphone once there is one.
        if (speaker.srcObject) void speaker.play().then(() => {
          if (call.current === current) setState(now => ({ ...now, silent: false }))
        }, () => {})
      }).catch(() => {
        // A microphone that could not join the line is let go, so the browser does not show it as in use.
        if (call.current !== current) return
        for (const track of current.mic?.getTracks() ?? []) track.stop()
        setState(now => ({ ...now, mic: false }))
      })
      peer.ontrack = ({ streams: [voice] }) => {
        if (!voice || call.current !== current) return
        speaker.srcObject = voice
        void speaker.play().catch(() => {
          if (call.current === current) setState(now => ({ ...now, silent: true }))
        })
        current.voice = voice
        try { follow(current) } catch {}
      }
      peer.onconnectionstatechange = () => {
        if (peer.connectionState === "failed" && call.current === current) end("The call dropped. Start Talk again.")
      }
      current.events.onmessage = message => {
        if (call.current !== current) return
        try { hear(current, JSON.parse(String(message.data))) } catch {}
      }
      // The model can hang up without the connection failing.
      current.events.onclose = () => {
        if (call.current === current) end("The call ended. Start Talk again.")
      }
      current.events.onopen = () => {
        if (call.current !== current) return
        clearTimeout(current.slow)
        setState(now => ({ ...now, phase: "listening", up: true }))
        // The call carries on where the session is, so there is no greeting: the orb shows it can hear. Only news
        // is spoken, which is whatever happened while the call was connecting.
        inform(true)
        const hold = current.hold
        const [track] = current.mic?.getAudioTracks() ?? []
        // A line that comes up while the hold is being made gets the microphone at once, not when the hold is ready.
        if (making && track) void send(track).catch(() => {})
        if (!hold) return brief()
        // Someone who spoke before the line was up is answered first, not told news over their own words. So no
        // news is spoken until the hold has said whether they did. A hold that does not say is not waited for.
        current.replying = true
        // It lets go once its track is on the line, so the start of what it kept is not played to nobody.
        // A hold that was closed meanwhile cannot say, and counts as nobody having spoken.
        void sent.catch(() => {}).then(() => Promise.race([hold.release(), new Promise<boolean>(resolve => setTimeout(() => resolve(false), 250))])).catch(() => false).then(spoke => {
          if (call.current !== current) return
          if (spoke) {
            // The news waits for the answer to what they said, as it does for any reply. The wait is counted from
            // the last of their words, which the hold is still sending. If no answer starts, it is said anyway.
            current.unanswered = true
            void hold.live.then(() => {
              if (call.current !== current || !current.unanswered) return
              current.due = window.setTimeout(() => {
                if (call.current !== current || !current.unanswered) return
                current.replying = current.unanswered = false
                flush(current)
              }, 5000)
            })
          } else {
            // News that arrived while the hold was deciding was held back with the rest, and is said now.
            current.replying = false
            flush(current)
          }
          brief()
        })
      }
      await peer.setLocalDescription(await peer.createOffer())
      const { sdp } = await api.talk(sessionId, peer.localDescription?.sdp ?? "", current.asking.signal)
      if (call.current === current) await peer.setRemoteDescription({ type: "answer", sdp })
    } catch (error) {
      if (call.current === current) end(errorMessage(error))
    }
  }

  const mute = () => setState(now => {
    const muted = !now.muted
    if (call.current) call.current.muted = muted
    if (call.current?.hold) call.current.hold.track.enabled = !muted
    for (const track of call.current?.mic?.getAudioTracks() ?? []) track.enabled = !muted
    return { ...now, muted }
  })

  // A call belongs to one session. From Home it carries over only into the session its own first request starts.
  const spokenWith = React.useRef(options.sessionId)
  React.useEffect(() => {
    const current = call.current
    const previous = spokenWith.current
    spokenWith.current = options.sessionId
    if (!current || previous === options.sessionId) return
    // From Home the call may follow into the session its own words started. That is settled below, once the
    // session's first message can be read.
    const said = current.starting.map(request => request.message)
    current.starting = []
    if (!previous && said.length) current.claim = said
    else end()
  }, [end, options.sessionId])
  // The session this call started opens with the very words that were said. Its transcript can arrive after the
  // session does, so the call waits for the first message and ends if it belongs to some other session.
  const opening = options.timeline.items.find(item => item.kind === "message" && item.event.kind === "user_message")
  React.useEffect(() => {
    const current = call.current
    if (!current || current.claim === undefined || !opening) return
    const started = opening.kind === "message" && current.claim.includes(opening.text)
    current.claim = undefined
    if (started) brief()
    else end()
  }, [end, options.sessionId, opening])
  React.useEffect(() => {
    if (!options.allowed) end()
  }, [end, options.allowed])
  // Every answer that finishes while the call is up is spoken, whether the request was said or typed. These run
  // after the effects above, so a call that has just left its session is over before anything is said.
  const ended = finishedTurns(options.timeline.items).at(-1)?.id
  React.useEffect(report, [ended])

  React.useEffect(ask, [options.needsApproval])
  // After the effects above, so nothing about a session reaches a call that is not yet known to belong to it.
  React.useEffect(() => {
    const wait = inform()
    if (wait === undefined) return
    const timer = setTimeout(inform, wait)
    return () => clearTimeout(timer)
  }, [options.sessionId, options.timeline, options.busy, options.needsApproval])
  React.useEffect(() => () => end(), [end])

  const { sending, silent, ...shown } = state
  return {
    ...shown, working: sending > 0 || options.busy, on: state.phase !== "off", orb, start: () => void start(), end: () => end(), mute,
    error: silent ? "Your browser blocked the sound. End the call and start it again." : state.error,
  }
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
    : talk.up && talk.working ? words.working : talk.mic === false ? words.noMic : talk.muted ? words.muted : talk.mic && (talk.up || talk.kept) ? words.listening : "\u00a0"
  const line = talk.error || talk.caption
    || (talk.phase !== "connecting" && talk.mic === false ? "Allow the microphone to speak. Answers are still read aloud." : "")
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
    {talk.mic &&
      <button type="button" className="talk-mute" aria-label={talk.muted ? "Unmute microphone" : "Mute microphone"} aria-pressed={talk.muted}
        title={talk.muted ? "Unmute microphone" : "Mute microphone"} onClick={talk.mute}>
        {talk.muted ? <MicOff size={16} /> : <Mic size={16} />}
      </button>}
    <button type="button" className="talk-end" aria-label="End voice" title="End voice" onClick={talk.end}><X size={16} /></button>
  </>
}
