const RELAY_PREFIX = "/api/internal/gateway/scripts"

// These share the user's login but are not inference. MCP in particular has its
// own relay, which applies each bot's tool selection.
const separate = /\/(?:mcp|mcp-rest)(?:\/|$)|^(?:\/v1)?\/(?:agents|skill-hub|claude-code|token|introspect)(?:\/|$)/

// Only for logins that carry the user's full gateway role. LiteLLM limits its
// own sign-in to inference routes, so that login needs no list here.
const inference = /^\/v1\/(?:audio|batches|chat\/completions|completions|embeddings|files|images|messages|models|moderations|ocr|rerank|responses|search|videos)(?:\/|$)/

/** The gateway path a script asked for, or undefined when it must not be relayed. */
export function scriptTarget(url: string, routeLimited: boolean): { path: string; search: string } | undefined {
  const [raw, ...query] = url.slice(RELAY_PREFIX.length).split("?")
  let path: string
  try {
    path = decodeURIComponent(raw)
  } catch {
    return
  }
  // Check the path as LiteLLM will read it, so encoding cannot disguise a route.
  if (!path.startsWith("/") || /[\\\p{Cc}]|\/\/|\/\.{1,2}(?:\/|$)/u.test(path) || separate.test(path)) return
  if (!routeLimited && !inference.test(path)) return
  return { path: raw, search: query.length ? "?" + query.join("?") : "" }
}
