"""RepoPrompt CE and Minibrain Agent source: reads one app's saved state and returns one graph document.

Both apps keep the same files and speak the same send protocol, so a `Product` is all that tells
them apart. They can hold copies of the same workspaces and sessions under the same UUIDs: every
Minibrain Agent id leaves here with that product's prefix, and RepoPrompt CE ids stay as they are.

Graph collection is read-only and does not call MCP or the network. Graph data
contains no transcripts or host paths. `read_messages` reads one conversation, only
when the user opens it. Direct send invokes the bundled CLI only in response to an
explicit user action.

Files read (under ~/Library/Application Support/<RepoPrompt CE or Minibrain Agent>):
  AgentsMap/live-state.json                  live workspaces and session states (when running app matches pid)
  windowSessions.json                        open windows, one workspace each
  Overseer/continuity.sqlite                 oversight links (observer -> target)
  Overseer/link-activity.sqlite              last activity times per link
  DomainRuntime/v1/*/workspace-catalog.json  where each workspace is stored
  <workspace>/workspace.json                 open tabs and archived (stashed) tabs
  <workspace>/AgentSessions/                 session index and per-session files

Shown: open windows, windowless loaded workspaces, and known closed windows. Within each, show agents in saved tabs
if they are linked, pinned or (optionally) active in the last 24 hours. Archived agents
are counted, not drawn. The app can add a tab without saving the tab list, so a session
that began after the last save has the tab its index entry names.
"""
import datetime
import hashlib
import json
import math
import os
import re
import sqlite3
import stat
import subprocess
import sys
import threading
import time
import unicodedata
import urllib.parse
import uuid
from collections import namedtuple
from functools import lru_cache
from typing import NamedTuple

import tasks
import threads

from . import brain_version

APP_SUPPORT = os.path.expanduser("~/Library/Application Support/RepoPrompt CE")
APPLE_EPOCH = 978307200  # the app stores dates as seconds since 2001-01-01
EFFORTS = {"minimal", "low", "medium", "high", "xhigh", "max"}
RECENT_SECONDS = 24 * 3600  # "recently used" for agents without links
CLOSED_SECONDS = 7 * 24 * 3600  # how far back closed_sessions looks
ACTIVE = {"running", "waitingForUser", "waitingForQuestion", "waitingForApproval"}
# While one of these works, both apps keep a message until its turn ends. Codex and Claude read it during the turn.
QUEUED_CLIS = frozenset({"openCode", "cursor", "grokBuild", "antigravity", "devin"})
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
    "minibrain Agent", "minibrain-agent", "minibrain-agent", "minibrain-agent:",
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


_cli_support_ready = threading.Condition()
_DIRECT_SEND_SUPPORT = {}
_OPERATOR_PRESENCE_SUPPORT = {}
PRESENCE_ACTIONS = ("here", "away", "announce", "announce_away")


def supports_direct_send(cli_path):
    return _supports_cli(cli_path, "--agents-map-send", _DIRECT_SEND_SUPPORT)


def supports_operator_presence(cli_path):
    return _supports_cli(cli_path, "--operator-presence", _OPERATOR_PRESENCE_SUPPORT)


def _supports_cli(cli_path, flag, cache):
    """Cache success per CLI file version. An update can make the first empty probe fail."""
    try:
        st = os.stat(cli_path)
    except (OSError, TypeError, ValueError):
        return False
    key = (os.path.realpath(cli_path), st.st_mtime_ns, st.st_size)
    with _cli_support_ready:
        # Share the first probe. During a retry other tabs can keep the last negative answer.
        while key in cache and cache[key] is None:
            _cli_support_ready.wait()
        previous = cache.get(key)
        if previous is not None:
            supported, retry_at = previous
            if supported or time.monotonic() < retry_at:
                return supported
        cache[key] = None if previous is None else (False, math.inf)
    supported = False
    try:
        result = subprocess.run([cli_path, "--backend", "app", flag], input=b"{}",
                                capture_output=True, timeout=3, check=False)
        lines = result.stdout.splitlines()
        if len(lines) == 1:
            response = json.loads(lines[0].decode("utf-8"))
            if isinstance(response, dict) and response.get("version") == 1 and response.get("status") == "error":
                if flag == "--operator-presence":  # Builds 84/85 exit 2 for invalid_request
                    supported = response.get("error") == "invalid_request"
                else:
                    reason = response.get("reason")
                    supported = result.returncode == 0 and isinstance(reason, dict) and reason.get("code") == "invalid_request"
    except (OSError, subprocess.SubprocessError, ValueError):
        supported = False
    finally:
        # Retry on demand after startup, then less often for genuinely unsupported helpers.
        with _cli_support_ready:
            delay = 5 if previous is None else 60
            cache[key] = (supported, None if supported else time.monotonic() + delay)
            _cli_support_ready.notify_all()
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
        _live_state_seen.clear()
        _live_state_reprobed.clear()


def _refresh_app_process(product):
    with _app_lock:
        _app_process.pop(product.host, None)
    return _get_app_process(product)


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


def _control_target(target):
    # All seven fields round-trip through the page. In particular, JS must keep the window number exact.
    return (_send_target(target) and abs(target["window_id"]) < 2**53
            and all(_send_uuid(target[key]) for key in ("session_id", "workspace_id", "app_epoch"))
            and all(re.fullmatch(r"[A-Za-z0-9_-]{1,256}", target[key]) for key in
                    ("tab_id", "persistent_binding_generation", "binding_transition_generation")))


def _control_revision(value):
    # Opaque, including punctuation and Base64 padding. Echo it without trimming or decoding.
    return isinstance(value, str) and 1 <= len(value) <= 256 and value.isprintable()


CONTROL_VALUES = {"set_computer_use": "enabled", "set_model": "model_id", "set_next_model": "model_id"}
V2_OPS = ("controls_v2", "set_next_model")


def _control_model_id(value):
    # Compound identifiers can contain provider/model and effort components, never path roots or traversal.
    if not isinstance(value, str) or not 1 <= len(value) <= 256:
        return False
    provider, _, model = value.partition(":")
    part = r"[A-Za-z0-9][A-Za-z0-9._+-]*"
    return (provider.lower() not in ("file", "t3code", "agent-selection")
            and re.fullmatch(part, provider) is not None
            and re.fullmatch(rf"{part}(?:[:/]{part})*", model) is not None
            and not re.search(r"(?:^|[:/])(?:sk-|gh[pousr]_|github_pat_|bearer:|token:|api[_-]?key:)", value, re.I))


def _control_change(data, op, *, receipt=False):
    if op == "set_next_model" and not _send_uuid(data.get("turn_id")):
        return False
    valid = type(data.get("enabled")) is bool if op == "set_computer_use" else _control_model_id(data.get("model_id"))
    return (valid and _send_uuid(data.get("request_id"))
            and (receipt or _control_revision(data.get("expected_revision"))))


def _send_lookup(target):
    return (isinstance(target, dict) and not (target.keys() - {"session_id", "workspace_id", "tab_id"})
            and _send_uuid(target.get("session_id"))
            and all(isinstance(v, str) and v.strip() for v in target.values()))


def _send_bearer_token(value):
    return (isinstance(value, str) and 1 <= len(value) <= 4096
            and all(0x21 <= ord(ch) <= 0x7e for ch in value))


def _send_answer(answer):
    if not isinstance(answer, dict) or not answer:
        return False
    if answer.keys() == {"decision"}:
        return answer["decision"] in ("accept", "decline", "cancel")
    if answer.keys() - {"options", "text"}:
        return False
    opts, text = answer.get("options"), answer.get("text")
    if "options" in answer:
        if not isinstance(opts, list) or len(opts) > 64:
            return False
        for o in opts:
            if not isinstance(o, str) or not o.strip() or len(o) > 256:
                return False
            try:
                o.encode("utf-8")
            except UnicodeError:
                return False
    if "text" in answer:
        if not isinstance(text, str):
            return False
        try:
            if len(text.encode("utf-8")) > 8192:
                return False
        except UnicodeError:
            return False
    return bool(opts) or (isinstance(text, str) and bool(text.strip()))


def _send_ids(payload):
    """The part of a send request, or of its reply, that holds ids of the app."""
    return payload if payload.get("op") in ("receipt", "create") else payload.get("target")


def _map_send_ids(fields, change, product):
    return {key: change(value, product) if key in ("session_id", "workspace_id", "app_epoch") else value
            for key, value in fields.items()}


def send_product(payload):
    """The product whose session a send request from the map names; ValueError when its ids name both."""
    if payload.get("op") == "revoke":
        return MINIBRAIN_AGENT
    ids = _send_ids(payload)
    named = {is_minibrain_agent_id(ids[key]) for key in ("session_id", "workspace_id", "app_epoch")
             if key in ids} if isinstance(ids, dict) else set()
    if len(named) > 1:
        raise ValueError("send target mixes products")
    return MINIBRAIN_AGENT if True in named else REPOPROMPT_CE


def strip_send(payload, product):
    """A send request with the ids the product's CLI knows."""
    if payload.get("op") in ("receipt", "create"):
        return _map_send_ids(payload, strip_product_prefix, product)
    target = payload.get("target")
    return {**payload, "target": _map_send_ids(target, strip_product_prefix, product)} if isinstance(target, dict) else payload


def prefix_send(result, product):
    """A sanitized reply with the ids the map knows."""
    target = result.get("target")
    return {**result, "target": _map_send_ids(target, prefix_product_id, product)} if isinstance(target, dict) else result


