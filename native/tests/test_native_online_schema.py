"""Real PostgreSQL expansion/rollback checks; actual-app proof is separate."""

from __future__ import annotations

import asyncio
import os
import time
from copy import deepcopy

import product_database_fixtures as database_fixtures
import psycopg
import pytest
import pytest_asyncio
from psycopg import sql

from moyai.native_online_schema import (
    ADDED,
    FROM_VERSION,
    LEDGER,
    TO_VERSION,
    OnlineSchemaError,
    _indexes,
    _metadata,
    apply,
    inspect,
    plan,
    validate,
)
from moyai.product_schema import (
    AUTOMATION_CHAT_SCHEMA_VERSION,
    BOT_ACCESS_REQUEST_SCHEMA_VERSION,
    BOT_AUTOMATION_POLICY_SCHEMA_VERSION,
    BOT_CHILD_PROGRESS_SCHEMA_VERSION,
    BOT_EXECUTION_SCHEMA_VERSION,
    BOT_INBOX_SCHEMA_VERSION,
    BOT_MODELS_SCHEMA_VERSION,
    BOT_PEER_REQUEST_SCHEMA_VERSION,
    BOT_PEER_SCHEMA_VERSION,
    BOT_PRIVATE_PEER_SCHEMA_VERSION,
    BOT_PROMISE_SCHEMA_VERSION,
    BOT_RESOURCE_SCHEMA_VERSION,
    BOT_SCHEMA_VERSION,
    BOT_SECRET_GRANT_SCHEMA_VERSION,
    BOT_SECRET_REQUEST_SCHEMA_VERSION,
    BOT_SESSION_LIFECYCLE_SCHEMA_VERSION,
    BOT_SHARED_COORDINATOR_SCHEMA_VERSION,
    BOT_SHARED_MEMORY_SCHEMA_VERSION,
    BOT_SLACK_EXECUTION_SCHEMA_VERSION,
    BOT_SLACK_RUNTIME_SCHEMA_VERSION,
    BOT_SLACK_SCHEMA_VERSION,
    BOT_TASK_ASSIGNEE_SCHEMA_VERSION,
    BOT_TASK_SCHEMA_VERSION,
    BOT_TEMPLATE_SCHEMA_VERSION,
    BOT_USAGE_SCHEMA_VERSION,
    CHAT_SHARING_SCHEMA_VERSION,
    CONNECTOR_BUDGET_SCHEMA_VERSION,
    CONNECTOR_EFFECT_SCHEMA_VERSION,
    DOT_CALENDAR_WATCH_SCHEMA_VERSION,
    DOT_CANONICAL_ITEM_SCHEMA_VERSION,
    DOT_DISCOVERY_SCHEMA_VERSION,
    DOT_GMAIL_WATCH_SCHEMA_VERSION,
    DOT_SLACK_SCHEMA_VERSION,
    DOT_SYNC_PROBE_SCHEMA_VERSION,
    OAUTH_AUTHORIZATION_SCHEMA_VERSION,
    PERSONAL_DOT_SCHEMA_VERSION,
    PERSONAL_OAUTH_SCHEMA_VERSION,
    PRIVATE_AUTOMATION_SCHEMA_VERSION,
    RESPONSIBILITY_SCHEMA_VERSION,
    RESPONSIBILITY_WORKFLOW_SCHEMA_VERSION,
    SKILL_LEARNING_SCHEMA_VERSION,
    SLACK_APPS_SCHEMA_VERSION,
    SLACK_WEB_SCHEMA_VERSION,
    _manifest,
    application_metadata,
    migrate_product_schema,
    verify_product_schema,
)

pytestmark = pytest.mark.skipif(
    not os.getenv("MOYAI_TEST_POSTGRES"), reason="Set a disposable local PostgreSQL URL.",
)
product_database = database_fixtures.product_database


@pytest_asyncio.fixture
async def expansion(product_database):
    product = product_database
    await migrate_product_schema(
        product.source, schema=product.schema, source_schema="moyai", version=FROM_VERSION,
    )
    value = plan("moyai", product.schema, "native-online-test", to_version=TO_VERSION)
    dsn = product.settings.postgres_url
    assert dsn
    with psycopg.connect(dsn, autocommit=True) as connection:
        yield product, value, connection, dsn


def assert_missing(connection, schema, *names):
    for name in names:
        assert connection.execute("SELECT to_regclass(%s)", (schema + "." + name,)).fetchone() == (None,)


def test_frozen_expansion_matches_the_real_v22_tables_and_indexes():
    # Includes PostgreSQL index-name shortening for supported long schemas.
    for schema in ("native_online", "moyai_product_authority_regression_execution_schema"):
        value = plan("moyai", schema, "native-q", to_version=TO_VERSION)
        frozen = _metadata(schema)
        actual = application_metadata(schema, version=TO_VERSION)
        assert _manifest(frozen) == _manifest(actual)
        assert _indexes(frozen) == _indexes(actual)
        assert plan("moyai", schema, "native-q", to_version=TO_VERSION) == value
        assert value["before"]["app"].keys() < value["target"]["app"].keys()
        assert set(value["target"]["app"]) - set(value["before"]["app"]) == {TO_VERSION}
        assert all(value["target"]["app"][key] == manifest for key, manifest in value["before"]["app"].items())


