import { useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { createSession, findChatPeople, getChatSharing, setChatMember, type ChatCandidate, type ChatSharing, type ChatMemberEdit } from "../generated/api"

export function ShareChat({ sessionId, restricted, onCreated }: {
  sessionId: string; restricted: boolean; onCreated: (id: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [sharing, setSharing] = useState<ChatSharing | null>(null)
  const [query, setQuery] = useState("")
  const [people, setPeople] = useState<ChatCandidate[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!open || !restricted) return
    const controller = new AbortController()
    setSharing(null); setQuery(""); setPeople([]); setError(""); setCopied(false)
    void getChatSharing({ path: { session_id: sessionId }, signal: controller.signal }).then(
      ({ data }) => { if (!controller.signal.aborted) setSharing(data) },
      reason => { if (!controller.signal.aborted) setError(String(reason)) },
    )
    return () => controller.abort()
  }, [open, restricted, sessionId])
  useEffect(() => {
    const controller = new AbortController()
    setPeople([])
    if (!open || !query.trim() || sharing?.role !== "owner") return
    const timer = setTimeout(() => {
      void findChatPeople({ path: { session_id: sessionId }, query: { q: query.trim() }, signal: controller.signal }).then(
        ({ data }) => { if (!controller.signal.aborted) setPeople(data) },
        reason => { if (!controller.signal.aborted) setError(String(reason)) },
      )
    }, 150)
    return () => { controller.abort(); clearTimeout(timer) }
  }, [open, query, sharing?.role, sessionId])
  async function update(body: ChatMemberEdit) {
    setBusy(true); setError("")
    try {
      const { data } = await setChatMember({ path: { session_id: sessionId }, body })
      setSharing(data); setQuery("")
    } catch (reason) { setError(String(reason)) } finally { setBusy(false) }
  }
  return <>
    <Button variant="outline" size="sm" onClick={() => setOpen(true)}>Share</Button>
    <Dialog open={open} onOpenChange={setOpen}><DialogContent>
      <DialogHeader><DialogTitle>{restricted ? "Share chat" : "Start a restricted chat"}</DialogTitle>
        <DialogDescription>{restricted ? "Invited people can read this chat’s existing messages, activity, and files. Contributors can submit work using their permitted shared resources. Usage is attributed to the person submitting each turn." : "Create an empty chat for named teammates. The current conversation and files stay here."}</DialogDescription>
      </DialogHeader>
      {!restricted && <Button disabled={busy} onClick={async () => {
        setBusy(true); setError("")
        try { const { data } = await createSession({ body: { visibility: "restricted" } }); setOpen(false); onCreated(data.id) }
        catch (reason) { setError(String(reason)) } finally { setBusy(false) }
      }}>Create restricted chat</Button>}
      {sharing && <>
        <ul>{sharing.members.map(m => <li key={m.id}>
          <strong>{m.name}</strong> <span>{m.username}</span>{" "}
          {sharing.role === "owner" && m.role !== "owner" ? <>
            <select aria-label={"Access for " + m.name} value={m.role} disabled={busy} onChange={e => void update({
              user_id: m.id, revision: m.revision, role: e.currentTarget.value === "viewer" ? "viewer" : "contributor",
            })}><option value="viewer">Viewer</option><option value="contributor">Contributor</option></select>
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => void update({ user_id: m.id, revision: m.revision, role: null })}>Remove {m.name}</Button>
          </> : <span>{m.role}</span>}
        </li>)}</ul>
        {sharing.role === "owner" && <><label>Find a teammate<Input value={query} onChange={e => setQuery(e.target.value)} /></label>
          {people.filter(p => !sharing.members.some(m => m.id === p.id)).map(p => <div key={p.id}>
            <span>{p.name} · {p.username}</span>{" "}
            {(["viewer", "contributor"] as const).map(role => <Button key={role} variant="outline" size="sm" disabled={busy}
              onClick={() => void update({ user_id: p.id, revision: p.revision, role })}>Add as {role}</Button>)}
          </div>)}</>}
        <Button variant="outline" onClick={async () => { try {
          const url = new URL(location.pathname, location.origin); url.hash = sessionId
          await navigator.clipboard.writeText(url.href); setCopied(true)
        } catch { setError("Copy this chat’s address from the address bar.") } }}>{copied ? "Link copied" : "Copy chat link"}</Button>
      </>}
      {error && <p role="alert">{error}</p>}
    </DialogContent></Dialog>
  </>
}
