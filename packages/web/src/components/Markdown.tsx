import React from "react"
import ReactMarkdown, { defaultUrlTransform, type Components, type UrlTransform } from "react-markdown"
import remarkGfm from "remark-gfm"
import remarkBreaks from "remark-breaks"
import { Check, Copy } from "lucide-react"
import { isWorkspaceVideo, workspaceMediaFile, workspaceMediaUrl } from "./workspaceMedia"

// Set by a session transcript so workspace image paths can be shown inline.
const MediaSession = React.createContext<string | undefined>(undefined)
const EmbeddedMedia = React.createContext<ReadonlySet<string>>(new Set())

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

/** An image or video saved in the session workspace. Hides itself if it cannot load. */
export function WorkspaceMedia({ sessionId, file, alt, fallback = null }: {
  sessionId: string; file: string; alt?: string; fallback?: React.ReactNode
}) {
  const [failed, setFailed] = React.useState(false)
  React.useEffect(() => setFailed(false), [sessionId, file])
  if (failed) return <>{fallback}</>
  const src = workspaceMediaUrl(sessionId, file)
  const name = alt || file.split("/").at(-1)
  return <span className="workspace-media">
    {isWorkspaceVideo(file)
      ? <video src={src} controls preload="metadata" aria-label={name} onError={() => setFailed(true)} />
      : <a href={src} target="_blank" rel="noreferrer" title={file}>
        <img src={src} alt={name} loading="lazy" onError={() => setFailed(true)} />
      </a>}
  </span>
}

function MarkdownImage({ node: _, src, alt, ...rest }: React.ComponentProps<"img"> & { node?: unknown }) {
  const sessionId = React.useContext(MediaSession)
  const file = typeof src === "string" ? workspaceMediaFile(src) : undefined
  if (sessionId && file) return <WorkspaceMedia sessionId={sessionId} file={file} alt={alt} />
  return <img src={src} alt={alt} {...rest} />
}

type HastNode = { type: string; tagName?: string; value?: string; children?: HastNode[] }

// Inline `/workspace/…/chart.png` paths in this block's own text, not in nested blocks.
function inlineMediaFiles(node: HastNode | undefined, found: string[] = []): string[] {
  for (const child of node?.children ?? []) {
    if (child.type !== "element" || ["p", "ul", "ol", "li", "pre", "blockquote", "table"].includes(child.tagName ?? "")) continue
    if (child.tagName === "code") {
      const text = child.children?.length === 1 && child.children[0].type === "text" ? child.children[0].value ?? "" : ""
      const file = workspaceMediaFile(text)
      if (file && !found.includes(file)) found.push(file)
    } else inlineMediaFiles(child, found)
  }
  return found
}

// A block that mentions a workspace image or video by path shows it beneath the text,
// unless the reply already embeds that file with ![…](…).
function useInlineMedia(node: unknown) {
  const sessionId = React.useContext(MediaSession)
  const embedded = React.useContext(EmbeddedMedia)
  if (!sessionId) return null
  const files = inlineMediaFiles(node as HastNode).filter(file => !embedded.has(file))
  return files.map(file => <WorkspaceMedia key={file} sessionId={sessionId} file={file} />)
}

function Paragraph({ node, ...rest }: React.ComponentProps<"p"> & { node?: unknown }) {
  const media = useInlineMedia(node)
  return <><p {...rest} />{media?.length ? <div className="workspace-media-row">{media}</div> : null}</>
}

function ListItem({ node, children, ...rest }: React.ComponentProps<"li"> & { node?: unknown }) {
  const media = useInlineMedia(node)
  return <li {...rest}>{children}{media?.length ? <div className="workspace-media-row">{media}</div> : null}</li>
}

const primitives: Components = {
  pre: CodeBlock,
  table: ScrollableTable,
  a: MarkdownLink,
  img: MarkdownImage,
  p: Paragraph,
  li: ListItem,
}

function embeddedMediaFiles(text: string) {
  const files = new Set<string>()
  for (const match of text.matchAll(/!\[[^\]]*\]\(\s*<?([^)\s>]+)/g)) {
    const file = workspaceMediaFile(match[1])
    if (file) files.add(file)
  }
  return files
}

// Workspace paths are not URLs the browser can load; route them to the session's media endpoint.
function withWorkspaceMedia(sessionId: string | undefined, transform: UrlTransform): UrlTransform {
  if (!sessionId) return transform
  return (url, key, node) => {
    const file = workspaceMediaFile(url)
    if (!file) return transform(url, key, node)
    // Published Computer captures keep their own download link.
    if (key === "href" && url.startsWith("sandbox:/")) {
      const published = transform(url, key, node)
      if (published) return published
    }
    // Images keep the raw path so MarkdownImage can pick an <img> or <video>.
    return key === "src" ? url : workspaceMediaUrl(sessionId, file)
  }
}

const plugins = [remarkGfm]
const chatPlugins = [remarkGfm, remarkBreaks]

/**
 * Shared Markdown renderer: GFM (tables, task lists, strikethrough,
 * autolinks) plus the primitives above. `breaks` treats single newlines as
 * hard breaks for chat-style text such as Slack messages.
 */
export const Markdown = React.memo(function Markdown({ text, urlTransform, breaks = false, sessionId }: {
  text: string
  urlTransform?: UrlTransform
  breaks?: boolean
  /** Show images and videos referenced by `/workspace/…` paths from this session. */
  sessionId?: string
}) {
  const embedded = React.useMemo(() => sessionId ? embeddedMediaFiles(text) : new Set<string>(), [sessionId, text])
  return <div className="markdown">
    <MediaSession.Provider value={sessionId}><EmbeddedMedia.Provider value={embedded}>
      <ReactMarkdown remarkPlugins={breaks ? chatPlugins : plugins}
        urlTransform={withWorkspaceMedia(sessionId, urlTransform ?? defaultUrlTransform)}
        components={primitives}>{text}</ReactMarkdown>
    </EmbeddedMedia.Provider></MediaSession.Provider>
  </div>
})
