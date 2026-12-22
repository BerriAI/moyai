import type { PullRequestBotReview } from "@moyai/shared"

interface CheckRun { id: number; name: string; status: string; conclusion: string | null; html_url?: string | null; app?: { slug?: string } | null }
interface Comment { user: { login: string } | null; body: string | null; html_url: string }
interface Review { user: { login: string } | null }

/** Bots that report through a check run on the commit they reviewed. */
const checkBots = [
  { name: "Bugbot", check: "Cursor Bugbot", login: "cursor[bot]" },
  { name: "Veria", check: "Veria AI - PR Review", login: "veria-ai[bot]" },
]
type CheckSource = Pick<CheckRun, "name" | "app">
/** Any app can use a bot's check name, so match the app that posted it too. An app's login is its slug. */
const postedBy = (run: CheckSource, bot: typeof checkBots[number]) => run.name === bot.check && `${run.app?.slug}[bot]` === bot.login
export const isReviewBotCheck = (run: CheckSource) => checkBots.some(bot => postedBy(run, bot))

const GREPTILE = "greptile-apps[bot]"

/** Greptile has no check run. It keeps one summary comment up to date with its score and the commit it reviewed. */
function greptileReview(comments: Comment[], headSha: string): PullRequestBotReview | undefined {
  // GitHub reserves the [bot] suffix, so nobody else can post as Greptile.
  const summary = comments.filter(comment => comment.user?.login === GREPTILE && comment.body?.includes("greptile_summary")).at(-1)
  if (!summary) return
  const score = /<!-- greptile_confidence_score:(\d) -->/.exec(summary.body!)?.[1]
  const reviewed = /Last reviewed commit: .*?\/commit\/([a-f0-9]{40,64})/.exec(summary.body!)?.[1]
  return {
    name: "Greptile", url: summary.html_url, ...(score && { score: `${score}/5` }),
    // An unreadable summary is not a pass.
    state: reviewed !== headSha ? "outdated" : score === "5" ? "passed" : "findings",
  }
}

/** Each review bot's result for the head commit. Bots that never looked at the pull request are left out. */
export function reviewBots(input: { headSha: string; checkRuns: CheckRun[]; comments: Comment[]; reviews: Review[] }): PullRequestBotReview[] {
  const seen = new Set([...input.comments, ...input.reviews].map(item => item.user?.login))
  const greptile = greptileReview(input.comments, input.headSha)
  return [
    // Greptile was here but left no summary we recognize. Don't let the other bots pass without it.
    ...greptile ? [greptile] : seen.has(GREPTILE) ? [{ name: "Greptile", state: "outdated" as const }] : [],
    ...checkBots.flatMap((bot): PullRequestBotReview[] => {
      const { name, login } = bot
      const run = input.checkRuns.filter(item => postedBy(item, bot)).sort((a, b) => b.id - a.id)[0]
      if (!run) return seen.has(login) ? [{ name, state: "outdated" }] : []
      return [{
        name, ...(run.html_url && { url: run.html_url }),
        // Bugbot reports findings as "neutral", which GitHub shows in grey rather than as a failure.
        state: run.status !== "completed" ? "running" : run.conclusion === "success" ? "passed"
          : run.conclusion === "cancelled" || run.conclusion === "skipped" || run.conclusion === "stale" ? "outdated" : "findings",
      }]
    }),
  ]
}
