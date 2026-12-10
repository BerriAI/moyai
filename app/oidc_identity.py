"""Pinned provider identities for a stable Moyai account; never merge by email."""

from .security import digest

GOOGLE_ISSUER = "https://accounts.google.com"
PROVIDERS = ("google", "okta")
# Accounts this deployment keeps itself, with no identity provider binding: people who signed in
# through LiteLLM Gateway, and people an administrator gave a username and password.
LOCAL = ("litellm", "account")
# Every kind of account that is one person signed in as themselves. A feature that needs a person asks only
# this, never which sign-in it was or whether it carries an email.
PEOPLE = (*PROVIDERS, "cloudflare", "entra", *LOCAL)


class IdentityLinkRequired(ValueError):
    pass


def identity_key(provider, identity):
    issuer = GOOGLE_ISSUER if provider == "google" else identity["issuer"]
    subject = identity["sub"]
    if provider not in PROVIDERS or not isinstance(subject, str) or not subject:
        raise ValueError("Invalid provider identity")
    return provider, issuer, subject


def legacy_user_id(provider, identity):
    _, issuer, subject = identity_key(provider, identity)
    return "google:" + subject if provider == "google" else "okta:" + digest(issuer) + ":" + digest(subject)


def eligible_binding(settings, binding):
    provider, issuer = binding['provider'], binding['issuer']
    if settings.cloudflare_access_login or provider not in PROVIDERS:
        return False
    expected = GOOGLE_ISSUER if provider == 'google' else settings.okta_issuer
    return (getattr(settings, provider + '_enabled')() and issuer == expected
            and binding['email'].rpartition('@')[2] in getattr(settings, provider + '_domains')())


def active_user(user):
    return user and user['kind'] in (*PROVIDERS, 'entra', *LOCAL) and not any(
        user.get(k) for k in ('disabled', 'disabled_at', 'deleted_at', 'revoked_at')
    ) and all(user.get(k, True) in (True, 1) for k in ('enabled', 'is_active'))


def local_user_id(provider, identity):
    """One account per LiteLLM Gateway user (another gateway's user of that name is someone else) or username."""
    return provider + ':' + (digest(identity['issuer']) + ':' if provider == 'litellm' else '') + identity['sub']


def resolve_in(conn, provider, identity, *, require_binding=False):
    """Read-only resolution. Legacy cookies may use their original account only."""
    if provider in LOCAL:
        row = conn.execute('SELECT * FROM users WHERE id=? AND kind=?', (local_user_id(provider, identity), provider)).fetchone()
        if not row or not active_user(dict(row)):
            raise ValueError('The account is disabled or unavailable.')
        return row['id']
    if provider == 'entra':
        row = conn.execute('SELECT u.* FROM entra_identities e JOIN users u ON u.id=e.user_id '
                           'WHERE e.issuer=? AND e.object_id=?', (identity['issuer'], identity['oid'])).fetchone()
        if not row or not active_user(dict(row)):
            raise ValueError('The Microsoft account is disabled or its sign-in binding is unavailable.')
        return row['id']
    key = identity_key(provider, identity)
    email = identity['email'].strip().lower()
    binding = conn.execute('SELECT * FROM oidc_identities WHERE provider=? AND issuer=? AND subject=?', key).fetchone()
    if require_binding and not binding:
        raise ValueError('The sign-in binding is no longer available.')
    user_id = binding['user_id'] if binding else legacy_user_id(provider, identity)
    user = conn.execute('SELECT * FROM users WHERE id=?', (user_id,)).fetchone()
    user = dict(user) if user else None
    if not active_user(user) or (user['kind'] != 'entra' and user['email'] != email) or (binding and binding['email'] != email):
        raise ValueError('Sign-in identity changed; account review is required.')
    if not binding:
        if user['kind'] != provider or conn.execute(
            'SELECT 1 FROM oidc_identities WHERE provider=? AND issuer=? AND user_id=?',
            (provider, key[1], user_id),
        ).fetchone():
            raise ValueError('Sign-in identity is not bound to this account.')
    return user_id


