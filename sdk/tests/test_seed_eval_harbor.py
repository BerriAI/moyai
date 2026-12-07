import pytest

from moyai_sdk.errors import UnknownNameError
from moyai_sdk.router import Router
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
