import type { Bot } from "@moyai/shared"

/** A ready-made first bot. The message is only a draft: the person can change it before sending. */
export interface BotExample extends Pick<Bot, "name" | "avatarIcon"> { summary: string; message: string }

export const botExamples: readonly BotExample[] = [
  {
    name: "Test Bot", avatarIcon: "frog", summary: "Fixes failing tests on main",
    message: "Every morning at 9, check the tests on main. If any fail, fix them and open a PR. I want failing tests down to 0.",
  },
  {
    name: "Support Bot", avatarIcon: "owl", summary: "Answers support questions in Slack",
    message: "Answer support questions in Slack using our docs. If you're not sure, pass it to a person instead of guessing.",
  },
  {
    name: "Mobile UI Bot", avatarIcon: "bot", summary: "Finds and fixes what looks bad on phones",
    message: "Every morning at 9, look at what changed in our app yesterday and find anything that doesn't work well on a phone. Tell me what you found with screenshots, or say there's nothing. Open a PR for each fix.",
  },
]
