"""RepoPrompt CE source: reads the app's saved state and returns one graph document.

Graph collection is read-only and does not call MCP or the network. Graph data
contains no transcripts or host paths. Direct send invokes the bundled CLI only
in response to an explicit user action.

Files read (under ~/Library/Application Support/RepoPrompt CE):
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
import glob
import json
import os
import re
import sqlite3
import stat
import subprocess
import sys
import time
import urllib.parse
import uuid

from . import read_version_file

APP_SUPPORT = os.path.expanduser("~/Library/Application Support/RepoPrompt CE")
APPLE_EPOCH = 978307200  # the app stores dates as seconds since 2001-01-01
EFFORTS = {"minimal", "low", "medium", "high", "xhigh", "max"}
RECENT_SECONDS = 24 * 3600  # "recently used" for agents without links
ACTIVE = {"running", "waitingForUser", "waitingForQuestion", "waitingForApproval"}
WORKSPACE_COLORS = {"red", "orange", "yellow", "lime", "green", "teal", "aqua",
                    "blue", "indigo", "violet", "magenta", "pink", "brown", "grey"}
APP_BINARY = "/RepoPrompt CE.app/Contents/MacOS/RepoPrompt"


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


def find_direct_send_cli():
    def executable(path):
        return bool(path) and os.path.isfile(path) and os.access(path, os.X_OK)

    def usable(path):
        return executable(path) and supports_direct_send(path)

    override = os.environ.get("AGENTS_MAP_RPCE_CLI")
    if usable(override):
        return override
    try:
        commands = subprocess.run(["ps", "-eo", "command="], capture_output=True,
                                  text=True, timeout=2, check=False).stdout
    except (OSError, subprocess.SubprocessError, UnicodeError):
        commands = ""
    for command in commands.splitlines():
        command = command.strip()
        if command.endswith(APP_BINARY):
            path = os.path.join(os.path.dirname(command), "repoprompt-mcp")
            if usable(path):
                return path
    fallback = "/Applications/RepoPrompt CE.app/Contents/MacOS/repoprompt-mcp"
    return fallback if usable(fallback) else None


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


def direct_send(payload, *, cli_path=None, timeout=45):
    raw = encode_direct_send(payload)
    cli = cli_path or find_direct_send_cli()
    if cli is None:
        return direct_send_error(payload, unavailable=True)
    try:
        result = subprocess.run([cli, "--backend", "app", "--agents-map-send"], input=raw,
                                capture_output=True, timeout=timeout, check=False)
        lines = result.stdout.splitlines()
        if result.returncode != 0 or len(lines) != 1:
            raise ValueError("unexpected CLI output")
        response = json.loads(lines[0].decode("utf-8"))
        if not isinstance(response, dict):
            raise ValueError("unexpected CLI response")
        return response
    except (OSError, subprocess.TimeoutExpired, ValueError):
        print("RepoPrompt direct-send CLI did not return a response", file=sys.stderr)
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


_json_cache = {}  # path -> (mtime, size, parsed); the small index files are parsed again only when they change


def load_json(path):
    """A parsed index or workspace file. Shared between collections: callers only read it."""
    info = os.stat(path)
    hit = _json_cache.get(path)
    if not hit or hit[:2] != (info.st_mtime, info.st_size):
        hit = _json_cache[path] = (info.st_mtime, info.st_size, read_json(path))
    return hit[2]


def entries_of(path):
    """The "entries" list of one of the app's JSON files; ValueError if it has another shape."""
    data = load_json(path)
    entries = data.get("entries", []) if isinstance(data, dict) else None
    if not isinstance(entries, list):
        raise ValueError("unexpected shape")
    return [entry for entry in entries if isinstance(entry, dict)]


def upper(value):
    return value.upper() if isinstance(value, str) else None


def unix_time(apple_seconds):
    if isinstance(apple_seconds, (int, float)) and apple_seconds > 0:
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


def workspace_files(base):
    """Workspace paths and catalog names, keyed by workspace id."""
    found, names = {}, {}
    catalogs = glob.glob(os.path.join(base, "DomainRuntime", "v1", "*", "workspace-catalog.json"))
    for catalog in sorted(catalogs, key=os.path.getmtime):  # newest wins
        try:
            entries = entries_of(catalog)
        except (OSError, ValueError):
            continue
        for entry in entries:
            url = entry.get("fileURL")
            wid = upper(entry.get("workspaceID"))
            if wid and isinstance(url, str) and url.startswith("file://"):
                path = urllib.parse.unquote(urllib.parse.urlparse(url).path)
                if wid not in found or os.path.isfile(path) or not os.path.isfile(found[wid]):
                    found[wid] = path
                names[wid] = entry.get("workspaceName") or entry.get("name")
    catalog_files = {wid for wid, path in found.items() if os.path.isfile(path)}
    fallback_mtimes = {}
    for path in glob.glob(os.path.join(base, "Workspaces", "*", "workspace.json")):
        wid = os.path.basename(os.path.dirname(path))[-36:].upper()
        if wid in catalog_files:
            continue
        try:
            mtime = os.path.getmtime(path)
        except OSError:
            continue
        if wid not in fallback_mtimes or mtime > fallback_mtimes[wid]:
            found[wid] = path
            fallback_mtimes[wid] = mtime
    return found, names


