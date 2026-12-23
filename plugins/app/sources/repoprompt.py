"""RepoPrompt CE and Minibrain Agent source: reads one app's saved state and returns one graph document.

Both apps keep the same files and speak the same send protocol, so a `Product` is all that tells
them apart. They can hold copies of the same workspaces and sessions under the same UUIDs: every
Minibrain Agent id leaves here with that product's prefix, and RepoPrompt CE ids stay as they are.

Graph collection is read-only and does not call MCP or the network. Graph data
contains no transcripts or host paths. Direct send invokes the bundled CLI only
in response to an explicit user action.

Files read (under ~/Library/Application Support/<RepoPrompt CE or Minibrain Agent>):
  windowSessions.json                        open windows, one workspace each
  Overseer/continuity.sqlite                 oversight links (observer -> target)
  Overseer/link-activity.sqlite              last activity times per link
  DomainRuntime/v1/*/workspace-catalog.json  where each workspace is stored
  <workspace>/workspace.json                 open tabs and archived (stashed) tabs
  <workspace>/AgentSessions/                 session index and per-session files

Shown: open windows and known closed windows. Within each, show agents in saved tabs
if they are linked, pinned or (optionally) active in the last 24 hours. Archived agents
are counted, not drawn.
"""
import json
import math
import os
import re
import sqlite3
import subprocess
import sys
import threading
import time
import urllib.parse
import uuid
from collections import namedtuple
from typing import NamedTuple

from . import brain_version

APP_SUPPORT = os.path.expanduser("~/Library/Application Support/RepoPrompt CE")
APPLE_EPOCH = 978307200  # the app stores dates as seconds since 2001-01-01
EFFORTS = {"minimal", "low", "medium", "high", "xhigh", "max"}
RECENT_SECONDS = 24 * 3600  # "recently used" for agents without links
ACTIVE = {"running", "waitingForUser", "waitingForQuestion", "waitingForApproval"}
WORKSPACE_COLORS = {"red", "orange", "yellow", "lime", "green", "teal", "aqua",
                    "blue", "indigo", "violet", "magenta", "pink", "brown", "grey"}
APP_BINARY = "/RepoPrompt CE.app/Contents/MacOS/RepoPrompt"


class Product(NamedTuple):
    name: str
    host: str             # `host` of its windows and agents in the graph document
    scheme: str           # the only deep links the app accepts
    id_prefix: str        # "" for RepoPrompt CE, whose saved layouts and links predate the second app
    app_support: str
    app_binary: str       # how its executable path ends in the process list
    fallback_clis: tuple  # tried after the running app's own CLI
    cli_env: str


REPOPROMPT_CE = Product(
    "RepoPrompt CE", "repoprompt", "repoprompt-ce", "", APP_SUPPORT, APP_BINARY,
    ("/Applications/RepoPrompt CE.app/Contents/MacOS/repoprompt-mcp",), "AGENTS_MAP_RPCE_CLI")
MINIBRAIN_AGENT = Product(
    "Minibrain Agent", "minibrain-agent", "minibrain-agent", "minibrain-agent:",
    os.path.expanduser("~/Library/Application Support/Minibrain Agent"),
    "/Minibrain Agent.app/Contents/MacOS/MinibrainAgent",
    ("/Applications/Minibrain Agent.app/Contents/MacOS/repoprompt-mcp",
     os.path.expanduser("~/.minibrain/bin/minibrain-agent")), "AGENTS_MAP_MINIBRAIN_AGENT_CLI")


def is_minibrain_agent_id(value):
    return isinstance(value, str) and value.startswith(MINIBRAIN_AGENT.id_prefix)


def strip_product_prefix(value, product):
    """The id as the app itself knows it."""
    prefix = product.id_prefix
    return value[len(prefix):] if prefix and isinstance(value, str) and value.startswith(prefix) else value


def prefix_product_id(value, product):
    """The id as the map knows it; an empty value stays as it is."""
    return product.id_prefix + value if value and not value.startswith(product.id_prefix) else value


SEND_TARGET_KEYS = {
    "window_id", "workspace_id", "tab_id", "session_id", "app_epoch",
    "persistent_binding_generation", "binding_transition_generation",
}


_DIRECT_SEND_SUPPORT = {}


def supports_direct_send(cli_path):
    """Probe once per CLI file version whether it understands --agents-map-send."""
    try:
        st = os.stat(cli_path)
    except (OSError, TypeError, ValueError):
        return False
    key = (os.path.realpath(cli_path), st.st_mtime_ns, st.st_size)
    if key in _DIRECT_SEND_SUPPORT:
        return _DIRECT_SEND_SUPPORT[key]
    supported = False
    try:
        result = subprocess.run([cli_path, "--backend", "app", "--agents-map-send"], input=b"{}",
                                capture_output=True, timeout=3, check=False)
        lines = result.stdout.splitlines()
        if result.returncode == 0 and len(lines) == 1:
            response = json.loads(lines[0].decode("utf-8"))
            if isinstance(response, dict):
                reason = response.get("reason")
                supported = (response.get("version") == 1 and response.get("status") == "error"
                             and isinstance(reason, dict) and reason.get("code") == "invalid_request")
    except (OSError, subprocess.SubprocessError, ValueError):
        supported = False
    _DIRECT_SEND_SUPPORT[key] = supported
    return supported


# One process-list probe shared by app_started() and find_direct_send_cli(). A found app is
# trusted for 15 s while its pid is alive; an absent app is re-probed after 5 s. The age is
# measured on both clocks, so a sleep/wake (monotonic time stands still) still expires it.
AppProcess = namedtuple("AppProcess", "pid started_at command probed_mono probed_wall")
APP_PROCESS_TTL = 15.0
APP_ABSENT_TTL = 5.0
_app_lock = threading.Lock()
_app_process = {}   # product host -> AppProcess


