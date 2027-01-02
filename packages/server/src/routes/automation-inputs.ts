import { z } from "zod"
import { ReasoningEffortSchema } from "@moyai/shared"

/** Shared by the in-session orchestration tools and the external management tools. */
export const createAutomationInput = {
  name: z.string().trim().min(1).max(160).describe("Short descriptive name for the automation."),
  prompt: z.string().trim().min(1).describe("Self-contained instructions to run on each trigger. Each run starts in an empty sandbox and can message only sessions it creates itself: it cannot see this session's files or unpushed commits, or steer this session or its children. Name pushed branches, PR or issue numbers, not session IDs or local commits, and say where a run records progress for the next one."),
  conditionScript: z.string().trim().min(1).max(8192).nullable().optional().describe("Optional bash script run in the sandbox before the agent starts. Exit 0 runs the agent; any other exit skips the run without an LLM call."),
  triggerType: z.enum(["cron", "webhook"]).optional().describe("Trigger type: 'cron' (default) or 'webhook'."),
  cronExpression: z.string().trim().min(1).optional().describe("Five-field cron expression, e.g. '0 9 * * 1-5' for weekdays at 9am."),
  timezone: z.string().trim().min(1).optional().describe("IANA timezone for cron, e.g. 'America/Los_Angeles' or 'UTC' (default 'UTC')."),
  webhookProvider: z.enum(["slack", "webhook", "github"]).optional().describe("Required when triggerType is 'webhook'. 'github' runs on Moyai GitHub App events for triggerFilter.repository."),
  triggerFilter: z.object({
    channelId: z.string().trim().min(1).optional().describe("Optional Slack channel ID to scope this trigger."),
    eventType: z.string().trim().min(1).optional().describe("Optional event type filter. For GitHub, a comma-separated list of event or event.action names, e.g. 'pull_request.opened, pull_request_review.submitted, check_suite.completed'."),
    textContains: z.string().trim().min(1).optional().describe("Optional case-insensitive text substring filter."),
    repository: z.string().trim().regex(/^[\w-]+\/[\w.-]+$/).optional().describe("GitHub owner/name repository. Required for GitHub triggers."),
  }).nullable().optional().describe("Optional filter to scope Slack, webhook or GitHub events instead of matching all events."),
  botId: z.string().trim().min(1).nullable().optional().describe("Optional enabled bot ID to run the automation with."),
  harnessId: z.string().trim().min(1).optional().describe("Harness for each run, e.g. 'claude-code' or 'codex' (default: this session's harness, or the default harness outside a session). Ignored with botId, since a bot brings its own."),
  modelId: z.string().trim().min(1).max(512).nullable().optional().describe("Gateway model ID for each run (default: the workspace default model). Ignored with botId, since a bot brings its own."),
  reasoningEffort: ReasoningEffortSchema.nullable().optional().describe("Reasoning effort for each run's model (default: the model's own default). Ignored with botId, since a bot brings its own."),
  maxConcurrency: z.number().int().min(1).optional().describe("Max concurrent runs (default 1)."),
  enabled: z.boolean().optional().describe("Whether the automation starts active (default true)."),
}

export const updateAutomationInput = {
  id: z.string().trim().min(1).describe("Automation ID from list_automations or create_automation."),
  name: z.string().trim().min(1).max(160).optional(),
  prompt: z.string().trim().min(1).optional(),
  conditionScript: z.string().trim().min(1).max(8192).nullable().optional().describe("Bash script run in the sandbox before the agent starts; exit 0 runs the agent, any other exit skips the run. Null removes it."),
  triggerType: z.enum(["cron", "webhook"]).optional(),
  cronExpression: z.string().trim().min(1).nullable().optional(),
  timezone: z.string().trim().min(1).optional(),
  webhookProvider: z.enum(["slack", "webhook", "github"]).nullable().optional(),
  triggerFilter: z.object({
    channelId: z.string().trim().min(1).optional(),
    eventType: z.string().trim().min(1).optional(),
    textContains: z.string().trim().min(1).optional(),
    repository: z.string().trim().regex(/^[\w-]+\/[\w.-]+$/).optional(),
  }).nullable().optional(),
  botId: z.string().trim().min(1).nullable().optional(),
  harnessId: z.string().trim().min(1).optional().describe("Harness for each run. Ignored while a bot is set."),
  modelId: z.string().trim().min(1).max(512).nullable().optional().describe("Gateway model ID for each run. Null uses the workspace default model. Ignored while a bot is set."),
  reasoningEffort: ReasoningEffortSchema.nullable().optional().describe("Reasoning effort for each run's model. Null uses the model's default. Ignored while a bot is set."),
  maxConcurrency: z.number().int().min(1).optional(),
  enabled: z.boolean().optional(),
  expectedUpdatedAt: z.string().optional().describe("The updatedAt list_automations returned. Needed when changing what someone else's automation does."),
}
