import pytest

from moyai_sdk import (
    CLINotFoundError,
    MoyaiAgentOptions,
    MoyaiSDKClient,
    NoSetupsError,
    ResultMessage,
    Setup,
    SystemMessage,
    UnknownNameError,
    UserError,
    query,
)
from moyai_sdk.engine import UNKEYED, open_router


async def run(prompt="do it", **options) -> list:
    return [message async for message in query(prompt=prompt, options=MoyaiAgentOptions(**options))]


def cell(state, task, setup):
    return open_router(state).table.cell(task, setup).to_list()


async def test_query_yields_init_then_messages_then_a_result_naming_the_pick(state, fakes):
    init, tool, text, result = await run(state=state, harnesses=fakes)
    assert isinstance(init, SystemMessage) and init.data["setup"] == "Cheap + small"
    assert tool.content[0].name == "Bash" and text.content[0].text == "done: do it"
    assert isinstance(result, ResultMessage) and result.result == "done: do it"
    assert (result.harness, result.model, result.setup, result.total_cost_usd) == (
        "Cheap",
        "small",
        "Cheap + small",
        0.25,
    )
    assert result.reason == init.data["reason"] and "Cheap + small" in result.reason
    assert result.session_id == "session-1" and result.duration_ms >= 0


async def test_an_unverified_run_teaches_nothing_until_marked(state, fakes):
    result = (await run(state=state, harnesses=fakes, task_key="job"))[-1]
    assert result.passed is None and cell(state, "job", "Cheap + small") == [0, 0, 0]
    result.mark(passed=False)
    assert result.passed is False and cell(state, "job", "Cheap + small") == [0, 1, 0]
    with pytest.raises(UserError, match="already recorded"):
        result.mark(passed=True)


@pytest.mark.parametrize(("command", "passed"), [("test -f made.txt", True), ("test -f missing.txt", False)])
async def test_a_verify_command_decides_and_records_the_outcome(state, fakes, tmp_path, command, passed):
    (tmp_path / "made.txt").write_text("x")
    result = (await run(state=state, harnesses=fakes, cwd=tmp_path, verify=command, task_key="job"))[-1]
    assert result.passed is passed
    assert cell(state, "job", "Cheap + small") == [int(passed), 1, 0]


async def test_a_verify_callable_sees_the_result_and_may_be_async(state, fakes):
    async def said_done(result):
        return result.result.startswith("done")

    assert (await run(state=state, harnesses=fakes, verify=said_done))[-1].passed is True
    assert (await run(state=state, harnesses=fakes, verify=lambda result: False))[-1].passed is False
    assert cell(state, UNKEYED, "Cheap + small") == [1, 2, 0]


async def test_a_verify_that_breaks_is_infra_and_raises(state, fakes):
    def broken(result):
        raise RuntimeError("verifier bug")

    with pytest.raises(RuntimeError, match="verifier bug"):
        await run(state=state, harnesses=fakes, verify=broken, task_key="job")
    assert cell(state, "job", "Cheap + small") == [0, 0, 1]


async def test_a_harness_that_raises_is_infra_and_raises(state, fakes):
    cheap, _ = fakes
    cheap.error = RuntimeError("launcher bug")
    with pytest.raises(RuntimeError, match="launcher bug"):
        await run(state=state, harnesses=fakes, task_key="job", verify="true")
    assert cell(state, "job", "Cheap + small") == [0, 0, 1]


async def test_learning_moves_the_pick_for_that_task_key_only(state, fakes):
    for _ in range(4):
        await run(state=state, harnesses=fakes, task_key="hard", verify="false")
        await run(state=state, harnesses=fakes, task_key="hard", harness="Strong", verify="true")
    assert (await run(state=state, harnesses=fakes, task_key="hard"))[-1].harness == "Strong"


