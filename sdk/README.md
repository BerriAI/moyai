# moyai-sdk

An agent SDK for coding tasks. You hand it a task. It picks one harness and model for that task from a table of
past results, runs it once, and learns from the verified outcome. One pick, one run. There is no checker, no second
model call, and no added latency.

If you know the OpenAI Agents SDK or the Claude Agent SDK, you already know this one. The names and shapes are the
same. The one addition is `model="auto"`, which is the default.

```bash
pip install ./sdk
```

## Quickstart

```python
import asyncio
from moyai_sdk import Agent, Runner


async def main():
    agent = Agent(name="coder", instructions="Make the smallest change that does the job.")
    result = await Runner.run(agent, "Create hello.txt containing exactly: hi")
    print(result.final_output)
    print(result.harness, result.model, result.total_cost_usd, result.reason)


asyncio.run(main())
```

```text
Created [hello.txt](/home/you/repo/hello.txt) containing exactly `hi` with no trailing newline.
Codex gpt-6.2-sol 0.0334638 Codex + GPT-6.2 Sol (max): estimate 61.5% from its global record (203/330 passed), cost $1.06, utility 0.604; next is Codex + GPT-6.1 Sol (max) at 0.590
```

The same run in the Claude Agent SDK style:

```python
import asyncio
from moyai_sdk import MoyaiAgentOptions, query


async def main():
    options = MoyaiAgentOptions(cwd=".", verify="grep -qx hi hello.txt", task_key="hello-file")
    async for message in query(prompt="Create hello.txt containing exactly: hi", options=options):
        print(message)


asyncio.run(main())
```

Both are thin fronts over one engine (`moyai_sdk/engine.py`), so they route, run, verify, and record identically.

It runs out of the box when a supported CLI is installed and has its key.

| Harness | Binary | Key | Install |
| --- | --- | --- | --- |
| `Codex` | `codex` | `OPENAI_API_KEY` or a saved `codex login` | `npm install -g @openai/codex` |
| `Claude Code` | `claude` | `ANTHROPIC_API_KEY` | `npm install -g @anthropic-ai/claude-code` |

A harness whose binary or key is missing is left out of the pool, and the reason is reported in the `init` message
and by `moyai-sdk explain`. If none can run, the error lists what each one is missing.

## OpenAI Agents SDK style

| OpenAI Agents SDK | moyai-sdk | Notes |
| --- | --- | --- |
| `Agent(name=, instructions=, model=)` | same | `model` defaults to `"auto"`. `state=` sets the router file. |
| `Runner.run(agent, input, max_turns=, run_config=)` | same | also `Runner.run_sync` and `Runner.run_streamed` |
| `RunConfig(model=...)` | same | a model set here overrides the agent's |
| `result.final_output`, `.new_items`, `.raw_responses`, `.input`, `.last_agent` | same | `raw_responses` holds the messages below |
| `result.stream_events()` | same | `raw_response_event`, `run_item_stream_event`, `agent_updated_stream_event` |

```python
from moyai_sdk import Agent, RunConfig, Runner

agent = Agent(name="coder", instructions="Fix bugs and keep tests green.")
config = RunConfig(cwd="./repo", verify="pytest -q", task_key="fix-flaky-test", max_budget_usd=5.0)

result = Runner.run_sync(agent, "Fix the flaky test in tests/test_api.py", run_config=config)
print(result.final_output, result.passed, result.harness, result.model, result.total_cost_usd)

streamed = Runner.run_streamed(agent, "Add retries to the S3 client", run_config=config)
async for event in streamed.stream_events():
    if event.type == "run_item_stream_event":
        print(event.name, event.item.raw_item)
```

## Claude Agent SDK style

| Claude Agent SDK | moyai-sdk | Notes |
| --- | --- | --- |
| `query(prompt=, options=)` | same | async iterator of messages |
| `ClaudeAgentOptions` | `MoyaiAgentOptions` | `cwd`, `model`, `system_prompt`, `permission_mode`, `max_turns`, `max_budget_usd`, `effort`, `env`, `resume` |
| `ClaudeSDKClient` | `MoyaiSDKClient` | `query()`, `receive_response()`, `async with` |
| `SystemMessage`, `AssistantMessage`, `UserMessage`, `ResultMessage` | same | `ResultMessage` adds `harness`, `model`, `effort`, `setup`, `reason`, `passed` |
| `TextBlock`, `ThinkingBlock`, `ToolUseBlock`, `ToolResultBlock` | same | |

`MoyaiSDKClient` routes the first turn. Later turns continue the same session on the same harness and model.

```python
from moyai_sdk import MoyaiAgentOptions, MoyaiSDKClient

async with MoyaiSDKClient(MoyaiAgentOptions(cwd="./repo")) as client:
    await client.query("Create a.txt containing exactly: 41")
    async for message in client.receive_response():
        print(message)
    await client.query("Now add 1 to the number in that file.")
    async for message in client.receive_response():
        print(message)
```

## Options

These are fields on `RunConfig` and `MoyaiAgentOptions`. All are optional.