def encode_direct_send(payload):
    if not isinstance(payload, dict) or not isinstance(payload.get("op"), str):
        raise ValueError("invalid send operation")
    op = payload["op"]
    if type(payload.get("version")) is not int or payload["version"] != (2 if op in V2_OPS else 1):
        raise ValueError("invalid send version")
    keys = {"version", "op"}
    if op == "resolve":
        if not _send_lookup(payload.get("target")):
            raise ValueError("invalid resolve target")
        keys.add("target")
        if "bearer_token" in payload:
            if not _send_bearer_token(payload["bearer_token"]):
                raise ValueError("invalid bearer token")
            keys.add("bearer_token")
    elif op in ("controls", "controls_v2") or op in CONTROL_VALUES:
        if not _control_target(payload.get("target")) or not _send_bearer_token(payload.get("bearer_token")):
            raise ValueError("invalid controls fields")
        keys.update(("target", "bearer_token"))
        if op in CONTROL_VALUES:
            if not _control_change(payload, op):
                raise ValueError("invalid control change")
            keys.update(("request_id", CONTROL_VALUES[op], "expected_revision"))
            if op == "set_next_model":
                keys.add("turn_id")
    elif op == "pending":
        target = payload.get("target")
        if not (_send_lookup(target) or _send_target(target)):
            raise ValueError("invalid pending target")
        keys.add("target")
        if "bearer_token" in payload:
            if not _send_bearer_token(payload["bearer_token"]):
                raise ValueError("invalid bearer token")
            keys.add("bearer_token")
    elif op == "submit":
        text = payload.get("text")
        if not _send_target(payload.get("target")) or not _send_uuid(payload.get("request_id")):
            raise ValueError("invalid submit target or request ID")
        try:
            text_bytes = len(text.encode("utf-8")) if isinstance(text, str) else -1
        except UnicodeError:
            raise ValueError("invalid send text") from None
        if not isinstance(text, str) or not text.strip() or text_bytes > 8192:
            raise ValueError("invalid send text")
        keys.update(("request_id", "target", "text"))
        if "when" in payload:
            if payload["when"] != "after_turn":
                raise ValueError("invalid send timing")
            keys.add("when")
        if "bearer_token" in payload:
            if not _send_bearer_token(payload["bearer_token"]):
                raise ValueError("invalid bearer token")
            keys.add("bearer_token")
    elif op == "receipt":
        if not all(_send_uuid(payload.get(key)) for key in ("request_id", "app_epoch")):
            raise ValueError("invalid receipt IDs")
        keys.update(("request_id", "app_epoch"))
        if "bearer_token" in payload:
            if not _send_bearer_token(payload["bearer_token"]):
                raise ValueError("invalid bearer token")
            keys.add("bearer_token")
    elif op == "revoke":
        if not _send_bearer_token(payload.get("bearer_token")):
            raise ValueError("invalid bearer token")
        keys.add("bearer_token")
    elif op == "respond":
        if (not _send_uuid(payload.get("request_id")) or not _send_target(payload.get("target"))
                or not _send_uuid(payload.get("interaction_id")) or not _send_answer(payload.get("answer"))
                or not _send_bearer_token(payload.get("bearer_token"))):
            raise ValueError("invalid respond fields")
        keys.update(("request_id", "target", "interaction_id", "answer", "bearer_token"))
    elif op == "stop":
        if (not _send_uuid(payload.get("request_id")) or not _send_target(payload.get("target"))
                or not _send_uuid(payload.get("turn_id")) or not _send_bearer_token(payload.get("bearer_token"))):
            raise ValueError("invalid stop fields")
        keys.update(("request_id", "target", "turn_id", "bearer_token"))
    elif op == "create":
        text = payload.get("text")
        try:
            text_bytes = len(text.encode("utf-8")) if isinstance(text, str) else -1
        except UnicodeError:
            raise ValueError("invalid create fields") from None
        if (not _send_uuid(payload.get("request_id")) or not _send_uuid(payload.get("workspace_id"))
                or not isinstance(text, str) or not text.strip() or text_bytes > 8192
                or not _send_bearer_token(payload.get("bearer_token"))):
            raise ValueError("invalid create fields")
        keys.update(("request_id", "workspace_id", "text", "bearer_token"))
    else:
        raise ValueError("invalid send operation")
    if payload.keys() != keys:
        raise ValueError("invalid send fields")
    try:
        raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    except UnicodeError:
        raise ValueError("invalid send text") from None
    if len(raw) > 16384:
        raise ValueError("send payload too large")
    return raw


def direct_send_error(payload, unavailable=False):
    op = payload["op"]
    read_only = op in ("resolve", "pending", "controls", "controls_v2")
    code = "app_unavailable" if unavailable or read_only else (
        "receipt_unavailable" if op == "receipt" else "outcome_unknown")
    result = {"version": 1, "status": "error", "reason": {
        "code": code, "acceptance_unknown": not unavailable and not read_only,
    }}
    if op in ("submit", "receipt", "create"):
        result.update(request_id=payload["request_id"], accepted=False, persisted=False,
                      dispatched=False, transcript_item_id=None)
    elif op in ("stop", "respond") or op in CONTROL_VALUES:
        result["request_id"] = payload["request_id"]
    if op == "pending":
        result["interaction"] = None
    if op != "resolve" or not unavailable:
        result["target"] = None
    return result


def _run_app_cli(product, cli_path, flag, raw, timeout, *, retry_start=True):
    def run(path):
        return subprocess.run([path, "--backend", "app", flag], input=raw,
                              capture_output=True, timeout=timeout, check=False)

    cli = cli_path or find_direct_send_cli(product)
    if cli is None:
        return None
    try:
        return run(cli)
    except OSError:
        # Only a failure to start can be retried. A moved app may have a new CLI path.
        if cli_path or not retry_start:
            raise
        _clear_app_process_cache()
        retry = find_direct_send_cli(product)
        if retry == cli:
            raise
        return run(retry) if retry else None


def set_operator_presence(action, *, cli_path=None, timeout=15, product=MINIBRAIN_AGENT):
    if action not in PRESENCE_ACTIONS:
        raise ValueError("invalid presence action")
    payload = {"version": 1, "request_id": str(uuid.uuid4()), "action": action,
               "targets": [{"presence_aware": True}]}
    try:
        result = _run_app_cli(product, cli_path, "--operator-presence", json.dumps(payload).encode(), timeout)
        if result is None:
            return {"status": "error", "error": "app_unavailable"}
        lines = result.stdout.splitlines()
        response = json.loads(lines[0]) if len(lines) == 1 else None
        if isinstance(response, dict) and response.get("version") == 1:
            if response.get("status") == "error":
                return response
            if (result.returncode == 0 and response.get("status") == "ok"
                    and str(response.get("request_id")).lower() == payload["request_id"]):
                return response
    except OSError:
        return {"status": "error", "error": "app_unavailable"}
    except (subprocess.SubprocessError, ValueError):
        pass
    return {"status": "error", "error": "invalid_response"}


def _unique_control_fields(pairs):
    # Duplicate JSON keys could hide an ambiguous refusal behind an apparent legacy reply.
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("duplicate control field")
    return result


def direct_send(payload, *, cli_path=None, timeout=45, product=REPOPROMPT_CE, controls=False):
    raw = encode_direct_send(payload)
    controls = controls or payload["op"] in ("controls", "controls_v2") or payload["op"] in CONTROL_VALUES
    if controls and product != MINIBRAIN_AGENT:
        raise ValueError("controls require Minibrain Agent")
    try:
        result = _run_app_cli(product, cli_path, "--agents-map-send", raw, timeout, retry_start=not controls)
        if result is None:
            return direct_send_error(payload, unavailable=True)
        lines = result.stdout.splitlines()
        if result.returncode != 0 or len(lines) != 1:
            raise ValueError("unexpected CLI output")
        response = json.loads(lines[0].decode("utf-8"), object_pairs_hook=_unique_control_fields if controls else None)
        if not isinstance(response, dict):
            raise ValueError("unexpected CLI response")
        return response
    except (OSError, subprocess.TimeoutExpired, ValueError, RecursionError):
        if not controls:
            print("%s direct-send CLI did not return a response" % product.name, file=sys.stderr)
        return direct_send_error(payload)


def _clean_interaction_text(value, limit):
    if not isinstance(value, str):
        return None
    cleaned = "".join(
        ch for ch in value
        if ch in "\n\t" or unicodedata.category(ch) not in ("Cc", "Cf", "Cs", "Co", "Cn", "Zl", "Zp")
    )
    cleaned = tasks._redact_host_paths(cleaned).strip()
    if len(cleaned) > limit:
        cleaned = cleaned[:limit]
    return cleaned


def _sanitize_interaction(raw):
    if not isinstance(raw, dict):
        return None
    inter_id = raw.get("id")
    kind = raw.get("kind")
    if not _send_uuid(inter_id) or kind not in ("question", "approval"):
        return None
    text = _clean_interaction_text(raw.get("text") if raw.get("text") is not None else "", 8000)
    if text is None or (kind == "question" and not text):
        return None
    raw_opts = raw.get("options")
    if raw_opts is None:
        raw_opts = []
    if not isinstance(raw_opts, list) or len(raw_opts) > 32:
        return None
    options, seen_ids = [], set()
    for opt in raw_opts:
        if not isinstance(opt, dict):
            return None
        opt_id = opt.get("id")
        if (not isinstance(opt_id, str) or not 1 <= len(opt_id.strip()) <= 256
                or not opt_id.isprintable() or opt_id in seen_ids):
            return None
        label = _clean_interaction_text(opt.get("label"), 1000)
        desc = _clean_interaction_text(opt.get("description") if opt.get("description") is not None else "", 4000)
        if not label or desc is None:
            return None
        seen_ids.add(opt_id)
        options.append({"id": opt_id, "label": label, "description": desc})
    return {
        "id": inter_id,
        "kind": kind,
        "text": text,
        "free_text": raw.get("free_text") is True,
        "multiple": raw.get("multiple") is True,
        "options": options,
    }


def _legacy_controls_refusal(reply):
    # Only the old decoder's exact rejection establishes that v2 is unsupported.
    # Check types too: JSON false and 0 compare equal in Python.
    reason = reply.get("reason")
    return (reply.keys() == {"version", "status", "request_id", "accepted", "persisted", "dispatched",
                             "transcript_item_id", "target", "reason"}
            and reply["version"] == 1 and reply["status"] == "error"
            and all(reply[k] is None for k in ("request_id", "transcript_item_id", "target"))
            and all(reply[k] is False for k in ("accepted", "persisted", "dispatched"))
            and reason == {"code": "unsupported_version", "acceptance_unknown": False}
            and reason["acceptance_unknown"] is False)


def _v2_models(controls, safe, token):
    active = safe.get("model_id")
    turn = controls.get("turn_id")
    pending = controls.get("next_model_id")
    choices = controls.get("next_model_ids")
    confirmation = controls.get("model_change_confirmation")
    if (not active or type(controls.get("can_set_model")) is not bool or not isinstance(controls.get("model_ids"), list)
            or type(controls.get("can_set_next_model")) is not bool or not isinstance(choices, list)
            or confirmation not in ("required", "routine_allowed")
            or ("turn_id" in controls and (not _send_uuid(turn) or token in turn))
            or (not turn and (choices or controls["can_set_next_model"] or "next_model_id" in controls))):
        return False
    provider = active.partition(":")[0] + ":"

    def eligible(value):
        return _control_model_id(value) and token not in value and value.startswith(provider)

    if "next_model_id" in controls:
        if pending == active or not eligible(pending):
            return False
        safe["next_model_id"] = pending
    if turn:
        safe["turn_id"] = turn
    menu = list(dict.fromkeys(item for item in choices if eligible(item)))
    # An armed session must stay on Codex. Agent decides which Codex models
    # support the current session and whether a change is possible this turn.
    if safe["computer_use_enabled"]:
        safe["model_ids"] = [item for item in safe["model_ids"] if eligible(item)]
        if provider != "codexExec:":
            safe["model_ids"] = []
            menu = []
    safe.update(model_change_confirmation=confirmation, next_model_ids=menu,
                can_set_computer_use=not turn and safe["can_set_computer_use"],
                can_set_next_model=bool(menu) and controls["can_set_next_model"],
                can_set_model=not turn and bool(safe["model_ids"]) and safe["can_set_model"])
    return True


