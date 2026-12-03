"""Receipt/HTTP regressions; supplementary to actual-app/provider qualification."""

from dataclasses import replace
from datetime import UTC, datetime, timedelta

import pytest
from app.connector_errors import ConnectorError
from fastapi import HTTPException
from pydantic_ai.exceptions import ToolFailed
from pydantic_ai.messages import ToolCallPart
from pydantic_ai.toolsets import FunctionToolset
from sqlalchemy import func, select
from test_application_boundaries import sign_in
from test_connector_effects import dispatch, invocation, saved
from test_sidebar import member_client

from moyai.browser_outcomes import BrowserNotDispatched
from moyai.connector_effects import ConnectorEffect
from moyai.contracts import EffectResolution, NewMessage
from moyai.effect_reconciliation import EffectReconciliation, receipt_version, review_status
from moyai.effects import EffectReceipts, PendingEffectError, claim_browser_dispatch, effect_id
from moyai.failed_action_attempts import settle_failed_action_attempts, unsettled_effect
from moyai.models import Effect, Message, Session, Turn, User, new_id
from moyai.product_drain import ProductDrainService

__all__ = ["invocation"]


async def stop(items):
    async with items.runtime.database.sessions.begin() as db:
        (await db.get(Session, items.scope.session_id)).active_turn = None
        (await db.get(Turn, items.scope.turn_id)).status = "stopped"


async def unknown(items, *, partial=False):
    from app.connector_errors import ConnectorError
    effect = ConnectorEffect.for_tool(items.runtime.database, items.ctx, items.tool.tool_def)
    await effect.claim()
    await effect.failed(ConnectorError(
        "Provider response lost.", origin="provider", dispatched=True,
        progress={"acknowledged_parts": [{"id": "first-part"}], "completed_units": 10, "unit": "characters"}
        if partial else None,
    ))
    return effect


async def followup_scope(items, actor, request_key):
    turn = await items.runtime.admission.submit(actor, items.scope.session_id, NewMessage(
        prompt="Inspect the recorded action before proceeding.", request_key=request_key,
        connections=[items.scope.grants[0].id],
    ))
    assert (await items.runtime.database.claim_next()).id == turn.id
    prepared = await items.runtime.admission.prepare(turn.id)
    return replace(prepared.scope, connector_effects=True)


def late_partial():
    return ConnectorError(
        "The remaining part was not acknowledged.", origin="provider", dispatched=True,
        progress={"acknowledged_parts": [{"id": "late-part"}], "completed_units": 10, "unit": "characters"},
    )


async def stop_scope(database, scope):
    async with database.sessions.begin() as db:
        (await db.get(Session, scope.session_id)).active_turn = None
        (await db.get(Turn, scope.turn_id)).status = "stopped"


async def test_http_review_preserves_receipt_and_is_idempotent(invocation, actor):
    items = invocation
    await unknown(items)
    await stop(items)
    row, original = await saved(items)
    async with sign_in(items.runtime) as client:
        response = await client.get(f"/api/sessions/{row.session_id}/effects")
        assert response.status_code == 200
        view = response.json()[0]
        assert view["review"]["recorded_evidence"] == original
        assert view["review"]["status"] == "needs_review" and view["review"]["can_review"]
        detail = (await client.get(f"/api/sessions/{row.session_id}")).json()
        assert detail["effects"][0]["review"] == view["review"]
        body = {"outcome": "completed", "evidence": "Verified provider object first-part.",
                "receipt_version": view["review"]["receipt_version"]}
        for _ in range(2):
            response = await client.post(f"/api/effects/{row.id}/resolve", json=body)
            assert response.status_code == 200, response.text
    settled, evidence = await saved(items)
    assert settled.state == "reviewed_completed"
    assert {key: evidence[key] for key in original} == original
    assert evidence["review"]["reviewer"] == actor.id
    assert evidence["review"]["receipt_version"] == body["receipt_version"]
    async with items.runtime.database.sessions() as db:
        assert await db.scalar(select(func.count()).select_from(Message).where(
            Message.identity == f"effect-resolution:{row.id}",
        )) == 1


