from moyai_sdk import cli
from moyai_sdk.engine import open_router


def patch_harnesses(monkeypatch, fakes):
    monkeypatch.setattr("moyai_sdk.engine.default_harnesses", lambda: list(fakes))


def test_run_prints_the_route_the_reply_and_the_verdict(state, fakes, monkeypatch, capsys, tmp_path):
    patch_harnesses(monkeypatch, fakes)
    code = cli.main(
        ["run", "fix it", "--cwd", str(tmp_path), "--verify", "true", "--task-key", "job", "--state", str(state)]
    )
    out = capsys.readouterr().out
    assert code == 0
    assert "[route] Cheap + small (model small)" in out and "[why] Cheap + small: estimate" in out
    assert "done: fix it" in out and "[result] passed, cost $0.2500" in out and "Cheap + small" in out
    assert open_router(state).table.cell("job", "Cheap + small").to_list() == [1, 1, 0]


def test_run_exits_non_zero_when_verify_fails(state, fakes, monkeypatch, capsys):
    patch_harnesses(monkeypatch, fakes)
    assert cli.main(["run", "fix it", "--verify", "false", "--state", str(state)]) == 1
    assert "[result] failed" in capsys.readouterr().out


def test_run_without_verify_says_nothing_was_recorded(state, fakes, monkeypatch, capsys):
    patch_harnesses(monkeypatch, fakes)
    assert cli.main(["run", "fix it", "--state", str(state)]) == 0
    assert "not verified (nothing recorded)" in capsys.readouterr().out


def test_explain_ranks_candidates_and_names_skipped_harnesses(state, fakes, monkeypatch, capsys):
    fakes[1].missing = "STRONG_API_KEY is not set"
    patch_harnesses(monkeypatch, fakes)
    assert cli.main(["explain", "--task-key", "job", "--state", str(state)]) == 0
    out = capsys.readouterr().out
    assert out.startswith("pick: Cheap + small\nwhy:  Cheap + small: estimate")
    assert " 1  Cheap + small" in out and "skipped harness Strong: STRONG_API_KEY is not set" in out


def test_stats_lists_every_setup_with_its_record(state, capsys):
    router = open_router(state)
    assert cli.main(["stats", "--state", str(state)]) == 0
    out = capsys.readouterr().out
    assert "Router(68 setups" in out and len(out.splitlines()) == 2 + len(router.setups)
    assert "Codex + GPT-6.2 Sol (max)" in out and "61.5%" in out


def test_errors_go_to_stderr_with_exit_code_2(state, fakes, monkeypatch, capsys):
    patch_harnesses(monkeypatch, fakes)
    assert cli.main(["explain", "--harness", "Chaep", "--state", str(state)]) == 2
    assert "moyai-sdk: Unknown harness 'Chaep'. Did you mean 'Cheap'?" in capsys.readouterr().err