def _probe_app_process(product):
    mono, wall = time.monotonic(), time.time()
    try:
        # comm= is the full executable path (spaces kept) without arguments, so a launch with
        # arguments still ends with the product's app_binary.
        out = subprocess.run(["/bin/ps", "-axww", "-o", "pid=,lstart=,comm="], capture_output=True, text=True,
                             timeout=3, check=False, env=dict(os.environ, LC_ALL="C")).stdout  # C locale: one date format
    except (OSError, subprocess.SubprocessError, UnicodeError):
        out = ""
    for line in out.splitlines():
        parts = line.strip().split(None, 6)   # pid, 5 lstart tokens, executable path (may contain spaces)
        if len(parts) != 7 or not parts[6].rstrip().endswith(product.app_binary):
            continue
        try:
            pid = int(parts[0])
        except ValueError:
            continue
        try:
            started = time.mktime(time.strptime(" ".join(parts[1:6]), "%a %b %d %H:%M:%S %Y"))
        except ValueError:
            started = None
        return AppProcess(pid, started, parts[6].rstrip(), mono, wall)
    return AppProcess(None, None, None, mono, wall)


def _get_app_process(product=REPOPROMPT_CE):
    with _app_lock:
        hit = _app_process.get(product.host)
        if hit is not None:
            age = max(time.monotonic() - hit.probed_mono, abs(time.time() - hit.probed_wall))
            if hit.pid is not None and age < APP_PROCESS_TTL:
                try:
                    os.kill(hit.pid, 0)
                    return hit
                except PermissionError:
                    return hit
                except OSError:
                    pass   # gone: probe again now
            elif hit.pid is None and age < APP_ABSENT_TTL:
                return hit
        hit = _app_process[product.host] = _probe_app_process(product)
        return hit


def _clear_app_process_cache():
    with _app_lock:
        _app_process.clear()


def _belongs_elsewhere(path, product):
    """Whether this CLI, links followed, is part of the other app."""
    apps = [p.app_binary.split("/Contents/")[0] + "/" for p in (REPOPROMPT_CE, MINIBRAIN_AGENT) if p.host != product.host]
    return any(app in os.path.realpath(path) for app in apps)


def _usable_cli(path):
    return (bool(path) and os.path.isfile(path) and os.access(path, os.X_OK)
            and supports_direct_send(path))


def find_direct_send_cli(product=REPOPROMPT_CE):
    """The product's own CLI, never the other product's: each talks only to its own app."""
    def usable(path):
        return bool(path) and not _belongs_elsewhere(path, product) and _usable_cli(path)

    override = os.environ.get(product.cli_env)
    if usable(override):
        return override
    command = _get_app_process(product).command
    running = os.path.join(os.path.dirname(command), "repoprompt-mcp") if command else None
    return next((path for path in (running, *product.fallback_clis) if usable(path)), None)


def _send_uuid(value):
    if not isinstance(value, str):
        return False
    try:
        return str(uuid.UUID(value)) == value.lower()
    except ValueError:
        return False


def _send_target(target):
    return (isinstance(target, dict) and target.keys() == SEND_TARGET_KEYS
            and type(target["window_id"]) is int
            and all(isinstance(target[key], str) for key in SEND_TARGET_KEYS - {"window_id"})
            and re.fullmatch(r"[0-9]+", target["binding_transition_generation"]) is not None)


def _send_ids(payload):
    """The part of a send request, or of its reply, that holds ids of the app."""
    return payload if payload.get("op") == "receipt" else payload.get("target")


def _map_send_ids(fields, change, product):
    return {key: change(value, product) if key in ("session_id", "workspace_id", "app_epoch") else value
            for key, value in fields.items()}


def send_product(payload):
    """The product whose session a send request from the map names; ValueError when its ids name both."""
    ids = _send_ids(payload)
    named = {is_minibrain_agent_id(ids[key]) for key in ("session_id", "workspace_id", "app_epoch")
             if key in ids} if isinstance(ids, dict) else set()
    if len(named) > 1:
        raise ValueError("send target mixes products")
    return MINIBRAIN_AGENT if True in named else REPOPROMPT_CE


def strip_send(payload, product):
    """A send request with the ids the product's CLI knows."""
    if payload.get("op") == "receipt":
        return _map_send_ids(payload, strip_product_prefix, product)
    target = payload.get("target")
    return {**payload, "target": _map_send_ids(target, strip_product_prefix, product)} if isinstance(target, dict) else payload


def prefix_send(result, product):
    """A sanitized reply with the ids the map knows."""
    target = result.get("target")
    return {**result, "target": _map_send_ids(target, prefix_product_id, product)} if target else result


def encode_direct_send(payload):
    if not isinstance(payload, dict) or type(payload.get("version")) is not int or payload["version"] != 1:
        raise ValueError("invalid send version")
    op = payload.get("op")
    keys = {"version", "op"}
    if op == "resolve":
        target = payload.get("target")
        if (not isinstance(target, dict) or target.keys() - {"session_id", "workspace_id", "tab_id"}
                or not _send_uuid(target.get("session_id"))
                or any(not isinstance(v, str) or not v.strip() for v in target.values())):
            raise ValueError("invalid resolve target")
        keys.add("target")
    elif op == "submit":
        text = payload.get("text")
        if not _send_target(payload.get("target")) or not _send_uuid(payload.get("request_id")):
            raise ValueError("invalid submit target or request ID")
        if not isinstance(text, str) or not text.strip() or len(text.encode("utf-8")) > 8192:
            raise ValueError("invalid send text")
        keys.update(("request_id", "target", "text"))
    elif op == "receipt":
        if not all(_send_uuid(payload.get(key)) for key in ("request_id", "app_epoch")):
            raise ValueError("invalid receipt IDs")
        keys.update(("request_id", "app_epoch"))
    else:
        raise ValueError("invalid send operation")
    if payload.keys() != keys:
        raise ValueError("invalid send fields")
    raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    if len(raw) > 16384:
        raise ValueError("send payload too large")
    return raw


