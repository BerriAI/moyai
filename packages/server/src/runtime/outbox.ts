import type { PostgresStore, SessionCommand } from "../db/store.js"

const concurrency = 4

export function startOutbox(
  store: Pick<PostgresStore, "pendingCommands" | "dispatchCommand" | "subscribeCommands" | "isEventPushConnected">,
  send: (command: SessionCommand) => Promise<string | void>,
) {
  let pending: Promise<void> | undefined
  let dirty = false
  let closed = false
  let nextPoll = 0
  let retryAt = 0

  async function drain() {
    while (!closed && dirty) {
      dirty = false
      const commands = await store.pendingCommands()
      let next = 0
      let delivered = 0
      let failed = false
      await Promise.all(Array.from({ length: Math.min(concurrency, commands.length) }, async () => {
        while (!closed && next < commands.length) {
          const command = commands[next++]
          try {
            if (await store.dispatchCommand(command, send)) delivered++
          } catch {
            failed = true
          }
        }
      }))
      if (failed) throw new Error("Could not deliver a session command")
      if (delivered) dirty = true
    }
  }

  function wake() {
    if (closed) return
    dirty = true
    if (pending || Date.now() < retryAt) return
    pending = drain().catch(() => {
      dirty = true
      retryAt = Date.now() + 500
      console.warn("Moyai will retry pending session commands")
    }).finally(() => {
      pending = undefined
      if (dirty) wake()
    })
  }

  const unsubscribe = store.subscribeCommands(wake)
  // The durable outbox remains authoritative if a notification was missed.
  const timer = setInterval(() => {
    const now = Date.now()
    if (!dirty && store.isEventPushConnected() && now < nextPoll) return
    nextPoll = now + 5000
    wake()
  }, 500)
  timer.unref()
  wake()
  return async () => {
    closed = true
    unsubscribe()
    clearInterval(timer)
    await pending
  }
}
