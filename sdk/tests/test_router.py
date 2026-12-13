import json

import pytest

from moyai_sdk.errors import NoSetupsError, UnknownNameError, UserError
from moyai_sdk.router import (
    EstimatorConfig,
    Exploration,
    ExplorationPolicy,
    FailureClass,
    JSONFileStore,
    Level,
    MemoryStore,
    Router,
    Store,
)


def make(**kwargs):
    router = Router(**kwargs)
    router.register("cheap", cost=1.0)
    router.register("strong", cost=5.0)
    return router


def feed(router, task, setup, passes, fails):
    for i in range(passes + fails):
        router.record(task, setup, i < passes)


def test_cold_start_picks_cheapest_and_explains():
    pick = make().pick("t1")
    assert pick.setup.name == "cheap"
    assert [c.name for c in pick.ranked] == ["cheap", "strong"]
    assert [c.name for c in pick.alternatives] == ["strong"]
    assert "cheap" in pick.reason and "prior" in pick.reason


def test_task_history_beats_global_record():
    router = make(cost_weight=0.0)
    for i in range(10):
        feed(router, f"other{i}", "cheap", 4, 0)
        feed(router, f"other{i}", "strong", 2, 2)
    feed(router, "hard", "cheap", 0, 5)
    feed(router, "hard", "strong", 5, 0)
    assert router.pick("hard").setup.name == "strong"
    assert router.pick("other3").setup.name == "cheap"


def test_unseen_task_gets_best_single_setup_by_global_record():
    router = make(cost_weight=0.0)
    feed(router, "a", "cheap", 1, 3)
    feed(router, "a", "strong", 4, 0)
    pick = router.pick("never-seen", {"type": "Software"})
    assert pick.setup.name == "strong"
    assert pick.chosen.level is Level.GLOBAL and "global record" in pick.reason


def test_opt_in_backoff_uses_tasks_sharing_type():
    router = make(cost_weight=0.0, estimator=EstimatorConfig(backoff=(Level.TYPE,), group_strength=1.0))
    for i in range(6):
        feed_meta = {"type": "Security"} if i < 2 else {"type": "Software"}
        for setup, good in (("cheap", i < 2), ("strong", i >= 2)):
            for _ in range(4):
                router.record(f"t{i}", setup, good, task_meta=feed_meta)
    assert router.pick("new", {"type": "Security"}).setup.name == "cheap"
    assert router.pick("new2", {"type": "Software"}).setup.name == "strong"
    assert router.pick("new3").setup.name == "strong"  # no meta: global record


def test_cost_weight_dial():
    router = make()
    feed(router, "t", "cheap", 3, 2)
    feed(router, "t", "strong", 5, 0)
    assert router.pick("t", cost_weight=0.0).setup.name == "strong"
    assert router.pick("t", cost_weight=0.5).setup.name == "cheap"


def test_infra_failures_do_not_count():
    router = make()
    before = router.pick("t").chosen.estimate
    for failure in ("provider_error", "rate_limit", FailureClass.INFRA_TIMEOUT, FailureClass.NETWORK):
        router.record("t", "cheap", False, failure=failure)
    cell = router.table.cell("t", "cheap")
    assert (cell.trials, cell.infra) == (0, 4)
    assert router.pick("t").chosen.estimate == before
    router.record("t", "cheap", False, failure="agent_timeout")
    assert router.table.cell("t", "cheap").trials == 1


def test_pool_restricts_and_rejects_unknown():
    router = make()
    assert router.pick("t", pool=["strong"]).setup.name == "strong"
    with pytest.raises(UnknownNameError):
        router.pick("t", pool=["nope"])
    with pytest.raises(UnknownNameError):
        router.record("t", "nope", True)


def test_observed_cost_updates_expected_cost():
    router = make()
    for _ in range(50):
        router.record("t", "cheap", True, cost=9.0)
    assert router.expected_cost("cheap") > 5.0


def test_json_round_trip(tmp_path):
    path = str(tmp_path / "table.json")
    router = Router.from_file(path)
    router.register("cheap", cost=1.0, harness="Codex", model="m", effort="high")
    router.register("strong", cost=5.0)
    feed(router, "t", "strong", 5, 0)
    feed(router, "t", "cheap", 0, 5)
    router.record("t", "cheap", False, failure=FailureClass.NETWORK)
    again = Router.from_file(path)
    assert again.setups["cheap"].harness == "Codex"
    assert again.table.cell("t", "cheap").to_list() == [0, 5, 1]
    assert again.pick("t").to_dict() == router.pick("t").to_dict()


def test_two_routers_on_one_file_do_not_lose_updates(tmp_path):
    path = str(tmp_path / "table.json")
    a, b = make(store=JSONFileStore(path)), make(store=JSONFileStore(path))
    a.record("t", "cheap", True)
    b.record("t", "cheap", False)
    assert Router.from_file(path).table.cell("t", "cheap").to_list()[:2] == [1, 2]


def test_explicit_save_and_load(tmp_path):
    router = make()
    feed(router, "t", "strong", 2, 0)
    router.save(str(tmp_path / "x.json"))
    other = Router()
    other.load(str(tmp_path / "x.json"))
    assert other.table.cell("t", "strong").passes == 2


