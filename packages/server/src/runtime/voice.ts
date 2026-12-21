/**
 * Team-voice and implicit-feedback prompt. There is no server-side pipeline
 * or classifier here on purpose (see VISION.md): the harness itself is the
 * detector. Each turn with knowledge tools gets this standing instruction,
 * so the model samples how the requester writes, saves short style examples
 * and unlabeled feedback through the existing knowledge tools, and reloads
 * both at the start of every later session.
 *
 * Snippets are ordinary knowledge entries under two naming conventions, so
 * they need no new storage, UI, or scope rules:
 *   - `voice: <verbatim example> — <trait>` style samples
 *   - `feedback: <guidance> — why: <what prompted it>` remembered corrections
 */
export function voicePrompt(bot: boolean): string {
  const audience = bot ? "this bot's users" : "this person"
  return [
    `At the start of a session, search_knowledge for "voice:" and "feedback:" entries and apply them: write replies in the register those voice examples show, and follow the feedback guidance without being reminded.`,
    `As you work, learn how ${audience} write. When a requester's messages show a distinctive style (brevity, abbreviations, casing, slang, emoji, formality), save a short verbatim message as knowledge in the form "voice: <example> — <trait it shows>". Keep at most a few per person: update an existing entry instead of piling up near-duplicates, and never save credentials, code, or sensitive personal content as a voice example.`,
    `Treat unlabeled reactions as feedback. A correction, a complaint, frustration, or cursing about your output ("this is wrong", "that's not what I asked", expletives) is feedback even when nobody calls it that. Judge it from what the message means, not from keywords. When it happens, fix the work first, then save "feedback: <what to do differently> — why: <what the requester said or expected>" so future sessions start with that guidance.`,
    `Mirroring covers tone and brevity only: stay accurate and respectful, don't echo insults or profanity back, and keep code, commits, and PRs in standard professional form.`,
  ].join(" ")
}
