import React from "react"
import { Camera, Circle, Download, Film, Image, KeyRound, Maximize, Minimize, Monitor, MousePointer2, PanelRight, Square, X } from "lucide-react"
import type { ComputerMedia, Session } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { mediaName, mediaUrl } from "./computerMedia"
import { DesktopStream } from "./DesktopStream"
import type { useComputer } from "./useComputer"
import "./computer.css"

type Computer = ReturnType<typeof useComputer>

type ComputerPanelProps = { computer: Computer; session: Session }

export function ComputerPanel(props: ComputerPanelProps) {
  return props.computer.state?.local ? <LocalComputerPanel {...props} /> : <RemoteComputerPanel {...props} />
}

function LocalComputerPanel({ computer, session }: ComputerPanelProps) {
  const { state, show, expanded, setExpanded, busy, error, sync } = computer
  const local = state!.local!
  const ready = local.permissions === "granted"
  const status = ready ? "Computer access is ready." : local.permissions === "required"
    ? "Computer access needs permission." : "Computer access hasn’t been checked yet."

  return (
    <aside className="computer-panel" aria-label="Computer">
      <div className="computer-toolbar">
        <span>This Mac</span>
        <Button size="icon" variant="ghost" title={expanded ? "Show chat" : "Expand computer"}
          aria-label={expanded ? "Show chat" : "Expand computer"} className="computer-expand"
          onClick={() => setExpanded(!expanded)}><PanelRight /></Button>
        <Button size="icon" variant="ghost" aria-label="Close computer" title="Close computer" onClick={() => show(false)}><X /></Button>
      </div>
      <section className="computer-request" aria-label="Local computer access">
        <p>Moyai uses the apps running on this Mac, including your current browser. Its clicks and typing happen on your screen.</p>
        <p role="status">{busy ? "Updating computer access…" : status}</p>
        {local.message && <p className="muted">{local.message}</p>}
        {!ready && <p className="muted">Open setup to allow Accessibility and Screen Recording in macOS, then check access.</p>}
        <div>
          {!ready && <Button size="sm" disabled={busy} onClick={() => void sync({ action: "permissions" })}>Set up computer access</Button>}
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void sync({ action: "open" })}>Check access</Button>
        </div>
      </section>
      {error && <p className="computer-error" role="alert">{error}</p>}
      {!!state?.media.length && <Captures media={state.media} sessionId={session.id} />}
    </aside>
  )
}