def direct_send_error(payload, unavailable=False):
    op = payload["op"]
    code = "app_unavailable" if unavailable or op == "resolve" else (
        "outcome_unknown" if op == "submit" else "receipt_unavailable")
    result = {"version": 1, "status": "error", "reason": {
        "code": code, "acceptance_unknown": not unavailable and op != "resolve",
    }}
    if op != "resolve":
        result.update(request_id=payload["request_id"], accepted=False, persisted=False,
                      dispatched=False, transcript_item_id=None)
    if op != "resolve" or not unavailable:
        result["target"] = None
    return result


def direct_send(payload, *, cli_path=None, timeout=45, product=REPOPROMPT_CE):
    raw = encode_direct_send(payload)
    cli = cli_path or find_direct_send_cli(product)
    if cli is None:
        return direct_send_error(payload, unavailable=True)
    try:
        try:
            result = subprocess.run([cli, "--backend", "app", "--agents-map-send"], input=raw,
                                    capture_output=True, timeout=timeout, check=False)
        except OSError:
            # The CLI could not be started (missing, not executable, or a half-updated binary):
            # the cached app path may be from a moved or updated app. Look once more, then try
            # a different path once.
            if cli_path:
                raise
            _clear_app_process_cache()
            retry = find_direct_send_cli(product)
            if retry is None:
                return direct_send_error(payload, unavailable=True)
            if retry == cli:
                raise
            result = subprocess.run([retry, "--backend", "app", "--agents-map-send"], input=raw,
                                    capture_output=True, timeout=timeout, check=False)
        lines = result.stdout.splitlines()
        if result.returncode != 0 or len(lines) != 1:
            raise ValueError("unexpected CLI output")
        response = json.loads(lines[0].decode("utf-8"))
        if not isinstance(response, dict):
            raise ValueError("unexpected CLI response")
        return response
    except (OSError, subprocess.TimeoutExpired, ValueError):
        print("%s direct-send CLI did not return a response" % product.name, file=sys.stderr)
        return direct_send_error(payload)


def sanitize_direct_send(payload, response):
    """Project the CLI protocol onto the browser boundary, never forwarding free text."""
    if not isinstance(response, dict):
        return direct_send_error(payload)
    status = response.get("status")
    if not isinstance(status, str) or not re.fullmatch(r"[a-z_]{1,40}", status):
        return direct_send_error(payload)
    result = {"version": 1, "status": status}
    if "target" in response:
        target = response["target"]
        result["target"] = target if _send_target(target) and all(
            re.fullmatch(r"[A-Za-z0-9_-]{1,256}", target[key])
            for key in SEND_TARGET_KEYS - {"window_id"}
        ) else None
    if payload["op"] != "resolve":
        result.update(request_id=payload["request_id"], **{
            key: response.get(key) is True for key in ("accepted", "persisted", "dispatched")
        })
        item_id = response.get("transcript_item_id")
        result["transcript_item_id"] = item_id if _send_uuid(item_id) else None
        result.setdefault("target", None)
        if type(response.get("accepted")) is not bool:
            return direct_send_error(payload)
    reason = response.get("reason")
    if isinstance(reason, dict):
        code = reason.get("code")
        result["reason"] = {
            "code": code if isinstance(code, str) and re.fullmatch(r"[a-z_]{1,40}", code) else "error",
        }
        if type(reason.get("acceptance_unknown")) is bool:
            result["reason"]["acceptance_unknown"] = reason["acceptance_unknown"]
    return result


def read_json(path):
    with open(path, "r", encoding="utf-8") as handle:
        return json.load(handle)


_cache_lock = threading.Lock()   # guards _json_cache, _entries_cache and _session_cache
_json_cache = {}     # path -> ((ino, mtime_ns, size), parsed); the small index files are parsed again only when they change
_entries_cache = {}  # path -> ((ino, mtime_ns, size), tuple of the file's dict entries)


def _load_json_info(path, invalidate=True):
    """(parsed, os.stat result) from one stat. A missing file clears the directory caches
    unless the caller expects files to be missing (invalidate=False)."""
    try:
        info = os.stat(path)
        key = (info.st_ino, info.st_mtime_ns, info.st_size)
        with _cache_lock:
            hit = _json_cache.get(path)
        if hit and hit[0] == key:
            return hit[1], info
        data = read_json(path)
    except FileNotFoundError:
        if invalidate:
            _invalidate_dir_caches()   # a listed file is gone: list the directories again next time
        raise
    with _cache_lock:
        _json_cache[path] = (key, data)
    return data, info


def load_json(path):
    """A parsed index or workspace file. Shared between collections: callers only read it."""
    return _load_json_info(path)[0]


def _entries_with_mtime(path, invalidate=True):
    """(tuple of dict entries, st_mtime) of one of the app's JSON files, from a single stat;
    ValueError if it has another shape."""
    data, info = _load_json_info(path, invalidate)
    key = (info.st_ino, info.st_mtime_ns, info.st_size)
    with _cache_lock:
        hit = _entries_cache.get(path)
    if hit and hit[0] == key:
        return hit[1], info.st_mtime
    entries = data.get("entries", []) if isinstance(data, dict) else None
    if not isinstance(entries, list):
        raise ValueError("unexpected shape")
    entries = tuple(entry for entry in entries if isinstance(entry, dict))
    with _cache_lock:
        _entries_cache[path] = (key, entries)
    return entries, info.st_mtime


def entries_of(path):
    """The "entries" list of one of the app's JSON files; ValueError if it has another shape."""
    return list(_entries_with_mtime(path)[0])


def upper(value):
    return value.upper() if isinstance(value, str) else None


def unix_time(apple_seconds):
    if not isinstance(apple_seconds, bool) and isinstance(apple_seconds, (int, float)) and math.isfinite(apple_seconds) and apple_seconds > 0:
        return int(apple_seconds + APPLE_EPOCH)
    return None


