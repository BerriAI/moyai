import React from "react"
import { AudioLines, Mic, MicOff, X } from "lucide-react"
import { api } from "../v2-api"
import { errorMessage } from "./ManagementUI"
import { closeMicrophone, openMicrophone } from "./microphone"
import type { SessionTimeline } from "./sessionTimeline"
import { holdSpeech } from "./talkHold"
import type { TalkTurn } from "@moyai/shared"
import { finishedTurns, latestAnswer, talkActions, talkAnswer, talkNote, talkReplies, talkBatches, talkSaid, talkSent, talkSettled, talkUnheard, unheardTurns, type Said, type TalkPhase } from "./talkEvents"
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
  /** The session this call is known to belong to, which keeps what is said. None on Home until a request starts one. */
  session?: string
  /** What is being said, until it is ready to keep. None of it is shown while the call is up. */
  said: Said[]
  /** Turns ready to keep, oldest first, waiting for a session to keep them in. */
  ready: TalkTurn[]
  /** The person has spoken. A call they never spoke in, such as one that only greeted them, leaves nothing behind. */
  spoke: boolean
  /** The last thing being saved. Turns are saved one after another, so they stay in the order they were said. */
  saving: Promise<unknown>
  /** The last request and what followed from it. Requests go one after another, each after what was said before it is saved. */
  requests: Promise<unknown>
  /** Requests on their way to the agent or waiting their turn. On Home one of them starts the session that keeps the call. */
  flying: number
  /** One of them is being sent right now. Nothing is saved meanwhile, so what was said around it keeps its order. */
  sending?: boolean
  /** Turns handed to a save that has not been confirmed yet. */
  unsaved: TalkTurn[]
  /** Something that was said could not be saved. Said once the call is over. */
  lost?: boolean
  /** The line is closed, so nothing more will be heard. A call can be ended and still wait for its last words. */
  over?: boolean
}

const LOST = "What was said in this call could not be saved."

// How long a call that was ended waits, unheard, for the person's last words to be written down.
const LAST_WORDS = 2500
// How many open a new session. A call on Home that ran longer than this before asking for work keeps its newest.
const OPENING = 100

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
  error: string
}

const off: TalkState = { phase: "off", up: false, kept: false, muted: false, sending: 0, silent: false, error: "" }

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
  /**
   * Resolves once the session shows the request running or queued, so `busy` takes over without a gap.
   * `said` is what the call said on Home before this request, for the session it starts to open with. It resolves
   * with the session the request went to, or with nothing when no message was written, as for a command.
   */
  onSend: (message: string, said: TalkTurn[]) => Promise<string | undefined>
  /** Keeps a call that ended on Home without starting a session, as a session of its own. Resolves with that session. */
  onKeep: (said: TalkTurn[]) => Promise<string | undefined>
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
 * Nothing said is written on screen during the call. It is kept in the session, to be read once the call is over.
 */
