import React from "react"
import ReactMarkdown, { type Components, type UrlTransform } from "react-markdown"
import remarkGfm from "remark-gfm"
import remarkBreaks from "remark-breaks"
import rehypeRaw from "rehype-raw"
import rehypeSanitize, { defaultSchema } from "rehype-sanitize"
import GithubSlugger from "github-slugger"
import { Check, Copy } from "lucide-react"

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

const primitives: Components = {
  pre: CodeBlock,
  table: ScrollableTable,
  a: MarkdownLink,
}

const plugins = [remarkGfm]
const chatPlugins = [remarkGfm, remarkBreaks]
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

/**
 * Shared Markdown renderer: GFM (tables, task lists, strikethrough,
 * autolinks) plus the primitives above. `breaks` treats single newlines as
 * hard breaks for chat-style text such as Slack messages.
 */
export const Markdown = React.memo(function Markdown({ text, urlTransform, breaks = false, document = false }: {
  text: string
  urlTransform?: UrlTransform
  breaks?: boolean
  document?: boolean
}) {
  return <div className="markdown">
    <ReactMarkdown remarkPlugins={breaks ? chatPlugins : plugins} urlTransform={urlTransform}
      rehypePlugins={document ? [rehypeRaw, [rehypeSanitize, documentSchema], documentHeadings] : undefined}
      components={primitives}>{text}</ReactMarkdown>
  </div>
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
