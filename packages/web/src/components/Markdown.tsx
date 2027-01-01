import React from "react"
import ReactMarkdown, { type Components, type Options, type UrlTransform } from "react-markdown"
import remarkGfm from "remark-gfm"
import remarkBreaks from "remark-breaks"
import rehypeRaw from "rehype-raw"
import rehypeSanitize, { defaultSchema } from "rehype-sanitize"
import GithubSlugger from "github-slugger"
import { Check, Copy } from "lucide-react"
import { useQuery } from "@tanstack/react-query"
import { slackChannelUrl } from "@moyai/shared"
import { api } from "../v2-api"
import { SlackNames } from "./slackNames"

function CopyCodeButton({ getText }: { getText: () => string }) {
  const [copied, setCopied] = React.useState(false)
  React.useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 2000)
    return () => clearTimeout(timer)
  }, [copied])
  const label = copied ? "Copied" : "Copy code"
  return <button className="code-copy" aria-label={label} title={label} onClick={async () => {
    try { await navigator.clipboard.writeText(getText()); setCopied(true) } catch { /* denied; keep idle state */ }
  }}>{copied ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}</button>
}

// react-markdown passes the hast element; the fence language lives on the
// inner <code class="language-…"> node.
function codeLanguage(node: unknown): string | undefined {
  const child = (node as { children?: Array<{ properties?: { className?: unknown } }> } | undefined)?.children?.[0]
  const classes = child?.properties?.className
  const match = Array.isArray(classes)
    ? classes.find((name): name is string => typeof name === "string" && name.startsWith("language-"))
    : undefined
  return match?.slice("language-".length)
}

export function CodeBlock({ node, children, ...rest }: React.ComponentProps<"pre"> & { node?: unknown }) {
  const body = React.useRef<HTMLPreElement>(null)
  const language = codeLanguage(node)
  return <figure className="code-block">
    <figcaption className="code-block-header">
      <span>{language ?? ""}</span>
      <CopyCodeButton getText={() => body.current?.textContent ?? ""} />
    </figcaption>
    <pre ref={body} {...rest}>{children}</pre>
  </figure>
}

export function ScrollableTable({ node: _, ...rest }: React.ComponentProps<"table"> & { node?: unknown }) {
  return <div className="table-scroll"><table {...rest} /></div>
}

// Keep readers in the app for relative links (session media downloads);
// everything external opens in a new tab.
export function MarkdownLink({ node: _, href, ...rest }: React.ComponentProps<"a"> & { node?: unknown }) {
  const external = !!href && /^https?:/i.test(href)
  return <a href={href} {...(external ? { target: "_blank", rel: "noreferrer" } : {})} {...rest} />
}

// Slack often sends a channel as a bare <#C123>. Resolve its name for this reader.
function SlackChannel({ id, name }: { id: string; name?: string }) {
  const { data } = useQuery({
    queryKey: ["slack-channel", id], queryFn: ({ signal }) => api.slackChannel(id, signal), staleTime: 5 * 60_000, enabled: !name,
  })
  return <a className="slack-channel" href={slackChannelUrl(id)} target="_blank" rel="noreferrer" title="Open in Slack">
    {name || data?.name ? `#${name || data?.name}` : "Slack channel"}
  </a>
}

// Replies mention people as <@U123>, which only Slack itself turns into a name.
function SlackUser({ id, name }: { id: string; name?: string }) {
  // The open thread names the people in it, so only someone it leaves out is asked for.
  const thread = React.useContext(SlackNames)
  const known = name || thread.users?.[id]
  const { data } = useQuery({
    queryKey: ["slack-user", id], queryFn: ({ signal }) => api.slackUser(id, signal), staleTime: 5 * 60_000,
    enabled: !known && !thread.pending,
  })
  return <span className="slack-user">{known || data?.name ? `@${known || data?.name}` : "Slack user"}</span>
}

