import { loadConfig } from "../config.js"
import { createServer } from "../index.js"

const runnerUrl = process.env.COMMIT_TEST_RUNNER_URL!
if (process.env.COMMIT_TEST_CRASH_BEFORE_ADMISSION === "true") {
  const fetchRunner = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    if (input === `${runnerUrl}/turns` && init?.method === "POST") {
      process.kill(process.pid, "SIGKILL")
      return new Promise<Response>(() => {})
    }
    return fetchRunner(input, init)
  }
}

const server = await createServer({
  config: loadConfig({
    COMMIT_CHECKPOINT_STORAGE: "local",
    DATABASE_URL: process.env.COMMIT_TEST_DATABASE_URL,
    COMMIT_TEMPORAL_ADDRESS: process.env.COMMIT_TEST_TEMPORAL_ADDRESS,
    COMMIT_TEMPORAL_TASK_QUEUE: process.env.COMMIT_TEST_TASK_QUEUE,
    COMMIT_TEMPORAL_COMMAND_SEQUENCE_ENABLED: process.env.COMMIT_TEMPORAL_COMMAND_SEQUENCE_ENABLED,
    COMMIT_TEMPORAL_WORKFLOW_BUNDLE: process.env.COMMIT_TEST_WORKFLOW_BUNDLE,
    COMMIT_AUTH_MODE: "dev",
    COMMIT_SANDBOX_ENDPOINTS: runnerUrl,
    COMMIT_RUNNER_BIND_PRIVATE_KEY: process.env.COMMIT_RUNNER_BIND_PRIVATE_KEY,
    LITELLM_API_BASE: process.env.COMMIT_TEST_GATEWAY_URL,
    LITELLM_API_KEY: "<API_KEY>",
  }),
})
const url = await server.app.listen({ host: "127.0.0.1", port: 0 })
process.send?.({ url })
