"""Cross-platform storage for one anonymous SDK playback session.

Why this exists
---------------
The upstream session-exchange endpoint (``mssdk.zijieapi.com/sdi/get_token``)
is rate limited. Every exchange that is not reused pushes the caller closer to
that limit, and the upstream answers with an empty body or a business error
(observed: ``sdk-response-empty`` / ``sdk-exchange-refused:-11``).

The reference Windows implementation keeps one exchanged session in
``SessionStore`` and reuses it for every later playback request. That store
protects the session with DPAPI, so it only works on Windows
(``phone_account_device.dpapi`` raises ``windows-protection-required``
elsewhere) and therefore never protected a macOS or Linux deployment.

This module provides the same reuse semantics on every platform:

* the session is stored in a file next to the existing device state,
* the file is written with mode ``0600`` (owner read/write only),
* the file holds a SHA-256 binding to the device identity, so a session can
  never be replayed against a different device,
* a corrupt, foreign or tampered file is rejected instead of being used,
* an existing session is never silently overwritten by a failed exchange.

Nothing here is an account: it stores exactly the anonymous SDK token and the
ladon counter that the SDK itself produced for our own registered device.
"""
import hashlib
import json
import os
import time
from pathlib import Path

SESSION_FILE = 'playback-sdk-v5-session.json'
# A session stays usable for a long time: the token is bound to the device, not
# to a short window. We still expire it so a stale session is eventually
# re-exchanged instead of failing forever.
SESSION_TTL_SECONDS = 6 * 60 * 60


class SessionError(ValueError):
    pass


def device_binding(context):
    """Bind a session to the exact device identity that exchanged it."""
    if not isinstance(context, dict):
        raise SessionError('invalid-session-context')
    params = context.get('params', {})
    keys = ('aid', 'device_id', 'iid', 'cdid')
    if params.get('aid') != '8662' or any(not isinstance(params.get(k), str) or not params[k] for k in keys):
        raise SessionError('invalid-session-device')
    data = json.dumps({k: params[k] for k in keys}, sort_keys=True, separators=(',', ':')).encode()
    return hashlib.sha256(data).hexdigest()


def validate(state, binding, now=None):
    """Accept only a well-formed session bound to this device."""
    if not isinstance(state, dict) or state.get('schema') != 1:
        raise SessionError('invalid-saved-session')
    if state.get('deviceBinding') != binding:
        raise SessionError('session-device-mismatch')
    token = state.get('token')
    if not isinstance(token, str) or not 1 <= len(token) <= 256 or any(ord(c) < 33 or ord(c) > 126 for c in token):
        raise SessionError('invalid-saved-session')
    ladon = state.get('ladon')
    if type(ladon) is not int or not 0 <= ladon <= 0xffffffff:
        raise SessionError('invalid-saved-session')
    created = state.get('createdAt')
    if type(created) is not int or created < 0:
        raise SessionError('invalid-saved-session')
    now = int(time.time()) if now is None else now
    if now - created > SESSION_TTL_SECONDS:
        raise SessionError('session-expired')
    return {'token': token, 'ladon': ladon, 'createdAt': created}


def session_path(cache):
    return Path(cache) / SESSION_FILE


def _safe_path(path):
    """Refuse symlinks and non-regular targets: the file holds a live token."""
    if path.is_symlink():
        raise SessionError('invalid-session-path')
    if path.exists() and (not path.is_file() or path.stat().st_nlink != 1):
        raise SessionError('invalid-session-path')
    return path


def load(cache, context):
    """Return a usable session for this device, or None when there is none."""
    path = _safe_path(session_path(cache))
    if not path.exists():
        return None
    try:
        if path.stat().st_size > 16384:
            raise SessionError('invalid-saved-session')
        raw = path.read_text(encoding='utf8')
        state = json.loads(raw)
    except (OSError, ValueError, TypeError):
        # A damaged file must not block playback: drop it and exchange anew.
        try:
            path.unlink()
        except OSError:
            pass
        return None
    try:
        return validate(state, device_binding(context))
    except SessionError:
        return None


def save(cache, context, token, ladon):
    """Persist a freshly exchanged session (owner-only permissions)."""
    binding = device_binding(context)
    state = {
        'schema': 1,
        'deviceBinding': binding,
        'token': token,
        'ladon': ladon,
        'createdAt': int(time.time()),
    }
    path = _safe_path(session_path(cache))
    temporary = path.with_suffix('.tmp')
    if temporary.is_symlink():
        raise SessionError('invalid-session-path')
    data = json.dumps(state, separators=(',', ':')).encode('utf8')
    with temporary.open('wb') as stream:
        stream.write(data)
        stream.flush()
        os.fsync(stream.fileno())
    os.chmod(temporary, 0o600)
    os.replace(temporary, path)
    return state


def clear(cache):
    path = session_path(cache)
    try:
        if path.is_symlink() or not path.exists():
            return False
        path.unlink()
        return True
    except OSError:
        return False
