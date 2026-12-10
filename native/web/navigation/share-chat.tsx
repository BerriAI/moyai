import { useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { createSession, findChatPeople, getChatSharing, setChatMember, type ChatCandidate, type ChatSharing, type ChatMemberEdit } from "../generated/api"

export function ShareChat({ sessionId, restricted, onCreated }: {
  sessionId: string; restricted: boolean; onCreated: (id: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [sharing, setSharing] = useState<ChatSharing | null>(null)
  const [query, setQuery] = useState("")
  const [search, setSearch] = useState<{ people: ChatCandidate[]; error: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!open || !restricted) return
    const controller = new AbortController()
    setSharing(null); setQuery(""); setSearch(null); setError(""); setCopied(false)
    void getChatSharing({ path: { session_id: sessionId }, signal: controller.signal }).then(
      ({ data }) => { if (!controller.signal.aborted) setSharing(data) },
      reason => { if (!controller.signal.aborted) setError(String(reason)) },
    )
    return () => controller.abort()
  }, [open, restricted, sessionId])
  useEffect(() => {
    const controller = new AbortController()
    setSearch(null)
    if (!open || !query.trim() || sharing?.role !== "owner") return
    const timer = setTimeout(() => {
      void findChatPeople({ path: { session_id: sessionId }, query: { q: query.trim() }, signal: controller.signal }).then(
        ({ data }) => { if (!controller.signal.aborted) setSearch({ people: data, error: "" }) },
        reason => { if (!controller.signal.aborted) setSearch({ people: [], error: String(reason) }) },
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
  const candidates = search?.people.filter(p => !sharing?.members.some(m => m.id === p.id)) ?? []
  return <>
    <Button variant="outline" size="sm" onClick={() => setOpen(true)}>Share</Button>
    <Dialog open={open} onOpenChange={setOpen}><DialogContent className="chat-sharing-dialog">
      <DialogHeader><DialogTitle>{restricted ? "Share chat" : "Start a restricted chat"}</DialogTitle>
        <DialogDescription>{restricted ? "People you invite can read earlier messages, activity, and files. Contributors can send prompts using shared accounts they can access. Usage is charged to the sender." : "Create an empty chat for named teammates. The current conversation and files stay here."}</DialogDescription>
      </DialogHeader>
      {!restricted && <Button disabled={busy} onClick={async () => {
        setBusy(true); setError("")
        try { const { data } = await createSession({ body: { visibility: "restricted" } }); setOpen(false); onCreated(data.id) }
        catch (reason) { setError(String(reason)) } finally { setBusy(false) }
      }}>Create restricted chat</Button>}
      {sharing && <>
        <ul className="chat-sharing-members">{sharing.members.map(m => <li key={m.id}>
          <div className="chat-sharing-person"><strong>{m.name}</strong><small>{m.username || "Account unavailable"}</small></div>
          {sharing.role === "owner" && m.role !== "owner" ? <>
            <Select value={m.role} disabled={busy} onValueChange={value => void update({
              user_id: m.id, revision: m.revision, role: value === "viewer" ? "viewer" : "contributor",
            })}>
              <SelectTrigger aria-label={"Access for " + m.name}><SelectValue /></SelectTrigger>
              <SelectContent><SelectItem value="viewer">Viewer</SelectItem><SelectItem value="contributor">Contributor</SelectItem></SelectContent>
            </Select>
            <Button variant="ghost" size="sm" disabled={busy} aria-label={"Remove " + m.name} onClick={() => void update({ user_id: m.id, revision: m.revision, role: null })}>Remove</Button>
          </> : <span>{m.role}</span>}
        </li>)}</ul>
        {sharing.role === "owner" && <><label>Find a teammate<Input value={query} maxLength={200} onChange={e => { setSearch(null); setQuery(e.target.value) }} /></label>
          {query.trim() && (search?.error ? <p role="alert">{search.error}</p> : !candidates.length &&
            <p role="status">{search ? "No matching teammates to add." : "Searching for teammates…"}</p>)}
          {candidates.map(p => <div className="chat-sharing-candidate" key={p.id}>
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