@pytest.mark.parametrize(("before", "after", "table", "column", "round_trip_delay"), [
    (CHAT_SHARING_SCHEMA_VERSION, CONNECTOR_EFFECT_SCHEMA_VERSION, "moyai_effects", "reconciliation_required", 0),
    (CONNECTOR_EFFECT_SCHEMA_VERSION, CONNECTOR_BUDGET_SCHEMA_VERSION, "moyai_turns", "connector_budget_root", 0),
    (BOT_CHILD_PROGRESS_SCHEMA_VERSION, BOT_SESSION_LIFECYCLE_SCHEMA_VERSION, "moyai_bot_sessions", "closed_reason", 0),
    (CONNECTOR_EFFECT_SCHEMA_VERSION, CONNECTOR_BUDGET_SCHEMA_VERSION, "moyai_turns", "connector_budget_root", 0.002),
], ids=["effects-v60", "budgets-v61", "bot-session-lifecycle-v63", "budgets-v61-latency"])
async def test_connector_expansion_preserves_legacy_receipts(
    product_database, before, after, table, column, round_trip_delay,
):
    class RoundTripConnection(psycopg.Connection):
        def execute(self, *args, **kwargs):
            # Real PostgreSQL queries with modest transport latency. Per-table
            # catalog round trips cannot fit the unchanged migration deadline.
            if round_trip_delay:
                time.sleep(round_trip_delay)
            return super().execute(*args, **kwargs)

    product = product_database
    await migrate_product_schema(
        product.source, schema=product.schema, source_schema="moyai", version=before,
    )
    value = plan(
        "moyai", product.schema, "connector-effects-test",
        from_version=before, to_version=after,
    )
    assert product.settings.postgres_url
    with RoundTripConnection.connect(product.settings.postgres_url, autocommit=True) as connection:
        receipts = sql.Identifier(product.schema, "moyai_app_schema_versions")
        original = connection.execute(sql.SQL("SELECT * FROM {}").format(receipts)).fetchall()
        assert apply(connection, value, guard=lambda _: None)["status"] == "applied"
        assert apply(connection, value, guard=lambda _: None)["status"] == "already_applied"
        assert set(original) <= set(connection.execute(sql.SQL("SELECT * FROM {}").format(receipts)).fetchall())
        assert connection.execute(
            "SELECT is_nullable, column_default FROM information_schema.columns "
            "WHERE table_schema=%s AND table_name=%s AND column_name=%s",
            (product.schema, table, column),
        ).fetchone() == ("YES", None)
    await verify_product_schema(product.source, schema=product.schema, version=before)
    await verify_product_schema(product.source, schema=product.schema, version=after)
    assert _manifest(_metadata(product.schema, version=after)) == _manifest(
        application_metadata(product.schema, version=after),
    )


@pytest.mark.parametrize("before", [FROM_VERSION, TO_VERSION])
async def test_automation_chat_expansion_preserves_history_and_matches_offline_schema(product_database, before):
    product = product_database
    await migrate_product_schema(product.source, schema=product.schema, source_schema="moyai", version=before)
    value = plan("moyai", product.schema, "native-online-test", from_version=before, to_version=AUTOMATION_CHAT_SCHEMA_VERSION)
    assert value["to_version"] == AUTOMATION_CHAT_SCHEMA_VERSION
    frozen = _metadata(product.schema, version=AUTOMATION_CHAT_SCHEMA_VERSION)
    actual = application_metadata(product.schema, version=AUTOMATION_CHAT_SCHEMA_VERSION)
    assert _manifest(frozen) == _manifest(actual)
    assert _indexes(frozen) == _indexes(actual)
    assert product.settings.postgres_url
    with psycopg.connect(product.settings.postgres_url, autocommit=True) as connection:
        receipts = sql.Identifier(product.schema, "moyai_app_schema_versions")
        original = connection.execute(sql.SQL("SELECT * FROM {}").format(receipts)).fetchall()
        calls = 0

        def fail_after_ddl(_):
            nonlocal calls
            calls += 1
            if calls == 2:
                raise OnlineSchemaError("test_guard_changed")

        with pytest.raises(OnlineSchemaError, match="test_guard_changed"):
            apply(connection, value, guard=fail_after_ddl)
        assert_missing(connection, product.schema, "moyai_product_automation_turns", LEDGER)
        assert inspect(connection, value)["status"] == "planned"
        assert apply(connection, value, guard=lambda _: None)["status"] == "applied"
        assert apply(connection, value, guard=lambda _: None)["status"] == "already_applied"
        assert set(original) <= set(connection.execute(sql.SQL("SELECT * FROM {}").format(receipts)).fetchall())
        assert connection.execute(sql.SQL("SELECT count(*) FROM {}").format(
            sql.Identifier(product.schema, "moyai_product_automation_turns"),
        )).fetchone() == (0,)
    await verify_product_schema(product.source, schema=product.schema, version=before)
    await verify_product_schema(product.source, schema=product.schema, version=AUTOMATION_CHAT_SCHEMA_VERSION)