_links_cache = {}  # path -> last successful read


def read_links(db_path):
    """Read active oversight links in place, without locks or copies.

    If the app is mid-write, use the last good result (or no links) and try
    again on the next collection."""
    if os.path.exists(db_path):
        uri = "file:" + urllib.parse.quote(db_path) + "?mode=ro&immutable=1"
        query = "select owner_id, anchor_id from continuity_rows where kind='link' and terminal=0"
        for attempt in range(2):
            try:
                con = sqlite3.connect(uri, uri=True, timeout=1)
                try:
                    links = [(upper(o), upper(t)) for o, t in con.execute(query) if o and t and o != t]
                finally:
                    con.close()
            except sqlite3.Error:
                if attempt == 0:
                    time.sleep(0.3)
            else:
                _links_cache[db_path] = links
                return links
    return _links_cache.get(db_path, [])


_link_activity_cache = {}  # path -> (mtime, revision, activity by pair)


def read_link_activity(db_path):
    """Read one snapshot, reusing the last good result if the app is mid-write."""
    try:
        mtime = os.stat(db_path).st_mtime_ns
    except FileNotFoundError:
        return {}
    except OSError:
        return _link_activity_cache.get(db_path, (None, None, {}))[2]

    uri = "file:" + urllib.parse.quote(db_path) + "?mode=ro"
    hit = _link_activity_cache.get(db_path)
    try:
        con = sqlite3.connect(uri, uri=True, timeout=0.05)
        try:
            con.execute("BEGIN")
            if con.execute("PRAGMA user_version").fetchone() != (1,):
                raise ValueError("unexpected link activity schema")
            revision, = con.execute("SELECT revision FROM activity_state WHERE singleton = 1").fetchone()
            if hit and hit[:2] == (mtime, revision):
                return hit[2]
            activity = {}
            for observer, target, *times in con.execute(
                "SELECT observer_session_id, target_session_id, last_wake_at, "
                "last_watch_at, last_attention_at, last_instruction_at FROM link_activity"
            ):
                activity[upper(observer), upper(target)] = {
                    kind: int(at) for kind, at in zip(("wake", "watch", "attn", "msg"), times)
                    if at is not None
                }
        finally:
            con.close()
    except (sqlite3.Error, OSError, TypeError, ValueError, OverflowError):
        return hit[2] if hit else {}

    _link_activity_cache[db_path] = (mtime, revision, activity)
    return activity


DIR_CACHE_TTL = 30.0   # safety net: directory listings are redone at least this often
PENDING_TTL = 30.0     # how long a new child folder without its file is checked on every call
_dir_lock = threading.Lock()
_child_cache = {}       # (parent, leaf) -> (parent sig, mono, wall, {child dir: file}, {new child dir: deadline},
                        #                    sorted files, child names)
_ws_files_cache = {}    # base -> (key, mono, wall, found, names)
_ws_dir_cache = {}      # Workspaces dir -> (sig, ((wid, normpath), ...))


def _dir_sig(path):
    try:
        st = os.stat(path)
    except OSError:
        return None
    return (st.st_ino, st.st_mtime_ns)


def _fresh(mono, wall):
    return max(time.monotonic() - mono, abs(time.time() - wall)) < DIR_CACHE_TTL


def _invalidate_dir_caches():
    with _dir_lock:
        _child_cache.clear()
        _ws_files_cache.clear()


def _child_files(parent, leaf):
    """Sorted paths parent/<child>/leaf that are files (like glob, dot-children skipped).

    Rescans only when parent's (inode, mtime) changes or the safety TTL passes. A child folder
    that appears after the first scan without leaf is checked again on each call for up to
    PENDING_TTL seconds, so a file written just after its folder shows up at once; old empty
    folders are never re-checked between scans."""
    sig = _dir_sig(parent)
    if sig is None:
        return ()
    key = (parent, leaf)
    now = time.monotonic()
    with _dir_lock:
        hit = _child_cache.get(key)
        if hit and hit[0] == sig and _fresh(hit[1], hit[2]):
            found, pending = hit[3], hit[4]
            if not pending:
                return hit[5]
            live = {d: due for d, due in pending.items() if due > now}
            appeared = [d for d in live if os.path.isfile(os.path.join(d, leaf))]
            if appeared:
                found = {**found, **{d: os.path.join(d, leaf) for d in appeared}}
                for d in appeared:
                    del live[d]
            result = tuple(sorted(found.values())) if appeared else hit[5]
            _child_cache[key] = (sig, hit[1], hit[2], found, live, result, hit[6])
            return result
        before = hit[6] if hit else None   # child names at the last scan; None: first scan
        carried = {d: due for d, due in hit[4].items() if due > now} if hit else {}
    mono, wall = now, time.time()
    found, pending, names = {}, {}, set()
    try:
        with os.scandir(parent) as children:
            for child in children:
                if child.name.startswith("."):
                    continue
                try:
                    if not child.is_dir():   # follows symlinks, as glob does
                        continue
                except OSError:
                    continue
                names.add(child.name)
                path = os.path.join(child.path, leaf)
                if os.path.isfile(path):
                    found[child.path] = path
                elif child.path in carried:
                    pending[child.path] = carried[child.path]
                elif before is not None and child.name not in before:
                    pending[child.path] = now + PENDING_TTL
    except OSError:
        return ()
    result = tuple(sorted(found.values()))
    with _dir_lock:
        _child_cache[key] = (sig, mono, wall, found, pending, result, frozenset(names))
    return result


def _foreign_folders(base, other_bases):
    """The other app's data folders, its usual one and `other_bases`, links followed."""
    real = {os.path.realpath(folder) for folder in (REPOPROMPT_CE.app_support, MINIBRAIN_AGENT.app_support, *other_bases)}
    return tuple(sorted(os.path.join(folder, "") for folder in real - {os.path.realpath(base)}))


