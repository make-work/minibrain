"""T3 Code source: reads projects and threads from the local T3 Code app and sends messages to them.

Written against T3 Code v0.1.17 on macOS (orchestration protocol 2). Everything goes over
loopback HTTP to the running app, or through its own `t3` command:
  <data>/userdata/server-runtime.json   where the running app listens
  <data>/bin/t3                         issues and revokes sign-ins
  GET  /.well-known/t3/environment      is it alive (no token)
  GET  /api/orchestration/shell         projects and threads (read token)
  POST /oauth/mcp/*                     sign-in for sending
  POST /mcp                             the handshake, t3_thread_send, t3_thread_read and t3_pending_request (send token)

The shell reply also holds message text, folder paths and request ids. Only the fields named in
_project_facts and _thread_facts are copied out of it; project folders and request ids stay in Python.
The shell does not say who wrote to a thread. That comes from t3_thread_read, in the background and only for threads
that received something since the last look, with every text cut to one character. Only who wrote, to whom and when is
kept, in t3code-links.json in the state folder.
A thread in which the user waits for replies is read in the background as well, each time a turn in it ends. When and
to what the agent replied is kept, in memory only (see threads.outline). The words are read when a page shows them; the
last few conversations stay in memory for some minutes, as such a page asks again and again.
A question's text is read only when the user opens it, and goes to that page alone: it is never kept or logged.
Tokens live in one private file in the state folder. They are never logged, never passed as
command arguments and never sent to the page. Requests use no proxy and follow no redirect, so
a token can only reach a loopback address. When T3 Code did not confirm that access was removed,
a second private file keeps the time until which it may work, and nothing else.
"""
import base64
import datetime
import hashlib
import hmac
import http.client
import json
import math
import os
import re
import secrets
import socket
import sqlite3
import stat
import subprocess
import threading
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
import uuid
from collections import Counter, OrderedDict, namedtuple
from contextlib import closing
from functools import lru_cache

import tasks
from threads import BRIDGE_MARK, NEW_CHAT, NEW_THREAD, NOTICE_MARK, bare, display_tag, file_names, finder, head_line, outline, own, parse_tag, split_files, strip_words, tag_message

from .repoprompt import SEND_TARGET_KEYS, _safe_live_id, minibrain_roots, repo_folder
from .state_io import replace_json

HOST = "t3code"
FILE_NAME = "t3code.json"
OLD_ACCESS_NAME = "t3code-old-access.json"
TALKS_NAME = "t3code-links.json"
USER_PREFIX = "[Agents Map: sent by the user]\n"
_SKILL = re.compile(r"[a-zA-Z0-9:_-]*[a-zA-Z]")
AGENT_PREFIX = "t3code:"
WINDOW_PREFIX = "t3code:p:"
LINK_PREFIX = "t3code://threads/"
THREAD_LINK = re.compile(r"t3code://threads/[^/?#\s]+/[^/?#\s]+")   # an environment id and a thread id, nothing else
PROTOCOL = 2
MCP_VERSION = "2025-06-18"
READ_SCOPE = "orchestration:read"
REQUIRED_SCOPES = frozenset({READ_SCOPE, "orchestration:operate", "settings:write", "source-control:write"})
SCOPE_ORDER = (READ_SCOPE, "orchestration:operate", "settings:write", "source-control:write")
LEVEL = "full-access"

ALIVE_TTL = 15.0        # a found server is trusted this long, while its pid lives and its file is unchanged
ABSENT_TTL = 5.0        # a server that did not answer is asked again after this
ALIVE_TIMEOUT = 2.0
READ_TIMEOUT = 4.0
SEND_TIMEOUT = 30.0
SIGNIN_TIMEOUT = 10.0
CLI_TIMEOUT = 20.0
SLOW_PAUSE = 5.0        # after a read timed out, show the last cards this long before asking again
PENDING_SECONDS = 600.0
RENEW_WINDOW = 7 * 24 * 3600
RENEW_BACKOFF = 600.0
UNCERTAIN_PAUSE = 900.0   # a send without a known outcome holds up the renewal of its sign-in this long
MAINTAIN_SECONDS = 60.0
TALK_READS = 8          # reads of who wrote to a thread in one go, one at a time
TALK_SECONDS = 2.0      # none starts later than this into the go
TALK_PAUSE = 4.0        # the least time between two goes; slow reads make it longer
TALK_RETRY = 60.0       # after T3 Code did not answer one, or a thread could not be read
TALK_RETRY_MAX = 3600.0 # a thread that keeps failing waits twice as long each time, up to this
REPLY_PAGES = 5         # at most this many pages of one conversation in a background go
CARD_PAGES = 10         # the same for a page that shows them
CARD_SECONDS = 120.0    # its words stay in memory this long after a page last asked, and up to MAINTAIN_SECONDS more
CARDS_KEPT = 3          # conversations
DEFAULT_LIFETIME = 30 * 24 * 3600   # T3 Code's own, when a reply does not say
MAX_UNIX = 253402300799             # 9999-12-31T23:59:59Z
MAX_SHELL = 64 << 20
MAX_REPLY = 1 << 20
MAX_CHAT_REPLY = 32 << 20
MAX_CHAT_TEXT = 64000   # characters of one message; the tool cuts at 500 unless asked
MAX_FILE = 64 << 10
MAX_TALKS_FILE = 4 << 20
MAX_TEXT = 8192
MAX_REQUEST_ID = 4096
MAX_LEDGER = 2000
MAX_QUESTIONS = 12
MAX_OPTIONS = 32
MAX_ANSWER = 2048              # characters of one written answer
MAX_QUESTION_TEXT = 64 << 10   # characters of everything shown for one request

APPROVALS = frozenset({"command", "file-read", "file-change", "permission", "mcp-elicitation"})
WORKING = frozenset({"preparing", "starting", "running", "waiting"})
TERMINAL_RUN_STATUSES = frozenset({"completed", "failed", "cancelled", "interrupted", "rolled_back"})
_ACTIVITY_RUNNING = frozenset({"running", "waiting", "pending"})
_ACTIVITY_SKIP = frozenset({"user_message", "checkpoint", "system_notice", "notification"})
_FILE_VERBS = {"create": "Creating", "edit": "Editing", "delete": "Deleting", "move": "Moving"}
EFFORT_OPTIONS = ("effort", "reasoningEffort", "thought_level")
STATUS_STATES = {"queued": "queued", "failed": "failed", "interrupted": "stopped", "cancelled": "stopped",
                 "completed": "completed", "idle": "idle", "rolled_back": "idle"}
# Agents that take a message into a running turn and carry on with it. Cursor would cancel its tools for one. An instance
# is named after its agent: "codex", or "codex_work".
STEERABLE = frozenset({"claudeAgent", "codex", "opencode", "pi", "muse"})
DELIVERIES = frozenset({"started", "queued", "steered", "restarted"})
REFUSALS = {   # tool refusals that say the message was not taken
    "thread_not_found": "closed_or_missing",
    "thread_not_sendable": "not_sendable",
    "runtime_mode_escalation_denied": "access_level_denied",
    "interaction_mode_escalation_denied": "access_level_denied",
    "capability_denied": "capability_denied",
    "invalid_request": "invalid_request",
}
SEND_STATUSES = frozenset({"ready", "blocked", "sent", "queued", "error"})
SEND_CODES = frozenset(REFUSALS.values()) | {
    "needs_approval", "epoch_mismatch", "unauthorized", "app_unavailable", "outcome_unknown",
    "receipt_unavailable", "not_connected", "in_progress", "request_id_reused", "thread_stopped",
}
LAUNCH_REFUSALS = {**REFUSALS, "project_not_found": "project_not_found"}
LAUNCH_CODES = frozenset(LAUNCH_REFUSALS.values()) | {
    "not_connected", "unauthorized", "capability_denied", "app_unavailable", "epoch_mismatch",
    "env_mismatch", "unsupported", "in_progress", "request_id_reused",
    "outcome_unknown",
}

CHAT_ERRORS = frozenset({"not_connected", "unauthorized", "capability_denied", "app_unavailable", "closed_or_missing", "env_mismatch"})
STOP_STATUSES = frozenset({"stopped", "not_running", "turn_changed", "unsupported", "in_progress", "error"})
STOP_REASONS = (frozenset(REFUSALS.values()) | TERMINAL_RUN_STATUSES | {
    "interrupt_requested", "no_active_run", "not_running", "turn_changed", "unsupported", "in_progress",
    "outcome_unknown", "not_connected", "unauthorized", "app_unavailable", "env_mismatch",
    "request_id_reused", "run_not_found", "thread_not_interruptible", "unavailable",
})
PROMOTE_STATUSES = frozenset({"promoted", "not_queued", "not_running", "turn_changed", "unsupported", "in_progress", "error"})
PROMOTE_REASONS = (frozenset(REFUSALS.values()) | {
    "promoted", "not_queued", "not_running", "turn_changed", "cannot_promote", "unsupported",
    "needs_approval", "in_progress", "outcome_unknown", "not_connected", "unauthorized",
    "app_unavailable", "env_mismatch", "request_id_reused", "unavailable",
})
QUESTION_ERRORS = frozenset({"gone", "changed", "invalid", "unsupported", "unavailable", "busy", "uncertain"})
QUESTION_FIELDS = frozenset({"id", "header", "question", "options", "multiSelect", "minSelections",
                             "allowCustomAnswer", "initialAnswer", "required"})
OPTION_FIELDS = frozenset({"label", "description", "value", "preview"})

RECONNECT_WARNING = "T3 Code needs to be connected again; its cards may be out of date."
UNREADABLE_WARNING = "T3 Code could not be read just now; its cards may be out of date."

Server = namedtuple("Server", "pid origin env_id protocol_ok")
Reply = namedtuple("Reply", "status headers body")
Ask = namedtuple("Ask", "kind blocking")   # a pending request, without its id
Question = namedtuple("Question", "thread project request created")   # one the map can answer; stays in Python


class Unreachable(Exception):
    """No complete HTTP reply. kind: "refused" (nothing was sent), "timeout" or "dropped"."""
    def __init__(self, kind):
        super().__init__(kind)
        self.kind = kind


class SignInError(Exception):
    """A sign-in step that did not work; the code is a fixed word that is safe to show."""
    def __init__(self, code):
        super().__init__(code)
        self.code = code


class _NotSent(Exception):
    """The message certainly did not reach T3 Code."""
    def __init__(self, code):
        super().__init__(code)
        self.code = code


# ---------------------------------------------------------------- loopback HTTP

class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None   # the 3xx reply itself is the answer


_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirectHandler())
_ORIGIN = re.compile(r"http://(?:127\.0\.0\.1|localhost|\[::1\]):([0-9]{1,5})")


def is_loopback_origin(value):
    """Exactly http://<loopback host>:<port>: no user info, path or other host."""
    match = _ORIGIN.fullmatch(value) if isinstance(value, str) else None
    return match is not None and 1 <= int(match.group(1)) <= 65535


def _read_body(response, deadline, limit, until):
    raw = bytearray()
    while True:
        chunk = response.read1(65536)
        if not chunk:
            break
        raw += chunk
        if len(raw) > limit:
            raise Unreachable("dropped")
        if until is not None and until(bytes(raw)):
            return bytes(raw)
        if time.monotonic() > deadline:
            raise Unreachable("timeout")
    declared = response.headers.get("Content-Length")
    if declared is not None and declared.isdigit() and len(raw) < int(declared):
        raise Unreachable("dropped")
    return bytes(raw)


def _request(origin, path, *, data=None, headers=None, timeout=SIGNIN_TIMEOUT, limit=MAX_REPLY, until=None):
    """One request to a checked loopback origin. A non-2xx reply comes back without its body."""
    if not is_loopback_origin(origin):
        raise Unreachable("refused")
    request = urllib.request.Request(origin + path, data=data, headers=headers or {},
                                     method="GET" if data is None else "POST")
    deadline = time.monotonic() + timeout
    try:
        with _OPENER.open(request, timeout=timeout) as response:
            streamed = until if _is_stream(response.headers) else None
            return Reply(response.status, response.headers, _read_body(response, deadline, limit, streamed))
    except urllib.error.HTTPError as error:
        with error:
            return Reply(error.code, error.headers, b"")
    except (OSError, http.client.HTTPException, ValueError) as error:
        cause = getattr(error, "reason", None)
        for item in (error, cause):
            if isinstance(item, ConnectionRefusedError):
                raise Unreachable("refused") from None
            if isinstance(item, socket.timeout):
                raise Unreachable("timeout") from None
        raise Unreachable("dropped") from None


def _is_stream(headers):
    return (headers.get("Content-Type") or "").split(";")[0].strip().lower() == "text/event-stream"


def _parse(raw):
    try:
        return json.loads(raw.decode("utf-8") if isinstance(raw, bytes) else raw)
    except (ValueError, RecursionError):
        return None


def _ok_json(reply):
    """The JSON object of a 2xx reply, or None."""
    doc = _parse(reply.body) if 200 <= reply.status < 300 else None
    return doc if isinstance(doc, dict) else None


def _post_json(origin, path, doc):
    return _request(origin, path, data=json.dumps(doc).encode("utf-8"),
                    headers={"Content-Type": "application/json", "Accept": "application/json"})


def _post_form(origin, path, fields):
    return _request(origin, path, data=urllib.parse.urlencode(fields).encode("ascii"),
                    headers={"Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json"})


# ---------------------------------------------------------------- small values

def _read_file(path, limit=MAX_FILE):
    """(bytes, identity) of a small regular file; links are not followed."""
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    with os.fdopen(fd, "rb") as handle:
        info = os.fstat(handle.fileno())
        if not stat.S_ISREG(info.st_mode):
            raise ValueError("not a regular file")
        raw = handle.read(limit + 1)
    if len(raw) > limit:
        raise ValueError("too large")
    return raw, (info.st_ino, info.st_mtime_ns, info.st_size)


def _pid_alive(pid):
    try:
        os.kill(pid, 0)
    except PermissionError:
        return True
    except (OSError, OverflowError):
        return False
    return True


def _raw_id(value):
    """T3 Code ids are not always UUIDs: any short printable text, with ":", "/", "%" and spaces."""
    return isinstance(value, str) and 1 <= len(value) <= 256 and value.isprintable()


def _request_id(value):
    """The id of a pending request. Some agents make long ones; unlike _raw_id it never enters a target or an address."""
    return isinstance(value, str) and 1 <= len(value) <= MAX_REQUEST_ID and value.isprintable()


def _secret(value):
    """A token or code that can go in a header or a form unchanged."""
    return isinstance(value, str) and re.fullmatch(r"[\x21-\x7e]{1,8192}", value) is not None


def _argument(value):
    return _secret(value) and len(value) <= 256 and not value.startswith("-")


def _uuid(value):
    if not isinstance(value, str):
        return False
    try:
        return str(uuid.UUID(value)) == value.lower()
    except ValueError:
        return False


def _scopes(value):
    if isinstance(value, str):
        return set(value.split())
    return {item for item in value if isinstance(item, str)} if isinstance(value, list) else set()


_ISO = re.compile(r"(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.\d+)?(Z|[+-]\d\d:\d\d)", re.ASCII)


def _unix(value):
    """Unix seconds from an ISO time with a zone, or None."""
    match = _ISO.fullmatch(value) if isinstance(value, str) else None
    if not match:
        return None
    try:
        at = datetime.datetime.fromisoformat(match.group(1) + match.group(2).replace("Z", "+00:00")).timestamp()
    except (ValueError, OverflowError):
        return None
    return int(at) if at > 0 else None


