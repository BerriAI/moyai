import type { BotReach } from "@moyai/shared"

const toolsShown = 8

/** What people who can edit an automation can use through its bot. `owner` names the bot's owner when that is someone else. */
export function BotReachNote({ reach, owner }: { reach?: BotReach; owner?: string }) {
  // An older server, or a bot that is gone.
  if (!reach || (!reach.lends && !owner && !reach.tools)) {
    return <p className="management-muted share-explainer">Runs keep using the bot and its owner’s access, so other people can’t change the prompt or trigger unless they switch it to Moyai or their own bot.</p>
  }
  if (!reach.lends) {
    return owner ? <p className="management-muted share-explainer">Other people can’t change the prompt or trigger unless they switch it to Moyai or their own bot, because {owner} hasn’t set this bot up for that.</p>
      : <p className="management-muted share-explainer">Other people can run, pause and reschedule it, but can’t change the prompt or trigger, because this bot {reach.tools === "all" ? reach.github === "app" ? "can use all your connectors" : "can use all your connectors and your GitHub account" : "uses your GitHub account"}. To let them, open the bot’s settings
        and {[reach.tools === "all" && "choose Manual under Tools and pick its connectors", reach.github !== "app" && "set GitHub for automations to Moyai GitHub App"].filter(Boolean).join(", then ")}.</p>
  }
  const tools = Array.isArray(reach.tools) ? reach.tools : []
  const whose = owner ? `${owner}’s` : "your"
  return <div className="management-muted share-explainer share-reach">
    <p>Anyone who can edit this can make it use, or show them, everything the bot can reach:</p>
    <ul>
      {reach.secrets && <li>The secrets saved on the bot</li>}
      {tools.length > 0 && <li>These connector tools, through {whose} sign-in: {tools.slice(0, toolsShown).join(", ")}{tools.length > toolsShown && ` and ${tools.length - toolsShown} more`}</li>}
      <li>The Moyai GitHub App, on repositories {owner ?? "you"} can see</li>
      <li>The bot’s Slack app, instructions and memory</li>
    </ul>
    <p>That includes anything added to the bot later.</p>
  </div>
}