def _in_other_app(path, base, foreign):
    """Whether a file is really in one of the `foreign` folders, however this app's data leads there."""
    real = os.path.realpath(path)
    return real.startswith(foreign) and not real.startswith(os.path.join(os.path.realpath(base), ""))


def workspace_files(base, other_bases=()):
    """Workspace paths and catalog names, keyed by workspace id. A catalog copied from the other app still names
    files in that app's folder, and a link here can lead to one: those are not this app's."""
    foreign = _foreign_folders(base, other_bases)
    catalogs = _child_files(os.path.join(base, "DomainRuntime", "v1"), "workspace-catalog.json")
    catalog_sigs = []
    for catalog in catalogs:
        try:
            st = os.stat(catalog)
        except OSError:
            continue
        catalog_sigs.append((st.st_mtime, catalog, st.st_ino, st.st_mtime_ns, st.st_size))
    workspaces_dir = os.path.join(base, "Workspaces")
    fallbacks = _child_files(workspaces_dir, "workspace.json")
    key = (tuple(catalog_sigs), _dir_sig(workspaces_dir), fallbacks, foreign)
    with _dir_lock:
        hit = _ws_files_cache.get(base)
        if hit and hit[0] == key and _fresh(hit[1], hit[2]):
            return dict(hit[3]), dict(hit[4])
    mono, wall = time.monotonic(), time.time()
    found, names = {}, {}
    for catalog in [sig[1] for sig in sorted(catalog_sigs)]:  # newest wins
        try:
            entries = entries_of(catalog)
        except (OSError, ValueError):
            continue
        for entry in entries:
            url = entry.get("fileURL")
            wid = upper(entry.get("workspaceID"))
            if wid and isinstance(url, str) and url.startswith("file://"):
                path = urllib.parse.unquote(urllib.parse.urlparse(url).path)
                names[wid] = entry.get("workspaceName") or entry.get("name")
                if _in_other_app(path, base, foreign):
                    continue
                if wid not in found or os.path.isfile(path) or not os.path.isfile(found[wid]):
                    found[wid] = path
    catalog_files = {wid for wid, path in found.items() if os.path.isfile(path)}
    fallback_mtimes = {}
    for path in fallbacks:
        wid = os.path.basename(os.path.dirname(path))[-36:].upper()
        if wid in catalog_files or _in_other_app(path, base, foreign):
            continue
        try:
            mtime = os.path.getmtime(path)
        except OSError:
            continue
        if wid not in fallback_mtimes or mtime > fallback_mtimes[wid]:
            found[wid] = path
            fallback_mtimes[wid] = mtime
    with _dir_lock:
        _ws_files_cache[base] = (key, mono, wall, found, names)
    return dict(found), dict(names)


def _workspace_dirs(workspaces_dir):
    """((wid, normpath), ...) for each folder in Workspaces/, listed again only when it changes."""
    sig = _dir_sig(workspaces_dir)
    if sig is None:
        return ()
    with _dir_lock:
        hit = _ws_dir_cache.get(workspaces_dir)
        if hit and hit[0] == sig:
            return hit[1]
    listing = []
    try:
        with os.scandir(workspaces_dir) as siblings:
            for sibling in siblings:
                try:
                    if sibling.is_dir():
                        listing.append((sibling.name[-36:].upper(), os.path.normpath(sibling.path)))
                except OSError:
                    continue
    except OSError:
        return ()  # catalog paths are still usable
    listing = tuple(listing)
    with _dir_lock:
        _ws_dir_cache[workspaces_dir] = (sig, listing)
    return listing


_norm_dirs = {}   # workspace file path -> its normalized folder


def _norm_dir(path):
    folder = _norm_dirs.get(path)
    if folder is None:
        if len(_norm_dirs) >= 16384:
            _norm_dirs.clear()
        folder = _norm_dirs[path] = os.path.normpath(os.path.dirname(path))
    return folder


def session_dirs(base, ws_files, wids):
    """Session indexes can live beside, rather than inside, their catalog workspace directory."""
    pairs = dict.fromkeys((wid, _norm_dir(path)) for wid, path in ws_files.items())
    for wid, path in _workspace_dirs(os.path.join(base, "Workspaces")):
        if wid in wids:
            pairs[wid, path] = None
    return pairs.keys()


def entry_freshness(entry, index_mtime):
    timestamps = (entry.get(key) for key in ("savedAt", "observedFileModificationDate", "lastActivityAt", "lastIndexedAt"))
    return max((at for at in timestamps if isinstance(at, (int, float)) and not isinstance(at, bool)),
               default=0.0), index_mtime


def split_model(kind, model, effort):
    """Display model and effort. A trailing effort in the model name is the option's
    default; the session's own effort setting wins when both exist."""
    model = (model or "").strip()
    effort = (effort or "").strip().lower() or None
    if ":" in model:
        head, _, tail = model.rpartition(":")
        if head and tail.lower() in EFFORTS:
            model, effort = head, effort or tail.lower()
    if effort and kind == "codexExec" and model.lower().endswith("-" + effort):
        model = model[: -len(effort) - 1]
    return model or "default", effort


def seconds(value):
    return value if isinstance(value, int) and not isinstance(value, bool) and value > 0 else 0


def wake_settings(entry):
    """An overseer's auto-wake settings, as the app's panel shows them:
    all    updates from every lane can wake it ("Auto-wake on overseen lane updates")
    lanes  otherwise, the lanes chosen one by one that can
    limit  "No more often than", in seconds; 0 is "No delay"
    idle   "Wake after being idle for", in seconds; 0 is off"""
    lanes = entry.get("agentSessionLinkAutoWakeTargetSessionIDs")
    return {
        "all": entry.get("autoWakeOnOversightUpdates") is True,
        "lanes": sorted(upper(x) for x in lanes if isinstance(x, str)) if isinstance(lanes, list) else [],
        "limit": seconds(entry.get("routineWakeIntervalSeconds")) if entry.get("routineWakeIntervalEnabled") is True else 0,
        "idle": seconds(entry.get("periodicIdleWakeIntervalSeconds")) if entry.get("periodicIdleWakeEnabled") is True else 0,
    }