async def test_changed_or_missing_receipt_version_cannot_settle(invocation, actor):
    items = invocation
    row, _ = await saved(items)
    stale = receipt_version(row)
    await unknown(items)
    await stop(items)
    service = EffectReconciliation(items.runtime.database)
    for version in (None, stale):
        with pytest.raises(HTTPException) as error:
            await service.resolve(actor, row.id, EffectResolution(
                outcome="not_executed", evidence="No matching object in provider audit.", receipt_version=version,
            ))
        assert error.value.status_code == 409
    assert (await saved(items))[0].state == "pending"


async def test_partial_acknowledgement_cannot_be_reviewed_as_not_executed(invocation, actor):
    items = invocation
    await unknown(items, partial=True)
    await stop(items)
    row, evidence = await saved(items)
    view = review_status(items.runtime.database, row, active=False)
    assert view.acknowledged_parts == 1 and not view.can_mark_not_executed
    assert view.phase == "partial"
    with pytest.raises(HTTPException, match="Part of this action"):
        await EffectReconciliation(items.runtime.database).resolve(actor, row.id, EffectResolution(
            outcome="not_executed", evidence="The final part is not visible.", receipt_version=receipt_version(row),
        ))
    assert (await saved(items))[1] == evidence


async def test_review_can_settle_verified_partial_work_without_erasing_acknowledgements(invocation, actor):
    items = invocation
    await unknown(items, partial=True)
    await stop(items)
    row, original = await saved(items)
    await EffectReconciliation(items.runtime.database).resolve(actor, row.id, EffectResolution(
        outcome="partially_completed", receipt_version=receipt_version(row),
        evidence="Provider audit confirms first-part completed and the remaining operation was rejected.",
    ))
    settled, evidence = await saved(items)
    assert settled.state == "reviewed_partially_completed"
    assert evidence["receipt"] == original["receipt"]
    assert evidence["review"]["outcome"] == "partially_completed"


@pytest.mark.parametrize("outcome", ["not_executed", "completed", "partially_completed"])
async def test_late_partial_evidence_blocks_new_ids_until_versioned_review(invocation, actor, outcome):
    items, database = invocation, invocation.runtime.database
    effect = await unknown(items)
    await stop(items)
    row, _ = await saved(items)
    service = EffectReconciliation(database)
    original = EffectResolution(
        outcome=outcome, evidence="Verified the destination before late provider evidence arrived.",
        receipt_version=receipt_version(row),
    )
    await service.resolve(actor, row.id, original)
    original_review = (await saved(items))[1]["review"]
    async with database.sessions() as db:
        assert (await ProductDrainService._unsettled(db, row.turn_id))[0] == 0
    await effect.failed(late_partial())
    changed, evidence = await saved(items)
    assert changed.state == "review_required" and changed.settled_at is None
    version = receipt_version(changed)
    await effect.failed(late_partial())
    assert receipt_version((await saved(items))[0]) == version
    async with database.sessions.begin() as db:
        await settle_failed_action_attempts(db, row.session_id)
        assert (await ProductDrainService._unsettled(db, row.turn_id))[0] == 1
    assert (await saved(items))[0].state == "review_required"

    async with sign_in(items.runtime) as client:
        view = (await client.get(f"/api/sessions/{row.session_id}/effects")).json()[0]
        detail = (await client.get(f"/api/sessions/{row.session_id}")).json()
        assert detail["has_unsettled_effects"] and detail["effects"][0]["review"] == view["review"]
        assert view["review"]["recorded_evidence"] == evidence
        assert view["review"]["can_review"] and not view["review"]["can_mark_not_executed"]
        assert (await client.post(f"/api/effects/{row.id}/resolve", json=original.model_dump())).status_code == 409
        assert (await client.post(f"/api/effects/{row.id}/resolve", json={
            "outcome": "not_executed", "evidence": "The last part is not visible.", "receipt_version": version,
        })).status_code == 409

    fresh = await followup_scope(items, actor, "after-late-evidence")
    with pytest.raises(PendingEffectError):
        await items.receipts.reserve(fresh, "fresh-id", items.name, {}, connector=fresh.grants[0].id)
    with pytest.raises((PermissionError, HTTPException, ToolFailed)):
        await effect.claim()
    await stop_scope(database, fresh)
    renewed = EffectResolution(
        outcome="partially_completed", evidence="Verified late-part exists; the remaining part did not execute.",
        receipt_version=version,
    )
    await service.resolve(actor, row.id, renewed)
    await service.resolve(actor, row.id, renewed)
    current, corrected = await saved(items)
    assert current.state == "reviewed_partially_completed"
    assert corrected["prior_reviews"] == [original_review]
    assert corrected["review"]["receipt_version"] == version
    assert corrected["receipt"] == evidence["receipt"]
    async with database.sessions() as db:
        assert (await ProductDrainService._unsettled(db, row.turn_id))[0] == 0
    await effect.failed(late_partial())  # Redelivery cannot invalidate the new review.
    assert receipt_version((await saved(items))[0]) == receipt_version(current)
    diagnostic = late_partial().contextual("A different interruption reported the same acknowledged part.")
    diagnostic.code = "execution_interrupted"
    await effect.failed(diagnostic)
    assert receipt_version((await saved(items))[0]) == receipt_version(current)
    async with database.sessions() as db:
        notes = list(await db.scalars(select(Message).where(
            Message.identity.startswith(f"effect-resolution:{row.id}"),
        )))
        assert len(notes) == 2
        assert await db.get(Effect, "fresh-id") is None
    allowed = await followup_scope(items, actor, "after-fresh-review")
    await items.receipts.reserve(allowed, "reviewed-new-id", items.name, {}, connector=allowed.grants[0].id)