export function useTalk(options: TalkOptions) {
  const [state, setState] = React.useState(off)
  const call = React.useRef<Call | null>(null)
  const orb = React.useRef<HTMLSpanElement>(null)
  const latest = React.useRef(options)
  latest.current = options
  // Hangs up a call that was ended and is still waiting for the person's last words to be written down.
  const leaving = React.useRef<((now: boolean) => void) | null>(null)
  // The turns of the call that is up. They are kept as they are said, and read back only once it is over.
  const said = React.useRef(new Set<string>())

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

  // Said when what a call said could not be kept, once the call is over.
  const lost = (current: Call) => {
    current.lost = true
    if (call.current !== current) setState(now => now.phase === "off" && !now.error ? { ...now, error: LOST } : now)
  }
  const later = () => new Promise(resolve => setTimeout(resolve, 1500))
  // Saves turns to a session, after whatever is already being saved, so they stay in the order they were said.
  // A closing page cannot wait its turn, so `now` sends them at once.
  const save = (current: Call, sessionId: string, turns: TalkTurn[], now = false) => {
    // A closing page cuts off a save that is on its way, so it sends those turns again with the rest. Only its
    // requests outlive the page, and they may carry 64 KiB between them, so the first is the one sure to leave.
    if (now) {
      for (const [at, batch] of talkBatches([...current.unsaved.splice(0), ...turns]).entries()) void api.talkTurns(sessionId, batch, at === 0).catch(() => {})
      return
    }
    for (const batch of talkBatches(turns)) {
      current.unsaved.push(...batch)
      const saved = () => { current.unsaved = current.unsaved.filter(turn => !batch.includes(turn)) }
      // A turn is told apart by its id, so one that is sent again after a failure is still kept once.
      current.saving = current.saving.then(() => api.talkTurns(sessionId, batch))
        .catch(() => later().then(() => api.talkTurns(sessionId, batch))).then(saved, () => lost(current))
    }
  }
  // Turns that are ready to keep, and are not shown while the call is up.
  const take = (current: Call, turns: TalkTurn[]) => {
    current.ready.push(...turns)
    for (const turn of turns) said.current.add(turn.id)
    current.spoke ||= turns.some(turn => turn.role === "user")
  }
  // Gives the session the turns that are ready, in order. On Home they wait for the session a request starts. Once
  // the call is over everything left is kept, in a session of its own if the call never started one.
  const keep = (current: Call, now = false) => {
    const over = Boolean(current.over)
    const { turns, rest } = talkSettled(current.said, over)
    current.said = rest
    take(current, turns)
    if (!current.spoke || !current.ready.length) return
    // While a request is on its way nothing is saved, so what was said around it keeps its order. On Home the
    // request may be starting the session, and its answer decides where these go. A closing page cannot wait.
    if (current.sending && !(now && current.session)) return
    if (current.session) return save(current, current.session, current.ready.splice(0), now)
    if (!over || current.flying) return
    const ready = current.ready.splice(0)
    // Tried once: a second try could open a second session for the same call.
    void latest.current.onKeep(ready.slice(0, OPENING)).then(started => { if (started) save(current, started, ready.slice(OPENING)) }, () => lost(current))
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

  // `closing` is a page or component that is going away, which cannot wait for anything.
  const end = React.useCallback((error = "", closing = false) => {
    const current = call.current
    // A call that was ended and is waiting for its last words is not made to wait by a page that is going away.
    if (!current) return closing ? leaving.current?.(true) : undefined
    call.current = null
    if (current.frame) cancelAnimationFrame(current.frame)
    clearTimeout(current.slow)
    clearTimeout(current.due)
    current.asking.abort()
    try { current.hold?.close() } catch {}
    // The microphone comes off the line before it is given back, since the line can stay open a moment for the
    // person's last words and the same microphone may be handed to the next call or to dictation meanwhile.
    if (current.mic) {
      // A line that is already closed has nothing to take it off.
      try { for (const sender of current.peer.getSenders()) void sender.replaceTrack(null).catch(() => {}) } catch {}
      closeMicrophone(current.mic)
    }
    current.speaker.srcObject = null
    void current.meter?.close().catch(() => {})
    let timer: ReturnType<typeof setTimeout> | undefined
    let hungUp = false
    const hangUp = (now: boolean) => {
      if (leaving.current === hangUp) leaving.current = null
      if (hungUp) return
      hungUp = current.over = true
      clearTimeout(timer)
      current.events.onmessage = current.events.onclose = null
      current.events.close()
      current.peer.close()
      keep(current, now)
    }
    // The person's last words are written down a moment after they are said. The line stays open for them, with
    // the microphone and the sound off, so a call ended straight after speaking still keeps what was said.
    if (closing || current.events.readyState !== "open" || !talkUnheard(current.said)) hangUp(closing)
    else {
      leaving.current = hangUp
      timer = setTimeout(() => hangUp(false), LAST_WORDS)
      current.events.onclose = () => hangUp(false)
      current.events.onmessage = message => {
        try {
          const event: unknown = JSON.parse(String(message.data))
          // Only the person's words are followed. What the voice goes on to say is not heard, so it is not kept.
          if (/^(input_audio_buffer|conversation\.item\.input_audio_transcription)\./.test(String((event as { type?: unknown } | null)?.type))) current.said = talkSaid(current.said, event)
        } catch {}
        if (!talkUnheard(current.said)) hangUp(false)
      }
    }
    setState({ ...off, error: error || (current.lost ? LOST : "") })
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
    // What was said is followed first, so a request finds everything said before it ready to be kept ahead of it.
    current.said = talkSaid(current.said, event)
    keep(current)
    for (const action of actions) {
      if (action.type === "phase") setState(now => ({ ...now, phase: action.phase }))
      else if (action.type === "error") setState(now => ({ ...now, error: action.message }))
      else if (action.type === "reply") tell(talkReplies([action]))
      else if (action.type === "send") {
        if (!latest.current.sessionId) current.starting.push({ callId: action.callId, message: action.message })
        current.spoke = true
        // What was said before the request is kept ahead of it, ready or not. Words that are still being written
        // down keep their place in the call and follow when they arrive.
        const asked = current.said.findIndex(turn => turn.sent === action.callId)
        if (asked > 0) {
          const earlier = current.said.slice(0, asked)
          const unheard = (turn: Said) => turn.role === "user" && turn.open
          const { turns, rest } = talkSettled(earlier.filter(turn => !unheard(turn)), true)
          take(current, turns)
          // An earlier request that is still being sent stays too, with what was said after it.
          current.said = [...earlier.filter(turn => unheard(turn) || rest.includes(turn)), ...current.said.slice(asked)]
        }
        // What was said on Home before this request opens the session it starts, ahead of the request itself.
        const home = !current.session && !latest.current.sessionId
        const waiting = home ? current.ready.splice(0) : []
        const before = waiting.slice(-OPENING)
        // More than a new session can open with. The oldest are saved once the session exists, or kept if none does.
        const older = waiting.slice(0, -OPENING)
        if (!home) keep(current)
        current.flying++
        setState(now => ({ ...now, sending: now.sending + 1 }))
        // Whatever happened to the request, the turns that waited on it can now be kept, even after the call.
        const settled = (sent: boolean) => {
          current.flying--
          current.sending = false
          current.said = talkSent(current.said, action.callId, sent)
          if (call.current === current) setState(now => ({ ...now, sending: Math.max(0, now.sending - 1) }))
        }
        // The call is answered once the request is on its way. The agent's answer follows on its own, as every
        // finished turn does, so no answer has to be matched to the request that asked for it.
        // It goes to the session the person was in when they asked, whatever page is open once it is its turn.
        const { onSend } = latest.current
        const sent = current.requests.then(() => current.saving).then(() => {
          current.sending = true
          if (!home || !current.session) return onSend(action.message, before)
          // An earlier request of this call has started its session since, so this one belongs there, not in a
          // second new session. What was to open a session is kept the usual way.
          current.ready.unshift(...older.splice(0), ...before.splice(0))
          if (latest.current.sessionId !== current.session) throw new Error("The session this call started is not open.")
          return latest.current.onSend(action.message, [])
        })
        current.requests = sent.then(started => {
          // No message was written, as when the words were a command, so the words are still what was said.
          settled(Boolean(started))
          // The session the request went to keeps the call from here, whether or not the call is still up.
          if (started) current.session ??= started
          else current.ready.unshift(...older.splice(0), ...before)
          if (started) save(current, started, older)
          answer(current, action.callId, "Sent. The agent's answer will follow.", false)
          keep(current)
        }, error => {
          current.starting = current.starting.filter(said => said.callId !== action.callId)
          current.ready.unshift(...older, ...before)
          settled(false)
          answer(current, action.callId, `It was not sent: ${errorMessage(error)}`)
          keep(current)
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
    // A call that was just ended and is still waiting for its last words is closed first, so its turns are kept
    // as its own and are not mistaken for this call's.
    leaving.current?.(false)
    const peer = new RTCPeerConnection()
    const speaker = new Audio()
    speaker.autoplay = true
    // Made here, on the click, so the browser lets the orb's meter run.
    let meter: AudioContext | undefined
    try { meter = new AudioContext() } catch {}
    const current: Call = { peer, speaker, meter, events: peer.createDataChannel("oai-events"), open: 0, starting: [], asked: false, replying: false, owed: false, muted: false, asking: new AbortController(), heard: finishedTurns(timeline.items).at(-1)?.id,
      session: sessionId, said: [], ready: [], spoke: false, saving: Promise.resolve(), requests: Promise.resolve(), flying: 0, unsaved: [], told: { at: 0, notes: 0 } }
    call.current = current
    said.current = new Set()
    // The call is live at once. The line opens underneath, and the wait is only named when it runs long.
    setState({ ...off, phase: "listening" })
    current.slow = window.setTimeout(() => {
      if (call.current === current && current.events.readyState !== "open") setState(now => ({ ...now, phase: "connecting" }))
    }, SLOW)
    try {
      // The line is offered with room for the microphone before there is one, so neither the browser's question nor
      // a slow microphone holds up the call. It joins the line when it arrives.
      const line = peer.addTransceiver("audio", { direction: "sendrecv" })
      // One track after another, so the one asked for last is the one the line ends up sending. A call that has
      // ended took the microphone off its line, and nothing waiting here puts it back.
      let sent: Promise<unknown> = Promise.resolve()
      const send = (track: MediaStreamTrack) => (sent = sent.catch(() => {}).then(() => call.current === current ? line.sender.replaceTrack(track) : undefined))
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
        // Nothing is kept for someone who is muted.
        const hold = meter && !current.muted && current.events.readyState !== "open" ? await holdSpeech(meter, mic!) : undefined
        making = false
        if (call.current !== current) return hold?.close()
        // The line came up meanwhile, or they muted, so there is nothing to keep.
        if (current.events.readyState === "open" || current.muted) hold?.close()
        else current.hold = hold
        const kept = current.hold
        if (kept) {
          // The microphone's own track takes over once nothing is kept any more: everything was sent, or the hold
          // stopped, which can be before the line is up. The hold is only closed once that track is on the line,
          // since until then the hold's track is what carries the person.
          void kept.live.then(async () => {
            if (call.current !== current || current.hold !== kept) return
            await send(track)
            // The call may have ended while the track was changing, and another begun.
            if (call.current !== current || current.hold !== kept) return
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
    // Muting lets go of what was being kept, so it is not sent later when they unmute. Closing the hold hands the
    // line back to the microphone's own track, which is now off.
    if (muted) try { call.current?.hold?.close() } catch {}
    // Words that were dropped that way get no answer, so news stops waiting for one.
    const current = call.current
    if (muted && current?.unanswered) {
      clearTimeout(current.due)
      current.replying = current.unanswered = false
      flush(current)
    }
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
    if (!started) return end()
    // The session is this call's own, so it keeps what is said from here on.
    current.session ??= options.sessionId
    keep(current)
    brief()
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
  React.useEffect(() => () => end("", true), [end])
  // A closing page ends the call, so what was said is sent off before it goes.
  React.useEffect(() => {
    const close = () => end("", true)
    window.addEventListener("pagehide", close)
    return () => window.removeEventListener("pagehide", close)
  }, [end])

  const { sending, silent, ...shown } = state
  return {
    ...shown, working: sending > 0 || options.busy, on: state.phase !== "off", orb, said: said.current, start: () => void start(), end: () => end(), mute,
    error: silent ? "Your browser blocked the sound. End the call and start it again." : state.error,
  }
}

/** The round button that starts and ends a call, at the top right of Home and of a session. */
/** Starts a call, or ends the one that is up. `filled` is the round button in the composer, where Send sits on a phone. */
export function TalkButton({ talk, onUnavailable, filled }: { talk: Talk; onUnavailable?: () => void; filled?: boolean }) {
  return (
    <button type="button" className={filled ? "composer-send composer-talk" : "talk-button"} aria-pressed={talk.on} aria-label={talk.on ? "End voice" : "Talk to Moyai"}
      title={talk.on ? "End voice" : "Talk to Moyai"} onClick={talk.on ? talk.end : onUnavailable ?? talk.start}>
      <AudioLines size={filled ? 18 : 16} />
    </button>
  )
}

const words = { connecting: "Connecting…", speaking: "Speaking", working: "Working on it", noMic: "Microphone is off", muted: "Muted", listening: "Listening" }

/**
 * The call itself: a blue orb that moves with whoever is speaking, and a word for what it is doing.
 * What is said is not written out while the call is up. It is in the session's transcript once the call is over.
 * Large on Home, where it is the page. Small above the composer in a session, where the transcript stays in view.
 */
export function TalkStage({ talk, size }: { talk: Talk; size: "large" | "small" }) {
  if (!talk.on) return talk.error ? <p className="talk-failed" role="alert">{talk.error}</p> : null
  // A slow line is not named while what is said is being kept for it: the call is already listening.
  const word = talk.phase === "connecting" && !(talk.mic && talk.kept) ? words.connecting : talk.phase === "speaking" ? words.speaking
    : talk.up && talk.working ? words.working : talk.mic === false ? words.noMic : talk.muted ? words.muted : talk.mic && (talk.up || talk.kept) ? words.listening : "\u00a0"
  const line = talk.error
    || (talk.phase !== "connecting" && talk.mic === false ? "Allow the microphone to speak. Answers are still read aloud." : "")
  return (
    <div className="talk-stage" data-size={size} data-phase={talk.phase} data-working={talk.working || undefined} role="group" aria-label="Talking with Moyai">
      <span className="talk-orb" ref={talk.orb} aria-hidden="true" />
      <span className="talk-state" role="status">{word}</span>
      {/* Only what the person has to act on: an error, or the microphone being off. Never what is being said. */}
      {/* On Home the line keeps its room, so the orb does not move when there is something to say. In a session
          the transcript is in view, and an empty line gives its room back. */}
      {(line || size === "large") && <p className="talk-caption" data-error={talk.error ? "" : undefined}>{line}</p>}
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
