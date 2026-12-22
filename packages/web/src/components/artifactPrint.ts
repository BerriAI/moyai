// The sandbox isolates scripts from Moyai and blocks top navigation and forms.
// The policy restricts resource loads. Embedded images arrive as data URLs.
export const policy = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'">`

// print() inside a sandboxed frame needs allow-modals. The frame keeps an opaque origin.
export const printSandbox = "allow-scripts allow-modals"
export const printedMessage = "moyai:artifact-printed"

const printStyles = `<style>
@page { margin: 16mm; }
@media print { html, body { -webkit-print-color-adjust: exact; print-color-adjust: exact; } }
</style>`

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

// Wait for images and a beat for scripted charts, then open the browser's print dialog.
const printScript = `<script>
addEventListener("load", () => setTimeout(() => {
  print()
  parent.postMessage(${JSON.stringify(printedMessage)}, "*")
}, 400))
</script>`

function escapeHtml(text: string) {
  return text.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`)
}

/** The srcdoc of a hidden frame that prints one artifact. The title becomes the suggested PDF file name. */
export function printDocument(title: string, format: "html" | "markdown", content: string) {
  const head = policy + `<title>${escapeHtml(title || "Artifact")}</title>` + printStyles
  return format === "html"
    ? head + printScript + content
    : `<!doctype html><html><head><meta charset="utf-8">${head}${markdownStyles}${printScript}</head><body><article>${content}</article></body></html>`
}

/** Rendered Markdown without interactive chrome such as copy buttons. */
export function printableMarkup(article: Element) {
  const copy = article.cloneNode(true) as Element
  copy.querySelectorAll("button").forEach(node => node.remove())
  return copy.innerHTML
}

/** Prints through a sandboxed frame so artifact scripts never run with Moyai's origin. */
export function printArtifact(title: string, format: "html" | "markdown", content: string) {
  const frame = document.createElement("iframe")
  frame.title = "Artifact print preview"
  frame.setAttribute("sandbox", printSandbox)
  frame.setAttribute("referrerpolicy", "no-referrer")
  frame.setAttribute("aria-hidden", "true")
  frame.tabIndex = -1
  frame.style.cssText = "position:fixed;left:-10000px;top:0;width:800px;height:600px;border:0;visibility:hidden"
  const done = () => {
    removeEventListener("message", printed)
    frame.remove()
  }
  const printed = (event: MessageEvent) => {
    if (event.source === frame.contentWindow && event.data === printedMessage) done()
  }
  addEventListener("message", printed)
  frame.srcdoc = printDocument(title, format, content)
  document.body.append(frame)
  return done
}
