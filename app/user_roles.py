"""Administrator-managed organization roles, separate from spend identities."""
import re
import time
from typing import Literal

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, field_validator

from .db import now


class RoleChange(BaseModel):
    model_config = ConfigDict(extra='forbid', str_strip_whitespace=True)
    email: str = Field(default="", max_length=254)
    user_id: str | None = Field(default=None, min_length=1, max_length=512)
    role: Literal['admin', 'member']
    revision: int = Field(ge=0)

    @field_validator('email')
    @classmethod
    def normalize_email(cls, value):
        value = value.lower()
        if value and not re.fullmatch(r"[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+", value):
            raise ValueError('Enter a work email address.')
        return value


class UserRoles:
    def __init__(self, store, settings):
        self.store, self.settings = store, settings
        if store.schema_updates:
            initialize_schema(store)

    def eligible(self, email):
        return bool(email and email.rpartition('@')[2] in self.settings.identity_domains())

    def role_in(self, conn, email):
        return self.role_and_revision_in(conn, email)[0]

    def role_and_revision_in(self, conn, email):
        row = conn.execute('SELECT role,revision FROM user_roles WHERE email=?', (email,)).fetchone()
        return (row['role'], row['revision']) if row else (
            'admin' if email in self.settings.identity_admins() else 'member', 0,
        )

    def role(self, email):
        with self.store.connect() as conn:
            return self.role_in(conn, email.strip().lower())

    def bound_role(self, info):
        with self.store.connect() as conn:
            return self.bound_role_in(conn, info)

    def bound_role_in(self, conn, info):
        return self.bound_role_and_actor_in(conn, info)[0]

    def bound_role_and_actor_in(self, conn, info):
        from .oidc_identity import resolve_in
        user_id = resolve_in(conn, info['method'], info['identity'], require_binding=True)
        user = conn.execute('SELECT kind,email FROM users WHERE id=?', (user_id,)).fetchone()
        if user['kind'] == 'entra':
            row = conn.execute('SELECT role FROM account_roles WHERE user_id=?', (user_id,)).fetchone()
            return (row['role'] if row else 'member'), user_id
        return (self.role_in(conn, user['email']) if self.eligible(user['email']) else 'member'), user['email']

    def entra_people(self, conn):
        if not self.settings.entra_enabled() or self.settings.cloudflare_access_login:
            return []
        return conn.execute("SELECT u.id AS user_id,'' AS email,u.name,u.updated_at AS last_seen,"
                            "COALESCE(r.role,'member') AS role,COALESCE(r.revision,0) AS revision "
                            "FROM users u JOIN entra_identities e ON e.user_id=u.id "
                            "LEFT JOIN account_roles r ON r.user_id=u.id WHERE u.kind='entra' AND e.issuer=?",
                            (self.settings.entra_issuer,)).fetchall()

    def account_people(self, conn):
        people = list(self.entra_people(conn))
        if self.settings.connected_gateway:
            people.extend(conn.execute(
                "SELECT u.id AS user_id,'' AS email,u.name,u.updated_at AS last_seen,"
                "COALESCE(r.role,'member') AS role,COALESCE(r.revision,0) AS revision "
                "FROM users u JOIN gateway_identities g ON g.user_id=u.id "
                "LEFT JOIN account_roles r ON r.user_id=u.id WHERE u.kind='gateway'",
            ).fetchall())
        return people

    def gateway_actor(self, conn, actor):
        """Recheck the server session and account role inside the writer lock."""
        if not self.settings.connected_gateway:
            raise HTTPException(403, 'Gateway account administration is unavailable.')
        row = conn.execute(
            "SELECT s.user_id,COALESCE(r.role,'member') AS role FROM gateway_login_sessions s "
            "JOIN users u ON u.id=s.user_id AND u.kind='gateway' "
            "JOIN gateway_identities g ON g.user_id=u.id AND g.gateway_instance_id=s.gateway_instance_id "
            "AND g.subject=s.subject LEFT JOIN account_roles r ON r.user_id=u.id "
            "WHERE s.id=? AND s.user_id=? AND s.revoked_at IS NULL AND s.expires_at>?",
            (actor.get('sid'), actor.get('user_id'), int(time.time())),
        ).fetchone()
        if row is None or row['role'] != 'admin':
            raise HTTPException(403, 'A current Gateway account with the Moyai administrator role is required.')
        return row['user_id']

    def admins_in(self, conn):
        admins = set(self.settings.identity_admins())
        for row in conn.execute('SELECT email,role FROM user_roles'):
            if row['role'] == 'admin':
                admins.add(row['email'])
            else:
                admins.discard(row['email'])
        return {email for email in admins if self.eligible(email)} | {row["user_id"] for row in self.account_people(conn) if row["role"] == "admin"}

    def directory(self):
        with self.store.connect() as conn:
            conn.begin_read()
            assignments = {row['email']: dict(row) for row in conn.execute('SELECT * FROM user_roles')}
            people = {email: {'email': email, 'name': '', 'has_signed_in': False, 'last_seen': None}
                      for email in set(self.settings.identity_admins()) | assignments.keys() if self.eligible(email)}
            # Slack profiles may appear before Google sign-in. They do not grant authentication.
            for row in conn.execute("SELECT email,name,kind,updated_at FROM users WHERE kind IN ('google','cloudflare','okta') OR (kind='slack' AND profile_eligible=1) ORDER BY updated_at"):
                email = row['email'].strip().lower()
                if not self.eligible(email):
                    continue
                person = people.setdefault(email, {'email': email, 'name': '', 'has_signed_in': False, 'last_seen': None})
                if row['kind'] in {'google', 'cloudflare', 'okta'}:
                    person.update(name=row['name'], has_signed_in=True, last_seen=row['updated_at'])
                elif not person['name']:
                    person['name'] = row['name']
            for email, person in people.items():
                assignment = assignments.get(email, {})
                person.update(role=self.role_in(conn, email), revision=assignment.get('revision', 0))
            audit_names = {}
            for row in self.account_people(conn):
                if row['name']:
                    audit_names[row['user_id']] = row['name']
                people[row['user_id']] = {**dict(row), 'has_signed_in': True}
            audit = [dict(row) for row in conn.execute('SELECT email,previous_role,role,actor,created_at FROM user_role_audit ORDER BY id DESC LIMIT 30')]
            for entry in audit:
                for key in ('actor', 'email'):
                    entry[key] = audit_names.get(entry[key], entry[key])
        return {'users': sorted(people.values(), key=lambda row: (row['role'] != 'admin', row['email'])),
                'activity': audit, 'domains': sorted(self.settings.identity_domains())}

    def change(self, body, actor):
        if not actor:
            raise HTTPException(401, 'Sign in to the workspace.')
        if body.user_id is None and not self.eligible(body.email):
            raise HTTPException(422, 'Use an email in the workspace’s allowed organization domains.')
        with self.store.connect() as conn:
            # Serialize authorization, the last-admin check, and the write. Two
            # concurrent demotions must never remove both remaining admins.
            conn.begin_write()
            if actor.get('method') == 'gateway':
                actor_label = self.gateway_actor(conn, actor)
            elif actor.get('oidc_bound') and self.settings.entra_enabled():
                try:
                    current_role, actor_label = self.bound_role_and_actor_in(conn, actor)
                except ValueError:
                    current_role = None
                if current_role != 'admin':
                    raise HTTPException(403, 'An organization administrator must perform this action.')
            elif actor.get('method') in {'google', 'cloudflare', 'okta'}:
                actor_email = actor['identity']['email'].strip().lower()
                if not self.eligible(actor_email) or self.role_in(conn, actor_email) != 'admin':
                    raise HTTPException(403, 'An organization administrator must perform this action.')
                actor_label = actor_email
            else:
                if actor.get('role') != 'admin' or actor.get('method') not in {'local', 'password'}:
                    raise HTTPException(403, 'An organization administrator must perform this action.')
                actor_label = 'Local preview admin' if actor['method'] == 'local' else 'Shared password admin'
            if body.user_id is not None:
                person = next((r for r in self.account_people(conn) if r['user_id'] == body.user_id), None)
                if not person:
                    raise HTTPException(404, 'The directory account is unavailable.')
                if body.revision != person['revision']:
                    raise HTTPException(409, 'This role changed. Refresh and try again.')
                if person['role'] == 'admin' and body.role != 'admin' and len(self.admins_in(conn)) <= 1:
                    raise HTTPException(409, 'Keep at least one administrator. Promote another user first.')
                revision = person['revision']
                if person['role'] != body.role:
                    revision += 1
                    stamp = now()
                    conn.execute('INSERT INTO account_roles(user_id,role,revision,updated_by,updated_at) VALUES(?,?,?,?,?) '
                                 'ON CONFLICT(user_id) DO UPDATE SET role=excluded.role,revision=excluded.revision,'
                                 'updated_by=excluded.updated_by,updated_at=excluded.updated_at',
                                 (body.user_id, body.role, revision, actor_label, stamp))
                    conn.execute('INSERT INTO user_role_audit(email,previous_role,role,actor,created_at) VALUES(?,?,?,?,?)',
                                 (body.user_id, person['role'], body.role, actor_label, stamp))
                return {'email': person['email'], 'role': body.role, 'revision': revision}
            previous = conn.execute('SELECT * FROM user_roles WHERE email=?', (body.email,)).fetchone()
            revision = previous['revision'] if previous else 0
            if body.revision != revision:
                raise HTTPException(409, 'This role changed since you opened it. Refresh and try again.')
            old_role = self.role_in(conn, body.email)
            if old_role == 'admin' and body.role != 'admin' and len(self.admins_in(conn)) <= 1:
                raise HTTPException(409, 'Keep at least one administrator. Promote another user first.')
            if previous and previous['role'] == body.role:
                return {'email': body.email, 'role': body.role, 'revision': revision}
            known = previous or body.email in self.settings.identity_admins() or conn.execute(
                'SELECT 1 FROM users WHERE lower(email)=? LIMIT 1', (body.email,)).fetchone()
            stamp = now()
            conn.execute('''INSERT INTO user_roles VALUES(?,?,?,?,?) ON CONFLICT(email) DO UPDATE SET
                role=excluded.role,revision=excluded.revision,updated_by=excluded.updated_by,updated_at=excluded.updated_at''',
                         (body.email, body.role, revision + 1, actor_label, stamp))
            conn.execute('INSERT INTO user_role_audit(email,previous_role,role,actor,created_at) VALUES(?,?,?,?,?)',
                         (body.email, old_role if known else '', body.role, actor_label, stamp))
        return {'email': body.email, 'role': body.role, 'revision': revision + 1}

    def routes(self, security):
        router = APIRouter()

        @router.get('/api/admin/users')
        async def users(request: Request):
            security.require(request, admin=True)
            return self.directory()

        @router.put('/api/admin/users/role')
        async def change_role(body: RoleChange, request: Request):
            security.require(request, admin=True, mutation=True)
            return self.change(body, security.session_info(request))

        return router


from .schema_initializers import initialize_user_roles as initialize_schema
