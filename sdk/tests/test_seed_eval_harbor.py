import pytest

from moyai_sdk.errors import UnknownNameError, UserError
from moyai_sdk.router import Price, Router
from moyai_sdk.router.evaluate import Replay, main
from moyai_sdk.router.harbor import HarborAdapter
from moyai_sdk.router.seeds import FRONTIER4, MID8, load_seed, seed_router

SOL = "Codex + GPT-6.2 Sol (max)"
MODELS = {"GPT-6.2 Sol": "openai/sol", "Opus 5.5": "anthropic/opus"}


def counts(router, setup):
    record = router.table.global_counts(setup)
    return record.passes, record.trials


@pytest.fixture(scope="module")
def seed():
    return load_seed()


def test_seed_shape_and_pools(seed):
    assert len(seed.tasks) == 66
    assert len(seed.names("all")) == 68 and len(seed.names("frontier4")) == 4
    assert seed.names() == list(MID8) and set(FRONTIER4) < set(MID8) and len(MID8) == 8
    assert all(len(seed.trials(task, SOL)) == 5 for task in seed.tasks)
    assert not any("Copilot" in name for name in seed.names("all"))
    with pytest.raises(UnknownNameError, match="mid8"):
        seed.names("mid")


def test_seed_router_defaults(seed):
    router = seed_router(Router(), seed)
    assert list(router.setups) == list(MID8)
    assert counts(router, SOL) == (203, 330)
    assert router.pick("a-task-nobody-has-run").setup.name == SOL  # best single setup
    assert len(seed_router(Router(), seed, pool="frontier4").setups) == 4
    one = seed_router(Router(), seed, pool=[SOL], max_trials=2)
    assert counts(one, SOL)[1] == 132


def test_heldout_beats_baseline(seed):
    replay = Replay(seed, seed.names("mid8"))
    rows = {row.name: row for row in replay.heldout(3, seeds=8)}
    router = rows["router, per-setup strength (default)"]
    baseline = replay.fixed("GitHub Copilot + Copilot Fusion (max)")
    assert abs(baseline.score - 0.712) < 0.002 and abs(baseline.cost - 6.02) < 0.01
    assert router.score > baseline.score + 0.05 and router.cost < baseline.cost


def test_evaluator_cli(seed, capsys, tmp_path):
    out = tmp_path / "eval.json"
    main(["--mode", "all", "--pool", "frontier4", "--seeds", "3", "--online-seeds", "2", "--json", str(out)])
    text = capsys.readouterr().out
    assert "heldout" in text and "leave-task-out" in text and "online" in text and "vs baseline" in text
    assert out.exists()


def test_harbor_mapping_and_record(seed):
    router = seed_router(Router(), seed, pool="frontier4")
    harbor = HarborAdapter(router, MODELS)
    assert len(harbor.routable()) == 2
    setup, job, reason = harbor.pick_job("brand-new-task")
    assert (setup.name, job.agent, job.model, job.effort) == (SOL, "codex", "openai/sol", "max")
    argv = job.argv("terminal-bench@4.1", "brand-new-task")
    assert argv[:2] == ["harbor", "run"] and "reasoning_effort=max" in argv and reason
    passes, trials = counts(router, SOL)
    harbor.record_trial("brand-new-task", setup, {"reward": 1.0, "cost_usd": 2.0})
    harbor.record_trial("brand-new-task", setup, {"reward": 0, "exception": "UnknownApiError"})  # infra
    harbor.record_trial("brand-new-task", setup, {"reward": 0, "exception": "AgentTimeoutError"})
    assert counts(router, SOL) == (passes + 1, trials + 2)
    with pytest.raises(UnknownNameError):
        harbor.job(router.setups["Antigravity CLI + Gemini 4 Carbon (high)"])


def harbor_job(seed):
    router = seed_router(Router(), seed, pool="frontier4")
    return HarborAdapter(router, MODELS).job(router.setups[SOL])


def test_harbor_argv_runs_a_local_task_checkout(seed):
    job = harbor_job(seed)
    local = job.argv(path="./tasks/fix-git")
    assert local[:4] == ["harbor", "run", "--path", "./tasks/fix-git"]
    assert "--dataset" not in local and "--task-name" not in local and "codex" in local
    one_of_many = job.argv(path="./tasks", task="fix-git")
    assert one_of_many[2:6] == ["--path", "./tasks", "--task-name", "fix-git"]
    registry = job.argv("terminal-bench@4.1", "fix-git")
    assert registry[2:6] == ["--dataset", "terminal-bench@4.1", "--task-name", "fix-git"]


@pytest.mark.parametrize("kwargs", [{}, {"dataset": "d", "task": "t", "path": "p"}, {"dataset": "d"}])
def test_harbor_argv_rejects_an_ambiguous_task_source(seed, kwargs):
    with pytest.raises(UserError):
        harbor_job(seed).argv(**kwargs)


def test_harbor_reward_zero_without_an_exception_is_a_failed_trial(seed):
    router = seed_router(Router(), seed, pool="frontier4")
    harbor = HarborAdapter(router, MODELS)
    setup = router.setups[SOL]
    passes, trials = counts(router, SOL)
    harbor.record_trial("new-task", setup, {"reward": 0})
    harbor.record_trial("new-task", setup, {"reward": 0.0, "exception": None})
    assert counts(router, SOL) == (passes, trials + 2)
    assert router.table.infra_count(SOL) == 0
    harbor.record_trial("new-task", setup, {"reward": 0, "exception": "VerifierTimeoutError"})
    harbor.record_trial("new-task", setup, {})  # no reward at all: the verifier never gave a verdict
    assert counts(router, SOL) == (passes, trials + 2)
    assert router.table.infra_count(SOL) == 2


def test_harbor_prices_a_trial_from_tokens_when_cost_is_missing():
    router = Router()
    router.register("OpenCode + Kimi", harness="OpenCode", model="Kimi")
    router.register("OpenCode + Flash", harness="OpenCode", model="Flash")
    prices = {"OpenCode + Kimi": Price(input=1.0, cached_input=0.5, output=4.0)}
    harbor = HarborAdapter(router, {"Kimi": "fireworks/kimi", "Flash": "fireworks/flash"}, prices=prices)
    kimi, flash = router.setups["OpenCode + Kimi"], router.setups["OpenCode + Flash"]
    tokens = {"n_input_tokens": 3_000_000, "n_cache_tokens": 2_000_000, "n_output_tokens": 500_000}

    assert harbor.trial_cost(kimi, {"cost_usd": None, **tokens}) == pytest.approx(1.0 + 1.0 + 2.0)
    assert harbor.trial_cost(kimi, {"cost_usd": 9.0, **tokens}) == 9.0
    assert harbor.trial_cost(kimi, {"cost_usd": None}) is None
    assert harbor.trial_cost(flash, {"cost_usd": None, **tokens}) is None

    harbor.record_trial("t", kimi, {"reward": 1, "cost_usd": None, **tokens})
    harbor.record_trial("t", flash, {"reward": 1, "cost_usd": None, **tokens})
    assert router.expected_cost("OpenCode + Kimi") == pytest.approx(4.0)
    assert router.expected_cost("OpenCode + Flash") is None
