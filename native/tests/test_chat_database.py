"""Native chat reads over disposable PostgreSQL and deterministic Slack membership."""
from __future__ import annotations

import os
import subprocess
import sys
from collections import Counter
from datetime import UTC, datetime, timedelta
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
from statistics import median
from time import perf_counter

import httpx
import pytest
import test_slack_audience as fixtures
from sqlalchemy import event, select, update

from moyai.api import create_app
from moyai.contracts import NewSession
from moyai.models import Message, MessageSource, Session, Turn

pytestmark = pytest.mark.skipif(not os.getenv('MOYAI_TEST_POSTGRES'), reason='Disposable local PostgreSQL required.')
product_database = fixtures.product_database
admitted_product = fixtures.admitted_product
slack_admission = fixtures.slack_admission
audience = fixtures.audience


async def seed_chat(product, *, turns: int, linked: bool, start=0, session_id=None):
    database = product.database
    if linked:
        session_id, author_id = session_id or product.session_id, product.raw_principal.id
        async with database.sessions.begin() as db:
            for row in await db.scalars(select(Turn).where(Turn.session_id == session_id)):
                row.status = 'completed'
    else:
        session_id = session_id or (await database.create_session(product.actor, NewSession())).id
        author_id = product.actor.id
    async with database.sessions.begin() as db:
        (await db.get(Session, session_id)).status = 'idle'
        for i in range(start, start + turns):
            turn_id = f'chat-turn-{i}'
            stamp = (datetime(2026, 10, 1, tzinfo=UTC) + timedelta(seconds=i)).isoformat()
            db.add(Turn(id=turn_id, session_id=session_id, actor_id=author_id, request_key=str(i),
                        request_fingerprint='a' * 64, prompt=database.security.seal('Question'), model='test',
                        status='completed', workflow_id=turn_id, created_at=stamp, finished_at=stamp))
            await db.flush()
            for j in range(2):
                identity = f'chat-message-{i}-{j}'
                db.add(Message(session_id=session_id, turn_id=turn_id, author_id=author_id if j == 0 else None,
                               role='user' if j == 0 else 'assistant', identity=identity,
                               content=database.security.seal('Public message https://github.com/example/project/pull/1'),
                               created_at=stamp))
                await db.flush()
                db.add(MessageSource(message_identity=identity, kind='web', mirror=True,
                                     data=database.security.seal({'kind': 'web'})))
    return session_id


async def seed_context(product, session_id):
    """A small public transcript can still retain megabytes of private context."""
    context = product.database.security.seal(os.urandom(840_000).hex())
    async with product.database.sessions.begin() as db:
        await db.execute(update(Session).where(Session.id == session_id).values(conversation=context))
        await db.execute(update(Turn).where(Turn.session_id == session_id).values(
            conversation=context, preparation=product.database.security.seal({'prepared': True}),
        ))


async def measure_chat(product, session_id, *, samples=7, app_factory=create_app):
    runtime = product.runtime
    app = app_factory(runtime, run_dispatcher=False)
    stats, results, rows = {}, {}, []
    active = None
    original_unseal = runtime.security.unseal

    def unseal(value):
        started = perf_counter()
        result = original_unseal(value)
        if active is not None:
            active['decrypt_ms'] += (perf_counter() - started) * 1000
        return result

    def before(conn, cursor, statement, parameters, context, many):
        context.chat_started = perf_counter()

    def after(conn, cursor, statement, parameters, context, many):
        if active is not None:
            active['sql_ms'] += (perf_counter() - context.chat_started) * 1000
            active['queries'] += 1
            active['statements'][' '.join(statement.split())] += 1
            projection = statement.partition('FROM')[0]
            if any(column in projection for column in (
                'moyai_sessions.conversation', 'moyai_sessions.snapshot',
                'moyai_turns.conversation', 'moyai_turns.preparation', 'moyai_turns.prompt',
            )):
                active['context_reads'] += 1

    engines = [runtime.database.engine.sync_engine, product.source.sync_engine]
    for engine in engines:
        event.listen(engine, 'before_cursor_execute', before)
        event.listen(engine, 'after_cursor_execute', after)
    runtime.security.unseal = unseal
    try:
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test',
                                    cookies={'workspace_session': product.cookie}) as client:
            for sample in range(samples + 1):
                workflow_started = perf_counter()
                for name, path in (
                    ('chat', f'/api/sessions/{session_id}?resolve=true&include_activity=false&include_messages=true'),
                    ('workspace', f'/api/sessions/{session_id}/workspace'),
                ):
                    active = {'queries': 0, 'sql_ms': 0., 'decrypt_ms': 0., 'context_reads': 0,
                              'statements': Counter()}
                    started = perf_counter()
                    response = await client.get(path)
                    elapsed = (perf_counter() - started) * 1000
                    assert response.status_code == 200, response.text
                    if name not in results:
                        results[name] = response.json()
                    assert response.json() == results[name]
                    if sample:
                        rows.append((name, elapsed, active))
                if sample:
                    parts = [info for _, _, info in rows[-2:]]
                    combined = {key: sum(info[key] for info in parts)
                                for key in ('queries', 'sql_ms', 'decrypt_ms', 'context_reads')}
                    combined['statements'] = parts[0]['statements'] + parts[1]['statements']
                    rows.append(('chat_and_workspace', (perf_counter() - workflow_started) * 1000, combined))
    finally:
        runtime.security.unseal = original_unseal
        for engine in engines:
            event.remove(engine, 'before_cursor_execute', before)
            event.remove(engine, 'after_cursor_execute', after)
    for name in ('chat', 'workspace', 'chat_and_workspace'):
        measured = [(ms, info) for kind, ms, info in rows if kind == name]
        stats[name] = {'http_ms': round(median(ms for ms, _ in measured), 2),
                       'sql_ms': round(median(info['sql_ms'] for _, info in measured), 2),
                       'decrypt_ms': round(median(info['decrypt_ms'] for _, info in measured), 2),
                       'queries': measured[-1][1]['queries'],
                       'context_reads': measured[-1][1]['context_reads'],
                       'top_queries': measured[-1][1]['statements'].most_common(6)}
    return stats, results


def baseline_app(monkeypatch, tmp_path, product):
    """Load exact original routes for opt-in comparison, without editing checkout files."""
    base = 'a4342e469aebdad0399dc167b70aa3f15016fdb3'
    root = Path(__file__).resolve().parents[2]
    modules = {}
    for name in ('database', 'product_routes', 'slack_audience', 'history_handoff', 'workspace', 'api'):
        path = f'native/src/moyai/{name}.py'
        source = subprocess.check_output(['git', 'show', f'{base}:{path}'], cwd=root, text=True)
        saved = tmp_path / f'{name}.py'
        saved.write_text(source)
        spec = spec_from_file_location(f'moyai._chat_baseline_{name}', saved)
        assert spec is not None and spec.loader is not None
        module = module_from_spec(spec)
        monkeypatch.setitem(sys.modules, module.__name__, module)
        spec.loader.exec_module(module)
        modules[name] = module
    monkeypatch.setitem(sys.modules, 'moyai.product_routes', modules['product_routes'])
    monkeypatch.setattr(fixtures, 'prefetch_sessions', modules['slack_audience'].prefetch_sessions)
    monkeypatch.setattr('moyai.history_handoff.turn_run_ids', modules['history_handoff'].turn_run_ids)
    for name in ('allowed_session', 'execution_session', 'check_source_audience', 'session', 'messages'):
        monkeypatch.setattr(type(product.database), name, getattr(modules['database'].Database, name))
    modules['api'].workspace_routes = modules['workspace'].routes
    return modules['api'].create_app