async def test_private_automation_expansion_preserves_existing_shared_turns_and_receipts(product_database):
    from sqlalchemy import text

    from moyai.automations.product_automation_models import ProductAutomationTurn
    from moyai.models import Session, User

    product = product_database
    await migrate_product_schema(
        product.source, schema=product.schema, source_schema="moyai", version=AUTOMATION_CHAT_SCHEMA_VERSION,
    )
    turns = application_metadata(product.schema, version=AUTOMATION_CHAT_SCHEMA_VERSION).tables[
        f"{product.schema}.moyai_turns"
    ]
    async with product.database.sessions.begin() as db:
        user = User(username="schedule-owner", display_name="Owner", password="synthetic")
        db.add(user)
        await db.flush()
        session = Session(owner_id=user.id, model="test")
        db.add(session)
        await db.flush()
        # The old writer cannot insert columns introduced by later versions.
        turn_id = await db.scalar(turns.insert().values(
            session_id=session.id, actor_id=user.id, request_key="before-private",
            request_fingerprint="a" * 64, prompt="Old shared schedule", model="test",
            workflow_id="old-shared-schedule",
        ).returning(turns.c.id))
        await db.execute(text(
            f'INSERT INTO "{product.schema}".moyai_product_automation_turns (turn_id,origin_turn_id) VALUES (:id,:id)'
        ), {"id": turn_id})
    value = plan("moyai", product.schema, "private-automation-test", from_version=AUTOMATION_CHAT_SCHEMA_VERSION,
                 to_version=PRIVATE_AUTOMATION_SCHEMA_VERSION)
    assert value["to_version"] == PRIVATE_AUTOMATION_SCHEMA_VERSION
    with psycopg.connect(product.settings.postgres_url, autocommit=True) as connection:
        receipts = sql.Identifier(product.schema, "moyai_app_schema_versions")
        original = connection.execute(sql.SQL("SELECT * FROM {}").format(receipts)).fetchall()
        assert apply(connection, value, guard=lambda _: None)["status"] == "applied"
        assert apply(connection, value, guard=lambda _: None)["status"] == "already_applied"
        assert set(original) <= set(connection.execute(sql.SQL("SELECT * FROM {}").format(receipts)).fetchall())
    await verify_product_schema(product.source, schema=product.schema, version=PRIVATE_AUTOMATION_SCHEMA_VERSION)
    # The current runtime requires the current schema. Check its interpretation
    # of the preserved legacy row only after installing subsequent expansions.
    await migrate_product_schema(product.source, schema=product.schema, source_schema="moyai")
    async with product.database.sessions() as db:
        provenance = await db.get(ProductAutomationTurn, turn_id)
        assert provenance.visibility is None and provenance.origin_turn_id == turn_id
        context = await product.database.execution_context(db, await db.get(Session, session.id), turn_id=turn_id)
        assert context.visibility == "shared" and context.surface == "automation"
    assert _manifest(_metadata(product.schema, version=PRIVATE_AUTOMATION_SCHEMA_VERSION)) == _manifest(
        application_metadata(product.schema, version=PRIVATE_AUTOMATION_SCHEMA_VERSION),
    )


async def test_slack_web_expansion_preserves_existing_receipts(product_database):
    product = product_database
    await migrate_product_schema(
        product.source, schema=product.schema, source_schema="moyai", version=PRIVATE_AUTOMATION_SCHEMA_VERSION,
    )
    value = plan("moyai", product.schema, "native-online-test", from_version=PRIVATE_AUTOMATION_SCHEMA_VERSION,
                 to_version=SLACK_WEB_SCHEMA_VERSION)
    assert value["to_version"] == SLACK_WEB_SCHEMA_VERSION
    frozen = _metadata(product.schema, version=SLACK_WEB_SCHEMA_VERSION)
    actual = application_metadata(product.schema, version=SLACK_WEB_SCHEMA_VERSION)
    assert _manifest(frozen) == _manifest(actual) and _indexes(frozen) == _indexes(actual)
    with psycopg.connect(product.settings.postgres_url, autocommit=True) as connection:
        receipts = sql.Identifier(product.schema, "moyai_app_schema_versions")
        original = connection.execute(sql.SQL("SELECT * FROM {}").format(receipts)).fetchall()
        assert apply(connection, value, guard=lambda _: None)["status"] == "applied"
        assert apply(connection, value, guard=lambda _: None)["status"] == "already_applied"
        assert set(original) <= set(connection.execute(sql.SQL("SELECT * FROM {}").format(receipts)).fetchall())
    await verify_product_schema(product.source, schema=product.schema, version=SLACK_WEB_SCHEMA_VERSION)


