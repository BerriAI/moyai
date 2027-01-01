import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { AutomationScheduler } from "../routes/automations.js"
import { registerWebhookTrigger } from "../routes/integrations.js"
import { AutomationService } from "../runtime/automation-service.js"
import type { SessionOrchestrator } from "../runtime/lifecycle.js"
import type { Plugin } from "./api.js"

export interface AutomationsPlugin extends Plugin {
  scheduler: AutomationScheduler
  service: AutomationService
}

/** First-party plugin: automations and the triggers that start them. */
export function automationsPlugin(
  config: AppConfig,
  store: Store,
  orchestrator: Pick<SessionOrchestrator, "startTask">,
  scheduler = new AutomationScheduler(store, orchestrator, config.temporalEnabled),
): AutomationsPlugin {
  return {
    id: "automations",
    scheduler,
    service: new AutomationService(config, store, scheduler),
    register(moyai) {
      moyai.trigger({
        id: "cron",
        start: () => scheduler.syncAll(),
        stop: () => scheduler.stopAll(),
      })
      moyai.trigger({
        id: "webhook",
        routes: app => registerWebhookTrigger(app, config, store, scheduler),
      })
    },
  }
}
