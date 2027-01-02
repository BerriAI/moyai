import React from "react"
import { ExternalLink, MessagesSquare } from "lucide-react"
import { Button } from "@/components/ui/button"
import { ApiError, api } from "../v2-api"
import { ErrorNotice, Field, ManagementDialog, errorMessage } from "./ManagementUI"

interface ChatSurfaceAccessProps {
  /** AgentChat surface ID, for example "teams". */
  surface: string
  /** Display name, matching what the bot tells users to click: "Link <name>". */
  name: string
  allowToolChoice?: boolean
  /** For admins: shown instead while the surface isn't set up, given a callback for when it is. */
  setup?: (done: () => void) => React.ReactNode
}

/** Whether web messages in this session are shared on a surface now. Unlinking or leaving the chat stops it. */
export function useChatSharing(surface: string, sessionId: string | undefined) {
  const [shared, setShared] = React.useState(false)
  React.useEffect(() => {
    setShared(false)
    if (!sessionId) return
    let active = true
    const check = () => {
      if (document.hidden) return
      void api.chatSurfaceSharing(surface, sessionId).then(result => { if (active) setShared(result.shared) })
        .catch(() => { if (active) setShared(false) })
    }
    check()
    document.addEventListener("visibilitychange", check)
    return () => {
      active = false
      document.removeEventListener("visibilitychange", check)
    }
  }, [surface, sessionId])
  return shared
}

/**
 * Links a Moyai account to an AgentChat surface that uses the shared linking
 * routes (`/api/integrations/<surface>`). Hidden when the surface isn't set up.
 */
export function ChatSurfaceAccess({ surface, name, allowToolChoice, setup }: ChatSurfaceAccessProps) {
  const [status, setStatus] = React.useState<{ available: boolean; linked: boolean; openUrl?: string } | null>()
  const [failed, setFailed] = React.useState(false)
  const [retry, refresh] = React.useReducer(n => n + 1, 0)
  const [open, setOpen] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  const formId = React.useId()

  React.useEffect(() => {
    let active = true
    setFailed(false)
    void api.chatSurfaceStatus(surface).then(result => { if (active) setStatus(result) })
      .catch(error => {
        if (!active) return
        // The routes only exist when an admin configured this surface.
        if (error instanceof ApiError && error.status === 404) setStatus(null)
        else setFailed(true)
      })
    return () => { active = false }
  }, [surface, retry])

  async function link(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const form = new FormData(event.currentTarget)
    setBusy(true)
    setError("")
    try {
      await api.linkChatSurface(surface, String(form.get("code")), Boolean(allowToolChoice && form.has("allowTools")))
      setOpen(false)
      setStatus(prior => ({ ...prior, available: true, linked: true }))
    } catch (err) { setError(errorMessage(err)) }
    finally { setBusy(false) }
  }

  if (status === null || status?.available === false) return setup?.(refresh) ?? null
  const linked = !!status?.linked
  return <>
    <section className="management-row integration-access" aria-label={name}>
      <MessagesSquare size={21} />
      <div className="management-row-copy">
        <h2>{name}</h2>
        <p role="status">{failed ? `Couldn’t check ${name} access.` : !status ? "Checking access…"
          : linked ? `Account linked. Message Moyai in ${name} to start a session.`
            : `Send “link” to Moyai in a ${name} chat, then enter the code here.`}</p>
      </div>
      {failed ? <Button variant="outline" onClick={refresh}>Retry</Button>
        : status && <div className="management-actions">
          {status.openUrl && <Button asChild><a href={status.openUrl} target="_blank" rel="noreferrer">Open in {name}<ExternalLink /></a></Button>}
          <Button variant="outline" onClick={() => { setError(""); setOpen(true) }}>
            {linked ? "Link another account" : `Link ${name}`}</Button>
        </div>}
    </section>
    <ManagementDialog open={open} onOpenChange={value => { if (!busy) setOpen(value) }} title={`Link ${name}`}
      description={`Send “link” in a direct chat with Moyai in ${name}. Enter the code from that chat to start sessions as you.`}
      footer={<Button form={formId} type="submit" disabled={busy}>{busy ? "Linking…" : "Link account"}</Button>}>
      <form className="management-form" id={formId} onSubmit={link}>
        <Field label="Private code"><input required type="password" name="code" autoComplete="off" /></Field>
        {allowToolChoice && <label className="management-check">
          <input type="checkbox" name="allowTools" defaultChecked /> Use my tools and skills for my {name} requests
        </label>}
        <p className="management-muted">Send “unlink” in that chat to remove access.</p>
        {error && <ErrorNotice>{error}</ErrorNotice>}
      </form>
    </ManagementDialog>
  </>
}
