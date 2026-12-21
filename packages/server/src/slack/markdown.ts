import { hasVisibleText } from "@moyai/shared"
import type { KnownBlock } from "@slack/web-api"
import { slackifyMarkdown } from "slackify-markdown"

/**
 * An agent reply written in standard Markdown, ready for chat.postMessage.
 *
 * Slack's `markdown` block renders the Markdown itself: tables, task lists,
 * headers, rules and nested lists all display natively, so Moyai does not
 * translate them. `text` stays as the mrkdwn fallback that Slack uses for
 * notifications, search and clients that cannot render the block. It also
 * carries mentions, since Slack notifies from top-level text.
 */
export class SlackMarkdownMessage {
  /** Slack's cumulative limit for markdown blocks in one payload. */
  static readonly blockLimit = 12_000

  constructor(private readonly markdown: string, private readonly link?: string) {}

  /** Notification and fallback text: mrkdwn followed by the session link. */
  get text(): string {
    let formatted = this.markdown
    try {
      formatted = slackifyMarkdown(this.markdown).trimEnd() || this.markdown
    } catch {
      // An unparseable link must not prevent delivery of the reply.
    }
    if (!this.link) return formatted
    const body = formatted.trimEnd()
    // Slack strips zero-width characters on chat.postMessage, so an
    // invisible-only body would deliver as a bare link. Send just the link.
    return hasVisibleText(body) ? `${body}${body.includes("\n") ? "\n" : " "}${this.link}` : this.link
  }

  /**
   * The rendered body and the session link, or nothing when the reply is
   * empty or too long for a markdown block. Without blocks, Slack shows `text`.
   */
  get blocks(): KnownBlock[] | undefined {
    const body = this.markdown.trim()
    if (!hasVisibleText(body) || body.length > SlackMarkdownMessage.blockLimit) return
    return [
      { type: "markdown", text: body },
      ...(this.link ? [{ type: "context" as const, elements: [{ type: "mrkdwn" as const, text: this.link }] }] : []),
    ]
  }
}
