"""Real native transcripts and product cache; deterministic Slack profile boundary."""

import asyncio
from types import SimpleNamespace

import pytest
from sqlalchemy import select, update
from test_application_boundaries import sign_in
from test_product_connections import bridge as canonical_connections

from moyai.contracts import NewMessage, NewSession
from moyai.inbound_events import InboundEvent
from moyai.models import Message, Session, Turn, User
from moyai.slack_mentions import SlackMentionNames

TEAM, PERSON = 'TTEST0001', 'U0B1TDTHL4Q'
TEXT = f'make an IMG of <@{PERSON}>’s face and send it here'
bridge = canonical_connections


@pytest.fixture
def profiles(bridge, monkeypatch):
    state = {'calls': [], 'name': 'Jordan Lee', 'failure': None,
             'installed': {'team_id': TEAM, 'authority': 'installation-one', 'scopes': ['users:read']}}

    async def token():
        return 'synthetic-bot-token'

    async def request(method, url, **kwargs):
        assert method == 'GET' and url == 'https://slack.com/api/users.info'
        assert kwargs['headers'] == {'Authorization': 'Bearer synthetic-bot-token'}
        state['calls'].append(kwargs['params']['user'])
        await asyncio.sleep(0)
        if state['failure']:
            raise state['failure']
        if state.get('on_read'):
            await state['on_read']()
        return state.get('response', {'ok': True, 'user': {
            'id': kwargs['params']['user'], 'team_id': TEAM,
            'profile': {'real_name': state['name'], 'display_name': 'Nickname'},
        }})

    monkeypatch.setattr(bridge.connectors, 'slack_bot_token', token)
    monkeypatch.setattr(bridge.connectors, 'request', request)
    resolver = SlackMentionNames(SimpleNamespace(store=bridge.store, connectors=bridge.connectors,
                                                installation=lambda: dict(state['installed']),
                                                app="dev", bot_token=token))
    return resolver, state, bridge.store


async def admit(runtime, actor):
    session = await runtime.database.create_session(actor, NewSession())
    body = NewMessage.from_event(InboundEvent(
        source='slack', sender_id=actor.id, deduplication_key='mention-source', text=TEXT,
        provenance={'team_id': TEAM, 'channel_id': 'CTEST0001', 'user_id': 'UAUTHOR01',
                    'thread_ts': '1792255700.001', 'message_ts': '1792255700.001'},
    ))
    turn = await runtime.admission.submit(actor, session.id, body)
    return session, turn


async def test_native_api_resolves_existing_mentions_without_changing_text_or_enrolling_users(runtime, actor, profiles):
    resolver, state, store = profiles
    session, turn = await admit(runtime, actor)  # Already-saved rows need no migration.
    runtime.database.slack_mentions = resolver.decorate
    before = store.rows('SELECT id FROM users ORDER BY id')
    async with sign_in(runtime) as client:
        detail = await client.get(f'/api/sessions/{session.id}?include_messages=true')
        assert detail.status_code == 200, detail.text
        message = detail.json()['messages'][0]
        assert message['content'] == TEXT
        assert message['slack_mentions'] == {PERSON: 'Jordan Lee'}
        page = await client.get(f'/api/sessions/{session.id}/messages')
        assert page.json()[0]['slack_mentions'] == message['slack_mentions']
        history = await client.get(f'/api/history/sessions/{session.id}/messages?source=native')
        assert history.status_code == 200, history.text
        assert history.json()['messages'][0]['slack_mentions'] == message['slack_mentions']
        state['name'] = 'Jordan Updated'
        store.execute('UPDATE slack_mention_names SET next_check=0')
        refreshed = (await client.get(f'/api/sessions/{session.id}?include_messages=true')).json()
        assert refreshed['messages'][0]['slack_mentions'] == {PERSON: 'Jordan Updated'}
        assert refreshed['transcript_version'] != detail.json()['transcript_version']
    assert state['calls'] == [PERSON, PERSON]
    assert store.rows('SELECT id FROM users ORDER BY id') == before
    async with runtime.database.sessions() as db:
        saved = await db.scalar(select(Message).where(Message.turn_id == turn.id))
        assert runtime.security.unseal(saved.content).decode() == TEXT
        assert runtime.security.unseal((await db.get(Turn, turn.id)).prompt).decode() == TEXT


async def test_cached_profiles_are_team_scoped_and_parallel_reads_share_lookup(profiles):
    resolver, state, store = profiles
    store.execute('INSERT INTO slack_mention_names VALUES(?,?,?,?)', ('TOTHER001', PERSON, 'Wrong workspace', 0))
    names = await asyncio.gather(*(resolver.names(TEAM, [PERSON]) for _ in range(3)))
    assert names == [{PERSON: 'Jordan Lee'}] * 3
    assert state['calls'] == [PERSON]
    # Reuse the persistent cache after a process restart.
    assert await SlackMentionNames(resolver.slack).names(TEAM, [PERSON]) == names[0]
    assert state['calls'] == [PERSON]


