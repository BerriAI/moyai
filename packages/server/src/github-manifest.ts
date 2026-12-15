import { randomBytes } from "node:crypto"
import { z } from "zod"
import { GitHubOAuthSettingsSchema } from "@moyai/shared"
import { signInEndpoint } from "./gateway/url.js"
import { GitHubAccessError, type GitHubCredentials } from "./github-settings.js"

export const manifestCallback = "/api/github/settings/manifest/callback"
export const manifestLifetime = 3600

const Registration = z.object({
  revision: z.string(),
  organization: z.string().trim().max(39).regex(/^(?:[a-z\d]+(?:-[a-z\d]+)*)?$/i),
  githubMcp: z.boolean().default(false),
}).strict()
type RegistrationFlow = z.infer<typeof Registration> & { state: string; expires: number }

const Callback = z.object({ code: z.string().regex(/^[\w-]{1,256}$/), state: z.string() })
const CreatedApp = z.object({
  owner: z.object({ login: z.string(), type: z.enum(["Organization", "User"]) }),
  slug: z.string().regex(/^[\w-]+$/),
  client_id: z.string(),
  client_secret: z.string(),
})

export class GitHubManifest {
  constructor(
    private readonly credentials: GitHubCredentials,
    private readonly fetcher: typeof fetch,
    private readonly now: () => number,
  ) {}

  async begin(userId: string, body: unknown) {
    const input = Registration.safeParse(body)
    if (!input.success) throw new GitHubAccessError("Enter a GitHub organization name or leave it blank for a personal account.", 400)
    await this.credentials.checkEdit(input.data.revision)
    const callback = signInEndpoint(this.credentials.callbackUrl, "MOYAI_PUBLIC_URL")
    const origin = new URL(callback).origin
    const state = randomBytes(32).toString("base64url")
    const flow = this.credentials.values.seal(`manifest:${userId}`, {
      ...input.data, state, expires: this.now() + manifestLifetime * 1000,
    })
    const owner = input.data.organization ? `/organizations/${input.data.organization}` : ""
    return {
      flow,
      url: `https://github.com${owner}/settings/apps/new?state=${state}`,
      manifest: {
        url: origin,
        redirect_url: origin + manifestCallback,
        callback_urls: [callback],
        setup_url: `${origin}/?github=installed`,
        public: false,
        hook_attributes: { active: false },
        default_permissions: { contents: "write", pull_requests: "write" },
      },
    }
  }

  async finish(userId: string, cookie: string | undefined, query: unknown) {
    const flow = this.credentials.values.open<RegistrationFlow>(`manifest:${userId}`, cookie)
    const result = Callback.safeParse(query)
    if (!flow || !result.success || result.data.state !== flow.state || flow.expires <= this.now()) {
      throw new GitHubAccessError("Invalid or expired GitHub App registration.", 400)
    }
    // Check before exchanging the single-use code. The atomic save checks again.
    await this.credentials.checkEdit(flow.revision)
    const response = await this.fetcher(`https://api.github.com/app-manifests/${result.data.code}/conversions`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000),
      headers: { accept: "application/vnd.github+json", "user-agent": "Moyai" },
    })
    if (!response.ok) throw new GitHubAccessError("GitHub App registration failed.")
    // Personal authorization only needs the OAuth client. Discard the generated
    // installation key and webhook secret before persisting the registration.
    const app = CreatedApp.parse(await response.json())
    const expectedOwner = flow.organization
      ? app.owner.type === "Organization" && app.owner.login.toLowerCase() === flow.organization.toLowerCase()
      : app.owner.type === "User"
    if (!expectedOwner) throw new GitHubAccessError("GitHub returned a different app owner.", 400)
    const settings = GitHubOAuthSettingsSchema.parse({
      mode: "oauth", clientType: "github_app", appSlug: app.slug,
      clientId: app.client_id, clientSecret: app.client_secret, githubMcp: flow.githubMcp,
    })
    await this.credentials.save({ settings, revision: flow.revision })
  }
}
