// Inspect an inert copy: scripts cannot populate an empty shell in a sandboxed cover.
export function hasStaticMarkup(document: Document, html: string) {
  const template = document.createElement("template")
  template.innerHTML = html
  const content = template.content
  content.querySelectorAll("script, style, title, template, noscript, [hidden], input[type=hidden]").forEach(node => node.remove())
  for (const node of content.querySelectorAll<HTMLElement>("[style]")) {
    const style = node.style
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") node.remove()
  }
  return !!content.textContent?.trim() ||
    !!content.querySelector("svg :is(path, rect, circle, ellipse, line, polyline, polygon, use, image), img[src], video[poster], input")
}