@pytest.mark.parametrize("before,target", [
    (SLACK_WEB_SCHEMA_VERSION, SKILL_LEARNING_SCHEMA_VERSION),
    (SKILL_LEARNING_SCHEMA_VERSION, PERSONAL_OAUTH_SCHEMA_VERSION),
    (PERSONAL_OAUTH_SCHEMA_VERSION, RESPONSIBILITY_SCHEMA_VERSION),
    (RESPONSIBILITY_SCHEMA_VERSION, RESPONSIBILITY_WORKFLOW_SCHEMA_VERSION),
    (RESPONSIBILITY_WORKFLOW_SCHEMA_VERSION, PERSONAL_DOT_SCHEMA_VERSION),
    (DOT_DISCOVERY_SCHEMA_VERSION, DOT_SLACK_SCHEMA_VERSION),
    (DOT_SLACK_SCHEMA_VERSION, SLACK_APPS_SCHEMA_VERSION),
    (SLACK_APPS_SCHEMA_VERSION, OAUTH_AUTHORIZATION_SCHEMA_VERSION),
    (OAUTH_AUTHORIZATION_SCHEMA_VERSION, DOT_CANONICAL_ITEM_SCHEMA_VERSION),
    (DOT_CANONICAL_ITEM_SCHEMA_VERSION, DOT_SYNC_PROBE_SCHEMA_VERSION),
    (DOT_SYNC_PROBE_SCHEMA_VERSION, BOT_SCHEMA_VERSION),
    (BOT_SCHEMA_VERSION, BOT_RESOURCE_SCHEMA_VERSION),
    (BOT_RESOURCE_SCHEMA_VERSION, BOT_EXECUTION_SCHEMA_VERSION),
    (BOT_EXECUTION_SCHEMA_VERSION, BOT_SLACK_SCHEMA_VERSION),
    (BOT_SLACK_SCHEMA_VERSION, BOT_SLACK_EXECUTION_SCHEMA_VERSION),
    (BOT_SLACK_EXECUTION_SCHEMA_VERSION, BOT_SLACK_RUNTIME_SCHEMA_VERSION),
    (BOT_SLACK_RUNTIME_SCHEMA_VERSION, BOT_MODELS_SCHEMA_VERSION),
    (BOT_MODELS_SCHEMA_VERSION, BOT_USAGE_SCHEMA_VERSION),
    (BOT_USAGE_SCHEMA_VERSION, BOT_INBOX_SCHEMA_VERSION),
    (BOT_INBOX_SCHEMA_VERSION, DOT_CALENDAR_WATCH_SCHEMA_VERSION),
    (DOT_CALENDAR_WATCH_SCHEMA_VERSION, DOT_GMAIL_WATCH_SCHEMA_VERSION),
    (DOT_GMAIL_WATCH_SCHEMA_VERSION, BOT_ACCESS_REQUEST_SCHEMA_VERSION),
    (BOT_ACCESS_REQUEST_SCHEMA_VERSION, BOT_PEER_SCHEMA_VERSION),
    (BOT_PEER_SCHEMA_VERSION, BOT_PEER_REQUEST_SCHEMA_VERSION),
    (BOT_PEER_REQUEST_SCHEMA_VERSION, BOT_TEMPLATE_SCHEMA_VERSION),
    (BOT_TEMPLATE_SCHEMA_VERSION, BOT_SHARED_MEMORY_SCHEMA_VERSION),
    (BOT_SHARED_MEMORY_SCHEMA_VERSION, BOT_SHARED_COORDINATOR_SCHEMA_VERSION),
    (BOT_AUTOMATION_POLICY_SCHEMA_VERSION, BOT_TASK_SCHEMA_VERSION),
    (BOT_TASK_SCHEMA_VERSION, BOT_PROMISE_SCHEMA_VERSION),
    (BOT_PROMISE_SCHEMA_VERSION, BOT_TASK_ASSIGNEE_SCHEMA_VERSION),
    (BOT_TASK_ASSIGNEE_SCHEMA_VERSION, CHAT_SHARING_SCHEMA_VERSION),
    (CONNECTOR_BUDGET_SCHEMA_VERSION, BOT_CHILD_PROGRESS_SCHEMA_VERSION),
    (BOT_CHILD_PROGRESS_SCHEMA_VERSION, BOT_SESSION_LIFECYCLE_SCHEMA_VERSION),
    (BOT_SESSION_LIFECYCLE_SCHEMA_VERSION, BOT_PRIVATE_PEER_SCHEMA_VERSION),
    (BOT_PRIVATE_PEER_SCHEMA_VERSION, BOT_SECRET_GRANT_SCHEMA_VERSION),
    (BOT_SECRET_GRANT_SCHEMA_VERSION, BOT_SECRET_REQUEST_SCHEMA_VERSION),
])
async def test_latest_expansions_match_runtime_and_preserve_receipts(product_database, before, target):
    product = product_database
    await migrate_product_schema(
        product.source, schema=product.schema, source_schema="moyai", version=before,
    )
    value = plan("moyai", product.schema, "native-online-test", from_version=before, to_version=target)
    assert value["to_version"] == target
    frozen = _metadata(product.schema, version=target)
    actual = application_metadata(product.schema, version=target)
    assert _manifest(frozen) == _manifest(actual) and _indexes(frozen) == _indexes(actual)
    with psycopg.connect(product.settings.postgres_url, autocommit=True) as connection:
        receipts = sql.Identifier(product.schema, "moyai_app_schema_versions")
        original = connection.execute(sql.SQL("SELECT * FROM {}").format(receipts)).fetchall()
        assert apply(connection, value, guard=lambda _: None)["status"] == "applied"
        assert apply(connection, value, guard=lambda _: None)["status"] == "already_applied"
        assert set(original) <= set(connection.execute(sql.SQL("SELECT * FROM {}").format(receipts)).fetchall())
    await verify_product_schema(product.source, schema=product.schema, version=target)


