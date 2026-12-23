const RELAY_PREFIX = "/api/internal/gateway/scripts"

// These share the user's login but are not inference. MCP in particular has its
// own relay, which applies each bot's tool selection.
const separate = /\/(?:mcp|mcp-rest)(?:\/|$)|^(?:\/v1)?\/(?:agents|skill-hub|claude-code|token|introspect)(?:\/|$)/

/** The gateway path a script asked for, or undefined when it must not be relayed. LiteLLM decides what counts as inference. */
export function scriptTarget(url: string): { path: string; search: string } | undefined {
  const [raw, ...query] = url.slice(RELAY_PREFIX.length).split("?")
  let path: string
  try {
    path = decodeURIComponent(raw)
  } catch {
    return
  }
  // Check the path as LiteLLM will read it, so encoding cannot disguise a route.
  if (!path.startsWith("/") || /[\\\p{Cc}]|\/\/|\/\.{1,2}(?:\/|$)/u.test(path) || separate.test(path)) return
  return { path: raw, search: query.length ? "?" + query.join("?") : "" }
}