| Field | What it does |
| --- | --- |
| `model` | `"auto"` (default) lets the router pick harness and model. Pin one by leaderboard name (`"GPT-6.2 Sol"`) or CLI id (`"gpt-6.2-sol"`). |
| `harness` | Pin a harness, for example `"Codex"`. With `model`, any model id the CLI accepts works, and gets its own setup. |
| `effort` | Pin the reasoning effort (`"low"` to `"max"`). |
| `verify` | A shell command run in `cwd` (exit code 0 passes) or a callable taking the `ResultMessage` and returning a bool. Sync or async. |
| `task_key` | A stable name for a repeatable job, so its history accumulates. |
| `max_budget_usd` | Only setups whose expected cost per run is at most this are picked. Claude Code also enforces it during the run. |
| `prefer` | `"quality"` (default) or `"cost"`. Cost weighs each dollar five times more heavily. |
| `models` | Restrict auto picks to these models. |
| `harnesses` | The harness drivers to choose from. Defaults to `[Codex(), ClaudeCode()]`. |
| `permission_mode` | `"acceptEdits"` (default), `"default"`, `"plan"`, or `"bypassPermissions"`. Codex maps these to its sandbox modes. |
| `cwd`, `max_turns`, `env`, `resume` | As in the Claude Agent SDK. |

## How it learns

The router only learns from outcomes it can trust.

With `verify`, the run is recorded as a pass or a fail. Without `verify`, nothing is recorded, and `result.passed`
is `None` until you call `result.mark(passed=True)` or `result.mark(passed=False)`. A harness or verify step that
raises is recorded as an infrastructure failure, which is logged but never counted against the setup, and the
exception is raised to you. Cost and minutes are recorded with each counted run and update the setup's expected
cost.

Choose `task_key` as the name of the repeatable job or task family, such as `"fix-flaky-test"` or
`"dependency-bump"`, and never the prompt text. A task key with history gets a pick for that task. A task with no
key, or a key the router has not seen, gets the best single setup by overall record. That is one fixed setup for
every new task until results come in, and the README numbers below do not apply to it.

State lives in one JSON file, `~/.moyai/sdk/router.json` by default. Set `state=` on `Agent` or
`MoyaiAgentOptions`, or the `MOYAI_SDK_STATE` environment variable, to move it. The file is created on first use
and seeded with the Terminal-Bench 4.1 leaderboard. Writes are atomic and locked, so several processes can share it.

## CLI

```bash
moyai-sdk run "Fix the flaky test in tests/test_api.py" --cwd . --verify "pytest -q" --task-key fix-flaky-test
moyai-sdk explain --task-key fix-flaky-test    # ranked setups and the reason for the first
moyai-sdk stats                                # per-setup pass rate, runs, cost
```

`run` exits 0 when the run passed or was not verified, 1 when verify failed or the harness errored, and 2 on a
usage error. `run` and `explain` take `--model`, `--harness`, `--effort`, `--max-budget-usd`, `--prefer`, and
`--state`.

```text
$ moyai-sdk explain --task-key hello-file
pick: Codex + GPT-6.2 Sol (max)
why:  Codex + GPT-6.2 Sol (max): estimate 83.7% from this task's record (1/1 passed), cost $0.89, utility 0.828; next is Codex + GPT-6.1 Sol (max) at 0.590

 #  setup                                          est.    cost  utility  from
 1  Codex + GPT-6.2 Sol (max)                     83.7%    0.89    0.828  task 1/1
 2  Codex + GPT-6.1 Sol (max)                     60.9%    1.92    0.590  global 201/330
 3  Codex + GPT-6.2 Astra (max)                   62.1%    4.27    0.578  global 205/330
 ...
```

## Adding a harness

Subclass `Harness`. Say when it can run, list its setups, and yield messages followed by one `HarnessResult`.

```python
from moyai_sdk import AssistantMessage, Harness, HarnessResult, MoyaiAgentOptions, Setup, TextBlock


class MyAgent(Harness):
    name = "My Agent"
    setups = [Setup("My Agent + small", cost=0.50, harness="My Agent", model="small")]

    def unavailable_reason(self):
        return None  # or one sentence saying what is missing

    async def run(self, task):  # task.prompt, task.setup, task.model_id, task.cwd, task.options
        yield AssistantMessage([TextBlock("working")], task.model_id)
        yield HarnessResult(result="done", total_cost_usd=0.12)


options = MoyaiAgentOptions(harnesses=[MyAgent()])
```

For a harness that is a CLI printing JSON lines, subclass `CLIHarness` as `Codex` and `ClaudeCode` do. Codex reports
token usage and no cost, so its cost is usage times the list prices in `moyai_sdk/harnesses/codex.py`. Pass
`Codex(prices={...})` to use your own. Claude Code reports cost itself.

## The router

The engine is importable on its own as `moyai_sdk.router`, and an agent's router is `agent.router`.

