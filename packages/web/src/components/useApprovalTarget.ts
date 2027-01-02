import React from "react"
import type { Approval } from "@moyai/shared"
import { api } from "../v2-api"

export function useApprovalTarget(sessionId: string | undefined, approvals: Approval[],
  initialApprovalId: string | undefined) {
  const [target] = React.useState(initialApprovalId)
  const [handled, setHandled] = React.useState(false)
  const [attempted, setAttempted] = React.useState<string>()
  React.useEffect(() => {
    if (!target || !sessionId || attempted === target) return
    const card = document.getElementById(`approval-${target}`)
    if (card) {
      card.focus({ preventScroll: true })
      card.scrollIntoView({ block: "nearest" })
      setAttempted(target)
      return
    }
    let active = true
    // Only the approvals are read, so the conversation's events stay on the server.
    void api.getSession(sessionId, true).then(({ approvals: current }) => {
      if (!active || current.some(item => item.id === target && item.status === "pending")) return
      setHandled(true)
      setAttempted(target)
    }).catch(() => {})
    return () => { active = false }
  }, [target, sessionId, attempted, approvals])
  return { handled, dismiss: () => setHandled(false), active: Boolean(target) }
}