@pytest.mark.parametrize("migration", ["online", "offline"])
async def test_dot_sync_probe_preserves_legacy_discovery_rows_and_encrypted_plans(product_database, migration):
    from uuid import uuid4

    from sqlalchemy import text

    from moyai.automations.product_automation_models import ProductAutomationBinding
    from moyai.dot_models import DotAttentionTurn, DotDiscoveryTurn
    from moyai.models import Session, User

    product = product_database
    await migrate_product_schema(
        product.source, schema=product.schema, source_schema="moyai", version=DOT_CANONICAL_ITEM_SCHEMA_VERSION,
    )
    turns = application_metadata(product.schema, version=DOT_CANONICAL_ITEM_SCHEMA_VERSION).tables[
        f"{product.schema}.moyai_turns"
    ]
    sources = product.database.security.seal("[]")
    snapshot = product.database.security.seal('{"legacy":"completed-research"}')
    turn_ids = []
    async with product.database.sessions.begin() as db:
        user = User(username="probe-owner", display_name="Owner", password="synthetic")
        db.add(user)
        await db.flush()
        session = Session(owner_id=user.id, model="test")
        binding = ProductAutomationBinding(
            id=uuid4().hex, owner_id=user.id, authority_version="a" * 64,
            source_revision=1, definition_digest="b" * 64,
        )
        db.add_all([session, binding])
        await db.flush()
        for index in range(3):
            turn_id = await db.scalar(turns.insert().values(
                session_id=session.id, actor_id=user.id, request_key=f"legacy-probe-{index}",
                request_fingerprint="c" * 64, prompt="synthetic", model="test",
                workflow_id=f"legacy-probe-{index}",
            ).returning(turns.c.id))
            turn_ids.append(turn_id)
            db.add(DotAttentionTurn(
                turn_id=turn_id, automation_id=binding.id, generation=1,
                destination_session_id=session.id, grants_key="d" * 64,
            ))
            await db.flush()
            if index < 2:
                # Exercise an actual v35 writer, which knows nothing about sync_probe.
                await db.execute(text(
                    f'INSERT INTO "{product.schema}".moyai_dot_discovery_turns (turn_id,snapshot,sources) '
                    "VALUES (:id,:snapshot,:sources)"
                ), {"id": turn_id, "snapshot": snapshot if index == 0 else None, "sources": sources})

    value = plan(
        "moyai", product.schema, "dot-sync-probe-test",
        from_version=DOT_CANONICAL_ITEM_SCHEMA_VERSION, to_version=DOT_SYNC_PROBE_SCHEMA_VERSION,
    )
    with psycopg.connect(product.settings.postgres_url, autocommit=True) as connection:
        receipt_table = sql.Identifier(product.schema, "moyai_app_schema_versions")
        discovery_table = sql.Identifier(product.schema, "moyai_dot_discovery_turns")
        old_receipts = connection.execute(sql.SQL("SELECT * FROM {}").format(receipt_table)).fetchall()
        old_rows = connection.execute(sql.SQL("SELECT turn_id,snapshot,sources FROM {} ORDER BY turn_id").format(
            discovery_table,
        )).fetchall()
        if migration == "online":
            calls = 0

            def fail_after_ddl(_):
                nonlocal calls
                calls += 1
                if calls == 2:
                    raise OnlineSchemaError("test_probe_guard_changed")

            with pytest.raises(OnlineSchemaError, match="test_probe_guard_changed"):
                apply(connection, value, guard=fail_after_ddl)
            assert inspect(connection, value)["status"] == "planned"
            assert apply(connection, value, guard=lambda _: None)["status"] == "applied"
        else:
            assert await migrate_product_schema(
                product.source, schema=product.schema, source_schema="moyai", version=DOT_SYNC_PROBE_SCHEMA_VERSION,
            ) == DOT_SYNC_PROBE_SCHEMA_VERSION
        current_receipts = connection.execute(sql.SQL("SELECT * FROM {}").format(receipt_table)).fetchall()
        assert set(old_receipts) <= set(current_receipts)
        assert {row[0] for row in current_receipts} - {row[0] for row in old_receipts} == {
            DOT_SYNC_PROBE_SCHEMA_VERSION,
        }
        assert connection.execute(sql.SQL(
            "SELECT turn_id,snapshot,sources,sync_probe FROM {} ORDER BY turn_id"
        ).format(discovery_table)).fetchall() == [(*row, None) for row in old_rows]
        assert connection.execute(
            "SELECT data_type,is_nullable,column_default FROM information_schema.columns "
            "WHERE table_schema=%s AND table_name='moyai_dot_discovery_turns' AND column_name='sync_probe'",
            (product.schema,),
        ).fetchone() == ("text", "YES", None)
        # An older writer can still insert after expansion, without a fake baseline.
        connection.execute(sql.SQL(
            "INSERT INTO {} (turn_id,snapshot,sources) VALUES (%s,NULL,%s)"
        ).format(discovery_table), (turn_ids[2], sources))

    payload = '{"candidate_cursor":"synthetic-candidate","accepted":false}'
    encrypted = product.database.security.seal(payload)
    async with product.database.sessions.begin() as db:
        for identity in turn_ids:
            row = await db.get(DotDiscoveryTurn, identity)
            assert row is not None and row.sync_probe is None
        row = await db.get(DotDiscoveryTurn, turn_ids[0])
        assert row is not None
        row.sync_probe = encrypted

    if migration == "online":
        with psycopg.connect(product.settings.postgres_url, autocommit=True) as connection:
            assert apply(connection, value, guard=lambda _: None)["status"] == "already_applied"
    else:
        await migrate_product_schema(
            product.source, schema=product.schema, source_schema="moyai", version=DOT_SYNC_PROBE_SCHEMA_VERSION,
        )
    for version in (DOT_CANONICAL_ITEM_SCHEMA_VERSION, DOT_SYNC_PROBE_SCHEMA_VERSION):
        await verify_product_schema(product.source, schema=product.schema, version=version)
    async with product.database.sessions() as db:
        row = await db.get(DotDiscoveryTurn, turn_ids[0])
        assert row is not None and row.sync_probe == encrypted and row.sync_probe != payload
        assert product.database.security.unseal(row.sync_probe).decode() == payload
        assert row.snapshot == snapshot and row.sources == sources
        for identity in turn_ids[1:]:
            row = await db.get(DotDiscoveryTurn, identity)
            assert row is not None and row.sync_probe is None and row.sources == sources


