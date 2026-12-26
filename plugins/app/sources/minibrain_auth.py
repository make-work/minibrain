"""Private bearer-token store for Minibrain Agent Direct-Send v1.1.

Stores the pasted connection JSON in <state-dir>/minibrain-agent.json with 0600 permissions
via locked atomic replacement. Symlinks are refused on read, write, and delete. The raw token
is never logged and never returned in status objects sent to the browser.
"""
from datetime import datetime
import json
import os
import re
import stat
import threading

from .state_io import locked_path, replace_json

FILE_NAME = "minibrain-agent.json"
MAX_FILE = 16 << 10
EXPECTED_KEYS = frozenset({"version", "token", "token_id", "connected_at"})
TOKEN_ID_RE = re.compile(r"[A-Za-z0-9._:-]{1,256}")
ISO8601_RE = re.compile(
    r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})"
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


def _valid_iso8601(value):
    if not isinstance(value, str) or not ISO8601_RE.fullmatch(value):
        return False
    probe = value[:-1] + "+00:00" if value.endswith("Z") else value
    # Python 3.9 fromisoformat accepts at most 6 fractional digits.
    match = re.match(r"^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})\.(\d+)([+-]\d{2}:\d{2})$", probe)
    if match:
        probe = "%s.%s%s" % (match.group(1), match.group(2)[:6].ljust(6, "0"), match.group(3))
    try:
        datetime.fromisoformat(probe)
    except ValueError:
        return False
    return True


def parse_connect_payload(raw_json_or_dict):
    """Validate and normalize pasted Minibrain Agent connection JSON or dict.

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
    if not _valid_iso8601(connected_at):
        raise ValueError("invalid connected timestamp")
    return {
        "version": 1,
        "token": doc["token"],
        "token_id": token_id,
        "connected_at": connected_at,
    }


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
        """Validate and atomically store the pasted connection JSON with 0600 permissions."""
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
