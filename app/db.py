import asyncio
from collections.abc import Callable
import hashlib
import json
import os
import time
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from uuid import uuid4

from .database import PostgresDatabase, sqlite_connection, connection_scope
from .attachments import Attachments
from .blob_storage import ArtifactStore, ObjectStorage
from .slack_mentions import SlackMentions
from .scheduling_diagnostics import age_ms, record, slow_database


# Shared by scoped selection (before LIMIT) and the returned match excerpts.
# Read canonical messages so edits and deletion need no index synchronization.
SESSION_SEARCH_CTE = """WITH search_input(term) AS (VALUES {terms}),
    searchable_sessions AS (
        SELECT r.id,r.parent_run_id,roots.root_id,term,
            strpos(unicode_lower(r.display_title || ' ' || r.agent_label || ' ' || r.prompt || ' ' || r.summary),term)>0 AS title_match,
            (SELECT substr(m.content,greatest(1,strpos(unicode_lower(m.content),term)-50),200)
             FROM messages m WHERE m.run_id=r.id AND m.status!='deleted'
                AND m.role IN ('user','assistant') AND strpos(unicode_lower(m.content),term)>0
             ORDER BY m.id DESC LIMIT 1) AS message_match,
            CASE WHEN strpos(unicode_lower(r.summary),term)>0
                 THEN substr(r.summary,greatest(1,strpos(unicode_lower(r.summary),term)-50),200) END AS summary_match
        FROM runs r JOIN run_roots roots ON roots.run_id=r.id CROSS JOIN search_input WHERE r.deleted_at=''
    ), session_matches AS (
        SELECT id,parent_run_id,root_id,term,coalesce(message_match,summary_match,'') AS search_snippet
        FROM searchable_sessions WHERE title_match OR message_match IS NOT NULL OR summary_match IS NOT NULL
    )"""


def now() -> str:
    return datetime.now(timezone.utc).isoformat()


async def drain[T](task: asyncio.Task[T]) -> T:
    """Join owned work despite repeated cancellation, then propagate its cause."""
    cancelled = None
    while not task.done():
        try:
            await asyncio.shield(task)
        except asyncio.CancelledError as exc:
            if cancelled is None:
                cancelled = exc
        except BaseException as exc:
            if cancelled is not None:
                raise cancelled from exc
            raise
    try:
        result = task.result()
    except BaseException as exc:
        if cancelled is not None:
            raise cancelled from exc
        raise
    if cancelled is not None:
        raise cancelled
    return result


async def database[**P, T](operation: Callable[P, T], *args: P.args, **kwargs: P.kwargs) -> T:
    # Connections are opened and closed within the operation's thread. Finish
    # an outstanding write before propagating cancellation to its caller.
    return await drain(asyncio.create_task(asyncio.to_thread(operation, *args, **kwargs)))


def require_database_owner(path: Path) -> None:
    if hasattr(os, 'geteuid'):
        owner = (path if path.exists() else path.parent).stat().st_uid
        if os.geteuid() != owner:
            # Even read-only root connections can race the owner's WAL/SHM creation.
            raise PermissionError(f"Database access requires UID {owner}; run maintenance as the database owner.")


