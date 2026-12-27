"""Private bearer-token store for Minibrain Agent Direct-Send v1.1.

Stores the connection JSON in <state-dir>/minibrain-agent.json with 0600 permissions
via locked atomic replacement. Symlinks are refused on read, write, and delete. The raw token
is never logged and never returned in status objects sent to the browser.
"""
from datetime import datetime
import json
import os
import re
import stat
import subprocess
import threading
import uuid

from . import repoprompt
from .state_io import locked_path, replace_json

FILE_NAME = "minibrain-agent.json"
MAX_FILE = 16 << 10
EXPECTED_KEYS = frozenset({"version", "token", "token_id", "connected_at"})
TOKEN_ID_RE = re.compile(r"[A-Za-z0-9._:-]{1,256}")
ISO8601_RE = re.compile(
    r"(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})"
)


def _unique_object_pairs(pairs):
    out = {}
    for key, value in pairs:
        if key in out:
            raise ValueError("duplicate field in connection JSON")
        out[key] = value
    return out


def _valid_token(value):
    return (isinstance(value, str) and 1 <= len(value) <= 4096
            and all(0x21 <= ord(ch) <= 0x7e for ch in value))


def connection_time(value):
    """An instant comparable down to the last fractional digit, including on Python 3.9."""
    match = ISO8601_RE.fullmatch(value) if isinstance(value, str) else None
    if not match:
        return None
    whole, fraction, zone = match.groups()
    try:
        return datetime.fromisoformat(whole + ("+00:00" if zone == "Z" else zone)), (fraction or "").ljust(9, "0")
    except ValueError:
        return None


def parse_connect_payload(raw_json_or_dict):
    """Validate and normalize Minibrain Agent connection JSON or dict.

    Raises ValueError with a fixed, token-free message when malformed.
    """
    if isinstance(raw_json_or_dict, str):
        raw = raw_json_or_dict.strip()
        if not raw or len(raw.encode("utf-8", "replace")) > MAX_FILE:
            raise ValueError("invalid connection JSON")
        try:
            doc = json.loads(raw, object_pairs_hook=_unique_object_pairs)
        except (ValueError, RecursionError):
            raise ValueError("invalid connection JSON") from None
    elif isinstance(raw_json_or_dict, dict):
        doc = raw_json_or_dict
    else:
        raise ValueError("invalid connection JSON")
    if not isinstance(doc, dict) or doc.keys() != EXPECTED_KEYS:
        raise ValueError("invalid connection JSON fields")
    if type(doc["version"]) is not int or doc["version"] != 1:
        raise ValueError("unsupported connection version")
    if not _valid_token(doc["token"]):
        raise ValueError("invalid bearer token")
    token_id = doc["token_id"]
    if not isinstance(token_id, str) or not TOKEN_ID_RE.fullmatch(token_id):
        raise ValueError("invalid token id")
    connected_at = doc["connected_at"]
    if connection_time(connected_at) is None:
        raise ValueError("invalid connected timestamp")
    return {
        "version": 1,
        "token": doc["token"],
        "token_id": token_id,
        "connected_at": connected_at,
    }


CONNECT_TIMEOUT = 160


def _accept_reply(raw, request_id, store, cli):
    """Keep the helper's reply private. Only fixed outcome names go back to the HTTP handler."""
    if len(raw) > MAX_FILE or len(raw.splitlines()) != 1:
        return 'failed'
    try:
        reply = json.loads(raw.decode('utf-8'), object_pairs_hook=_unique_object_pairs)
    except (ValueError, RecursionError):
        return 'failed'
    if not isinstance(reply, dict) or type(reply.get('version')) is not int or reply['version'] != 1:
        return 'failed'
    status, reason, echo = reply.get('status'), reply.get('reason'), reply.get('request_id')
    if echo is not None and (not isinstance(echo, str) or echo.lower() != request_id):
        return 'failed'
    # Through Build 83 the ordinary invalid-request reply has no connection field.
    if ('connection' not in reply and status == 'error' and isinstance(reason, dict)
            and reason.get('code') == 'invalid_request'):
        return 'invalid_request'
    if echo is None or reply.keys() != {'version', 'request_id', 'status', 'connection', 'reason'}:
        return 'failed'
    connection = reply['connection']
    if status == 'connected' and reason is None and isinstance(connection, dict):
        try:
            store.connect_payload(connection)
        except (OSError, ValueError):
            # Agent has already replaced any old bearer. Revoke only the new one, even
            # before a first workspace exists or when the source switch is off.
            if _valid_token(connection.get('token')):
                repoprompt.direct_send({'version': 1, 'op': 'revoke', 'bearer_token': connection['token']},
                                       cli_path=cli, product=repoprompt.MINIBRAIN_AGENT, timeout=5)
            return 'not_saved'
        return 'connected'
    if connection is None and isinstance(reason, dict) and reason.get('acceptance_unknown') is False:
        for outcome, code in (('declined', 'declined'), ('expired', 'confirmation_expired'), ('busy', 'confirmation_open')):
            if status == outcome and reason.get('code') == code:
                return outcome
        if status == 'error' and reason.get('code') == 'persistence_failed':
            return 'not_saved'
    return 'failed'


