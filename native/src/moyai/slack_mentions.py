"""Display-only names for receipt-backed native Slack messages.

Reuse the product's workspace-scoped name cache, without enrolling mentioned
people as users or changing authored text, turn prompts, or personal access.
"""

from __future__ import annotations

import asyncio
import logging
import re
import time

from app.db import database as source_database
from app.slack_apps import SlackApp, saved_slack_app
from app.slack_mentions import MAX_MENTIONS, MENTION, profile_name

logger = logging.getLogger(__name__)


def _profile_names(rows: dict) -> dict[str, str]:
    return {user: name for user, row in rows.items()
            if (name := profile_name(row['sender_name'], user) or profile_name(row['name'], user)
                or profile_name(row['sender_email'], user))}


class SlackMentionNames:
    def __init__(self, slack):
        self.slack = slack
        self.lock = asyncio.Lock()

    def cached(self, team: str, users: list[str]) -> dict:
        targets = ','.join('(?)' for _ in users)
        rows = self.slack.store.rows(f'''WITH targets(user_id) AS (VALUES {targets})
            SELECT targets.user_id,n.name,n.next_check,u.name AS sender_name,u.email AS sender_email
            FROM targets LEFT JOIN slack_mention_names n ON n.team_id=? AND n.user_id=targets.user_id
            LEFT JOIN users u ON u.id='slack:'||?||':'||targets.user_id''', (*users, team, team))
        return {row['user_id']: row for row in rows}

    async def names(self, team: str, users: list[str]) -> dict[str, str]:
        # A retry reservation can belong to a lookup still in flight. Read the
        # cache under the same lock so concurrent readers receive its result.
        try:
            async with asyncio.timeout(8), self.lock:
                return await self._names(team, users)
        except TimeoutError:
            # Preserve the bounded wait and any previously verified names.
            return _profile_names(await source_database(self.cached, team, users))

    async def _names(self, team: str, users: list[str]) -> dict[str, str]:
        rows = await source_database(self.cached, team, users)
        names = _profile_names(rows)
        due = [user for user, row in rows.items() if not profile_name(row['sender_name'], user)
               and (row['next_check'] or 0) <= time.time()]
        if not due:
            return names
        try:
            # One bounded lookup window per page, including concurrent readers.
            # Cached names remain usable during provider failures/rate limits.
            async with asyncio.timeout(8):
                installed = await source_database(self.slack.installation)
                if installed['team_id'] != team or 'users:read' not in installed.get('scopes', []):
                    return names
                rows = await source_database(self.cached, team, users)
                slots = asyncio.Semaphore(5)

                async def resolve(user, row):
                    async with slots:
                        name, retry = profile_name(row['name'], user), 300
                        # Reserve the retry window before I/O, including timeouts.
                        await source_database(self.slack.store.execute, '''
                            INSERT INTO slack_mention_names(team_id,user_id,name,next_check) VALUES(?,?,?,?)
                            ON CONFLICT(team_id,user_id) DO UPDATE SET next_check=excluded.next_check
                        ''', (team, user, name, time.time() + retry))
                        try:
                            token = await self.slack.bot_token()
                            result = await self.slack.connectors.request(
                                'GET', 'https://slack.com/api/users.info',
                                headers={'Authorization': 'Bearer ' + token}, params={'user': user},
                                allowed_errors=('user_not_found', 'missing_scope', 'ratelimited'),
                            )
                            profile = result.get('user')
                            if (not result.get('ok') or not isinstance(profile, dict)
                                    or profile.get('id') != user or profile.get('team_id') != team):
                                raise ValueError('Mention profile did not match')
                            details = profile.get('profile') or {}
                            name = (profile_name(details.get('real_name'), user)
                                    or profile_name(details.get('display_name'), user)
                                    or profile_name(profile.get('real_name'), user))
                            if not name:
                                raise ValueError('Mention profile has no name')
                            retry = 3600
                        except Exception:  # noqa: BLE001 - display failures never block the transcript
                            name = profile_name(row['name'], user)
                        current = await source_database(self.slack.installation)
                        if current['authority'] != installed['authority']:
                            return
                        await source_database(self.slack.store.execute, '''
                            INSERT INTO slack_mention_names(team_id,user_id,name,next_check) VALUES(?,?,?,?)
                            ON CONFLICT(team_id,user_id) DO UPDATE SET name=excluded.name,next_check=excluded.next_check
                        ''', (team, user, name, time.time() + retry))
                        if name:
                            names[user] = name

                # Bound cold provider work, not the displayed cached names.
                # Subsequent reads can resolve the next batch after this one.
                pending = [user for user, row in rows.items() if not profile_name(row['sender_name'], user)
                           and (row['next_check'] or 0) <= time.time()][:MAX_MENTIONS]
                names.update(_profile_names(rows))
                async with asyncio.TaskGroup() as tasks:
                    for user in pending:
                        tasks.create_task(resolve(user, rows[user]))
        except Exception as error:  # noqa: BLE001 - keep cached names when the provider is unavailable
            logger.debug('Slack mention lookup unavailable (%s)', type(error).__name__)
        return names

    async def decorate(self, messages: list[dict], sources: dict[int, dict | None]) -> bool:
        groups: dict[tuple[SlackApp, str], list[tuple[dict, list[str]]]] = {}
        for message in messages:
            source = sources.get(message['id']) or {}
            team = source.get('team_id', '')
            if (message['role'] != 'user' or source.get('kind') != 'slack' or source.get('deleted')
                    or not re.fullmatch(r'T[A-Z0-9]{7,30}', team)):
                continue
            users = list(dict.fromkeys(MENTION.findall(message['content'])))[:MAX_MENTIONS]
            sender = source.get('user_id', '')
            if (re.fullmatch(r'[UW][A-Z0-9]{7,30}', sender)
                    and message.get('author_id') == f'slack:{team}:{sender}'
                    and not message.get('author_name')):
                users = list(dict.fromkeys([sender, *users]))
            if users:
                groups.setdefault((saved_slack_app(source.get('slack_app')), team), []).append((message, users))
        for (app, team), entries in groups.items():
            users = list(dict.fromkeys(user for _, ids in entries for user in ids))
            try:
                service = self if app == self.slack.app else self.slack.for_app(app).mention_names
                names = await service.names(team, users)
            except Exception as error:  # noqa: BLE001 - optional display cache must not hide messages
                logger.debug('Slack mention cache unavailable (%s)', type(error).__name__)
                continue
            for message, ids in entries:
                mentions = set(MENTION.findall(message['content']))
                message['slack_mentions'] = {user: names[user] for user in ids if user in names and user in mentions}
                sender = (sources.get(message['id']) or {}).get('user_id')
                if (sender in names and message.get('author_id') == f'slack:{team}:{sender}'
                        and not message.get('author_name')):
                    message['author_name'] = names[sender]
        return bool(groups)