class Store:
    # The sidebar does not display saved answers, errors or sandbox state. Keep
    # the original prompt for title fallback/search and pending_result for the
    # same saving/deleting status projection used by session detail.
    SIDEBAR_COLUMNS = ('id', 'prompt', 'repo_url', 'mode', 'status', 'created_at',
                       'updated_at', 'owner_id', 'active_user_id', 'chat_enabled',
                       'model', 'parent_run_id', 'agent_group_id', 'agent_label',
                       'display_title', 'active_message_id', 'side_chat_of',
                       'deletion_requested_at', 'deleted_at', 'pending_result', 'private_owner_id')
    SIDEBAR_CHILD_COLUMNS = ('id', 'parent_run_id', 'agent_label', 'status', 'mode',
                             'created_at', 'updated_at', 'active_message_id',
                             'deletion_requested_at', 'deleted_at', 'pending_result', 'private_owner_id')

    def __init__(self, directory: Path, default_model: str = '', *, auto_link_identities=False, max_pending_runs=1000, object_storage=None, database_url='', database_schema='moyai', database_initialize=False, application_instance=False, database_pool_size=8, runtime_role='all', runtime_settings=None, schema_mode='auto', migration_guard=None):
        if schema_mode not in {'auto', 'verify', 'migrate'}:
            raise ValueError('Unknown schema mode.')
        if schema_mode != 'auto' and not database_url:
            raise ValueError('Explicit schema modes require PostgreSQL.')
        if migration_guard is not None and (not database_url or not callable(migration_guard)
                or schema_mode != 'migrate' or not application_instance or runtime_role != 'all'):
            raise ValueError('Migration guards require exclusive single-process PostgreSQL migration ownership.')
        self.schema_updates = schema_mode != 'verify'
        self.auto_link_identities = auto_link_identities
        self.max_pending_runs = max_pending_runs
        self.generation = 0
        self.commit_listeners = set()
        self.default_model = default_model
        self.tracing = None
        self.memory_review = None
        self.skill_learning = None
        self.goals = None
        self.public_delivery = None
        directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.path = directory / "workspace.db"
        self.database = PostgresDatabase(database_url, database_schema, initialize=database_initialize,
            application_instance=application_instance, pool_size=database_pool_size, runtime_role=runtime_role,
            runtime_settings=runtime_settings, schema_mode=schema_mode,
            migration_guard=migration_guard) if database_url else None
        try:
            self._initialize(directory, default_model, object_storage)
        except BaseException:
            if self.database:
                self.database.close()
            raise

    def _initialize(self, directory, default_model, object_storage):
        if self.schema_updates:
            self._initialize_schema(default_model)
            from .schema_initializers import initialize_session_privacy as initialize_privacy
            initialize_privacy(self)
            from .schema_initializers import initialize_swarms as initialize_schema
            initialize_schema(self)
            from .schema_initializers import initialize_swarm_chat as initialize_swarm_chat
            initialize_swarm_chat(self)
            from .schema_initializers import initialize_performance as initialize_performance
            initialize_performance(self)
        if not self.database:
            self.path.chmod(0o600)
        self.objects = object_storage if object_storage is not None else ObjectStorage()
        self.artifacts = ArtifactStore(self, directory)
        self.attachments = Attachments(self)
        self.slack_mentions = SlackMentions(self)

    def _initialize_schema(self, default_model):
        with self.connect() as conn:
            if not self.database:
                conn.execute('PRAGMA journal_mode=WAL')
            conn.executescript("""
                CREATE TABLE IF NOT EXISTS runs (
                    id TEXT PRIMARY KEY, prompt TEXT NOT NULL, repo_url TEXT NOT NULL,
                    mode TEXT NOT NULL, status TEXT NOT NULL, plugins TEXT NOT NULL,
                    created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
                    summary TEXT NOT NULL DEFAULT '', error TEXT NOT NULL DEFAULT '',
                    sandbox_id TEXT NOT NULL DEFAULT '', snapshot_id TEXT NOT NULL DEFAULT '',
                    token_hash TEXT NOT NULL DEFAULT '', model_calls INTEGER NOT NULL DEFAULT 0
                );
                CREATE TABLE IF NOT EXISTS context_jobs (
                    run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
                    operation_id TEXT NOT NULL, snapshot TEXT NOT NULL,
                    result TEXT NOT NULL DEFAULT 'null', status TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS browser_sessions (run_id TEXT PRIMARY KEY, encrypted TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS native_sessions (
                    run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
                    turn_id INTEGER NOT NULL, actor_id TEXT NOT NULL,
                    lease TEXT NOT NULL DEFAULT '', capability TEXT NOT NULL DEFAULT '',
                    scope TEXT NOT NULL DEFAULT '', compatibility TEXT NOT NULL DEFAULT '',
                    checkpoint TEXT NOT NULL DEFAULT '', ledger TEXT NOT NULL DEFAULT '',
                    encrypted TEXT NOT NULL DEFAULT '',
                    tainted INTEGER NOT NULL DEFAULT 0
                );
                CREATE TABLE IF NOT EXISTS events (
                    id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL REFERENCES runs(id),
                    kind TEXT NOT NULL, message TEXT NOT NULL, data TEXT NOT NULL,
                    created_at TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_events_run_id_id ON events(run_id, id);
                CREATE INDEX IF NOT EXISTS idx_runs_created_at ON runs(created_at DESC);
                CREATE TABLE IF NOT EXISTS messages (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    run_id TEXT NOT NULL REFERENCES runs(id),
                    role TEXT NOT NULL, content TEXT NOT NULL, status TEXT NOT NULL,
                    client_id TEXT, created_at TEXT NOT NULL,
                    UNIQUE(run_id, client_id)
                );
                CREATE INDEX IF NOT EXISTS idx_messages_run ON messages(run_id,id);
                CREATE TABLE IF NOT EXISTS connections (
                    provider TEXT PRIMARY KEY, encrypted TEXT NOT NULL,
                    label TEXT NOT NULL, updated_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS connection_policies (
                    provider TEXT PRIMARY KEY,
                    enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
                    read_only INTEGER NOT NULL DEFAULT 0 CHECK(read_only IN (0,1)),
                    checked_at TEXT, check_status TEXT
                );
                CREATE TABLE IF NOT EXISTS organization (
                    id INTEGER PRIMARY KEY CHECK(id=1), name TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS connection_audit (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    provider TEXT NOT NULL, action TEXT NOT NULL,
                    actor TEXT NOT NULL, created_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS slack_events (
                    event_id TEXT PRIMARY KEY,
                    run_id TEXT NOT NULL REFERENCES runs(id),
                    channel TEXT NOT NULL, thread_ts TEXT NOT NULL,
                    user_id TEXT NOT NULL, created_at TEXT NOT NULL,
                    reply_status TEXT NOT NULL DEFAULT 'pending'
                );
                CREATE TABLE IF NOT EXISTS approvals (
                    id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id),
                    tool TEXT NOT NULL, arguments TEXT NOT NULL, status TEXT NOT NULL,
                    created_at TEXT NOT NULL, result TEXT NOT NULL DEFAULT ''
                );
                CREATE INDEX IF NOT EXISTS idx_approvals_run_id ON approvals(run_id);
                CREATE TABLE IF NOT EXISTS oauth_states (
                    state_hash TEXT PRIMARY KEY, provider TEXT NOT NULL,
                    session_id TEXT NOT NULL, expires REAL NOT NULL
                );
                CREATE TABLE IF NOT EXISTS login_states (
                    state_hash TEXT PRIMARY KEY, browser_hash TEXT NOT NULL,
                    nonce TEXT NOT NULL, verifier TEXT NOT NULL,
                    return_path TEXT NOT NULL, expires REAL NOT NULL
                );

                CREATE TABLE IF NOT EXISTS slack_threads (
                    team_id TEXT NOT NULL, channel TEXT NOT NULL, thread_ts TEXT NOT NULL,
                    run_id TEXT NOT NULL UNIQUE REFERENCES runs(id), started_ts TEXT NOT NULL,
                    paused INTEGER NOT NULL DEFAULT 0, last_message_id INTEGER NOT NULL DEFAULT 0,
                    last_progress REAL NOT NULL DEFAULT 0,
                    PRIMARY KEY(team_id,channel,thread_ts)
                );
                CREATE TABLE IF NOT EXISTS slack_receipts (
                    event_id TEXT PRIMARY KEY, team_id TEXT NOT NULL, channel TEXT NOT NULL,
                    message_ts TEXT NOT NULL, user_id TEXT NOT NULL, run_id TEXT NOT NULL REFERENCES runs(id),
                    message_id INTEGER, command TEXT NOT NULL DEFAULT '', handled INTEGER NOT NULL DEFAULT 1,
                    UNIQUE(team_id,channel,message_ts)
                );
                CREATE INDEX IF NOT EXISTS idx_slack_receipts_message ON slack_receipts(run_id,message_id);
                CREATE TABLE IF NOT EXISTS slack_outbox (
                    id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL REFERENCES runs(id),
                    dedupe_key TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, text TEXT NOT NULL,
                    status TEXT NOT NULL DEFAULT 'pending', slack_ts TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_slack_outbox_status ON slack_outbox(status,id);
                CREATE TABLE IF NOT EXISTS slack_activity (
                    run_id TEXT PRIMARY KEY REFERENCES runs(id), status TEXT NOT NULL DEFAULT '',
                    refreshed_at REAL NOT NULL DEFAULT 0, retry_at REAL NOT NULL DEFAULT 0
                );
                CREATE TABLE IF NOT EXISTS users (
                    id TEXT PRIMARY KEY, kind TEXT NOT NULL, email TEXT NOT NULL DEFAULT '',
                    name TEXT NOT NULL, linked_user_id TEXT REFERENCES users(id),
                    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS access_identities (
                    issuer TEXT NOT NULL, subject TEXT NOT NULL, email TEXT NOT NULL,
                    user_id TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL,
                    PRIMARY KEY(issuer,subject), UNIQUE(issuer,user_id), UNIQUE(issuer,email)
                );
                CREATE TABLE IF NOT EXISTS oidc_identities (
                    provider TEXT NOT NULL, issuer TEXT NOT NULL, subject TEXT NOT NULL,
                    email TEXT NOT NULL, user_id TEXT NOT NULL, created_at TEXT NOT NULL,
                    PRIMARY KEY(provider,issuer,subject)
                );
                CREATE UNIQUE INDEX IF NOT EXISTS oidc_identities_account ON oidc_identities(provider,issuer,user_id);
                CREATE UNIQUE INDEX IF NOT EXISTS oidc_identities_email ON oidc_identities(provider,issuer,email);
                CREATE TABLE IF NOT EXISTS entra_identities (
                    issuer TEXT NOT NULL, object_id TEXT NOT NULL, user_id TEXT NOT NULL REFERENCES users(id),
                    PRIMARY KEY(issuer,object_id), UNIQUE(issuer,user_id)
                );
                CREATE TABLE IF NOT EXISTS account_roles (
                    user_id TEXT PRIMARY KEY REFERENCES users(id), role TEXT NOT NULL CHECK(role IN ('admin','member')),
                    revision INTEGER NOT NULL, updated_by TEXT NOT NULL, updated_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS user_model_preferences (
                    user_id TEXT PRIMARY KEY REFERENCES users(id), model TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS identity_audit (
                    id INTEGER PRIMARY KEY AUTOINCREMENT, actor_id TEXT NOT NULL,
                    source_id TEXT NOT NULL, target_id TEXT NOT NULL, created_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS session_archives (
                    owner_id TEXT NOT NULL REFERENCES users(id),
                    run_id TEXT NOT NULL REFERENCES runs(id), archived_at TEXT NOT NULL,
                    PRIMARY KEY(owner_id, run_id)
                );
                CREATE TABLE IF NOT EXISTS session_pins (
                    owner_id TEXT NOT NULL REFERENCES users(id),
                    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
                    pinned_at TEXT NOT NULL, PRIMARY KEY(owner_id, run_id)
                );
            """)
            if 'client' not in conn.column_names('login_states'):
                conn.execute("ALTER TABLE login_states ADD COLUMN client TEXT NOT NULL DEFAULT ''")
            for column in ('link_user_id', 'link_session_hash'):
                if column not in conn.column_names('login_states'):
                    conn.execute(f"ALTER TABLE login_states ADD COLUMN {column} TEXT")
            conn.execute("CREATE INDEX IF NOT EXISTS login_states_client ON login_states(client, expires)")
            if 'metadata' not in conn.column_names('slack_outbox'):
                conn.execute("ALTER TABLE slack_outbox ADD COLUMN metadata TEXT NOT NULL DEFAULT '{}'")
            for table, names in [('runs', ('owner_id', 'active_user_id', 'private_owner_id')), ('messages', ('user_id',))]:
                existing = conn.column_names(table)
                for name in names:
                    if name not in existing:
                        conn.execute(f"ALTER TABLE {table} ADD COLUMN {name} TEXT NOT NULL DEFAULT ''")
            if 'github_repository_id' not in conn.column_names('runs'):
                conn.execute('ALTER TABLE runs ADD COLUMN github_repository_id INTEGER')
            for name, default in [('environment_id', 'auto'), ('environment_build_id', ''), ('harness', 'hermes'), ('sandbox_provider', 'modal')]:
                if name not in conn.column_names('runs'):
                    conn.execute(f"ALTER TABLE runs ADD COLUMN {name} TEXT NOT NULL DEFAULT '{default}'")
            columns = conn.column_names('users')
            for name in ('link_method', 'link_status', 'profile_checked_at'):
                if name not in columns:
                    conn.execute(f"ALTER TABLE users ADD COLUMN {name} TEXT NOT NULL DEFAULT ''")
            for name in ('profile_eligible', 'profile_next_check', 'profile_conflict'):
                if name not in columns:
                    conn.execute(f'ALTER TABLE users ADD COLUMN {name} INTEGER NOT NULL DEFAULT 0')
            # Every pre-existing link was explicitly chosen by an administrator.
            conn.execute("UPDATE users SET link_method='manual',link_status='manual' WHERE linked_user_id IS NOT NULL AND link_method=''")
            columns = conn.column_names('identity_audit')
            for name in ('reason', 'previous_target_id'):
                if name not in columns:
                    conn.execute(f"ALTER TABLE identity_audit ADD COLUMN {name} TEXT NOT NULL DEFAULT ''")
            if 'active_message_id' not in conn.column_names('runs'):
                conn.execute('ALTER TABLE runs ADD COLUMN active_message_id INTEGER')
            if "model_calls" not in conn.column_names('runs'):
                conn.execute("ALTER TABLE runs ADD COLUMN model_calls INTEGER NOT NULL DEFAULT 0")
            columns = conn.column_names('runs')
            for name in ("chat_enabled", "turn_model_calls"):
                if name not in columns:
                    conn.execute(f"ALTER TABLE runs ADD COLUMN {name} INTEGER NOT NULL DEFAULT 0")
            for name in ('model', 'active_model', 'pending_result', 'checkpoint_error', 'parent_run_id', 'agent_group_id', 'agent_label', 'side_chat_of', 'side_chat_context', 'display_title', 'title_attempted_at', 'deleted_at', 'deletion_requested_at'):
                if name not in columns:
                    conn.execute(f"ALTER TABLE runs ADD COLUMN {name} TEXT NOT NULL DEFAULT ''")
            conn.execute("CREATE INDEX IF NOT EXISTS idx_runs_pending_deletion ON runs(deletion_requested_at,id) WHERE parent_run_id='' AND deletion_requested_at!='' AND deleted_at=''")
            conn.execute('CREATE INDEX IF NOT EXISTS idx_runs_owner ON runs(owner_id,id)')
            conn.execute("CREATE INDEX IF NOT EXISTS idx_messages_participant ON messages(user_id,run_id) WHERE role='user'")
            conn.execute('CREATE INDEX IF NOT EXISTS idx_users_linked ON users(linked_user_id)')
            conn.execute('CREATE INDEX IF NOT EXISTS idx_runs_parent ON runs(parent_run_id)')
            # Durable direct-parent edges own ancestry. UNION bounds corrupt
            # cycles; rootless/orphaned chains never gain another root's scope.
            conn.create_view('run_ancestry', """
                WITH RECURSIVE tree(ancestor_id,run_id) AS (
                    SELECT id,id FROM runs UNION
                    SELECT tree.ancestor_id,r.id FROM tree JOIN runs r ON r.parent_run_id=tree.run_id
                ) SELECT ancestor_id,run_id FROM tree""")
            conn.create_view('run_roots', """
                SELECT a.run_id,r.id AS root_id FROM run_ancestry a JOIN runs r ON r.id=a.ancestor_id
                WHERE r.parent_run_id=''""")
            conn.execute("CREATE INDEX IF NOT EXISTS idx_runs_title_backfill ON runs(created_at DESC,id DESC) WHERE chat_enabled=1 AND parent_run_id='' AND agent_label='' AND display_title='' AND title_attempted_at=''")
            conn.execute('CREATE INDEX IF NOT EXISTS idx_runs_side_chat ON runs(side_chat_of,created_at)')
            conn.execute('CREATE INDEX IF NOT EXISTS idx_runs_parent_updated ON runs(parent_run_id,updated_at DESC,created_at DESC,id DESC)')
            if 'model' not in conn.column_names('messages'):
                conn.execute("ALTER TABLE messages ADD COLUMN model TEXT NOT NULL DEFAULT ''")
            columns = conn.column_names('messages')
            for name, default in (('input_kind', 'user'), ('source_json', '{}'), ('reply_policy', 'respond')):
                if name not in columns:
                    conn.execute(f"ALTER TABLE messages ADD COLUMN {name} TEXT NOT NULL DEFAULT '{default}'")
            for name in ('revision', 'queue_locked', 'send_immediately'):
                if name not in columns:
                    conn.execute(f'ALTER TABLE messages ADD COLUMN {name} INTEGER NOT NULL DEFAULT 0')
            if 'started_at' not in columns:
                conn.execute("ALTER TABLE messages ADD COLUMN started_at TEXT NOT NULL DEFAULT ''")
                conn.execute("UPDATE messages SET started_at=created_at WHERE status!='queued'")
            if 'response_to_id' not in columns:
                conn.execute('ALTER TABLE messages ADD COLUMN response_to_id INTEGER')
            conn.execute('CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_response_to ON messages(run_id,response_to_id)')
            if 'steering_parent_id' not in columns:
                conn.execute('ALTER TABLE messages ADD COLUMN steering_parent_id INTEGER')
            if 'steer_message_id' not in conn.column_names('runs'):
                conn.execute('ALTER TABLE runs ADD COLUMN steer_message_id INTEGER')
            if default_model:
                conn.execute("UPDATE runs SET model=? WHERE model=''", (default_model,))
                conn.execute("UPDATE runs SET active_model=model WHERE active_model='' AND status NOT IN ('idle','completed','failed','cancelled','interrupted')")
                conn.execute("UPDATE messages SET model=(SELECT model FROM runs WHERE runs.id=messages.run_id) WHERE model='' AND status IN ('queued','running')")
            columns = conn.column_names('slack_events')
            for name, default in (("mention_ts", ""), ("context_status", "legacy"), ("context_json", "{}")):
                if name not in columns:
                    conn.execute(f"ALTER TABLE slack_events ADD COLUMN {name} TEXT NOT NULL DEFAULT '{default}'")

    @contextmanager
    def connect(self, *, write_scope=None):
        started = time.monotonic()
        try:
            if self.database:
                with self.database.connect(write_scope=write_scope) as conn:
                    conn.commit_callbacks = []
                    yield conn
                if conn.changed:
                    self.generation += 1
                    for listener in tuple(self.commit_listeners):
                        listener()
                for callback in conn.commit_callbacks:
                    callback()
                return
            require_database_owner(self.path)
            with connection_scope(self):
                conn = sqlite_connection(self.path)
                conn.commit_callbacks = []
                try:
                    with conn:
                        yield conn
                    changed, callbacks = conn.total_changes, tuple(conn.commit_callbacks)
                finally:
                    conn.close()
            # Callbacks may start a new transaction, after the old checkout
            # and its scope have both ended.
            if changed:
                self.generation += 1
                for listener in tuple(self.commit_listeners):
                    listener()
            for callback in callbacks:
                callback()
        finally:
            # Include pool acquisition, lock waits, commit/rollback and close
            # for either backend, including failed connection attempts.
            slow_database(started, backend='postgresql' if self.database else 'sqlite')

    def close(self):
        self.objects.close()
        if self.database:
            self.database.close()

    def column_names(self, table):
        with self.connect() as conn:
            return conn.column_names(table)

    def table_names(self):
        with self.connect() as conn:
            return conn.table_names()

    def execute(self, sql, params=(), *, write_scope=None):
        with self.connect(write_scope=write_scope) as conn:
            return conn.execute(sql, params).rowcount

    def rows(self, sql, params=(), *, connection=None):
        if connection is not None:
            return [dict(row) for row in connection.execute(sql, params)]
        with self.connect() as conn:
            return [dict(row) for row in conn.execute(sql, params)]

    @staticmethod
    def sidebar_scope(user_id: str) -> tuple[str, list[str]]:
        """The one identity/contribution definition for sidebar views and labels."""
        return """WITH identities AS (
            SELECT ? AS id WHERE ? != ''
            UNION SELECT id FROM users WHERE kind='slack' AND linked_user_id=?
        ), contributed AS (
            SELECT id FROM runs WHERE owner_id IN (SELECT id FROM identities)
            UNION SELECT run_id FROM messages
                WHERE role='user' AND user_id IN (SELECT id FROM identities)
        ), mine AS (
            SELECT root_id AS id FROM run_roots WHERE run_id IN (SELECT id FROM contributed)
        ) """, [user_id, user_id, user_id]

    def sidebar_metadata(self, user_id: str, run_ids: list[str]) -> dict[str, dict[str, bool]]:
        prefix, params = self.sidebar_scope(user_id)
        result = {}
        for offset in range(0, len(run_ids), 500):
            batch = run_ids[offset:offset + 500]
            rows = self.rows(prefix + '''SELECT r.id,
                EXISTS(SELECT 1 FROM session_pins p WHERE p.run_id=r.id AND p.owner_id=?) AS pinned,
                (r.id IN (SELECT id FROM mine) AND r.owner_id NOT IN (SELECT id FROM identities)) AS participated,
                (EXISTS(SELECT 1 FROM slack_events e WHERE e.run_id=r.id)
                    OR EXISTS(SELECT 1 FROM slack_threads t WHERE t.run_id=r.id)) AS slack_connected
                FROM runs r WHERE r.deleted_at='' AND r.id IN (''' + ','.join('?' for _ in batch) + ')',
                [*params, user_id, *batch])
            result.update({row['id']: {key: bool(row[key]) for key in ('pinned', 'participated', 'slack_connected')} for row in rows})
        return result

    def conversation_metadata_in(self, connection, run, actor):
        """Read viewer/root labels together, using the message snapshot's slot."""
        root_id = self.root_id_in(connection, run['id']) if run['parent_run_id'] else run['id']
        prefix, params = self.sidebar_scope(actor)
        row = self.rows(prefix + '''SELECT r.deleted_at,
            owner.id AS owner_id,owner.email AS owner_email,owner.name AS owner_name,
            COALESCE(NULLIF(linked.email,''),NULLIF(viewer.email,''),linked.name,viewer.name,'') AS feedback_author,
            EXISTS(SELECT 1 FROM session_archives a WHERE a.run_id=r.id AND a.owner_id=?) AS archived,
            EXISTS(SELECT 1 FROM session_pins p WHERE p.run_id=r.id AND p.owner_id=?) AS pinned,
            (r.id IN (SELECT id FROM mine) AND r.owner_id NOT IN (SELECT id FROM identities)) AS participated,
            (EXISTS(SELECT 1 FROM slack_events e WHERE e.run_id=r.id)
                OR EXISTS(SELECT 1 FROM slack_threads t WHERE t.run_id=r.id)) AS slack_connected,
            EXISTS(SELECT 1 FROM published_artifacts WHERE run_id=?) AS has_published_artifacts
            FROM runs r LEFT JOIN users owner ON owner.id=?
            LEFT JOIN users viewer ON viewer.id=? LEFT JOIN users linked ON linked.id=viewer.linked_user_id
            WHERE r.id=?''', [*params, actor, actor, run['id'], run['owner_id'], actor, root_id],
            connection=connection)[0]
        return {'workflow_root_id': root_id,
                'owner': {key: row['owner_' + key] for key in ('id', 'email', 'name')} if row['owner_id'] else None,
                'feedback_author': row['feedback_author'] or actor,
                'archived': bool(row['archived']),
                'has_published_artifacts': bool(row['has_published_artifacts']),
                'sidebar': {key: bool(row[key]) for key in ('pinned', 'participated', 'slack_connected')}
                           if not row['deleted_at'] else {}}

    @staticmethod
    def session_view_owner_in(conn, user_id: str) -> str:
        """Resolve shared-workspace view links, never authentication or authorship."""
        linked = conn.execute("""SELECT target.id FROM users source JOIN users target
            ON target.id=source.linked_user_id AND target.kind IN ('google','cloudflare','okta')
            WHERE source.id=? AND source.kind='slack'""", (user_id,)).fetchone()
        return linked['id'] if linked else user_id

    def sidebar_run_ids(self, user_id=None, extra_ids=(), *, archive_owner=None, archived=False, pin_owner=None,
                        search=(), limit=100, exclude_id='', search_folders=False, privacy_owner=None, include_private=True):
        """Filter before the recent limit and apply the same scope to filed/focused runs.

        Identity links affect this shared-workspace view only, never authorization.
        A submission remains participation even when subsequently soft-deleted.
        """
        prefix, params, predicate = '', [], "parent_run_id='' AND deleted_at=''"
        scopes, scope_params = [], []
        if user_id is not None and not (archived and archive_owner is not None):
            prefix, params = self.sidebar_scope(user_id)
            scopes.append('id IN (SELECT id FROM mine)')
            # Search explicit personal memberships before its result limit.
            if archived is None:
                if archive_owner is not None:
                    scopes.append('EXISTS(SELECT 1 FROM session_archives a WHERE a.run_id=runs.id AND a.owner_id=?)')
                    scope_params.append(archive_owner)
                if pin_owner is not None:
                    scopes.append('EXISTS(SELECT 1 FROM session_pins p WHERE p.run_id=runs.id AND p.owner_id=?)')
                    scope_params.append(pin_owner)
        if archive_owner is not None and archived is not None:
            predicate += ' AND ' + ('' if archived else 'NOT ') + 'EXISTS(SELECT 1 FROM session_archives a WHERE a.run_id=runs.id AND a.owner_id=?)'
            params.append(archive_owner)
        if exclude_id:
            predicate += ' AND id!=?'
            params.append(exclude_id)
        if search:
            search_cte = SESSION_SEARCH_CTE.format(terms=','.join('(?)' for _ in search))
            prefix = search_cte + (', ' + prefix.removeprefix('WITH ') if prefix else ' ')
            params = [*(term.lower() for term in search), *params]
            # Each keyword may match any conversation in the family. The
            # sidebar passes one phrase; the chat tool keeps its keyword AND.
            missing = """NOT EXISTS(SELECT 1 FROM session_matches m WHERE m.term=needle.term
                AND m.root_id=runs.id)"""
            if search_folders and archive_owner is not None and archived is False:
                missing += """ AND NOT EXISTS(SELECT 1 FROM session_folder_memberships m
                    JOIN session_folders f ON f.id=m.folder_id AND f.owner_id=m.owner_id
                    WHERE m.run_id=runs.id AND m.owner_id=? AND strpos(unicode_lower(f.name),needle.term)>0)"""
                params.append(archive_owner)
            predicate += ' AND NOT EXISTS(SELECT 1 FROM search_input needle WHERE ' + missing + ')'
        predicate += " AND (private_owner_id='' OR private_owner_id=?)"
        params.append((privacy_owner if privacy_owner is not None else archive_owner or user_id or '') if include_private else '')
        query = prefix + 'SELECT id FROM runs WHERE ' + predicate
        scope = ' AND (' + ' OR '.join(scopes) + ')' if scopes else ''
        ids = [row['id'] for row in self.rows(query + scope + ' ORDER BY updated_at DESC,created_at DESC,id DESC LIMIT ?', [*params, *scope_params, limit])]
        # Sidebar pins expand reachability only after the personal recent limit.
        # A newer shared-link pin must not displace a contributed session.
        if scopes and pin_owner is not None and archived is not None:
            scopes.append('EXISTS(SELECT 1 FROM session_pins p WHERE p.run_id=runs.id AND p.owner_id=?)')
            scope_params.append(pin_owner)
            scope = ' AND (' + ' OR '.join(scopes) + ')'
        # Bound placeholders even for accounts with many personally filed sessions.
        extras = list(dict.fromkeys(extra_ids))
        for offset in range(0, len(extras), 500):
            batch = extras[offset:offset + 500]
            ids.extend(row['id'] for row in self.rows(query + scope + ' AND id IN (' + ','.join('?' for _ in batch) + ')', [*params, *scope_params, *batch]))
        return list(dict.fromkeys(ids))

    def sidebar_search_matches(self, search: str, root_ids: list[str]) -> dict[str, str]:
        matches = {}
        for offset in range(0, len(root_ids), 400):
            batch = root_ids[offset:offset + 400]
            slots = ','.join('?' for _ in batch)
            rows = self.rows(SESSION_SEARCH_CTE.format(terms='(?)') + f' SELECT id,search_snippet FROM session_matches WHERE root_id IN ({slots})',
                             [search.lower(), *batch])
            matches.update({row['id']: row['search_snippet'] for row in rows})
        return matches

    @staticmethod
    def root_id_in(conn, run_id: str) -> str:
        row = conn.execute("""WITH RECURSIVE ancestors(id,parent_run_id) AS (
            SELECT id,parent_run_id FROM runs WHERE id=? UNION
            SELECT r.id,r.parent_run_id FROM runs r JOIN ancestors child ON r.id=child.parent_run_id
        ) SELECT id AS root_id FROM ancestors WHERE parent_run_id=''""", (run_id,)).fetchone()
        if not row:
            raise ValueError('Session has no valid workflow root.')
        return row['root_id']

    def root_id(self, run_id: str) -> str:
        with self.connect() as conn:
            return self.root_id_in(conn, run_id)

    def subtree(self, run_id: str):
        return self.subtrees([run_id])

    def subtrees(self, run_ids, *, sidebar=False):
        rows = []
        columns = ','.join('r.' + key for key in self.SIDEBAR_CHILD_COLUMNS) if sidebar else 'r.*'
        for offset in range(0, len(run_ids), 400):
            batch = run_ids[offset:offset + 400]
            rows.extend(self.rows("""WITH RECURSIVE tree(ancestor_id,run_id) AS (
                SELECT id,id FROM runs WHERE id IN (""" + ','.join('?' for _ in batch) + """) UNION
                SELECT tree.ancestor_id,r.id FROM tree JOIN runs r ON r.parent_run_id=tree.run_id
            ) SELECT """ + columns + """,tree.ancestor_id FROM tree JOIN runs r ON r.id=tree.run_id ORDER BY r.created_at,r.id""", batch))
        return rows

    def runs_by_ids(self, run_ids, *, sidebar=False):
        """Read a bounded batch while retaining the caller's recency ordering."""
        rows = {}
        columns = ','.join(self.SIDEBAR_COLUMNS) if sidebar else '*'
        for offset in range(0, len(run_ids), 400):
            batch = run_ids[offset:offset + 400]
            for row in self.rows('SELECT ' + columns + ' FROM runs WHERE id IN (' + ','.join('?' for _ in batch) + ')', batch):
                if not sidebar:
                    row['plugins'] = json.loads(row['plugins'])
                rows[row['id']] = row
        return [rows[run_id] for run_id in run_ids if run_id in rows]

    def run(self, run_id: str, *, connection=None):
        rows = self.rows("SELECT * FROM runs WHERE id=?", (run_id,), connection=connection)
        if not rows:
            return None
        row = rows[0]
        row["plugins"] = json.loads(row["plugins"])
        mission = self.rows('SELECT * FROM swarm_missions WHERE run_id=?', (run_id,), connection=connection)
        if mission:
            from .swarms import public_mission
            row['swarm'] = public_mission(mission[0])
        return row

    def create_run(self, prompt: str, repo_url: str, mode: str, plugins: list[str], *, chat_enabled=False, model='', user_id='', attachment_ids=None, client_id=None, environment_id='auto', side_chat_of='', harness='hermes', github_repository_id=None, sandbox_provider=None, metadata_request=False, swarm_budget_seconds=None, durable_submit=None, swarm_bootstrap=None, received_at=None, private_owner_id=''):
        if private_owner_id:
            owners = self.rows('SELECT kind FROM users WHERE id=?', (private_owner_id,))
            if private_owner_id != user_id or not owners or owners[0]['kind'] not in {'google', 'cloudflare', 'okta', 'entra'}:
                raise ValueError('Private sessions require a verified individual owner.')
            if not chat_enabled or side_chat_of or swarm_budget_seconds is not None:
                raise ValueError('Private sessions require a direct chat without derivation or swarms.')
        if swarm_budget_seconds is not None and (not chat_enabled or mode != 'modal' or metadata_request or not durable_submit):
            raise ValueError('Swarm mode requires a durable cloud chat session.')
        sandbox_provider = sandbox_provider or getattr(self, 'sandbox_provider', lambda: 'modal')()
        run_id = uuid4().hex
        stamp = now()
        model = model or self.default_model
        from .harnesses import validate_harness
        validate_harness(harness, model)
        with self.connect() as conn:
            conn.begin_write()
            if client_id:
                previous = conn.execute("SELECT m.*,r.repo_url,r.github_repository_id,r.mode,r.plugins,r.environment_id,r.side_chat_of,r.harness,r.sandbox_provider,r.deleted_at,r.deletion_requested_at,r.private_owner_id FROM messages m JOIN runs r ON r.id=m.run_id WHERE m.client_id=? AND m.user_id=? AND m.role='user'", ('new:' + client_id, user_id)).fetchone()
                if previous:
                    if previous['deleted_at'] or previous['deletion_requested_at']:
                        raise ValueError('This session was deleted. Start a new session.')
                    mission = conn.execute('SELECT budget_seconds FROM swarm_missions WHERE run_id=?', (previous['run_id'],)).fetchone()
                    original_time = conn.execute("SELECT data FROM events WHERE run_id=? AND json_text(data,'phase')='swarm_initial_time' ORDER BY id LIMIT 1",
                                                 (previous['run_id'],)).fetchone() if mission else None
                    initial_budget = (json.loads(original_time['data'])['budget_seconds'] if original_time
                                      else mission['budget_seconds'] if mission else None)
                    if initial_budget != swarm_budget_seconds:
                        raise ValueError('That submission ID was already used for different content.')
                    if (previous['private_owner_id'] != private_owner_id or previous['sandbox_provider'] != sandbox_provider or previous['harness'] != harness or previous['content'] != prompt or previous['model'] != model or (previous['github_repository_id'] != github_repository_id if github_repository_id else previous['repo_url'] != repo_url)
                            or previous['mode'] != mode or json.loads(previous['plugins']) != plugins or previous['environment_id'] != environment_id or previous['side_chat_of'] != side_chat_of
                            or self.attachments.message_ids(conn, previous['id']) != set(attachment_ids or [])):
                        raise ValueError('That submission ID was already used for different content.')
                    return self.run(previous['run_id'], connection=conn)
            context = ''
            if side_chat_of:
                parent = conn.execute("SELECT prompt,summary,private_owner_id FROM runs WHERE id=? AND deleted_at='' AND deletion_requested_at=''", (side_chat_of,)).fetchone()
                if not parent:
                    raise ValueError('The original session no longer exists.')
                if parent['private_owner_id']:
                    raise ValueError('Private sessions cannot create side chats.')
                messages = conn.execute('''SELECT id,role,content,status,user_id,created_at,input_kind,source_json,response_to_id
                    FROM messages WHERE run_id=? AND status!='deleted' ORDER BY id''', (side_chat_of,)).fetchall()
                conversation = []
                for row in messages:
                    item = dict(row)
                    item['source'] = json.loads(item.pop('source_json'))
                    conversation.append(item)
                context_data = {'source_run_id':side_chat_of, 'captured_at':stamp,
                                'task':parent['prompt'], 'latest_result':parent['summary'], 'conversation':conversation}
                context = json.dumps(context_data, ensure_ascii=False)
            pending = conn.execute("SELECT COUNT(*) FROM runs WHERE status NOT IN ('completed','failed','cancelled','interrupted','idle')").fetchone()[0]
            if pending >= self.max_pending_runs and not metadata_request:
                raise ValueError('The session queue is full. Wait for a task to finish.')
            conn.execute(
                "INSERT INTO runs(id,prompt,repo_url,mode,status,plugins,created_at,updated_at,chat_enabled,model,active_model,owner_id,active_user_id,environment_id,harness,github_repository_id,private_owner_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (run_id, prompt, repo_url, mode, "queued", json.dumps(plugins), stamp, stamp, chat_enabled, model, model, user_id, user_id, environment_id, harness, github_repository_id, private_owner_id),
            )
            conn.execute('UPDATE runs SET sandbox_provider=? WHERE id=?', (sandbox_provider, run_id))
            if side_chat_of:
                conn.execute('UPDATE runs SET side_chat_of=?,side_chat_context=?,agent_label=? WHERE id=?', (side_chat_of, context, 'Side chat · ' + prompt[:70], run_id))
            if chat_enabled:
                message_id = conn.execute("INSERT INTO messages(run_id,role,content,status,client_id,created_at,model,user_id) VALUES(?,'user',?,'queued',?,?,?,?) RETURNING id", (run_id, prompt, 'new:' + client_id if client_id else 'initial', stamp, model, user_id)).fetchone()[0]
                self.attachments.bind_in(conn, attachment_ids, message_id, user_id)
                if metadata_request:
                    from .session_metadata import complete_in
                    complete_in(conn, run_id, message_id, stamp, initial=True)
                else:
                    from .performance import submitted_in
                    submitted_in(conn, run_id, message_id, 'new_chat', stamp, received_at=received_at)
            elif attachment_ids:
                raise ValueError('Attachments require a chat session.')
            if swarm_budget_seconds is not None:
                from .swarms import create_in
                create_in(conn, run_id, swarm_budget_seconds, stamp)
                if swarm_bootstrap:
                    swarm_bootstrap(conn, run_id, message_id, stamp)
                durable_submit(conn, {'id': run_id})
        if not metadata_request:
            self.event(run_id, "status", "Task queued")
        return self.run(run_id)

    def create_slack_run(self, event_id, prompt, plugins, channel, thread_ts, user_id, mention_ts=None, team_id='', file_ids=(), *, harness='hermes', model=None):
        # Slack retries deliveries. Reserve the event and its run in the same
        # transaction so parallel deliveries cannot create multiple sandboxes.
        run_id, stamp = uuid4().hex, now()
        model = model or self.default_model
        from .harnesses import validate_harness
        validate_harness(harness, model)
        with self.connect() as conn:
            conn.begin_write()
            if conn.execute("SELECT 1 FROM slack_events WHERE event_id=?", (event_id,)).fetchone():
                return None
            actor_id = self.slack_identity_in(conn, team_id, user_id)
            pending = conn.execute("SELECT COUNT(*) FROM runs WHERE status NOT IN ('completed','failed','cancelled','interrupted','idle')").fetchone()[0]
            if pending >= self.max_pending_runs:
                raise ValueError("The session queue is full.")
            conn.execute("INSERT INTO runs(id,prompt,repo_url,mode,status,plugins,created_at,updated_at,chat_enabled,model,owner_id,harness) VALUES(?,?,'','modal','queued',?,?,?,1,?,?,?)",
                         (run_id, prompt, json.dumps(plugins), stamp, stamp, model, actor_id, harness))
            conn.execute('UPDATE runs SET sandbox_provider=? WHERE id=?', (getattr(self, 'sandbox_provider', lambda: 'modal')(), run_id))
            message_id = conn.execute("INSERT INTO messages(run_id,role,content,status,client_id,created_at,model,user_id) VALUES(?,'user',?,'queued','initial',?,?,?) RETURNING id", (run_id, prompt, stamp, model, actor_id)).fetchone()[0]
            self.slack_mentions.queue_in(conn, message_id, team_id, prompt)
            if file_ids:
                message_id = conn.execute('SELECT id FROM messages WHERE run_id=?', (run_id,)).fetchone()[0]
                conn.execute('INSERT INTO slack_audio_inputs(message_id,files_json) VALUES(?,?)', (message_id, json.dumps(file_ids)))
            conn.execute("INSERT INTO slack_events(event_id,run_id,channel,thread_ts,user_id,created_at,mention_ts,context_status) VALUES(?,?,?,?,?,?,?,'pending')",
                         (event_id, run_id, channel, thread_ts, user_id, stamp, mention_ts or thread_ts))
            conn.execute("INSERT INTO events(run_id,kind,message,data,created_at) VALUES(?,'status','Session requested from Slack','{}',?)", (run_id, stamp))
        return self.run(run_id)

    def slack_source(self, run_id):
        rows = self.rows("SELECT channel,thread_ts,mention_ts,user_id,context_status,context_json FROM slack_events WHERE run_id=?", (run_id,))
        if not rows:
            return None
        row = rows[0]
        context = json.loads(row.pop("context_json"))
        if context.get('kind') == 'channel':
            # Older snapshots included neighboring channel discussions. Do not
            # expose them as this thread's context in the UI or new agent input.
            messages = [item for item in context.get('messages', []) if item.get('ts') == row['mention_ts']]
            context.update(kind='thread', messages=messages,
                           truncated=any(item.get('text_truncated') for item in messages),
                           warning='Neighboring channel messages are excluded.')
        elif getattr(self, 'slack_sources', None):
            context.update(self.slack_sources.snapshot(run_id))
        return {**context, **row}

    def messages(self, run_id, *, connection=None):
        messages = self.rows("""SELECT m.id,m.role,m.content,m.status,m.created_at,m.started_at,m.model,
            m.user_id,m.revision,m.queue_locked,m.steering_parent_id,m.send_immediately,m.response_to_id,m.input_kind,m.source_json,m.reply_policy,
            m.client_id LIKE 'swarm:%' AS swarm_generated,
            CASE WHEN m.input_kind='observation' THEN 'Slack observation' WHEN m.input_kind='delegation' THEN 'Agent guidance' WHEN m.input_kind='automation' THEN 'Scheduled workflow' ELSE COALESCE(NULLIF(linked.email,''),NULLIF(u.email,''),linked.name,u.name,'Earlier message') END AS user_name,
            u.name AS sender_name,u.email AS sender_email,
            COALESCE((SELECT r.team_id FROM slack_receipts r WHERE r.message_id=m.id AND r.run_id=m.run_id
                AND m.user_id='slack:'||r.team_id||':'||r.user_id LIMIT 1),
                (SELECT substr(m.user_id,7,strpos(substr(m.user_id,7),':')-1) FROM slack_events e
                 WHERE e.run_id=m.run_id AND m.client_id='initial'
                   AND m.user_id LIKE 'slack:%:'||e.user_id LIMIT 1)) AS slack_message_team,
            (SELECT r.user_id FROM slack_receipts r WHERE r.message_id=m.id AND r.run_id=m.run_id
                AND m.user_id='slack:'||r.team_id||':'||r.user_id
                AND NOT EXISTS(SELECT 1 FROM slack_events e WHERE e.event_id=r.event_id)
                LIMIT 1) AS slack_reply_user
            FROM messages m LEFT JOIN users u ON u.id=m.user_id
            LEFT JOIN users linked ON linked.id=u.linked_user_id
            WHERE m.run_id=? AND m.status!='deleted'
            ORDER BY CASE WHEN m.role='user' AND m.started_at='' THEN 1 ELSE 0 END,
                COALESCE(NULLIF(m.started_at,''),m.created_at),m.id""", (run_id,), connection=connection)
        for message in messages:
            if message.pop('swarm_generated'):
                message['source'] = 'swarm'
            slack_user = message.pop('slack_reply_user')
            name, email = message.pop('sender_name'), message.pop('sender_email')
            prefix = f'Slack reply from {slack_user}:\n'
            # Resolve only our generated attribution, including saved history.
            # Keep canonical content intact for agents, retries and queue edits.
            if message['role'] == 'user' and slack_user and message['content'].startswith(prefix):
                name = (name or '').strip()
                if name in {'', slack_user, 'Slack ' + slack_user, message['user_id']}:
                    name = (email or '').strip() or 'Slack teammate'
                message['display_content'] = f'Slack reply from {name}:\n' + message['content'][len(prefix):]
        self.slack_mentions.decorate(messages, connection=connection)
        # Inputs that never started (cancelled/failed while waiting) stay where
        # they were sent: before the first later-sent input that did run.
        ordered = [m for m in messages if not (m['role'] == 'user' and not m['started_at'])]
        for orphan in (m for m in messages if m['role'] == 'user' and not m['started_at'] and m['status'] != 'queued'):
            index = next((i for i, m in enumerate(ordered) if m['role'] == 'user' and m['started_at']
                          and (m['created_at'], m['id']) > (orphan['created_at'], orphan['id'])), len(ordered))
            ordered.insert(index, orphan)
        messages = ordered + [m for m in messages if m['role'] == 'user' and not m['started_at'] and m['status'] == 'queued']
        return self.attachments.messages(run_id, messages, connection=connection)

    def enqueue_message(self, run_id, content, client_id, model=None, user_id='', attachment_ids=None, send_now=False, *, send_immediately=False):
        with self.connect() as conn:
            conn.begin_write()
            result, created = self.enqueue_message_in(conn, run_id, content, client_id, model, user_id, attachment_ids, send_now, send_immediately=send_immediately, restore_archived=True)
        if created:
            self.event(run_id, "chat", "Message queued", {"message_id": result["id"]})
        return result, created

    def enqueue_message_in(self, conn, run_id, content, client_id, model=None, user_id='', attachment_ids=None, send_now=False, *, send_immediately=False, metadata_request=False, human_control=False, restore_archived):
        """Caller owns a write transaction, including any transport receipt."""
        row = conn.execute("SELECT * FROM runs WHERE id=?", (run_id,)).fetchone()
        if row and (row['deleted_at'] or row['deletion_requested_at']):
            raise ValueError('This session was deleted. Start a new session.')
        if not row or not row["chat_enabled"]:
            raise ValueError("This older task has no saved chat workspace. Start a new session.")
        if row['private_owner_id'] and row['private_owner_id'] != user_id:
            raise ValueError('Session not found.')
        existing = conn.execute("SELECT * FROM messages WHERE run_id=? AND client_id=?", (run_id, client_id)).fetchone()
        if existing:
            if (existing["content"] != content or existing['user_id'] != user_id or (model is not None and existing['model'] != model)
                    or self.attachments.message_ids(conn, existing['id']) != set(attachment_ids or [])):
                raise ValueError("That message ID was already used for different text or model.")
            return dict(existing), False
        from .swarms import execution_policy, prepare_human_message_in, remaining_seconds
        # Only authenticated human transports opt into changing a swarm's
        # lifetime. Tool/peer/automatic messages cannot renew their own budget.
        # This follows the receipt check so retried extensions apply once.
        if human_control and not metadata_request and not row['parent_run_id']:
            prepare_human_message_in(conn, run_id, content)
            row = conn.execute('SELECT * FROM runs WHERE id=?', (run_id,)).fetchone()
        mission = execution_policy(self, run_id, connection=conn)
        if mission and (mission['status'] != 'active' or remaining_seconds(mission) <= 0):
            if mission['status'] in {'paused', 'blocked'} and remaining_seconds(mission) > 0:
                raise ValueError('Resume the swarm before sending a new message. Your draft has not been sent.')
            raise ValueError('This swarm has ended. Start a new mission to continue.')
        if metadata_request:
            from .session_metadata import complete_in
            stamp = now()
            model = model if model is not None else row['model'] or self.default_model
            message_id = conn.execute("INSERT INTO messages(run_id,role,content,status,client_id,created_at,model,user_id) VALUES(?,'user',?,'completed',?,?,?,?) RETURNING id",
                                     (run_id, content, client_id, stamp, model, user_id)).fetchone()[0]
            complete_in(conn, run_id, message_id, stamp)
            return {'id': message_id, 'status': 'completed', 'model': model}, True
        if row["status"] == "stopping":
            raise ValueError("Wait for the current response to stop before sending another message.")
        if send_now and not send_immediately and conn.execute("SELECT 1 FROM messages WHERE run_id=? AND status='queued' AND queue_locked=1", (run_id,)).fetchone():
            raise ValueError('Moyai is already picking up another queued message. Wait or queue this normally.')
        if conn.execute("SELECT COUNT(*) FROM runs WHERE status NOT IN ('completed','failed','cancelled','interrupted','idle')").fetchone()[0] >= self.max_pending_runs and row["status"] in {"idle", "completed", "failed", "cancelled", "interrupted"}:
            raise ValueError("The session queue is full. Wait for a response to finish.")
        stamp = now()
        model = model if model is not None else row['model'] or self.default_model
        from .harnesses import validate_harness
        validate_harness(row['harness'], model)
        message_id = conn.execute("INSERT INTO messages(run_id,role,content,status,client_id,created_at,model,user_id,send_immediately) VALUES(?,'user',?,'queued',?,?,?,?,?) RETURNING id", (run_id, content, client_id, stamp, model, user_id, send_immediately)).fetchone()[0]
        from .performance import submitted_in
        submitted_in(conn, run_id, message_id, 'follow_up', stamp, send_now=send_now, immediate=send_immediately)
        self.attachments.bind_in(conn, attachment_ids, message_id, user_id)
        if restore_archived:
            conn.execute('DELETE FROM session_archives WHERE owner_id=? AND run_id=?',
                         (self.session_view_owner_in(conn, user_id), self.root_id_in(conn, run_id)))
        conn.execute('UPDATE runs SET model=?,updated_at=? WHERE id=?', (model, stamp, run_id))
        if send_now or send_immediately:
            # Automatic follow-ups retain their own steering intent. Preserve
            # the current handoff; accept_steer will pick up the rest in order.
            if not send_immediately or not row['steer_message_id']:
                conn.execute('UPDATE runs SET steer_message_id=? WHERE id=?', (message_id, run_id))
            conn.execute("UPDATE approvals SET status='expired' WHERE run_id=? AND status IN ('pending','approved')", (run_id,))
        running = conn.execute("SELECT 1 FROM messages WHERE run_id=? AND status='running'", (run_id,)).fetchone()
        if not running:
            conn.execute("UPDATE runs SET status='queued',error='',updated_at=? WHERE id=?", (stamp, run_id))
        return {"id": message_id, "status": "queued", "model": model}, True

    def claim_message(self, run_id):
        with self.connect() as conn:
            conn.begin_write()
            run = conn.execute("SELECT status,steer_message_id,deleted_at,deletion_requested_at FROM runs WHERE id=?", (run_id,)).fetchone()
            if not run or run['deleted_at'] or run['deletion_requested_at'] or run["status"] in {"stopping", "cancelled", "interrupted"}:
                return None
            if conn.execute("SELECT 1 FROM messages WHERE run_id=? AND status='running'", (run_id,)).fetchone():
                return None
            row = conn.execute("SELECT * FROM messages WHERE run_id=? AND role='user' AND status='queued' ORDER BY CASE WHEN id=? THEN 0 WHEN send_immediately=1 THEN 1 WHEN client_id LIKE 'swarm:%' THEN 3 ELSE 2 END,id LIMIT 1", (run_id, run['steer_message_id'])).fetchone()
            if not row:
                return None
            picked_at = now()
            conn.execute("UPDATE messages SET status='running',started_at=? WHERE id=?", (picked_at, row["id"]))
            from .performance import picked_up_in
            picked_up_in(conn, row['id'], picked_at, 'turn')
            if row['id'] == run['steer_message_id']:
                conn.execute('UPDATE runs SET steer_message_id=NULL WHERE id=?', (run_id,))
            conn.execute("UPDATE runs SET status='queued',turn_model_calls=0,error='',summary='',pending_result='',active_model=?,active_user_id=?,active_message_id=? WHERE id=?", (row['model'], row['user_id'], row['id'], run_id))
        record('session_turn_claimed', run_id=run_id, message_id=row['id'], queue_wait_ms=age_ms(row['created_at']))
        self.event(run_id, "chat", "Response started", {"message_id": row["id"], "model": row['model']})
        return dict(row)

    def save_answer_in(self, conn, run_id, message_id, content, status):
        # Server-owned source identity survives receipt, settlement and restart.
        # A replayed receipt cannot reopen or replace a settled answer.
        conn.execute("""INSERT INTO messages(run_id,role,content,status,created_at,model,user_id,response_to_id)
            SELECT ?,'assistant',?,?,?,CASE WHEN r.active_message_id=m.id AND r.active_model!=''
            THEN r.active_model ELSE m.model END,m.user_id,m.id
            FROM messages m JOIN runs r ON r.id=m.run_id WHERE m.id=? AND m.run_id=?
            ON CONFLICT(run_id,response_to_id) DO UPDATE SET content=excluded.content,
                status=excluded.status,model=excluded.model
            WHERE messages.status='saving' AND excluded.status!='saving'""",
                     (run_id, content, status, now(), message_id, run_id))

    def finish_message_in(self, conn, run_id, message_id, content, status):
        changed = conn.execute("UPDATE messages SET status=? WHERE id=? AND run_id=? AND status='running'", (status, message_id, run_id)).rowcount
        if not changed:
            # Older interruption paths may have settled the input alone. Repair
            # only its still-saving answer, never rewrite a terminal outcome.
            source = conn.execute("SELECT status FROM messages WHERE id=? AND run_id=? AND role='user'", (message_id, run_id)).fetchone()
            answer = conn.execute('SELECT status FROM messages WHERE run_id=? AND response_to_id=?', (run_id, message_id)).fetchone()
            goal = self.goals.current(conn, run_id) if self.goals else None
            missing_goal_report = not answer and goal and goal['status'] in {'active', 'wrapping'}
            if (not source or source['status'] != status or status in {'running', 'queued', 'injected'}
                    or not ((answer and answer['status'] == 'saving') or missing_goal_report)):
                return
        conn.execute("UPDATE messages SET status=? WHERE run_id=? AND steering_parent_id=? AND status='injected'", (status, run_id, message_id))
        conn.execute("UPDATE messages SET steering_parent_id=NULL,queue_locked=0 WHERE run_id=? AND steering_parent_id=? AND status='queued'", (run_id, message_id))
        if self.goals:
            content = self.goals.settle_in(conn, run_id, message_id, content, status)
        if status != 'steered':
            self.save_answer_in(conn, run_id, message_id, content, status)
        else:
            conn.execute("UPDATE messages SET status='steered' WHERE run_id=? AND response_to_id=? AND status='saving'", (run_id, message_id))
        if self.public_delivery:
            self.public_delivery(conn, run_id)
        if self.tracing:
            # Commit the answer and its pending span together. A crash
            # after saving the answer must not lose its root trace.
            self.tracing.finish_turn(run_id, message_id, content, status, connection=conn)
        if status == 'completed' and self.memory_review:
            self.memory_review.enqueue_in(conn, message_id)
        if status == 'completed' and self.skill_learning:
            self.skill_learning.enqueue_in(conn, message_id)
        return content

    def finish_message(self, run_id, message_id, content, status="completed"):
        with self.connect(write_scope=run_id) as conn:
            conn.begin_write()
            saved = self.finish_message_in(conn, run_id, message_id, content, status)
        self.event(run_id, "chat", "Response saved", {"message_id": message_id})
        if saved is not None:
            return saved
        answers = self.rows('SELECT content FROM messages WHERE run_id=? AND response_to_id=?', (run_id, message_id))
        return answers[0]['content'] if answers else content

    def interrupt_messages(self, run_id, status='interrupted'):
        """Retire orphaned inputs and published answers together, without replay."""
        with self.connect(write_scope=run_id) as conn:
            conn.begin_write()
            conn.execute("UPDATE messages SET status=? WHERE run_id=? AND status IN ('running','queued','injected')", (status, run_id))
            answers = conn.execute("""SELECT a.response_to_id,a.content,m.status FROM messages a
                JOIN messages m ON m.id=a.response_to_id AND m.run_id=a.run_id
                WHERE a.run_id=? AND a.status='saving'""", (run_id,)).fetchall()
            for answer in answers:
                self.finish_message_in(conn, run_id, answer['response_to_id'], answer['content'], answer['status'])
            if self.goals:
                run = conn.execute('SELECT active_message_id FROM runs WHERE id=?', (run_id,)).fetchone()
                if run and run['active_message_id']:
                    self.finish_message_in(conn, run_id, run['active_message_id'], '', status)

    def has_queued_messages(self, run_id):
        return bool(self.rows("SELECT id FROM messages WHERE run_id=? AND status='queued' LIMIT 1", (run_id,)))

    def identity(self, info):
        """Only call with the server-verified session, never request JSON."""
        if info.get('method') == 'cloudflare':
            return self.access_identity(info['identity'])
        if info.get('method') in {'google', 'okta', 'entra', 'litellm', 'account'}:
            if info.get('oidc_bound'):
                return self.oidc_actor(info)
            return self.oidc_identity(info['method'], info['identity'])
        kind, email = 'shared', ''
        user_id = 'shared:' + info.get('method', 'password') + ':' + info.get('role', 'admin')
        name = 'Local preview' if info.get('method') == 'local' else 'Shared password sign-in'
        stamp = now()
        with self.connect() as conn:
            conn.begin_write()
            conn.execute('INSERT INTO users(id,kind,email,name,created_at,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET email=excluded.email,name=excluded.name,updated_at=excluded.updated_at',
                         (user_id, kind, email, name, stamp, stamp))
        return user_id

    def oidc_actor(self, info):
        from .oidc_identity import resolve_in
        with self.connect() as conn:
            return resolve_in(conn, info['method'], info['identity'], require_binding=info.get('oidc_bound', False))

    def one_gateway(self, issuer):
        from .oidc_identity import one_gateway_in
        with self.connect() as conn:
            conn.begin_write()
            one_gateway_in(conn, issuer)

    def oidc_identity(self, provider, identity, *, link_info=None):
        from .oidc_identity import enroll_in
        with self.connect() as conn:
            conn.begin_write()
            user_id = enroll_in(conn, provider, identity, now(), link_info=link_info)
            if provider not in {'entra', 'litellm', 'account'}:
                self.reconcile_email_in(conn, identity['email'])
            return user_id

    def access_actor(self, identity):
        """Read a pinned account from this request's verified Access claims."""
        with self.connect() as conn:
            return self.access_actor_in(conn, identity)

    @staticmethod
    def access_actor_in(conn, identity):
        binding = conn.execute('''SELECT binding.user_id,binding.email AS access_email,
            users.kind,users.email AS user_email FROM access_identities binding
            LEFT JOIN users ON users.id=binding.user_id
            WHERE binding.issuer=? AND binding.subject=?''', (identity['issuer'], identity['sub'])).fetchone()
        if not binding:
            return None
        if (binding['kind'] not in {'google', 'cloudflare'}
                or binding['access_email'] != identity['email'] or binding['user_email'] != identity['email']):
            raise ValueError('Access account mapping requires administrator review.')
        return binding['user_id']

    def touch_access_identity(self, identity, actor, seen_at):
        """Maintain an enrolled account without enrolling or rebinding it.

        A queued update may run after an administrator changes a mapping. Check
        it again under the writer lock before updating sign-in accounting.
        """
        with self.connect() as conn:
            conn.begin_write()
            if self.access_actor_in(conn, identity) != actor:
                return
            conn.execute('UPDATE users SET updated_at=CASE WHEN updated_at<? THEN ? ELSE updated_at END WHERE id=?',
                         (seen_at, seen_at, actor))
            self.reconcile_email_in(conn, identity['email'])

    def access_identity(self, identity):
        """Pin a verified Access subject to a person without changing ownership.

        The employee Access policy and signed email are authoritative for the
        one-time match to an existing work account. Once enrolled, a different
        subject or changed/ambiguous email requires administrator review.
        """
        issuer, subject, email = identity['issuer'], identity['sub'], identity['email']
        stamp = now()
        with self.connect() as conn:
            conn.begin_write()
            binding = conn.execute('SELECT * FROM access_identities WHERE issuer=? AND subject=?',
                                   (issuer, subject)).fetchone()
            if binding:
                user = conn.execute('SELECT * FROM users WHERE id=?', (binding['user_id'],)).fetchone()
                if (not user or user['kind'] not in {'google', 'cloudflare'}
                        or binding['email'] != email or user['email'] != email):
                    raise ValueError('Access account mapping requires administrator review.')
                user_id = user['id']
                conn.execute('UPDATE users SET updated_at=? WHERE id=?', (stamp, user_id))
            else:
                matches = conn.execute("SELECT id FROM users WHERE kind IN ('google','cloudflare') AND email=?", (email,)).fetchall()
                if len(matches) > 1 or conn.execute('SELECT 1 FROM access_identities WHERE issuer=? AND email=?', (issuer, email)).fetchone():
                    raise ValueError('Access account mapping requires administrator review.')
                if matches:
                    user_id = matches[0]['id']
                    if conn.execute('SELECT 1 FROM access_identities WHERE issuer=? AND user_id=?', (issuer, user_id)).fetchone():
                        raise ValueError('Access account mapping requires administrator review.')
                else:
                    user_id = 'cloudflare:' + hashlib.sha256((issuer + '\0' + subject).encode()).hexdigest()
                    conn.execute('INSERT INTO users(id,kind,email,name,created_at,updated_at) VALUES(?,?,?,?,?,?)',
                                 (user_id, 'cloudflare', email, email, stamp, stamp))
                conn.execute('INSERT INTO access_identities VALUES(?,?,?,?,?)', (issuer, subject, email, user_id, stamp))
            self.reconcile_email_in(conn, email)
        return user_id

    def reconcile_email_in(self, conn, email):
        """Accounting links only. Never authenticate a user or grant a role here.

        The email must have come from a checked Slack profile or verified OIDC.
        Once bound, provider IDs stay authoritative; changes need admin review.
        """
        if not email or not self.auto_link_identities:
            return
        google = conn.execute("SELECT id FROM users WHERE kind IN ('google','cloudflare','okta') AND email=?", (email,)).fetchall()
        slack = conn.execute("SELECT * FROM users WHERE kind='slack' AND email=? AND profile_eligible=1", (email,)).fetchall()
        fresh_after = (datetime.now(timezone.utc) - timedelta(days=1)).isoformat()
        # Retain collision detection for older/deactivated Slack identities too:
        # a recycled corporate email must not move old spend to another person.
        slack_count = conn.execute("SELECT COUNT(*) FROM users WHERE kind='slack' AND email=?", (email,)).fetchone()[0]
        ambiguous = len(google) > 1 or slack_count > 1
        for row in slack:
            if row['link_method'] == 'manual':
                continue
            target = google[0]['id'] if len(google) == 1 else None
            if row['linked_user_id']:
                status = 'linked' if not ambiguous and row['linked_user_id'] == target else 'review'
            elif ambiguous:
                status = 'review'
            elif row['profile_checked_at'] < fresh_after:
                status = 'pending_profile'
            elif target:
                conn.execute("UPDATE users SET linked_user_id=?,link_method='email',updated_at=? WHERE id=?", (target, now(), row['id']))
                conn.execute("INSERT INTO identity_audit(actor_id,source_id,target_id,created_at,reason) VALUES('system:email-match',?,?,?,'automatic_email_match')", (row['id'], target, now()))
                status = 'linked'
            else:
                status = 'awaiting_google'
            conn.execute('UPDATE users SET link_status=? WHERE id=?', (status, row['id']))

    @staticmethod
    def slack_identity_in(conn, team, user):
        user_id, stamp = f'slack:{team}:{user}', now()
        conn.execute("INSERT INTO users(id,kind,name,created_at,updated_at) VALUES(?,'slack',?,?,?) ON CONFLICT DO NOTHING", (user_id, 'Slack ' + user, stamp, stamp))
        return user_id

    def link_sender_to_gateway(self, sender_id, audit, account, name):
        """Make a chat sender the gateway account that signed in from the bot's link.

        A link is made after the sender's latest audit row and works only while that row is still the latest: once.
        The answer is how many of the sender's Slack messages were held for this and now go ahead, or None when
        the link no longer works. A held message whose wait is over stays as it is.
        """
        with self.connect() as conn:
            conn.begin_write()
            # A Slack sender has a row from their first message. A Teams sender gets theirs here.
            conn.execute("INSERT INTO users(id,kind,name,created_at,updated_at) VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING",
                         (sender_id, sender_id.partition(':')[0], name, now(), now()))
            row = conn.execute("SELECT linked_user_id,(SELECT COALESCE(MAX(id),0) FROM identity_audit WHERE source_id=users.id) AS audit "
                               "FROM users WHERE id=?", (sender_id,)).fetchone()
            if row is None or row['audit'] != audit:
                return None
            conn.execute("UPDATE users SET linked_user_id=?,link_method='gateway',link_status='',updated_at=? WHERE id=?", (account, now(), sender_id))
            conn.execute('INSERT INTO identity_audit(actor_id,source_id,target_id,created_at,reason,previous_target_id) VALUES(?,?,?,?,?,?)',
                         (account, sender_id, account, now(), 'gateway_sign_in', row['linked_user_id'] or ''))
            return conn.execute("UPDATE coordinator_hooks SET status='pending',retry_at=0,detail='' WHERE status='held' AND retry_at>? AND detail LIKE ?",
                                (time.time(), sender_id + ' %')).rowcount

    def hold_for_sign_in(self, hook_id, until, held, audit):
        """Hold a Slack event in the inbox, until then, for its sender's sign-in from the link it was shown.

        That link works only while the sender's latest audit row is the one it was made after. A sign-in that has
        moved the row since found nothing held, so nothing is held now and the inbox handles the event again at once.
        """
        return self.execute("UPDATE coordinator_hooks SET retry_at=?,status='held',detail=? WHERE id=? AND status='pending' AND "
                            "(SELECT COALESCE(MAX(id),0) FROM identity_audit WHERE source_id=?)=?", (until, held, hook_id, held.partition(' ')[0], audit))

    def unlink_senders_from_gateway(self, account):
        """Signing out of the gateway ends the chat links that sign-in made."""
        with self.connect() as conn:
            conn.begin_write()
            conn.execute("INSERT INTO identity_audit(actor_id,source_id,target_id,created_at,reason,previous_target_id) "
                         "SELECT ?,id,'',?,'gateway_sign_out',? FROM users WHERE link_method='gateway' AND linked_user_id=?", (account, now(), account, account))
            conn.execute("UPDATE users SET linked_user_id=NULL,link_method='',link_status='',updated_at=? "
                         "WHERE link_method='gateway' AND linked_user_id=?", (now(), account))

    def update_run(self, run_id: str, **fields):
        allowed = {"status", "summary", "error", "sandbox_id", "snapshot_id", "token_hash", "pending_result", "checkpoint_error"}
        if not fields.keys() <= allowed:
            raise ValueError("Unsupported run update")
        fields["updated_at"] = now()
        with self.connect(write_scope=run_id) as conn:
            conn.begin_write()
            if self.goals and fields.get('status') in {'completed', 'failed', 'cancelled', 'interrupted'}:
                current = conn.execute('SELECT chat_enabled,summary FROM runs WHERE id=?', (run_id,)).fetchone()
                if current and not current['chat_enabled']:
                    fields['summary'] = self.goals.settle_in(conn, run_id, None,
                        fields.get('summary', current['summary']) or fields.get('error', ''), fields['status'])
            keys = ",".join(f"{key}=?" for key in fields)
            conn.execute(f"UPDATE runs SET {keys} WHERE id=?", (*fields.values(), run_id))

    def event(self, run_id: str, kind: str, message: str, data=None, *, turn_id=None):
        data = dict(data) if isinstance(data, dict) else {}
        # Publication is a server decision, shared by both web renderers and Slack.
        data.pop('public_update', None)
        data.pop('public_reply_to', None)
        data.pop('live_status', None)
        if kind == 'status' and data.get('phase') == 'steering':
            # Only MessageQueue.acknowledge can publish a delivered-input receipt.
            data.pop('message_id', None)
        if kind == 'status' and data.get('phase') == 'focus':
            from .progress import record_focus
            with self.connect() as conn:
                conn.begin_write()
                record_focus(conn, run_id, message, data, now())
            return
        if kind == 'message' and data.get('phase') != 'processing':
            from .progress import record
            with self.connect() as conn:
                conn.begin_write()
                record(conn, run_id, message, data, now())
                if self.public_delivery:
                    self.public_delivery(conn, run_id)
            return
        if kind != 'chat':
            # A queued user's creation time can precede the current response.
            # Bind work to the server's claimed turn, never a sandbox-supplied ID.
            active = self.rows('SELECT active_message_id FROM runs WHERE id=?', (run_id,))
            data['turn_id'] = turn_id if turn_id is not None else active[0]['active_message_id'] if active else 0
        self.execute(
            "INSERT INTO events(run_id,kind,message,data,created_at) VALUES(?,?,?,?,?)",
            (run_id, kind, message, json.dumps(data or {}), now()),
            write_scope=run_id,
        )

    def events(self, run_id: str, after: int = 0, limit: int = 200, *, connection=None):
        from .failure_explanations import project_event
        rows = self.rows("SELECT * FROM events WHERE run_id=? AND id>? ORDER BY id LIMIT ?", (run_id, after, limit), connection=connection)
        for row in rows:
            row["data"] = json.loads(row["data"])
        return [project_event(row) for row in rows]

    def goal(self, run_id: str, *, connection=None):
        if self.goals:
            if connection is None:
                with self.connect() as conn:
                    return self.goal(run_id, connection=conn)
            state = self.goals.current(connection, run_id)
            if state:
                return state
        rows = self.rows("SELECT data FROM events WHERE run_id=? AND kind='status' "
                         "AND json_number(data,'goal_version')=1 AND json_text(data,'phase')='goal' "
                         "ORDER BY id DESC LIMIT 1", (run_id,), connection=connection)
        return json.loads(rows[0]['data']).get('goal') if rows else None

    def approvals(self, run_id: str, *, connection=None):
        rows = self.rows("SELECT * FROM approvals WHERE run_id=? ORDER BY created_at", (run_id,), connection=connection)
        for row in rows:
            row["arguments"] = json.loads(row["arguments"])
        return rows