def session_dirs(base, ws_files, wids):
    """Session indexes can live beside, rather than inside, their catalog workspace directory."""
    pairs = dict.fromkeys((wid, os.path.normpath(os.path.dirname(path))) for wid, path in ws_files.items())
    try:
        with os.scandir(os.path.join(base, "Workspaces")) as siblings:
            for sibling in siblings:
                wid = sibling.name[-36:].upper()
                if wid in wids and sibling.is_dir():
                    pairs[wid, os.path.normpath(sibling.path)] = None
    except OSError:
        pass  # catalog paths are still usable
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


def app_started():
    """When the running app was launched (unix seconds), or None when it is not running.
    Reads the process list only; the app is never contacted."""
    try:
        out = subprocess.run(["/bin/ps", "-axo", "lstart=,comm="], capture_output=True, text=True, timeout=5,
                             env=dict(os.environ, LC_ALL="C")).stdout  # C locale: one date format to parse
    except (OSError, subprocess.SubprocessError):
        return None
    for line in out.splitlines():
        if line.rstrip().endswith(APP_BINARY):
            try:
                return time.mktime(time.strptime(line[:24].strip(), "%a %b %d %H:%M:%S %Y"))
            except ValueError:
                return None
    return None


_session_cache = {}  # session file path -> (mtime, size, facts); only changed files are parsed again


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


def session_facts(path):
    """Usage, run state, message times, display metadata and save time from one session file."""
    info = os.stat(path)
    hit = _session_cache.get(path)
    if not hit or hit[:2] != (info.st_mtime, info.st_size):
        session = read_json(path)   # large: only the facts are kept
        if not isinstance(session, dict):
            raise ValueError("not an object")
        state = session.get("lastRunState")
        metadata = tuple((value.strip() or None) if isinstance(value, str) else None
                         for value in (session.get(key) for key in ("name", "agentKind", "agentModel", "agentReasoningEffort")))
        facts = context_usage(session) + (state if isinstance(state, str) else None, sent_times(session)) + metadata
        hit = (info.st_mtime, info.st_size, facts)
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


def minibrain_roots(paths):
    """Expose marker versions and root basenames, never repository paths."""
    entries, seen = [], set()

    def regular(path):
        try:
            return stat.S_ISREG(os.lstat(path).st_mode)
        except OSError:
            return False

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
        version = read_version_file(os.path.join(root, ".minibrain-version"))
        if version is not None or all(regular(os.path.join(root, file))
                                      for file in ("AGENTS.md", "MEMORY.md", "MAP.md")):
            entries.append({"name": name, "version": version})
    return entries


def collect(base, recent=False, known=()):
    """One graph document. Only the fields named here leave the app's files."""
    warnings = []
    windows, seen, primary_paths = [], {}, {}
    for entry in load_json(os.path.join(base, "windowSessions.json")).get("windows", []):
        wid = upper(entry.get("workspaceID")) if isinstance(entry, dict) else None
        if not wid:
            continue
        primary_paths.setdefault(wid, []).append(entry.get("primaryRepoPath"))
        if wid in seen:  # two windows on one workspace share its tabs: one box
            seen[wid]["count"] += 1
            continue
        seen[wid] = {"id": wid, "name": str(entry.get("workspaceName") or "Untitled workspace"), "count": 1,
                     "tab": None, "session": None}
        folder = repo_folder(entry.get("primaryRepoPath"))
        if folder is not None:
            seen[wid]["folder"] = folder
        windows.append(seen[wid])

    started = app_started()
    links = sorted(set(read_links(os.path.join(base, "Overseer", "continuity.sqlite"))))
    linked = {sid for pair in links for sid in pair}
    recent_after = time.time() - APPLE_EPOCH - RECENT_SECONDS

    ws_files, names = workspace_files(base)
    # Read saved tabs for open windows and known closed workspaces.
    open_tab, pinned, stashed = {}, set(), set()
    for wid in [*seen, *sorted(set(known) & ws_files.keys() - seen.keys())]:
        path = ws_files.get(wid)
        try:
            workspace = load_json(path) if path else {}
            if not isinstance(workspace, dict):
                raise ValueError("not an object")
        except (OSError, ValueError):
            if wid not in seen:
                continue
            workspace = {}
            warnings.append("Tabs unreadable for window '%s'." % seen[wid]["name"])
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
        minibrains = minibrain_roots(roots)
        if minibrains:
            seen[wid]["minibrain"] = minibrains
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
    for wid, ws_dir in session_dirs(base, ws_files, seen.keys() | ws_files.keys()):
        index_path = os.path.join(ws_dir, "AgentSessions", "AgentSessionIndex.json")
        try:
            index_mtime = os.path.getmtime(index_path)
            entries = entries_of(index_path)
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
        state = entry.get("lastRunStateRaw")
        filename = os.path.basename(str(entry.get("filename") or ("AgentSession-%s.json" % sid)))
        try:
            (used, window, file_state, sent, file_name, file_kind, file_model, file_effort, saved) = session_facts(
                os.path.join(ws_dir, "AgentSessions", filename))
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
            "wake": wake_settings(entry),
            "out_hidden": 0,
            "in_hidden": 0,
            "linked": is_linked,
            "pinned": sid in pinned,
        }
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

    return {
        "schema": 2,
        "generated": int(time.time()),
        "windows": windows,
        "agents": sorted(agents.values(), key=lambda a: (a["ws"], a["name"].lower(), a["id"])),
        "links": shown_links,
        "hidden": dict(hidden, links=hidden_links),
        "app_running": started is not None,
        "warnings": warnings[:20],
    }
