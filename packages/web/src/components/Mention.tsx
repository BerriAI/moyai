import React from "react"
import { brandFill, brandIcon } from "../connectorIcons"
import { BookOpen, CalendarDays, Github, Plug, Slack } from "lucide-react"
import { Mentions, mentionText, type Mention, type MentionRef } from "@moyai/shared"

export interface MessageDraft { text: string; mentions: Mention[] }

// Local fallbacks for connectors without a gateway logo.
const icons = new Map([["github", Github], ["slack", Slack], ["calendar", CalendarDays], ["google calendar", CalendarDays]])

// logoUrl comes from the gateway's MCP registry; the server only forwards
// values that resolve to http(s). Anything that fails to load falls back here.
export function ConnectorIcon({ name, logoUrl, icon, size = 16, fallback }: {
  name: string; logoUrl?: string; icon?: string; size?: number
  /** Shown in place of the plug when the connector has no logo of any kind. */
  fallback?: React.ReactNode
}) {
  // Remember which URL failed, not that one did, so a corrected logo retries.
  const [failedUrl, setFailedUrl] = React.useState<string>()
  const Icon = icons.get(name.toLowerCase()) ?? Plug
  // A logo the gateway publishes wins; until it loads or if it fails, fall back to a bundled brand
  // mark (simple-icons, never hotlinked) found by icon slug, then by name.
  if (logoUrl && failedUrl !== logoUrl) return <img className="connector-logo" src={logoUrl} alt="" referrerPolicy="no-referrer"
    loading="lazy" onError={() => setFailedUrl(logoUrl)} />
  const brand = brandIcon(icon, name)
  if (brand) return <svg className="connector-brand" width={size} height={size} viewBox="0 0 24 24" role="img" aria-label={brand.title}
    fill={brandFill(brand)}><path d={brand.path} /></svg>
  if (fallback !== undefined && Icon === Plug) return fallback
  return <Icon size={size} aria-hidden />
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