function RemoteComputerPanel({ computer, session }: ComputerPanelProps) {
  const { state, show, expanded, setExpanded, busy, error, sync } = computer
  const [clientId] = React.useState(() => crypto.randomUUID())
  const [mode, setMode] = React.useState<"view" | "connecting" | "control">("view")
  const control = mode !== "view"
  const [subscription, setSubscription] = React.useState<"claude" | "codex">()
  // Most people never sign in with a personal plan. Keep the offer closed until asked for.
  const [offer, setOffer] = React.useState(false)
  const [launchFailed, setLaunchFailed] = React.useState(false)
  const [ending, setEnding] = React.useState(false)
  const release = React.useRef<{ disconnected: boolean } | null>(null)
  const connecting = mode === "connecting"
  const [fullscreen, setFullscreen] = React.useState(false)
  const panel = React.useRef<HTMLElement>(null)
  const request = state?.request
  const message = error || state?.recordingError
  const taken = state?.controlled && !control
  const paused = !!(control || taken || request)
  const offerable = !!state?.running && !paused

  React.useEffect(() => {
    const update = () => setFullscreen(document.fullscreenElement === panel.current)
    document.addEventListener("fullscreenchange", update)
    return () => document.removeEventListener("fullscreenchange", update)
  }, [])

  // A hidden panel drops its stream. Never start a new subscription session
  // or retake control when the panel is shown again.
  React.useEffect(() => () => {
    setSubscription(undefined)
    setMode("view")
  }, [])

  const connection = React.useCallback((connected: boolean) => {
    // Keep the current mode until the release response refreshes state.controlled.
    if (!connected && release.current) {
      release.current.disconnected = true
      return
    }
    setMode(connected ? "control" : "view")
    if (!connected) {
      setLaunchFailed(!!subscription)
      setSubscription(undefined)
      void sync()
    }
  }, [sync, subscription])

  const start = (provider?: "claude" | "codex") => {
    setLaunchFailed(false)
    setSubscription(provider)
    setMode("connecting")
  }

  const finish = async (action: "release" | "confirm" | "cancel") => {
    if (release.current) return
    const pending = { disconnected: false }
    release.current = pending
    // A late release must never end a session started after it. Wait for it first.
    setEnding(true)
    const done = action === "release"
      ? await sync({ action, clientId })
      : request && await sync({ action, clientId, requestId: request.id })
    release.current = null
    setEnding(false)
    if (done || pending.disconnected) {
      setSubscription(undefined)
      setMode("view")
      if (!done) void sync()
    }
  }

  return (
    <aside className="computer-panel" ref={panel} aria-label="Computer">
      <div className="computer-toolbar">
        <span role="status">{taken ? "In use in another tab" : connecting ? "Connecting…" : control ? "You have control" : "View only"}</span>
        <Button size="sm" variant={control ? "outline" : "default"} title={control ? "Release control (Ctrl+Shift+Esc)" : undefined} disabled={busy || ending || taken || connecting || !state?.running}
          onClick={() => control ? void finish("release") : start()}>
          <MousePointer2 /> {subscription ? "End session" : control ? "Release control" : "Take control"}
        </Button>
        {state?.subscriptions && <Button size="icon" variant="ghost" title="Use your subscription" aria-label="Use your subscription"
          aria-pressed={offer && offerable} disabled={!offerable} onClick={() => setOffer(!offer)}><KeyRound /></Button>}
        {!fullscreen && <Button size="icon" variant="ghost" title={expanded ? "Show chat" : "Expand computer"}
          aria-label={expanded ? "Show chat" : "Expand computer"} className="computer-expand"
          onClick={() => setExpanded(!expanded)}><PanelRight /></Button>}
        {document.fullscreenEnabled && (
          <Button size="icon" variant="ghost" aria-label={fullscreen ? "Exit full screen" : "Full screen"}
            title={fullscreen ? "Exit full screen" : "Full screen"}
            onClick={() => void (fullscreen ? document.exitFullscreen() : panel.current?.requestFullscreen())?.catch(() => setExpanded(true))}>
            {fullscreen ? <Minimize /> : <Maximize />}
          </Button>
        )}
        <Button size="icon" variant="ghost" aria-label="Close computer" title="Close computer" onClick={() => show(false)}><X /></Button>
      </div>

      {state?.subscriptions && offer && offerable && (
        <section className="computer-request" aria-label="Personal subscriptions">
          <strong>Use your subscription</strong>
          <p>Sign in inside the CLI to work in this sandbox. Only use trusted workspaces. Disconnecting closes the CLI and clears its profile. Chat still uses the gateway.</p>
          <div>
            {(["claude", "codex"] as const).map(provider => (
              <Button key={provider} size="sm" variant="outline" disabled={busy || ending} onClick={() => start(provider)}>
                {provider === "claude" ? "Claude via Claude Code" : "ChatGPT via Codex"}
              </Button>
            ))}
          </div>
          {launchFailed && <p role="alert">Subscription session disconnected. Start a new session to sign in again.</p>}
        </section>
      )}
      {request && !taken && !subscription && (
        <section className="computer-request" aria-label="Handoff request">
          <strong>{request.signIn ? "Sign in to continue" : "Your help is needed"}</strong>
          <p>{request.reason}</p>
          <p className="muted">Capture is paused. {request.signIn
            ? "Close any private sign-in prompts before confirming or cancelling."
            : "The harness will wait until you confirm or cancel."}</p>
          <div>
            <Button disabled={busy || connecting} onClick={() => void finish("confirm")}>{request.signIn ? "I’m signed in" : "Done, continue"}</Button>
            <Button disabled={busy || connecting} variant="ghost" onClick={() => void finish("cancel")}>Cancel request</Button>
          </div>
        </section>
      )}
      {message && <p className="computer-error" role="alert">{message}</p>}

      {taken || !state?.running ? (
        <div className="desktop-stage">
          <div className="desktop-empty">
            <Monitor size={26} />
            {taken ? <p>Viewing will resume when the other tab releases control.</p> :
              busy ? <p>Starting the computer…</p> : <Button onClick={() => void sync({ action: "open" })}>Open desktop</Button>}
          </div>
        </div>
      ) : (
        <DesktopStream sessionId={session.id} epoch={session.writerEpoch} clientId={clientId} control={control} subscription={subscription}
          onControlChange={connection} onRelease={() => void finish("release")}
          onPaste={text => void sync({ action: "paste", clientId, text })} />
      )}

      <div className="computer-toolbar">
        {paused ? <span>{state?.recording ? "Recording paused" : "Capture paused"}</span> : (
          <>
            <Button variant="ghost" size="sm" disabled={busy || !state?.running}
              onClick={() => void sync({ action: "screenshot" })}><Camera /> Screenshot</Button>
            <Button variant="ghost" size="sm" disabled={busy || !state?.running}
              onClick={() => void sync({ action: state?.recording ? "stop" : "record" })}>
              {state?.recording ? <><Square className="capture-dot" /> Stop recording</> : <><Circle /> Record</>}
            </Button>
          </>
        )}
      </div>
      {!!state?.media.length && <Captures media={state.media} sessionId={session.id} />}
    </aside>
  )
}

function Captures({ media, sessionId }: { media: ComputerMedia[]; sessionId: string }) {
  const dialog = React.useRef<HTMLDialogElement>(null)
  const [selected, setSelected] = React.useState<ComputerMedia>()
  const url = selected && mediaUrl(sessionId, selected)
  const video = selected?.kind === "recording"
  return (
    <div className="computer-captures">
      <span className="muted">Download before pausing this session.</span>
      <div>
        {media.slice().reverse().map(item => (
          <Button key={item.id} variant="outline" size="sm" onClick={() => {
            setSelected(item)
            dialog.current?.showModal()
          }}>
            {item.kind === "recording" ? <Film /> : <Image />}
            {item.kind === "recording" ? "Recording" : "Screenshot"} at {new Date(item.createdAt).toLocaleTimeString()}
          </Button>
        ))}
      </div>
      <dialog ref={dialog} aria-label="Saved capture" onClose={() => setSelected(undefined)}>
        {selected && <>
          <div className="computer-toolbar">
            <span>{video ? "Recording" : "Screenshot"}</span>
            <Button variant="outline" asChild><a href={url} download={"moyai-" + mediaName(selected)}><Download /> Download</a></Button>
            <Button variant="ghost" size="icon" aria-label="Close preview" onClick={() => dialog.current?.close()}><X /></Button>
          </div>
          {video ? <video controls autoPlay muted playsInline src={url} /> : <img alt="Desktop screenshot" src={url} />}
        </>}
      </dialog>
    </div>
  )
}