def context_usage(session):
    """(used tokens, window tokens) from a saved session; either may be None."""
    used = session.get("codexLastTotalTokens")
    window = session.get("codexContextWindow")
    capacity = session.get("contextWindowCapacity")
    if not window and isinstance(capacity, dict):
        window = capacity.get("tokens")
    used = used if isinstance(used, int) and used > 0 else None
    window = window if isinstance(window, int) and window > 0 else None
    return used, window


def app_started(product=REPOPROMPT_CE):
    """When the running app was launched (unix seconds), or None when it is not running.
    Reads the process list only (cached, see _get_app_process); the app is never contacted."""
    return _get_app_process(product).started_at


_session_cache = {}  # session file path -> ((ino, mtime_ns), size, facts); only changed files are parsed again


def sent_times(session):
    """{sending session id: unix seconds of its latest message to this session}: numbers only, no text or names."""
    sent = {}
    turns = (session.get("transcript") or {}).get("turns") if isinstance(session.get("transcript"), dict) else None
    for turn in turns if isinstance(turns, list) else []:
        row = turn.get("request") if isinstance(turn, dict) else None
        origin = row.get("crossSessionAttribution") if isinstance(row, dict) else None
        source = upper(origin.get("sourceSessionID")) if isinstance(origin, dict) else None
        at = unix_time(row.get("timestamp")) if source else None
        if at and at > sent.get(source, 0):
            sent[source] = at
    return sent


def reply_times(session):
    """Sorted unix seconds of completed assistant replies (up to 100 newest): numbers only, no text or names."""
    turns = (session.get("transcript") or {}).get("turns") if isinstance(session.get("transcript"), dict) else None
    replies = []
    for turn in turns if isinstance(turns, list) else []:
        if not isinstance(turn, dict):
            continue
        spans = turn.get("responseSpans")
        latest = None
        for span in spans if isinstance(spans, list) else []:
            if not isinstance(span, dict):
                continue
            acts = span.get("activities")
            for act in acts if isinstance(acts, list) else []:
                if not isinstance(act, dict) or act.get("role") != "assistant":
                    continue
                if act.get("isStreaming") is True or act.get("isSubstantiveAssistant") is False:
                    continue
                if act.get("quietCheckInWakeID"):
                    continue
                at = unix_time(act.get("timestamp"))
                if at and (latest is None or at > latest):
                    latest = at
        if latest is not None:
            replies.append(int(latest))
    if not replies:
        return ()
    return tuple(sorted(set(replies))[-100:])


def session_facts(path):
    """Usage, run state, message times, reply times, display metadata and save time from one session file."""
    info = os.stat(path)
    key = (info.st_ino, info.st_mtime_ns)
    with _cache_lock:
        hit = _session_cache.get(path)
    if not hit or hit[:2] != (key, info.st_size):
        session = read_json(path)   # large: only the facts are kept
        if not isinstance(session, dict):
            raise ValueError("not an object")
        state = session.get("lastRunState")
        metadata = tuple((value.strip() or None) if isinstance(value, str) else None
                         for value in (session.get(key) for key in ("name", "agentKind", "agentModel", "agentReasoningEffort")))
        facts = context_usage(session) + (state if isinstance(state, str) else None, sent_times(session), reply_times(session)) + metadata
        hit = (key, info.st_size, facts)
        with _cache_lock:
            _session_cache[path] = hit
    return hit[2] + (info.st_mtime,)


_GENERIC_REPO_PARENTS = frozenset(
    "users home projects repos repositories code src dev workspace workspaces desktop documents downloads tmp var opt library volumes".split()
)


def repo_folder(path):
    """Return only a safe parent directory name."""
    if not isinstance(path, str) or not path.strip():
        return None
    parent = os.path.basename(os.path.dirname(path.rstrip("/")))
    username = os.path.basename(os.path.expanduser("~")).casefold()
    if (parent in ("", ".", "..") or "/" in parent or "\\" in parent or len(parent) > 80
            or parent.casefold() == username or parent.casefold() in _GENERIC_REPO_PARENTS):
        return None
    return parent


def minibrain_roots(paths, found=None):
    """Expose marker versions and root basenames, never repository paths. `found`, when given,
    collects each brain's real path for the caller's own use; it never joins the document."""
    entries, seen = [], set()
    for root in paths:
        if not isinstance(root, str) or not os.path.isabs(root) or not os.path.isdir(root):
            continue
        name = os.path.basename(root.rstrip("/"))[:80]
        if name in ("", ".", "..") or "/" in name or "\\" in name:
            continue
        root = os.path.realpath(root)
        if root in seen:
            continue
        seen.add(root)
        is_brain, version = brain_version(root)
        if is_brain:
            entries.append({"name": name, "version": version})
            if found is not None:
                found.append(root)
    return entries


def available(base):
    """Whether the app has saved state to read here."""
    return os.path.isfile(os.path.join(base, "windowSessions.json"))


def _validate_subagents(agents):
    """Keep direct owners only on chains that reach a primary in the same window."""
    valid = {sid: True for sid, agent in agents.items() if agent["subagent_of"] is None}
    for sid, agent in agents.items():
        if sid in valid:
            continue
        path = set()
        current = sid
        while current not in valid and current not in path:
            path.add(current)
            parent = agents[current]["subagent_of"]
            if parent not in agents or agents[parent]["ws"] != agent["ws"]:
                break
            current = parent
        # Memoize broken paths too, so no child gets folded under a promoted orphan.
        ok = valid.get(current, False)
        for child in path:
            valid[child] = ok
            if not ok:
                agents[child]["subagent_of"] = None


