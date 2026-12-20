import React from "react"
import { BookMarked, BookOpen, CalendarDays, FileText, HeartPulse, KeyRound, Plug } from "lucide-react"
import { Mentions, mentionText, type Mention, type MentionRef } from "@moyai/shared"
import { brandMark, connectorKey } from "./connectorLogos"

export interface MessageDraft { text: string; mentions: Mention[] }

// Generic icons for connectors without a brand mark (connectorLogos.ts) or a
// gateway logo: no public logo exists, or none could be verified (DeepWiki).
const icons = new Map([
  ["calendar", CalendarDays], ["googlecalendar", CalendarDays], ["artifacts", FileText],
  ["deepwiki", BookMarked], ["licensetrials", KeyRound], ["litecs", HeartPulse],
])

// logoUrl comes from the gateway's MCP registry; the server only forwards
// values that resolve to http(s). Anything that fails to load falls back here.
export function ConnectorIcon({ name, logoUrl }: { name: string; logoUrl?: string }) {
  // Remember which URL failed, not that one did, so a corrected logo retries.
  const [failedUrl, setFailedUrl] = React.useState<string>()
  if (!logoUrl || failedUrl === logoUrl) {
    const mark = brandMark(name)
    if (mark) return <svg width={16} height={16} viewBox={mark.viewBox} aria-hidden>
      <path fill="currentColor" d={mark.path} /></svg>
    const Icon = icons.get(connectorKey(name)) ?? Plug
    return <Icon size={16} aria-hidden />
  }
  return <img className="connector-logo" src={logoUrl} alt="" referrerPolicy="no-referrer" loading="lazy"
    onError={() => setFailedUrl(logoUrl)} />
}

export function InlineMention({ item }: { item: MentionRef }) {
  return <span className="inline-mention" aria-label={mentionText(item)}>
    {item.kind === "skill"
      ? <><BookOpen size={16} aria-hidden />{item.skill.name}</>
      : <><ConnectorIcon name={item.name} />{item.name}</>}
  </span>
}

export function MessageText({ text, mentions }: { text: string; mentions: unknown }) {
  const parsed = Mentions.safeParse(mentions)
  if (!parsed.success) return text
  const parts: React.ReactNode[] = []
  let cursor = 0
  for (const item of parsed.data) {
    const token = mentionText(item)
    if (item.start < cursor || !text.startsWith(token, item.start)) continue
    parts.push(text.slice(cursor, item.start), <InlineMention key={item.start} item={item} />)
    cursor = item.start + token.length
  }
  return <>{parts}{text.slice(cursor)}</>
}
