import {
  si1password, siAirtable, siAsana, siAtlassian, siBox, siBrave, siCloudflare, siConfluence, siDatadog, siDiscord, siDocker, siDropbox,
  siElastic, siFigma, siFirebase, siGitlab, siGithub, siGmail, siGooglecalendar, siGoogledrive, siGrafana, siHubspot,
  siHuggingface, siIntercom, siJira, siLinear, siMailchimp, siMiro, siMongodb, siNeon, siNotion, siPagerduty, siPaypal,
  siPerplexity, siPosthog, siPostgresql, siPrisma, siSentry, siShopify, siSnowflake, siSquare, siStripe, siSupabase,
  siTrello, siVercel, siWix, siZapier, siZendesk, type SimpleIcon,
} from "simple-icons"

// Bundled so brand logos never depend on a third-party host at runtime. Slugs
// are simple-icons slugs; the gateway may name more than we ship, and those
// fall back to a plug icon.
const icons: SimpleIcon[] = [
  si1password, siAirtable, siAsana, siAtlassian, siBox, siBrave, siCloudflare, siConfluence, siDatadog, siDiscord, siDocker, siDropbox,
  siElastic, siFigma, siFirebase, siGitlab, siGithub, siGmail, siGooglecalendar, siGoogledrive, siGrafana, siHubspot,
  siHuggingface, siIntercom, siJira, siLinear, siMailchimp, siMiro, siMongodb, siNeon, siNotion, siPagerduty, siPaypal,
  siPerplexity, siPosthog, siPostgresql, siPrisma, siSentry, siShopify, siSnowflake, siSquare, siStripe, siSupabase,
  siTrello, siVercel, siWix, siZapier, siZendesk,
]
const bySlug = new Map(icons.map(icon => [icon.slug, icon]))

const slug = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, "")

/** The bundled brand icon for a gateway icon slug, or a connector name as a fallback key. */
export function brandIcon(iconSlug?: string, name?: string): SimpleIcon | undefined {
  return (iconSlug && bySlug.get(slug(iconSlug))) || (name ? bySlug.get(slug(name)) : undefined)
}

/** Brand color, except near-black brands follow the theme so they stay visible on dark backgrounds. */
export function brandFill(icon: SimpleIcon): string {
  const [r, g, b] = [0, 2, 4].map(i => parseInt(icon.hex.slice(i, i + 2), 16))
  return 0.299 * r + 0.587 * g + 0.114 * b < 70 ? "currentColor" : "#" + icon.hex
}
