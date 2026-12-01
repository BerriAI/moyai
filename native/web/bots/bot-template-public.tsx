import { useEffect, useRef, useState } from "react"
import { ArrowLeft } from "lucide-react"
import { Button } from "@/components/ui/button"
import { previewBotTemplateLink } from "../generated/api"
import { appPath } from "../api"
import { ReadState, useBotRead } from "./bot-state"
import { CreateBotDialog } from "./bot-create"
import { BotTemplateChat } from "./bot-template-chat"
import "../settings/settings.css"
import "./bots.css"

export function templateToken(encoded: string): string {
  if (encoded.length > 600000) return ""
  try { return decodeURIComponent(encoded) } catch { return "" }
}

export function PublicTemplateLanding() {
  const [token, setToken] = useState(() => templateToken(location.hash.slice(1)))
  useEffect(() => {
    const changed = () => setToken(templateToken(location.hash.slice(1)))
    window.addEventListener("hashchange", changed)
    return () => window.removeEventListener("hashchange", changed)
  }, [])
  return <PublicBotTemplate key={token} token={token} authenticated={false} />
}

export function PublicBotTemplate({ token, authenticated }: { token: string; authenticated: boolean }) {
  const read = useBotRead(token, async signal => (await previewBotTemplateLink({ body: { token }, signal })).data,
    { clearOnError: true, pollMs: 60000 })
  const heading = useRef<HTMLHeadingElement>(null), snapshot = read.data, title = snapshot?.content.name ?? "Public bot template"
  useEffect(() => { document.title = `${title} · Moyai`; heading.current?.focus() }, [title])
  return <main className="bots-inventory bot-template-public">
    <header className="bots-heading"><div><h1 ref={heading} tabIndex={-1}>{title}</h1>
      <p>{snapshot?.content.description ?? "Review the instructions before creating a private copy."}</p></div>
      {authenticated && <Button variant="outline" asChild><a href="#bots/templates"><ArrowLeft />All templates</a></Button>}
    </header>
    {!snapshot ? <ReadState error={read.error} retry={read.refresh} /> : <>
      <p className="bot-template-attribution">Public snapshot · By {snapshot.author_name} · {new Date(snapshot.created_at).toLocaleDateString()}</p>
      <div className="bot-section-heading"><div><h2>Instructions</h2><p>This page does not create a bot or run these instructions.</p></div>
        <div className="bot-actions">{authenticated ? <>
          <BotTemplateChat template={snapshot.content} />
          <CreateBotDialog initial={snapshot.content} publicToken={token}><Button>Use template</Button></CreateBotDialog>
        </> : <Button asChild><a href={`${appPath("/")}#bots/templates/public/${encodeURIComponent(token)}`}>Sign in to use template</a></Button>}</div>
      </div>
      <div className="bot-template-prompt" role="region" tabIndex={0} aria-label={`${title} instructions`}>{snapshot.content.instructions}</div>
      <p className="bot-hint">Your bot gets an independent private copy. Accounts, secrets, memory, conversations, permissions and automations are not copied.
        This permanent snapshot does not change when the author edits or removes the original template.</p>
    </>}
  </main>
}