async def format_reply(runtime, thread, text: str, *, product=None) -> str:
    """One policy for final replies, commentary and mirrored web messages.

    A profile lookup grants display only. Only accepted human Slack text in this
    exact destination can authorize a ping, and never the installation's bot.
    Without a verified installation identity, keep the standalone no-ping policy.
    """
    import json

    from app.slack_format import mention_ids, slack_text
    from sqlalchemy import select

    from .models import Message, MessageSource, User

    users = mention_ids(text, escaped=True)
    if not users:
        return slack_text(text)
    mentions: set[str] = set()
    names: dict[str, str] = {}
    if product is not None:
        try:
            installed = await source_database(product.installation)
        except Exception as error:  # noqa: BLE001 - formatting must not block durable delivery
            logger.debug('Slack mention installation unavailable (%s)', type(error).__name__)
            installed = {}
        if installed.get('team_id') == thread.team_id and installed.get('user_id'):
            async with runtime.database.sessions() as db:
                rows = (await db.execute(select(Message.content, MessageSource.data).join(
                    MessageSource, MessageSource.message_identity == Message.identity,
                ).where(Message.session_id == thread.session_id, Message.role == 'user',
                        MessageSource.kind == 'slack'))).all()
            for content, data in rows:
                source = json.loads(runtime.security.unseal(data))
                if (source.get('kind') == 'slack' and not source.get('deleted')
                        and source.get('edited_in') != 'web'
                        and saved_slack_app(source.get('slack_app')) == saved_slack_app(thread.slack_app)
                        and all(source.get(key) == getattr(thread, key)
                                for key in ('team_id', 'channel_id', 'thread_ts'))):
                    mentions.update(mention_ids(runtime.security.unseal(content).decode()) & users)
            mentions.discard(installed['user_id'])
            try:
                # Bounded, workspace-scoped cache already handles provider failure,
                # missing users:read, retry windows and installation rotation.
                unresolved = sorted(users - mentions)[:MAX_MENTIONS]
                if unresolved:
                    names = await product.mention_names.names(thread.team_id, unresolved)
            except Exception as error:  # noqa: BLE001 - unresolved references stay literal
                logger.debug('Slack reply names unavailable (%s)', type(error).__name__)
    elif runtime.settings.slack_team_id == thread.team_id:
        # Standalone has no product directory or verified bot identity. Display
        # already-linked accounts without introducing new provider calls or pings.
        async with runtime.database.sessions() as db:
            rows = (await db.execute(select(User.slack_user_id, User.display_name).where(
                User.slack_user_id.in_(users), User.enabled.is_(True),
            ))).all()
        names = {user: name for user, value in rows if (name := profile_name(value, user))}
    return slack_text(text, frozenset(mentions), mention_names=names)
