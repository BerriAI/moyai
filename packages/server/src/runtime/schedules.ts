import { ScheduleAlreadyRunning, ScheduleNotFoundError, ScheduleOverlapPolicy, type Client } from "@temporalio/client"
import { Cron, CronPattern } from "croner"
import type { PostgresStore } from "../db/store.js"
import { scheduledAutomation } from "./session-workflow.js"

// Use Croner's parsed values for aliases, steps and Sunday 0/7. Temporal
// requires a seventh (year) field when the expression starts with seconds.
function field(values: number[], offset = 0) {
  if (values.every(Boolean)) return "*"
  return values.flatMap((value, index) => value ? [index + offset] : []).join(",")
}

export function scheduleExpressions(expression: string) {
  if (/^\d{4}-\d{2}-\d{2}T/.test(expression)) {
    const cron = new Cron(expression, { paused: true })
    const next = cron.nextRun(new Date(0))
    cron.stop()
    if (!next) return []
    return [[next.getSeconds(), next.getMinutes(), next.getHours(), next.getDate(), next.getMonth() + 1, "*", next.getFullYear()].join(" ")]
  }
  const pattern = new CronPattern(expression)
  const time = [field(pattern.second), field(pattern.minute), field(pattern.hour)].join(" ")
  const month = field(pattern.month, 1)
  const weekday = field(pattern.dayOfWeek)
  // Narrow last-day candidates to 28-31: every month's last day falls in that window.
  // Using "*" would wake the workflow every day; AutomationScheduler.fire discards the
  // non-last days anyway, but firing 28× more often wastes Temporal schedule capacity.
  // When L is combined with a wildcard/full range (e.g. L,* or L,1-31), field() already
  // returns "*" and no narrowing is possible or needed. Otherwise, build the union of any
  // explicit calendar days with {28,29,30,31} and deduplicate via Set so expressions like
  // L,28 or L,30-31 do not emit duplicates that would produce an invalid Temporal DOM.
  const day = pattern.lastDayOfMonth
    ? (() => {
        const explicit = field(pattern.day, 1)
        if (explicit === "*") return "*"
        const days = new Set([...pattern.day.flatMap((v, i) => v ? [i + 1] : []), 28, 29, 30, 31])
        return [...days].sort((a, b) => a - b).join(",")
      })()
    : field(pattern.day, 1)
  if (!pattern.starDOM && !pattern.starDOW) {
    // Croner combines the day fields with OR. Temporal combines them with AND.
    return [`${time} * ${month} ${weekday} *`, `${time} ${day} ${month} * *`]
  }
  return [`${time} ${day} ${month} ${weekday} *`]
}

export function startScheduleRelay(client: Client, taskQueue: string, store: PostgresStore) {
  async function sync(id: string) {
    const scheduleId = `${taskQueue}:automation:${id}`
    const handle = client.schedule.getHandle(scheduleId)
    await store.applySchedule(id, async auto => {
      if (!auto || auto.triggerType !== "cron" || !auto.cronExpression) {
        try {
          await handle.delete()
        } catch (error) {
          if (!(error instanceof ScheduleNotFoundError)) throw error
        }
        return
      }
      const desired = {
        spec: {
          cronExpressions: scheduleExpressions(auto.cronExpression),
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        },
        action: {
          type: "startWorkflow" as const, workflowType: scheduledAutomation, taskQueue,
          workflowId: scheduleId, args: [id, auto.updatedAt] as [string, string],
        },
        state: { paused: !auto.enabled },
        // The scheduled workflow only admits a task. Postgres enforces the
        // configured concurrency across the entire turn, including approvals.
        policies: { overlap: ScheduleOverlapPolicy.ALLOW_ALL },
      }
      try {
        await client.schedule.create({ scheduleId, ...desired })
      } catch (error) {
        if (!(error instanceof ScheduleAlreadyRunning)) throw error
        await handle.update(() => desired)
      }
    })
  }

  let pending: Promise<void> | undefined
  let stopping = false
  async function relay() {
    for (const id of await store.pendingSchedules()) {
      if (stopping) break
      try {
        await client.connection.withDeadline(Date.now() + 5000, () => sync(id))
      } catch (error) {
        console.warn(`Moyai will retry syncing schedule ${id}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }
  const timer = setInterval(() => {
    if (!pending) pending = relay().catch(error => console.warn(`Could not load pending schedules: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => { pending = undefined })
  }, 1000)
  return async () => {
    stopping = true
    clearInterval(timer)
    await pending
  }
}