@pytest.mark.parametrize("change", ["sql", "digest", "prefix", "schema", "queue", "extra"])
def test_plan_rejects_unreviewed_operations_or_changed_bindings(change):
    value = plan("moyai", "native_online", "native-q")
    if change == "sql":
        value["sql"] = ["DROP TABLE moyai.users"]
    elif change == "digest":
        value["ddl_digest"] = "f" * 64
    elif change == "prefix":
        value["before"]["app"][FROM_VERSION] = "f" * 64
    elif change == "schema":
        value["source_schema"] = "somewhere_else"
    elif change == "queue":
        value["task_queue"] = "another-queue"
    else:
        value["target"]["app"]["unknown-future-migration"] = "f" * 64
    with pytest.raises(OnlineSchemaError):
        validate(value)


async def test_inspection_is_read_only_and_never_initializes_metadata(expansion):
    product, value, connection, _ = expansion
    assert inspect(connection, value)["status"] == "planned"
    assert_missing(connection, product.schema, *ADDED, LEDGER)
    await verify_product_schema(product.source, schema=product.schema, version=FROM_VERSION)


async def test_expansion_preserves_old_receipts_rows_and_a_live_owner(expansion):
    product, value, connection, dsn = expansion
    with psycopg.connect(dsn, autocommit=True) as owner:
        owner.execute("SELECT pg_advisory_lock_shared(726940,'moyai'::regnamespace::oid::int)")
        pid = owner.execute("SELECT pg_backend_pid()").fetchone()[0]
        before = connection.execute("SELECT * FROM moyai.users").fetchall()
        guards = []

        def guard(budget):
            assert budget.execute("SELECT 1 FROM pg_stat_activity WHERE pid=%s", (pid,)).fetchone() == (1,)
            guards.append(True)

        receipt = await asyncio.to_thread(apply, connection, value, guard=guard)
        assert receipt["status"] == "applied" and len(guards) == 2
        assert connection.execute("SELECT * FROM moyai.users").fetchall() == before
        assert owner.execute("SELECT 1").fetchone() == (1,)
        assert inspect(connection, value)["status"] == "applied"
        assert apply(connection, value, guard=guard)["status"] == "already_applied"
    await verify_product_schema(product.source, schema=product.schema, version=FROM_VERSION)
    await verify_product_schema(product.source, schema=product.schema, version=TO_VERSION)
    for table in ADDED:
        assert connection.execute(sql.SQL("SELECT count(*) FROM {}").format(
            sql.Identifier(product.schema, table),
        )).fetchone() == (0,)


