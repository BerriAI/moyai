import { useState } from "react"
import { Button } from "@/components/ui/button"
import { listBotChatHistory, type BotSummary } from "../generated/api"
import { ReadNotice, ReadState, useBotRead } from "./bot-state"

export function BotHistoryPage({ bot }: { bot: BotSummary }) {
  const [cursors, setCursors] = useState<string[]>([])
  const before = cursors.at(-1)
  const read = useBotRead(`${bot.id}:history:${before || ""}`, async signal =>
    (await listBotChatHistory({ path: { bot_id: bot.id }, query: { before, limit: 50 }, signal })).data)
  if (!read.data) return <ReadState error={read.error} retry={read.refresh} />
  const nextCursor = read.data.next_cursor
  return <div>
    <ReadNotice error={read.error} retry={read.refresh} />
    <div className="bot-section-heading"><div><h2>Web chats</h2><p>Earlier chats stay readable after a restart. New messages belong in the current chat.</p></div></div>
    {read.data.items.length ? <div className="bot-member-list">{read.data.items.map(chat =>
      <a className="bot-member-row bot-history-row" href={`#${chat.session_id}`} key={chat.session_id}>
        <div><strong>{chat.title}</strong><p><time dateTime={chat.created_at}>{new Date(chat.created_at).toLocaleString()}</time></p></div>
        <span>{chat.current ? "Current chat" : "Previous chat"}</span>
      </a>,
    )}</div> : <p>No chats yet. Open the bot’s chat to start one.</p>}
    <div className="bot-actions">
      {cursors.length > 0 && <Button variant="outline" onClick={() => setCursors(value => value.slice(0, -1))}>Newer chats</Button>}
      {nextCursor && <Button variant="outline" onClick={() => setCursors(value => [...value, nextCursor])}>Older chats</Button>}
    </div>
  </div>
}
