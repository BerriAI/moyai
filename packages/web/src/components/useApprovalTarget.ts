import React from "react"
import type { Approval } from "@moyai/shared"
import { api } from "../v2-api"

export function useApprovalTarget(sessionId: string | undefined, approvals: Approval[],
  initialApprovalId: string | undefined, openSession: (id: string, approvalId: string) => void) {
  const [target, setTarget] = React.useState(initialApprovalId)
  const [handled, setHandled] = React.useState(false)
  const [attempted, setAttempted] = React.useState<string>()
  function review(id: string, approvalId: string) {
    if (id === sessionId) { setHandled(false); setAttempted(undefined); setTarget(approvalId) }
    else openSession(id, approvalId)
  }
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
    void api.getSession(sessionId).then(({ approvals: current }) => {
      if (!active || current.some(item => item.id === target && item.status === "pending")) return
      setHandled(true)
      setAttempted(target)
    }).catch(() => {})
    return () => { active = false }
  }, [target, sessionId, attempted, approvals])
  return { handled, dismiss: () => setHandled(false), review, active: Boolean(target) }
}