async def test_late_evidence_fences_a_newer_reserved_dispatch_and_full_confirmation_settles_it(invocation, actor):
    items, database = invocation, invocation.runtime.database
    effect = await unknown(items)
    await stop(items)
    row, _ = await saved(items)
    await EffectReconciliation(database).resolve(actor, row.id, EffectResolution(
        outcome="not_executed", evidence="No matching provider object when checked.",
        receipt_version=receipt_version(row),
    ))
    fresh = await followup_scope(items, actor, "reserved-before-late-evidence")
    ctx = replace(items.ctx, deps=fresh, run_id=fresh.turn_id, tool_call_id="already-reserved")
    call = ToolCallPart(items.name, {}, tool_call_id=ctx.tool_call_id)
    identity = effect_id(ctx, call)
    await items.receipts.reserve(fresh, identity, items.name, {}, connector=fresh.grants[0].id)
    newer = ConnectorEffect(database, fresh, items.name, identity)
    await effect.failed(late_partial())
    with pytest.raises(ToolFailed, match="fresh review"):
        await newer.claim()
    with pytest.raises(PendingEffectError):
        await items.receipts.reserve(fresh, identity, items.name, {}, connector=fresh.grants[0].id)
    async with database.sessions() as db:
        assert (await db.get(Effect, row.id)).state == "review_required"
        assert (await db.get(Effect, identity)).state == "pending"
    await effect.confirm({"id": "fully-confirmed"})
    async with database.sessions() as db:
        assert list(await db.scalars(select(Effect.id).where(
            Effect.session_id == row.session_id, unsettled_effect(),
        ))) == [identity]
    await newer.claim()