def sanitize_controls(payload, response, *, receipt_op=None):
    """Only an echoed native ID can establish acceptance here, including on a receipt lookup."""
    op = payload["op"]
    write = op in CONTROL_VALUES or op == "receipt"
    unknown = {"status": "uncertain" if write else "error"}
    if (not isinstance(response, dict) or type(response.get("version")) is not int
            or not isinstance(response.get("status"), str)):
        return unknown
    if op == "controls_v2" and _legacy_controls_refusal(response):
        return {"status": "legacy"}
    status, reason = response["status"], response.get("reason")
    # The helper can report v1 failures before reaching a v2 app. These never negotiate fallback.
    # Even set_next_model and its receipts use the v1 mutation envelope.
    if op == "controls_v2":
        if response["version"] != 2 and not (response["version"] == 1 and status in ("error", "refused")):
            return unknown
    elif response["version"] != 1:
        return unknown
    if reason is not None and not isinstance(reason, dict):
        return unknown
    code = (reason or {}).get("code", status)
    ambiguous = (reason or {}).get("acceptance_unknown")
    target = response.get("target")
    token = payload["bearer_token"]
    if isinstance(target, dict) and any(token in value for value in target.values() if isinstance(value, str)):
        return unknown
    if write:
        request_id = response.get("request_id")
        matched = _send_uuid(request_id) and request_id.lower() == payload["request_id"].lower()
        epoch = payload["app_epoch"] if op == "receipt" else payload["target"]["app_epoch"]
        if (not matched or response.get("op", op) not in (op, receipt_op or op)
                or upper(response.get("app_epoch", epoch)) != epoch.upper()
                or response.get("persisted") is not False or response.get("dispatched") is not False
                or response.get("transcript_item_id") is not None):
            return unknown
        if status == "accepted":
            if (not _control_target(target) or response.get("accepted") is not True
                    or (op != "receipt" and target != payload["target"]) or reason is not None):
                return unknown
            return {"status": status, "target": target}
        if response.get("accepted") is not False or "target" not in response or target is not None:
            return unknown
        if op == "receipt" and status == "error" and code == "in_progress" and ambiguous is True:
            return {"status": "pending"}
        # An incomplete refusal or a failed receipt lookup cannot settle a change.
        refusal = ("busy", "closed_or_missing", "needs_approval")
        terminal = ("declined", "confirmation_expired", "connection_denied", "not_sendable", "manual_approval_required",
                    "confirmation_open", "stale_revision", "target_changed", "turn_changed", *refusal)
        if status in refusal and code not in terminal:
            code = status
        if (status not in ("error", "refused", *refusal) or ambiguous is not False
                or not reason or (op == "receipt" and code not in terminal)):
            return unknown
        if code in ("needs_approval", "manual_approval_required"):
            return {"status": "denied"}
    if ambiguous is not None and ambiguous is not False:
        return unknown
    if status in ("ready", "resolved", "controls"):
        if reason or not _control_target(target):
            return unknown
        if op == "resolve" and status in ("ready", "resolved"):
            return {"status": "resolved", "target": target}
        controls = response.get("controls")
        if (op not in ("controls", "controls_v2") or status != "controls" or not isinstance(controls, dict)
                or not _control_revision(controls.get("revision")) or token in controls["revision"]
                or type(controls.get("computer_use_enabled")) is not bool
                or type(controls.get("can_set_computer_use")) is not bool):
            return unknown
        if target != payload["target"]:
            return {"status": "stale"}
        safe = {key: controls[key] for key in ("revision", "computer_use_enabled", "can_set_computer_use")}
        model, choices = controls.get("model_id"), controls.get("model_ids")
        # The selected model also verifies changes. Keep it even if the menu is large or unavailable.
        if not _control_model_id(model) or token in model:
            return unknown
        # Agent groups IDs by provider. Cutting the list before version filtering
        # can drop entire providers and leave older releases as the only choices.
        menu = choices if isinstance(choices, list) else []
        eligible = list(dict.fromkeys(item for item in menu if _control_model_id(item) and token not in item))
        safe.update(model_id=model, model_ids=eligible,
                    can_set_model=bool(eligible) and controls.get("can_set_model") is True)
        if op == "controls_v2":
            if reason is not None or not _v2_models(controls, safe, token):
                return unknown
            return {"status": status, "target": target, "controls": safe, "controls_version": 2}
        if safe["computer_use_enabled"]:
            safe["can_set_model"] = False  # Legacy controls have no armed model changes.
        return {"status": status, "target": target, "controls": safe}
    if code in ("unsupported", "unsupported_method", "unsupported_version", "invalid_request", "app_unavailable"):
        return {"status": "unsupported"}
    if code in ("stale", "stale_revision", "target_changed", "turn_changed", "closed_or_missing", "target_not_resident",
                "workspace_not_active", "target_unavailable"):
        return {"status": "stale"}
    if code in ("denied", "invalid_bearer_token", "declined", "confirmation_expired", "connection_denied"):
        return {"status": "denied"}
    if code in ("pending", "in_progress", "needs_approval", "manual_approval_required"):
        return {"status": "pending"}
    if code in ("busy", "not_sendable", "confirmation_open"):
        return {"status": "busy"}
    return unknown


def sanitize_direct_send(payload, response):
    """Project the CLI protocol onto the browser boundary, never forwarding free text."""
    if not isinstance(response, dict):
        return direct_send_error(payload)
    status = response.get("status")
    if not isinstance(status, str) or not re.fullmatch(r"[a-z_]{1,40}", status):
        return direct_send_error(payload)
    op = payload["op"]
    result = {"version": 1, "status": status}
    if "target" in response:
        target = response["target"]
        result["target"] = target if _send_target(target) and all(
            re.fullmatch(r"[A-Za-z0-9_-]{1,256}", target[key])
            for key in SEND_TARGET_KEYS - {"window_id"}
        ) else None
    reason = response.get("reason")
    if isinstance(reason, dict):
        code = reason.get("code")
        result["reason"] = {
            "code": code if isinstance(code, str) and re.fullmatch(r"[a-z_]{1,40}", code) else "error",
        }
        if type(reason.get("acceptance_unknown")) is bool:
            result["reason"]["acceptance_unknown"] = reason["acceptance_unknown"]
    if op in ("submit", "receipt", "create"):
        result["request_id"] = payload["request_id"]
        result.setdefault("target", None)
        if type(response.get("accepted")) is bool:
            result.update({key: response.get(key) is True for key in ("accepted", "persisted", "dispatched")})
            item_id = response.get("transcript_item_id")
            result["transcript_item_id"] = item_id if _send_uuid(item_id) else None
        elif (status == "error" and "reason" in result
              and result["reason"]["code"] in ("invalid_request", "invalid_bearer_token",
                                               "unsupported_method", "unsupported_version")):
            result.update(accepted=False, persisted=False, dispatched=False, transcript_item_id=None)
            if "acceptance_unknown" not in result["reason"]:
                result["reason"]["acceptance_unknown"] = False
        else:
            return direct_send_error(payload)
    elif op in ("stop", "respond"):
        result["request_id"] = payload["request_id"]
        result.setdefault("target", None)
        if type(response.get("accepted")) is bool:
            result["accepted"] = response["accepted"]
    elif op == "pending":
        result.setdefault("target", None)
        if status == "waiting":
            inter = _sanitize_interaction(response.get("interaction"))
            if inter is None:
                return direct_send_error(payload)
            result["interaction"] = inter
        else:
            result["interaction"] = None
    elif op == "revoke":
        result.setdefault("target", None)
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


def _upper_id(value):
    return value.strip().upper() if isinstance(value, str) and value.strip() else None


def _opt_str(entry, key):
    value = entry.get(key)
    return value.strip() or None if isinstance(value, str) else None


_ISO_TIME = re.compile(r"(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d+))?([Zz]|[+-]\d\d:?\d\d)", re.ASCII)
_PENDING_KIND_RE = re.compile(r"[A-Za-z0-9_-]{1,40}")
_LIVE_ID_RE = re.compile(r"[A-Za-z0-9_-]{1,120}")
MAX_LIVE_STATE_FILE = 8 << 20   # 8 MiB bound for AgentsMap/live-state.json
_STEP_KEY = os.urandom(16)
_live_state_cache = {}          # path -> ((ino, mtime_ns, size), parsed_dict_or_None)
_live_state_seen = {}           # product host -> (pid, app_epoch)
_live_state_reprobed = {}       # product host -> (ino, mtime_ns, size) already reprobed once
LIVE_WORKING_STATES = frozenset({"running", "working", "waitingForQuestion", "waitingForApproval"})


def _clean_live_text(value, limit=120):
    """One-line display text from live-state.json without control characters or host paths."""
    if not isinstance(value, str):
        return None
    one_line = " ".join("".join(ch if ch.isprintable() else " " for ch in value).split())
    cleaned = tasks._clean_text(tasks._redact_host_paths(tasks._redact_chat_paths(one_line)), limit)
    return cleaned or None


def _iso_unix_time(value, *, precise=False):
    """Unix seconds from an ISO-8601 timestamp with a timezone, or None."""
    match = _ISO_TIME.fullmatch(value.strip()) if isinstance(value, str) else None
    if not match:
        return None
    stamp, fraction, tz = match.groups()
    if precise and fraction:
        stamp += "." + fraction[:6].ljust(6, "0")   # Python 3.9 accepts three or six digits
    if tz in ("Z", "z"):
        tz = "+00:00"
    elif ":" not in tz:
        tz = tz[:3] + ":" + tz[3:]
    try:
        at = datetime.datetime.fromisoformat(stamp + tz).timestamp()
    except (ValueError, OverflowError):
        return None
    return (at if precise else int(at)) if math.isfinite(at) and at > 0 else None


def _safe_pending_kind(value):
    if not isinstance(value, str):
        return None
    text = value.strip()
    return text if _PENDING_KIND_RE.fullmatch(text) else None


def _safe_live_id(value):
    """Sanitize an opaque UUID/slug live-state identifier (max 120 chars, zero content)."""
    if not isinstance(value, str):
        return None
    text = value.strip()
    return text if _LIVE_ID_RE.fullmatch(text) else None