def _iso(seconds):
    # A time such as 9999-12-31T23:30:00-02:00 is past the last one that can be written in UTC.
    return datetime.datetime.fromtimestamp(min(int(seconds), MAX_UNIX), datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _latest(*times):
    """The latest of these ISO times that is still to come, or None."""
    until = max(_unix(value) or 0 for value in times)
    return _iso(until) if until > time.time() else None


@lru_cache(maxsize=4096)
def _shown(value, limit):
    """Display text on one line, without control characters or host paths."""
    plain = "".join(ch if ch.isprintable() else " " for ch in value)
    return tasks._clean_text(tasks._redact_host_paths(tasks._redact_chat_paths(plain)), limit)


def _text(value, limit, default):
    return (_shown(value, limit) if isinstance(value, str) else "") or default


# ---------------------------------------------------------------- the shell reply

def _ask(value):
    if value is None:
        return None
    if not isinstance(value, dict):
        return Ask(None, True)   # something is asked: never treat it as idle
    kind = value.get("kind")
    return Ask(kind if isinstance(kind, str) else None, value.get("blocking") is not False)


def _stronger(ask, other):
    """The request that holds up more: a blocking one, else any."""
    return other if ask is None or (other and other.blocking and not ask.blocking) else ask


def _question(item):
    """The Question a thread waits on, or None unless the map may answer it: an ordinary
    blocking one that is not reserved for T3 Code's own page."""
    request = item.get("pendingRuntimeRequest")
    if (not isinstance(request, dict) or request.get("kind") != "user_input" or request.get("blocking") is not True
            or request.get("userOnly", False) is not False
            or not _request_id(request.get("id")) or not _raw_id(item.get("id"))):
        return None
    created = request.get("createdAt")
    return Question(item["id"], item.get("projectId") or None, request["id"], created if isinstance(created, str) else None)


def _project_facts(raw):
    """[{id, title, root}]: root stays in Python."""
    found = OrderedDict()
    for item in raw:
        if isinstance(item, dict) and _raw_id(item.get("id")):
            root = item.get("workspaceRoot")
            found.setdefault(item["id"], {"id": item["id"], "title": _text(item.get("title"), 120, "Untitled project"),
                                          "root": root if isinstance(root, str) else None})
    return list(found.values())


def _background(item):
    """How many subagents T3 Code says are at work for this thread."""
    count = item.get("runningSubagentCount")
    return count if type(count) is int and count > 0 else 0


def stop_state(item):
    """The shell's answer for followers and peer lookups. A stopped thread can have no new stop to report.
    Use the raw helper count here, before the map subtracts helpers that have cards of their own."""
    status, active, latest = item.get("status"), item.get("activeRunId"), item.get("latestRunId")
    run = latest if _raw_id(latest) else None
    completed = _unix(item.get("latestRunCompletedAt"))
    request = item.get("pendingRuntimeRequest")
    tasks = item.get("pendingBackgroundTasks")
    pending = [t for t in tasks if isinstance(t, dict)] if isinstance(tasks, list) else []
    recovery = item.get("limitRecovery")
    activity = item.get("activityRunStatus")
    if isinstance(request, dict) and request.get("blocking") is not False:
        approval = request.get("kind") != "user_input"
        reason = "waiting for the user's approval" if approval else "waiting for the user's answer"
        if _request_id(request.get("id")):
            return dict(state="waiting", since=None, key=[run, request["id"]], reason=reason)
    elif any(t.get("needsUserAction") is True for t in pending):
        return dict(state="waiting", since=None, key=[run, None], reason="waiting for the user's answer")
    elif (active or (isinstance(activity, str) and activity in WORKING) or status == "queued" or _background(item)
          or (status == "failed" and isinstance(recovery, dict) and recovery.get("autoResume") is True)
          or any(t.get("kind") not in ("command", "monitor") or t.get("awaited") is True for t in pending)):
        since = _unix(item.get("activityRunStartedAt")) or _unix(item.get("latestRunStartedAt"))
        return dict(state="working", since=since, key=[active if _raw_id(active) else run, None], reason=None)
    elif status in ("rolled_back", "idle") or item.get("latestRunQuiet") is True or (
            status == "cancelled" and not item.get("latestRunStartedAt")):
        return dict(state="stopped", since=completed, key=[run, None], reason=None)
    elif run and status in ("completed", "failed", "interrupted", "cancelled"):
        reason = {"completed": "finished", "cancelled": "interrupted"}.get(status, status)
        return dict(state="stopped", since=completed, key=[run, None], reason=reason)
    return dict(state="unknown", since=None, key=None, reason=None)


def _halted(item):
    """Whether this entry says that its thread was stopped, and names no run of its own."""
    status, activity = item.get("status"), item.get("activityRunStatus")
    return (isinstance(status, str) and STATUS_STATES.get(status) == "stopped"
            and not (isinstance(activity, str) and activity in WORKING))


def _facts(item, ask, lineage):
    model = item.get("modelSelection") if isinstance(item.get("modelSelection"), dict) else {}
    opens = item.get("opens") if isinstance(item.get("opens"), dict) else {}
    opened = opens.get("openedAt")
    parent, root = (value if isinstance(value, str) else None
                    for value in (lineage.get("parentThreadId"), lineage.get("rootThreadId")))
    return {
        "id": item["id"], "project": item["projectId"], "title": _text(item.get("title"), 200, "Untitled"),
        "instance": model.get("instanceId"),
        "cli": _cli_kind(model.get("instanceId")), "model": _text(model.get("model"), 120, "default"), "effort": _effort(model),
        "mode": _text(item.get("runtimeMode"), 40, None),
        "status": item["status"] if isinstance(item.get("status"), str) else None,
        "activity": item["activityRunStatus"] if isinstance(item.get("activityRunStatus"), str) else None,
        "ask": ask, "questions": [], "updated": _unix(item.get("updatedAt")),
        "observation": stop_state(item), "archived": bool(item.get("archivedAt")),
        "opened": int(opened / 1000) if type(opened) in (int, float) and math.isfinite(opened) and opened > 0 else None,
        "subagents": _background(item),
        "plan": item.get("hasActionableProposedPlan") is True, "held": item.get("handoffBlocked") is True,
        "parent": parent, "root": root,
        "heard": _heard(item),
        # Changes when a turn starts or ends: the run at work, and when the newest one ended.
        "run": tuple(value if isinstance(value, str) else None for value in map(item.get, ("activeRunId", "latestRunCompletedAt"))),
        "subagent_of": None, "away": False,   # the shown thread a subagent goes under, and whether that is in another project
    }


def _heard(item):
    """What changes when a thread receives a message, or when one that waited in its queue joins the conversation.
    None while nobody has written to it."""
    times = [value[:40] if isinstance(value, str) else None for value in
             map(item.get, ("latestUserMessageAt", "latestRunStartedAt", "activityRunStartedAt"))]
    return times if times[0] else None


def _active(facts):
    """Whether a subagent is at work, by its activity or its status."""
    return facts["activity"] in WORKING or facts["status"] == "running"


def _place_subagents(shown, subagents):
    """Add to `shown` each subagent that leads to a thread in it, under its parent, else its root thread.
    One is added only after the thread it goes under, so no chain can loop. The order of `subagents` does not matter."""
    roots = frozenset(shown)
    waiting = OrderedDict((tid, facts) for tid, facts in subagents.items() if tid not in roots)

    def above(tid):
        """The waiting threads over this one. It is among them itself only when it is part of a loop."""
        path = OrderedDict()
        over = waiting[tid]["parent"]
        while over in waiting and over not in path:
            path[over] = True
            over = waiting[over]["parent"]
        return path

    while waiting:
        ready = [tid for tid, facts in waiting.items() if facts["parent"] in shown]
        if not ready:   # the root thread stands in for a parent without a card: first for the topmost of each chain
            rooted = {tid for tid, facts in waiting.items() if facts["root"] in roots}
            if not rooted:
                return
            ready = [tid for tid in waiting if tid in rooted and not (rooted - {tid}).intersection(above(tid))]
        if not ready:   # only loops are left on top: open one, at a thread in the project of its root if there is one
            ready = [min((tid for tid in rooted if tid in above(tid)),
                         key=lambda tid: (shown[waiting[tid]["root"]]["project"] != waiting[tid]["project"], tid))]
        for tid in ready:
            facts = waiting.pop(tid)
            owners = [facts["parent"]] if facts["parent"] in shown else []
            if facts["root"] in roots:
                owners.append(facts["root"])
            near = [owner for owner in owners if shown[owner]["project"] == facts["project"]]
            facts.update(subagent_of=(near or owners)[0], away=not near)
            shown[tid] = facts


def _thread_facts(raw):
    """{thread id: facts} for the threads that get a card. A request waiting in a thread without one
    (side chat, workflow step, subagent of no shown thread) is shown on its root thread."""
    shown, subagents, asks, halted, own, asked, questions = OrderedDict(), OrderedDict(), {}, {}, [], [], []
    stopped_by_user = set()
    listed = Counter(item["id"] for item in raw if isinstance(item, dict) and isinstance(item.get("id"), str))

    def fold(root, ask, question):
        if ask and isinstance(root, str):
            asked.append((root, ask))
            questions.append((root, question))

    for item in raw:
        if not isinstance(item, dict) or item.get("deletedAt"):
            continue
        lineage = item.get("lineage") if isinstance(item.get("lineage"), dict) else {}
        ask = _ask(item.get("pendingRuntimeRequest"))
        if isinstance(item.get("id"), str):   # an id can be listed twice: no entry clears what another one asks, or its stop
            asks[item["id"]] = _stronger(asks.get(item["id"]), ask)
            if item.get("status") == "interrupted" or item.get("latestRunStopRequested") is True:
                stopped_by_user.add(item["id"])
            if _halted(item):
                halted[item["id"]] = min(_background(item), halted.get(item["id"], math.inf))
        hidden = lineage.get("sideChat") is True or lineage.get("workflowStep") is True
        subagent = lineage.get("relationshipToParent") == "subagent"
        if hidden or not _raw_id(item.get("id")) or not _raw_id(item.get("projectId")):
            if hidden or subagent:
                fold(lineage.get("rootThreadId"), ask, _question(item))
            continue
        facts = _facts(item, ask, lineage)
        if subagent and not _raw_id(item.get("latestRunId")):
            facts["observation"]["followable"] = False
        if not subagent:
            shown[item["id"]] = facts
            questions.append((item["id"], _question(item)))
        elif ask or _active(facts) or not item.get("archivedAt"):
            subagents[item["id"]] = facts
            own.append((item["id"], facts["root"], ask, _question(item)))
    _place_subagents(shown, subagents)
    for tid, root, ask, question in own:
        if tid in shown:
            questions.append((tid, question))
        else:
            fold(root, ask, question)
    for tid, card in shown.items():
        card["ask"] = asks[tid]
        card["notice_held"] = tid in stopped_by_user   # cancelled alone can be a T3 Code restart
        if tid in halted:
            card.update(status="interrupted", activity=None, subagents=halted[tid])
    for root, ask in asked:
        if root in shown:
            shown[root]["ask"] = _stronger(shown[root]["ask"], ask)
    for root, question in questions:   # only where the thread and its project leave no doubt
        card = shown.get(root)
        if (card and question and listed[root] == listed[question.thread] == 1
                and question.project in (None, card["project"])):
            card["questions"].append(question)
    # A subagent with a card shows its own work: only the others count as work in the background.
    at_work = Counter(owner for facts in shown.values() if facts["subagent_of"] and _active(facts)
                      for owner in {facts["parent"], facts["root"]})
    for tid, card in shown.items():
        card["subagents"] = max(0, card["subagents"] - at_work[tid])
        card["questions"].sort(key=lambda q: (_unix(q.created) or 0, q.thread))
    return shown


def _talk_links(threads, talks):
    """One line for every two shown threads of which one wrote to the other, from the one that wrote last, at `msg`.
    A subagent has none to the threads above it."""
    def above(tid):
        found = set()
        while threads[tid]["subagent_of"]:   # never a loop: see _place_subagents
            facts = threads[tid]
            found.update((facts["subagent_of"], facts["parent"], facts["root"]))
            tid = facts["subagent_of"]
        return found

    latest = {}
    for tid, talk in talks.items():
        for sender, at in talk["from"].items():
            if (tid in threads and sender in threads and sender != tid
                    and sender not in above(tid) and tid not in above(sender)):
                pair = tuple(sorted((sender, tid)))
                latest[pair] = max(latest.get(pair, (0, "", "")), (at, sender, tid))
    return [{"o": AGENT_PREFIX + sender, "t": AGENT_PREFIX + tid, "talk": True, "msg": at}
            for _, (at, sender, tid) in sorted(latest.items())]


def _effort(selection):
    """The effort among a model's options, whose name for it depends on the agent, or None."""
    options = selection.get("options")
    for option in options if isinstance(options, list) else ():
        value = option.get("value") if isinstance(option, dict) and option.get("id") in EFFORT_OPTIONS else None
        if isinstance(value, str) and len(value) <= 40 and value.isprintable() and value.strip():
            return _text(value, 40, "").lower() or None
    return None


def _cli_kind(instance):
    if not isinstance(instance, str):
        return HOST
    name = instance.strip().lower()
    if name.startswith("claude"):
        return "claudeCode"
    if name.startswith("codex"):
        return "codexExec"
    if name.startswith("antigravity"):
        return "antigravity"
    return {"opencode": "openCode", "cursor": "cursor"}.get(name) or _text(instance, 40, HOST)


def thread_state(facts):
    """(state, extra card fields). The first rule that fits wins; an unknown value is never "idle"."""
    # A subagent counts by its status too, as its parent no longer says that it works (see _thread_facts).
    ask, working = facts["ask"], _active(facts) if facts["subagent_of"] else facts["activity"] in WORKING
    if ask:
        state = ("waitingForQuestion" if ask.kind == "user_input" else
                 "waitingForApproval" if ask.kind in APPROVALS else "waitingForUser")
        # A request that holds nothing up can outlive its run, so on its own it does not say that the thread works.
        return state, {"also_running": True} if not ask.blocking and (working or facts["subagents"]) else {}
    if working:
        return "running", {}
    if facts["subagents"]:
        return "running", {"bg_subagents": facts["subagents"]}
    state = STATUS_STATES.get(facts["status"], "unknown")
    return state, {"stopped": True} if state == "stopped" else {}


def is_map_message(text):
    """Whether a T3 Code user message carries the map's tag, new or legacy."""
    return isinstance(text, str) and (text.startswith(USER_PREFIX) or parse_tag(text) is not None)


def is_raw_command(text):
    """Whether text is a T3 Code command or skill prefix, which the app runs only when it starts the message."""
    clean = text.strip() if isinstance(text, str) else ""
    return bool(clean) and (clean.startswith("/") or (unicodedata.category(clean[0]) == "Sc" and _SKILL.match(clean, 1)))


def label_user_message(text, tagged=False, *, name="user"):
    """Mark what the user sends to T3 Code with one plain first line, whatever it contains. Only the map's own tagged sends
    pass tagged=True: their tag becomes that line."""
    if tagged:
        return head_line(text)
    clean = text.strip() if isinstance(text, str) else ""
    if not clean or is_raw_command(text):
        return text
    return head_line(tag_message({"from": name}, text))


def _digest(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _may_join(facts, text):
    """Whether T3 Code may put this message into a running turn ("auto") rather than after it ("queue").

    With "auto", T3 Code decides at that moment: it starts the thread, joins the turn, or queues the message until the turn
    can take it, and then holds later ones back too, so they arrive in order. It stops the turn for some commands, such as
    /goal. A new chat is another topic, and messages from other agents always wait: only the user may cut in."""
    instance = facts["instance"]
    tag = parse_tag(text)
    opening = bool(tag and tag["attrs"].get("new") == "true")
    return (isinstance(instance, str) and instance.partition("_")[0] in STEERABLE
            and not opening
            and not text.removeprefix(USER_PREFIX).startswith(("/", NEW_CHAT, NEW_THREAD, BRIDGE_MARK, NOTICE_MARK)))


def _card(facts, env_id, stale):
    state, extra = thread_state(facts)
    # Two turns can start between Live polls with no idle snapshot in between.
    if not stale and (state == "running" or state.startswith("waitingFor")):
        active = _safe_live_id(facts["run"][0])
        if active:
            extra["active_turn_id"] = active
    # Before answered questions are left out: one just answered here was never for T3 Code alone.
    if facts["ask"] and facts["ask"].kind == "user_input" and not facts["questions"]:
        extra["answer_in_host"] = True
    if facts["mode"]:
        extra["runtime_mode"] = facts["mode"]
    if facts["opened"]:
        extra["opened_at"] = facts["opened"]
    if facts["plan"]:
        extra["plan_ready"] = True
    if facts["held"]:
        extra["handoff_blocked"] = True
    return dict(
        id=AGENT_PREFIX + facts["id"], ws=WINDOW_PREFIX + facts["project"], tab=HOST, host=HOST,
        name=facts["title"], cli=facts["cli"], model=facts["model"], effort=facts["effort"], used=None, window=None,
        state=state, stale=stale, state_at=facts["updated"], last=facts["updated"], lane_of=None,
        subagent_of=AGENT_PREFIX + facts["subagent_of"] if facts["subagent_of"] else None,
        wake=dict(all=False, lanes=[], limit=0, idle=0), out_hidden=0, in_hidden=0, linked=False, pinned=False,
        open_url=LINK_PREFIX + urllib.parse.quote(env_id, safe="") + "/" + urllib.parse.quote(facts["id"], safe=""),
        **extra)


# ---------------------------------------------------------------- the direct-send contract

def is_session_id(value):
    return isinstance(value, str) and value.startswith(AGENT_PREFIX) and _raw_id(value[len(AGENT_PREFIX):])


def strip_agent_prefix(value):
    """The thread id as T3 Code itself knows it."""
    return value[len(AGENT_PREFIX):] if value.startswith(AGENT_PREFIX) else value


def link_env(value):
    """The environment id in a thread's address, or None."""
    if not isinstance(value, str) or not THREAD_LINK.fullmatch(value):
        return None
    env_id = urllib.parse.unquote(value[len(LINK_PREFIX):].split("/")[0])
    return env_id if _raw_id(env_id) else None


def _is_workspace_id(value):
    return isinstance(value, str) and value.startswith(WINDOW_PREFIX) and _raw_id(value[len(WINDOW_PREFIX):])


def _send_target(target):
    return (isinstance(target, dict) and target.keys() == SEND_TARGET_KEYS
            and type(target["window_id"]) is int and target["window_id"] == 0
            and is_session_id(target["session_id"]) and _is_workspace_id(target["workspace_id"])
            and target["tab_id"] == HOST and _uuid(target["app_epoch"])
            and _raw_id(target["persistent_binding_generation"]) and target["binding_transition_generation"] == "0")


def check_direct_send(payload):
    """ValueError unless the payload is one exact resolve, submit or receipt request."""
    if not isinstance(payload, dict) or type(payload.get("version")) is not int or payload["version"] != 1:
        raise ValueError("invalid send version")
    op, target, keys = payload.get("op"), payload.get("target"), {"version", "op"}
    if op == "resolve":
        if (not isinstance(target, dict) or target.keys() - {"session_id", "workspace_id", "tab_id"}
                or not is_session_id(target.get("session_id"))
                or ("workspace_id" in target and not _is_workspace_id(target["workspace_id"]))
                or target.get("tab_id", HOST) != HOST):
            raise ValueError("invalid resolve target")
        keys.add("target")
    elif op == "submit":
        text = payload.get("text")
        if not _send_target(target) or not _uuid(payload.get("request_id")):
            raise ValueError("invalid submit target or request ID")
        if not isinstance(text, str) or not 1 <= len(text.strip().encode("utf-8")) <= MAX_TEXT:
            raise ValueError("invalid send text")
        keys.update(("request_id", "target", "text"))
        if "allow_resume" in payload:   # the sender was told that the thread is stopped
            if type(payload["allow_resume"]) is not bool:
                raise ValueError("invalid allow_resume")
            keys.add("allow_resume")
    elif op == "receipt":
        if not all(_uuid(payload.get(key)) for key in ("request_id", "app_epoch")):
            raise ValueError("invalid receipt IDs")
        keys.update(("request_id", "app_epoch"))
    else:
        raise ValueError("invalid send operation")
    if payload.keys() != keys:
        raise ValueError("invalid send fields")


def direct_send_error(payload, code=None, unknown=None, status="error"):
    """A refusal, or an unexpected end of the operation when no code is given."""
    op = payload["op"]
    if code is None:
        code, unknown = {"submit": ("outcome_unknown", True), "receipt": ("receipt_unavailable", True)}.get(
            op, ("app_unavailable", False))
    result = {"version": 1, "status": status, "target": None,
              "reason": {"code": code, "acceptance_unknown": bool(unknown)}}
    if op != "resolve":
        result.update(request_id=payload["request_id"], accepted=False, persisted=False, dispatched=False,
                      transcript_item_id=None)
    return result


def sanitize_direct_send(payload, response):
    """Only fixed words, flags and the caller's own ids reach the browser, never free text."""
    status = response.get("status") if isinstance(response, dict) else None
    if not isinstance(status, str) or status not in SEND_STATUSES:
        return direct_send_error(payload)
    op, target = payload["op"], response.get("target")
    result = {"version": 1, "status": status, "target": None}
    if op == "resolve":
        if _send_target(target) and all(target[key] == value for key, value in payload["target"].items()):
            result["target"] = {key: target[key] for key in sorted(SEND_TARGET_KEYS)}
        if type(response.get("stopped")) is bool:
            result["stopped"] = response["stopped"]
    else:
        if type(response.get("accepted")) is not bool:
            return direct_send_error(payload)
        if op == "submit" and target is not None:
            result["target"] = payload["target"]
        result.update(request_id=payload["request_id"], transcript_item_id=None,
                      **{key: response.get(key) is True for key in ("accepted", "persisted", "dispatched")})
        if response["accepted"] and response.get("read") is False:
            result["read"] = False
    reason = response.get("reason")
    if isinstance(reason, dict):
        code = reason.get("code")
        result["reason"] = {"code": code if isinstance(code, str) and code in SEND_CODES else "error"}
        if type(reason.get("acceptance_unknown")) is bool:
            result["reason"]["acceptance_unknown"] = reason["acceptance_unknown"]
    return result


# ---------------------------------------------------------------- MCP replies

def _matching(doc, wanted):
    for item in doc if isinstance(doc, list) else [doc]:
        if (isinstance(item, dict) and item.get("jsonrpc") == "2.0"
                and type(item.get("id")) is int and item["id"] == wanted
                and (("result" in item) != ("error" in item))):
            return item
    return None


def _stream_message(raw, wanted):
    """The JSON-RPC reply with this id in an event stream read so far, or None."""
    lines = re.split(r"\r\n|\r|\n", raw.decode("utf-8", "replace"))
    data = []
    for line in lines:
        if line.startswith("data:"):
            data.append(line[5:][1:] if line[5:6] == " " else line[5:])
        elif not line:
            found = _matching(_parse("\n".join(data)), wanted) if data else None
            if found:
                return found
            data = []
    return _matching(_parse("\n".join(data)), wanted) if data else None


def _rpc_message(reply, wanted):
    if not 200 <= reply.status < 300:
        return None
    return _stream_message(reply.body, wanted) if _is_stream(reply.headers) else _matching(_parse(reply.body), wanted)


def _tool_result(message):
    """("ok", structured content), ("refused", the tool's own code) or ("unknown", None) from a
    tools/call reply that _rpc_message matched to its call."""
    if not isinstance(message, dict) or "error" in message:
        return "unknown", None
    result = message.get("result")
    if not isinstance(result, dict):
        return "unknown", None
    is_error = result.get("isError")
    if type(is_error) is not bool:
        return "unknown", None
    if is_error is True:
        content = result.get("content")
        first = content[0] if isinstance(content, list) and content and isinstance(content[0], dict) else {}
        written = _parse(first["text"]) if isinstance(first.get("text"), str) else None
        code = written.get("code") if isinstance(written, dict) else None
        return ("refused", code) if isinstance(code, str) else ("unknown", None)
    return "ok", result.get("structuredContent")


def _conversation(message):
    """The document of a t3_thread_read reply. _NotSent when it holds no conversation."""
    kind, page = _tool_result(message)
    if kind == "refused":
        raise _NotSent(REFUSALS.get(page, "unavailable"))
    if kind == "ok" and not isinstance(page, dict):   # the same document as text
        content = message["result"].get("content")
        first = content[0] if isinstance(content, list) and content and isinstance(content[0], dict) else {}
        page = _parse(first["text"]) if isinstance(first.get("text"), str) else None
    if kind != "ok" or not isinstance(page, dict) or not isinstance(page.get("items"), list):
        raise _NotSent("unavailable")
    return page


def _earlier(page):
    position = page.get("earlierPosition")
    return position if type(position) is int and position >= 0 else None


def _safe_basename(value):
    if not isinstance(value, str) or not value.strip():
        return ""
    base = os.path.basename(value.strip().rstrip("/\\"))
    if (not base or base in (".", "..") or "/" in base or "\\" in base or len(base) > 60
            or not base.isprintable() or tasks._redact_host_paths(base) != base):
        return ""
    return base


def _active_run_meta(page):
    """(active_run_id, run_since, read_only) from a t3_thread_read document."""
    thread = page.get("thread") if isinstance(page.get("thread"), dict) else {}
    runs = page.get("recentRuns") if isinstance(page.get("recentRuns"), list) else ()
    raw_active = thread.get("activeRunId")
    active_run_id = raw_active if _raw_id(raw_active) else None
    thread_status = thread.get("status") if isinstance(thread.get("status"), str) else None
    explicit_none = "activeRunId" in thread and raw_active is None
    if active_run_id is None and not explicit_none and thread_status not in TERMINAL_RUN_STATUSES | {"idle"}:
        for run in runs:
            run_status = run.get("status") if isinstance(run, dict) and isinstance(run.get("status"), str) else None
            if run_status in WORKING and run.get("completedAt") is None and _raw_id(run.get("runId")):
                active_run_id = run["runId"]
                break
    run_since = None
    if active_run_id:
        for run in runs:
            if isinstance(run, dict) and run.get("runId") == active_run_id:
                run_since = _unix(run.get("startedAt")) or _unix(run.get("requestedAt"))
                break
    return active_run_id, run_since, thread.get("readOnly") is True


def _format_t3_activity_step(item):
    kind = item.get("type") if isinstance(item.get("type"), str) else ""
    title = _shown(item.get("title"), 120) if isinstance(item.get("title"), str) else ""
    clean_title = title if title and title != "[path]" else ""
    text = item.get("text") if isinstance(item.get("text"), str) else ""
    if kind == "run_interrupt_request":
        return "Stopping..."
    if kind == "file_change":
        raw_op = item.get("fileOperation")
        verb = _FILE_VERBS.get(raw_op, "Editing") if isinstance(raw_op, str) else "Editing"
        first = text.splitlines()[0].strip() if text.strip() else ""
        base = _safe_basename(first) or _safe_basename(item.get("title"))
        return _shown("%s %s" % (verb, base), 120) if base else "%s file" % verb
    if kind == "command_execution":
        desc = _shown(item.get("commandDescription"), 120) if isinstance(item.get("commandDescription"), str) else ""
        return (desc if desc and desc != "[path]" else "") or clean_title or "Running shell command"
    if kind == "file_search":
        return clean_title or "Searching files"
    if kind == "web_search":
        return clean_title or "Searching the web"
    if kind == "dynamic_tool":
        if clean_title:
            return clean_title
        parsed = _parse(text) if text else None
        tool_name = parsed.get("toolName") if isinstance(parsed, dict) and isinstance(parsed.get("toolName"), str) else ""
        return _shown("Running " + tool_name, 120) if tool_name else "Running tool"
    if kind == "subagent":
        return clean_title or "Running subagent"
    if kind == "todo_list":
        for line in text.splitlines():
            stripped = line.strip()
            if stripped.lower().startswith("[in_progress]"):
                step = _shown(stripped[len("[in_progress]"):], 120)
                if step:
                    return step
        return clean_title or "Updating plan"
    if kind == "proposed_plan":
        return "Drafting plan" if item.get("status") == "running" else "Plan ready"
    if kind == "reasoning":
        return clean_title or "Thinking"
    if kind == "assistant_message":
        return "Writing reply" if item.get("status") == "running" else ""
    if kind == "compaction":
        return "Compacting context"
    if kind == "user_input_request":
        return "Waiting for answer"
    if kind == "approval_request":
        return "Waiting for approval"
    if clean_title:
        return clean_title
    if not kind:
        return ""
    label = kind.replace("_", " ")
    return _shown(label[:1].upper() + label[1:], 120)


def _t3_progress(activity_page, fallback_run_id=None, fallback_since=None, fallback_read_only=False):
    """Live current-step progress for a running T3 Code thread from a view='activity' read, or None."""
    active_run_id, run_since, read_only = _active_run_meta(activity_page)
    thread = activity_page.get("thread") if isinstance(activity_page.get("thread"), dict) else {}
    thread_status = thread.get("status") if isinstance(thread.get("status"), str) else None
    if active_run_id is None:
        if ("activeRunId" in thread and thread["activeRunId"] is None) or thread_status in TERMINAL_RUN_STATUSES | {"idle"}:
            return None
        active_run_id, run_since, read_only = fallback_run_id, fallback_since, fallback_read_only
    if not active_run_id:
        return None
    run_since = run_since or fallback_since
    raw_items = activity_page.get("items") if isinstance(activity_page.get("items"), list) else ()
    run_items = [item for item in raw_items if isinstance(item, dict)
                 and item.get("runId") == active_run_id
                 and not (isinstance(item.get("visibility"), str) and item["visibility"] in ("inherited", "hidden", "internal"))]
    run_items.sort(key=lambda item: item["position"] if type(item.get("position")) is int else 0)
    changed_files = set()
    pending_plan = ""
    for item in run_items:
        kind = item.get("type") if isinstance(item.get("type"), str) else ""
        if kind == "file_change":
            text = item.get("text") if isinstance(item.get("text"), str) else ""
            first = text.splitlines()[0].strip() if text.strip() else ""
            key = _safe_basename(first) or _safe_basename(item.get("title")) or str(item.get("itemId") or item.get("position") or "")
            if key:
                changed_files.add(key)
        elif kind == "proposed_plan":
            text = item.get("text") if isinstance(item.get("text"), str) else ""
            for line in text.splitlines():
                cleaned = _shown(line.lstrip("#*- \t"), 100)
                if cleaned:
                    pending_plan = cleaned
                    break
    def item_type(item):
        return item.get("type") if isinstance(item.get("type"), str) else ""

    def item_status(item):
        return item.get("status") if isinstance(item.get("status"), str) else ""

    work = [item for item in run_items if item_type(item) not in _ACTIVITY_SKIP]
    chosen = (next((item for item in reversed(work) if item_status(item) in _ACTIVITY_RUNNING and item_type(item) != "assistant_message"), None)
              or next((item for item in reversed(work) if item_status(item) in _ACTIVITY_RUNNING), None)
              or next((item for item in reversed(work) if item_type(item) != "assistant_message"), None)
              or (work[-1] if work else None))
    step = _format_t3_activity_step(chosen) if chosen else ""
    since = (_unix(chosen.get("updatedAt")) if chosen else None) or run_since
    progress = {"step": step, "since": since, "turn_id": active_run_id, "can_stop": not read_only}
    if changed_files:
        progress["changed_files"] = len(changed_files)
    if pending_plan:
        progress["pending_plan"] = pending_plan
    return progress


def _map_item(item):
    return (item.get("type") == "user_message" and item.get("createdBy") in (None, "agent")
            and not item.get("senderThreadId") and item.get("visibility") not in ("inherited", "internal", "hidden")
            and not item.get("textTruncated") and isinstance(item.get("text"), str))


def _chat_page_from_doc(page, sent=None, display_tags=False):
    """(messages, earlier cursor, {run: when it ended, None while it has not}) from a decoded t3_thread_read document.
    With display_tags, verified map tags are shown here and marked parsed; otherwise they stay raw for threads.py."""
    roles = {"user_message": "user", "assistant_message": "assistant"}
    authors = {"user": "user", "agent": "assistant"}
    found = []
    for item in page["items"]:
        if not isinstance(item, dict) or type(item.get("position")) is not int:
            continue
        text, item_id, kind = item.get("text"), item.get("itemId"), item.get("type")
        names, key = (roles, kind) if isinstance(kind, str) else (authors, item.get("createdBy"))   # a named type decides alone
        role = names.get(key) if isinstance(key, str) else None
        if role is None or item.get("visibility") in ("hidden", "internal") or not isinstance(text, str) or not text.strip():
            continue
        marks = {"unread": role == "user" and item.get("status") in ("pending", "cancelled"),   # a Stop came before the agent had it
                 "partial": role == "assistant" and item.get("status") == "running",
                 "other": role == "user" and (_raw_id(item.get("senderThreadId")) or text.startswith((BRIDGE_MARK, NOTICE_MARK))),
                 "inherited": item.get("visibility") == "inherited"}
        # itemId identifies the turn item and contains an encoded form of the actual messageId.
        extra = {"sender": AGENT_PREFIX + item["senderThreadId"]} if marks["other"] and _raw_id(item.get("senderThreadId")) else {}
        verified = bool(sent and _map_item(item) and _raw_id(item.get("messageId"))
                        and sent.get(item["messageId"]) == _digest(text))
        if verified and text.startswith(USER_PREFIX):
            text = text[len(USER_PREFIX):]
        elif verified and display_tags:
            tag = parse_tag(text)
            if tag:
                _, files = split_files(tag["body"])
                names = file_names(files)
                text = display_tag(tag["attrs"], tag["body"])
                extra["tag_parsed"] = True
                if None in names:
                    extra["screenshot"] = True
                first_file = next((name for name in names if name), None)
                if first_file:
                    extra["attachment"] = first_file
                if len(names) > 1:
                    extra["attachments"] = names
        found.append((item["position"], {
            "id": item_id if isinstance(item_id, str) and item_id else str(item["position"]), "role": role,
            "text": text + ("\u2026" if item.get("textTruncated") is True else ""), "at": _unix(item.get("updatedAt")),
            "run": item.get("runId") if isinstance(item.get("runId"), str) else None,
            **{name: True for name, on in marks.items() if on}, **extra}))
    runs = page.get("recentRuns") if isinstance(page.get("recentRuns"), list) else ()
    ends = {run["runId"]: _unix(run.get("completedAt")) for run in runs if isinstance(run, dict) and isinstance(run.get("runId"), str)}
    return [shown for _, shown in sorted(found, key=lambda pair: pair[0])], _earlier(page), ends


def _chat_page(message):
    """(messages, earlier cursor, {run: when it ended, None while it has not}) from a t3_thread_read reply. The messages have
    the marks of threads.py, and "inherited" in a fork that shows its source's. _NotSent when it holds no conversation."""
    return _chat_page_from_doc(_conversation(message))


def _begin(messages, since):
    """Where the turn begins in which the first of these messages since then was written."""
    at = next((n for n, message in enumerate(messages) if (message["at"] or 0) >= since), len(messages))
    while 0 < at < len(messages) and messages[at]["run"] is not None and messages[at - 1]["run"] == messages[at]["run"]:
        at -= 1
    return at


def _turns(messages, ends):
    """The messages as threads.place() takes them: each run is a turn, and outside of runs each message of the user begins one."""
    turns, last = [], None
    for message in messages:
        run = message["run"]
        if message.get("inherited"):
            continue
        # A user message may have no run id until the assistant starts its run.
        joins = turns and last is None and run is not None and message["role"] == "assistant" and turns[-1]["messages"][-1]["role"] == "user"
        if joins:
            turns[-1]["ended"] = ends.get(run)
        elif not turns or run != last or (run is None and message["role"] == "user"):
            turns.append({"messages": [], "ended": ends.get(run)})
        last = run
        turns[-1]["messages"].append(message)
        if run not in ends:
            turns[-1]["ended"] = message["at"] or 0
    return turns


def _reply_turns(parts, ends, since):
    """Keep known replies across a gap, but only the uninterrupted newest stretch counts as read."""
    turns = []
    for part in reversed(parts):
        messages = part["messages"]
        start = _begin(messages, since)
        stretch = _turns(messages[start:], ends)
        if stretch and not start and part["next"] is not None:
            stretch[0]["no_opener"] = True   # the turn may have begun on an earlier page
        if turns and stretch:
            stretch[0]["gap"] = True
        turns.extend(stretch)
    turns = outline(turns, named_replies=True)
    head = parts[0]
    if (not turns or len(parts) > 1) and head["next"] is not None and head["messages"]:
        back = head["messages"][0]["at"]
        if back:
            turns.insert(0, {"messages": [{"role": "assistant", "text": "x", "at": back, "quiet": True}], "ended": back})
    return turns


def _reply_parts(parts, older, messages, before):
    """Prepend one earlier page, or start at the newest. Keep older stretches separate until an id joins them."""
    tail, stuck = [], False
    if older:
        head, *parts = parts
        tail = head["messages"]
        stuck = before is not None and before >= head["next"]
    found = {m["id"]: m for m in messages + tail}
    # A wider page can cover several stretches. Join the oldest one it reaches.
    for n in reversed(range(len(parts))):
        kept = parts[n]["messages"]
        join = next((i for i, m in enumerate(kept) if m["id"] in found), None)
        if join is not None:
            cursor = parts[n]["next"]
            if join == 0 and cursor is not None and (before is None or before < cursor):
                cursor = before
            joined = {"messages": kept[:join] + list(found.values()), "next": cursor}
            if parts[n].get("stuck") and cursor == parts[n]["next"]:
                joined["stuck"] = True
            return [joined, *parts[n + 1:]]
    newest = {"messages": list(found.values()), "next": before}
    if stuck:
        newest.update(stuck=True, next=head["next"])   # keep the gap, but don't request the page again
    return [newest, *(parts if before is not None else [])]


def _needs_earlier(known, back):
    head = known["parts"][0]
    return (REPLY_PAGES > 0 and back != math.inf and head["next"] is not None and not head.get("stuck")
            and not _begin(head["messages"], back))


def _saved_outline(value):
    """Rebuild derived turns and leave the monotonic clock of the old process behind."""
    if not isinstance(value, dict) or value.keys() != {"run", "since", "parts", "ends"}:
        return None
    run, since, parts, ends = (value[k] for k in ("run", "since", "parts", "ends"))
    if (not isinstance(run, list) or len(run) != 2 or not all(v is None or isinstance(v, str) for v in run)
            or type(since) is not int or not isinstance(parts, list) or not parts or not isinstance(ends, dict)
            or not all(v is None or type(v) is int for v in ends.values())):
        return None
    flags = {"partial", "other", "inherited", "unread"}
    for part in parts:
        if (not isinstance(part, dict) or part.keys() - {"stuck"} != {"messages", "next"}
                or part.get("stuck", True) is not True or not isinstance(part["messages"], list)
                or part["next"] is not None and (type(part["next"]) is not int or part["next"] < 0)):
            return None
        for m in part["messages"]:
            if (not isinstance(m, dict) or m.keys() - flags - {"words_hash"} != {"id", "role", "at", "run", "text"}
                    or ("words_hash" in m and (not isinstance(m["words_hash"], str) or not re.fullmatch("[a-f0-9]{64}", m["words_hash"])))
                    or not all(m[k] is True for k in flags & m.keys()) or not isinstance(m["id"], str)
                    or m["role"] not in ("user", "assistant") or m["at"] is not None and type(m["at"]) is not int
                    or m["run"] is not None and not isinstance(m["run"], str)
                    or not isinstance(m["text"], str) or bare(m) != m["text"]):
                return None
    return {**value, "run": tuple(run), "turns": _reply_turns(parts, ends, since), "seen": -math.inf}


def _senders(message):
    """({thread that wrote: when it last did}, oldest and newest time on the page, earlier cursor) from a
    t3_thread_read reply. Nothing else of it is kept. _NotSent when it holds no conversation."""
    page = _conversation(message)
    senders, times = {}, []
    for item in page["items"]:
        at = _unix(item.get("updatedAt")) if isinstance(item, dict) else None
        if at is None:
            continue
        times.append(at)
        sender = item.get("senderThreadId")
        if _raw_id(sender) and item.get("visibility") != "inherited":   # a fork shows what its source was told
            senders[sender] = max(at, senders.get(sender, 0))
    return senders, min(times, default=None), max(times, default=0), _earlier(page)


def _saved_talk(value):
    """One thread's entry in the links file as this module wrote it, else None: that thread is read again."""
    if not isinstance(value, dict) or value.keys() != {"heard", "next", "until", "top", "from"}:
        return None
    heard, senders = value["heard"], value["from"]
    if (not isinstance(heard, list) or not isinstance(senders, dict)
            or not all(type(value[key]) is int for key in ("until", "top"))
            or not (value["next"] is None or type(value["next"]) is int)
            or not all(_raw_id(sender) and type(at) is int for sender, at in senders.items())):
        return None
    return value


def _tool_outcome(message):
    """("accepted", delivery), ("refused", code) or ("unknown", None) from a t3_thread_send reply. The delivery is "unread"
    for a message in the turn that the agent does not have yet: a Stop before it gets there drops it."""
    kind, value = _tool_result(message)
    if kind == "refused":
        return ("refused", REFUSALS[value]) if value in REFUSALS else ("unknown", None)
    delivery = value.get("delivery") if isinstance(value, dict) else None
    if not isinstance(delivery, str) or delivery not in DELIVERIES:
        return "unknown", None
    return "accepted", "unread" if delivery == "steered" and value.get("read") is False else delivery


def _launch_result(ok, status, agent_id=None, env_id=None, thread_id=None, reason=None):
    return {
        "ok": ok, "status": status, "agent_id": agent_id, "env_id": env_id, "thread_id": thread_id,
        "reason": None if ok else (reason if isinstance(reason, str) and reason in LAUNCH_CODES else "outcome_unknown"),
    }


def _launch_outcome(message, project_id):
    """("launched", thread_id), ("refused", code) or ("unknown", None) from a t3_thread_launch reply."""
    kind, value = _tool_result(message)
    if kind == "refused":
        return ("refused", LAUNCH_REFUSALS[value]) if value in LAUNCH_REFUSALS else ("unknown", None)
    if kind == "unknown":
        error = message.get("error") if isinstance(message, dict) else None
        if isinstance(error, dict) and error.get("code") in (-32601, -32602):
            return "refused", "unsupported"
        return "unknown", None
    if not isinstance(value, dict):
        content = message["result"].get("content")
        first = content[0] if isinstance(content, list) and content and isinstance(content[0], dict) else {}
        value = _parse(first["text"]) if isinstance(first.get("text"), str) else None
    thread_id = value.get("threadId") if isinstance(value, dict) else None
    returned_project = value.get("projectId") if isinstance(value, dict) else None
    if not _raw_id(thread_id) or (returned_project is not None and returned_project != project_id):
        return "unknown", None
    return "launched", thread_id


# ---------------------------------------------------------------- questions

def _question_text(value, limit, empty=False):
    """Text to show exactly as written. _NotSent when that is not safe: it is never shortened or altered."""
    if (not isinstance(value, str) or len(value) > limit or not (empty or value.strip())
            or any(unicodedata.category(ch) in ("Cc", "Cf", "Cs", "Co", "Cn", "Zl", "Zp") and ch not in "\n\t" for ch in value)
            or tasks._redact_host_paths(value) != value):
        raise _NotSent("unsupported")
    return value


def _question_flag(raw, key, default):
    value = raw.get(key, default)
    if type(value) is not bool:
        raise _NotSent("unsupported")
    return value


def _question_options(raw):
    """(options for the page, what each one sends)."""
    shown, values = [], []
    for option in raw:
        if not isinstance(option, dict) or option.keys() - OPTION_FIELDS:
            raise _NotSent("unsupported")
        choice = {"label": _question_text(option.get("label"), 1000),
                  "description": _question_text(option.get("description"), 4000, empty=True)}
        if "preview" in option:
            choice["preview"] = _question_text(option["preview"], 16000, empty=True)
        value = option.get("value", option["label"])
        if not isinstance(value, str) or not value:
            raise _NotSent("unsupported")
        shown.append(choice)
        values.append(value)
    looks = {" ".join(unicodedata.normalize("NFKC", choice["label"]).split()).casefold() for choice in shown}
    if len(looks) != len(shown) or len(set(values)) != len(shown):   # two options that cannot be told apart
        raise _NotSent("unsupported")
    return shown, values


def _question_form(raw):
    """(questions for the page, [(question id, what each option sends)]) from the tool's questions.
    _NotSent for anything that could be shown or answered wrongly."""
    if not isinstance(raw, list) or not 1 <= len(raw) <= MAX_QUESTIONS:
        raise _NotSent("unsupported")
    shown, private = [], []
    for item in raw:
        if (not isinstance(item, dict) or item.keys() - QUESTION_FIELDS or not isinstance(item.get("id"), str) or not item["id"]
                or not isinstance(item.get("options"), list) or len(item["options"]) > MAX_OPTIONS
                or item.get("initialAnswer", "") != ""):   # the page could not show what it would replace
            raise _NotSent("unsupported")
        options, values = _question_options(item["options"])
        multi, custom = _question_flag(item, "multiSelect", False), _question_flag(item, "allowCustomAnswer", True)
        required, least = _question_flag(item, "required", True), item.get("minSelections", 1)
        if multi and item.get("required") is True and "minSelections" in item:
            custom = False   # as on T3 Code's own page: only checked options meet a stated minimum
        if (type(least) is not int or not 1 <= least <= (max(1, len(options)) if multi else 1)
                or not (options or custom)):
            raise _NotSent("unsupported")
        shown.append({"header": _question_text(item.get("header"), 1000, empty=True),
                      "question": _question_text(item.get("question"), 8000), "options": options, "multiSelect": multi,
                      "minSelections": least, "allowCustomAnswer": custom, "required": required})
        private.append((item["id"], values))
    if len(dict(private)) != len(private) or len(json.dumps(shown, ensure_ascii=False)) > MAX_QUESTION_TEXT:
        raise _NotSent("unsupported")
    return shown, private


def _question_answers(shown, private, answers):
    """{question id: what T3 Code is told} from the page's answers, one per question in order.
    Written text replaces the options and is always sent as one string."""
    if not isinstance(answers, list) or len(answers) != len(shown):
        raise _NotSent("invalid")
    result, answered = {}, False
    for question, (key, values), answer in zip(shown, private, answers):
        if not isinstance(answer, dict) or answer.keys() != {"choices", "text"}:
            raise _NotSent("invalid")
        choices, text, multi = answer["choices"], answer["text"], question["multiSelect"]
        if (not isinstance(choices, list) or any(type(n) is not int or not 0 <= n < len(values) for n in choices)
                or len(set(choices)) != len(choices) or not isinstance(text, str)):
            raise _NotSent("invalid")
        text = text.strip()
        if text:
            if (choices or not question["allowCustomAnswer"] or len(text) > MAX_ANSWER
                    or any(unicodedata.category(ch) in ("Cc", "Cs") and ch not in "\r\n\t" for ch in text)):
                raise _NotSent("invalid")
            result[key] = text
        elif choices:
            if len(choices) < question["minSelections"] or (len(choices) > 1 and not multi):
                raise _NotSent("invalid")
            picked = [values[n] for n in sorted(choices)]
            result[key] = picked if multi else picked[0]
        elif question["required"]:
            raise _NotSent("invalid")
        else:   # left out by the user; a single choice has no empty form, so it is not mentioned
            if not values:
                result[key] = ""
            elif multi:
                result[key] = []
            continue
        answered = True
    if not answered:
        raise _NotSent("invalid")
    return result


# ---------------------------------------------------------------- the source

class T3Source:
    """One T3 Code data folder, and this map's sign-in to it. Safe to use from many threads."""

    def __init__(self, data_dir, state_dir):
        self.data_dir = os.path.abspath(os.path.expanduser(data_dir))
        self.runtime_file = os.path.join(self.data_dir, "userdata", "server-runtime.json")
        self.cli = os.path.join(self.data_dir, "bin", "t3")
        self.file = os.path.join(os.path.realpath(os.path.expanduser(state_dir)), FILE_NAME)
        self.sent_file = os.path.join(os.path.dirname(self.file), "sent-by-user.sqlite")
        self.on_shell = None   # only while someone is following a thread
        self.old_access_file = os.path.join(os.path.dirname(self.file), OLD_ACCESS_NAME)   # only while something was left
        self.in_flight_sends = 0
        self._lock = threading.RLock()          # guards the fields below and the credentials file; never held over I/O to T3
        self._signin_lock = threading.Lock()    # one connect, fallback or disconnect at a time
        self._renew_lock = threading.Lock()     # one background renewal at a time
        # From saving a new sign-in until the one it replaces is revoked. Taken after the two above, before _lock.
        self._swap_lock = threading.Lock()
        self._talks_lock = threading.Lock()     # held while the links file is written or deleted. Taken before _lock.
        # Meanwhile, and while a disconnect revokes: (new sign-in id or None, the old_access_until known before)
        self._settling = None
        self._auth_generation = 0               # incremented on every connect, reconnect, disconnect and renewal swap
        self._rpc_id = 0                        # monotonic JSON-RPC request id counter
        self._probe = None                      # (file identity, Server or None, monotonic time)
        self._last = None                       # (projects, threads, environment id) of the last good read
        self._last_shell_at = 0
        self._pause_until = 0.0
        self._rejected = None                   # the sign-in id whose token was refused
        self._epochs = set()                    # every sign-in id seen by this process
        self._mcp = None                        # ((origin, sign-in id), MCP session id)
        self._accepted = OrderedDict()          # request id -> {"digest", "epoch"} for settled accepted sends
        self._uncertain_sent = {}               # request id -> {"digest", "epoch", "at"} for unresolved uncertain sends (never evicted)
        self._in_flight = {}                    # request id -> {"digest"} for currently executing sends, whatever the sign-in
        self._launch_accepted = OrderedDict()   # request id -> {"digest", "epoch", "thread_id", "env_id"} for settled launches
        self._launch_uncertain = {}             # request id -> {"digest", "epoch", "at"} for unresolved uncertain launches
        self._launch_in_flight = {}             # request id -> {"digest"} for currently executing launches
        self._question_key = secrets.token_bytes(32)   # makes the page's references to questions
        self._scope = None                      # (mark of the saved sign-in, random scope of its references)
        # Questions as (environment, thread, request id, time), whatever the sign-in:
        self._answering = set()                 # an answer is on its way
        self._answered = OrderedDict()          # T3 Code recorded an answer from here
        self._uncertain_answers = {}            # -> {"epoch", "at"}: no known outcome, so not answered again (never evicted)
        self._pending = None                    # the browser sign-in waiting for its callback
        self._finishing = False                 # its callback arrived and is being settled
        self._fallback_error = None             # the fixed word for why the last browser sign-in ended
        self._renew_after = 0.0
        self._maintain_after = 0.0
        self.talks_file = os.path.join(os.path.dirname(self.file), TALKS_NAME)
        # Who wrote to each thread: {thread: {"from": {sender: when it last did}, "heard": _heard() at the last read,
        # "top": newest time read, "next": position to read back from or None, "until": time to read back to}}
        self._talks = {}
        self._talks_env = None                  # the environment they belong to
        self._talks_skipped = {}                # thread -> (its _heard() when it could not be read, when to try again, the wait until then)
        self._talks_go = None                   # marks the reads under way; what an older go still finds is dropped
        self._talks_after = 0.0
        self._reading = threading.Lock()        # held during each t3_thread_read: one at a time
        # Conversations by (environment, thread). Only the cards keep words, in memory.
        self._wanted = {}                       # earliest time, priority, and earliest active question
        self._outlines = {}                     # also with "turns", the "run" of _facts() at that read, and "seen", the last look at it
        self._words = OrderedDict()             # what pages show, with when one last asked as "used"
        self._queued_runs = OrderedDict()       # request id -> {"thread", "env", "run_id"} for queued sends that can be promoted
        self._stop_in_flight = {}               # request id -> (agent_id, env_id, turn_id)
        self._stop_done = OrderedDict()         # request id -> {"digest", "result"}
        self._promote_in_flight = {}            # request id -> (agent_id, env_id, turn_id)
        self._promote_done = OrderedDict()      # request id -> {"digest", "result"}

    # ---------------------------------------------------------------- finding the app

    def _probe_server(self, raw):
        doc = _parse(raw)
        if not isinstance(doc, dict) or type(doc.get("version")) is not int or doc["version"] != 1:
            return None
        pid, origin = doc.get("pid"), doc.get("origin")
        if type(pid) is not int or pid <= 0 or not is_loopback_origin(origin) or not _pid_alive(pid):
            return None
        try:
            env = _ok_json(_request(origin, "/.well-known/t3/environment", timeout=ALIVE_TIMEOUT))
        except Unreachable:
            return None
        if env is None or not _raw_id(env.get("environmentId")):
            return None
        version = env.get("orchestrationProtocolVersion")
        return Server(pid, origin, env["environmentId"], type(version) is int and version == PROTOCOL)

    def _server(self):
        """The running app, or None. Its file is read every time, the app asked only now and then."""
        try:
            raw, identity = _read_file(self.runtime_file)
        except (OSError, ValueError):
            self._forget_server()
            return None
        with self._lock:
            hit = self._probe
        if hit and hit[0] == identity:
            age = time.monotonic() - hit[2]
            if hit[1] is None and age < ABSENT_TTL:
                return None
            if hit[1] is not None and age < ALIVE_TTL and _pid_alive(hit[1].pid):
                return hit[1]
        server = self._probe_server(raw)
        with self._lock:
            self._probe = (identity, server, time.monotonic())
        return server

    def _process_alive(self):
        try:
            doc = _parse(_read_file(self.runtime_file)[0])
        except (OSError, ValueError):
            return False
        pid = doc.get("pid") if isinstance(doc, dict) else None
        return type(pid) is int and pid > 0 and _pid_alive(pid)

    def _forget_server(self):
        with self._lock:
            self._probe = None

    def _usable_server(self):
        server = self._server()
        return server if server and server.protocol_ok else None

    def _cli_available(self):
        return os.path.isfile(self.cli) and os.access(self.cli, os.X_OK)

    # ---------------------------------------------------------------- the credentials file

    def _credentials(self):
        """The saved sign-in, or None when there is none or the file is not one of ours."""
        with self._lock:
            try:
                doc = _parse(_read_file(self.file)[0])
            except (OSError, ValueError):
                return None
            if (not isinstance(doc, dict) or doc.get("version") != 1 or not _uuid(doc.get("signin_id"))
                    or not _secret(doc.get("read_token")) or not _secret(doc.get("send_token"))
                    or _unix(doc.get("read_expires_at")) is None or _unix(doc.get("send_expires_at")) is None):
                return None
            doc["signin_id"] = doc["signin_id"].lower()
            self._epochs.add(doc["signin_id"])
            return doc

    def _credentials_with_generation(self):
        with self._lock:
            return self._credentials(), self._auth_generation

    def _check_renewable(self, expected):
        """SignInError unless the sign-in a renewal started from is still in place and usable,
        and no send is running or was left uncertain just now."""
        generation, signin_id = expected
        with self._lock:
            creds = self._credentials()
            if (self._auth_generation != generation or creds is None or creds["signin_id"] != signin_id
                    or self._needs_reconnect(creds)):
                raise SignInError("auth_changed")
            if self._in_flight or self.in_flight_sends or self._uncertain(creds):
                raise SignInError("send_active")

    def _save(self, creds):
        # A private temporary file (0600), synced, then moved over the old one.
        replace_json(self.file, creds, MAX_FILE, prefix=".t3code-", too_large="sign-in too large")

    def _install(self, creds, *, expected=None):
        """Swap in a new sign-in and return the replaced one. With `expected`, only while
        that sign-in can still be renewed."""
        with self._talks_lock, self._lock:
            if expected is not None:
                self._check_renewable(expected)
            old, left = self._credentials(), self._left_access()
            if old and left:
                old = dict(old, old_access_until=_latest(left, old.get("old_access_until")))
            if old:   # until T3 Code is seen to refuse it, the replaced access may work up to its expiry
                creds = dict(creds, old_access_until=_iso(max(
                    _unix(old["read_expires_at"]), _unix(old["send_expires_at"]), _unix(old.get("old_access_until")) or 0)))
            else:   # what was not confirmed as removed before still counts
                creds = dict(creds, old_access_until=left)
            os.makedirs(os.path.dirname(self.file), mode=0o700, exist_ok=True)
            self._save(creds)
            self._note_left_access(None)   # the sign-in carries it from here on
            # Only a renewal of the very sign-in the references were made under keeps them, and so the user's drafts.
            renewed = expected is not None and self._scope is not None and self._scope[0] == self._signin_mark(old)
            self._scope = (self._signin_mark(creds), self._scope[1]) if renewed else None
            self._settling = (creds["signin_id"], old.get("old_access_until")) if old else None
            self._auth_generation += 1
            self._epochs.add(creds["signin_id"])
            self._rejected = self._mcp = self._fallback_error = None
            if expected is None:   # only a renewal carries the last good cards and their links over
                self._last = None
                self._forget_talks()
            self._pause_until = self._renew_after = 0.0
            return old

    def _old_access_removed(self, signin_id, old):
        """T3 Code refuses the sign-in that `signin_id` replaced. What `old` had replaced itself may remain."""
        with self._lock:
            creds = self._credentials()
            if creds is None or creds["signin_id"] != signin_id:
                return
            try:
                self._save(dict(creds, old_access_until=old.get("old_access_until")))
            except (OSError, ValueError):
                pass   # the new sign-in works; the note stays until that access expires

    def _old_access(self, creds):
        """Whether access from before this sign-in, or from before a disconnect, may still work in T3 Code.
        What was just replaced or disconnected counts only once T3 Code was asked to remove it."""
        with self._lock:
            settling = self._settling
            if settling and settling[0] == (creds["signin_id"] if creds else None):
                until = settling[1]
            else:
                until = _latest(creds.get("old_access_until") if creds else None, self._left_access())
        return _latest(until) is not None

    def _left_access(self):
        """The noted time until which disconnected or dropped access may still work, or None. Only reads:
        an expired note goes with the next connect or disconnect."""
        with self._lock:
            try:
                doc = _parse(_read_file(self.old_access_file)[0])
            except (OSError, ValueError):
                return None
            return _latest(doc.get("old_access_until")) if isinstance(doc, dict) else None

    def _note_identity(self):
        """Changes whenever the note is written again, also by another map with this state folder."""
        try:
            info = os.lstat(self.old_access_file)
        except OSError:
            return None
        return info.st_ino, info.st_mtime_ns, info.st_size

    def _note_left_access(self, until):
        """Keep that time, without anything of the sign-in itself, or remove the note."""
        with self._lock:
            try:
                if until:
                    os.makedirs(os.path.dirname(self.old_access_file), mode=0o700, exist_ok=True)
                    replace_json(self.old_access_file, {"old_access_until": until}, MAX_FILE,
                                 prefix=".t3code-", too_large="note too large")
                else:
                    os.unlink(self.old_access_file)
            except (OSError, ValueError):
                pass   # a note only: signing in and out works without it

    def _reject(self, creds):
        with self._lock:
            current = self._credentials()
            if current is not None and current["signin_id"] == creds["signin_id"]:
                self._rejected = creds["signin_id"]
                self._mcp = self._probe = None

    def _needs_reconnect(self, creds):
        now = time.time()
        with self._lock:
            rejected = self._rejected
        return creds is not None and (
            creds["signin_id"] == rejected
            or min(_unix(creds["read_expires_at"]), _unix(creds["send_expires_at"])) <= now)

    def _renews_by_hand(self, creds):
        """Whether this T3 Code grants access only on its own page, so nothing can be renewed unattended."""
        return creds.get("manual_renew") is True or math.isinf(self._renew_after)

    def _uncertain(self, creds):
        """Whether a recent send or answer with this sign-in still has no known outcome, so its renewal waits.
        The entries themselves stay: they refuse a repeat under any later sign-in."""
        since = time.monotonic() - UNCERTAIN_PAUSE
        with self._lock:
            return any(sent["epoch"] == creds["signin_id"] and sent["at"] > since
                       for sent in (*self._uncertain_sent.values(), *self._uncertain_answers.values(), *self._launch_uncertain.values()))

    # ---------------------------------------------------------------- status

    def status(self):
        """For the page: words, flags and counts only."""
        installed, cli_available, server = os.path.isdir(self.data_dir), self._cli_available(), self._server()
        usable = server is not None and server.protocol_ok
        # After the slow checks and in one step, so a sign-in that ends meanwhile is seen whole or not at all.
        with self._lock:
            creds = self._credentials()
            needs = self._needs_reconnect(creds)
            old_access = self._old_access(creds)
            last = self._last if creds else None
            waiting = self._pending is not None and time.monotonic() < self._pending["until"]
            expired = self._pending is not None and not waiting
            pending_fallback = waiting or self._finishing
            fallback_error = "signin_expired" if expired else self._fallback_error
            if creds is None or needs:
                auto_renew = None
            elif self._renews_by_hand(creds):
                auto_renew = "manual"
            else:
                auto_renew = "paused" if self._uncertain(creds) else "on"
        if needs:
            state = "needs_reconnect"
        elif not installed:
            state = "not_installed"
        elif server is None:
            state = "not_running"
        else:
            state = "connected" if creds and usable else "disconnected"
        return {
            "installed": installed, "cli_available": cli_available, "running": server is not None,
            "protocol_ok": usable, "connected": creds is not None, "needs_reconnect": needs, "state": state,
            "level": LEVEL if creds else None,
            "expires_at": min(creds["read_expires_at"], creds["send_expires_at"], key=_unix) if creds else None,
            "projects": len(last[0]) if last else 0, "threads": sum(1 for facts in last[1].values() if not facts["subagent_of"]) if last else 0,
            "auto_renew": auto_renew, "pending_fallback": pending_fallback, "fallback_error": fallback_error,
            "old_access": old_access,
        }

    def env_id(self):
        """The environment of the threads read last, or None. Asks nothing of T3 Code."""
        with self._lock:
            return self._last[2] if self._last and self._credentials() else None

    def workspace_roots(self):
        """Known T3 Code project workspace roots from the last good read."""
        with self._lock:
            last = self._last if self._credentials() else None
        if not last:
            return []
        return [project["root"] for project in last[0] if isinstance(project.get("root"), str) and project["root"]]

    def can_send(self):
        creds = self._credentials()
        return (creds is not None and not self._needs_reconnect(creds)
                and REQUIRED_SCOPES <= _scopes(creds.get("send_scope")) and self._usable_server() is not None)

    def owns_epoch(self, app_epoch):
        self._credentials()   # notes a sign-in saved by an earlier run
        with self._lock:
            return isinstance(app_epoch, str) and app_epoch.lower() in self._epochs

    # ---------------------------------------------------------------- reading

    def _shell_reply(self, origin, token):
        return _request(origin, "/api/orchestration/shell", timeout=READ_TIMEOUT, limit=MAX_SHELL, headers={
            "Authorization": "Bearer " + token, "Accept": "application/json",
            "x-t3-orchestration-protocol": str(PROTOCOL)})

    def _read_shell(self, creds, generation=None):
        """(HTTP status, (projects, threads, environment id) or None). After a connection error
        the server file is read again once, in case the app came back on another port."""
        if generation is None:
            with self._lock:
                current = self._credentials()
                generation = self._auth_generation if (current and current["signin_id"] == creds["signin_id"]) else None
        server = self._usable_server()
        if server is None:
            raise Unreachable("refused")
        try:
            reply = self._shell_reply(server.origin, creds["read_token"])
        except Unreachable:
            self._forget_server()
            again = self._usable_server()
            if again is None or again.origin == server.origin:
                raise
            server, reply = again, self._shell_reply(again.origin, creds["read_token"])
        doc = _ok_json(reply)
        if doc is None or not isinstance(doc.get("projects"), list) or not isinstance(doc.get("threads"), list):
            return reply.status, None
        view = _project_facts(doc["projects"]), _thread_facts(doc["threads"]), server.env_id
        observe = None
        with self._lock:
            if generation is not None and self._auth_generation == generation:
                previous = self._last[1] if self._last and self._last[2] == server.env_id else {}
                now = int(time.time())
                for tid, facts in view[1].items():
                    seen, old = facts["observation"], previous.get(tid, {}).get("observation")
                    same = old and (old["state"], old["key"]) == (seen["state"], seen["key"])
                    if seen["state"] == "stopped" and old and old["state"] in ("working", "waiting"):
                        # The turn may have ended before its helpers, or before a blocking question was answered.
                        seen["since"] = max(seen["since"] or now, self._last_shell_at)
                    elif same:
                        seen["since"] = old["since"]
                    elif seen["state"] != "unknown" and not seen["since"]:
                        seen["since"] = now
                self._last, self._last_shell_at, observe = view, now, self.on_shell
        if observe:
            observe(view[1], server.env_id)
        return reply.status, view

    def observation(self, agent_id, env_id):
        with self._lock:
            if self._last and self._last[2] == env_id:
                facts = self._last[1].get(strip_agent_prefix(agent_id))
                if facts and not facts["archived"]:
                    return facts["observation"]
        return None

    def follow_view(self):
        """A single fresh shell read, without the card, conversation or link readers."""
        try:
            creds, generation = self._ready_credentials()
            _, threads, env_id = self._fresh_view(creds, generation)
            self._check_signin(creds, generation)
            return threads, env_id
        except _NotSent:
            return {}, None

    def _fresh_view(self, creds, generation=None):
        """The view for one send. _NotSent when it cannot be read: nothing was sent."""
        try:
            status, view = self._read_shell(creds, generation)
        except Unreachable:
            raise _NotSent("app_unavailable") from None
        if status in (401, 403):
            self._reject(creds)
            raise _NotSent("unauthorized")
        if view is None:
            raise _NotSent("app_unavailable")
        return view

    def collect(self, brain_roots=None, project_roots=None):
        """{windows, agents, links, warnings} for the map. When T3 Code cannot be read, the last good
        cards come back marked stale. `brain_roots` is filled as in repoprompt.collect."""
        creds, generation = self._credentials_with_generation()
        for _ in range(3):
            if creds is None:
                return {"windows": [], "agents": [], "links": [], "warnings": []}
            view, warnings = self._view_or_warnings(creds, generation)
            with self._lock:
                current, current_gen = self._credentials_with_generation()
                if current_gen == generation and (current is None or current["signin_id"] == creds["signin_id"]):
                    last, scope = self._last, self._question_scope(creds)
                    break
            creds, generation = current, current_gen   # that answer belongs to an earlier sign-in: read again
        else:   # the sign-in kept changing: nothing read here is current
            return {"windows": [], "agents": [], "links": [], "warnings": [UNREADABLE_WARNING] if creds else []}
        stale = view is None
        view = view or last
        launchable = not stale and REQUIRED_SCOPES <= _scopes(creds.get("send_scope"))
        windows, agents, links = self._cards(view, stale, brain_roots, self._known_talks(view[2]), can_launch=launchable) if view else ([], [], [])
        if view and project_roots is not None:
            for project in view[0]:
                if project.get("root"):
                    project_roots[WINDOW_PREFIX + project["id"]] = (project["root"],)
        if not stale and scope:
            self._add_questions(agents, view, scope)
        return {"windows": windows, "agents": agents, "links": links, "warnings": warnings}

    def _add_questions(self, agents, view, scope):
        """Put a reference to each question the map can answer on its card, without any of its text.

        When a question comes from a child/side-chat/workflow thread folded onto a parent card (D27),
        include verified `asking_thread_id` and `asking_env` so follow-ups target the asking thread.
        """
        _, threads, env_id = view
        with self._lock:
            answered = set(self._answered)   # T3 Code may still list one for a moment
        for agent in agents:
            facts = threads[agent["id"][len(AGENT_PREFIX):]]
            waiting = []
            for question in facts["questions"]:
                if _question_id(env_id, question) in answered:
                    continue
                entry = {"ref": self._question_ref(scope, env_id, facts, question), "created_at": _unix(question.created)}
                if question.thread != facts["id"]:
                    entry["asking_thread_id"] = AGENT_PREFIX + question.thread
                    entry["asking_env"] = env_id
                waiting.append(entry)
            if waiting:
                agent["t3_questions"] = waiting

    def live_question_info(self, ref):
        """Deadlock-free lookup of a currently live unanswered question ref from the last collected view."""
        if not isinstance(ref, str) or not ref:
            return None
        with self._lock:
            last, scope_pair = self._last, self._scope
            answered = set(self._answered)
        if not last or not scope_pair:
            return None
        _, threads, env_id = last
        scope = scope_pair[1]
        for facts in threads.values():
            for question in facts["questions"]:
                if _question_id(env_id, question) in answered:
                    continue
                if hmac.compare_digest(self._question_ref(scope, env_id, facts, question), ref):
                    return {
                        "agent": AGENT_PREFIX + facts["id"],
                        "asking_thread_id": AGENT_PREFIX + question.thread,
                        "asking_env": env_id,
                        "folded": question.thread != facts["id"],
                    }
        return None

    def _view_or_warnings(self, creds, generation):
        """(view or None, warnings) from one read of the map with this sign-in."""
        if self._needs_reconnect(creds):
            return None, [RECONNECT_WARNING]
        if time.monotonic() < self._pause_until:
            return None, [UNREADABLE_WARNING]
        try:
            status, view = self._read_shell(creds, generation)
        except Unreachable as error:
            if error.kind == "timeout":   # do not hold up every refresh of the map
                with self._lock:
                    if self._auth_generation == generation:
                        self._pause_until = time.monotonic() + SLOW_PAUSE
            # A closed app is a normal state that `status` reports, not a problem to warn about.
            return None, [UNREADABLE_WARNING] if self._process_alive() else []
        if status in (401, 403):
            self._reject(creds)   # does nothing when another sign-in has replaced this one
            return None, [RECONNECT_WARNING]
        return view, [] if view else [UNREADABLE_WARNING]

    @staticmethod
    def _cards(view, stale, brain_roots, talks, can_launch=False):
        projects, threads, env_id = view
        known = {project["id"] for project in projects}
        strays = OrderedDict.fromkeys(f["project"] for f in threads.values() if f["project"] not in known)
        windows = []
        for project in [*projects, *({"id": pid, "title": "Untitled project", "root": None} for pid in strays)]:
            window = {"id": WINDOW_PREFIX + project["id"], "name": project["title"], "count": 1,
                      "tab": None, "session": None, "host": HOST}
            if can_launch and project["id"] in known:
                window["can_launch"] = True
                window["project_id"] = project["id"]
                window["env"] = env_id
            folder = repo_folder(project["root"])
            if folder is not None:
                window["folder"] = folder
            found = []
            minibrains = minibrain_roots([project["root"]], found)
            if minibrains:
                window["minibrain"] = minibrains
                if brain_roots is not None:
                    for root in found:
                        brain_roots.setdefault(root, []).append(window["id"])
            windows.append(window)
        agents = [_card(facts, env_id, stale) for facts in threads.values()]
        # A subagent in another project than its parent stands in its own window, linked to it.
        links = [{"o": AGENT_PREFIX + owner, "t": AGENT_PREFIX + tid}
                 for owner, tid in sorted((facts["subagent_of"], facts["id"]) for facts in threads.values() if facts["away"])]
        ends = {end for link in links for end in link.values()}
        for agent in agents:
            agent["linked"] = agent["id"] in ends   # to its owner; a talk alone keeps no subagent unfolded
        return (windows, sorted(agents, key=lambda a: (a["ws"], a["name"].lower(), a["id"])),
                links + _talk_links(threads, talks))

    # ---------------------------------------------------------------- who wrote to whom

    def _known_talks(self, env_id):
        """A copy of what is known of the threads of this environment, from the file at first."""
        with self._lock:
            if self._talks_env != env_id:
                try:
                    doc = _parse(_read_file(self.talks_file, MAX_TALKS_FILE)[0])
                except (OSError, ValueError):
                    doc = None
                ours = isinstance(doc, dict) and doc.get("version") == 1 and doc.get("env") == env_id
                saved = doc.get("threads") if ours and isinstance(doc.get("threads"), dict) else {}
                found = {tid: _saved_talk(talk) for tid, talk in saved.items()}
                self._talks = {tid: talk for tid, talk in found.items() if talk}
                replies = doc.get("replies") if ours else None
                self._outlines = {}
                if isinstance(replies, dict):
                    for tid, value in replies.items():
                        known = _saved_outline(value)
                        if known and _raw_id(tid):
                            self._outlines[env_id, tid] = known
                self._talks_env, self._talks_skipped = env_id, {}
            return dict(self._talks)

    def _unread_talk(self, threads, env_id):
        """The next thread to read, or None: first one that received something, then one with older messages left;
        subagents after the others, as mostly their own parent writes to them. One that could not be read goes last."""
        talks = self._known_talks(env_id)
        waiting = []
        for tid, facts in threads.items():
            failed, waits = self._skipped(tid, facts["heard"])
            if facts["heard"] and not waits:
                received = tid not in talks or talks[tid]["heard"] != facts["heard"]
                if received or talks[tid]["next"] is not None:
                    waiting.append((failed, not received, facts["subagent_of"] is not None, tid))
        return min(waiting)[-1] if waiting else None

    def _skipped(self, key, state):
        """(whether T3 Code could not read this as it is now, whether to wait before the next try)."""
        known, again, _ = self._talks_skipped.get(key, (None, 0.0, 0.0))
        failed = known is not None and known == state
        return failed, failed and time.monotonic() < again

    def _skip(self, go, key, state, refused):
        """T3 Code could not read this. When it `refused`, it will say so again, until the state changes."""
        with self._lock:
            if self._talks_go is go:
                before, _, wait = self._talks_skipped.get(key, (None, 0.0, 0.0))
                wait = math.inf if refused else min(2 * wait, TALK_RETRY_MAX) if before == state else TALK_RETRY
                self._talks_skipped[key] = state, time.monotonic() + wait, wait

    def follow_talks(self):
        """Read in the background who wrote to the threads of the last view, and what was replied to the user. Returns at once;
        what it finds is in the next collect() and outline(). With nothing new, it asks nothing of T3 Code."""
        with self._lock:
            if (self._last is None or self._talks_go or time.monotonic() < self._talks_after
                    or (self._unread_reply(*self._last[1:]) is None and self._unread_talk(*self._last[1:]) is None
                        and self._unread_reply(*self._last[1:], older={}) is None)):
                return
            self._talks_go = go = object()
            threading.Thread(target=self._read_talks, args=(go, *self._last[1:]), daemon=True).start()

    def _forget_talks(self):
        """Nothing of one sign-in is left to the next. The caller holds _talks_lock and _lock, so no save can follow."""
        self._talks, self._talks_env, self._talks_skipped = {}, None, {}
        self._talks_go, self._talks_after = None, 0.0
        self._wanted, self._outlines = {}, {}
        self._words.clear()
        self._queued_runs.clear()
        self._stop_done.clear()
        self._promote_done.clear()
        try:
            os.unlink(self.talks_file)
        except OSError:
            pass

    def _read_talks(self, go, threads, env_id):
        began, pause, changed, generation = time.monotonic(), TALK_PAUSE, False, None
        try:
            creds, generation = self._ready_credentials()
            pages = {}
            for _ in range(TALK_READS):
                if self._talks_go is not go or time.monotonic() - began > TALK_SECONDS:
                    break
                tid = self._unread_reply(threads, env_id)
                older = tid is None
                if older:
                    tid = self._unread_talk(threads, env_id)
                    if tid is not None:
                        changed = self._read_talk(go, creds, generation, env_id, tid, threads[tid]["heard"]) or changed
                        continue
                    tid = self._unread_reply(threads, env_id, older=pages)
                    if tid is None:
                        break
                changed = self._read_replies(go, creds, generation, env_id, tid, threads[tid]["run"], older) or changed
                pages[tid] = pages.get(tid, 0) + 1
        except _NotSent:
            if generation in (None, self._auth_generation):   # else only the sign-in was renewed meanwhile
                pause = TALK_RETRY
        finally:
            if changed:
                self._save_talks(go, threads, env_id)
            with self._lock:
                if self._talks_go is go:
                    self._talks_go, now = None, time.monotonic()
                    self._talks_after = now + max(pause, 3 * (now - began))   # at most a quarter of the time is spent reading

    def _read_talk(self, go, creds, generation, env_id, tid, heard):
        """Read one page of who wrote to a thread: the newest one after it received something, else the one before
        the last. Whether it could be read. _NotSent when T3 Code did not answer."""
        old = self._known_talks(env_id).get(tid) or {"heard": None, "next": None, "until": 0, "top": 0, "from": {}}
        newest = old["heard"] != heard
        arguments = {"threadId": tid, "view": "messages", "limit": 100, "maxCharsPerItem": 1}
        if not newest:
            arguments["beforePosition"] = old["next"]
        message = self._read_thread(creds, generation, env_id, arguments)
        try:
            found, oldest, top, earlier = _senders(message)
        except _NotSent as refusal:
            self._skip(go, tid, heard, refusal.code in REFUSALS.values())
            if message is None:
                raise
            return False
        until, back = old["until"], earlier
        if newest and earlier is not None and oldest is not None and oldest < old["top"]:
            back = old["next"]   # it reaches what was read before: go on from there
        elif newest and old["next"] is None:
            until = old["top"]
        elif not newest and earlier is not None and (earlier >= old["next"] or (oldest is not None and oldest < until)):
            back = None
        senders = {sender: max(found.get(sender, 0), old["from"].get(sender, 0)) for sender in {*found, *old["from"]}}
        with self._lock:
            if self._talks_go is not go:   # a disconnect or another sign-in came first
                return False
            self._talks[tid] = {"heard": heard, "next": back, "until": until, "top": max(top, old["top"]), "from": senders}
            self._talks_skipped.pop(tid, None)
        return True

    def _save_talks(self, go, threads, env_id):
        with self._talks_lock:
            with self._lock:   # not held while writing, as the cards need it
                if self._talks_go is not go:
                    return
                self._talks = talks = {tid: talk for tid, talk in self._talks.items() if tid in threads}
                wanted = self._wanted
                replies = {tid: {k: known[k] for k in ("run", "since", "parts", "ends")}
                           for (env, tid), known in self._outlines.items() if env == env_id and tid in threads and (env, tid) in wanted}
            try:
                # A heading can be ordinary prose. Only write ids the map can resolve for this agent.
                for tid, reply in replies.items():
                    find = finder(wanted[env_id, tid][3])
                    reply["parts"] = [{**part, "messages": [{**m, "text": bare(m, find)} for m in part["messages"]]}
                                      for part in reply["parts"]]
                os.makedirs(os.path.dirname(self.talks_file), mode=0o700, exist_ok=True)
                doc = {"version": 1, "env": env_id, "threads": talks, "replies": {}}
                # Keep whole outlines only. A long conversation must not prevent saving all the others and the links.
                def size(value):
                    return len(json.dumps(value, ensure_ascii=False).encode("utf-8"))

                left = MAX_TALKS_FILE - size(doc) - 1
                for cost, tid in sorted((size({tid: reply}), tid) for tid, reply in replies.items()):
                    if cost > left:
                        break
                    doc["replies"][tid] = replies[tid]
                    left -= cost
                replace_json(self.talks_file, doc, MAX_TALKS_FILE, indent=None,
                             prefix=".t3code-", too_large="too many links or replies")
            except (OSError, ValueError):
                pass   # they are read again after a restart

    # ---------------------------------------------------------------- what was replied to the user

    def want_replies(self, rows, watched=()):
        """Which conversations follow_talks() reads for the user: active/open/awaited/following topics (priority 0)
        and settled/closed topics on open sessions (priority 1) so late replies still wake them on turn changes
        even when Chat is not open."""
        wanted = {}

        def want(key, since, active, question=False):
            first, priority, back, names = wanted.get(key, (since, 1, math.inf, set()))
            if question and active and since:
                back = min(back, since)
            wanted[key] = min(first, since), min(priority, 0 if active else 1), back, names

        for row in rows:
            if "env" not in row:
                continue
            key = row["env"], strip_agent_prefix(row["agent"])
            if "disposition" in row:
                active = bool(row.get("awaited") or row["disposition"] == "following")
            else:
                active = bool(row.get("awaited") or not row.get("closed"))
            waiting = row.get("_waiting_since")
            want(key, waiting or row.get("asked") or 0, active or bool(waiting),
                 question=bool(waiting) or row.get("disposition") != "settled")
            if row.get("thread"):
                wanted[key][3].add(row["thread"])
        for env_id, session_id, since, active in watched:
            if not env_id or not is_session_id(session_id):
                continue
            want((env_id, strip_agent_prefix(session_id)), since or 0, active)
        self._wanted = wanted

    def _unread_reply(self, threads, env_id, older=None):
        """New turns first. With page counts in `older`, look only for unfinished active conversations."""
        waiting, now = [], time.monotonic()
        for key, (since, prio, back, _) in self._wanted.items():
            facts, known = threads.get(key[1]) if key[0] == env_id else None, self._outlines.get(key)
            if not facts:
                continue
            if known:
                if facts["run"][0] and not known["run"][0] and now - known["seen"] < TALK_RETRY:
                    known["run"] = facts["run"]   # a turn began, and no other can have ended unseen
                if known["run"] == facts["run"]:
                    known["seen"] = now
            failed, waits = self._skipped(key, facts["run"])
            if waits:
                continue
            if older is None:
                if not known or known["run"] != facts["run"] or since < known["since"]:
                    waiting.append((failed, prio, key[1]))
            elif known and older.get(key[1], 0) < REPLY_PAGES and _needs_earlier(known, back):
                waiting.append((failed, older.get(key[1], 0), key[1]))
        return min(waiting)[-1] if waiting else None

    def _read_replies(self, go, creds, generation, env_id, tid, run, older):
        """Read one page without keeping the words. _NotSent when T3 Code did not answer."""
        key = env_id, tid
        spec, old = self._wanted.get(key), self._outlines.get(key, {})
        if not spec or older and (not old or spec[2] == math.inf):
            return False
        # Never later than before, so that a reply on a card that is closed by now stays known.
        since = min(spec[0], old.get("since", math.inf))
        parts = old.get("parts", [])
        cursor = parts[0]["next"] if older else None
        try:
            (messages, before, ended), _ = self._read_page(creds, generation, env_id, tid, cursor)
        except _NotSent as refusal:
            refused = refusal.code in REFUSALS.values()
            if self._auth_generation == generation:
                self._skip(go, key, run, refused)
            if not refused:
                raise
            return False
        for message in messages:
            strip_words(message)
            message.pop("sender", None)
        parts = _reply_parts(parts, older, messages, before)
        ends = old.get("ends", {})
        ends = {**ended, **ends} if older else {**{k: v for k, v in ends.items() if v}, **ended}
        turns = _reply_turns(parts, ends, since)
        with self._lock:
            if self._talks_go is not go:
                return False
            self._outlines[key] = {"parts": parts, "ends": ends, "since": since, "turns": turns, "run": run, "seen": time.monotonic()}
            self._talks_skipped.pop(key, None)
        return True

    def outline(self, session_id, env_id):
        """(what a thread said, without the words, as of the last turn that ended; whether it can have gone on): see threads.py."""
        key = env_id, strip_agent_prefix(session_id)
        with self._lock:
            facts = self._last[1].get(key[1]) if self._last and self._last[2] == env_id else None
            known = self._outlines.get(key)
            turns = known["turns"] if known else ()
            failed = facts and self._skipped(key, facts["run"])[0]
            spec = self._wanted.get(key)
            refused = failed and self._talks_skipped[key][1] == math.inf
            if turns and facts and not refused and _needs_earlier(known, spec[2] if spec else known["since"]):
                turns = [{**turns[0], "reading_back": True}, *turns[1:]]
            return turns, bool(facts and (facts["run"][0] or not failed and (not known or known["run"] != facts["run"])))

    def _read_thread(self, creds, generation, env_id, arguments):
        """The reply to one t3_thread_read, or None. One runs at a time."""
        with self._reading:
            return self._call_tool(self._chat_server(env_id).origin, creds, generation, "t3_thread_read", arguments,
                                   lambda: self._check_signin(creds, generation))

    def remember_user(self, env_id, tid, message_id, text):
        """Only a successful send from the page calls this. A replay cannot replace the original hash."""
        if not _raw_id(message_id) or not is_map_message(text) or os.path.islink(self.sent_file):
            return
        try:
            if not os.path.exists(self.sent_file):
                os.close(os.open(self.sent_file, os.O_CREAT | os.O_WRONLY | os.O_NOFOLLOW, 0o600))
            with closing(sqlite3.connect(self.sent_file)) as db, db:
                db.execute("CREATE TABLE IF NOT EXISTS sent (env, thread, message, at, digest, PRIMARY KEY(env, message))")
                db.execute("INSERT OR IGNORE INTO sent VALUES (?, ?, ?, ?, ?)",
                           (env_id, tid, message_id, int(time.time()), _digest(text)))
        except (sqlite3.Error, OSError):
            pass   # already delivered, but we can't vouch for it

    def _chat_page(self, page, env_id, tid, *, display_tags=False):
        ids = [i["messageId"] for i in page["items"] if isinstance(i, dict) and _map_item(i)
               and is_map_message(i.get("text")) and _raw_id(i.get("messageId"))]
        sent = {}
        if ids and os.path.isfile(self.sent_file) and not os.path.islink(self.sent_file):
            try:
                with closing(sqlite3.connect(self.sent_file)) as db:
                    sent = dict(db.execute("SELECT message, digest FROM sent WHERE env=? AND thread=? AND message IN (%s)"
                                           % ",".join("?" for _ in ids), (env_id, tid, *ids)))
            except sqlite3.Error:
                pass   # leave the label visible
        return _chat_page_from_doc(page, sent, display_tags=display_tags)

    def _message_pages(self, env_id, tid):
        """Read the original items, without display changes or a conversation cache."""
        creds, generation = self._ready_credentials()
        args = {"threadId": tid, "view": "messages", "limit": 100, "maxCharsPerItem": MAX_CHAT_TEXT}
        while True:
            page = _conversation(self._read_thread(creds, generation, env_id, args))
            self._check_signin(creds, generation)
            self._chat_server(env_id)
            thread = page.get("thread")
            if isinstance(thread, dict) and thread.get("id", tid) != tid:
                raise _NotSent("closed_or_missing")
            yield [item for item in page["items"] if isinstance(item, dict)]
            before = _earlier(page)
            if before is None or before >= args.get("beforePosition", math.inf):
                return
            args["beforePosition"] = before

    def sent_by_user(self, message_id):
        """Only a matching item in its original environment and thread can confirm a send."""
        server = self._usable_server()
        if server and _raw_id(message_id) and os.path.isfile(self.sent_file) and not os.path.islink(self.sent_file):
            try:
                with closing(sqlite3.connect(self.sent_file)) as db:
                    row = db.execute("SELECT thread, at, digest FROM sent WHERE env=? AND message=?",
                                     (server.env_id, message_id)).fetchone()
                if row:
                    tid, at, digest = row
                    for items in self._message_pages(server.env_id, tid):
                        for item in items:
                            if item.get("messageId") == message_id and _map_item(item):
                                if _digest(item["text"]) != digest:
                                    return {"status": "changed"}
                                return {"status": "yes", "at": at, "agent": AGENT_PREFIX + tid}
            except (sqlite3.Error, _NotSent, UnicodeError):
                pass
        return {"status": "unknown"}

    def notice_received(self, target, text, request_id, since):
        """Check the queue first: a message can move from there into the thread while we look.
        None means a failed read, or a cut-short match that needs another look after it leaves the queue."""
        env, tid = target["env_id"], strip_agent_prefix(target["id"])
        try:
            creds, generation = self._ready_credentials()
            reply = self._call_tool(self._chat_server(env).origin, creds, generation, "t3_queue", {
                "action": "list", "threadId": tid, "limit": 50,
            }, lambda: self._check_signin(creds, generation))
            kind, value = _tool_result(reply)
            queue = value.get("items") if kind == "ok" and isinstance(value, dict) else None
            # A full page cannot prove that an older entry isn't still waiting beyond it.
            unclear = not isinstance(queue, list) or len(queue) >= 50
            for entry in queue if isinstance(queue, list) else ():
                queued = entry.get("text") if isinstance(entry, dict) else None
                if queued == text and not entry.get("truncated"):
                    return True
                if not isinstance(queued, str) or (entry.get("truncated") and text.startswith(queued)):
                    unclear = True
            suffix = ":thread-send:" + request_id
            for items in self._message_pages(env, tid):
                if any(isinstance(i.get("messageId"), str) and i["messageId"].endswith(suffix) for i in items):
                    return True
                if any((_unix(i.get("updatedAt")) or since) < since for i in items):
                    break
            return None if unclear else False
        except _NotSent:
            return None

    def _read_page(self, creds, generation, env_id, tid, before):
        arguments = {"threadId": tid, "view": "messages", "limit": 100, "maxCharsPerItem": MAX_CHAT_TEXT,
                     **({"runLimit": 10} if before is None else {"beforePosition": before})}
        message = self._read_thread(creds, generation, env_id, arguments)
        if message is None:
            raise _NotSent("app_unavailable")
        page = _conversation(message)
        return self._chat_page(page, env_id, tid), _active_run_meta(page) if before is None else None

    def _read_back(self, creds, generation, env_id, tid, known, since, pages):
        """Read a card's words back to the known messages or the turn at `since`, within its page limit.
        `back` tells the card how far the messages reach when that is not the beginning."""
        if not known or since < known["since"]:
            known = {"messages": [], "ends": {}, "since": since, "back": None}
        kept = {message["id"]: n for n, message in enumerate(known["messages"])}
        found, ends, back, before, active = {}, {}, None, None, (None, None, False)
        for _ in range(pages):
            (messages, before, ended), meta = self._read_page(creds, generation, env_id, tid, before)
            if meta:
                active = meta
            found, ends = {**{message["id"]: message for message in messages}, **found}, {**ended, **ends}
            joins = next((kept[message["id"]] for message in messages if message["id"] in kept), None)
            if joins is not None:
                found, back = {**{message["id"]: message for message in known["messages"][:joins]}, **found}, known["back"]
                break
            messages = list(found.values())
            back = messages[0]["at"] if messages and before is not None else None
            if before is None or _begin(messages, since):
                break
        ends = {**{run: end for run, end in known["ends"].items() if end}, **ends}   # one that is not listed any more has ended
        return {"messages": list(found.values()), "ends": ends, "since": known["since"], "back": back, "active": active}

    # ---------------------------------------------------------------- signing in

    def _run_cli(self, command, *args):
        """Run the app's own command. Its output can hold a token: it is only returned, never logged.

        `--base-dir` belongs to each full command, such as `auth session issue`: `t3` refuses it before `auth`.
        """
        env = {key: value for key, value in os.environ.items() if key != "T3CODE_HOME"}
        try:
            result = subprocess.run([self.cli, *command, "--base-dir", self.data_dir, *args], stdin=subprocess.DEVNULL,
                                    capture_output=True, timeout=CLI_TIMEOUT, check=False, env=env)
        except (OSError, subprocess.SubprocessError):
            raise SignInError("cli_failed") from None
        if result.returncode != 0:
            raise SignInError("cli_failed")
        return result.stdout

    def _revoke_read(self, session_id):
        if not _argument(session_id):
            return False
        try:
            self._run_cli(("auth", "session", "revoke"), session_id)
        except SignInError:
            return False
        return True

    @staticmethod
    def _revoke_send(origin, token):
        try:
            return 200 <= _post_form(origin, "/oauth/mcp/revoke", {"token": token}).status < 300
        except Unreachable:
            return False

    def _issue_read(self):
        doc = _parse(self._run_cli(("auth", "session", "issue"), "--scope", READ_SCOPE, "--json"))
        doc = doc if isinstance(doc, dict) else {}
        session, expires = doc.get("sessionId"), _unix(doc.get("expiresAt"))
        if (not _argument(session) or not _secret(doc.get("token")) or expires is None
                or READ_SCOPE not in _scopes(doc.get("scopes"))):
            self._revoke_read(session)
            raise SignInError("read_signin_failed")
        return {"session": session, "token": doc["token"], "expires": _iso(expires)}

    @staticmethod
    def _start_flow(origin, callback_port):
        """Register this map as a client and prepare one authorization request."""
        if type(callback_port) is not int or not 1 <= callback_port <= 65535:
            raise SignInError("signin_failed")
        redirect = "http://127.0.0.1:%d/t3" % callback_port
        doc = _ok_json(_post_json(origin, "/oauth/mcp/register",
                                  {"client_name": "Agents Map", "redirect_uris": [redirect]}))
        if doc is None or not _secret(doc.get("client_id")):
            raise SignInError("signin_failed")
        verifier, state = secrets.token_urlsafe(48), secrets.token_urlsafe(32)
        challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode("ascii")).digest()).rstrip(b"=").decode("ascii")
        return {"origin": origin, "verifier": verifier, "auth": {
            "response_type": "code", "client_id": doc["client_id"], "redirect_uri": redirect, "state": state,
            "code_challenge": challenge, "code_challenge_method": "S256", "resource": origin + "/mcp"}}

    def _approve(self, flow):
        """Approve the request with a one-minute pairing code from the app's command; returns the auth code."""
        scopes = [part for scope in SCOPE_ORDER for part in ("--scope", scope)]
        doc = _parse(self._run_cli(("auth", "pairing", "create"), "--ttl", "1m", "--json", *scopes))
        credential = doc.get("credential") if isinstance(doc, dict) else None
        if not _secret(credential):
            raise SignInError("signin_failed")
        reply = _post_json(flow["origin"], "/oauth/mcp/decision", {
            "authorization": flow["auth"],
            "decision": {"_tag": "pairing-code", "access": LEVEL, "code": credential}})
        if reply.status in (404, 405, 501):
            raise SignInError("decision_unsupported")
        doc = _ok_json(reply)
        return self._redirect_code(flow, doc.get("redirectTo") if doc else None)

    @staticmethod
    def _redirect_code(flow, target):
        """The code in a redirect back to this map. The address is only read, never opened."""
        try:
            url = urllib.parse.urlsplit(target if isinstance(target, str) else "")
            query = urllib.parse.parse_qs(url.query, keep_blank_values=True, max_num_fields=20)
        except ValueError:
            raise SignInError("signin_failed") from None
        wanted = urllib.parse.urlsplit(flow["auth"]["redirect_uri"])
        if (url.scheme, url.netloc, url.path, url.fragment) != (wanted.scheme, wanted.netloc, wanted.path, ""):
            raise SignInError("signin_failed")
        if "error" in query:
            raise SignInError("denied")
        if not _same_state(flow, query):
            raise SignInError("state_mismatch")
        code = _single(query, "code")
        if not _secret(code):
            raise SignInError("signin_failed")
        return code

    def _exchange(self, flow, code):
        auth = flow["auth"]
        doc = _ok_json(_post_form(flow["origin"], "/oauth/mcp/token", {
            "grant_type": "authorization_code", "code": code, "redirect_uri": auth["redirect_uri"],
            "client_id": auth["client_id"], "code_verifier": flow["verifier"], "resource": auth["resource"]}))
        if doc is None or not _secret(doc.get("access_token")):
            raise SignInError("code_refused")
        token, scopes, lifetime = doc["access_token"], _scopes(doc.get("scope")), doc.get("expires_in")
        if type(lifetime) not in (int, float) or not 0 < lifetime <= 10 * 366 * 24 * 3600:
            lifetime = DEFAULT_LIFETIME
        send = {"token": token, "scope": " ".join(sorted(scopes)), "client": auth["client_id"],
                "expires": _iso(time.time() + lifetime)}
        if not REQUIRED_SCOPES <= scopes:
            self._revoke_send_or_note(flow["origin"], send)
            raise SignInError("insufficient_scope")
        return send

    def _finish_signin(self, flow, read, code, *, expected=None, manual_renew=False):
        """Trade the code for the send token, save the new sign-in, then revoke the one it replaces.
        `manual_renew`: the user approved it on T3 Code's page, and will have to again."""
        send, signin_id = self._exchange(flow, code), str(uuid.uuid4())
        with self._swap_lock:
            try:
                old = self._install({
                    "version": 1, "signin_id": signin_id,
                    "read_token": read["token"], "read_session_id": read["session"], "read_expires_at": read["expires"],
                    "send_token": send["token"], "send_expires_at": send["expires"], "send_scope": send["scope"],
                    "client_id": send["client"], "level": LEVEL, "connected_at": _iso(time.time()),
                    "manual_renew": manual_renew, "old_access_until": None,
                }, expected=expected)
            except (OSError, ValueError):
                self._revoke_send_or_note(flow["origin"], send)
                raise SignInError("not_saved") from None
            except SignInError:
                self._revoke_send_or_note(flow["origin"], send)
                raise
            try:
                if old:
                    self._revoke_send(flow["origin"], old["send_token"])
                    self._revoke_read(old.get("read_session_id"))
                    if self._both_refused(flow["origin"], old):
                        self._old_access_removed(signin_id, old)
            finally:
                with self._lock:
                    self._settling = None

    def _signin_server(self):
        self._forget_server()   # the user just asked: look now
        server = self._server()
        if server is None:
            raise SignInError("not_running" if os.path.isdir(self.data_dir) else "not_installed")
        if not server.protocol_ok:
            raise SignInError("protocol_mismatch")
        if not self._cli_available():
            raise SignInError("cli_unavailable")
        return server

    def _signin(self, callback_port, *, expected=None):
        """The whole sign-in without a browser. Whatever goes wrong, what was issued here is revoked, or noted."""
        server = self._signin_server()
        if expected is not None:   # looking for the app takes time: ask for no token that is no longer wanted
            self._check_renewable(expected)
        read = self._issue_read()
        try:
            flow = self._start_flow(server.origin, callback_port)
            self._finish_signin(flow, read, self._approve(flow), expected=expected)
        except BaseException:
            self._revoke_or_note(read)
            raise

    def _exclusive(self, work, done, wait=0):
        """Run one sign-in step; every problem becomes a fixed word."""
        if not self._signin_lock.acquire(timeout=wait):
            return {"status": "error", "error": "busy"}
        try:
            return work() or {"status": done}
        except SignInError as error:
            status = "fallback_available" if error.code == "decision_unsupported" else "error"
            return {"status": status, "error": error.code}
        except Unreachable:
            self._forget_server()
            return {"status": "error", "error": "not_running"}
        except Exception:   # its text could hold a reply
            return {"status": "error", "error": "signin_failed"}
        finally:
            self._signin_lock.release()

    def connect(self, callback_port):
        def work():
            self._drop_pending()
            self._clear_fallback_error()
            self._signin(callback_port)
        return self._exclusive(work, "connected")

    def start_fallback_connect(self, callback_port):
        """Prepare a sign-in the user approves on T3 Code's own page."""
        def work():
            self._drop_pending()
            self._clear_fallback_error()
            server = self._signin_server()
            read = self._issue_read()
            try:
                flow = self._start_flow(server.origin, callback_port)
            except BaseException:
                self._revoke_or_note(read)
                raise
            with self._lock:
                self._pending = {"flow": flow, "read": read, "until": time.monotonic() + PENDING_SECONDS}
            return {"status": "authorize", "authorize_url":
                    server.origin + "/oauth/mcp/authorize?" + urllib.parse.urlencode(flow["auth"])}
        return self._exclusive(work, "authorize")

    def cancel_fallback_connect(self):
        """Forget the browser sign-in that waits for its callback, which is refused from then on.
        A saved sign-in stays as it is."""
        def work():
            confirmed = self._drop_pending()
            self._clear_fallback_error()
            return {"status": "cancelled", "confirmed": confirmed, "t3": self.status()}
        return self._exclusive(work, "cancelled")

    def finish_fallback_callback(self, query_params):
        """The browser came back from T3 Code's page. Only the matching state uses up the
        waiting sign-in, so a stray or forged request cannot cancel it or leave a problem in status()."""
        def work():
            with self._lock:
                pending = self._pending
            if pending is None:
                raise SignInError("no_pending_signin")
            if time.monotonic() >= pending["until"]:
                self._drop_pending(only_expired=True)
                raise SignInError("signin_expired")
            if not _same_state(pending["flow"], query_params):
                raise SignInError("state_mismatch")
            with self._lock:
                self._pending, self._finishing = None, True
            flow, read = pending["flow"], pending["read"]
            problem = None
            try:
                if "error" in query_params:
                    raise SignInError("denied")
                code = _single(query_params, "code")
                if not _secret(code):
                    raise SignInError("signin_failed")
                self._forget_server()
                server = self._usable_server()
                if server is None or server.origin != flow["origin"]:
                    raise SignInError("not_running")
                self._finish_signin(flow, read, code, manual_renew=True)
            except BaseException as error:   # the same words _exclusive answers with
                problem = (error.code if isinstance(error, SignInError) else
                           "not_running" if isinstance(error, Unreachable) else "signin_failed")
                self._revoke_or_note(read)
                raise
            finally:
                with self._lock:
                    self._finishing, self._fallback_error = False, problem
        return self._exclusive(work, "connected", wait=30)   # the code cannot be asked for twice

    def _drop_pending(self, only_expired=False):
        """False when T3 Code did not confirm that the waiting sign-in's read access was removed, which is
        then noted. Needs _signin_lock, or a disconnect ending meanwhile could remove that note."""
        with self._lock:
            pending = self._pending
            if pending is None or (only_expired and time.monotonic() < pending["until"]):
                return True
            self._pending = None
            if only_expired:
                self._fallback_error = "signin_expired"
        return self._revoke_or_note(pending["read"])

    def _revoke_or_note(self, read):
        """Remove the read access of a sign-in that ended. When T3 Code does not confirm that, False, and it is noted."""
        return self._revoke_read(read["session"]) or self._note_unconfirmed(read["expires"])

    def _revoke_send_or_note(self, origin, send):
        """The same for its send access."""
        return self._revoke_send(origin, send["token"]) or self._note_unconfirmed(send["expires"])

    def _note_unconfirmed(self, expires):
        """Add access that may still work to the note, which keeps the latest time; always False."""
        with self._lock:
            self._note_left_access(_latest(self._left_access(), expires))
        return False

    def _clear_fallback_error(self):
        with self._lock:
            self._fallback_error = None

    # ---------------------------------------------------------------- renewing and signing out

    def _renewal_candidate(self):
        """(auth_generation, signin_id) when a sign-in is due for renewal, else None."""
        with self._lock:
            creds = self._credentials()
            if (creds is None or self._needs_reconnect(creds) or self._renews_by_hand(creds)
                    or time.monotonic() < self._renew_after):
                return None
            if min(_unix(creds["read_expires_at"]), _unix(creds["send_expires_at"])) > time.time() + RENEW_WINDOW:
                return None
            if self.in_flight_sends or self._uncertain(creds):
                return None
            return self._auth_generation, creds["signin_id"]

    def _renewal_due(self):
        return self._renewal_candidate() is not None

    def renew_if_due(self, callback_port):
        """Replace a sign-in in its last week. True when it was renewed."""
        if self._signin_lock.locked() or not self._renew_lock.acquire(blocking=False):
            return False
        try:
            expected = self._renewal_candidate()
            if expected is None or self._usable_server() is None:
                return False
            try:
                self._signin(callback_port, expected=expected)
                return True
            except SignInError as error:
                if error.code != "auth_changed":
                    unsupported = error.code == "decision_unsupported"   # only the browser route works there
                    with self._lock:
                        if self._auth_generation == expected[0]:
                            self._renew_after = math.inf if unsupported else time.monotonic() + RENEW_BACKOFF
            except Unreachable:
                self._forget_server()
                with self._lock:
                    if self._auth_generation == expected[0]:
                        self._renew_after = time.monotonic() + RENEW_BACKOFF
            except Exception:
                with self._lock:
                    if self._auth_generation == expected[0]:
                        self._renew_after = time.monotonic() + RENEW_BACKOFF
            return False
        finally:
            self._renew_lock.release()

    def maintain(self, callback_port):
        """Called often by the server loop: cheap, with any real work on its own thread."""
        now = time.monotonic()
        if now < self._maintain_after:
            return
        self._maintain_after = now + MAINTAIN_SECONDS
        with self._lock:
            for key in [key for key, words in self._words.items() if now - words["used"] > CARD_SECONDS]:
                del self._words[key]
        pending = self._pending
        if (pending and now >= pending["until"]) or self._renewal_due():
            threading.Thread(target=self._maintain, args=(callback_port,), daemon=True).start()

    def _maintain(self, callback_port):
        if self._signin_lock.acquire(blocking=False):   # otherwise the next pass looks again
            try:
                self._drop_pending(only_expired=True)
            finally:
                self._signin_lock.release()
        self.renew_if_due(callback_port)

    def disconnect(self):
        """Revoke both tokens and forget them. `confirmed` says T3 Code now refuses both, and no access
        of a browser sign-in still waiting or of a replaced sign-in may remain; the saved sign-in is
        deleted either way, and only the time until which such access may work is kept. Only while
        T3 Code does not answer and could still accept a token, nothing changes: the tokens are
        needed to revoke them later."""
        if not self._signin_lock.acquire(timeout=90):
            return {"status": "error", "error": "busy"}
        try:
            refused, unlink_error = False, None
            with self._swap_lock:   # a renewal that has just swapped first removes what it replaced
                self._forget_server()
                server, silent = self._server(), None
                if server is None and os.path.isdir(self.data_dir):
                    silent = "app_unresponsive" if self._process_alive() else "app_closed"
                with self._talks_lock, self._lock:   # decided and deleted in one step, on the sign-in saved now
                    creds = self._credentials()
                    if creds and silent and max(_unix(creds["read_expires_at"]), _unix(creds["send_expires_at"])) > time.time():
                        return {"status": "error", "error": silent}
                    self._auth_generation += 1
                    self._last = self._mcp = self._rejected = self._scope = None
                    self._forget_talks()
                    self._pause_until = self._renew_after = 0.0
                    pending, self._pending = self._pending, None
                    known = _latest(self._left_access(), creds.get("old_access_until") if creds else None)
                    waiting = pending["read"]["expires"] if pending else None
                    own = (creds["read_expires_at"], creds["send_expires_at"]) if creds else ()
                    # Before the sign-in goes: a map that quits during the slow steps below still knows what was left.
                    self._note_left_access(_latest(known, waiting, *own))
                    noted = self._note_identity()
                    self._settling = (None, known)
                    try:
                        os.unlink(self.file)
                    except FileNotFoundError:
                        pass
                    except OSError as error:
                        unlink_error = error
            try:
                self._clear_fallback_error()
                if pending is None or self._revoke_read(pending["read"]["session"]):
                    waiting = None
                if creds and server:
                    self._revoke_send(server.origin, creds["send_token"])
                    self._revoke_read(creds.get("read_session_id"))
                    refused = self._both_refused(server.origin, creds)
                if refused or unlink_error is not None:   # gone, or still saved with its own times
                    own = ()
                with self._lock:
                    if self._note_identity() != noted:   # written meanwhile, about other access
                        known = _latest(known, self._left_access())
                    self._note_left_access(_latest(known, waiting, *own))
                confirmed = refused and waiting is None and known is None
            finally:
                with self._lock:
                    self._settling = None
            if unlink_error is not None:
                return {"status": "error", "error": "not_deleted"}
            return {"status": "disconnected", "confirmed": confirmed}
        finally:
            self._signin_lock.release()

    def _both_refused(self, origin, creds):
        try:
            return (self._shell_reply(origin, creds["read_token"]).status == 401
                    and self._mcp_post(origin, creds["send_token"], _initialize(self._next_rpc_id())).status == 401)
        except Unreachable:
            return False

    # ---------------------------------------------------------------- sending

    def _next_rpc_id(self):
        with self._lock:
            self._rpc_id += 1
            return self._rpc_id

    @staticmethod
    def _mcp_post(origin, token, message, session=None):
        headers = {"Authorization": "Bearer " + token, "Content-Type": "application/json",
                   "Accept": "application/json, text/event-stream"}
        if session:
            headers.update({"Mcp-Session-Id": session, "MCP-Protocol-Version": MCP_VERSION})
        wanted = message.get("id")
        limit = MAX_CHAT_REPLY if message.get("params", {}).get("name") == "t3_thread_read" else MAX_REPLY
        return _request(origin, "/mcp", data=json.dumps(message).encode("utf-8"), headers=headers, timeout=SEND_TIMEOUT, limit=limit,
                        until=lambda raw: wanted is None or _stream_message(raw, wanted) is not None)

    def _open_mcp(self, origin, creds):
        """The handshake; returns the MCP session id, if the server uses one. It carries no
        message, so whatever goes wrong here the message was not sent."""
        session = None
        init_id = self._next_rpc_id()
        for message in (_initialize(init_id), {"jsonrpc": "2.0", "method": "notifications/initialized"}):
            try:
                reply = self._mcp_post(origin, creds["send_token"], message, session)
            except Unreachable:
                self._forget_server()
                raise _NotSent("app_unavailable") from None
            if reply.status in (401, 403):
                self._reject(creds)
                raise _NotSent("unauthorized")
            if not 200 <= reply.status < 300:
                raise _NotSent("app_unavailable")
            if "id" in message:
                answer = _rpc_message(reply, message["id"])
                if not answer or "error" in answer:
                    raise _NotSent("app_unavailable")
                value = reply.headers.get("Mcp-Session-Id")
                session = value if _secret(value) else None
        return session

    def _call_tool(self, origin, creds, generation, name, arguments, before, *, repeat=True):
        """The JSON-RPC reply to one tool call, or None when its outcome is unknown. `before` runs just
        ahead of each request that carries the call. `generation` is the auth generation `creds` were
        read at. `repeat`: make the call again in a new MCP session when T3 Code lost this one."""
        key = (origin, creds["signin_id"])
        call_id = None
        for attempt in range(2):
            with self._lock:
                session = self._mcp[1] if self._mcp and self._mcp[0] == key else None
            if session is None:
                session = self._open_mcp(origin, creds)
                with self._lock:   # a sign-in that ended during the handshake sends nothing and leaves nothing behind
                    if self._needs_reconnect(creds):
                        raise _NotSent("unauthorized")
                    if self._auth_generation != generation:
                        raise _NotSent("epoch_mismatch")
                    self._mcp = (key, session) if session else None
            call_id = self._next_rpc_id()
            message = {"jsonrpc": "2.0", "id": call_id, "method": "tools/call",
                       "params": {"name": name, "arguments": arguments}}
            before()
            try:
                reply = self._mcp_post(origin, creds["send_token"], message, session)
            except Unreachable as error:
                self._forget_server()
                if error.kind == "refused":
                    raise _NotSent("app_unavailable") from None
                return None
            if reply.status in (401, 403):
                if reply.status == 401 or name in ("t3_thread_send", "t3_thread_launch"):   # a 403 may be about the question tool alone
                    self._reject(creds)
                raise _NotSent("unauthorized")
            if reply.status != 404 or attempt:
                break
            with self._lock:   # that MCP session is gone: start another, with the same arguments
                self._mcp = None
            if not repeat:
                break
        return _rpc_message(reply, call_id)

    def direct_send(self, payload):
        check_direct_send(payload)
        return {"resolve": self._resolve, "submit": self._submit, "receipt": direct_send_error}[payload["op"]](payload)

    def _ready_credentials(self):
        creds, generation = self._credentials_with_generation()
        if creds is None:
            raise _NotSent("not_connected")
        if self._needs_reconnect(creds):
            raise _NotSent("unauthorized")
        if not REQUIRED_SCOPES <= _scopes(creds.get("send_scope")):
            raise _NotSent("capability_denied")
        return creds, generation

    def _read_progress(self, creds, generation, env_id, tid, active_run_id, run_since, read_only):
        """On-demand activity read for an open running thread. Falls back to minimal progress if activity fails."""
        fallback = {"step": "", "since": run_since, "turn_id": active_run_id, "can_stop": not read_only}
        try:
            reply = self._read_thread(creds, generation, env_id, {
                "threadId": tid, "view": "activity", "limit": 30, "runLimit": 5, "maxCharsPerItem": 500,
            })
            if reply is None:
                return fallback
            return _t3_progress(_conversation(reply), active_run_id, run_since, read_only)
        except _NotSent:
            return fallback

    def read_messages(self, session_id, env_id, limit=24, before=None, *, since=None):
        """One page of a thread's conversation, oldest first, for the page that opened it: only from the environment
        that page knows the thread in. `before` is an earlier page's `earlier`. With `since`, all "turns" since then
        instead, as threads.py takes them, or since the "since" in the reply. Errors are fixed codes."""
        tid = strip_agent_prefix(session_id)
        try:
            creds, generation = self._ready_credentials()
            if since is None:
                arguments = {"threadId": tid, "view": "messages", "limit": limit, "maxCharsPerItem": MAX_CHAT_TEXT}
                if before is not None:
                    arguments["beforePosition"] = int(before)
                page_doc = _conversation(self._read_thread(creds, generation, env_id, arguments))
                messages, earlier, _ = self._chat_page(page_doc, env_id, tid, display_tags=True)
                active = _active_run_meta(page_doc) if before is None else (None, None, False)
                progress = self._read_progress(creds, generation, env_id, tid, *active) if active[0] else None
                found = {"messages": messages, "earlier": earlier, **({"progress": progress} if progress is not None else {})}
            else:
                words = self._read_back(creds, generation, env_id, tid, self._words.get((env_id, tid)), since, CARD_PAGES)
                active = words.get("active") or (None, None, False)
                progress = self._read_progress(creds, generation, env_id, tid, *active) if active[0] else None
                found = {"turns": _turns(words["messages"], words["ends"]), "working": True, "since": words["back"],
                         **({"progress": progress} if progress is not None else {})}
            self._check_signin(creds, generation)
            self._forget_server()   # what was known of it can be older than what it just said
            self._chat_server(env_id)
        except _NotSent as refusal:
            return {"ok": False, "error": refusal.code if refusal.code in CHAT_ERRORS else "unavailable"}
        if since is not None:
            with self._lock:
                if self._auth_generation == generation:
                    self._words[env_id, tid] = {**words, "used": time.monotonic()}
                    self._words.move_to_end((env_id, tid))
                    while len(self._words) > CARDS_KEPT:
                        self._words.popitem(last=False)
        return {"ok": True, "host": HOST, **found}

    def _chat_server(self, env_id):
        server = self._usable_server()
        if server is None:
            raise _NotSent("app_unavailable")
        if server.env_id != env_id:
            raise _NotSent("env_mismatch")
        return server

    def _live_thread(self, creds, target, generation=None):
        """(facts, environment id) from a fresh read. _NotSent when the thread cannot take a message."""
        _, threads, env_id = self._fresh_view(creds, generation)
        facts = threads.get(target["session_id"][len(AGENT_PREFIX):])
        if facts is None or target.get("workspace_id") not in (None, WINDOW_PREFIX + facts["project"]):
            raise _NotSent("closed_or_missing")
        if facts["ask"]:
            raise _NotSent("needs_approval")
        return facts, env_id

    def _refused(self, payload, code, unknown=False):
        return direct_send_error(payload, code, unknown, "blocked" if code == "needs_approval" else "error")

    def _resolve(self, payload):
        lookup = payload["target"]
        try:
            creds, generation = self._ready_credentials()
            facts, env_id = self._live_thread(creds, lookup, generation)
        except _NotSent as refusal:
            return self._refused(payload, refusal.code)
        state, _ = thread_state(facts)
        return {"version": 1, "status": "ready", "stopped": state == "stopped", "target": {
            "window_id": 0, "workspace_id": WINDOW_PREFIX + facts["project"], "tab_id": HOST,
            "session_id": lookup["session_id"], "app_epoch": creds["signin_id"],
            "persistent_binding_generation": env_id, "binding_transition_generation": "0"}}

    def _submit(self, payload):
        target, text, request_id = payload["target"], payload["text"].strip(), payload["request_id"].lower()
        digest = hashlib.sha256((target["session_id"] + "\0" + text).encode("utf-8")).hexdigest()
        with self._lock:
            creds = self._credentials()
            uncertain = self._uncertain_sent.get(request_id)
            accepted = self._accepted.get(request_id)
            # Once an attempt's outcome is unknown, a refused repeat does not settle it.
            earlier = uncertain is not None
            active = self._in_flight.get(request_id)   # first: it may be running under an earlier sign-in
            if active is not None:
                return self._refused(payload, "in_progress" if active["digest"] == digest else "request_id_reused", True)
            if creds is None or target["app_epoch"].lower() != creds["signin_id"]:
                # Request ids protect against double sends within one sign-in only.
                return self._refused(payload, "epoch_mismatch" if creds else "not_connected", earlier)
            signin_id = creds["signin_id"]
            if uncertain is not None:
                if uncertain["epoch"] != signin_id:
                    return self._refused(payload, "outcome_unknown", True)
                if uncertain["digest"] != digest:
                    return self._refused(payload, "request_id_reused", True)
            if accepted is not None and accepted["digest"] != digest:
                return self._refused(payload, "request_id_reused", False)   # T3 Code would drop the new text silently
            self._in_flight[request_id] = {"digest": digest}
            self.in_flight_sends += 1
        reached_mcp = False

        def mark_dispatched():
            nonlocal reached_mcp
            reached_mcp = True

        outcome, detail, refusal_code, queued_run_id, message_id = None, None, None, None, None
        tid = target["session_id"][len(AGENT_PREFIX):]
        env_id = None
        try:
            try:
                creds, generation = self._ready_credentials()
                if creds["signin_id"] != signin_id:
                    raise _NotSent("epoch_mismatch")
                facts, env_id = self._live_thread(creds, target, generation)
                if text.startswith(NOTICE_MARK):
                    if facts["notice_held"] or facts["archived"] or facts["observation"]["state"] != "stopped":
                        raise _NotSent("not_sendable")   # Stop or another turn raced the lookup
                elif thread_state(facts)[0] == "stopped" and not payload.get("allow_resume"):
                    raise _NotSent("thread_stopped")   # it stopped after the lookup, so nobody was warned
                server = self._usable_server()
                if server is None:
                    raise _NotSent("app_unavailable")
                if not server.env_id == env_id == target["persistent_binding_generation"]:
                    raise _NotSent("epoch_mismatch")
                reply = self._call_tool(server.origin, creds, generation, "t3_thread_send", {
                    "threadId": tid, "message": text, "clientRequestId": request_id,
                    "mode": "auto" if _may_join(facts, text) else "queue",
                }, mark_dispatched)
                outcome, detail = _tool_outcome(reply)
                if outcome == "accepted":
                    _, content = _tool_result(reply)
                    message_id = content.get("messageId")   # a steer joins an existing run but has its own message id
                    if detail == "queued" and _raw_id(content.get("runId")):
                        queued_run_id = content["runId"]
            except _NotSent as refusal:
                refusal_code = refusal.code
        finally:
            with self._lock:
                if outcome == "accepted":
                    self._uncertain_sent.pop(request_id, None)
                    self._record_accepted(request_id, digest, signin_id)
                    if queued_run_id and env_id:
                        self._queued_runs[request_id] = {"thread": tid, "env": env_id, "run_id": queued_run_id}
                        self._queued_runs.move_to_end(request_id)
                        while len(self._queued_runs) > MAX_LEDGER:
                            self._queued_runs.popitem(last=False)
                elif outcome == "unknown" or (outcome is None and refusal_code is None and reached_mcp):
                    # Also after an earlier accepted send: that says nothing about this one.
                    self._uncertain_sent[request_id] = {"digest": digest, "epoch": signin_id, "at": time.monotonic()}
                self._in_flight.pop(request_id, None)
                self.in_flight_sends -= 1
        if refusal_code is not None:
            return self._refused(payload, refusal_code, earlier)
        if outcome == "unknown":
            return self._refused(payload, "outcome_unknown", True)
        if outcome == "refused":
            return self._refused(payload, detail, earlier)
        return {"version": 1, "status": "queued" if detail == "queued" else "sent", "request_id": payload["request_id"],
                "accepted": True, "persisted": True, "dispatched": detail != "queued", "target": target, "message_id": message_id,
                **({"read": False} if detail == "unread" else {})}

    def _record_accepted(self, request_id, digest, signin_id):
        with self._lock:
            self._accepted[request_id] = {"digest": digest, "epoch": signin_id}
            self._accepted.move_to_end(request_id)
            while len(self._accepted) > MAX_LEDGER:
                self._accepted.popitem(last=False)

    def _record_launch_accepted(self, request_id, digest, signin_id, thread_id, env_id):
        with self._lock:
            self._launch_accepted[request_id] = {"digest": digest, "epoch": signin_id, "thread_id": thread_id, "env_id": env_id}
            self._launch_accepted.move_to_end(request_id)
            while len(self._launch_accepted) > MAX_LEDGER:
                self._launch_accepted.popitem(last=False)

    def launch_thread(self, project_id, title, text, request_id, env_id=None):
        """Start a new top-level T3 Code thread in `project_id` on its main checkout with its default model.
        Idempotent by `request_id` within one sign-in."""
        if (not _raw_id(project_id) or not _uuid(request_id)
                or (env_id is not None and not _raw_id(env_id))
                or not isinstance(title, str) or not isinstance(text, str)):
            return _launch_result(False, "refused", reason="invalid_request")
        clean_title, clean_text = _shown(title, 200), text.strip()
        if not clean_title or not 1 <= len(clean_text.encode("utf-8")) <= MAX_TEXT:
            return _launch_result(False, "refused", reason="invalid_request")
        request_id = request_id.lower()
        digest = hashlib.sha256((project_id + "\0" + clean_title + "\0" + clean_text).encode("utf-8")).hexdigest()
        with self._lock:
            creds = self._credentials()
            uncertain = self._launch_uncertain.get(request_id)
            accepted = self._launch_accepted.get(request_id)
            earlier = uncertain is not None
            active = self._launch_in_flight.get(request_id)
            if active is not None:
                return _launch_result(False, "uncertain", reason="in_progress" if active["digest"] == digest else "request_id_reused")
            if creds is None:
                return _launch_result(False, "uncertain" if earlier else "refused", reason="not_connected")
            signin_id = creds["signin_id"]
            if uncertain is not None:
                if uncertain["epoch"] != signin_id:
                    return _launch_result(False, "uncertain", reason="outcome_unknown")
                if uncertain["digest"] != digest:
                    return _launch_result(False, "uncertain", reason="request_id_reused")
            if accepted is not None:
                if accepted["digest"] != digest:
                    return _launch_result(False, "refused", reason="request_id_reused")
                if accepted["epoch"] != signin_id:
                    return _launch_result(False, "refused", reason="epoch_mismatch")
                if env_id is not None and accepted["env_id"] != env_id:
                    return _launch_result(False, "refused", reason="env_mismatch")
                return _launch_result(True, "launched", AGENT_PREFIX + accepted["thread_id"],
                                      accepted["env_id"], accepted["thread_id"])
            self._launch_in_flight[request_id] = {"digest": digest}
            self.in_flight_sends += 1

        reached_mcp = False

        def mark_dispatched():
            nonlocal reached_mcp
            reached_mcp = True

        outcome, detail, refusal_code, live_env_id, live_creds, live_gen = None, None, None, None, None, None
        try:
            try:
                live_creds, live_gen = self._ready_credentials()
                if live_creds["signin_id"] != signin_id:
                    raise _NotSent("epoch_mismatch")
                projects, _, live_env_id = self._fresh_view(live_creds, live_gen)
                server = self._usable_server()
                if server is None:
                    raise _NotSent("app_unavailable")
                if server.env_id != live_env_id:
                    raise _NotSent("epoch_mismatch")
                if env_id is not None and env_id != live_env_id:
                    raise _NotSent("env_mismatch")
                if project_id not in {project["id"] for project in projects}:
                    raise _NotSent("project_not_found")
                reply = self._call_tool(server.origin, live_creds, live_gen, "t3_thread_launch", {
                    "projectId": project_id, "title": clean_title, "message": clean_text,
                    "workspaceStrategy": {"type": "root"}, "clientRequestId": request_id,
                }, mark_dispatched)
                outcome, detail = _launch_outcome(reply, project_id)
            except _NotSent as refusal:
                refusal_code = refusal.code
        finally:
            with self._lock:
                if outcome == "launched":
                    self._launch_uncertain.pop(request_id, None)
                    self._record_launch_accepted(request_id, digest, signin_id, detail, live_env_id)
                    self._pause_until = 0.0
                elif outcome == "unknown" or (outcome is None and refusal_code is None and reached_mcp):
                    self._launch_uncertain[request_id] = {"digest": digest, "epoch": signin_id, "at": time.monotonic()}
                self._launch_in_flight.pop(request_id, None)
                self.in_flight_sends -= 1
        if outcome == "launched":
            try:
                self._read_shell(live_creds, live_gen)
            except Exception:
                pass
            return _launch_result(True, "launched", AGENT_PREFIX + detail, live_env_id, detail)
        if refusal_code is not None:
            return _launch_result(False, "uncertain" if earlier else "refused", reason=refusal_code)
        if outcome == "refused":
            return _launch_result(False, "uncertain" if earlier else "refused", reason=detail)
        return _launch_result(False, "uncertain", reason="outcome_unknown")

    # ---------------------------------------------------------------- stopping and promoting queued messages

    def interrupt_thread(self, agent_id, env_id, turn_id, request_id):
        """Stop one active T3 Code turn (`runId`), failing closed if the turn ended or changed."""
        if not is_session_id(agent_id) or not _raw_id(env_id) or not _raw_id(turn_id) or not _uuid(request_id):
            return {"ok": False, "status": "error", "reason": "invalid_request"}
        req_id, digest = request_id.lower(), (agent_id, env_id, turn_id)
        with self._lock:
            active = self._stop_in_flight.get(req_id)
            if active is not None:
                return ({"ok": False, "status": "in_progress", "reason": "in_progress"} if active == digest else
                        {"ok": False, "status": "error", "reason": "request_id_reused"})
            done = self._stop_done.get(req_id)
            if done is not None:
                return dict(done["result"]) if done["digest"] == digest else {"ok": False, "status": "error", "reason": "request_id_reused"}
            self._stop_in_flight[req_id] = digest
            self.in_flight_sends += 1
        tid = strip_agent_prefix(agent_id)
        cache_result = None
        try:
            creds, generation = self._ready_credentials()
            _, threads, live_env = self._fresh_view(creds, generation)
            if live_env != env_id:
                return {"ok": False, "status": "error", "reason": "env_mismatch"}
            facts = threads.get(tid)
            if facts is None:
                return {"ok": False, "status": "not_running", "reason": "closed_or_missing"}
            active_run_id = facts["run"][0]
            if not active_run_id:
                return {"ok": False, "status": "not_running", "reason": "not_running"}
            if active_run_id != turn_id:
                return {"ok": False, "status": "turn_changed", "reason": "turn_changed"}
            server = self._chat_server(env_id)
            # Omit `stop: true`: in T3 Code v0.1.17 `stop: true` ignores `runId` and could cancel a newer turn.
            message = self._call_tool(server.origin, creds, generation, "t3_thread_interrupt", {
                "threadId": tid, "runId": turn_id, "clientRequestId": req_id,
            }, lambda: self._check_signin(creds, generation))
            kind, value = _tool_result(message)
            if kind == "ok" and isinstance(value, dict):
                t3_status = value.get("status") if isinstance(value.get("status"), str) else None
                if t3_status == "interrupt_requested":
                    cache_result = {"ok": True, "status": "stopped", "reason": "interrupt_requested"}
                    return dict(cache_result)
                if t3_status == "no_active_run" or t3_status in TERMINAL_RUN_STATUSES:
                    cache_result = {"ok": False, "status": "not_running", "reason": t3_status}
                    return dict(cache_result)
                return {"ok": False, "status": "error", "reason": "outcome_unknown"}
            if kind == "refused":
                if value in ("run_not_found", "thread_not_interruptible"):
                    try:
                        _, fresh_threads, fresh_env = self._fresh_view(creds, generation)
                        fresh_run = fresh_threads.get(tid, {}).get("run", (None, None))[0] if fresh_env == env_id else None
                    except _NotSent:
                        fresh_run = None
                    if fresh_run and fresh_run != turn_id:
                        return {"ok": False, "status": "turn_changed", "reason": "turn_changed"}
                    if value == "thread_not_interruptible" and fresh_run == turn_id:
                        return {"ok": False, "status": "unsupported", "reason": "thread_not_interruptible"}
                    return {"ok": False, "status": "not_running", "reason": "not_running"}
                if value == "thread_not_found":
                    return {"ok": False, "status": "not_running", "reason": "closed_or_missing"}
                return {"ok": False, "status": "error", "reason": REFUSALS.get(value, "unavailable")}
            error = message.get("error") if isinstance(message, dict) else None
            if isinstance(error, dict) and error.get("code") in (-32601, -32602):
                return {"ok": False, "status": "unsupported", "reason": "unsupported"}
            return {"ok": False, "status": "error", "reason": "outcome_unknown"}
        except _NotSent as refusal:
            return {"ok": False, "status": "error", "reason": refusal.code if refusal.code in STOP_REASONS else "unavailable"}
        finally:
            with self._lock:
                if cache_result is not None:
                    self._stop_done[req_id] = {"digest": digest, "result": cache_result}
                    self._stop_done.move_to_end(req_id)
                    while len(self._stop_done) > MAX_LEDGER:
                        self._stop_done.popitem(last=False)
                self._stop_in_flight.pop(req_id, None)
                self.in_flight_sends -= 1

    def _find_queued_run(self, origin, creds, generation, tid, message_text, thread_ref=None):
        """Find a unique queued run matching `message_text` (or its threads.own body) via t3_queue(action='list')."""
        reply = self._call_tool(origin, creds, generation, "t3_queue", {
            "action": "list", "threadId": tid, "limit": 50,
        }, lambda: self._check_signin(creds, generation))
        kind, value = _tool_result(reply)
        if kind == "unknown":
            error = reply.get("error") if isinstance(reply, dict) else None
            if isinstance(error, dict) and error.get("code") in (-32601, -32602):
                raise _NotSent("unsupported")
            return None
        if kind != "ok" or not isinstance(value, dict) or not isinstance(value.get("items"), list):
            return None
        wanted = message_text.strip()
        if not wanted:
            return None
        matches = []
        for entry in value["items"]:
            if not isinstance(entry, dict) or not _raw_id(entry.get("queuedRunId")) or not isinstance(entry.get("text"), str):
                continue
            item_text = entry["text"].removeprefix(USER_PREFIX).strip()
            truncated = entry.get("truncated") is True
            direct = item_text == wanted or (truncated and item_text and wanted.startswith(item_text))
            ref, body = own(item_text)
            body = body.strip()
            framed = ((ref is not None or parse_tag(item_text)) and (not thread_ref or ref == thread_ref or (ref or "").rpartition("/")[2] == thread_ref.rpartition("/")[2])
                      and (body == wanted or (truncated and body and wanted.startswith(body))))
            if direct or framed:
                matches.append(entry["queuedRunId"])
        return matches[0] if len(matches) == 1 else None

    def _still_queued(self, origin, creds, generation, tid, queued_run_id):
        reply = self._call_tool(origin, creds, generation, "t3_queue", {
            "action": "list", "threadId": tid, "limit": 50,
        }, lambda: self._check_signin(creds, generation))
        kind, value = _tool_result(reply)
        if kind != "ok" or not isinstance(value, dict) or not isinstance(value.get("items"), list):
            return None
        return any(isinstance(entry, dict) and entry.get("queuedRunId") == queued_run_id for entry in value["items"])

    def cached_promote(self, agent_id, env_id, request_id):
        """Return a settled idempotent promote outcome for `request_id`, if already recorded."""
        if not _uuid(request_id):
            return None
        req_id, digest = request_id.lower(), (agent_id, env_id)
        with self._lock:
            done = self._promote_done.get(req_id)
            if done is None:
                return None
            return dict(done["result"]) if done["digest"] == digest else {"ok": False, "status": "error", "reason": "request_id_reused"}

    def promote_queued(self, agent_id, env_id, request_id, turn_id=None, message_text=None, thread_ref=None):
        """Promote an existing queued T3 message into a steer on the active turn via t3_queue(promote_to_steer).
        Never resends or duplicates the message."""
        if (not is_session_id(agent_id) or not _raw_id(env_id) or not _uuid(request_id)
                or (turn_id is not None and not _raw_id(turn_id))):
            return {"ok": False, "status": "error", "reason": "invalid_request"}
        req_id, digest = request_id.lower(), (agent_id, env_id)
        with self._lock:
            active = self._promote_in_flight.get(req_id)
            if active is not None:
                return ({"ok": False, "status": "in_progress", "reason": "in_progress"} if active == digest else
                        {"ok": False, "status": "error", "reason": "request_id_reused"})
            done = self._promote_done.get(req_id)
            if done is not None:
                return dict(done["result"]) if done["digest"] == digest else {"ok": False, "status": "error", "reason": "request_id_reused"}
            cached = self._queued_runs.get(req_id)
            self._promote_in_flight[req_id] = digest
            self.in_flight_sends += 1
        tid = strip_agent_prefix(agent_id)
        cache_result, promoted_ok = None, False
        try:
            creds, generation = self._ready_credentials()
            _, threads, live_env = self._fresh_view(creds, generation)
            if live_env != env_id:
                return {"ok": False, "status": "error", "reason": "env_mismatch"}
            facts = threads.get(tid)
            if facts is None:
                return {"ok": False, "status": "error", "reason": "closed_or_missing"}
            if facts["ask"]:
                return {"ok": False, "status": "error", "reason": "needs_approval"}
            instance = facts.get("instance")
            if not (isinstance(instance, str) and instance.partition("_")[0] in STEERABLE):
                return {"ok": False, "status": "unsupported", "reason": "unsupported"}
            active_run_id = facts["run"][0]
            if not active_run_id:
                return {"ok": False, "status": "not_running", "reason": "not_running"}
            if turn_id is not None and active_run_id != turn_id:
                return {"ok": False, "status": "turn_changed", "reason": "turn_changed"}
            server = self._chat_server(env_id)
            queued_run_id = (cached["run_id"] if cached and cached["thread"] == tid and cached["env"] == env_id else None)
            if queued_run_id is None and isinstance(message_text, str) and message_text.strip():
                queued_run_id = self._find_queued_run(server.origin, creds, generation, tid, message_text, thread_ref)
            if queued_run_id is None:
                return {"ok": False, "status": "not_queued", "reason": "not_queued"}
            if queued_run_id == active_run_id:
                promoted_ok = True
                return {"ok": False, "status": "not_queued", "reason": "not_queued"}
            message = self._call_tool(server.origin, creds, generation, "t3_queue", {
                "action": "promote_to_steer", "threadId": tid,
                "queuedRunId": queued_run_id, "targetRunId": active_run_id,
            }, lambda: self._check_signin(creds, generation), repeat=False)
            kind, value = _tool_result(message)
            if kind == "ok" and isinstance(value, dict) and type(value.get("sequence")) is int and value["sequence"] >= 0:
                promoted_ok = True
                cache_result = {"ok": True, "status": "promoted", "reason": "promoted"}
                return dict(cache_result)
            if kind == "refused":
                if value in ("thread_not_found", "capability_denied",
                             "runtime_mode_escalation_denied", "interaction_mode_escalation_denied"):
                    return {"ok": False, "status": "error", "reason": REFUSALS.get(value, "unavailable")}
                still = self._still_queued(server.origin, creds, generation, tid, queued_run_id)
                if still is False:
                    promoted_ok = True
                    return {"ok": False, "status": "not_queued", "reason": "not_queued"}
                if value == "orchestration_error":
                    return {"ok": False, "status": "error", "reason": "cannot_promote"}
                return {"ok": False, "status": "error", "reason": REFUSALS.get(value, "unavailable")}
            error = message.get("error") if isinstance(message, dict) else None
            if isinstance(error, dict) and error.get("code") in (-32601, -32602):
                return {"ok": False, "status": "unsupported", "reason": "unsupported"}
            return {"ok": False, "status": "error", "reason": "outcome_unknown"}
        except _NotSent as refusal:
            if refusal.code == "unsupported":
                return {"ok": False, "status": "unsupported", "reason": "unsupported"}
            return {"ok": False, "status": "error", "reason": refusal.code if refusal.code in PROMOTE_REASONS else "unavailable"}
        finally:
            with self._lock:
                if promoted_ok:
                    self._queued_runs.pop(req_id, None)
                if cache_result is not None:
                    self._promote_done[req_id] = {"digest": digest, "result": cache_result}
                    self._promote_done.move_to_end(req_id)
                    while len(self._promote_done) > MAX_LEDGER:
                        self._promote_done.popitem(last=False)
                self._promote_in_flight.pop(req_id, None)
                self.in_flight_sends -= 1

    # ---------------------------------------------------------------- answering questions

    def _question_mac(self, *parts):
        return hmac.new(self._question_key, json.dumps(parts, sort_keys=True).encode("ascii"), hashlib.sha256).hexdigest()

    def _signin_mark(self, creds):
        """Stands for everything in a saved sign-in but its note on older access, which may change by itself."""
        return self._question_mac("signin", {k: v for k, v in creds.items() if k != "old_access_until"}) if creds else None

    def _question_scope(self, creds):
        """The scope of references under this sign-in, or None when it is no longer the saved one."""
        with self._lock:
            mark = self._signin_mark(creds)
            if mark != self._signin_mark(self._credentials()):
                return None
            if self._scope is None or self._scope[0] != mark:   # the first use, or the file was changed from outside
                self._scope = mark, secrets.token_hex(16)
            return self._scope[1]

    def _question_ref(self, scope, env_id, facts, question):
        return self._question_mac("ref", scope, env_id, facts["project"], facts["id"], *question)

    def _find_question(self, creds, generation, ref):
        """(origin, environment id, Question) from a fresh read. The app itself is asked again too:
        the remembered answer that serves the map may be some seconds old."""
        try:
            server = self._probe_server(_read_file(self.runtime_file)[0])
        except (OSError, ValueError):
            server = None
        if server is None or not server.protocol_ok:
            raise _NotSent("unavailable")
        _, threads, env_id = self._fresh_view(creds, generation)
        if server.env_id != env_id or server != self._usable_server():
            self._forget_server()   # the map was read as another app: let its next refresh look again
            raise _NotSent("unavailable")
        scope = self._question_scope(creds)
        if scope is None:
            raise _NotSent("unavailable")
        for facts in threads.values():
            for question in facts["questions"]:
                if hmac.compare_digest(self._question_ref(scope, env_id, facts, question), ref):
                    return server.origin, env_id, question
        raise _NotSent("gone")

    def _check_unanswered(self, key):
        with self._lock:
            for code, known in (("busy", self._answering), ("uncertain", self._uncertain_answers), ("gone", self._answered)):
                if key in known:
                    raise _NotSent(code)

    def _confirm_question(self, creds, generation, ref, found):
        """_NotSent unless a fresh read still shows the same question, waiting in the same place, and the
        sign-in is still this one. For the last moment before its text is shown or its answer sent."""
        if self._find_question(creds, generation, ref) != found:
            raise _NotSent("unavailable")
        self._check_signin(creds, generation)

    def _check_signin(self, creds, generation):
        with self._lock:
            if (self._auth_generation != generation or self._needs_reconnect(creds)
                    or self._signin_mark(self._credentials()) != self._signin_mark(creds)):   # also changed from outside
                raise _NotSent("unavailable")

    def _load_question(self, origin, creds, generation, question, ref):
        """(questions for the page, their private part, revision) as T3 Code has them now."""
        message = self._call_tool(
            origin, creds, generation, "t3_pending_request",
            {"action": "read", "threadId": question.thread, "requestId": question.request},
            lambda: self._check_signin(creds, generation))
        kind, value = _tool_result(message)
        if kind == "refused":
            raise _NotSent(_question_refusal(value))
        if kind == "unknown":
            error = message.get("error") if message else None
            no_such_tool = isinstance(error, dict) and error.get("code") in (-32601, -32602)   # an older T3 Code
            raise _NotSent("unsupported" if no_such_tool else "unavailable")
        if (not isinstance(value, dict) or value.keys() != {"requestId", "questions"}
                or value["requestId"] != question.request):
            raise _NotSent("unsupported")
        shown, private = _question_form(value.get("questions"))
        return shown, private, self._question_mac("revision", ref, value["questions"])

    def read_question(self, ref):
        """The text of one question, for the page that opened it."""
        try:
            creds, generation = self._ready_credentials()
            found = origin, env_id, question = self._find_question(creds, generation, ref)
            self._check_unanswered(_question_id(env_id, question))
            shown, _, revision = self._load_question(origin, creds, generation, question, ref)
            self._confirm_question(creds, generation, ref, found)
        except _NotSent as refusal:
            return _question_error(refusal.code)
        return {"status": "ready", "revision": revision, "questions": shown}

    def respond_question(self, ref, revision, answers):
        """Answer one question, if it still is exactly what the page showed. T3 Code has no id that
        makes a repeat safe, so an answer without a known outcome is never sent again."""
        with self._lock:
            self.in_flight_sends += 1   # holds up a renewal, which would end this sign-in midway
        try:
            creds, generation = self._ready_credentials()
            found = origin, env_id, question = self._find_question(creds, generation, ref)
            key = _question_id(env_id, question)
            with self._lock:
                self._check_unanswered(key)
                self._answering.add(key)
            try:
                shown, private, current = self._load_question(origin, creds, generation, question, ref)
                if not hmac.compare_digest(current, revision):
                    raise _NotSent("changed")
                return self._answer(creds, generation, ref, found, revision, _question_answers(shown, private, answers))
            finally:
                with self._lock:
                    self._answering.discard(key)
        except _NotSent as refusal:
            return _question_error(refusal.code)
        finally:
            with self._lock:
                self.in_flight_sends -= 1

    def _answer(self, creds, generation, ref, found, revision, answers):
        origin, env_id, question = found
        key, dispatched, settled = _question_id(env_id, question), False, False

        def before():   # after any handshake: an answer to a question that no longer blocks could wake the agent
            nonlocal dispatched
            self._confirm_question(creds, generation, ref, found)
            dispatched = True

        try:
            kind, value = _tool_result(self._call_tool(origin, creds, generation, "t3_pending_request", {
                "action": "respond", "threadId": question.thread, "requestId": question.request, "answers": answers,
            }, before, repeat=False))
            if kind == "refused" and value in REFUSALS:
                settled = True   # not taken
                if value == "invalid_request":   # either no longer waiting, or T3 Code does not accept this answer
                    self._confirm_question(creds, generation, ref, found)
                    if self._load_question(origin, creds, generation, question, ref)[2] != revision:
                        raise _NotSent("changed")
                    raise _NotSent("invalid")
                raise _NotSent(_question_refusal(value))
            sequence = value.get("sequence") if kind == "ok" and isinstance(value, dict) else None
            if type(sequence) is not int or sequence < 0:
                return _question_error("uncertain")
            settled = True
            with self._lock:
                self._answered[key] = True
                while len(self._answered) > MAX_LEDGER:
                    self._answered.popitem(last=False)
            return {"status": "recorded"}
        except _NotSent:   # T3 Code certainly did not take it
            settled = True
            raise
        finally:
            if dispatched and not settled:
                with self._lock:
                    self._uncertain_answers[key] = {"epoch": creds["signin_id"], "at": time.monotonic()}


def _question_id(env_id, question):
    return env_id, question.thread, question.request, question.created


def _question_refusal(code):
    """T3 Code refuses to read a question with invalid_request once it was answered or withdrawn."""
    return "gone" if code in ("invalid_request", "thread_not_found") else "unavailable"


def _question_error(code):
    return {"status": "error", "error": code if code in QUESTION_ERRORS else "unavailable"}


def _initialize(rpc_id=1):
    return {"jsonrpc": "2.0", "id": rpc_id, "method": "initialize", "params": {
        "protocolVersion": MCP_VERSION, "capabilities": {}, "clientInfo": {"name": "map", "version": "1"}}}


def _single(query, key):
    """A query field given exactly once, from parse_qs output or a plain dict."""
    value = query.get(key)
    if isinstance(value, list):
        value = value[0] if len(value) == 1 else None
    return value if isinstance(value, str) else None


def _same_state(flow, query):
    returned = _single(query, "state")
    return returned is not None and hmac.compare_digest(returned.encode("utf-8", "replace"),
                                                        flow["auth"]["state"].encode("ascii"))