def test_custom_store():
    class DictStore(Store):
        saved = None

        def load(self):
            return self.saved

        def save(self, data):
            DictStore.saved = json.loads(json.dumps(data))

    router = make(store=DictStore())
    router.record("t", "cheap", True)
    assert Router(store=DictStore()).table.cell("t", "cheap").passes == 1
    assert Router(store=MemoryStore(DictStore.saved)).pick("t").setup.name == "cheap"


def test_exploration_is_opt_in():
    def build(explore):
        router = make(cost_weight=0.0, explore=explore)
        for i in range(10):
            feed(router, f"o{i}", "cheap", 3, 1)
        feed(router, "o0", "strong", 2, 1)
        return router

    assert build(None).pick("new").setup.name == "cheap"
    pick = build(Exploration(ExplorationPolicy.UCB, width=3.0)).pick("new")
    assert pick.setup.name == "strong" and pick.explored and "exploration" in pick.reason
    picks = {build(Exploration(ExplorationPolicy.THOMPSON, seed=s)).pick("new").setup.name for s in range(20)}
    assert picks == {"cheap", "strong"}


def test_per_setup_strength():
    router = make()
    for i in range(12):
        feed(router, f"t{i}", "cheap", 4 if i % 2 else 0, 0 if i % 2 else 4)  # all-or-nothing per task
        feed(router, f"t{i}", "strong", 2, 2)  # same on every task
    strength = router.estimator.setup_strength
    assert strength.of("cheap") < 1.0 < strength.of("strong")
    assert Router(estimator=EstimatorConfig(strength=3.0)).estimator.task_strength("x") == 3.0


def test_unknown_names_suggest_the_closest_match():
    router = make()
    with pytest.raises(UnknownNameError, match="Did you mean 'strong'"):
        router.pick("t", pool=["strnog"])
    with pytest.raises(UnknownNameError, match="Did you mean 'rate_limit'"):
        router.record("t", "cheap", False, failure="ratelimit")


def test_picking_with_no_setups_says_how_to_add_one():
    with pytest.raises(NoSetupsError, match="router.register"):
        Router().pick("t")


def test_open_seeds_once_and_keeps_what_was_learned(tmp_path):
    path = tmp_path / "router.json"
    router = Router.open(path)
    name = router.pick("new-task").setup.name
    before = router.table.global_counts(name).trials
    router.record("new-task", name, True, cost=1.0, minutes=2.0)
    again = Router.open(path)
    assert len(again.setups) == len(router.setups) == 68
    assert again.table.global_counts(name).trials == before + 1


def test_stats_rank_setups_and_count_infra_apart():
    router = make()
    feed(router, "t", "strong", 3, 1)
    router.record("t", "strong", False, failure=FailureClass.NETWORK)
    best, untried = router.stats()
    assert (best.setup.name, best.passes, best.runs, best.infra, best.pass_rate) == ("strong", 3, 4, 1, 0.75)
    assert untried.setup.name == "cheap" and untried.pass_rate is None
    assert "2 setups" in repr(router) and "4 counted runs" in repr(router)


def test_a_verifier_that_said_no_counts_and_one_that_crashed_does_not():
    router = make()
    router.record("t", "cheap", False, failure="verifier_failed")
    router.record("t", "cheap", False, failure=FailureClass.VERIFIER_FAILED)
    router.record("t", "cheap", False)
    router.record("t", "cheap", False, failure="verifier_crashed")
    counts = router.table.global_counts("cheap")
    assert (counts.passes, counts.trials, router.table.infra_count("cheap")) == (0, 3, 1)
    assert not FailureClass.VERIFIER_FAILED.is_infra and FailureClass.VERIFIER_CRASHED.is_infra


def test_the_old_ambiguous_verifier_error_name_is_refused_with_both_choices():
    router = make()
    with pytest.raises(UserError, match="verifier_failed.*verifier_crashed"):
        router.record("t", "cheap", False, failure="verifier_error")
    assert router.table.global_counts("cheap").trials == 0 and router.table.infra_count("cheap") == 0


def test_an_unknown_cost_is_none_and_is_not_ranked_as_free():
    router = Router()
    router.register("priced", cost=5.0)
    router.register("unpriced")
    for setup in ("priced", "unpriced"):
        feed(router, "t", setup, 3, 1)
        router.record("t", setup, True, cost=None)
    assert router.expected_cost("unpriced") is None
    assert router.expected_cost("priced") == 5.0
    assert {row.setup.name: row.cost for row in router.stats()} == {"priced": 5.0, "unpriced": None}

    pick = router.pick("t")
    unpriced = next(c for c in pick.ranked if c.name == "unpriced")
    assert (unpriced.cost, unpriced.cost_known) == (5.0, False)
    assert pick.setup.name == "priced"
    assert "cost unknown" in router.pick("t", pool=["unpriced"]).reason

    router.record("t", "unpriced", True, cost=0.0)
    assert router.expected_cost("unpriced") == 0.0
    assert router.pick("t").setup.name == "unpriced"