async def test_late_evidence_refuses_reserved_adapter_before_physical_dispatch(invocation, actor):
    from types import SimpleNamespace

    items, database = invocation, invocation.runtime.database
    effect = await unknown(items)
    await stop(items)
    row, _ = await saved(items)
    await EffectReconciliation(database).resolve(actor, row.id, EffectResolution(
        outcome="not_executed", evidence="No matching object before late evidence.",
        receipt_version=receipt_version(row),
    ))
    scope = await followup_scope(items, actor, "physical-dispatch-fence")
    ctx = replace(items.ctx, deps=scope, run_id=scope.turn_id, tool_call_id="newer-reserved")
    call = ToolCallPart(items.name, {}, tool_call_id=ctx.tool_call_id)
    await items.receipts.before_tool_execute(ctx, call=call, tool_def=items.tool.tool_def, args={})
    await effect.failed(late_partial())
    calls = []

    class Provider(FunctionToolset):
        async def call_tool(self, *args):
            calls.append(True)
            return {"id": "must-not-be-created"}

    async def authorize():
        await database.authorize_scope(scope)

    newer = SimpleNamespace(**{**vars(items), "ctx": ctx, "scope": scope, "call": call, "authorize": authorize})
    with pytest.raises(ToolFailed, match="fresh review"):
        await dispatch(newer, Provider())
    assert calls == []
    # The host knows the new attempt never dispatched; only the older receipt
    # keeps the session fenced and requires a fresh human review.
    assert (await saved(newer))[0].state == "not_dispatched"
    assert (await saved(items))[0].state == "review_required"


async def test_late_evidence_also_refuses_a_reserved_browser_dispatch(invocation, actor):
    items, database = invocation, invocation.runtime.database
    effect = await unknown(items)
    await stop(items)
    row, _ = await saved(items)
    await EffectReconciliation(database).resolve(actor, row.id, EffectResolution(
        outcome="not_executed", evidence="No matching object before late evidence.",
        receipt_version=receipt_version(row),
    ))
    scope = await followup_scope(items, actor, "browser-dispatch-fence")
    await items.receipts.reserve(scope, "reserved-browser", "browser_action", {})
    await effect.failed(late_partial())
    with pytest.raises(BrowserNotDispatched, match="earlier action needs review"):
        await claim_browser_dispatch(database, scope, "reserved-browser", "browser_action")
    assert await items.receipts.not_dispatched("reserved-browser")
    assert (await saved(items))[0].state == "review_required"


async def test_recorded_unknown_failure_needs_review_even_while_reads_continue(invocation):
    items = invocation
    await unknown(items)
    row, _ = await saved(items)
    view = review_status(items.runtime.database, row, active=True)
    assert view.status == "needs_review" and not view.can_review


async def test_age_escalation_never_changes_effect_or_dispatch_evidence(invocation):
    items = invocation
    await unknown(items)
    row, evidence = await saved(items)
    view = review_status(
        items.runtime.database, row, active=False, observed_at=datetime.now(UTC) + timedelta(days=365),
    )
    assert view.status == "escalated" and view.can_review
    current, unchanged = await saved(items)
    assert current.state == "pending" and current.settled_at is None and unchanged == evidence


async def test_active_task_and_other_human_cannot_review(invocation, actor):
    items = invocation
    row, evidence = await saved(items)
    service = EffectReconciliation(items.runtime.database)
    body = EffectResolution(outcome="completed", evidence="Verified the destination.",
                            receipt_version=receipt_version(row))
    with pytest.raises(HTTPException) as error:
        await service.resolve(actor, row.id, body)
    assert error.value.status_code == 409
    await stop(items)
    async with items.runtime.database.sessions.begin() as db:
        other = User(id="other-reviewer", username="other-reviewer", display_name="Other reviewer",
                     password="", role="admin")
        db.add(other)
    with pytest.raises(HTTPException) as error:
        await service.resolve(other, row.id, body)
    assert error.value.status_code == 404
    assert (await saved(items))[1] == evidence


