import pytest

from moyai_sdk import Agent, ResultMessage, RunConfig, Runner, UserError


def config(fakes, **options) -> RunConfig:
    return RunConfig(harnesses=fakes, **options)


async def test_runner_run_returns_final_output_items_and_the_pick(state, fakes):
    agent = Agent(name="coder", instructions="Keep tests green.", state=state)
    result = await Runner.run(agent, "fix the bug", run_config=config(fakes, verify="true", task_key="job"))
    assert result.final_output == "done: fix the bug" and result.input == "fix the bug" and result.last_agent is agent
    assert [item.type for item in result.new_items] == ["tool_call_item", "message_output_item"]
    assert (result.harness, result.model, result.setup, result.total_cost_usd) == (
        "Cheap",
        "small",
        "Cheap + small",
        0.25,
    )
    assert result.passed is True and "Cheap + small" in result.reason
    assert isinstance(result.raw_responses[-1], ResultMessage)
    assert agent.router.table.cell("job", "Cheap + small").to_list() == [1, 1, 0]
    assert fakes[0].tasks[-1].system_prompt == "Keep tests green."


def test_run_sync_and_mark(state, fakes):
    agent = Agent(state=state)
    result = Runner.run_sync(agent, "do it", run_config=config(fakes, task_key="job"), max_turns=7)
    assert result.passed is None and fakes[0].tasks[-1].options.max_turns == 7
    result.mark(passed=True)
    assert result.passed is True and agent.router.table.cell("job", "Cheap + small").passes == 1


async def test_run_streamed_yields_events_then_holds_the_result(state, fakes):
    streamed = Runner.run_streamed(Agent(state=state), "do it", run_config=config(fakes))
    with pytest.raises(UserError, match="stream_events"):
        _ = streamed.harness
    events = [event async for event in streamed.stream_events()]
    names = [event.name for event in events if event.type == "run_item_stream_event"]
    assert names == ["tool_called", "message_output_created"]
    assert events[1].type == "agent_updated_stream_event" and events[-1].type == "raw_response_event"
    assert streamed.is_complete and streamed.final_output == "done: do it" and streamed.harness == "Cheap"


async def test_the_agent_model_is_the_default_and_run_config_overrides_it(state, fakes):
    agent = Agent(model="big", state=state)
    assert (await Runner.run(agent, "x", run_config=config(fakes))).model == "big"
    assert (await Runner.run(agent, "x", run_config=config(fakes, model="small"))).model == "small"
    assert (await Runner.run(Agent(state=state), "x", run_config=config(fakes))).model == "small"  # "auto"
