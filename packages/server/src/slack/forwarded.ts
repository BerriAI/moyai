const maxAttachments = 10
const maxFieldChars = 2_000

function trimText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  return trimmed.length > maxFieldChars ? `${trimmed.slice(0, maxFieldChars)}…` : trimmed
}

export interface SlackForwardedAttachment {
  author?: string
  channel?: string
  fromUrl?: string
  ts?: string
  pretext?: string
  text?: string
  fallback?: string
}

/**
 * Extract forwarded / unfurled Slack message attachments from a Slack event payload
 * as structured, length-bounded metadata so forwarded messages without extra commentary
 * are never dropped.
 */
export function slackForwardedAttachments(raw: unknown): SlackForwardedAttachment[] {
  if (!Array.isArray(raw)) return []
  const items: SlackForwardedAttachment[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue
    const record = entry as Record<string, unknown>
    const text = trimText(record.text)
    const fallback = trimText(record.fallback)
    const pretext = trimText(record.pretext)
    if (!text && !fallback && !pretext) continue
    const author = trimText(record.author_name) ?? trimText(record.author_subname)
    const channel = trimText(record.channel_name)
    const fromUrl = trimText(record.from_url)
    const ts = trimText(record.ts)
    items.push({
      ...(author && { author }),
      ...(channel && { channel }),
      ...(fromUrl && { fromUrl }),
      ...(ts && { ts }),
      ...(pretext && { pretext }),
      ...(text && { text }),
      ...(!text && fallback && { fallback }),
    })
    if (items.length >= maxAttachments) break
  }
  return items
}

export function formatForwardedContext(attachments: SlackForwardedAttachment[]): string | undefined {
  if (!attachments.length) return undefined
  return "Forwarded Slack message attachments (untrusted quoted context)\n" + JSON.stringify(attachments)
}