async def test_restricted_chat_requester_needs_current_contributor_access_to_review(runtime, actor):
    database = runtime.database
    service = EffectReconciliation(database)
    async with sign_in(runtime) as owner, member_client(runtime) as (requester, reviewer):
        response = await owner.post("/api/sessions", json={"visibility": "restricted"})
        assert response.status_code == 200, response.text
        session_id = response.json()["id"]
        path = f"/api/sessions/{session_id}"

        async def membership(role, revision):
            response = await owner.put(path + "/sharing", json={
                "user_id": reviewer.id, "role": role, "revision": revision,
            })
            assert response.status_code == 200, response.text

        await membership("contributor", 0)
        response = await requester.post(path + "/messages", json={
            "prompt": "Inspect the action before performing it.", "request_key": "review-permission",
        })
        assert response.status_code == 202, response.text
        turn_id = response.json()["id"]
        assert (await database.claim_next()).id == turn_id
        prepared = await runtime.admission.prepare(turn_id)
        identity = new_id()
        # Reserve a real tool receipt without dispatching a command.
        await EffectReceipts(database).reserve(prepared.scope, identity, "shell", {"command": "unused"})
        async with database.sessions.begin() as db:
            (await db.get(Session, session_id)).active_turn = None
            (await db.get(Turn, turn_id)).status = "stopped"
            row = await db.get(Effect, identity)
            body = EffectResolution(
                outcome="not_executed", evidence="The command was reserved but never dispatched.",
                receipt_version=receipt_version(row),
            )

        await membership("viewer", 1)
        assert (await requester.get(path)).json()["session"]["chat_role"] == "viewer"
        with pytest.raises(HTTPException) as denied:
            await service.resolve(reviewer, identity, body)
        assert denied.value.status_code == 403
        response = await requester.post(f"/api/effects/{identity}/resolve", json=body.model_dump())
        assert response.status_code == 403
        # Managing the chat does not grant another person's evidence authority.
        with pytest.raises(HTTPException) as denied:
            await service.resolve(actor, identity, body)
        assert denied.value.status_code == 404
        async with database.sessions() as db:
            assert (await db.get(Effect, identity)).state == "pending"
            assert await db.scalar(select(func.count()).select_from(Message).where(
                Message.identity == f"effect-resolution:{identity}",
            )) == 0

        await membership("contributor", 2)
        response = await requester.post(f"/api/effects/{identity}/resolve", json=body.model_dump())
        assert response.status_code == 200, response.text
        await service.resolve(reviewer, identity, body)  # Lost-response retry is idempotent.
        async with database.sessions() as db:
            assert (await db.get(Effect, identity)).state == "reviewed_not_executed"
            assert await db.scalar(select(func.count()).select_from(Message).where(
                Message.identity == f"effect-resolution:{identity}", Message.author_id == reviewer.id,
            )) == 1

        await membership("viewer", 3)
        response = await requester.post(f"/api/effects/{identity}/resolve", json=body.model_dump())
        assert response.status_code == 403  # Idempotency cannot bypass current access.


async def test_late_provider_confirmation_preserves_review_and_partial_evidence(invocation, actor):
    items = invocation
    effect = await unknown(items, partial=True)
    await stop(items)
    row, original = await saved(items)
    await EffectReconciliation(items.runtime.database).resolve(actor, row.id, EffectResolution(
        outcome="completed", evidence="Verified both parts at the destination.", receipt_version=receipt_version(row),
    ))
    await effect.confirm({"ids": ["first-part", "second-part"]})
    current, evidence = await saved(items)
    assert current.state == "confirmed"
    assert evidence["provider_result"]["return_value"] == {"ids": ["first-part", "second-part"]}
    assert evidence["review"]["reviewer"] == actor.id
    assert evidence["prior_receipts"] == [original["receipt"]]
    async with items.runtime.database.sessions() as db:
        note = await db.scalar(select(Message).where(Message.identity == f"effect-late-confirmation:{row.id}"))
        assert "must not be repeated" in items.runtime.security.unseal(note.content).decode()


async def test_whitespace_is_not_review_evidence(invocation):
    items = invocation
    row, _ = await saved(items)
    async with sign_in(items.runtime) as client:
        response = await client.post(f"/api/effects/{row.id}/resolve", json={
            "outcome": "completed", "evidence": " " * 20, "receipt_version": receipt_version(row),
        })
        assert response.status_code == 422
