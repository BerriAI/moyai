import type { LucideIcon } from "lucide-react"
import type { UsageAnalyticsToolRow } from "@moyai/shared"
import liteLLMBlue from "../assets/litellm-logo-blue.png"
import liteLLMWhite from "../assets/litellm-logo-white.png"
import moyaiMark from "../assets/moyai-mark-184.png"
import { filterUsageTools, monogram, usageToolLogo, type UsageToolKind } from "../usageTools"
import { EmptyState } from "./ManagementUI"
import { ConnectorIcon } from "./Mention"

const LOGO_SIZE = 18

export function ToolLogo({ row, kind, size = LOGO_SIZE }: { row: UsageAnalyticsToolRow; kind: UsageToolKind; size?: number }) {
  const logo = usageToolLogo(row, kind)
  if (logo.type === "moyai") return <img src={moyaiMark} width={size} height={size} alt="" />
  if (logo.type === "litellm") return <>
    {/* The wordmark's square mark is its left end. */}
    <img className="moyai-brand-mark-dark an-tool-logo-mark" src={liteLLMWhite} width={size} height={size} alt="" />
    <img className="moyai-brand-mark-light an-tool-logo-mark" src={liteLLMBlue} width={size} height={size} alt="" />
  </>
  return <ConnectorIcon name={logo.name} logoUrl={logo.logoUrl} size={size}
    fallback={<span className="an-tool-monogram">{monogram(row.name)}</span>} />
}

/** MCP servers or skills, most used first. */
export function UsageToolsTable({ rows, search, kind, icon, note }: {
  /** Every row of the period. `search` narrows what is listed. */
  rows: UsageAnalyticsToolRow[]
  search: string
  kind: UsageToolKind
  icon: LucideIcon
  note: string
}) {
  const mcp = kind === "mcp"
  if (rows.length === 0) return <EmptyState
    icon={icon}
    title={mcp ? "No MCP tool calls in this period" : "No skill loads in this period"}
    description={note}
  />
  const all = rows
  rows = filterUsageTools(all, search)
  if (rows.length === 0) return <EmptyState
    icon={icon}
    title={mcp ? "No MCP servers match your search" : "No skills match your search"}
    description={`${all.length.toLocaleString("en-US")} ${mcp ? "MCP servers" : "skills"} were used in this period. Clear the search to see them.`}
  />
  const top = Math.max(...all.map(row => row.callsCount))
  const rank = new Map(all.map((row, index) => [row.key, index + 1]))
  return (
    <>
      <div className="an-table-scroll">
        <table className="an-table an-tools-table">
          <thead>
            <tr>
              <th>{mcp ? "MCP server" : "Skill"}</th>
              <th className="num">{mcp ? "Calls" : "Loads"}</th>
              <th className="num">Sessions</th>
              <th className="num">Users</th>
              <th className="num">Share</th>
              <th className="an-tool-bar-col" aria-hidden />
            </tr>
          </thead>
          <tbody>
            {rows.map(row => (
              <tr key={row.key}>
                <td>
                  <div className="an-tool-cell">
                    <span className="an-tool-rank">{rank.get(row.key)}</span>
                    <span className="an-tool-logo"><ToolLogo row={row} kind={kind} /></span>
                    <span className="an-tool-name">{row.name}</span>
                    {row.source === "builtin" && <span className="an-area-pill">Built in</span>}
                  </div>
                </td>
                <td className="num strong">{row.callsCount.toLocaleString("en-US")}</td>
                <td className="num">{row.sessionsCount.toLocaleString("en-US")}</td>
                <td className="num">{row.usersCount.toLocaleString("en-US")}</td>
                <td className="num">{(row.shareOfCalls * 100).toFixed(1)}%</td>
                <td className="an-tool-bar-col">
                  <span className="an-size-bar" aria-hidden>
                    <span className="an-size-seg an-tool-bar-fill" style={{ width: `${(row.callsCount / top) * 100}%` }} />
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="an-empty-note an-tool-note">{note}</p>
    </>
  )
}
