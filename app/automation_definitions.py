"""Shared automation validation contracts, independent of either execution runtime."""

import re
from datetime import UTC, datetime
from typing import Annotated, Literal
from urllib.parse import urlsplit
from uuid import uuid4
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator
from temporalio.client import ScheduleCalendarSpec, ScheduleRange, ScheduleSpec

from .automation_sources import EventTrigger
from .repository_identity import canonical_repository_url, repository_provider


class SelfManagement(BaseModel):
    model_config = ConfigDict(json_schema_serialization_defaults_required=True, extra='forbid')
    instructions: bool = False
    schedule: bool = False

    def allowed(self):
        return [key for key, value in self.model_dump().items() if value]


class Timing(BaseModel):
    model_config = ConfigDict(json_schema_serialization_defaults_required=True, extra='forbid')
    frequency: Literal['hourly', 'daily', 'weekdays', 'weekly', 'cron', 'once'] = 'weekdays'
    time: str = Field(default='09:00', pattern=r'^([01]\d|2[0-3]):[0-5]\d$')
    weekday: int = Field(default=1, ge=0, le=6)  # Sunday = 0, as in Temporal.
    timezone: str = Field(default='America/Los_Angeles', max_length=100)
    cron: str = Field(default='', max_length=200)
    run_at: datetime | None = None
    start_at: datetime | None = Field(default=None, description='Optional earliest scheduled admission, as an exact instant with a timezone.')
    end_at: datetime | None = Field(default=None, description='Optional last scheduled admission, as an exact instant with a timezone. Already admitted work continues.')

    @model_validator(mode='after')
    def valid_schedule(self):
        for field in ('start_at', 'end_at'):
            value = getattr(self, field)
            if value is not None:
                if value.utcoffset() is None:
                    raise ValueError('Schedule bounds must include a timezone.')
                setattr(self, field, value.astimezone(UTC))
        if self.start_at is not None and self.end_at is not None and self.start_at >= self.end_at:
            raise ValueError('The schedule end must be after its start.')
        if self.frequency == 'once':
            if not self.run_at or self.run_at.utcoffset() is None:
                raise ValueError('Choose a one-time date with its timezone.')
            self.run_at = self.run_at.astimezone(UTC).replace(microsecond=0)
            if not self.within_window(self.run_at):
                raise ValueError('The one-time run must be inside its schedule window.')
        if self.frequency == 'cron':
            fields = self.cron.split()
            if len(fields) != 5:
                raise ValueError('Use five cron fields: minute hour day month weekday.')
            for field, (low, high) in zip(fields, [(0,59),(0,23),(1,31),(1,12),(0,7)]):
                for part in field.split(','):
                    if not re.fullmatch(r'(\*|\d+(?:-\d+)?)(?:/\d+)?', part):
                        raise ValueError('Use numeric cron fields with *, lists, ranges, or / steps.')
                    value, *step = part.split('/')
                    values = [int(n) for n in value.split('-')] if value != '*' else []
                    if any(n < low or n > high for n in values) or (len(values) == 2 and values[0] > values[1]) or (step and not 1 <= int(step[0]) <= high-low+1):
                        raise ValueError('Cron contains an out-of-range value.')
        return self

    @field_validator('timezone')
    @classmethod
    def valid_zone(cls, value):
        try:
            ZoneInfo(value)
        except (ZoneInfoNotFoundError, ValueError):
            raise ValueError('Choose a valid IANA timezone, such as America/Los_Angeles.') from None
        return value

    def within_window(self, at: datetime) -> bool:
        """Temporal bounds are inclusive; this does not match recurrence rules."""
        return (self.start_at is None or at >= self.start_at) and (self.end_at is None or at <= self.end_at)

    def spec(self):
        if self.frequency == 'cron':
            return ScheduleSpec(cron_expressions=[self.cron], time_zone_name=self.timezone,
                                start_at=self.start_at, end_at=self.end_at)
        if self.frequency == 'once':
            at = self.run_at
            return ScheduleSpec(time_zone_name='UTC', start_at=self.start_at, end_at=self.end_at, calendars=[ScheduleCalendarSpec(
                year=[ScheduleRange(at.year)], month=[ScheduleRange(at.month)], day_of_month=[ScheduleRange(at.day)],
                hour=[ScheduleRange(at.hour)], minute=[ScheduleRange(at.minute)], second=[ScheduleRange(at.second)])])
        hour, minute = map(int, self.time.split(':'))
        days = [ScheduleRange(1, 5)] if self.frequency == 'weekdays' else [ScheduleRange(self.weekday)] if self.frequency == 'weekly' else [ScheduleRange(0, 6)]
        return ScheduleSpec(time_zone_name=self.timezone, start_at=self.start_at, end_at=self.end_at, calendars=[ScheduleCalendarSpec(
            hour=[ScheduleRange(0, 23)] if self.frequency == 'hourly' else [ScheduleRange(hour)],
            minute=[ScheduleRange(minute)], day_of_week=days)])


