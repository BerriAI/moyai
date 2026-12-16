import { randomUUID } from "node:crypto"
import type { Run } from "@moyai/shared"
import type { Store } from "../db/store.js"
import { turnWaitMs, type SecretBox, type TurnNotice } from "../workspace/messages.js"
import type { SlackTarget, SlackWorkspace } from "./workspace.js"

interface Watch {
  installation: string
  linkId: string
  target: SlackTarget
  cursor: number
  sent?: string[]
  lease?: { id: string; until: number }
}

const messages = {
  failed: "The task failed. Open the session in Moyai for details.",
  interrupted: "The task was interrupted in Moyai.",
  timeout: "This task is taking longer than expected. Check its progress in Moyai.",
  reply_unavailable: "I finished, but couldn’t reply here. Open the session in Moyai to see the result.",
}

export class SlackNotices {
  constructor(
    private store: Store,
    private box: SecretBox,
    private workspace: Pick<SlackWorkspace, "current" | "messages">,
    private publicUrl: string,
    private deliver: (installation: string, target: SlackTarget, text: string) => Promise<void>,
  ) {}

  async watch(tx: Store, runId: string, watch: Watch) {
    const key = `slack:turn:${runId}:watch`
    await tx.updateGatewayGrant(key, async () => this.box.seal(key, watch))
  }

  // The live receiver and restart recovery share a claim. Never hold a database
  // transaction while talking to Slack. A lost worker's claim expires.
  async notify(runId: string, notice: TurnNotice) {
    const key = `slack:turn:${runId}:watch`
    const id = randomUUID()
    const kind = typeof notice === "string" ? notice : `approval:${notice.approvalId}`
    let watch: Watch | null = null
    await this.store.updateGatewayGrant(key, async raw => {
      const current = this.box.open<Watch>(key, raw)
      if (!current || notice === "completed") return null
      if (current.sent?.includes(kind) || (current.lease && current.lease.until > Date.now())) return raw
      watch = current
      return this.box.seal(key, { ...current, lease: { id, until: Date.now() + 60_000 } })
    })
    if (!watch) return
    let sent = false
    try {
      if (notice !== "completed") await this.send(runId, watch, notice)
      sent = true
    } finally {
      await this.store.updateGatewayGrant(key, async raw => {
        const current = this.box.open<Watch>(key, raw)
        if (current?.lease?.id !== id) return raw
        if (sent && typeof notice === "string" && notice !== "timeout") return null
        if (sent) current.sent = [...current.sent ?? [], kind]
        delete current.lease
        return this.box.seal(key, current)
      })
    }
  }

  private async send(runId: string, watch: Watch, notice: Exclude<TurnNotice, "completed">) {
    const run = await this.store.getRun(runId)
    if (!run || (await this.workspace.current())?.installation !== watch.installation) return
    const session = await this.store.getSession(run.sessionId)
    if (!session || session.status === "archived") return
    const sender = await this.workspace.messages.linkedSender(watch.installation, session, watch.target.senderId)
    if (sender?.linkId !== watch.linkId) return
    if (typeof notice === "object") {
      const approval = await this.store.getApproval(notice.approvalId)
      if (run.finishedAt || approval?.runId !== runId || approval.status !== "pending") return
      await this.deliver(watch.installation, watch.target, `Review the pending approval in your session at ${this.publicUrl}.`)
    } else if (notice !== "timeout" || !run.finishedAt) {
      await this.deliver(watch.installation, watch.target, messages[notice])
    }
  }

  async recover(signal: AbortSignal) {
    const runs = new Map<string, Run | null>()
    for (const { key, encrypted } of await this.store.listGatewayGrants("slack:turn:")) {
      if (signal.aborted) return
      const [, , runId, kind] = key.split(":")
      if (!runs.has(runId)) runs.set(runId, await this.store.getRun(runId))
      const run = runs.get(runId)
      if (run && kind === "watch") {
        const watch = this.box.open<Watch>(key, encrypted)
        if (watch) await this.recoverRun(run, watch).catch(() => {})
      } else if (!run || run.finishedAt) {
        // Receipts and ambiguous attempts expire with the run credential.
        await this.store.updateGatewayGrant(key, async () => null)
      }
    }
  }

  private async recoverRun(run: Run, watch: Watch) {
    if (run.finishedAt) {
      if (run.status === "failed" || run.status === "interrupted") return this.notify(run.id, run.status)
      const events = await this.store.listEvents(run.sessionId, watch.cursor)
      const unavailable = events.some(event => event.runId === run.id && event.kind === "status" && event.payload.code === "reply_unavailable")
      return this.notify(run.id, unavailable ? "reply_unavailable" : "completed")
    }
    if (run.status === "waiting_approval") {
      for (const item of await this.store.listApprovals(run.sessionId)) {
        if (item.runId === run.id && item.status === "pending") await this.notify(run.id, { approvalId: item.id })
      }
    }
    if (!watch.sent?.includes("timeout") && Date.now() >= Date.parse(run.startedAt) + turnWaitMs) {
      await this.notify(run.id, "timeout")
    }
  }
}
