import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import type { FastifyRequest, FastifyReply } from "fastify"
import type { AppConfig } from "../config.js"

export interface AuthUser {
  id: string
  email: string
  name: string
  role: "admin" | "member"
  teamId: string | null
}

const COOKIE_NAME = "moyai_session"

export function signSessionToken(user: AuthUser, secret: string): string {
  const payload = Buffer.from(JSON.stringify(user)).toString("base64url")
  const sig = createHmac("sha256", secret).update(payload).digest("base64url")
  return `${payload}.${sig}`
}

export function verifySessionToken(token: string, secret: string): AuthUser | null {
  const [payload, sig] = token.split(".")
  if (!payload || !sig) return null
  const expected = createHmac("sha256", secret).update(payload).digest("base64url")
  const a = Buffer.from(sig)
  const b = Buffer.from(expected)
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null
  try {
    return JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as AuthUser
  } catch {
    return null
  }
}

export function getRequestUser(request: FastifyRequest, config: AppConfig): AuthUser | null {
  const cookie = (request.cookies as Record<string, string> | undefined)?.[COOKIE_NAME]
  if (cookie) {
    const verified = verifySessionToken(cookie, config.sessionSecret)
    if (verified) return verified
  }
  const authHeader = request.headers.authorization
  if (authHeader?.startsWith("Bearer ")) {
    const verified = verifySessionToken(authHeader.slice(7), config.sessionSecret)
    if (verified) return verified
  }
  if (config.authMode === "dev") {
    return {
      id: "user-dev",
      email: "dev@moyai.local",
      name: "Moyai Developer",
      role: "admin",
      teamId: "team-default",
    }
  }
  return null
}

export function setSessionCookie(reply: FastifyReply, user: AuthUser, config: AppConfig): string {
  const token = signSessionToken(user, config.sessionSecret)
  const csrf = randomBytes(16).toString("hex")
  reply.setCookie(COOKIE_NAME, token, {
    path: "/",
    httpOnly: true,
    sameSite: "lax",
    secure: config.publicUrl.startsWith("https://"),
    maxAge: 60 * 60 * 24 * 7,
  })
  return csrf
}

export function clearSessionCookie(reply: FastifyReply): void {
  reply.clearCookie(COOKIE_NAME, { path: "/" })
}