class Trigger(BaseModel):
    model_config = ConfigDict(json_schema_serialization_defaults_required=True, extra='forbid')
    id: str = Field(default_factory=lambda: uuid4().hex, pattern=r'^[A-Za-z0-9_-]{1,40}$')
    schedule: Timing | None = None
    event: EventTrigger | None = None

    @model_validator(mode='after')
    def one_source(self):
        if bool(self.schedule) == bool(self.event):
            raise ValueError('Each trigger must have one schedule or one event source.')
        return self


class AttentionSource(BaseModel):
    model_config = ConfigDict(json_schema_serialization_defaults_required=True, extra='forbid')
    connection_id: str = Field(pattern=r'^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$')
    source: str = Field(min_length=1, max_length=1000, pattern=r'^https://[^@\s?#]+$',
                        description='Owner-approved GitHub repository URL. Restricted discovery currently supports the official GitHub read-only MCP connection.')

    @field_validator('source')
    @classmethod
    def github_repository(cls, value):
        parsed = urlsplit(value)
        parts = parsed.path.strip('/').removesuffix('.git').split('/')
        if parsed.netloc.lower() != 'github.com' or len(parts) != 2 or not all(
            re.fullmatch(r'[A-Za-z0-9_.-]+', part) and part not in {'.', '..'} for part in parts
        ):
            raise ValueError('Choose a GitHub repository URL, such as https://github.com/owner/repository.')
        return f'https://github.com/{parts[0]}/{parts[1]}'


