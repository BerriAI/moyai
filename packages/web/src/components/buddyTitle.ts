import { isDotSession, type Session } from "@moyai/shared"

// Show the new default on existing conversations without rewriting stored titles.
export function buddyTitle(session: Session, name?: string) {
  if (!isDotSession(session)) return session.title
  if (session.title === "My Dot") return "My Buddy"
  const first = name?.trim().split(/[\s@]+/)[0]?.toLowerCase()
  return first && session.title === `${first}-dot` ? `${first}-buddy` : session.title
}
