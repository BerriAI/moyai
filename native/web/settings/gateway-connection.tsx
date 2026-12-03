import { useState } from "react"
import { Link2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Textarea } from "@/components/ui/textarea"
import {
  getGatewayRegistration, getGatewayResources, pairGateway, startGatewayLogin,
  type Me, type ResourceCatalog,
} from "../generated/api"

export function GatewayConnection({ me, refresh }: { me: Me; refresh: () => Promise<void> }) {
  const [open, setOpen] = useState(false)
  const [registration, setRegistration] = useState("")
  const [catalog, setCatalog] = useState<ResourceCatalog | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const gateway = me.gateway
  if (!gateway) return null

  async function run(action: () => Promise<void>) {
    setBusy(true); setError("")
    try { await action() }
    catch (reason) { setError(String(reason)) }
    finally { setBusy(false) }
  }

  return <>
    <Button variant="ghost" className="rail-button" onClick={() => setOpen(true)}>
      <Link2 />{gateway.signed_in ? "Gateway access" : "Connect LiteLLM"}
    </Button>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>LiteLLM Gateway</DialogTitle>
          <DialogDescription>
            {gateway.signed_in
              ? `Signed in to ${gateway.context_kind === "team" ? `team ${gateway.team_id}` : "your personal context"}.`
              : gateway.paired ? "Sign in through the paired Gateway to use your models, tools and skills."
                : "An administrator needs to pair this Moyai installation with the Gateway."}
          </DialogDescription>
        </DialogHeader>
        <p className="muted">{gateway.base_url}</p>
        {gateway.paired && <Button disabled={busy} onClick={() => void run(async () => {
          const { data } = await startGatewayLogin({ body: { return_path: "/", switch_team: gateway.signed_in } })
          location.assign(data.authorize_url)
        })}>{gateway.signed_in ? "Switch Gateway team" : "Login via LiteLLM Gateway"}</Button>}
        {gateway.signed_in && <>
          <p>Your current Gateway permissions apply to every new operation.</p>
          <Button variant="outline" disabled={busy} onClick={() => void run(async () => {
            const { data } = await getGatewayResources()
            setCatalog(data)
            await refresh()
          })}>Refresh access</Button>
          {catalog && <div>
            <p>{me.models.length} models · {catalog.tools.length} MCP tools · {catalog.agents.length} agents</p>
            {catalog.notices.map(notice => <p role="status" key={notice}>{notice}</p>)}
            <p className="muted">Use / in a private conversation to select a Gateway skill.</p>
          </div>}
          {gateway.catalog_notice ? <p role="status">{gateway.catalog_notice}</p>
            : me.models.length === 0 && <p role="status">This Gateway context has no available models. Ask your Gateway administrator to grant access.</p>}
        </>}
        {me.user.role === "admin" && <>
          <Button variant="outline" disabled={busy} onClick={() => void run(async () => {
            const { data } = await getGatewayRegistration()
            setRegistration(JSON.stringify(data, null, 2))
          })}>Show registration</Button>
          {registration && <>
            <p>Approve this public registration in LiteLLM. Set the returned client ID in your Moyai deployment, then verify the connection.</p>
            <Textarea aria-label="Public Gateway registration" readOnly value={registration} rows={8} />
            <Button variant="outline" onClick={() => void run(() => navigator.clipboard.writeText(registration))}>Copy registration</Button>
          </>}
          <Button disabled={busy} onClick={() => void run(async () => {
            await pairGateway()
            await refresh()
          })}>Verify pairing</Button>
        </>}
        {error && <p role="alert" className="error">{error}</p>}
      </DialogContent>
    </Dialog>
  </>
}
