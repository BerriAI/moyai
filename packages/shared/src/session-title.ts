export const SESSION_TITLE_MAX_CHARS = 64

// A title needs only the start of a prompt; this bounds the cleanup work on very long input.
const MAX_SOURCE_CHARS = 2000
const trailing = new Set([")", ".", ",", ";", ":", "!", "?", "'", "\"", "]"])

const entities: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": "\"", "&#39;": "'" }

function words(slug: string) {
  return decodeURIComponent(slug).replace(/[-_]+/g, " ").trim()
}

/** A short, readable stand-in for a URL: an issue or PR reference when it has one, else its host. */
export function shortLink(raw: string): string {
  let url: URL
  try { url = new URL(raw) } catch { return raw }
  const host = url.hostname.replace(/^www\./, "")
  const parts = url.pathname.split("/").filter(Boolean)
  try {
    if (host === "linear.app") {
      const at = parts.indexOf("issue")
      const key = at >= 0 ? parts[at + 1] : undefined
      if (key) return [key.toUpperCase(), parts[at + 2] && words(parts[at + 2])].filter(Boolean).join(" ")
    }
    if (host === "github.com" && parts.length >= 2) {
      const [owner, repo, kind, number] = parts
      return (kind === "pull" || kind === "issues") && /^\d+$/.test(number ?? "") ? `${owner}/${repo}#${number}` : `${owner}/${repo}`
    }
  } catch { /* A malformed escape falls back to the host. */ }
  if (/(^|\.)slack\.com$/.test(host) && parts[0] === "archives") return "Slack message"
  return host
}

/**
 * Turns the start of a prompt into a sidebar title: Slack markup, entities, emoji codes and
 * raw URLs become plain words, and long text is cut at a word boundary.
 */
export function readableTitle(text: string, max = SESSION_TITLE_MAX_CHARS): string {
  const clean = text.slice(0, MAX_SOURCE_CHARS).replace(/[\ud800-\udbff]$/, "")
    .replace(/&(amp|lt|gt|quot|#39);/g, entity => entities[entity])
    .replace(/<([^<>|\s]+)\|([^<>]+)>/g, (_, target: string, label: string) => target.startsWith("@") ? "" : target.startsWith("#") ? `#${label}` : label)
    .replace(/<[@!#][^<>]*>/g, "")
    // Older titles could also be cut mid-mention or mid-channel.
    .replace(/<(?:@[UW]|#[CG]|!)[\w^|.@-]*$/, "")
    // Older titles were cut mid-link, so the closing bracket may be missing.
    .replace(/<?(https?:\/\/[^\s<>|]+)>?/g, (_, url: string) => {
      // Punctuation after a link, such as the ")" closing a Markdown link, is not part of it.
      let end = url.length
      while (end > 0 && trailing.has(url[end - 1])) end--
      return shortLink(url.slice(0, end)) + url.slice(end)
    })
    .replace(/(^|\s):[a-z0-9][a-z0-9_+-]*:(?=\s|$)/gi, "$1")
    .replace(/`/g, "")
    // Unwrap *emphasis*, **bold** and ***both*** around words; globs like *.py*, src/*foo* and "2 * 3" stay.
    .replace(/(?<![\p{L}\p{N}*/])(\*{1,3})([\p{L}\p{N}#](?:[^*]*?[^*\s])?)\1(?![\p{L}\p{N}*/])/gu, "$2")
    .replace(/\s+/g, " ")
    .trim()
  const chars = Array.from(clean)
  if (chars.length <= max) return clean
  const cut = chars.slice(0, max - 1)
  const space = cut.lastIndexOf(" ")
  return `${(space > max / 2 ? cut.slice(0, space) : cut).join("").replace(/[\s,.;:!?-]+$/, "")}…`
}

/** A session title for display: older automatic titles still hold raw Slack markup, URLs or a Slack author prefix. */
export function displayTitle(title: string, slack: boolean, preview: string) {
  const stripped = slack ? title.replace(/^Slack · /, "").replace(/^\*[^*]+\*\s*\[\d{1,2}:\d{2}\s*[AP]M\]\s*/i, "") : title
  const clean = readableTitle(stripped, 200)
  const message = preview && readableTitle(preview, 200)
  if (message && /^(hi|hey|hello|can (we|you) fix this|why did that fail)[?!. ]*$/i.test(clean)) return message
  return clean || message || "Untitled session"
}