@pytest.mark.parametrize("lock", ["offline-owner", "native-migrator", "busy-parent"])
async def test_contention_aborts_without_changing_receipts_or_waiting_behind_writers(expansion, lock):
    product, value, connection, dsn = expansion
    with psycopg.connect(dsn, autocommit=True) as blocker, blocker.transaction():
        if lock == "offline-owner":
            blocker.execute("SELECT pg_advisory_xact_lock(726940,'moyai'::regnamespace::oid::int)")
        elif lock == "native-migrator":
            blocker.execute("SELECT pg_advisory_xact_lock(hashtext(%s))", (
                "moyai-native-migration:" + product.schema,
            ))
        else:
            blocker.execute(sql.SQL("LOCK TABLE {} IN ROW EXCLUSIVE MODE").format(
                sql.Identifier(product.schema, "moyai_sessions"),
            ))
        with pytest.raises(OnlineSchemaError) as caught:
            await asyncio.to_thread(apply, connection, value, guard=lambda _: None)
        if lock == "busy-parent":
            # Prove NOWAIT lock rejection while the writer is still held,
            # rather than timing metadata compilation on a loaded CI runner.
            assert isinstance(caught.value.__context__, psycopg.errors.LockNotAvailable)
        else:
            reason = "offline_owner_present" if lock == "offline-owner" else "migration_busy"
            assert str(caught.value) == "native_online_" + reason
        assert_missing(connection, product.schema, *ADDED, LEDGER)
        # Independent reads continue despite the held writer lock and rejected DDL.
        assert blocker.execute("SELECT count(*) FROM moyai.users").fetchone() == (1,)
    assert inspect(connection, value)["status"] == "planned"


async def test_guard_failure_after_ddl_rolls_back_tables_and_both_receipts(expansion):
    product, value, connection, _ = expansion
    calls = 0

    def guard(_):
        nonlocal calls
        calls += 1
        if calls == 2:
            raise OnlineSchemaError("native_online_owner_changed")

    with pytest.raises(OnlineSchemaError, match="owner_changed"):
        apply(connection, value, guard=guard)
    assert_missing(connection, product.schema, *ADDED, LEDGER)
    assert inspect(connection, value)["status"] == "planned"
    await verify_product_schema(product.source, schema=product.schema, version=FROM_VERSION)


async def test_uncertain_reply_reconciles_without_repeating_any_create(expansion):
    _, value, connection, _ = expansion
    # The actual commit succeeds; its caller discards the reply.
    apply(connection, value, guard=lambda _: None)
    assert inspect(connection, value)["status"] == "applied"
    assert apply(connection, deepcopy(value), guard=lambda _: None)["status"] == "already_applied"


@pytest.mark.parametrize("tamper", ["partial-table", "old-receipt", "target-without-ledger", "changed-index"])
async def test_unknown_or_modified_schema_is_never_adopted_or_repaired(expansion, tamper):
    product, value, connection, _ = expansion
    if tamper == "partial-table":
        connection.execute(sql.SQL("CREATE TABLE {}(id text)").format(
            sql.Identifier(product.schema, "moyai_goals"),
        ))
    elif tamper == "old-receipt":
        connection.execute(sql.SQL("UPDATE {} SET manifest=%s WHERE version=%s").format(
            sql.Identifier(product.schema, "moyai_app_schema_versions"),
        ), ("e" * 64, FROM_VERSION))
    else:
        apply(connection, value, guard=lambda _: None)
        if tamper == "target-without-ledger":
            connection.execute(sql.SQL("DROP TABLE {}").format(sql.Identifier(product.schema, LEDGER)))
        else:
            connection.execute(sql.SQL("DROP INDEX {}").format(
                sql.Identifier(product.schema, "moyai_goal_dispatch"),
            ))
    with pytest.raises(OnlineSchemaError):
        inspect(connection, value)
    with pytest.raises(OnlineSchemaError):
        apply(connection, value, guard=lambda _: None)


async def test_guard_queries_share_the_migration_deadline(expansion):
    product, value, connection, _ = expansion
    started = None

    def guard(budget):
        nonlocal started
        started = time.monotonic()
        budget.execute("SELECT pg_sleep(4)")

    with pytest.raises(OnlineSchemaError, match="unconfirmed"):
        await asyncio.to_thread(apply, connection, value, guard=guard)
    assert started is not None
    assert time.monotonic() - started < 3
    assert_missing(connection, product.schema, *ADDED, LEDGER)