async def test_late_reader_waits_for_the_reserved_profile_lookup(profiles):
    resolver, state, _ = profiles
    started, release = asyncio.Event(), asyncio.Event()

    async def hold_response():
        started.set()
        await release.wait()

    state['on_read'] = hold_response
    first = asyncio.create_task(resolver.names(TEAM, [PERSON]))
    await asyncio.wait_for(started.wait(), timeout=2)
    # The retry reservation has already been saved, but no name is available yet.
    late = asyncio.create_task(resolver.names(TEAM, [PERSON]))
    try:
        finished, _pending = await asyncio.wait({late}, timeout=0.1)
        assert not finished
    finally:
        release.set()
        results = await asyncio.gather(first, late)
    assert results == [{PERSON: 'Jordan Lee'}] * 2
    assert state['calls'] == [PERSON]


async def test_waiting_for_profile_lookup_is_bounded_and_preserves_cached_names(profiles, monkeypatch):
    resolver, state, store = profiles
    store.execute('INSERT INTO slack_mention_names VALUES(?,?,?,?)', (TEAM, PERSON, 'Cached name', 0))
    timeout = asyncio.timeout
    monkeypatch.setattr('moyai.slack_mentions.asyncio.timeout', lambda _seconds: timeout(0.01))
    async with resolver.lock:
        assert await asyncio.wait_for(resolver.names(TEAM, [PERSON]), timeout=1) == {PERSON: 'Cached name'}
    assert state['calls'] == []


async def test_existing_sender_name_wins_without_a_provider_lookup(profiles):
    resolver, state, store = profiles
    with store.connect() as db:
        identity = store.slack_identity_in(db, TEAM, PERSON)
    store.execute('UPDATE users SET name=? WHERE id=?', ('Verified sender', identity))
    store.execute('INSERT INTO slack_mention_names VALUES(?,?,?,?)', (TEAM, PERSON, 'Old name', 0))
    assert await resolver.names(TEAM, [PERSON]) == {PERSON: 'Verified sender'}
    assert state['calls'] == []


@pytest.mark.parametrize('profile_available', [True, False])
async def test_slack_sender_names_are_shared_by_messages_and_debug_trace(runtime, actor, profiles, profile_available):
    resolver, state, _ = profiles
    if not profile_available:
        state['failure'] = TimeoutError('profile unavailable')
    sender = User(id=f'slack:{TEAM}:{PERSON}', username='product:slack-sender',
                  display_name=f'Slack {PERSON}', password='unused')
    async with runtime.database.sessions.begin() as db:
        db.add(sender)
    session = await runtime.database.create_session(actor, NewSession(visibility='shared'))
    text = 'Please inspect the trace.'
    turn = await runtime.database.submit(sender, session.id, NewMessage.from_event(InboundEvent(
        source='slack', sender_id=sender.id, deduplication_key='sender-identity', text=text,
        provenance={'team_id': TEAM, 'channel_id': 'CTEST0001', 'user_id': PERSON,
                    'thread_ts': '1792255700.001', 'message_ts': '1792255700.001'},
    )))
    runtime.database.slack_mentions = resolver.decorate
    async with sign_in(runtime) as client:
        trace_response = await client.get(f'/api/sessions/{session.id}/debug-trace')
        assert trace_response.status_code == 200
        step = trace_response.json()['steps'][0]
        message_response = await client.get(f'/api/sessions/{session.id}/messages')
        assert message_response.status_code == 200
        message = message_response.json()[0]
        history_response = await client.get(f'/api/history/sessions/{session.id}/messages?source=native')
        assert history_response.status_code == 200
    name = 'Jordan Lee' if profile_available else None
    assert message['author_name'] == name
    assert history_response.json()['messages'][0]['author_name'] == name
    assert step['message'] == message['content'] == text
    expected_author = {
        'turn_id': turn.id, 'turn_status': 'queued', 'author': name or 'Unknown sender',
        'author_id': sender.id, 'author_relationship': 'teammate', 'message_source': 'slack',
    }
    assert {key: step['extra'][key] for key in expected_author} == expected_author
    assert state['calls'] == [PERSON]  # Sender resolution does not need an @mention in the body.


async def test_saved_sender_email_is_a_fallback_when_slack_profile_is_unavailable(profiles):
    resolver, state, store = profiles
    with store.connect() as db:
        identity = store.slack_identity_in(db, TEAM, PERSON)
    store.execute('UPDATE users SET email=? WHERE id=?', ('jordan@example.test', identity))
    state['installed']['scopes'] = []
    assert await resolver.names(TEAM, [PERSON]) == {PERSON: 'jordan@example.test'}
    assert state['calls'] == []


