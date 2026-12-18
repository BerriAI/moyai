import React from "react"
import { Keyboard } from "lucide-react"
import type RFB from "@novnc/novnc"
import { Button } from "@/components/ui/button"

interface Props {
  sessionId: string
  epoch: number
  clientId: string
  control: boolean
  subscription?: "claude" | "codex"
  onControlChange: (connected: boolean) => void
  onRelease: () => void
  onPaste: (text: string) => void
}

// Never silently reclaim control after a disconnect. The new connection must
// finish a fresh handshake in view-only mode before the next takeover.
export function DesktopStream({ sessionId, epoch, clientId, control, subscription, onControlChange, onRelease, onPaste }: Props) {
  const host = React.useRef<HTMLDivElement>(null)
  const keyboard = React.useRef<HTMLTextAreaElement>(null)
  const remote = React.useRef<RFB | null>(null)
  const [attempt, retry] = React.useReducer(n => n + 1, 0)
  const [status, setStatus] = React.useState<"connecting" | "live" | "offline">("connecting")

  React.useEffect(() => {
    const container = host.current!
    let active = true
    let rfb: RFB | undefined
    const lost = () => {
      if (!active) return
      setStatus("offline")
      remote.current = null
      if (control) onControlChange(false)
    }
    const connect = async () => {
      setStatus("connecting")
      const { default: Client } = await import("@novnc/novnc")
      if (!active) return
      const url = new URL(`/api/sessions/${sessionId}/computer/stream`, window.location.href)
      url.protocol = location.protocol === "https:" ? "wss:" : "ws:"
      url.search = new URLSearchParams({ epoch: String(epoch), mode: control ? subscription ?? "control" : "view", clientId }).toString()
      rfb = new Client(container, url.href)
      rfb.scaleViewport = true
      rfb.viewOnly = !control
      rfb.background = "transparent"
      rfb.addEventListener("connect", () => {
        if (!active) return
        setStatus("live")
        if (control && rfb) {
          remote.current = rfb
          onControlChange(true)
          rfb.focus({ preventScroll: true })
        }
      })
      rfb.addEventListener("disconnect", lost)
    }
    void connect().catch(lost)
    return () => {
      active = false
      remote.current = null
      rfb?.disconnect()
      container.replaceChildren()
    }
  }, [sessionId, epoch, clientId, control, subscription, attempt, onControlChange])

  const key = (event: React.KeyboardEvent, down: boolean) => {
    const rfb = remote.current
    if (!rfb) return
    if (down && event.ctrlKey && event.shiftKey && event.key === "Escape") {
      event.preventDefault()
      event.stopPropagation()
      onRelease()
    } else if (event.key === "Meta") {
      // The guest runs Linux. Translate the Mac Command key to Control.
      event.preventDefault()
      event.stopPropagation()
      rfb.sendKey(0xffe3, "ControlLeft", down)
    } else if ((event.ctrlKey || event.metaKey) && event.code === "KeyV") {
      event.stopPropagation()
      if (down) keyboard.current?.focus({ preventScroll: true })
      else rfb.focus({ preventScroll: true })
    }
  }

  const paste = (text: string) => {
    const rfb = remote.current
    if (!rfb || !text) return
    rfb.sendKey(0xffe3, "ControlLeft", false)
    onPaste(text)
    rfb.focus({ preventScroll: true })
  }

  return (
    <div className={`desktop-stage${control ? " controlled" : ""}`}
      onKeyDownCapture={e => key(e, true)} onKeyUpCapture={e => key(e, false)}
      onBlurCapture={() => remote.current?.sendKey(0xffe3, "ControlLeft", false)}
      onPasteCapture={event => {
        if (!remote.current) return
        event.preventDefault()
        paste(event.clipboardData.getData("text/plain"))
      }}>
      <div className="desktop-stream" ref={host} aria-label="Live desktop" />
      {control && status === "live" && <>
        <textarea ref={keyboard} className="desktop-keyboard" aria-label="Desktop keyboard" tabIndex={-1}
          autoComplete="off" autoCapitalize="off" spellCheck={false}
          onInput={event => {
            const input = event.currentTarget
            for (const ch of input.value) {
              const point = ch.codePointAt(0)!
              remote.current?.sendKey(point < 256 ? point : 0x1000000 + point, null)
            }
            input.value = ""
          }}
          onKeyDown={e => {
            if (e.key === "Backspace" || e.key === "Enter") {
              e.preventDefault()
              remote.current?.sendKey(e.key === "Enter" ? 0xff0d : 0xff08, e.code)
            }
          }} />
        <Button className="computer-keyboard-toggle" size="icon" variant="secondary" aria-label="Show keyboard"
          onClick={() => keyboard.current?.focus({ preventScroll: true })}><Keyboard /></Button>
      </>}
      {status !== "live" && (
        <div className="desktop-empty" role="status">
          {status === "connecting" ? "Connecting…" :
            <><p>Desktop disconnected.</p><Button variant="outline" onClick={retry}>Reconnect</Button></>}
        </div>
      )}
    </div>
  )
}
