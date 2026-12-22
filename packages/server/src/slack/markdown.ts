import { hasVisibleText } from "@moyai/shared"
import type { KnownBlock } from "@slack/web-api"
import { slackifyMarkdown } from "slackify-markdown"

/**
 * A Moyai reply written in standard Markdown, shaped for chat.postMessage.
 *
 * `blocks` hands the Markdown to Slack's native `markdown` block, which
 * renders tables, task lists, headers, rules and code itself, so Moyai never
 * translates them. `text` is the mrkdwn fallback Slack shows in notifications,
 * search and clients without block support. It also carries mentions, since
 * Slack notifies from top-level text.
 */
export class SlackMarkdownMessage {
  /** Slack's cumulative limit for markdown blocks in one payload. */
  static readonly blockLimit = 12_000

  constructor(readonly markdown: string, readonly link?: string) {}

  /** The reply converted to mrkdwn, without the session link. */
  get body(): string {
    try {
      return slackifyMarkdown(this.markdown).trimEnd() || this.markdown
    } catch {
      // An unparseable link must not prevent delivery of the reply.
      return this.markdown
    }
  }

  /** Fallback text: the mrkdwn body followed by the session link. */
  get text(): string {
    const body = this.body.trimEnd()
    if (!this.link) return body
    // Slack strips zero-width characters on chat.postMessage, so an
    // invisible-only body would deliver as a bare link. Send just the link.
    return hasVisibleText(body) ? `${body}${body.includes("\n") ? "\n" : " "}${this.link}` : this.link
  }

  /**
   * The Markdown body and the session link beneath it, or nothing when the
   * reply is empty or too long for a markdown block. Without blocks, Slack shows `text`.
   */
  get blocks(): KnownBlock[] | undefined {
    // Drop blank lines only. Leading spaces can be Markdown, such as an indented code block.
    const markdown = this.markdown.replace(/^(?:[ \t]*\r?\n)+/, "").trimEnd()
    if (!hasVisibleText(markdown) || markdown.length > SlackMarkdownMessage.blockLimit) return
    const link: KnownBlock[] = this.link ? [{ type: "context", elements: [{ type: "mrkdwn", text: this.link }] }] : []
    return [{ type: "markdown", text: markdown }, ...link]
  }
}

/** Mrkdwn text for a Markdown reply, with an optional session link. */
export function formatSlackReply(markdown: string, link?: string) {
  return new SlackMarkdownMessage(markdown, link).text
}
