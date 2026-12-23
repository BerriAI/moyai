import { isDotSession, type Session } from "@moyai/shared"

// Show the new default on existing conversations without rewriting stored titles.
export function dotTitle(session: Session, name?: string) {
  if (!isDotSession(session)) return session.title
  if (session.title === "My Buddy") return "My Dot"
  const first = name?.trim().split(/[\s@]+/)[0]?.toLowerCase()
  return first && session.title === `${first}-buddy` ? `${first}-dot` : session.title
}
