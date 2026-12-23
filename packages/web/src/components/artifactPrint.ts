// The sandbox isolates scripts from Moyai and blocks top navigation and forms.
// The policy restricts resource loads. Embedded images arrive as data URLs.
export const policy = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'">`

// print() inside a sandboxed frame needs allow-modals. Frames never get allow-same-origin.
export const frameSandbox = "allow-scripts allow-modals"
export const printRequest = "moyai:print-artifact"
export const printedMessage = "moyai:artifact-printed"

const printStyles = `<style>
@page { margin: 16mm; }
@media print { html, body { -webkit-print-color-adjust: exact; print-color-adjust: exact; } }
</style>`

// Runs before artifact scripts, so the artifact cannot replace print or the parent it reports to.
// Reports after the dialog closes; some browsers return from print() while it is still open.
const printSupport = (auto: boolean) => `<script>
{
  const print = window.print.bind(window), parent = window.parent, post = parent.postMessage.bind(parent)
  // Lazy images below the fold may not have loaded yet. Load them before the dialog opens.
  const ready = () => {
    const lazy = Array.from(document.images).filter(image => image.loading === "lazy")
    lazy.forEach(image => { image.loading = "eager" })
    return Promise.all(lazy.map(image => image.decode().catch(() => {})))
  }
  const start = () => ready().then(print)
  addEventListener("message", event => { if (event.source === parent && event.data === ${JSON.stringify(printRequest)}) start() })
  addEventListener("afterprint", () => post(${JSON.stringify(printedMessage)}, "*"))
  ${auto ? "addEventListener(\"load\", start)" : ""}
}
</script>`

const markdownStyles = `<style>
body { margin: 0; color: #111; font: 15px/1.6 system-ui, -apple-system, "Segoe UI", sans-serif; overflow-wrap: anywhere; }
h1, h2, h3, h4 { line-height: 1.25; break-after: avoid; }
h1 { font-size: 1.8em; } h2 { font-size: 1.35em; }
img, svg, video { max-width: 100%; height: auto; break-inside: avoid; }
figure { margin: 1em 0; break-inside: avoid; }
figcaption { color: #666; font: 12px ui-monospace, SFMono-Regular, Menlo, monospace; margin-bottom: 4px; }
pre { margin: 0 0 1em; background: #f5f5f5; padding: 10px 12px; border-radius: 6px; white-space: pre-wrap; font-size: 13px; }
code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
table { border-collapse: collapse; width: 100%; break-inside: auto; }
th, td { border: 1px solid #ccc; padding: 4px 8px; text-align: left; vertical-align: top; }
tr { break-inside: avoid; }
blockquote { margin-inline: 0; padding-left: 12px; border-left: 3px solid #ccc; color: #444; }
a { color: inherit; }
</style>`

function escapeHtml(text: string) {
  return text.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`)
}

// The first <title> wins, so the PDF is named after the artifact even if its HTML has its own title.
const titleTag = (title: string) => `<title>${escapeHtml(title || "Artifact")}</title>`

/** The head of the visible HTML viewer frame. Printing it keeps what the user already sees, finished charts included. */
export function viewerHead(title: string) {
  return policy + titleTag(title) + printStyles + printSupport(false)
}

// Fragment links in srcdoc otherwise resolve against the embedding app URL.
const sectionLinks = `<script>
document.addEventListener("click", event => {
  const href = event.target.closest?.("a")?.getAttribute("href")
  if (href == null || event.defaultPrevented) return
  event.preventDefault()
  if (!href.startsWith("#")) return
  if (href === "#") return window.scrollTo(0, 0)
  try {
    const target = decodeURIComponent(href.slice(1))
    const section = document.getElementById(target) || document.getElementsByName(target)[0]
    section?.scrollIntoView()
  } catch {}
})
</script>`

/** Untrusted HTML ready for a frame that uses `frameSandbox`. */
export function viewerDocument(title: string, html: string) {
  return viewerHead(title) + sectionLinks + html
}

/** A standalone page for rendered Markdown that opens the print dialog once loaded. */
export function markdownPrintDocument(title: string, markup: string) {
  return `<!doctype html><html><head><meta charset="utf-8">${policy}${titleTag(title)}${printStyles}${markdownStyles}${printSupport(true)}</head><body><article>${markup}</article></body></html>`
}

/** Rendered Markdown without interactive chrome such as copy buttons. */
export function printableMarkup(article: Element) {
  const copy = article.cloneNode(true) as Element
  copy.querySelectorAll("button").forEach(node => node.remove())
  return copy.innerHTML
}

/** Calls back once the given frame reports its print dialog closed. Returns a function that stops listening. */
export function onPrinted(frame: () => Window | null | undefined, done: () => void) {
  const listener = (event: MessageEvent) => {
    if (event.data === printedMessage && event.source && event.source === frame()) done()
  }
  addEventListener("message", listener)
  return () => removeEventListener("message", listener)
}

/** Asks the visible HTML viewer frame to print itself. */
export function printViewer(frame: HTMLIFrameElement) {
  frame.contentWindow?.postMessage(printRequest, "*")
}

/** Prints rendered Markdown through an offscreen sandboxed frame, removed once its dialog closes. */
export function printMarkdown(title: string, markup: string) {
  const frame = document.createElement("iframe")
  frame.title = "Artifact print preview"
  frame.setAttribute("sandbox", frameSandbox)
  frame.setAttribute("referrerpolicy", "no-referrer")
  frame.setAttribute("aria-hidden", "true")
  frame.tabIndex = -1
  frame.style.cssText = "position:fixed;left:-10000px;top:0;width:800px;height:600px;border:0"
  const stop = onPrinted(() => frame.contentWindow, () => remove())
  const remove = () => { stop(); frame.remove() }
  frame.srcdoc = markdownPrintDocument(title, markup)
  document.body.append(frame)
  return remove
}