def enroll_entra(conn, identity, stamp, target):
    issuer, oid = identity['issuer'], identity['oid']
    email, name = identity['email'], identity['name']
    binding = conn.execute('SELECT user_id FROM entra_identities WHERE issuer=? AND object_id=?', (issuer, oid)).fetchone()
    if binding:
        user_id = resolve_in(conn, 'entra', identity)
        if target and target != user_id:
            raise IdentityLinkRequired('This Microsoft identity already belongs to another account.')
    else:
        matches = conn.execute("SELECT id FROM users WHERE lower(email)=? AND kind IN ('google','okta','cloudflare')",
                               (email,)).fetchall() if email else []
        if any(row['id'] != target for row in matches):
            raise IdentityLinkRequired('Sign in with your existing method and link Microsoft in Settings.')
        user_id = target or f"entra:{identity['tid']}:{oid}"
        if conn.execute('SELECT 1 FROM entra_identities WHERE issuer=? AND user_id=?', (issuer, user_id)).fetchone():
            raise IdentityLinkRequired('A Microsoft identity is already linked to this account.')
        if not target:
            if conn.execute('SELECT 1 FROM users WHERE id=?', (user_id,)).fetchone():
                raise IdentityLinkRequired('A previous Microsoft account binding requires review.')
            conn.execute("INSERT INTO users(id,kind,email,name,created_at,updated_at) VALUES(?,'entra','',?,?,?)",
                         (user_id, name, stamp, stamp))
        conn.execute('INSERT INTO entra_identities(issuer,object_id,user_id) VALUES(?,?,?)', (issuer, oid, user_id))
        if target:
            conn.execute('INSERT INTO identity_audit(actor_id,source_id,target_id,created_at) VALUES(?,?,?,?)',
                         (target, f"entra:{identity['tid']}:{oid}", target, stamp))
    # The Microsoft email claim is mutable profile data. Canonical email is used for verified directory lookups.
    conn.execute("UPDATE users SET email='',name=?,updated_at=? WHERE id=? AND kind='entra'", (name, stamp, user_id))
    return user_id


def enroll_in(conn, provider, identity, stamp, *, link_info=None):
    target = resolve_in(conn, link_info['method'], link_info['identity'], require_binding=link_info.get('oidc_bound', False)) if link_info else None
    if provider == 'entra':
        return enroll_entra(conn, identity, stamp, target)
    if provider == 'litellm':
        # One deployment signs people in through one LiteLLM Gateway. Once it has accounts from one, a gateway
        # it has none from is refused, so a gateway user ID names one person here.
        gateway = local_user_id(provider, {**identity, 'sub': ''}) + '%'
        if conn.execute("SELECT 1 FROM users WHERE kind='litellm' AND id NOT LIKE ? AND NOT EXISTS "
                        "(SELECT 1 FROM users WHERE kind='litellm' AND id LIKE ?) LIMIT 1", (gateway, gateway)).fetchone():
            raise IdentityLinkRequired('This deployment already signs people in through another LiteLLM Gateway.')
    if provider in LOCAL:
        conn.execute("INSERT INTO users(id,kind,email,name,created_at,updated_at) VALUES(?,?,'',?,?,?) "
                     'ON CONFLICT(id) DO UPDATE SET name=excluded.name,updated_at=excluded.updated_at',
                     (local_user_id(provider, identity), provider, identity['name'], stamp, stamp))
        return resolve_in(conn, provider, identity)
    key = identity_key(provider, identity)
    email = identity['email'].strip().lower()
    binding = conn.execute('SELECT * FROM oidc_identities WHERE provider=? AND issuer=? AND subject=?', key).fetchone()
    if binding:
        user_id = resolve_in(conn, provider, identity)
        if target and user_id != target:
            raise IdentityLinkRequired('This provider already belongs to another account.')
    else:
        original = legacy_user_id(provider, identity)
        existing = conn.execute('SELECT * FROM users WHERE id=?', (original,)).fetchone()
        matches = conn.execute("SELECT id FROM users WHERE lower(email)=? AND kind IN ('google','okta','cloudflare')", (email,)).fetchall()
        if target:
            owner = conn.execute('SELECT * FROM users WHERE id=?', (target,)).fetchone()
            if (owner['kind'] != 'entra' and owner['email'] != email) or any(row['id'] != target for row in matches) or (existing and original != target):
                raise IdentityLinkRequired('Email or account conflict requires administrator review.')
            user_id = target
        elif existing:
            user_id = resolve_in(conn, provider, identity)
        elif matches:
            raise IdentityLinkRequired('Sign in with your existing method, then link this provider in Settings > Sign-in.')
        else:
            user_id = original
            conn.execute('INSERT INTO users(id,kind,email,name,created_at,updated_at) VALUES(?,?,?,?,?,?)',
                         (user_id, provider, email, identity.get('name') or email, stamp, stamp))
        # A different subject cannot replace a pinned identity, even with the
        # same verified email. The global writer lock serializes both providers.
        if conn.execute('SELECT 1 FROM oidc_identities WHERE provider=? AND issuer=? AND (user_id=? OR email=?)',
                        (provider, key[1], user_id, email)).fetchone():
            raise IdentityLinkRequired('A different provider identity is already linked.')
        conn.execute('INSERT INTO oidc_identities(provider,issuer,subject,email,user_id,created_at) VALUES(?,?,?,?,?,?)',
                     (*key, email, user_id, stamp))
        if target:
            conn.execute('INSERT INTO identity_audit(actor_id,source_id,target_id,created_at) VALUES(?,?,?,?)',
                         (target, original, target, stamp))
    conn.execute('UPDATE users SET updated_at=? WHERE id=?', (stamp, user_id))
    return user_id
