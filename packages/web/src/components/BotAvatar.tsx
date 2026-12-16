import { Bot as BotIcon, Code2, ShieldCheck, Sparkles, Terminal, Workflow } from "lucide-react"
import type { Bot } from "@moyai/shared"

export const BOT_ICONS = { bot: BotIcon, code: Code2, terminal: Terminal, shield: ShieldCheck, sparkles: Sparkles, workflow: Workflow }
export const BOT_COLORS = ["violet", "blue", "teal", "amber", "rose", "slate"] as const
export function BotAvatar({ bot }: { bot: Pick<Bot, "avatarIcon" | "avatarColor"> }) {
  const Icon = BOT_ICONS[bot.avatarIcon] ?? BotIcon
  return <span className={`bot-avatar bot-color-${bot.avatarColor ?? "violet"}`} aria-hidden="true"><Icon size={21} strokeWidth={1.6} /></span>
}
