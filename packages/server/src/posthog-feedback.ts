import { z } from "zod"
import type { Session } from "@moyai/shared"
import type { AppConfig } from "./config.js"
import type { Store } from "./db/store.js"
import { SecretBox } from "./workspace/messages.js"

const settingKey = "posthog_feedback"
const defaultHost = "https://us.i.posthog.com"
const HostSchema = z.string().trim().max(2048).transform((value, ctx) => {
  const url = URL.canParse(value) ? new URL(value) : undefined
  if (!url || url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    ctx.addIssue({ code: "custom", message: "Use an HTTPS PostHog host without a path, credentials, query or fragment." })
    return z.NEVER
  }
  return url.origin
})
const SettingsSchema = z.object({ enabled: z.boolean(), host: HostSchema })
const SettingsInputSchema = SettingsSchema.extend({ projectKey: z.string().trim().min(1).max(512).nullable().optional() }).strict()
const StoredSettingsSchema = SettingsSchema.extend({ sealedKey: z.string().nullable() })

export class PostHogFeedback {
  private readonly box: SecretBox

  constructor(
    config: Pick<AppConfig, "sessionSecret">,
    private readonly store: Pick<Store, "getSetting" | "putSetting">,
    private readonly send: typeof fetch = fetch,
  ) {
    this.box = new SecretBox(config.sessionSecret, "moyai-posthog-feedback-v1")
  }

  private async read() {
    const saved = StoredSettingsSchema.safeParse((await this.store.getSetting(settingKey))?.value)
    return saved.success ? saved.data : { enabled: false, host: defaultHost, sealedKey: null }
  }

  private key(sealedKey: string | null) {
    return this.box.open<{ projectKey: string }>(settingKey, sealedKey)?.projectKey
  }

  async view() {
    const { enabled, host, sealedKey } = await this.read()
    return { enabled, host, hasProjectKey: Boolean(this.key(sealedKey)) }
  }

  async save(input: unknown) {
    const { enabled, host, projectKey } = SettingsInputSchema.parse(input)
    const current = await this.read()
    const sealedKey = projectKey === undefined ? current.sealedKey
      : projectKey === null ? null : this.box.seal(settingKey, { projectKey })
    const hasProjectKey = Boolean(this.key(sealedKey))
    if (enabled && !hasProjectKey) {
      throw Object.assign(new Error("Enter a PostHog project API key before enabling feedback."), { statusCode: 400 })
    }
    await this.store.putSetting(settingKey, { enabled, host, sealedKey })
    return { enabled, host, hasProjectKey }
  }

  async capture(
    session: Pick<Session, "id" | "teamId" | "harnessId" | "modelId">,
    input: { expectations: string; userId: string; surface: "web" | "slack" },
  ): Promise<"sent" | "disabled" | "failed"> {
    try {
      const { enabled, host, sealedKey } = await this.read()
      const projectKey = enabled && this.key(sealedKey)
      if (!projectKey) return "disabled"
      const response = await this.send(`${host}/i/v0/e/`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(3_000),
        body: JSON.stringify({
          api_key: projectKey,
          event: "moyai_session_feedback",
          properties: {
            distinct_id: input.userId,
            $process_person_profile: false,
            expectations: input.expectations,
            surface: input.surface,
            session_id: session.id,
            team_id: session.teamId,
            harness_id: session.harnessId,
            model_id: session.modelId,
          },
        }),
      })
      void response.body?.cancel().catch(() => {})
      if (response.ok) return "sent"
    } catch {
      return "failed"
    }
    return "failed"
  }
}