class AgentConfirmation:
    """One map server's confirmation. A tab may leave while another tab cancels it."""

    def __init__(self):
        self._changed = threading.Condition()
        self._helper = None
        self._closed = False
        self._cancelled = False

    @property
    def pending(self):
        with self._changed:
            return self._helper is not None

    @staticmethod
    def _end(helper):
        if helper.poll() is None:
            helper.terminate()
            try:
                helper.wait(timeout=1)
            except subprocess.TimeoutExpired:
                helper.kill()
                helper.wait()

    def cancel(self, *, closing=False):
        with self._changed:
            self._closed |= closing
            helper = self._helper
            if helper is not None:
                self._cancelled = True
                self._end(helper)
                self._changed.wait_for(lambda: self._helper is not helper, timeout=6)

    def connect(self, store):
        request_id = str(uuid.uuid4())
        request = json.dumps({'version': 1, 'op': 'connect', 'request_id': request_id}).encode() + b'\n'
        with self._changed:
            if self._closed:
                return 'cancelled'
            if self._helper is not None:
                return 'busy'
            cli = repoprompt.find_direct_send_cli(repoprompt.MINIBRAIN_AGENT)
            if not cli:
                return 'failed'
            try:
                helper = subprocess.Popen([cli, '--backend', 'app', '--agents-map-send'], stdin=subprocess.PIPE,
                                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
            except OSError:
                return 'failed'
            self._helper, self._cancelled = helper, False
        try:
            with helper:
                try:
                    raw, _ = helper.communicate(request, timeout=CONNECT_TIMEOUT)
                except subprocess.TimeoutExpired:
                    self._end(helper)
                    try:
                        raw, _ = helper.communicate(timeout=1)  # drain a reply already in the pipe
                    except (OSError, subprocess.TimeoutExpired):
                        return 'failed'
                except OSError:
                    self._end(helper)
                    return 'failed'
            # The helper can exit nonzero after delivering a complete reply.
            outcome = _accept_reply(raw, request_id, store, cli)
            return 'cancelled' if self._cancelled and outcome == 'failed' else outcome
        finally:
            with self._changed:
                self._helper = None
                self._changed.notify_all()


def _disconnected_status():
    return {"connected": False, "token_id": None, "connected_at": None}


def _safe_status(doc):
    if not doc:
        return _disconnected_status()
    return {
        "connected": True,
        "token_id": doc["token_id"],
        "connected_at": doc["connected_at"],
    }


class MinibrainAuthStore:
    """Private 0600 store for <state-dir>/minibrain-agent.json."""

    def __init__(self, state_dir):
        self.state_dir = os.path.abspath(os.path.expanduser(state_dir))
        self.path = os.path.join(self.state_dir, FILE_NAME)
        self._lock = threading.RLock()

    def _check_not_symlink(self):
        if os.path.islink(self.path):
            raise OSError("minibrain-agent auth file is a symlink")

    def _read_record(self):
        """Read and validate the stored record without following symlinks. None when missing."""
        self._check_not_symlink()
        try:
            fd = os.open(self.path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
        except FileNotFoundError:
            return None
        with os.fdopen(fd, "rb") as handle:
            info = os.fstat(handle.fileno())
            if not stat.S_ISREG(info.st_mode):
                raise OSError("minibrain-agent auth file is not a regular file")
            raw = handle.read(MAX_FILE + 1)
        if len(raw) > MAX_FILE:
            raise OSError("minibrain-agent auth file too large")
        return parse_connect_payload(raw.decode("utf-8"))

    def load_status(self):
        """Public connection status for HTTP responses. Never exposes the raw token."""
        with self._lock:
            try:
                doc = self._read_record()
            except (OSError, ValueError):
                return _disconnected_status()
            return _safe_status(doc)

    def token(self):
        """Current bearer token for direct-send CLI calls, or None when disconnected."""
        with self._lock:
            try:
                doc = self._read_record()
            except (OSError, ValueError):
                return None
            return doc["token"] if doc else None

    def connect_payload(self, raw_json_or_dict):
        """Validate and atomically store the connection JSON with 0600 permissions."""
        doc = parse_connect_payload(raw_json_or_dict)
        with self._lock:
            self._check_not_symlink()
            os.makedirs(self.state_dir, mode=0o700, exist_ok=True)
            with locked_path(self.path):
                self._check_not_symlink()
                replace_json(
                    self.path, doc, MAX_FILE,
                    prefix=".minibrain-agent-", too_large="minibrain-agent auth file too large",
                )
            return _safe_status(doc)

    def disconnect(self, revoke_fn=None):
        """Revoke remotely when possible and remove local minibrain-agent.json cleanly."""
        with self._lock:
            self._check_not_symlink()
            current_token = None
            try:
                doc = self._read_record()
                current_token = doc["token"] if doc else None
            except ValueError:
                current_token = None
            revoked = False
            if current_token and callable(revoke_fn):
                try:
                    res = revoke_fn(current_token)
                    revoked = isinstance(res, dict) and res.get("status") == "revoked"
                except Exception:
                    revoked = False
            if os.path.exists(self.path) or os.path.islink(self.path):
                self._check_not_symlink()
                with locked_path(self.path):
                    self._check_not_symlink()
                    try:
                        os.unlink(self.path)
                    except FileNotFoundError:
                        pass
            return {"disconnected": True, "revoked": revoked, "status": _disconnected_status()}
