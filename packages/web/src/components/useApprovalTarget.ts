import React from "react"
import type { Approval } from "@moyai/shared"
import { api } from "../v2-api"

let nextTarget: { sessionId: string; approvalId: string } | undefined

export function useApprovalTarget(sessionId: string | undefined, approvals: Approval[], openSession: (id: string) => void) {
  const [target, setTarget] = React.useState(() => nextTarget?.sessionId === sessionId ? nextTarget : undefined)
  const [handled, setHandled] = React.useState(false)
  const [attempted, setAttempted] = React.useState<string>()
  function review(id: string, approvalId: string) {
    const next = { sessionId: id, approvalId }
    if (id === sessionId) { setHandled(false); setAttempted(undefined); setTarget(next) }
    else { nextTarget = next; openSession(id) }
  }
  React.useEffect(() => {
    if (!target || target.sessionId !== sessionId || attempted === target.approvalId) return
    const card = document.getElementById(`approval-${target.approvalId}`)
    if (card) {
      card.focus({ preventScroll: true })
      card.scrollIntoView({ block: "nearest" })
      setAttempted(target.approvalId)
      if (nextTarget === target) nextTarget = undefined
      return
    }
    let active = true
    void api.getSession(target.sessionId).then(({ approvals: current }) => {
      if (!active || current.some(item => item.id === target.approvalId && item.status === "pending")) return
      setHandled(true)
      setAttempted(target.approvalId)
      if (nextTarget === target) nextTarget = undefined
    }).catch(() => {})
    return () => { active = false }
  }, [target, sessionId, attempted, approvals])
  return { handled, review, active: Boolean(target) }
}
