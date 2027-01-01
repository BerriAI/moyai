import type { GatewayMcpServer, UsageAnalyticsToolDailyPoint, UsageAnalyticsToolRow } from "@moyai/shared"
import type { ToolUseCount } from "../db/store.js"

// MCP servers Moyai runs for every session, with the names people know them by.
const BUILTIN_SERVERS: Record<string, string> = {
  moyai: "Moyai GitHub tools",
  computer: "Computer",
  skills: "Skills",
  orchestration: "Orchestration",
  knowledge: "Knowledge",
  sessions: "Sessions",
  publications: "Publications",
  images: "Images",
  voice: "Voice",
  wait: "Wait",
  onepassword: "1Password",
  slack: "Slack",
  slack_files: "Slack files",
  litellm_admin: "LiteLLM admin",
}
const GATEWAY_NAMESPACE = "litellm"
/** The gateway's own tools, such as artifacts, carry no server prefix. */
const GATEWAY_OWN = { id: GATEWAY_NAMESPACE, name: "LiteLLM" }

export interface McpToolUse {
  id: string
  name: string
  source: "gateway" | "builtin"
  logoUrl?: string
}

type KnownServer = Pick<GatewayMcpServer, "name" | "logoUrl">

// The gateway prefixes tool names with the server's name, with spaces as underscores.
const prefixOf = (name: string) => name.trim().replace(/\s+/g, "_").toLowerCase()

/**
 * Which MCP server a stored tool call name belongs to. Harnesses spell MCP tools
 * `mcp__server__tool`, `server: tool` or `server · tool`, and the runner saves computer
 * calls as `Computer · tool`. Anything else is the harness's own tool.
 *
 * The server comes from the tool name alone, so every viewer gets the same groups and
 * counts. `servers`, the viewer's gateway list, only supplies a display name and a logo.
 */
export function mcpServerOfTool(toolName: string, servers: readonly KnownServer[] = []): McpToolUse | undefined {
  if (toolName === "Computer") return { id: "computer", name: BUILTIN_SERVERS.computer, source: "builtin" }
  const native = /^mcp__([A-Za-z0-9-]+(?:_[A-Za-z0-9-]+)*)__(\S+)$/.exec(toolName)
  const titled = native ? undefined : /^([A-Za-z][A-Za-z0-9_]*)(?:: | · )([A-Za-z0-9_.-]+)$/.exec(toolName)
  const namespace = (native ?? titled)?.[1].toLowerCase()
  const tool = (native ?? titled)?.[2]
  if (!namespace || !tool) return
  if (namespace !== GATEWAY_NAMESPACE) {
    const builtin = BUILTIN_SERVERS[namespace]
    // A bare `word: text` title is only trusted for servers Moyai knows.
    if (!builtin && !native) return
    return { id: namespace, name: builtin ?? namespace, source: "builtin" }
  }
  // The gateway joins server and tool with a hyphen. Splitting at the first one keeps the groups the same for every viewer.
  const dash = tool.indexOf("-")
  if (dash <= 0) return { ...GATEWAY_OWN, source: "gateway" }
  const id = tool.slice(0, dash).toLowerCase()
  const known = servers.find(server => prefixOf(server.name) === id)
  return { id, name: known?.name ?? tool.slice(0, dash), source: "gateway", ...(known?.logoUrl ? { logoUrl: known.logoUrl } : {}) }
}

interface Bucket extends Omit<UsageAnalyticsToolRow, "sessionsCount" | "usersCount" | "shareOfCalls"> {
  sessions: Set<string>
  users: Set<string>
}

function ranked(buckets: Iterable<Bucket>): UsageAnalyticsToolRow[] {
  const rows = [...buckets]
  const total = rows.reduce((sum, row) => sum + row.callsCount, 0)
  return rows
    .map(({ sessions, users, ...row }) => ({
      ...row,
      sessionsCount: sessions.size,
      usersCount: users.size,
      shareOfCalls: total > 0 ? row.callsCount / total : 0,
    }))
    .sort((a, b) => b.callsCount - a.callsCount || b.sessionsCount - a.sessionsCount || a.name.localeCompare(b.name))
}

/**
 * Ranks MCP servers and skills, and counts each per day, from per-session tool call and skill load counts.
 * Counts for sessions or days outside the view are ignored.
 */
export function rankToolUse(
  counts: readonly ToolUseCount[],
  userBySession: ReadonlyMap<string, string>,
  dateKeys: readonly string[],
  servers: readonly KnownServer[] = [],
): { mcps: UsageAnalyticsToolRow[]; skills: UsageAnalyticsToolRow[]; daily: UsageAnalyticsToolDailyPoint[] } {
  const mcps = new Map<string, Bucket>()
  const skills = new Map<string, Bucket>()
  const days = new Map(dateKeys.map(date => [date, { mcpCalls: {} as Record<string, number>, skillLoads: {} as Record<string, number> }]))
  for (const { sessionId, kind, name, day, count } of counts) {
    const userId = userBySession.get(sessionId)
    const point = days.get(day)
    if (userId === undefined || !point || count <= 0) continue
    const server = kind === "tool_call" ? mcpServerOfTool(name, servers) : undefined
    if (kind === "tool_call" && !server) continue
    const into = server ? mcps : skills
    // A connector can share a name with a server Moyai runs, such as Slack.
    const key = server ? (server.source === "builtin" ? `builtin:${server.id}` : server.id) : name
    const bucket = into.get(key) ?? {
      key, ...(server ?? { id: name, name }), callsCount: 0, sessions: new Set<string>(), users: new Set<string>(),
    }
    bucket.callsCount += count
    bucket.sessions.add(sessionId)
    bucket.users.add(userId)
    into.set(key, bucket)
    const perDay = server ? point.mcpCalls : point.skillLoads
    perDay[key] = (perDay[key] ?? 0) + count
  }
  const seenMcps = new Set<string>()
  const seenSkills = new Set<string>()
  const daily = dateKeys.map(date => {
    const point = days.get(date)!
    for (const key of Object.keys(point.mcpCalls)) seenMcps.add(key)
    for (const key of Object.keys(point.skillLoads)) seenSkills.add(key)
    return { date, ...point, mcpsToDate: seenMcps.size, skillsToDate: seenSkills.size }
  })
  return { mcps: ranked(mcps.values()), skills: ranked(skills.values()), daily }
}