def _live_pending_id(entry, state, pending):
    is_waiting = pending or (isinstance(state, str) and state.startswith("waitingFor"))
    return _safe_live_id(entry.get("pending_interaction_id")) if is_waiting else None


def _live_active_turn_id(entry, state):
    return _safe_live_id(entry.get("active_turn_id")) if state in LIVE_WORKING_STATES else None


def _live_run_state(entry):
    """(state, has_pending_interaction, safe_pending_kind) from one live-state session entry."""
    state = _clean_live_text(entry.get("run_state"), 40)
    pending = entry.get("has_pending_interaction") is True
    raw_kind = _opt_str(entry, "pending_kind")
    kind = _safe_pending_kind(raw_kind)
    if pending and (not state or not state.startswith("waitingFor") or state == "waitingForUser"):
        low = (raw_kind or "").lower()
        if "approval" in low or "permission" in low:
            state = "waitingForApproval"
        elif "question" in low or "ask" in low:
            state = "waitingForQuestion"
        elif not state or not state.startswith("waitingFor"):
            state = "waitingForUser"
    is_waiting = pending or (isinstance(state, str) and state.startswith("waitingFor"))
    return state, pending, (kind if is_waiting else None)


def _parse_live_state(raw, mtime):
    try:
        data = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError, RecursionError):
        return None
    if not isinstance(data, dict):
        return None
    version = data.get("version")
    pid = data.get("pid")
    windows = data.get("windows")
    sessions = data.get("sessions")
    if (type(version) is not int or version != 1
            or type(pid) is not int or pid <= 0
            or not isinstance(windows, list)
            or not isinstance(sessions, dict)):
        return None
    clean_windows = [w for w in windows if isinstance(w, dict)]
    clean_sessions = {}
    for raw_sid, entry in sessions.items():
        sid = _upper_id(raw_sid)
        if sid and isinstance(entry, dict):
            clean_sessions[sid] = entry
    updated = _iso_unix_time(data.get("updated_at")) or int(mtime)
    parsed = {
        "version": 1,
        "app_epoch": _opt_str(data, "app_epoch"),
        "pid": pid,
        "updated_at": data.get("updated_at") if isinstance(data.get("updated_at"), str) else None,
        "updated": updated,
        "windows": clean_windows,
        "sessions": clean_sessions,
    }
    # Build 84 writes null after Disconnect. Earlier builds omit the field altogether.
    if "connection_token_id" in data:
        token_id = data["connection_token_id"]
        if token_id is None or isinstance(token_id, str):
            parsed["connection_token_id"] = token_id
    return parsed