@pytest.mark.parametrize("change", ["view", "trigger", "rule", "check", "default", "index", "rls", "primary"])
async def test_matching_receipt_values_do_not_authorize_unknown_write_behavior(expansion, change):
    product, value, connection, _ = expansion
    table = sql.Identifier(product.schema, "moyai_app_schema_versions")
    if change == "view":
        connection.execute(sql.SQL("ALTER TABLE {} RENAME TO saved_receipts").format(table))
        connection.execute(sql.SQL("CREATE VIEW {} AS SELECT * FROM {}").format(
            table, sql.Identifier(product.schema, "saved_receipts"),
        ))
    elif change == "trigger":
        function = sql.Identifier(product.schema, "unreviewed_receipt")
        connection.execute(sql.SQL("""
            CREATE FUNCTION {}() RETURNS trigger LANGUAGE plpgsql AS
            $$ BEGIN DELETE FROM moyai.users; RETURN NEW; END $$
        """).format(function))
        connection.execute(sql.SQL("CREATE TRIGGER unreviewed BEFORE INSERT ON {} FOR EACH ROW EXECUTE FUNCTION {}()")
                           .format(table, function))
    elif change == "rule":
        connection.execute(sql.SQL("CREATE RULE unreviewed AS ON INSERT TO {} DO ALSO DELETE FROM moyai.users")
                           .format(table))
    elif change == "check":
        function = sql.Identifier(product.schema, "unreviewed_check")
        connection.execute(sql.SQL("""
            CREATE FUNCTION {}() RETURNS boolean LANGUAGE plpgsql AS
            $$ BEGIN DELETE FROM moyai.users; RETURN true; END $$
        """).format(function))
        connection.execute(sql.SQL("ALTER TABLE {} ADD CONSTRAINT unreviewed CHECK ({}()) NOT VALID")
                           .format(table, function))
    elif change == "default":
        connection.execute(sql.SQL("ALTER TABLE {} ALTER COLUMN applied_at SET DEFAULT now()").format(table))
    elif change == "index":
        connection.execute(sql.SQL("CREATE INDEX unreviewed ON {} (lower(version))").format(table))
    elif change == "rls":
        connection.execute(sql.SQL("ALTER TABLE {} ENABLE ROW LEVEL SECURITY").format(table))
    else:
        connection.execute(sql.SQL("ALTER TABLE {} DROP CONSTRAINT moyai_app_schema_versions_pkey").format(table))
    # None of these DDL changes altered the existing manifest rows. The old
    # INSERT would execute the unreviewed write hooks despite matching values.
    for action in (lambda: inspect(connection, value), lambda: apply(connection, value, guard=lambda _: None)):
        with pytest.raises(OnlineSchemaError, match="receipt_structure_changed"):
            action()
    assert connection.execute("SELECT count(*) FROM moyai.users").fetchone() == (1,)
    assert_missing(connection, product.schema, *ADDED, LEDGER)


async def test_committed_ledger_requires_its_original_primary_key(expansion):
    product, value, connection, _ = expansion
    apply(connection, value, guard=lambda _: None)
    connection.execute(sql.SQL("ALTER TABLE {} DROP CONSTRAINT {}").format(
        sql.Identifier(product.schema, LEDGER), sql.Identifier(LEDGER + "_pkey"),
    ))
    with pytest.raises(OnlineSchemaError, match="receipt_structure_changed"):
        inspect(connection, value)


@pytest.mark.parametrize("target", ["moyai_app_schema_versions", LEDGER, "moyai_goals"])
async def test_postgres18_unvalidated_not_null_is_not_accepted_as_a_verified_table(expansion, target):
    product, value, connection, _ = expansion
    if connection.info.server_version < 180000:
        pytest.skip("NOT NULL catalog constraints require PostgreSQL 18.")
    apply(connection, value, guard=lambda _: None)
    table = sql.Identifier(product.schema, target)
    column = "objective" if target == "moyai_goals" else "manifest" if target == "moyai_app_schema_versions" else "protocol"
    connection.execute(sql.SQL("ALTER TABLE {} ALTER COLUMN {} DROP NOT NULL").format(table, sql.Identifier(column)))
    connection.execute(sql.SQL("ALTER TABLE {} ADD CONSTRAINT unvalidated NOT NULL {} NOT VALID").format(
        table, sql.Identifier(column),
    ))
    # attnotnull is still true. Ignoring every 'n' row would miss the drift.
    assert connection.execute("""
        SELECT attnotnull FROM pg_attribute WHERE attrelid=%s::regclass AND attname=%s
    """, (product.schema + "." + target, column)).fetchone() == (True,)
    with pytest.raises(OnlineSchemaError, match="structure_changed"):
        inspect(connection, value)
