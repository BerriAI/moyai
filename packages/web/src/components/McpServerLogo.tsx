import React from "react"
import { Activity, BookOpen, FileText, Plug } from "lucide-react"
import type { GatewayMcpServer } from "@moyai/shared"
import "./integrations.css"

const BRAND_LOGOS: Record<string, string> = {
  github: "https://cdn.simpleicons.org/github",
  gitlab: "https://cdn.simpleicons.org/gitlab",
  atlassian: "https://cdn.simpleicons.org/atlassian",
  jira: "https://cdn.simpleicons.org/jira",
  confluence: "https://cdn.simpleicons.org/confluence",
  linear: "https://cdn.simpleicons.org/linear",
  sentry: "https://cdn.simpleicons.org/sentry",
  discord: "https://cdn.simpleicons.org/discord",
  postgresql: "https://cdn.simpleicons.org/postgresql",
  postgres: "https://cdn.simpleicons.org/postgresql",
  sqlite: "https://cdn.simpleicons.org/sqlite",
  mysql: "https://cdn.simpleicons.org/mysql",
  mongodb: "https://cdn.simpleicons.org/mongodb",
  redis: "https://cdn.simpleicons.org/redis",
  snowflake: "https://cdn.simpleicons.org/snowflake",
  supabase: "https://cdn.simpleicons.org/supabase",
  notion: "https://cdn.simpleicons.org/notion",
  granola: "https://www.granola.ai/favicon/favicon.svg",
  attio: "https://attio.com/favicon.ico",
  pylon: "https://cdn.prod.website-files.com/6a2c6d7ab6674379553c0824/6a2c722c1b6ec8316309587e_webclip.png",
  usepylon: "https://cdn.prod.website-files.com/6a2c6d7ab6674379553c0824/6a2c722c1b6ec8316309587e_webclip.png",
  googledrive: "https://cdn.simpleicons.org/googledrive",
  googlecalendar: "https://cdn.simpleicons.org/googlecalendar",
  gmail: "https://cdn.simpleicons.org/gmail",
  obsidian: "https://cdn.simpleicons.org/obsidian",
  brave: "https://cdn.simpleicons.org/brave",
  puppeteer: "https://cdn.simpleicons.org/puppeteer",
  playwright: "https://raw.githubusercontent.com/microsoft/playwright/2f6148bcd1a96ec687d55ce08645fc6315b1514e/packages/recorder/public/playwright-logo.svg",
  browserbase: "https://www.browserbase.com/favicon.svg",
  cloudflare: "https://cdn.simpleicons.org/cloudflare",
  docker: "https://cdn.simpleicons.org/docker",
  stripe: "https://cdn.simpleicons.org/stripe",
  shopify: "https://cdn.simpleicons.org/shopify",
  figma: "https://cdn.simpleicons.org/figma",
  hubspot: "https://cdn.simpleicons.org/hubspot",
  zapier: "https://cdn.simpleicons.org/zapier",
}

function SlackBrandMark({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <path fill="#E01E5A" d="M6 15a2 2 0 1 1-2-2h2v2zm1 0a2 2 0 1 1 4 0v5a2 2 0 1 1-4 0v-5z" />
      <path fill="#36C5F0" d="M9 6a2 2 0 1 1 2-2v2H9zm0 1a2 2 0 1 1 0 4H4a2 2 0 1 1 0-4h5z" />
      <path fill="#2EB67D" d="M18 9a2 2 0 1 1 2 2h-2V9zm-1 0a2 2 0 1 1-4 0V4a2 2 0 1 1 4 0v5z" />
      <path fill="#ECB22E" d="M15 18a2 2 0 1 1-2 2v-2h2zm0-1a2 2 0 1 1 0-4h5a2 2 0 1 1 0 4h-5z" />
    </svg>
  )
}

function hostTokens(url?: string): string[] {
  if (!url) return []
  try {
    return new URL(url).hostname.toLowerCase().split(".")
  } catch {
    return []
  }
}

function nameTokens(name: string): string[] {
  const lower = name.toLowerCase()
  return [lower.replace(/[^a-z0-9]/g, ""), ...lower.split(/[^a-z0-9]+/).filter(Boolean)]
}

function matchBrandKey(server: Pick<GatewayMcpServer, "name" | "url">): string | undefined {
  const candidates = [...hostTokens(server.url), ...nameTokens(server.name)]
  for (const token of candidates) {
    if (token === "slack" || token in BRAND_LOGOS) return token
  }
  return undefined
}

function fallbackIcon(name: string, size: number): React.ReactNode {
  const tokens = nameTokens(name)
  if (tokens.includes("lens")) return <Activity size={size} aria-hidden="true" />
  if (tokens.includes("artifacts") || tokens.includes("artifact")) return <FileText size={size} aria-hidden="true" />
  if (tokens.includes("kb")) return <BookOpen size={size} aria-hidden="true" />
  return <Plug size={size} aria-hidden="true" />
}

export function McpServerLogo({
  server,
  size = 20,
  compact = false,
}: {
  server: Pick<GatewayMcpServer, "name" | "url" | "logoUrl">
  size?: number
  compact?: boolean
}) {
  const [failedSrc, setFailedSrc] = React.useState<string>()
  const brandKey = matchBrandKey(server)
  const resolvedSrc = server.logoUrl || (brandKey ? BRAND_LOGOS[brandKey] : undefined)
  const showImage = Boolean(resolvedSrc && failedSrc !== resolvedSrc)

  if (showImage && resolvedSrc) {
    const img = (
      <img
        src={resolvedSrc}
        alt=""
        width={size}
        height={size}
        loading="lazy"
        referrerPolicy="no-referrer"
        onError={() => setFailedSrc(resolvedSrc)}
        className={compact ? "mcp-logo-img-compact" : "mcp-logo-img"}
      />
    )
    return compact
      ? <span className="mcp-logo-badge-compact" aria-hidden="true">{img}</span>
      : <span className="integration-icon integration-icon-logo" aria-hidden="true">{img}</span>
  }

  if (brandKey === "slack") {
    return compact
      ? <span className="mcp-logo-badge-compact" aria-hidden="true"><SlackBrandMark size={size} /></span>
      : <span className="integration-icon integration-icon-logo" aria-hidden="true"><SlackBrandMark size={size} /></span>
  }

  const icon = fallbackIcon(server.name, compact ? size : 19)
  return compact ? icon : <span className="integration-icon" aria-hidden="true">{icon}</span>
}