type TextNode = { type: string; value?: string; children?: TextNode[]; data?: unknown }
// Only text nodes, so code samples keep what they show.
function slackMentions() {
  return (tree: TextNode) => {
    const visit = (node: TextNode) => {
      node.children = node.children?.flatMap(child => {
        if (child.type !== "text" || !/<[#@]/.test(child.value ?? "")) {
          if (child.type !== "link") visit(child)
          return [child]
        }
        return child.value!.split(/(<(?:#[CG]|@[UW])[A-Z0-9]+(?:\|[^<>]*)?>)/).filter(Boolean).map((value): TextNode => {
          const [, kind, id, name] = /^<([#@])((?:(?<=#)[CG]|(?<=@)[UW])[A-Z0-9]+)(?:\|([^<>]*))?>$/.exec(value) ?? []
          return id ? { type: "slackMention", data: { hName: kind === "#" ? "slack-channel" : "slack-user", hProperties: { id, name } } }
            : { type: "text", value }
        })
      })
    }
    visit(tree)
  }
}

const primitives: Components = {
  pre: CodeBlock,
  table: ScrollableTable,
  a: MarkdownLink,
  // Custom elements only the plugin above creates.
  ...{ "slack-channel": SlackChannel, "slack-user": SlackUser },
}

const plugins = [remarkGfm]
const replyPlugins = [remarkGfm, slackMentions]
const chatPlugins = [remarkGfm, remarkBreaks, slackMentions]
const documentSchema = { ...defaultSchema, tagNames: [...new Set([...(defaultSchema.tagNames ?? []), "details", "summary"])] }

type HtmlNode = { type?: string; tagName?: string; value?: string; properties?: Record<string, unknown>; children?: HtmlNode[] }
function documentHeadings() {
  return (tree: HtmlNode) => {
    const slugger = new GithubSlugger()
    const text = (node: HtmlNode): string => node.value ?? node.children?.map(text).join("") ?? ""
    const visit = (node: HtmlNode) => {
      if (node.tagName && /^h[1-6]$/.test(node.tagName)) {
        node.properties = { ...node.properties, id: "document-heading-" + slugger.slug(text(node)) }
      }
      node.children?.forEach(visit)
    }
    visit(tree)
  }
}

/** How much parsed text stays ready to draw again, in characters. */
const KEPT_CHARACTERS = 1_000_000
// Newest last: a map lists its entries in the order they were set.
const kept = new Map<string, { tree: React.ReactNode; size: number }>()
let keptSize = 0

/** Parses once per text and settings, so reopening a conversation does not parse its replies again. */
function parsedOnce(key: string, size: number, parse: () => React.ReactNode) {
  let entry = kept.get(key)
  if (entry) kept.delete(key)
  else {
    entry = { tree: parse(), size }
    keptSize += size
  }
  kept.set(key, entry)
  for (const [oldest, { size }] of kept) {
    if (keptSize <= KEPT_CHARACTERS || oldest === key) break
    kept.delete(oldest)
    keptSize -= size
  }
  return entry.tree
}

/**
 * Shared Markdown renderer: GFM (tables, task lists, strikethrough,
 * autolinks) plus the primitives above. `breaks` treats single newlines as
 * hard breaks for chat-style text such as Slack messages. `mentions` names
 * the Slack channels and people in Moyai's replies, as `breaks` does.
 */
export const Markdown = React.memo(function Markdown({ text, urlTransform, breaks = false, mentions = false, document = false, reuse }: {
  text: string
  urlTransform?: UrlTransform
  breaks?: boolean
  mentions?: boolean
  document?: boolean
  /** Names everything besides the text that `urlTransform` depends on. With it, text that was parsed before is not parsed again. */
  reuse?: string
}) {
  const options = {
    remarkPlugins: breaks ? chatPlugins : mentions ? replyPlugins : plugins, urlTransform,
    rehypePlugins: document ? [rehypeRaw, [rehypeSanitize, documentSchema], documentHeadings] as Options["rehypePlugins"] : undefined,
    components: primitives, children: text,
  }
  // ReactMarkdown is one synchronous function without hooks, so its result can be kept and drawn again.
  const key = reuse === undefined ? undefined : [Number(breaks), Number(mentions), Number(document), reuse, text].join("\n")
  return <div className="markdown">{key === undefined ? <ReactMarkdown {...options} /> : parsedOnce(key, text.length, () => ReactMarkdown(options))}</div>
})

const githubSchema = {
  ...documentSchema,
  tagNames: [...documentSchema.tagNames, "video"],
  attributes: { ...defaultSchema.attributes, video: ["src", "controls"] },
}
/** Hand the whole string to rehype-raw. Parsing it as Markdown would break tags at blank lines. */
function htmlOnly() {
  return (tree: { children: unknown[] }, file: unknown) => { tree.children = [{ type: "html", value: String(file) }] }
}

/** HTML that GitHub already rendered, sanitized again before it reaches the page. */
export const GitHubHtml = React.memo(function GitHubHtml({ html }: { html: string }) {
  return <div className="markdown">
    <ReactMarkdown remarkPlugins={[htmlOnly]} rehypePlugins={[rehypeRaw, [rehypeSanitize, githubSchema]]}
      components={{ table: ScrollableTable, a: MarkdownLink }}>{html}</ReactMarkdown>
  </div>
})
