import { loadConfig } from "../config.js"
import { createServer } from "../index.js"

const runnerUrl = process.env.MOYAI_TEST_RUNNER_URL!
if (process.env.MOYAI_TEST_CRASH_BEFORE_ADMISSION === "true") {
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
    MOYAI_CHECKPOINT_STORAGE: "local",
    DATABASE_URL: process.env.MOYAI_TEST_DATABASE_URL,
    MOYAI_TEMPORAL_ADDRESS: process.env.MOYAI_TEST_TEMPORAL_ADDRESS,
    MOYAI_TEMPORAL_TASK_QUEUE: process.env.MOYAI_TEST_TASK_QUEUE,
    MOYAI_TEMPORAL_COMMAND_SEQUENCE_ENABLED: process.env.MOYAI_TEMPORAL_COMMAND_SEQUENCE_ENABLED,
    MOYAI_TEMPORAL_WORKFLOW_BUNDLE: process.env.MOYAI_TEST_WORKFLOW_BUNDLE,
    MOYAI_AUTH_MODE: "dev",
    MOYAI_SANDBOX_ENDPOINTS: runnerUrl,
    MOYAI_RUNNER_BIND_PRIVATE_KEY: process.env.MOYAI_RUNNER_BIND_PRIVATE_KEY,
    LITELLM_API_BASE: process.env.MOYAI_TEST_GATEWAY_URL,
    LITELLM_API_KEY: "<API_KEY>",
  }),
})
const url = await server.app.listen({ host: "127.0.0.1", port: 0 })
process.send?.({ url })