```python
from moyai_sdk.router import Router

router = Router.open("router.json")  # created and seeded on first use
pick = router.pick("fix-flaky-test")  # pick.setup, pick.reason, pick.ranked
router.record("fix-flaky-test", pick.setup, passed=True, cost=0.92, minutes=3.5)
router.record("fix-flaky-test", pick.setup, passed=False, failure="rate_limit")  # infra, not counted
router.record("fix-flaky-test", pick.setup, passed=False, failure="verifier_failed")  # counted as a failed trial
print(router, router.stats()[0])
```

`utility = estimated pass rate - cost_weight * expected cost`. The highest utility wins and the cheapest setup wins
ties. The estimate shrinks a task's own record toward the setup's global record, with a per-setup strength learned
from how much that setup varies across tasks. `Router(estimator=EstimatorConfig(backoff=(Level.TYPE, Level.TAGS)))`
adds task metadata levels between the two, and `Router(explore=Exploration(ExplorationPolicy.UCB))` turns on
exploration. Both are off by default.

A failed run counts against the setup unless its `failure` is an infra class. A verifier that ran to the end and
rejected the work is a failed trial: leave `failure` unset or pass `verifier_failed`. Use `verifier_crashed` only
when the verifier itself broke before giving a verdict, which is infra and is not counted. The older name
`verifier_error` covered both and is refused, so a real reward of 0 cannot be dropped by mistake.

A cost you do not have is `cost=None`, never 0. The run is still counted, and the setup's expected cost stays as it
was. A setup with no registered cost and no recorded cost has an unknown cost (`router.expected_cost(name)` is
`None`). In a pick it is charged at the highest known cost in the pool instead of being treated as free, the
candidate carries `cost_known=False`, and it is left out when `max_budget_usd` is set.

To seed from your own results, start empty and replay them:

```python
from moyai_sdk.router import Router

router = Router.from_file("router.json")
router.register("Codex + GPT-6.2 Sol (max)", cost=1.06, harness="Codex", model="GPT-6.2 Sol", effort="max")
for row in my_results:  # task, setup, passed, cost
    router.record(row.task, row.setup, row.passed, cost=row.cost)
```

`moyai_sdk.router.seeds.build_seed` builds a seed file from a leaderboard export, and
`moyai_sdk.router.harbor.HarborAdapter` maps setups to Harbor jobs and records Harbor trial results.

```python
from moyai_sdk.router import Price
from moyai_sdk.router.harbor import HarborAdapter

prices = {
    "Claude Code + Kimi K3.1 Pro (max)": Price(input=1.0, cached_input=0.5, output=4.0)
}  # your rates, USD per million tokens
harbor = HarborAdapter(router, models={"Kimi K3.1 Pro": "<provider model id>"}, prices=prices)
setup, job, reason = harbor.pick_job("fix-git")
job.argv("terminal-bench@4.1", "fix-git")  # harbor run --dataset ... --task-name ...
job.argv(path="./tasks/fix-git")  # harbor run --path ..., for a local task checkout
harbor.record_trial("fix-git", setup, trial)
```

`record_trial` counts a trial that finished with reward 0 and no exception as a failed trial. When Harbor reports
`cost_usd: null`, which it does for model ids it cannot resolve such as Fireworks-hosted models, the cost comes from
the trial's token counts (`n_input_tokens`, `n_cache_tokens`, `n_output_tokens`) and that setup's entry in
`prices`. With no entry the cost is recorded as unknown.

## Evaluator numbers

`python -m moyai_sdk.router.evaluate --pool mid8` replays the Terminal-Bench 4.1 leaderboard: build the table from
3 trials per task and setup, score on the held-out trials, over 300 splits.

| Pool | Router | Cost per trial | Best fixed setup in the comparison |
| --- | --- | --- | --- |
| `mid8` (8 setups) | 81.9% [78.0%, 85.6%] | $2.85 | GitHub Copilot + Copilot Fusion (max), 71.2% at $6.02 |
| `frontier4` (4 setups) | 76.3% [72.7%, 79.5%] | $3.49 | same |

These are replay numbers on tasks the table has already seen, across pools that include harnesses this SDK does not
ship a driver for.

## Limits

- A new task falls back to one setup, the best by overall record. Per-task picks need history under a `task_key`.
- Seeded costs are leaderboard averages per setup, so `max_budget_usd` and `prefer` act on what a setup usually
  costs on Terminal-Bench until your own runs replace them.
- The seed is a prediction, and live runs can differ from it. In one live Terminal-Bench shard routed with this
  SDK over a wide pool, the open-model picks (Kimi and similar) solved fewer tasks and cost more than their
  leaderboard record predicted: 5 of 12 tasks at $3.31 a task. Measure score and cost for a wide pool on your own
  machines before trusting the seed, and let your recorded runs replace it.
- Runs without `verify` or `mark()` teach the router nothing.
- Only Codex and Claude Code have drivers, and only for the OpenAI and Anthropic models listed in each driver. The
  seeded setups for other harnesses, and for third-party models behind Claude Code, are never picked.
- The default `permission_mode` lets the agent edit files in `cwd`. Claude Code needs `"bypassPermissions"` to run
  shell commands headlessly.
- File locking uses `fcntl`, so on Windows concurrent writers are not protected.