@pytest.mark.parametrize('response', [
    {'ok': False, 'error': 'missing_scope'},
    {'ok': True, 'user': {'id': PERSON, 'team_id': 'TOTHER001', 'profile': {'real_name': 'Wrong team'}}},
    {'ok': True, 'user': {'id': 'UOTHER001', 'team_id': TEAM, 'profile': {'real_name': 'Wrong user'}}},
    {'ok': True, 'user': {'id': PERSON, 'team_id': TEAM, 'profile': 'invalid'}},
])
async def test_unverified_profiles_keep_original_id_and_back_off(profiles, response):
    resolver, state, store = profiles
    state['response'] = response
    assert await resolver.names(TEAM, [PERSON]) == {}
    assert await resolver.names(TEAM, [PERSON]) == {}
    assert state['calls'] == [PERSON]
    assert store.rows('SELECT name FROM slack_mention_names') == [{'name': ''}]


async def test_failure_retains_last_known_name_and_rotation_discards_lookup(profiles):
    resolver, state, store = profiles
    store.execute('INSERT INTO slack_mention_names VALUES(?,?,?,?)', (TEAM, PERSON, 'Last known name', 0))
    state['failure'] = TimeoutError('provider unavailable')
    assert await resolver.names(TEAM, [PERSON]) == {PERSON: 'Last known name'}
    state['failure'] = None
    store.execute('UPDATE slack_mention_names SET next_check=0')
    async def rotate():
        state['installed']['authority'] = 'replacement-installation'
    state['on_read'] = rotate
    assert await resolver.names(TEAM, [PERSON]) == {PERSON: 'Last known name'}
    assert store.rows('SELECT name FROM slack_mention_names') == [{'name': 'Last known name'}]


async def test_only_proven_slack_user_messages_resolve_and_no_scope_uses_cache(profiles):
    resolver, state, store = profiles
    rows = [{'id': 1, 'role': 'user', 'content': TEXT}, {'id': 2, 'role': 'assistant', 'content': TEXT},
            {'id': 3, 'role': 'user', 'content': TEXT}]
    await resolver.decorate(rows, {1: {'kind': 'web'}, 2: {'kind': 'slack', 'team_id': TEAM},
                                    3: {'kind': 'slack', 'team_id': TEAM, 'deleted': True}})
    assert all('slack_mentions' not in row for row in rows)
    assert state['calls'] == []
    state['installed']['scopes'] = []
    assert await resolver.names(TEAM, [PERSON]) == {}
    store.execute('INSERT INTO slack_mention_names VALUES(?,?,?,?)', (TEAM, PERSON, 'Cached name', 0))
    assert await resolver.names(TEAM, [PERSON]) == {PERSON: 'Cached name'}
    assert state['calls'] == []


@pytest.mark.parametrize('source', [
    None,
    {'kind': 'web'},
    {'kind': 'slack', 'team_id': TEAM, 'user_id': PERSON, 'deleted': True},
    {'kind': 'slack', 'team_id': TEAM, 'user_id': 'UOTHER001'},
    {'kind': 'slack', 'team_id': 'TOTHER001', 'user_id': PERSON},
])
async def test_sender_lookup_requires_matching_undeleted_slack_provenance(profiles, source):
    resolver, state, _ = profiles
    rows = [{'id': 1, 'role': 'user', 'content': 'No mentions',
             'author_id': f'slack:{TEAM}:{PERSON}', 'author_name': None}]
    await resolver.decorate(rows, {1: source})
    assert rows[0]['author_name'] is None
    assert state['calls'] == []


@pytest.mark.parametrize('export', [False, True])
async def test_access_is_rechecked_after_profile_lookup(runtime, actor, profiles, export):
    from fastapi import HTTPException

    from moyai.debug_trace import debug_trace

    resolver, state, _ = profiles
    session, _ = await admit(runtime, actor)
    runtime.database.slack_mentions = resolver.decorate
    async def revoke():
        async with runtime.database.sessions.begin() as db:
            await db.execute(update(Session).where(Session.id == session.id).values(deleted=True))
    state['on_read'] = revoke
    with pytest.raises(HTTPException):
        if export:
            await debug_trace(runtime, actor, session.id)
        else:
            await runtime.database.messages(actor, session.id)


@pytest.mark.parametrize('revocation', [{'enabled': False}, {'auth_version': 2}])
async def test_debug_export_rechecks_account_after_profile_lookup(runtime, actor, profiles, revocation):
    from fastapi import HTTPException

    from moyai.debug_trace import debug_trace

    resolver, state, _ = profiles
    session, _ = await admit(runtime, actor)
    runtime.database.slack_mentions = resolver.decorate

    async def revoke():
        async with runtime.database.sessions.begin() as db:
            await db.execute(update(User).where(User.id == actor.id).values(**revocation))

    state['on_read'] = revoke
    with pytest.raises(HTTPException) as error:
        await debug_trace(runtime, actor, session.id)
    assert error.value.status_code == 401