def _load_live_state_with_proc(base, product, other_bases=(), *, proc=None):
    """(parsed_or_None, proc) for <base>/AgentsMap/live-state.json against one consistent AppProcess snapshot.

    Refuses symlinks, non-regular files, cross-app links, oversized/malformed files, pre-launch mtimes,
    and stale PIDs. Cached by (ino, mtime_ns, size); forces at most one bounded process re-probe when a
    freshly written file reports a different PID or a new app_epoch for the same PID.
    """
    current_proc = proc
    if not base:
        return None, current_proc
    agents_dir = os.path.join(base, "AgentsMap")
    path = os.path.join(agents_dir, "live-state.json")
    foreign = _foreign_folders(base, other_bases)
    if _in_other_app(agents_dir, base, foreign) or _in_other_app(path, base, foreign):
        return None, current_proc
    dir_fd = -1
    try:
        dir_fd = os.open(agents_dir, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
        fd = os.open("live-state.json", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, dir_fd=dir_fd)
    except OSError:
        return None, current_proc
    finally:
        if dir_fd >= 0:
            os.close(dir_fd)
    try:
        with os.fdopen(fd, "rb") as handle:
            info = os.fstat(handle.fileno())
            if not stat.S_ISREG(info.st_mode):
                return None, current_proc
            key = (info.st_ino, info.st_mtime_ns, info.st_size)
            with _cache_lock:
                hit = _live_state_cache.get(path)
            if hit is not None and hit[0] == key:
                parsed = hit[1]
            else:
                if info.st_size > MAX_LIVE_STATE_FILE:
                    parsed = None
                else:
                    raw = handle.read(MAX_LIVE_STATE_FILE + 1)
                    parsed = None if len(raw) > MAX_LIVE_STATE_FILE else _parse_live_state(raw, info.st_mtime)
                with _cache_lock:
                    if len(_live_state_cache) >= 256:
                        _live_state_cache.clear()
                    _live_state_cache[path] = (key, parsed)
    except OSError:
        return None, current_proc
    if parsed is None:
        return None, current_proc
    if current_proc is None:
        current_proc = _get_app_process(product)
    with _app_lock:
        last_seen = _live_state_seen.get(product.host)
        already_reprobed = _live_state_reprobed.get(product.host) == key
    epoch_changed = (last_seen is not None and last_seen[0] == parsed["pid"]
                     and last_seen[1] != parsed["app_epoch"])
    if (not already_reprobed and info.st_mtime >= current_proc.probed_wall
            and (current_proc.pid != parsed["pid"] or epoch_changed)):
        with _app_lock:
            _live_state_reprobed[product.host] = key
        current_proc = _refresh_app_process(product)
    if current_proc.pid is None or current_proc.pid != parsed["pid"]:
        return None, current_proc
    if current_proc.started_at is not None and info.st_mtime + 1 < current_proc.started_at:
        return None, current_proc
    with _app_lock:
        _live_state_seen[product.host] = (parsed["pid"], parsed["app_epoch"])
    return parsed, current_proc


def _load_live_state(base, product, other_bases=()):
    """Read and validate <base>/AgentsMap/live-state.json when written by the currently running app."""
    return _load_live_state_with_proc(base, product, other_bases)[0]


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


def indexed_session_ids(base, ws_files, other_bases=()):
    """Every session id in the session indexes of these workspaces, with or without a tab. An index that cannot
    be read is left out."""
    foreign, found = _foreign_folders(base, other_bases), set()
    for _, ws_dir in session_dirs(base, ws_files, ws_files.keys()):
        index_path = os.path.join(ws_dir, "AgentSessions", "AgentSessionIndex.json")
        if _in_other_app(index_path, base, foreign):
            continue
        try:
            entries = entries_of(index_path)
        except (OSError, ValueError):
            continue
        found.update(filter(None, (upper(entry.get("id")) for entry in entries)))
    return found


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


_REAL_APP_STARTED = app_started


def _live_state_snapshot(base, product, other_bases=(), *, load=True):
    """(started_at, live_or_None) from one consistent AppProcess snapshot, while still honoring patched app_started."""
    if app_started is _REAL_APP_STARTED:
        proc = _get_app_process(product)
        if not load:
            return proc.started_at, None
        live, proc = _load_live_state_with_proc(base, product, other_bases, proc=proc)
        return proc.started_at, live
    started = app_started(product)
    if not load or started is None:
        return started, None
    return started, _load_live_state(base, product, other_bases)


_session_cache = {}  # session file path -> ((ino, mtime_ns), size, facts); only changed files are parsed again
_outlines = {}  # agent id -> threads.outline() of its session, as of the last collect that showed it
_outline_paths = {}  # agent id -> session file path, for open sessions whose outline may be read on demand
_outline_wanted = set()  # session file paths asked for by outline(); kept fresh on collect while open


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


NOOP = "[rp:noop]"   # an agent's whole reply to an update that needs nothing; the app hides it only when no tool was used


def _clean_reply(text):
    """Strip standalone [rp:noop] lines (including CRLF or merged into a multi-part assistant activity)."""
    if not isinstance(text, str):
        return ""
    if NOOP not in text:
        return text.strip()
    out, dropped = [], False
    for line in text.splitlines():
        if line.strip() == NOOP:
            dropped = True
            continue
        if dropped and not line.strip() and (not out or not out[-1].strip()):
            continue
        dropped = False
        out.append(line)
    return "\n".join(out).strip()


def _hidden(act):
    if act.get("quietCheckInWakeID"):
        return True
    text = act.get("text")
    return isinstance(text, str) and bool(text.strip()) and not _clean_reply(text)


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
                if _hidden(act):
                    continue
                at = unix_time(act.get("timestamp"))
                if at and (latest is None or at > latest):
                    latest = at
        if latest is not None:
            replies.append(int(latest))
    if not replies:
        return ()
    return tuple(sorted(set(replies))[-100:])


def outline(agent_id, read):
    """What collect() last saw of an agent's conversation, without its words: see threads.outline. One that it has not seen
    since this server started, as its tab is closed, is read once: `read()` gives it as read_messages() does with `since`."""
    with _cache_lock:
        path = _outline_paths.get(agent_id)
        if path is not None:
            if len(_outline_wanted) >= 4096:
                _outline_wanted.clear()
            _outline_wanted.add(path)
    if path is not None:
        try:
            said = session_facts(path)[9]
            with _cache_lock:
                _outlines[agent_id] = said
            return said
        except FileNotFoundError:
            with _cache_lock:
                _outline_paths.pop(agent_id, None)
                _outline_wanted.discard(path)
        except (OSError, ValueError):
            pass
    with _cache_lock:
        if agent_id in _outlines:
            return _outlines[agent_id]
    found = read()
    said = threads.outline(found["turns"]) if found["ok"] else ()
    with _cache_lock:
        _outlines[agent_id] = said
    return said


def session_facts(path):
    """Usage, run state, message times, reply times, display metadata, the conversation without its words and the save time
    from one session file."""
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
        facts = context_usage(session) + (state if isinstance(state, str) else None, sent_times(session), reply_times(session)) + metadata + (
            threads.outline(turns(session)),)
        hit = (key, info.st_size, facts)
        with _cache_lock:
            _session_cache[path] = hit
    return hit[2] + (info.st_mtime,)


# ---------------------------------------------------------------- one conversation

MAX_CHAT_FILE = 128 << 20   # a session file larger than this is not opened as a conversation
_NOISE = re.compile(
    r"<operator_presence\b[^>]*/>|<operator_presence\b[^>]*>.*?</operator_presence>"
    r"|<(repoprompt_session_oversight(?:_status_changes)?)\b[^>]*(?:/>|>.*?</\1>)", re.DOTALL)
_CROSS_SESSION = re.compile(r"<cross_session_message\b[^>]*>(.*?)</cross_session_message>", re.DOTALL)
_CROSS_CONTEXT = re.compile(r"<context\b[^>]*>.*?</context>", re.DOTALL)
_WRAPPER_TAG = re.compile(r"</?(?:client_message|cross_session_message)\b[^>]*>")
_MESSAGE_TAG = re.compile(r"</?message\b[^>]*>")


def clean_request(text):
    """What a person or another agent wrote, without what the app put around it."""
    if not isinstance(text, str):
        return ""
    text = _CROSS_SESSION.sub(lambda match: _MESSAGE_TAG.sub("", _CROSS_CONTEXT.sub("", match.group(1))), _NOISE.sub("", text))
    return _WRAPPER_TAG.sub("", text).strip()


def _chat_message(row, role, text, fallback_id):
    return {"id": str(row.get("id") or fallback_id), "role": role, "text": text, "at": unix_time(row.get("timestamp"))}


def _items(value):
    return [item for item in value if isinstance(item, dict)] if isinstance(value, list) else []


def _marked(message, **marks):
    return {**message, **{name: True for name, value in marks.items() if value}}


def _old_messages(session):
    """The messages of a session saved before there were turns."""
    messages = []
    for number, item in enumerate(_items(session.get("items"))):
        said_by = {item[key] for key in ("role", "itemKind", "kind") if isinstance(item.get(key), str)}
        role = next(iter(said_by)) if said_by in ({"user"}, {"assistant"}) else None   # a tool call has a kind of its own
        text = clean_request(item.get("text")) if role == "user" else _clean_reply(item.get("text"))
        if role and isinstance(text, str) and text.strip():
            messages.append(_chat_message(item, role, text.strip(), "item-%d" % number))
    return messages


CUT_OFF = 120   # seconds: a message this soon after an agent's last words may have come before it was done


def turns(session):
    """A saved session as threads.place() takes it: who wrote what, turn by turn, without tool calls."""
    transcript, found, taken, follows = session.get("transcript"), [], False, None
    saved = _items(transcript.get("turns")) if isinstance(transcript, dict) else []
    at_work = session.get("lastRunState") in ("running", "waitingForQuestion", "waitingForApproval")   # in waitingForUser it has had its say
    for number in reversed(range(len(saved))):
        turn, last = saved[number], number == len(saved) - 1
        request = turn.get("request") if isinstance(turn.get("request"), dict) else {}
        acts = [act for span in _items(turn.get("responseSpans")) for act in _items(span.get("activities"))]
        # A message can be saved before a busy agent takes it: only what the agent does afterwards shows that it did.
        short = turn.get("retentionTier") not in (None, "full")
        taken = taken or short or any(act.get("role") not in ("system", "note", "error") for act in acts)
        text, messages = clean_request(request.get("text")), []
        ext_meta = request.get("externalInputMetadata")
        ext_req = ext_meta.get("requestId") if isinstance(ext_meta, dict) else None
        if text:
            msg = _marked(_chat_message(request, "user", text, "turn-%d" % number), unread=not taken,
                          other=request.get("crossSessionAttribution") or text.startswith((threads.BRIDGE_MARK, threads.NOTICE_MARK)))
            sender = request.get("crossSessionAttribution")
            if isinstance(sender, dict) and isinstance(sender.get("sourceName"), str) and sender["sourceName"].strip():
                msg["sender"] = sender["sourceName"].strip()[:120]
            if _send_uuid(ext_req) and not msg.get("other"):
                msg["request"] = ext_req.lower()
            messages.append(msg)
        raw = ""
        for step, act in enumerate(acts):
            raw = act.get("text")
            raw = raw.strip() if act.get("role") == act.get("itemKind") == "assistant" and isinstance(raw, str) else ""
            said = _clean_reply(raw) if raw else ""
            if raw:
                messages.append(_marked(_chat_message(act, "assistant", said or raw, "turn-%d-%d" % (number, step)),
                                        quiet=_hidden(act) or not said, partial=act.get("isStreaming") is True))
        ended = unix_time(turn.get("completedAt")) or unix_time(turn.get("lastActivityAt")) or max((m["at"] or 0 for m in messages), default=0)
        # A turn that ends in anything but whole words was cut off by the next message. One that ends in them may have been: the
        # app saves it like one that was done.
        whole = (turn.get("conclusionActivityID") or (acts and raw)) and not (acts and acts[-1].get("isStreaming") is True)
        cut = not last and (not whole or (follows is not None and follows - ended < CUT_OFF and "maybe"))
        found.append({**_marked({"messages": messages, "ended": None if last and at_work else ended}, short=short), **({"cut": cut} if cut else {})})
        follows = messages[0]["at"] if text else None
    return found[::-1] or [{"messages": _old_messages(session), "ended": 0}]


def conversation(session):
    """Every message of a saved session, oldest first. What the app itself does not show is left out."""
    return [message for turn in turns(session) for message in turn["messages"] if not message.get("quiet")]


def _session_file(base, sid, ws_id, other_bases):
    """The file of one session from the app's own indexes, or None."""
    foreign, best = _foreign_folders(base, other_bases), None
    ws_files, _ = workspace_files(base, other_bases)
    for wid, ws_dir in session_dirs(base, ws_files, ws_files.keys()):
        folder = os.path.join(ws_dir, "AgentSessions")
        index_path = os.path.join(folder, "AgentSessionIndex.json")
        if _in_other_app(index_path, base, foreign):
            continue
        try:
            entries, index_mtime = _entries_with_mtime(index_path, invalidate=False)
        except (OSError, ValueError):
            continue
        for entry in entries:
            if upper(entry.get("id")) != sid or (ws_id and (upper(entry.get("workspaceID")) or wid) != ws_id):
                continue
            path = os.path.join(folder, os.path.basename(str(entry.get("filename") or "AgentSession-%s.json" % sid)))
            rank = entry_freshness(entry, index_mtime)
            if (best is None or rank > best[0]) and not _in_other_app(path, base, foreign):
                best = rank, path
    return best and best[1]


def _read_session(path):
    """One session file: a regular file of a sane size; links are not followed."""
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    with os.fdopen(fd, "rb") as handle:
        if not stat.S_ISREG(os.fstat(handle.fileno()).st_mode):
            raise ValueError("not a regular file")
        raw = handle.read(MAX_CHAT_FILE + 1)
    if len(raw) > MAX_CHAT_FILE:
        raise ValueError("too large")
    session = json.loads(raw.decode("utf-8"))
    if not isinstance(session, dict):
        raise ValueError("not an object")
    return session


PROGRESS_STATES = frozenset({"running", "working"})
_RUNNING_STATUSES = frozenset({"running", "in_progress", "inprogress", "pending", "executing", "streaming", "working"})
_EDIT_TOOLS = frozenset({"apply_edits", "edit_file", "write_file", "replace_file_content", "multi_replace_file_content",
                         "file_edit", "str_replace", "patch_file", "create_file", "file_actions", "edit", "write"})
_READ_TOOLS = frozenset({"read_file", "view_file", "view_file_outline", "view_code_item", "get_file_tree", "list_dir", "read"})
_SEARCH_TOOLS = frozenset({"file_search", "grep_search", "find_by_name", "glob", "ripgrep", "search", "grep"})
_SHELL_TOOLS = frozenset({"run_command", "bash", "shell", "exec", "terminal", "command_execution", "run_shell"})
_WEB_TOOLS = frozenset({"search_web", "web_search", "read_url", "fetch", "web_fetch"})
_ORACLE_TOOLS = frozenset({"ask_oracle", "context_builder"})
_SUBAGENT_TOOLS = frozenset({"agent_run", "invoke_subagent", "task", "delegate", "subagent"})
_GIT_TOOLS = frozenset({"git"})


def _clean_progress_step(value, limit=120):
    return _clean_live_text(value, limit) or ""


def _safe_basename(value):
    if not isinstance(value, str) or not value.strip():
        return ""
    cleaned = value.strip().rstrip("/\\")
    base = os.path.basename(cleaned)
    if (not base or base in (".", "..") or "/" in base or "\\" in base or len(base) > 60
            or not base.isprintable() or tasks._redact_host_paths(base) != base):
        return ""
    return base


def _safe_turn_id(value):
    if not isinstance(value, str):
        return None
    text = value.strip()
    if (not 1 <= len(text) <= 256 or not text.isprintable() or text[:1] in ("/", "\\", "~")
            or tasks._redact_host_paths(tasks._redact_chat_paths(text)) != text):
        return None
    return text


def _activity_tool_name(act):
    for container in (act, act.get("toolExecution"), act.get("toolCall")):
        if not isinstance(container, dict):
            continue
        for key in ("toolName", "tool", "name"):
            value = container.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()
    return ""


def _activity_path(act):
    containers = [act]
    for key in ("toolExecution", "toolCall", "arguments", "input", "params"):
        nested = act.get(key)
        if isinstance(nested, dict):
            containers.append(nested)
            for sub in ("arguments", "input", "params"):
                if isinstance(nested.get(sub), dict):
                    containers.append(nested[sub])
    for container in containers:
        for key in ("filePath", "file_path", "path", "Path", "target_file", "TargetFile", "file"):
            base = _safe_basename(container.get(key))
            if base:
                return base
    return ""


def _act_is_running(act):
    if act.get("isStreaming") is True or act.get("isComplete") is False or act.get("completed") is False:
        return True
    status = act.get("status")
    return isinstance(status, str) and status.strip().lower() in _RUNNING_STATUSES


def _act_kind(act):
    for key in ("itemKind", "kind"):
        raw = act.get(key)
        if isinstance(raw, str) and raw.strip():
            return raw.strip()
    return ""


def _act_is_tool(act):
    role = act.get("role").strip() if isinstance(act.get("role"), str) else ""
    kind = _act_kind(act)
    if role == "assistant" and kind == "assistant":
        return False
    return kind not in ("toolResult", "tool_result")


def _format_activity_step(act):
    role = act.get("role").strip() if isinstance(act.get("role"), str) else ""
    kind = _act_kind(act)
    if role == "assistant" and kind == "assistant":
        return "Writing reply" if _act_is_running(act) else ""
    title = ""
    for key in ("title", "label", "summary", "description"):
        raw = act.get(key)
        if isinstance(raw, str) and raw.strip():
            title = raw.strip().splitlines()[0]
            break
    if kind.lower() in ("thinking", "reasoning") or role.lower() in ("thinking", "reasoning"):
        return _clean_progress_step(title) or "Thinking"
    tool = _activity_tool_name(act)
    base = _activity_path(act)
    if title:
        cleaned = _clean_progress_step(title)
        if cleaned and cleaned != "[path]":
            return cleaned
    if tool:
        norm = tool.rsplit("__", 1)[-1].rsplit(".", 1)[-1].strip().lower()
        if norm in _EDIT_TOOLS:
            return _clean_progress_step(("Editing " + base) if base else "Editing file")
        if norm in _READ_TOOLS:
            return _clean_progress_step(("Reading " + base) if base else "Reading files")
        if norm in _SEARCH_TOOLS:
            return "Searching files"
        if norm in _SHELL_TOOLS:
            return "Running shell command"
        if norm in _WEB_TOOLS:
            return "Searching the web"
        if norm in _ORACLE_TOOLS:
            return "Consulting Oracle"
        if norm in _SUBAGENT_TOOLS:
            return "Running subagent"
        if norm in _GIT_TOOLS:
            return "Checking git"
        return _clean_progress_step((tool + " " + base) if base else tool)
    if kind not in ("toolResult", "tool_result"):
        text = act.get("text")
        if isinstance(text, str):
            for line in text.splitlines():
                if line.strip():
                    return _clean_progress_step(line)
    return ""


def turn_progress(session):
    """Current live step of an active turn in a saved session, or None when not running."""
    state = session.get("lastRunState") if isinstance(session, dict) else None
    if not isinstance(state, str) or state not in PROGRESS_STATES:
        return None
    transcript = session.get("transcript")
    saved = _items(transcript.get("turns")) if isinstance(transcript, dict) else []
    if not saved:
        return {"step": "", "since": None, "turn_id": None, "can_stop": False}
    turn = saved[-1]
    if turn.get("completedAt") is not None:
        return {"step": "", "since": unix_time(turn.get("completedAt")), "turn_id": None, "can_stop": False}
    request = turn.get("request") if isinstance(turn.get("request"), dict) else {}
    req_id = request.get("id")
    turn_id = req_id if _send_uuid(req_id) else _safe_turn_id(turn.get("id") or req_id)

    def usable(act):
        if _hidden(act):
            return False
        role = act.get("role").strip() if isinstance(act.get("role"), str) else ""
        kind = _act_kind(act)
        return role not in ("user", "system", "note", "error") and kind not in ("user", "note", "system", "error")

    acts = [act for span in _items(turn.get("responseSpans")) for act in _items(span.get("activities")) if usable(act)]
    chosen = (next((act for act in reversed(acts) if _act_is_running(act) and _act_is_tool(act)), None)
              or next((act for act in reversed(acts) if _act_is_running(act)), None)
              or next((act for act in reversed(acts) if _act_is_tool(act)), None))
    step = _format_activity_step(chosen) if chosen else ""
    since = ((unix_time(chosen.get("timestamp")) if chosen else None)
             or unix_time(turn.get("lastActivityAt")) or unix_time(request.get("timestamp")))
    return {"step": step, "since": since, "turn_id": turn_id, "can_stop": False}


def _live_progress(live, sid, session):
    """(progress, live_working_override) from live-state.json for one session, or (None, None) to fall back."""
    lentry = live["sessions"].get(sid) if live else None
    if not lentry:
        return None, None
    live_state, _, live_pending_kind = _live_run_state(lentry)
    if live_state is None:
        return None, None
    if live_state not in LIVE_WORKING_STATES:
        return None, False
    raw_active_turn_id = lentry.get("active_turn_id")
    active_turn_absent = raw_active_turn_id is None or (isinstance(raw_active_turn_id, str) and not raw_active_turn_id.strip())
    live_active_turn_id = _safe_live_id(raw_active_turn_id)
    raw_turn_id = lentry.get("last_turn_id")
    turn_id_absent = raw_turn_id is None or (isinstance(raw_turn_id, str) and not raw_turn_id.strip())
    live_turn_id = _safe_turn_id(raw_turn_id)
    effective_turn_id = live_active_turn_id if live_active_turn_id is not None else (
        live_turn_id if active_turn_absent else None
    )
    effective_absent = active_turn_absent and turn_id_absent
    raw_step = lentry.get("current_step")
    step = _clean_progress_step(raw_step) if isinstance(raw_step, str) else ""
    safe_pk = _safe_pending_kind(live_pending_kind)
    fallback = turn_progress(session)
    same_turn = (isinstance(fallback, dict)
                 and (effective_turn_id is None or fallback.get("turn_id") in (None, effective_turn_id)))
    # Never inherit a disk turn_id/step when live active_turn_id or last_turn_id was provided but rejected as unsafe.
    can_reuse_fallback = same_turn and (effective_turn_id is not None or effective_absent)
    if step:
        turn_id = effective_turn_id if effective_turn_id is not None else (
            fallback.get("turn_id") if (effective_absent and can_reuse_fallback) else None
        )
        since = (fallback.get("since") if can_reuse_fallback else None) or live["updated"]
        prog = {"step": step, "since": since, "turn_id": turn_id, "can_stop": False}
        if live_active_turn_id is not None:
            prog["active_turn_id"] = live_active_turn_id
        if safe_pk:
            prog["pending_kind"] = safe_pk
        return prog, True
    if can_reuse_fallback:
        prog = dict(fallback)
        if effective_turn_id is not None and (live_active_turn_id is not None or prog.get("turn_id") is None):
            prog["turn_id"] = effective_turn_id
        if live_active_turn_id is not None:
            prog["active_turn_id"] = live_active_turn_id
        if safe_pk:
            prog["pending_kind"] = safe_pk
        return prog, True
    prog = {"step": "", "since": live["updated"], "turn_id": effective_turn_id, "can_stop": False}
    if live_active_turn_id is not None:
        prog["active_turn_id"] = live_active_turn_id
    if safe_pk:
        prog["pending_kind"] = safe_pk
    return prog, True


def _live_session_file(base, sid, lws, other_bases):
    """Best-effort session file lookup for a brand-new live session before AgentSessionIndex updates."""
    if not lws or not sid or "/" in sid or "\\" in sid or ".." in sid:
        return None
    foreign = _foreign_folders(base, other_bases)
    ws_files, _ = workspace_files(base, other_bases)
    filename = os.path.basename("AgentSession-%s.json" % sid)
    for wid, ws_dir in session_dirs(base, ws_files, {lws}):
        if wid != lws:
            continue
        candidate = os.path.join(ws_dir, "AgentSessions", filename)
        if not _in_other_app(candidate, base, foreign) and os.path.isfile(candidate):
            return candidate
    return None


def read_messages(base, session_id, ws_id=None, limit=24, before=None, *, since=None, product=REPOPROMPT_CE, other_bases=()):
    """One page of a session's conversation, oldest first. `before` is an earlier page's `earlier`: how many
    messages come before that page. With `since`, all its `turns` instead, and whether the agent can be at work on the
    last. Errors are fixed codes; nothing read here is kept."""
    sid = upper(strip_product_prefix(session_id, product))
    wanted_ws = upper(strip_product_prefix(ws_id, product))
    try:
        path = _session_file(base, sid, wanted_ws, other_bases)
        session = file_mtime = None
        if path is not None:
            try:
                session = _read_session(path)
                file_mtime = os.stat(path).st_mtime
            except FileNotFoundError:
                session = None
        need_live = session is None or before is None or since is not None
        started, live = _live_state_snapshot(base, product, other_bases, load=need_live)
        if session is None:
            lentry = live["sessions"].get(sid) if live is not None else None
            lws = _upper_id(lentry.get("workspace_id")) if lentry else None
            if lentry is None or (wanted_ws and lws != wanted_ws):
                return {"ok": False, "error": "closed_or_missing"}
            direct = _live_session_file(base, sid, lws, other_bases)
            if direct is not None:
                try:
                    session = _read_session(direct)
                    file_mtime = os.stat(direct).st_mtime
                except FileNotFoundError:
                    session = {}
            else:
                session = {}
        working = file_mtime is not None and file_mtime >= (started or math.inf)
        live_prog, live_working = _live_progress(live, sid, session) if live is not None else (None, None)
        if live_working is not None:
            working = live_working
        if before is None and working:
            progress = live_prog if live_working is not None else turn_progress(session)
        else:
            progress = None
        if since is not None:   # a crash leaves the last state behind: see collect
            return {"ok": True, "host": product.host, "turns": turns(session), "working": working,
                    **({"progress": progress} if progress is not None else {})}
        messages = conversation(session)
    except FileNotFoundError:
        return {"ok": False, "error": "closed_or_missing"}
    except (OSError, ValueError, RecursionError):   # the text can hold a path
        return {"ok": False, "error": "unavailable"}
    end = len(messages) if before is None else min(int(before), len(messages))
    start = max(0, end - limit)
    return {"ok": True, "host": product.host, "messages": messages[start:end], "earlier": start or None,
            **({"progress": progress} if progress is not None else {})}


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


@lru_cache(maxsize=1024)
def _saved_roots(path, mtime, size):
    """The folders that a workspace's file names. No more is kept of it, as it can be large."""
    workspace = read_json(path)
    roots = workspace.get("repoPaths") if isinstance(workspace, dict) else None
    return tuple(root for root in roots if isinstance(root, str)) if isinstance(roots, list) else ()


def _saved_brain(path, known):
    """[the real path of the one brain that a closed workspace shows]. Empty if it shows none, or if its file can't be
    read. Several count as none, as nothing tells to which of them an old session there belongs. `known` {folder: the
    same for it} is filled here, as many workspaces name the same folders."""
    try:
        info = os.stat(path)
        roots = _saved_roots(path, info.st_mtime_ns, info.st_size)
    except (OSError, ValueError, RecursionError):
        return []
    for root in roots:
        if root not in known:
            known[root] = []
            minibrain_roots([root], known[root])
    found = {brain for root in roots for brain in known[root]}
    return list(found) if len(found) == 1 else []


def available(base):
    """Whether the app has saved state to read here."""
    return os.path.isfile(os.path.join(base, "windowSessions.json"))


def workspace_roots(base, other_bases=(), product=None):
    """Known workspace folder paths from open windows, live windowless workspaces, and saved workspaces."""
    found, seen = [], set()

    def add(path):
        if isinstance(path, str) and path and path not in seen:
            seen.add(path)
            found.append(path)

    products = (product,) if product is not None else (MINIBRAIN_AGENT, REPOPROMPT_CE)
    for prod in products:
        live = _load_live_state(base, prod, other_bases)
        if live is not None:
            for entry in live["windows"]:
                add(entry.get("primary_repo_path"))
            break
    try:
        sessions = load_json(os.path.join(base, "windowSessions.json")).get("windows", [])
    except (OSError, ValueError):
        sessions = []
    for entry in sessions if isinstance(sessions, list) else ():
        if isinstance(entry, dict):
            add(entry.get("primaryRepoPath"))
    try:
        ws_files, _ = workspace_files(base, other_bases)
    except OSError:
        ws_files = {}
    for path in ws_files.values():
        try:
            info = os.stat(path)
            roots = _saved_roots(path, info.st_mtime_ns, info.st_size)
        except (OSError, ValueError, RecursionError):
            continue
        for root in roots:
            add(root)
    return found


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


def collect(base, recent=False, known=(), brain_roots=None, saved_tabs=None, product=REPOPROMPT_CE, other_bases=(),
            on_live=None, project_roots=None):
    """One graph document. Only the fields named here leave the app's files.

    `known` holds window ids as the map knows them; another product's are ignored.

    `brain_roots`, when given, is filled with {real brain path: [ids of the windows that show it]}, so the
    server can tell which watched-folder brains this source already shows. It is not part of the document.
    `saved_tabs`, when given, receives every open tab of the windows read, shown or not:
    {"sessions": [{id, ws, tab}, `closed` in a closed window, `recent` if active in the last 24 hours], "workspaces":
    [id], "complete": False when a window's tabs were unreadable, "running": [the link scheme] while the app runs,
    "names": {session id: (workspace id, name)} of every session the app remembers, with or without a tab, and None as
    the name of a subagent, "brains": like `brain_roots`, with those closed workspaces of the sessions that show one
    brain}. The server checks deep links against it (see routing.Roster); it is not part of the document."""
    known = {strip_product_prefix(wid, product) for wid in known if wid.startswith(product.id_prefix)}
    warnings = []
    windows, seen, primary_paths = [], {}, {}
    ws_brains = {}  # workspace id -> real paths of its brains
    system_ws = set()  # RepoPrompt's own workspaces (e.g. Default): hidden unless they hold a shown agent
    started, live = _live_state_snapshot(base, product, other_bases, load=True)
    if on_live is not None:
        on_live(live)   # share this validated read with follows without exposing the file on the graph
    live_sessions = live["sessions"] if live is not None else {}
    live_window_tabs = {}       # wid -> active_tab_id from live-state.json when present
    live_window_sessions = {}   # wid -> active_session_id from live-state.json when present
    if live is not None:
        for entry in live["windows"]:
            wid = _upper_id(entry.get("workspace_id"))
            if not wid:
                continue
            primary_path = entry.get("primary_repo_path")
            primary_paths.setdefault(wid, []).append(primary_path)
            if entry.get("is_system_workspace") is True:
                system_ws.add(wid)
            is_windowless = entry.get("is_windowless") is True
            active_tab = _upper_id(entry.get("active_tab_id"))
            active_session = _upper_id(entry.get("active_session_id"))
            if active_tab and wid not in live_window_tabs:
                live_window_tabs[wid] = active_tab
            if active_session and wid not in live_window_sessions:
                live_window_sessions[wid] = active_session
            if wid in seen:
                if not is_windowless:
                    if not seen[wid].pop("windowless", None):
                        seen[wid]["count"] += 1
                if "folder" not in seen[wid]:
                    folder = repo_folder(primary_path)
                    if folder is not None:
                        seen[wid]["folder"] = folder
                if seen[wid]["tab"] is None and active_tab:
                    seen[wid]["tab"] = active_tab
                if seen[wid]["session"] is None and active_session:
                    seen[wid]["session"] = active_session
                continue
            raw_name = _clean_live_text(entry.get("workspace_name"), 120)
            seen[wid] = {"id": wid, "name": raw_name or "Untitled workspace", "count": 1,
                         "tab": active_tab, "session": active_session}
            if is_windowless:
                seen[wid]["windowless"] = True
            folder = repo_folder(primary_path)
            if folder is not None:
                seen[wid]["folder"] = folder
            windows.append(seen[wid])
    else:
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

    links = sorted(set(read_links(os.path.join(base, "Overseer", "continuity.sqlite"))))
    linked = {sid for pair in links for sid in pair}
    link_targets = {target for _, target in links}
    now_unix = time.time()
    recent_after = now_unix - APPLE_EPOCH - RECENT_SECONDS
    recent_after_unix = now_unix - RECENT_SECONDS

    ws_files, names = workspace_files(base, other_bases)
    # Read saved tabs for open windows and known closed workspaces.
    open_tab, pinned, stashed = {}, set(), set()
    tab_ws, tabs_complete = {}, True   # session id -> the workspace whose tabs hold it
    tabs_saved = {}   # workspace id -> when its tab list was last saved, in the app's seconds
    taken = set()   # (workspace id, tab) that already has its session
    for wid in [*seen, *sorted(known & ws_files.keys() - seen.keys())]:
        path = ws_files.get(wid)
        if not path:
            tabs_complete = False   # an open window whose saved tabs cannot be found
        try:
            workspace, info = _load_json_info(path) if path else ({}, None)
            if not isinstance(workspace, dict):
                raise ValueError("not an object")
        except (OSError, ValueError):
            tabs_complete = False
            if wid not in seen:
                continue
            workspace, info = {}, None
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
        if project_roots is not None:
            # Private input to cross-host folder matching. No paths enter the graph.
            project_roots[prefix_product_id(wid, product)] = tuple(p for p in roots if isinstance(p, str) and p)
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
        if info:
            # The file's time, not its dateModified: the app also rewrites the file without moving that,
            # and a session closed in between would come back.
            tabs_saved[wid] = info.st_mtime - APPLE_EPOCH
        active = live_window_tabs.get(wid) or upper(workspace.get("activeComposeTabID"))
        seen[wid]["tab"] = active
        for tab in workspace.get("composeTabs") or []:
            sid = upper(tab.get("activeAgentSessionID")) if isinstance(tab, dict) else None
            if sid and isinstance(tab.get("id"), str):
                open_tab[sid] = upper(tab["id"])
                tab_ws[sid] = wid
                taken.add((wid, open_tab[sid]))
                if tab.get("isPinned") is True:
                    pinned.add(sid)
                if open_tab[sid] == active and wid not in live_window_sessions:  # the chat the window shows: a link to it just brings the window forward
                    seen[wid]["session"] = sid
        for stash in workspace.get("stashedTabs") or []:
            tab = stash.get("tab") if isinstance(stash, dict) else None
            sid = upper(tab.get("activeAgentSessionID")) if isinstance(tab, dict) else None
            if sid:
                stashed.add(sid)

    live_recent = set()
    for sid, lentry in live_sessions.items():
        lws = _upper_id(lentry.get("workspace_id"))
        ltab = _upper_id(lentry.get("tab_id"))
        lws_open = lws in seen and not seen[lws].get("closed")
        if lws_open and ltab:
            open_tab[sid] = ltab
            tab_ws[sid] = lws
            taken.add((lws, ltab))
            stashed.discard(sid)
            if lws not in live_window_sessions and seen[lws]["tab"] == ltab:
                seen[lws]["session"] = sid
        if lws_open:
            lstate, lpending, _ = _live_run_state(lentry)
            lreply = _iso_unix_time(lentry.get("last_reply_at"))
            if lstate in ACTIVE or lpending or (lreply is not None and lreply >= recent_after_unix):
                live_recent.add(sid)

    received = {}  # session id -> {sender id: unix seconds of its last message to it}
    records = {}  # session id -> (workspace id, index entry, workspace dir)
    remembered = {}  # session id -> (workspace id, name)
    fresh = set(live_recent)  # session ids with activity in the last 24 hours
    record_freshness = {}
    unsaved = []   # (first activity, session id, workspace id, tab) of sessions newer than their tab list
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
            lentry = live_sessions.get(sid)
            lws = _upper_id(lentry.get("workspace_id")) if lentry else None
            lws_open = lws in seen and not seen[lws].get("closed")
            owner = lws if lws_open else (upper(entry.get("workspaceID")) or wid)
            began = entry.get("firstActivityAt")
            if (owner in tabs_saved and isinstance(began, (int, float)) and began > tabs_saved[owner]
                    and sid not in stashed and isinstance(entry.get("composeTabID"), str)):
                unsaved.append((began, sid, owner, upper(entry["composeTabID"])))
            if isinstance(entry.get("name"), str) and (owner in seen or sid not in remembered):
                remembered[sid] = owner, None if entry.get("ownedSubagentOf") else entry["name"]
            last = entry.get("lastActivityAt")
            is_recent = (isinstance(last, (int, float)) and last >= recent_after) or sid in live_recent
            if is_recent:
                fresh.add(sid)
            if sid in linked or (owner in seen and (sid in pinned or recent and is_recent)):
                freshness = entry_freshness(entry, index_mtime)
                if sid not in records or freshness > record_freshness[sid]:
                    records[sid] = (owner, entry, ws_dir)
                    record_freshness[sid] = freshness

    for sid, lentry in live_sessions.items():
        lws = _upper_id(lentry.get("workspace_id"))
        lws_open = lws in seen and not seen[lws].get("closed")
        lname = _clean_live_text(lentry.get("name"), 120)
        if lws and lname:
            if sid not in remembered:
                remembered[sid] = (lws, lname)
            elif remembered[sid][1] is not None and lws_open:
                remembered[sid] = (lws, lname)
        if sid not in records:
            if lws_open and (sid in linked or sid in pinned or (recent and sid in live_recent)):
                ws_dir = _norm_dir(ws_files[lws]) if lws in ws_files else None
                records[sid] = (lws, {}, ws_dir)

    for _, sid, wid, tab in sorted(unsaved, reverse=True):   # a tab has one session: the saved one, else the newest
        if sid not in open_tab and (wid, tab) not in taken:
            open_tab[sid] = tab
            tab_ws[sid] = wid
            taken.add((wid, tab))
            if tab == seen[wid]["tab"] and wid not in live_window_sessions:   # it began in the empty tab the window shows
                seen[wid]["session"] = sid

    hidden = {"archived": 0, "no_window": 0, "no_tab": 0, "missing": 0}
    agents = {}
    current_paths = {}  # prefixed agent id -> session file path, for open sessions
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
        prefixed_sid = prefix_product_id(sid, product)
        lentry = None if seen[wid].get("closed") else live_sessions.get(sid)
        kind = str(entry.get("agentKindRaw") or "unknown")
        model_raw = entry.get("agentModelRaw")
        effort_raw = entry.get("agentReasoningEffortRaw")
        name = entry.get("name")
        used = window = saved = None
        sent = {}
        replies = ()
        state = entry.get("lastRunStateRaw")
        path = None
        if ws_dir:
            filename = os.path.basename(str(entry.get("filename") or ("AgentSession-%s.json" % sid)))
            candidate = os.path.join(ws_dir, "AgentSessions", filename)
            if not _in_other_app(candidate, base, foreign):
                path = candidate
        if path and not seen[wid].get("closed"):
            current_paths[prefixed_sid] = path
        if lentry is None:
            try:
                if path is None:
                    raise OSError("a file of the other app")
                (used, window, file_state, sent, replies, file_name, file_kind, file_model, file_effort,
                 said, saved) = session_facts(path)
                with _cache_lock:
                    _outlines[prefixed_sid] = said
                state = file_state or state
                name = file_name or name
                if file_kind or file_model:
                    kind = file_kind or kind
                    model_raw = file_model or model_raw
                    effort_raw = file_effort  # do not carry over effort from a previous model
                else:
                    effort_raw = file_effort or effort_raw
            except (OSError, ValueError):
                warnings.append("Session file unreadable for '%s'." % (_clean_live_text(entry.get("name")) or sid[:8]))
        else:
            with _cache_lock:
                want_outline = path is not None and path in _outline_wanted
            needs_facts = path is not None and (sid in link_targets or want_outline)
            if needs_facts:
                try:
                    (used, window, file_state, sent, replies, file_name, file_kind, file_model, file_effort,
                     said, saved) = session_facts(path)
                    with _cache_lock:
                        _outlines[prefixed_sid] = said
                    state = file_state or state
                    name = file_name or name
                    if file_kind or file_model:
                        kind = file_kind or kind
                        model_raw = file_model or model_raw
                        effort_raw = file_effort
                    else:
                        effort_raw = file_effort or effort_raw
                except FileNotFoundError:
                    pass
                except (OSError, ValueError):
                    if entry:
                        warnings.append("Session file unreadable for '%s'." % (_clean_live_text(entry.get("name")) or sid[:8]))
            elif path is not None:
                try:
                    info = os.stat(path)
                    saved = info.st_mtime
                    key = (info.st_ino, info.st_mtime_ns)
                    with _cache_lock:
                        hit = _session_cache.get(path)
                    if hit and hit[:2] == (key, info.st_size):
                        (used, window, file_state, sent, replies, file_name, file_kind, file_model, file_effort,
                         said) = hit[2]
                        with _cache_lock:
                            _outlines[prefixed_sid] = said
                        state = file_state or state
                        name = file_name or name
                        if file_kind or file_model:
                            kind = file_kind or kind
                            model_raw = file_model or model_raw
                            effort_raw = file_effort
                        else:
                            effort_raw = file_effort or effort_raw
                    elif hit:
                        used, window, replies = hit[2][0], hit[2][1], hit[2][4]
                except OSError:
                    pass
            live_state, live_pending, live_pending_kind = _live_run_state(lentry)
            if live_state:
                state = live_state
            live_pending_id = _live_pending_id(lentry, state, live_pending)
            live_active_turn_id = _live_active_turn_id(lentry, state)
            live_used = lentry.get("context_used")
            if type(live_used) is int and live_used > 0:
                used = live_used
            live_limit = lentry.get("context_limit")
            if type(live_limit) is int and live_limit > 0:
                window = live_limit
            live_name = _clean_live_text(lentry.get("name"), 120)
            if live_name:
                name = live_name
            live_kind = _clean_live_text(lentry.get("agent_kind"), 80)
            live_model = _clean_live_text(lentry.get("agent_model"), 120)
            live_effort = _clean_live_text(lentry.get("agent_reasoning_effort"), 40)
            if live_kind or live_model:
                kind = live_kind or kind
                model_raw = live_model or model_raw
                effort_raw = live_effort
            else:
                effort_raw = live_effort or effort_raw
            live_reply_at = _iso_unix_time(lentry.get("last_reply_at"))
            if live_reply_at is not None:
                replies = tuple(sorted(set(replies) | {live_reply_at})[-100:])
        model, effort = split_model(kind, model_raw, effort_raw)
        file_saved = int(saved) if saved else None
        if lentry is not None:
            is_stale = False if live_state is not None else (
                state in ACTIVE and (started is None or saved is None or saved < started))
            best_at = max((t for t in (file_saved, live_reply_at) if t), default=None)
            if state in ACTIVE:
                state_at = best_at if (best_at is not None and (started is None or best_at >= int(started))) else None
            else:
                state_at = best_at
            base_last = unix_time(entry.get("lastActivityAt")) or file_saved
            last_at = max(base_last, live_reply_at) if (base_last and live_reply_at) else (live_reply_at or base_last)
        else:
            is_stale = state in ACTIVE and (started is None or saved is None or saved < started)
            state_at = file_saved
            last_at = unix_time(entry.get("lastActivityAt")) or file_saved
        agents[sid] = {
            "id": sid,
            "ws": wid,
            "tab": open_tab[sid],
            "name": _clean_live_text(name) or "Untitled",
            "cli": kind,
            "model": model,
            "effort": effort,
            "used": used,
            "window": window,
            "state": state if isinstance(state, str) and state else "unknown",
            # The app saves a state about a second after it changes, but a crash leaves the last
            # one behind: a running or waiting state from before this launch is not confirmed.
            "stale": is_stale,
            "state_at": state_at,
            # The index often leaves lastActivityAt out (most entries): fall back to when the session
            # file was last saved, which tracks real activity where it exists. A save time can also
            # move without the agent doing anything (rare), so it is a fallback, not the truth.
            "last": last_at,
            "lane_of": upper(entry.get("createdByOverseerSessionID")),
            "subagent_of": upper(entry.get("ownedSubagentOf")) or None,
            "wake": wake_settings(entry),
            "out_hidden": 0,
            "in_hidden": 0,
            "linked": is_linked,
            "pinned": sid in pinned,
        }
        if lentry is not None and live_pending_kind:
            agents[sid]["pending_kind"] = live_pending_kind
        if lentry is not None and live_pending_id:
            agents[sid]["pending_interaction_id"] = live_pending_id
        if lentry is not None and live_active_turn_id:
            agents[sid]["active_turn_id"] = live_active_turn_id
        if lentry is not None and live_state == "running":
            # A dock chip can see a step change without reading chat or getting
            # the step text. The marker is local to this session and server run.
            step = _clean_progress_step(lentry.get("current_step"))
            if step:
                data = (prefixed_sid + "\0" + step).encode("utf-8")
                agents[sid]["step_key"] = hashlib.blake2s(data, key=_STEP_KEY, digest_size=8).hexdigest()
        if replies:
            agents[sid]["replies"] = list(replies)
        if seen[wid].get("closed"):
            agents[sid].update(closed=True, stale=True)
        received[sid] = sent

    open_prefixed = {prefix_product_id(sid, product) for sid in open_tab if not seen[tab_ws[sid]].get("closed")}
    with _cache_lock:
        for key in [k for k in _outline_paths
                    if is_minibrain_agent_id(k) == bool(product.id_prefix)
                    and k not in current_paths and k not in open_prefixed]:
            del _outline_paths[key]
        _outline_paths.update(current_paths)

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
                brain_roots.setdefault(root, []).append(prefix_product_id(window["id"], product))
    if saved_tabs is not None:
        brains, folders, closed = {}, {}, {wid for wid, _ in remembered.values()} & ws_files.keys() - seen.keys()
        for wid, roots in (*ws_brains.items(), *((wid, _saved_brain(ws_files[wid], folders)) for wid in sorted(closed))):
            for root in roots:
                brains.setdefault(root, []).append(prefix_product_id(wid, product))
        saved_tabs.update(sessions=[{"id": prefix_product_id(sid, product), "ws": prefix_product_id(tab_ws[sid], product),
                                     "tab": tab, **({"closed": True} if seen[tab_ws[sid]].get("closed") else {}),
                                     **({"recent": True} if sid in fresh else {})}
                                    for sid, tab in open_tab.items()],
                          workspaces=[prefix_product_id(wid, product) for wid in sorted(seen)],
                          complete=tabs_complete, running=[product.scheme] if started is not None else [], saved=tabs_saved,
                          brains=brains,
                          names={prefix_product_id(sid, product): (prefix_product_id(wid, product), name)
                                 for sid, (wid, name) in remembered.items()})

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


def closed_sessions(base, product=REPOPROMPT_CE, other_bases=()):
    """(sessions, warnings): the sessions used in the last CLOSED_SECONDS that no open window has in a tab, latest first.

    They were archived, their tab or window was closed, or they were deleted. Read from the session indexes alone, so
    a name can be older than the one in the session itself. Nothing is told when an open window's tabs are unreadable:
    a session in one of them would pass for closed. So would one that began after its window's tabs were last saved,
    so a session used since then is left out."""
    tabs = {}
    collect(base, saved_tabs=tabs, product=product, other_bases=other_bases)
    if not tabs["complete"]:
        return [], ["Closed sessions of %s are left out: the tabs of an open window are unreadable." % product.name]
    is_open = {strip_product_prefix(tab["id"], product) for tab in tabs["sessions"]}
    ws_files, names = workspace_files(base, other_bases)
    foreign, found = _foreign_folders(base, other_bases), {}
    for wid, ws_dir in session_dirs(base, ws_files, ws_files.keys()):
        folder = os.path.join(ws_dir, "AgentSessions")
        index_path = os.path.join(folder, "AgentSessionIndex.json")
        if _in_other_app(index_path, base, foreign):
            continue
        try:
            entries, index_mtime = _entries_with_mtime(index_path, invalidate=False)
        except (OSError, ValueError):
            continue
        for entry in entries:
            sid = upper(entry.get("id"))
            if not sid or sid in is_open:
                continue
            freshness = entry_freshness(entry, index_mtime)
            if sid not in found or freshness > found[sid][0]:
                found[sid] = freshness, upper(entry.get("workspaceID")) or wid, entry, folder
    after, sessions = time.time() - CLOSED_SECONDS, []
    for sid, (_, wid, entry, folder) in found.items():
        last = unix_time(entry.get("lastActivityAt"))
        if last is None:   # most entries: see collect
            path = os.path.join(folder, os.path.basename(str(entry.get("filename") or "AgentSession-%s.json" % sid)))
            try:
                last = None if _in_other_app(path, base, foreign) else int(os.stat(path).st_mtime)
            except OSError:
                pass
        # `last` is in whole seconds, so one used in the second of the save may be newer than it.
        if last is None or last < after or last + 1 - APPLE_EPOCH > tabs["saved"].get(wid, math.inf):
            continue
        kind, name = str(entry.get("agentKindRaw") or "unknown"), names.get(wid)
        if not name and wid in ws_files:
            try:
                name = load_json(ws_files[wid]).get("name")
            except (OSError, ValueError, AttributeError):
                pass
        model, effort = split_model(kind, entry.get("agentModelRaw"), entry.get("agentReasoningEffortRaw"))
        sessions.append({
            "id": prefix_product_id(sid, product), "ws": prefix_product_id(wid, product),
            "ws_name": name if isinstance(name, str) and name.strip() else None,
            "name": _clean_live_text(entry.get("name")) or "Untitled", "host": product.host,
            "cli": kind, "model": model, "effort": effort, "last": last, "closed": True})
    return sorted(sessions, key=lambda session: (-session["last"], session["id"])), []
