import { randomUUID } from "node:crypto"
import { z } from "zod"

type Send = (path: string, init: RequestInit) => Promise<Response>

const KEY_MINUTES = 60
const REUSE_MS = (KEY_MINUTES - 10) * 60_000
const profile = z.object({ user_info: z.object({ user_id: z.string().min(1) }) })
const issuedKey = z.object({
  key: z.string().min(1), user_id: z.string(), team_id: z.string().nullish(), allowed_routes: z.array(z.string()),
})

const refused = () => Object.assign(
  new Error("LiteLLM did not issue an inference-only key for this user, so scripts can only call chat, embedding, image and transcription routes. Ask a gateway admin to let this user, or members of their team, create keys."),
  { statusCode: 403 },
)

/**
 * Short-lived virtual keys that LiteLLM itself limits to inference routes. A
 * login that carries the user's full gateway role is never used for a route
 * Moyai does not recognize, and new inference endpoints need no list here.
 * Keys stay in this process; the relay still authorizes the run on every call.
 */
export class InferenceKeys {
  private readonly keys = new Map<string, { until: number; key: Promise<string> }>()

  get(owner: string, teamId: string | null, send: Send): Promise<string> {
    const now = Date.now()
    for (const [id, entry] of this.keys) if (entry.until <= now) this.keys.delete(id)
    const saved = this.keys.get(owner)
    if (saved) return saved.key
    const key = this.issue(teamId, send)
    this.keys.set(owner, { until: now + REUSE_MS, key })
    key.catch(() => this.forget(owner, key))
    return key
  }

  forget(owner: string, key: Promise<string>) {
    if (this.keys.get(owner)?.key === key) this.keys.delete(owner)
  }

  private async issue(teamId: string | null, send: Send): Promise<string> {
    const signal = AbortSignal.timeout(10_000)
    const read = async (path: string, init: RequestInit = {}) => {
      const response = await send(path, { ...init, signal })
      if (response.ok) return response.json().catch(() => null)
      await response.body?.cancel()
      throw refused()
    }
    // LiteLLM leaves an admin's key without an owner unless the request names one.
    // admin_mcp omits the gateway-wide key list from an admin's response.
    const user = profile.safeParse(await read("/user/info?admin_mcp=true").catch(() => read("/user/info")))
    if (!user.success) throw refused()
    const userId = user.data.user_info.user_id
    const post = (path: string, body: object) => read(path, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    })
    const response = await post("/key/generate", {
      key_type: "llm_api", duration: `${KEY_MINUTES}m`, key_alias: `moyai-scripts-${randomUUID()}`,
      user_id: userId, ...(teamId && { team_id: teamId }),
    })
    const issued = issuedKey.safeParse(response)
    // An older gateway or its default key settings can grant more than was asked for.
    if (issued.success && issued.data.user_id === userId && (issued.data.team_id ?? null) === teamId &&
      issued.data.allowed_routes.length === 1 && issued.data.allowed_routes[0] === "llm_api_routes") return issued.data.key
    const key = z.object({ key: z.string().min(1) }).safeParse(response)
    if (key.success) await post("/key/delete", { keys: [key.data.key] }).catch(() => {})
    throw refused()
  }
}