async def test_unavailable_harnesses_are_skipped_and_named(state, fakes):
    cheap, strong = fakes
    cheap.missing = "the `cheap` binary is not on PATH"
    init, *_, result = await run(state=state, harnesses=fakes)
    assert result.harness == "Strong" and not cheap.tasks
    assert init.data["skipped_harnesses"] == {"Cheap": "the `cheap` binary is not on PATH"}
    strong.missing = "STRONG_API_KEY is not set"
    with pytest.raises(CLINotFoundError, match="STRONG_API_KEY is not set"):
        await run(state=state, harnesses=fakes)


async def test_pins_and_limits_narrow_the_pick(state, fakes):
    assert (await run(state=state, harnesses=fakes, harness="Strong"))[-1].setup == "Strong + big"
    assert (await run(state=state, harnesses=fakes, model="BIG"))[-1].setup == "Strong + big"
    assert (await run(state=state, harnesses=fakes, models=["big"]))[-1].setup == "Strong + big"
    assert (await run(state=state, harnesses=fakes, max_budget_usd=2.0, models=["big", "small"]))[-1].harness == "Cheap"
    with pytest.raises(NoSetupsError, match=r"cheapest costs \$5.00"):
        await run(state=state, harnesses=fakes, harness="Strong", max_budget_usd=2.0)
    with pytest.raises(UnknownNameError, match="Did you mean 'Strong'"):
        await run(state=state, harnesses=fakes, harness="Strnog")
    with pytest.raises(UnknownNameError, match="Did you mean 'small'"):
        await run(state=state, harnesses=fakes, model="smal")


async def test_prefer_cost_trades_pass_rate_for_price(state, fakes):
    router = open_router(state)
    await run(state=state, harnesses=fakes)  # registers the fakes' setups
    for index in range(20):
        router.record(f"t{index}", "Strong + big", True)
        router.record(f"t{index}", "Cheap + small", index % 10 != 0)
    assert (await run(state=state, harnesses=fakes))[-1].harness == "Strong"
    assert (await run(state=state, harnesses=fakes, prefer="cost"))[-1].harness == "Cheap"


async def test_a_new_model_on_a_pinned_harness_gets_its_own_setup(state, fakes):
    cheap, _ = fakes
    result = (await run(state=state, harnesses=fakes, harness="Cheap", model="tiny-2", verify="true"))[-1]
    assert (result.setup, result.model, result.passed) == ("Cheap + tiny-2", "tiny-2", True)
    assert cheap.tasks[-1].model_id == "tiny-2"
    assert cell(state, UNKEYED, "Cheap + tiny-2") == [1, 1, 0]


async def test_the_system_prompt_and_options_reach_the_harness(state, fakes, tmp_path):
    cheap, _ = fakes
    await run("fix it", state=state, harnesses=fakes, system_prompt="Be brief.", cwd=tmp_path, max_turns=3)
    task = cheap.tasks[-1]
    assert (task.prompt, task.system_prompt, task.cwd, task.options.max_turns) == (
        "fix it",
        "Be brief.",
        str(tmp_path),
        3,
    )


async def test_client_routes_the_first_turn_and_continues_the_session_after(state, fakes):
    cheap, strong = fakes
    async with MoyaiSDKClient(MoyaiAgentOptions(state=state, harnesses=fakes)) as client:
        for prompt in ("first", "second"):
            await client.query(prompt)
            last = [message async for message in client.receive_response()][-1]
        with pytest.raises(UserError, match="client.query"):
            _ = [message async for message in client.receive_response()]
    assert last.result == "done: second" and not strong.tasks
    assert [task.options.resume for task in cheap.tasks] == [None, "session-1"]


async def test_a_budget_leaves_out_setups_whose_cost_is_unknown(state, fakes):
    cheap, strong = fakes
    cheap.setups = [Setup("Cheap + small", harness=cheap.name, model="small")]
    assert (await run(state=state, harnesses=fakes, max_budget_usd=100.0))[-1].setup == strong.setups[0].name
    with pytest.raises(NoSetupsError, match="none of them has a known cost"):
        await run(state=state, harnesses=[cheap], max_budget_usd=100.0)
