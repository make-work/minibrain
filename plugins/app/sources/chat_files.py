"""Safe resolution and bounded in-memory lookup for files mentioned in chat messages.

Only existing regular files inside allowed workspace or brain roots are accepted,
excluding dotfiles, state files, credentials, and keys. Only an ephemeral random id,
the file basename, and the action ("open" or "reveal") ever leave Python.
"""
from collections import OrderedDict
import os
from pathlib import Path
import re
import secrets
import stat
import subprocess
import threading
import urllib.parse

OPEN_BIN = "/usr/bin/open"
MAX_ENTRIES = 2048
FILE_ID_RE = re.compile(r"^[0-9a-f]{32}\Z")
_LINE_SUFFIX = re.compile(r"(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+)?)\Z")

# Documents, images, and local HTML pages: opened directly. Everything else is revealed in Finder.
OPEN_EXTENSIONS = frozenset({
    ".md", ".txt", ".pdf",
    ".html", ".htm",
    ".png", ".jpg", ".jpeg", ".webp", ".gif",
    ".csv", ".json", ".rtf",
    ".docx", ".xlsx", ".pptx",
})

# State files, SSH/auth artifacts, and common secret filenames excluded regardless of root.
EXCLUDED_NAMES = frozenset({
    "t3code.json", "t3code-old-access.json", "t3code-links.json",
    "bridges.json", "acks.json", "threads.json", "state.v2.json",
    "collections.json", "folders.json", "journeys.json",
    "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", "id_ed25519_sk", "id_ecdsa_sk",
    "authorized_keys", "known_hosts",
    "credentials", "credentials.json", "credentials.yml", "credentials.yaml",
    "secrets", "secrets.json", "secrets.yml", "secrets.yaml",
    "service-account.json", "master.key", "private.key",
    "token.json", "tokens.json", "auth.json", "netrc", "pgpass",
})

EXCLUDED_EXTENSIONS = frozenset({
    ".env", ".pem", ".key", ".p8", ".p12", ".pfx", ".jks", ".keystore",
    ".crt", ".cer", ".der", ".csr",
    ".kdbx", ".ppk", ".ovpn", ".gpg", ".asc", ".age", ".secret", ".secrets",
})

_SECRET_WORD = re.compile(
    r"(?:^|[._-])(?:credentials?|secrets?|private[_-]?key|api[_-]?key|passwd|shadow|id_(?:rsa|dsa|ecdsa|ed25519))(?:[._-]|\Z)",
    re.IGNORECASE,
)

# Relative path prefixes inside the home folder that are never safe even if listed.
_DENIED_HOME_SUBDIRS = (".ssh", ".aws", ".gnupg", ".kube", ".docker", "Library/Keychains")


def _real_dir(path):
    if not isinstance(path, str) or not path or "\0" in path:
        return None
    try:
        expanded = os.path.expanduser(path)
        if not os.path.isabs(expanded):
            return None
        real = os.path.realpath(expanded)
        info = os.lstat(real)
        if not stat.S_ISDIR(info.st_mode):
            return None
        return real
    except OSError:
        return None


def normalize_roots(roots, *, deny_roots=()):
    """Return deduplicated real directory paths eligible as safe roots.

    Rejects filesystem root, the user's home directory itself, and denied directories
    such as the server state folder or system credential folders.
    """
    home = os.path.realpath(str(Path.home()))
    denied = set()
    for raw in deny_roots:
        real = _real_dir(raw)
        if real:
            denied.add(real)
    for sub in _DENIED_HOME_SUBDIRS:
        candidate = os.path.join(home, sub)
        real = _real_dir(candidate)
        if real:
            denied.add(real)
        else:
            denied.add(os.path.normpath(candidate))

    allowed = []
    seen = set()
    for raw in roots or ():
        real = _real_dir(raw)
        if not real or real in seen:
            continue
        if real == os.sep or real == home:
            continue
        if any(_inside(real, bad, allow_equal=True) for bad in denied):
            continue
        seen.add(real)
        allowed.append(real)
    return tuple(allowed), tuple(sorted(denied))


def _inside(path, root, *, allow_equal=False):
    try:
        common = os.path.commonpath([root, path])
    except ValueError:
        return False
    if common != root:
        return False
    return True if allow_equal else path != root


def _is_excluded_relative(rel_path):
    parts = [part for part in rel_path.split(os.sep) if part and part != "."]
    if not parts:
        return True
    for part in parts:
        if part == ".." or part.startswith(".") or not part.isprintable():
            return True
        if _SECRET_WORD.search(part.lower()):
            return True
    name = parts[-1]
    lower = name.lower()
    if lower in EXCLUDED_NAMES:
        return True
    if lower.startswith(".env"):
        return True
    for seg in lower.split(".")[1:]:
        if "." + seg in EXCLUDED_EXTENSIONS:
            return True
    return False


def action_for(path):
    """Return 'open' for documents, images, and local HTML pages, else 'reveal'."""
    ext = os.path.splitext(os.path.basename(path))[1].lower()
    return "open" if ext in OPEN_EXTENSIONS else "reveal"


