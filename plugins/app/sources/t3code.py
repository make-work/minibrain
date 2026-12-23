"""T3 Code source: reads projects and threads from the local T3 Code app and sends messages to them.

Written against T3 Code v0.1.17 on macOS (orchestration protocol 2). Everything goes over
loopback HTTP to the running app, or through its own `t3` command:
  <data>/userdata/server-runtime.json   where the running app listens
  <data>/bin/t3                         issues and revokes sign-ins
  GET  /.well-known/t3/environment      is it alive (no token)
  GET  /api/orchestration/shell         projects and threads (read token)
  POST /oauth/mcp/*                     sign-in for sending
  POST /mcp                             the handshake, t3_thread_send and t3_pending_request (send token)

The shell reply also holds message text, folder paths and request ids. Only the fields named in
_project_facts and _thread_facts are copied out of it; project folders and request ids stay in Python.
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
from functools import lru_cache

import tasks

from .repoprompt import SEND_TARGET_KEYS, minibrain_roots, repo_folder
from .state_io import replace_json

HOST = "t3code"
FILE_NAME = "t3code.json"
OLD_ACCESS_NAME = "t3code-old-access.json"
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
DEFAULT_LIFETIME = 30 * 24 * 3600   # T3 Code's own, when a reply does not say
MAX_UNIX = 253402300799             # 9999-12-31T23:59:59Z
MAX_SHELL = 64 << 20
MAX_REPLY = 1 << 20
MAX_FILE = 64 << 10
MAX_TEXT = 8192
MAX_REQUEST_ID = 4096
MAX_LEDGER = 2000
MAX_QUESTIONS = 12
MAX_OPTIONS = 32
MAX_ANSWER = 2048              # characters of one written answer
MAX_QUESTION_TEXT = 64 << 10   # characters of everything shown for one request

APPROVALS = frozenset({"command", "file-read", "file-change", "permission", "mcp-elicitation"})
WORKING = frozenset({"preparing", "starting", "running", "waiting"})
STATUS_STATES = {"queued": "queued", "failed": "failed", "interrupted": "stopped", "cancelled": "stopped",
                 "completed": "completed", "idle": "idle", "rolled_back": "idle"}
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

def _read_file(path):
    """(bytes, identity) of a small regular file; links are not followed."""
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    with os.fdopen(fd, "rb") as handle:
        info = os.fstat(handle.fileno())
        if not stat.S_ISREG(info.st_mode):
            raise ValueError("not a regular file")
        raw = handle.read(MAX_FILE + 1)
    if len(raw) > MAX_FILE:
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
    return tasks._clean_text(tasks._redact_host_paths(
        "".join(ch if ch.isprintable() else " " for ch in value)), limit)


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


def _thread_facts(raw):
    """{thread id: facts} for the threads that get a card. A request waiting in a hidden
    thread (subagent, side chat, workflow step) is shown on its root thread."""
    shown, asked, questions = OrderedDict(), [], []
    listed = Counter(item["id"] for item in raw if isinstance(item, dict) and isinstance(item.get("id"), str))
    for item in raw:
        if not isinstance(item, dict):
            continue
        lineage = item.get("lineage") if isinstance(item.get("lineage"), dict) else {}
        ask = _ask(item.get("pendingRuntimeRequest"))
        if (lineage.get("relationshipToParent") == "subagent" or lineage.get("sideChat") is True
                or lineage.get("workflowStep") is True):
            if ask and isinstance(lineage.get("rootThreadId"), str):
                asked.append((lineage["rootThreadId"], ask))
                questions.append((lineage["rootThreadId"], _question(item)))
            continue
        if not _raw_id(item.get("id")) or not _raw_id(item.get("projectId")):
            continue
        questions.append((item["id"], _question(item)))
        model = item.get("modelSelection") if isinstance(item.get("modelSelection"), dict) else {}
        opens = item.get("opens") if isinstance(item.get("opens"), dict) else {}
        count, opened = item.get("runningSubagentCount"), opens.get("openedAt")
        shown[item["id"]] = {
            "id": item["id"], "project": item["projectId"], "title": _text(item.get("title"), 200, "Untitled"),
            "cli": _cli_kind(model.get("instanceId")), "model": _text(model.get("model"), 120, "default"),
            "mode": _text(item.get("runtimeMode"), 40, None),
            "status": item["status"] if isinstance(item.get("status"), str) else None,
            "activity": item["activityRunStatus"] if isinstance(item.get("activityRunStatus"), str) else None,
            "ask": ask, "questions": [], "updated": _unix(item.get("updatedAt")),
            "opened": int(opened / 1000) if type(opened) in (int, float) and math.isfinite(opened) and opened > 0 else None,
            "subagents": count if type(count) is int and count > 0 else 0,
            "plan": item.get("hasActionableProposedPlan") is True, "held": item.get("handoffBlocked") is True,
        }
    for root, ask in asked:
        card = shown.get(root)
        if card and (card["ask"] is None or (ask.blocking and not card["ask"].blocking)):
            card["ask"] = ask
    for root, question in questions:   # only where the thread and its project leave no doubt
        card = shown.get(root)
        if (card and question and listed[root] == listed[question.thread] == 1
                and question.project in (None, card["project"])):
            card["questions"].append(question)
    for card in shown.values():
        card["questions"].sort(key=lambda q: (_unix(q.created) or 0, q.thread))
    return shown


def _cli_kind(instance):
    if not isinstance(instance, str):
        return HOST
    name = instance.strip().lower()
    if name.startswith("claude"):
        return "claudeCode"
    if name.startswith("codex"):
        return "codexExec"
    return {"opencode": "openCode", "cursor": "cursor"}.get(name) or _text(instance, 40, HOST)


def thread_state(facts):
    """(state, extra card fields). The first rule that fits wins; an unknown value is never "idle"."""
    ask, working = facts["ask"], facts["activity"] in WORKING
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


def _card(facts, env_id, stale):
    state, extra = thread_state(facts)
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
        name=facts["title"], cli=facts["cli"], model=facts["model"], effort=None, used=None, window=None,
        state=state, stale=stale, state_at=facts["updated"], last=facts["updated"], lane_of=None, subagent_of=None,
        wake=dict(all=False, lanes=[], limit=0, idle=0), out_hidden=0, in_hidden=0, linked=False, pinned=False,
        open_url=LINK_PREFIX + urllib.parse.quote(env_id, safe="") + "/" + urllib.parse.quote(facts["id"], safe=""),
        **extra)


# ---------------------------------------------------------------- the direct-send contract

def is_session_id(value):
    return isinstance(value, str) and value.startswith(AGENT_PREFIX) and _raw_id(value[len(AGENT_PREFIX):])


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


def _tool_outcome(message):
    """("accepted", delivery), ("refused", code) or ("unknown", None) from a t3_thread_send reply."""
    kind, value = _tool_result(message)
    if kind == "refused":
        return ("refused", REFUSALS[value]) if value in REFUSALS else ("unknown", None)
    delivery = value.get("delivery") if isinstance(value, dict) else None
    return ("accepted", delivery) if delivery in ("started", "queued") else ("unknown", None)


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
        self.old_access_file = os.path.join(os.path.dirname(self.file), OLD_ACCESS_NAME)   # only while something was left
        self.in_flight_sends = 0
        self._lock = threading.RLock()          # guards the fields below and the credentials file; never held over I/O to T3
        self._signin_lock = threading.Lock()    # one connect, fallback or disconnect at a time
        self._renew_lock = threading.Lock()     # one background renewal at a time
        # From saving a new sign-in until the one it replaces is revoked. Taken after the two above, before _lock.
        self._swap_lock = threading.Lock()
        # Meanwhile, and while a disconnect revokes: (new sign-in id or None, the old_access_until known before)
        self._settling = None
        self._auth_generation = 0               # incremented on every connect, reconnect, disconnect and renewal swap
        self._rpc_id = 0                        # monotonic JSON-RPC request id counter
        self._probe = None                      # (file identity, Server or None, monotonic time)
        self._last = None                       # (projects, threads, environment id) of the last good read
        self._pause_until = 0.0
        self._rejected = None                   # the sign-in id whose token was refused
        self._epochs = set()                    # every sign-in id seen by this process
        self._mcp = None                        # ((origin, sign-in id), MCP session id)
        self._accepted = OrderedDict()          # request id -> {"digest", "epoch"} for settled accepted sends
        self._uncertain_sent = {}               # request id -> {"digest", "epoch", "at"} for unresolved uncertain sends (never evicted)
        self._in_flight = {}                    # request id -> {"digest"} for currently executing sends, whatever the sign-in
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
        with self._lock:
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
            if expected is None:   # only a renewal carries the last good cards over
                self._last = None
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
                       for sent in (*self._uncertain_sent.values(), *self._uncertain_answers.values()))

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
            "projects": len(last[0]) if last else 0, "threads": len(last[1]) if last else 0,
            "auto_renew": auto_renew, "pending_fallback": pending_fallback, "fallback_error": fallback_error,
            "old_access": old_access,
        }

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
        with self._lock:
            if generation is not None and self._auth_generation == generation:
                self._last = view
        return reply.status, view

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

    def collect(self, brain_roots=None):
        """{windows, agents, warnings} for the map. When T3 Code cannot be read, the last good
        cards come back marked stale. `brain_roots` is filled as in repoprompt.collect."""
        creds, generation = self._credentials_with_generation()
        for _ in range(3):
            if creds is None:
                return {"windows": [], "agents": [], "warnings": []}
            view, warnings = self._view_or_warnings(creds, generation)
            with self._lock:
                current, current_gen = self._credentials_with_generation()
                if current_gen == generation and (current is None or current["signin_id"] == creds["signin_id"]):
                    last, scope = self._last, self._question_scope(creds)
                    break
            creds, generation = current, current_gen   # that answer belongs to an earlier sign-in: read again
        else:   # the sign-in kept changing: nothing read here is current
            return {"windows": [], "agents": [], "warnings": [UNREADABLE_WARNING] if creds else []}
        stale = view is None
        view = view or last
        windows, agents = self._cards(view, stale, brain_roots) if view else ([], [])
        if not stale and scope:
            self._add_questions(agents, view, scope)
        return {"windows": windows, "agents": agents, "warnings": warnings}

    def _add_questions(self, agents, view, scope):
        """Put a reference to each question the map can answer on its card, without any of its text."""
        _, threads, env_id = view
        with self._lock:
            answered = set(self._answered)   # T3 Code may still list one for a moment
        for agent in agents:
            facts = threads[agent["id"][len(AGENT_PREFIX):]]
            waiting = [{"ref": self._question_ref(scope, env_id, facts, question), "created_at": _unix(question.created)}
                       for question in facts["questions"] if _question_id(env_id, question) not in answered]
            if waiting:
                agent["t3_questions"] = waiting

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
    def _cards(view, stale, brain_roots):
        projects, threads, env_id = view
        known = {project["id"] for project in projects}
        strays = OrderedDict.fromkeys(f["project"] for f in threads.values() if f["project"] not in known)
        windows = []
        for project in [*projects, *({"id": pid, "title": "Untitled project", "root": None} for pid in strays)]:
            window = {"id": WINDOW_PREFIX + project["id"], "name": project["title"], "count": 1,
                      "tab": None, "session": None, "host": HOST}
            folder = repo_folder(project["root"])
            if folder is not None:
                window["folder"] = folder
            found = []
            minibrains = minibrain_roots([project["root"]], found)
            if minibrains:
                window["minibrain"] = minibrains
                if brain_roots is not None:
                    for root in found:
                        brain_roots.setdefault(root, window["id"])
            windows.append(window)
        agents = [_card(facts, env_id, stale) for facts in threads.values()]
        return windows, sorted(agents, key=lambda a: (a["ws"], a["name"].lower(), a["id"]))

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
                with self._lock:   # decided and deleted in one step, on the sign-in saved now
                    creds = self._credentials()
                    if creds and silent and max(_unix(creds["read_expires_at"]), _unix(creds["send_expires_at"])) > time.time():
                        return {"status": "error", "error": silent}
                    self._auth_generation += 1
                    self._last = self._mcp = self._rejected = self._scope = None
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
        return _request(origin, "/mcp", data=json.dumps(message).encode("utf-8"), headers=headers, timeout=SEND_TIMEOUT,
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
                if reply.status == 401 or name == "t3_thread_send":   # a 403 may be about the question tool alone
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

        outcome, detail, refusal_code = None, None, None
        try:
            try:
                creds, generation = self._ready_credentials()
                if creds["signin_id"] != signin_id:
                    raise _NotSent("epoch_mismatch")
                facts, env_id = self._live_thread(creds, target, generation)
                if thread_state(facts)[0] == "stopped" and not payload.get("allow_resume"):
                    raise _NotSent("thread_stopped")   # it stopped after the lookup, so nobody was warned
                server = self._usable_server()
                if server is None:
                    raise _NotSent("app_unavailable")
                if not server.env_id == env_id == target["persistent_binding_generation"]:
                    raise _NotSent("epoch_mismatch")
                outcome, detail = _tool_outcome(self._call_tool(server.origin, creds, generation, "t3_thread_send", {
                    "threadId": target["session_id"][len(AGENT_PREFIX):], "message": text, "mode": "queue",
                    "clientRequestId": request_id,
                }, mark_dispatched))
            except _NotSent as refusal:
                refusal_code = refusal.code
        finally:
            with self._lock:
                if outcome == "accepted":
                    self._uncertain_sent.pop(request_id, None)
                    self._record_accepted(request_id, digest, signin_id)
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
                "accepted": True, "persisted": True, "dispatched": detail == "started", "target": target}

    def _record_accepted(self, request_id, digest, signin_id):
        with self._lock:
            self._accepted[request_id] = {"digest": digest, "epoch": signin_id}
            self._accepted.move_to_end(request_id)
            while len(self._accepted) > MAX_LEDGER:
                self._accepted.popitem(last=False)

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
