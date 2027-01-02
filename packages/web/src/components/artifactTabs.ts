import { sessionPath } from "../sessionRoute"

export type ArtifactTab =
  | { kind: "artifact"; id: string; name: string; path?: string }
  | { kind: "workspace"; id: string; name: string }
  | { kind: "preview"; id: string; name: string; port?: number; ports?: number[] }

export const tabKey = ({ kind, id }: ArtifactTab) => `${kind}:${id}`

export function workspaceTab(file: string): ArtifactTab {
  return { kind: "workspace", id: file, name: file.split("/").at(-1) ?? file }
}

/**
 * The path the workspace file route accepts, or undefined for a file outside the workspace.
 * A relative path stays unresolved: the harness may have run inside a checkout, not the workspace root.
 */
export function workspaceRelativePath(path: string) {
  if (!path.startsWith("/workspace/")) return
  const file = path.slice("/workspace/".length)
  if (file.length > 1024 || file.includes("\\") || file.split("/").some(part => !part || part === "." || part === "..")) return
  return file
}

export function tabHref(sessionId: string, tab: ArtifactTab) {
  return `${sessionPath(sessionId)}#${new URLSearchParams({ panel: tabKey(tab) })}`
}

export function tabFromHash(hash: string): ArtifactTab | undefined {
  const encoded = new URLSearchParams(hash.replace(/^#/, "")).get("panel")
  if (!encoded) return
  const at = encoded.indexOf(":")
  if (at < 0) return
  const kind = encoded.slice(0, at)
  const id = encoded.slice(at + 1)
  if (!id || id.length > 4096 || !["artifact", "workspace", "preview"].includes(kind)) return
  return { kind: kind as ArtifactTab["kind"], id, name: kind === "workspace" ? id.split("/").at(-1) ?? id : kind === "preview" ? "Preview" : "Attachment" }
}

/** The artifact a link opens: a page in this app, or the same page on the gateway. */
export function linkedArtifact(href: string, origin: string) {
  try {
    const url = new URL(href, origin)
    const id = url.origin === origin && /^\/artifacts\/([^/]+)\/?$/.exec(url.pathname)?.[1]
      || /^https?:$/.test(url.protocol) && /\/ui\/artifact\/?$/.test(url.pathname) && url.searchParams.get("id")
    if (id && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id)) return id.toLowerCase()
  } catch { /* Invalid link. */ }
}

export function relativeDocumentPath(href: string, file: string) {
  if (!href || href.startsWith("/") || href.startsWith("#") || /^[a-z][a-z0-9+.-]*:/i.test(href)) return
  try {
    const origin = "https://workspace.invalid"
    const url = new URL(href, `${origin}/${file.split("/").map(encodeURIComponent).join("/")}`)
    if (url.origin === origin) return decodeURIComponent(url.pathname.slice(1)) || undefined
  } catch { /* Invalid reference. */ }
}

export function previewAddress(input: string, origin: string) {
  try {
    const url = new URL(input, origin)
    if (url.origin === origin && !url.username && !url.password && !url.pathname.startsWith("/_moyai_preview/")) return url.href
  } catch { /* Invalid address. */ }
}

export function previewAccessHref(sessionId: string, previewId: string, path = "/", port?: number) {
  const query = new URLSearchParams({ path })
  if (port !== undefined) query.set("port", String(port))
  return `/api/sessions/${encodeURIComponent(sessionId)}/previews/${encodeURIComponent(previewId)}/access?${query}`
}