def resolve_allowed(candidate, roots, *, deny_roots=(), normalized=None):
    """Resolve `candidate` to a verified regular file path inside `roots`, or None.

    Rejects non-absolute paths, NULs, symlinks escaping roots, directories/devices,
    dotfiles/dotdirs inside the root, state folders, and secret/credential files.
    """
    if not isinstance(candidate, str) or not candidate or "\0" in candidate:
        return None
    expanded = os.path.expanduser(candidate)
    if not os.path.isabs(expanded):
        return None
    try:
        real = os.path.realpath(expanded)
        info = os.lstat(real)
    except OSError:
        return None
    if not stat.S_ISREG(info.st_mode):
        return None
    allowed, denied = normalized if normalized is not None else normalize_roots(roots, deny_roots=deny_roots)
    if not allowed:
        return None
    if any(_inside(real, bad, allow_equal=True) for bad in denied):
        return None
    for root in allowed:
        if not _inside(real, root, allow_equal=False):
            continue
        rel = os.path.relpath(real, root)
        if not _is_excluded_relative(rel):
            return real
    return None


def _parse_candidate(raw):
    """Return (filesystem path, trailing line/anchor suffix) for a raw path or file:// URI, or (None, '')."""
    if not isinstance(raw, str) or not raw:
        return None, ""
    if raw.lower().startswith("file:/"):
        try:
            parts = urllib.parse.urlsplit(raw)
        except ValueError:
            return None, ""
        if parts.scheme.lower() != "file" or parts.netloc not in ("", "localhost"):
            return None, ""
        path = urllib.parse.unquote(parts.path)
        frag = "#" + parts.fragment if parts.fragment and _LINE_SUFFIX.fullmatch("#" + parts.fragment) else ""
        return (path, frag) if path else (None, "")
    if "\\/" in raw or raw.lower().startswith("%2f"):
        return None, ""
    return raw.replace("\\ ", " "), ""


class Resolver:
    """Per-request resolver that caches normalized safe roots across a chat page."""

    def __init__(self, cache, roots, *, deny_roots=()):
        self._cache = cache
        self._normalized = normalize_roots(roots, deny_roots=deny_roots)

    def resolve(self, raw):
        """Resolve a raw matched path token. Returns (file_info, suffix) or None."""
        if not self._normalized[0]:
            return None
        path, suffix = _parse_candidate(raw)
        if not path:
            return None
        real = resolve_allowed(path, (), normalized=self._normalized)
        if real is not None:
            return self._cache.register(real), suffix
        if not suffix:
            match = _LINE_SUFFIX.search(path)
            if match:
                real = resolve_allowed(path[:match.start()], (), normalized=self._normalized)
                if real is not None:
                    return self._cache.register(real), match.group(0)
        return None


def file_info(file_id, real_path):
    """Only id, basename, and action leave Python; never any directory or host path."""
    return {
        "id": file_id,
        "name": os.path.basename(real_path),
        "action": action_for(real_path),
    }


def open_file(real_path, action):
    """Open or reveal a verified regular file using /usr/bin/open without a shell."""
    if action not in ("open", "reveal"):
        raise ValueError("invalid action")
    if not os.path.isfile(OPEN_BIN):
        raise ValueError("Open is not available here")
    argv = [OPEN_BIN, real_path] if action == "open" else [OPEN_BIN, "-R", real_path]
    try:
        result = subprocess.run(argv, capture_output=True, timeout=15, check=False)
    except (OSError, subprocess.SubprocessError):
        raise ValueError("the file could not be opened") from None
    if result.returncode != 0:
        raise ValueError("the file could not be opened")


class ChatFileCache:
    """Bounded thread-safe in-memory LRU mapping ephemeral file_id -> real file path."""

    def __init__(self, max_entries=MAX_ENTRIES):
        self._max = max(1, int(max_entries))
        self._lock = threading.Lock()
        self._by_id = OrderedDict()
        self._by_path = {}

    def register(self, real_path):
        with self._lock:
            existing = self._by_path.get(real_path)
            if existing is not None:
                self._by_id.move_to_end(existing)
                return file_info(existing, real_path)
            file_id = secrets.token_hex(16)
            while file_id in self._by_id:
                file_id = secrets.token_hex(16)
            self._by_id[file_id] = real_path
            self._by_path[real_path] = file_id
            while len(self._by_id) > self._max:
                old_id, old_path = self._by_id.popitem(last=False)
                if self._by_path.get(old_path) == old_id:
                    del self._by_path[old_path]
            return file_info(file_id, real_path)

    def get(self, file_id):
        if not isinstance(file_id, str) or not FILE_ID_RE.fullmatch(file_id):
            return None
        with self._lock:
            real_path = self._by_id.get(file_id)
            if real_path is not None:
                self._by_id.move_to_end(file_id)
            return real_path

    def evict(self, file_id):
        with self._lock:
            real_path = self._by_id.pop(file_id, None)
            if real_path is not None and self._by_path.get(real_path) == file_id:
                del self._by_path[real_path]

    def clear(self):
        with self._lock:
            self._by_id.clear()
            self._by_path.clear()

    def __len__(self):
        with self._lock:
            return len(self._by_id)