def _tag(doc, product):
    """Mark every window and agent of the document with its product, and give its ids the prefix."""
    def tag(value):
        return prefix_product_id(value, product)

    for window in doc["windows"]:
        window.update(id=tag(window["id"]), session=tag(window["session"]), host=product.host)
    for agent in doc["agents"]:
        agent.update({key: tag(agent[key]) for key in ("id", "ws", "lane_of", "subagent_of")}, host=product.host)
        agent["wake"]["lanes"] = [tag(sid) for sid in agent["wake"]["lanes"]]
    for link in doc["links"]:
        link.update(o=tag(link["o"]), t=tag(link["t"]))
    return doc


def collect(base, recent=False, known=(), brain_roots=None, saved_tabs=None, product=REPOPROMPT_CE, other_bases=()):
    """One graph document. Only the fields named here leave the app's files.

    `known` holds window ids as the map knows them; another product's are ignored.

    `brain_roots`, when given, is filled with {real brain path: workspace id} so the server
    can tell which watched-folder brains this source already shows. It is not part of the document.
    `saved_tabs`, when given, receives every saved tab of the windows read, shown or not:
    {"sessions": [{id, ws, tab}], "workspaces": [id], "complete": False when a window's tabs
    were unreadable, "running": [the link scheme] while the app runs}. The server checks deep
    links against it; it is not part of the document."""
    known = {strip_product_prefix(wid, product) for wid in known if wid.startswith(product.id_prefix)}
    warnings = []
    windows, seen, primary_paths = [], {}, {}
    ws_brains = {}  # workspace id -> real paths of its brains
    system_ws = set()  # RepoPrompt's own workspaces (e.g. Default): hidden unless they hold a shown agent
    for entry in load_json(os.path.join(base, "windowSessions.json")).get("windows", []):
        wid = upper(entry.get("workspaceID")) if isinstance(entry, dict) else None
        if not wid:
            continue
        primary_paths.setdefault(wid, []).append(entry.get("primaryRepoPath"))
        if entry.get("isSystemWorkspace") is True:
            system_ws.add(wid)
        if wid in seen:  # two windows on one workspace share its tabs: one box
            seen[wid]["count"] += 1
            continue
        seen[wid] = {"id": wid, "name": str(entry.get("workspaceName") or "Untitled workspace"), "count": 1,
                     "tab": None, "session": None}
        folder = repo_folder(entry.get("primaryRepoPath"))
        if folder is not None:
            seen[wid]["folder"] = folder
        windows.append(seen[wid])

    started = app_started(product)
    links = sorted(set(read_links(os.path.join(base, "Overseer", "continuity.sqlite"))))
    linked = {sid for pair in links for sid in pair}
    recent_after = time.time() - APPLE_EPOCH - RECENT_SECONDS

    ws_files, names = workspace_files(base, other_bases)
    # Read saved tabs for open windows and known closed workspaces.
    open_tab, pinned, stashed = {}, set(), set()
    tab_ws, tabs_complete = {}, True   # session id -> the workspace whose saved tabs hold it
    for wid in [*seen, *sorted(known & ws_files.keys() - seen.keys())]:
        path = ws_files.get(wid)
        if not path:
            tabs_complete = False   # an open window whose saved tabs cannot be found
        try:
            workspace = load_json(path) if path else {}
            if not isinstance(workspace, dict):
                raise ValueError("not an object")
        except (OSError, ValueError):
            tabs_complete = False
            if wid not in seen:
                continue
            workspace = {}
            warnings.append("Tabs unreadable for window '%s'." % seen[wid]["name"])
        if workspace.get("isSystemWorkspace") is True:
            system_ws.add(wid)
        if wid not in seen:
            name = names.get(wid) or workspace.get("name")
            if not isinstance(name, str) or not name.strip():
                continue
            seen[wid] = {"id": wid, "name": name, "count": 0, "closed": True,
                         "tab": None, "session": None}
            windows.append(seen[wid])
        paths = workspace.get("repoPaths")
        if "folder" not in seen[wid] and isinstance(paths, list):
            folder = repo_folder(next((p for p in paths if isinstance(p, str)), None))
            if folder is not None:
                seen[wid]["folder"] = folder
        roots = [*(paths if isinstance(paths, list) else []), *primary_paths.get(wid, [])]
        found = []
        minibrains = minibrain_roots(roots, found)
        if minibrains:
            seen[wid]["minibrain"] = minibrains
            ws_brains[wid] = found
        color = workspace.get("color")
        if isinstance(color, str):
            color = color.strip().lower()
            if color in WORKSPACE_COLORS:
                seen[wid]["color"] = color
        active = seen[wid]["tab"] = upper(workspace.get("activeComposeTabID"))
        for tab in workspace.get("composeTabs") or []:
            sid = upper(tab.get("activeAgentSessionID")) if isinstance(tab, dict) else None
            if sid and isinstance(tab.get("id"), str):
                open_tab[sid] = upper(tab["id"])
                tab_ws[sid] = wid
                if tab.get("isPinned") is True:
                    pinned.add(sid)
                if open_tab[sid] == active:  # the chat the window shows: a link to it just brings the window forward
                    seen[wid]["session"] = sid
        for stash in workspace.get("stashedTabs") or []:
            tab = stash.get("tab") if isinstance(stash, dict) else None
            sid = upper(tab.get("activeAgentSessionID")) if isinstance(tab, dict) else None
            if sid:
                stashed.add(sid)

    received = {}  # session id -> {sender id: unix seconds of its last message to it}
    records = {}  # session id -> (workspace id, index entry, workspace dir)
    record_freshness = {}
    warned_indexes = set()
    foreign = _foreign_folders(base, other_bases)
    for wid, ws_dir in session_dirs(base, ws_files, seen.keys() | ws_files.keys()):
        index_path = os.path.join(ws_dir, "AgentSessions", "AgentSessionIndex.json")
        if _in_other_app(index_path, base, foreign):
            continue
        try:
            entries, index_mtime = _entries_with_mtime(index_path, invalidate=False)   # many have no index
        except FileNotFoundError:
            continue
        except (OSError, ValueError):
            if wid in seen and wid not in warned_indexes:
                warnings.append("Session index unreadable for window '%s'." % seen[wid]["name"])
                warned_indexes.add(wid)
            continue
        for entry in entries:
            sid = upper(entry.get("id"))
            if not sid:
                continue
            owner = upper(entry.get("workspaceID")) or wid
            last = entry.get("lastActivityAt")
            is_recent = recent and isinstance(last, (int, float)) and last >= recent_after
            if sid in linked or (owner in seen and (sid in pinned or is_recent)):
                freshness = entry_freshness(entry, index_mtime)
                if sid not in records or freshness > record_freshness[sid]:
                    records[sid] = (owner, entry, ws_dir)
                    record_freshness[sid] = freshness

    hidden = {"archived": 0, "no_window": 0, "no_tab": 0, "missing": 0}
    agents = {}
    for sid in sorted(set(records) | linked):
        is_linked = sid in linked
        if sid not in records:
            hidden["missing"] += 1
            continue
        wid, entry, ws_dir = records[sid]
        if wid not in seen:
            if is_linked:
                hidden["no_window"] += 1
            continue
        if sid not in open_tab:
            if is_linked:
                hidden["archived" if sid in stashed else "no_tab"] += 1
            continue
        kind = str(entry.get("agentKindRaw") or "unknown")
        model_raw = entry.get("agentModelRaw")
        effort_raw = entry.get("agentReasoningEffortRaw")
        name = entry.get("name")
        used = window = saved = None
        sent = {}
        replies = ()
        state = entry.get("lastRunStateRaw")
        filename = os.path.basename(str(entry.get("filename") or ("AgentSession-%s.json" % sid)))
        path = os.path.join(ws_dir, "AgentSessions", filename)
        try:
            if _in_other_app(path, base, foreign):
                raise OSError("a file of the other app")
            (used, window, file_state, sent, replies, file_name, file_kind, file_model, file_effort, saved) = session_facts(path)
            state = file_state or state
            name = file_name or name
            if file_kind or file_model:
                kind = file_kind or kind
                model_raw = file_model or model_raw
                effort_raw = file_effort  # do not carry over effort from a previous model
            else:
                effort_raw = file_effort or effort_raw
        except (OSError, ValueError):
            warnings.append("Session file unreadable for '%s'." % (entry.get("name") or sid[:8]))
        model, effort = split_model(kind, model_raw, effort_raw)
        agents[sid] = {
            "id": sid,
            "ws": wid,
            "tab": open_tab[sid],
            "name": str(name or "").strip() or "Untitled",
            "cli": kind,
            "model": model,
            "effort": effort,
            "used": used,
            "window": window,
            "state": state if isinstance(state, str) and state else "unknown",
            # The app saves a state about a second after it changes, but a crash leaves the last
            # one behind: a running or waiting state from before this launch is not confirmed.
            "stale": state in ACTIVE and (started is None or saved is None or saved < started),
            "state_at": int(saved) if saved else None,
            # The index often leaves lastActivityAt out (most entries): fall back to when the session
            # file was last saved, which tracks real activity where it exists. A save time can also
            # move without the agent doing anything (rare), so it is a fallback, not the truth.
            "last": unix_time(entry.get("lastActivityAt")) or (int(saved) if saved else None),
            "lane_of": upper(entry.get("createdByOverseerSessionID")),
            "subagent_of": upper(entry.get("ownedSubagentOf")) or None,
            "wake": wake_settings(entry),
            "out_hidden": 0,
            "in_hidden": 0,
            "linked": is_linked,
            "pinned": sid in pinned,
        }
        if replies:
            agents[sid]["replies"] = list(replies)
        if seen[wid].get("closed"):
            agents[sid].update(closed=True, stale=True)
        received[sid] = sent

    activity = read_link_activity(os.path.join(base, "Overseer", "link-activity.sqlite"))
    shown_links, hidden_links = [], 0
    for observer, target in links:
        if (observer in agents and target in agents
                and not agents[observer].get("closed") and not agents[target].get("closed")):
            link = {"o": observer, "t": target, **activity.get((observer, target), {})}
            msg = received.get(target, {}).get(observer)
            if msg is not None:
                link["msg"] = max(msg, link.get("msg", msg))
            shown_links.append(link)
            continue
        hidden_links += 1
        if observer in agents:
            agents[observer]["out_hidden"] += 1
        if target in agents:
            agents[target]["in_hidden"] += 1
    for agent in agents.values():
        if agent["lane_of"] not in agents:
            agent["lane_of"] = None
    _validate_subagents(agents)

    populated_ws = {a["ws"] for a in agents.values()}
    windows = [w for w in windows if w["id"] not in system_ws or w["id"] in populated_ws]
    if brain_roots is not None:
        for window in windows:
            for root in ws_brains.get(window["id"], ()):
                brain_roots.setdefault(root, prefix_product_id(window["id"], product))
    if saved_tabs is not None:
        saved_tabs.update(sessions=[{"id": prefix_product_id(sid, product), "ws": prefix_product_id(tab_ws[sid], product),
                                     "tab": tab} for sid, tab in open_tab.items()],
                          workspaces=[prefix_product_id(wid, product) for wid in sorted(seen)],
                          complete=tabs_complete, running=[product.scheme] if started is not None else [])

    doc = {
        "schema": 2,
        "generated": int(time.time()),
        "windows": windows,
        "agents": sorted(agents.values(), key=lambda a: (a["ws"], a["name"].lower(), a["id"])),
        "links": shown_links,
        "hidden": dict(hidden, links=hidden_links),
        "app_running": started is not None,
        "warnings": warnings[:20],
    }
    return _tag(doc, product) if product.id_prefix else doc
