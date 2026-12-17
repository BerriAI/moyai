import React from "react"
import { BookOpen, CalendarDays, Github, Plug, Slack } from "lucide-react"
import { Mentions, mentionText, type Mention, type MentionRef } from "@commit/shared"

export interface MessageDraft { text: string; mentions: Mention[] }

// Keep connector icons local. Registry metadata can contain arbitrary URLs.
const icons = new Map([["github", Github], ["slack", Slack], ["calendar", CalendarDays], ["google calendar", CalendarDays]])

export function ConnectorIcon({ name }: { name: string }) {
  const Icon = icons.get(name.toLowerCase()) ?? Plug
  return <Icon size={16} aria-hidden />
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
