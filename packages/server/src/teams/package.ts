import { strToU8, zipSync } from "fflate"
import { colorIcon, outlineIcon } from "./icons.js"

/**
 * The Teams app package (manifest and icons) for a bot, as a ZIP Teams accepts
 * in the org app catalog or as a custom app upload.
 * The manifest ID is the bot's app ID, so each bot gets its own Teams app.
 */
export function teamsAppPackage(botAppId: string, publicUrl: string) {
  const { origin, hostname } = new URL(publicUrl)
  const manifest = {
    $schema: "https://developer.microsoft.com/en-us/json-schemas/teams/v1.25/MicrosoftTeams.schema.json",
    manifestVersion: "1.25", version: "1.0.0", id: botAppId,
    name: { short: "Moyai", full: "Moyai coding agent" },
    developer: { name: "Moyai", websiteUrl: origin, privacyUrl: origin, termsOfUseUrl: origin },
    description: { short: "Work with Moyai in Teams", full: "Message Moyai or mention it in a channel to start and steer a coding session." },
    icons: { color: "color.png", outline: "outline.png" }, accentColor: "#2563EB",
    bots: [{ botId: botAppId, supportsFiles: false, scopes: ["personal", "team", "groupChat"] }],
    validDomains: [hostname], webApplicationInfo: { id: botAppId },
    // Teams refuses an upload that asks for channel message access without declaring this (manifest 1.25+).
    supportsChannelFeatures: "tier1",
    // Lets Moyai read replies in a thread it's part of without another mention.
    authorization: { permissions: { resourceSpecific: [{ name: "ChannelMessage.Read.Group", type: "Application" }] } },
  }
  return zipSync({
    "manifest.json": strToU8(JSON.stringify(manifest, null, 2)),
    "color.png": new Uint8Array(colorIcon), "outline.png": new Uint8Array(outlineIcon),
  })
}
