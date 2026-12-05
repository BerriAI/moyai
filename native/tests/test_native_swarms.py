from __future__ import annotations

import json
from copy import deepcopy

from moyai.swarm_contracts import NewSwarm
from moyai.swarm_tools import bounded_board, operate


async def start(runtime, actor, *, key="one", workers=2, **kwargs):
    return await runtime.database.swarms.start(actor, NewSwarm(
        prompt="Investigate the test dataset and share evidence.", request_key=key, workers=workers,
        visibility=kwargs.pop("visibility", "private"), **kwargs,
    ))


async def prepared_team(runtime, actor, **kwargs):
    root, initial = await start(runtime, actor, **kwargs)
    turns = await runtime.database.claim_batch(30)
    prepared = {turn.session_id: (turn, await runtime.admission.prepare(turn.id)) for turn in turns}
    view = await runtime.database.swarms.view(actor, root.id)
    workers = [member for member in view["members"] if not member["coordinator"]]
    return root, initial, prepared, workers


async def call(runtime, prepared, action, args, identity="call-1"):
    scope = prepared.scope
    return await operate(runtime.database.swarms, scope, scope.turn_id, identity, action, args)


def test_large_roster_pages_remain_bounded_and_preserve_every_member():
    board = {
        "goal": '引用"\\\n' * 1000, "has_more": False, "next_after": 0,
        "members": [{
            "session_id": f"member-{index}", "name": "名" * 100,
            "model": "型" * 200, "assignment": '引用"\\\n' * 200,
        } for index in range(1200)],
        "posts": [{
            "sequence": index + 1, "content": '引用"\\\n' * 1000,
        } for index in range(12)],
    }
    seen, offset = [], 0
    while True:
        page = bounded_board(deepcopy(board), member_offset=offset)
        assert len(json.dumps(page)) < 48_000
        assert page["member_count"] == 1200
        assert page["next_after"] > 0 and page["has_more"]
        seen.extend(member["session_id"] for member in page["members"])
        assert page["next_member_offset"] > offset
        offset = page["next_member_offset"]
        if not page["members_has_more"]:
            break
    assert seen == [member["session_id"] for member in board["members"]]
    last = bounded_board(deepcopy(board), member_offset=offset)
    assert last["members"] == [] and not last["members_has_more"]
    assert last["next_member_offset"] == 1200


async def settle_team_workers(runtime, prepared, root_id):
    for session_id, (turn, value) in prepared.items():
        if session_id != root_id:
            await runtime.database.save_result(
                value.scope, conversation='{"messages":[]}', output="Observed 5050.", workspace=None, usage={},
            )
            await runtime.database.settle(turn.id)
