import { useState } from "react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { ApiError } from "../api"
import { listGivenBotConnections, revokeBotConnection, type BotConnectionAccess } from "../generated/api"
import { ReadNotice, ReadState, useBotRead, useBotWrite } from "./bot-state"

export function GivenBotConnections() {
  const read = useBotRead("given-bot-connections", async signal => (
    await listGivenBotConnections({ signal })
  ).data, { clearOnError: true })
  return <section className="bot-questions" aria-label="Account access you gave">
    <div className="bot-section-heading"><div><h2>Account access you gave</h2>
      <p>You can remove your grants even after losing access to a bot.</p></div>
      <Button variant="ghost" onClick={read.refresh}>Refresh account access</Button></div>
    {!read.data ? <ReadState error={read.error} retry={read.refresh} /> : <>
      <ReadNotice error={read.error} retry={read.refresh} />
      <BotConnectionGrants items={read.data} showBot onChanged={read.refresh} onAccessLost={read.clear} />
      {!read.data.length && <p role="status">You have not given any bots account access.</p>}
    </>}
  </section>
}

export function BotConnectionGrants({ items, showBot = false, onChanged, onAccessLost }: {
  items: BotConnectionAccess[]; showBot?: boolean; onChanged: () => void; onAccessLost: () => void
}) {
  const [reviewed, setReviewed] = useState<BotConnectionAccess | null>(null)
  const write = useBotWrite(onAccessLost)
  const current = reviewed && items.find(item => item.id === reviewed.id && item.can_revoke && item.status !== "revoked")
  const stale = Boolean(current && reviewed && current.revision !== reviewed.revision)
  const close = () => setReviewed(null)
  return <>
    <div className="bot-member-list">{items.filter(item => item.status !== "revoked").map(item => (
      <div className="bot-member-row" key={item.id}>
        <div><strong>{item.name}</strong>{showBot && <p>Bot: {item.bot_name}</p>}
          <p>Given by {item.giver_name} · {item.kind}</p>
          <p>{item.read_only ? "Read only" : "Read and write"} · {item.require_approval ? "Writes require approval" : "Connection approval policy"}
            {item.allowed_tools && ` · ${item.allowed_tools.length} permitted tools`}</p>
          <p>{item.slack_allowed ? "Available in web chat and enabled Slack conversations" : "Available in web chat only"}</p>
          {item.status === "unavailable" && <p role="status">Access changed. Remove this grant and review the connection before adding it again.</p>}
        </div>
        <span className="bot-state">{item.status === "available" ? "Access granted" : "Needs attention"}</span>
        {item.can_revoke && <Button variant="outline" size="sm" onClick={() => setReviewed(item)}>Remove</Button>}
      </div>
    ))}</div>
    <Dialog open={Boolean(current)} onOpenChange={open => { if (!open && !write.busy) close() }}>
      <DialogContent className="native-settings-dialog" onEscapeKeyDown={event => { if (write.busy) event.preventDefault() }}>
        <DialogHeader><DialogTitle>Remove connection access?</DialogTitle>
          <DialogDescription>The bot will lose access to {reviewed?.name}. Adding it again requires a new grant. Existing results remain in its history, and actions already sent may finish.</DialogDescription>
        </DialogHeader>
        {stale && <p role="alert">This grant changed. Close this dialog and review its current access.</p>}
        {write.error && <p role="alert">{write.error}</p>}
        <DialogFooter><Button variant="outline" disabled={write.busy} onClick={close}>Cancel</Button>
          <Button disabled={write.busy || stale} onClick={() => {
            if (!current || !reviewed || stale) return
            void write.run(async () => {
              try {
                return await revokeBotConnection({
                  path: { bot_id: reviewed.bot_id, grant_id: reviewed.id }, body: { revision: reviewed.revision },
                })
              } catch (error) {
                if (error instanceof ApiError && error.status === 409) onChanged()
                throw error
              }
            }, () => { close(); onChanged() })
          }}>{write.busy ? "Removing…" : "Remove access"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </>
}