class Definition(BaseModel):
    model_config = ConfigDict(json_schema_serialization_defaults_required=True, extra='forbid', str_strip_whitespace=True)
    name: str = Field(min_length=2, max_length=100)
    prompt: str = Field(min_length=3)
    kind: Literal['task', 'attention'] = Field(
        default='task',
        description='Attention checks read selected accounts and quietly decide whether to message the owner in their Dot chat. They cannot take external actions.',
    )
    attention_mode: Literal['focused', 'discovery'] = Field(
        default='focused',
        description='Discovery is one standing check of approved accounts for useful developments, without per-item reminders. Its prompt supplies private priorities to judgment and is never sent to the account-reading agent.',
    )
    attention_sources: list[AttentionSource] = Field(
        default_factory=list, max_length=4,
        description='Optional owner-approved starting locations for discovery. Omit to check account-native recent activity.',
    )
    visibility: Literal['private', 'shared'] = Field(
        default='shared', description='Private definitions and runs are visible only to their owner. Fixed after creation.',
    )
    connection_ids: list[Annotated[str, Field(pattern=r'^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$')]] = Field(
        default_factory=list, max_length=30,
        description='Exact authorized connection IDs for new-chat runs. Existing-chat runs retain that chat’s selected accounts.',
    )
    session_id: str | None = Field(
        default=None, pattern=r'^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$',
        description='Continue an owned chat with matching visibility on every run, retaining its history and computer. Omit for a new chat each run.',
    )
    bot_id: str | None = Field(
        default=None, pattern=r'^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$',
        description='Message this bot’s current web coordinator. Bot access controls apply; its current accounts, instructions and models supply execution authority. Fixed after creation.',
    )
    triggers: list[Trigger] = Field(min_length=1)
    max_runs_per_hour: int | None = Field(default=50, ge=1)
    queue_events: bool = False
    metadata: dict[Annotated[str, Field(min_length=1)], str] = Field(default_factory=dict)
    self_management: SelfManagement = Field(default_factory=SelfManagement,
        description='Owner-authorized changes this automation and its workers may make to its own instructions or existing schedules. Enable only when the owner requests this. Other definition fields remain fixed.')
    repo_url: str = Field(default='', max_length=500)
    github_repository_id: int | None = Field(default=None, gt=0, strict=True)
    gitlab_project_id: int | None = Field(default=None, gt=0, strict=True)
    environment_id: str = Field(default='auto', pattern=r'^(auto|none|[0-9a-f]{32})$',
                                description='Reusable project environment id from automation_environments. Each run pins its active validated build. auto matches the repository, or the workspace default when no repository is set; none uses base tools.')
    plugins: list[Literal['linear', 'github', 'gitlab', 'slack', 'notion']] = Field(default_factory=list, max_length=5)
    model: str = Field(default='', max_length=120)
    # Left out of a saved definition when unset, so a release without this field can still read it.
    cli: Literal['codex', 'claude_code', 'opencode'] | None = Field(
        default=None, exclude_if=lambda value: value is None,
        description='Coding CLI that runs each new-chat run in place of the built-in agent. Existing-chat runs use that chat’s own agent. Left out of a chat tool call, an edit keeps the saved choice and a new automation gets the chat’s own CLI, if it has one.',
    )
    # Missing on old saved definitions: preserve their original runtime.
    harness: str = Field(default='hermes', min_length=1, max_length=80)
    mode: Literal['modal', 'demo'] = 'modal'

    @model_validator(mode='before')
    @classmethod
    def upgrade_single_trigger(cls, value):
        if not isinstance(value, dict):
            return value
        data = dict(value)
        timing, event = data.pop('timing', None), data.pop('event', None)
        if 'triggers' not in data:
            if event:
                event = dict(event)
                if 'max_runs_per_hour' in event:
                    data.setdefault('max_runs_per_hour', event.pop('max_runs_per_hour'))
                data['triggers'] = [{'id': 'default', 'event': event}]
            else:
                data['triggers'] = [{'id': 'default', 'schedule': timing or {}}]
        sources = [t.model_dump() if isinstance(t, BaseModel) else t for t in data['triggers']] if isinstance(data['triggers'], list) else []
        events = [t.get('event') for t in sources if isinstance(t, dict)]
        events = [e.model_dump() if isinstance(e, BaseModel) else e for e in events]
        if 'max_runs_per_hour' not in data and any(e.get('provider') == 'slack' and e.get('event') == 'message.posted' for e in events if isinstance(e, dict)):
            data['max_runs_per_hour'] = 150
        return data

    @model_validator(mode='after')
    def distinct_triggers(self):
        if self.bot_id is not None and (
            self.kind != 'task' or self.visibility != 'private'
            or self.session_id or self.connection_ids or self.plugins or self.model or self.cli
            or self.repo_url or self.github_repository_id or self.gitlab_project_id
            or self.environment_id != 'none' or self.mode != 'modal'
            or self.self_management.allowed() or any(trigger.event for trigger in self.triggers)
        ):
            raise ValueError('Bot automations require private calendar triggers and use the bot’s current settings; do not select personal accounts, a chat, project, model or self-management.')
        if self.attention_sources and (
            self.attention_mode != 'discovery'
            or not {source.connection_id for source in self.attention_sources}.issubset(set(self.connection_ids))
        ):
            raise ValueError('Restricted discovery sources must belong to selected accounts.')
        if self.attention_mode == 'discovery' and (
            self.kind != 'attention' or len(self.prompt) > 2000
            or len(self.triggers) != 1
        ):
            raise ValueError('Discovery requires one attention schedule and scan instructions of at most 2000 characters.')
        if len({t.id for t in self.triggers}) != len(self.triggers):
            raise ValueError('Each trigger needs a unique identifier.')
        if self.visibility == 'private' and any(t.event for t in self.triggers):
            raise ValueError('Private automations support calendar schedules. Event sources require a shared automation.')
        if self.visibility == 'private' and self.plugins:
            raise ValueError('Private automations require exact connection_ids or the selected chat’s accounts.')
        if self.kind == 'attention' and (
            self.visibility != 'private' or any(t.event for t in self.triggers)
            or self.repo_url or self.environment_id != 'none' or self.plugins or self.cli
            or self.self_management.allowed()
        ):
            raise ValueError('Attention checks require a private Dot chat, calendar schedules, no project, environment_id="none", and no self-management.')
        if self.gitlab_project_id is not None and (
            not self.repo_url or repository_provider(self.repo_url) != 'gitlab'
            or self.github_repository_id is not None
        ):
            raise ValueError('A GitLab project ID requires its GitLab repository URL.')
        if self.repo_url and repository_provider(self.repo_url) == 'gitlab' and self.github_repository_id is not None:
            raise ValueError('A GitHub repository ID cannot select a GitLab project.')
        return self

    @field_validator('repo_url')
    @classmethod
    def repository(cls, value):
        return canonical_repository_url(value)


class Save(BaseModel):
    model_config = ConfigDict(extra='forbid')
    definition: Definition
    revision: int = Field(default=0, ge=0)


class Toggle(BaseModel):
    model_config = ConfigDict(extra='forbid')
    revision: int = Field(ge=1)
    paused: bool


class Launch(BaseModel):
    model_config = ConfigDict(extra='forbid')
    revision: int = Field(ge=1)
    client_id: str = Field(pattern=r'^[A-Za-z0-9_-]{8,80}$')


class Claim(BaseModel):
    model_config = ConfigDict(extra='forbid', str_strip_whitespace=True)
    item_key: str = Field(min_length=1, max_length=160, pattern=r'^[A-Za-z0-9][A-Za-z0-9_.:/-]*$')


# Original Temporal schedule synchronization receipt, retained for drain checks.
SCHEDULE_VERSION = 1
