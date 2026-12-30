#!/usr/bin/env python3
"""minibrain Map: agents, tasks and roadmaps served locally on 127.0.0.1.

Starts a local server on 127.0.0.1 and opens the map in the browser. The page asks
the server for fresh data (Refresh) and stores manual arrangements: positions, groups,
link settings, View settings, undo history and named saves.

Agent state comes from source modules: sources/repoprompt.py reads the saved state of RepoPrompt CE
and of Minibrain Agent, each when it is present, and sources/folders.py finds the brains under the
watched folders listed in folders.json. All are read-only and merged into one map. sources/t3code.py adds the
projects and threads of a local T3 Code app once the user connects it. Collections registered
in collections.json, and those found in watched brains, provide open items, derived
Attention/Blocked/Overdue states, and Roadmap dependency graphs. The graph never includes
transcripts or host filesystem paths; only the Watched folders panel shows the folders the
user added and the brains found in them.

State, folders.json and the default collections.json registry live in
~/Library/Application Support/minibrain (--state-dir), never in a source or brain folder.

Usage:
  python3 agents_map.py              start the server and open the map
  python3 agents_map.py --no-open    start the server only
  python3 agents_map.py --demo       show sample data without RepoPrompt CE
  python3 agents_map.py --json       print one snapshot and exit (--closed adds agents closed lately)
  python3 agents_map.py --register DIR --brain DIR --lane NAME
  python3 agents_map.py --check-collections --brain DIR [--offer-update]
  python3 agents_map.py --add-folder PATH    watch a folder for brains (also --remove-folder, --list-folders)
  python3 agents_map.py --migrate-to-minibrain-agent   move saved layouts and links from RepoPrompt CE to Minibrain Agent
  python3 agents_map.py --answers ID --brain DIR   print what the user answered on a card, as JSON
  python3 agents_map.py --bridge-peers [--as ME] [--peer PEER]
                                     list the open agents and whether each takes a message now, as JSON
  python3 agents_map.py --bridge-send --from ME --to PEER < message.txt
                                     send another agent a message (also --bridge-status --message ID)
  python3 agents_map.py --bridge-mute --as ME --peer PEER [--duration MINUTES]
                                     take no messages from an agent (also --bridge-unmute, --bridge-mutes)
  python3 agents_map.py --version    print the bundled version
  python3 agents_map.py --brand-status   print the brand profile the app applies at its next start
"""
import argparse
import base64
import datetime
import glob
import hashlib
import hmac
import html
import http.client
import json
import os
import plistlib
import re
import secrets
import select
import shlex
import shutil
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unicodedata
import urllib.parse
import urllib.request
import uuid
import webbrowser
import zlib
from contextlib import nullcontext
from copy import deepcopy
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from weakref import WeakValueDictionary

import branding
import inbox_state
import routing
import tasks
import threads
import updates
from sources import t3_models
from sources import bridge, chat_files, demo, folders, follows, minibrain_auth, parse_version, read_version_file, repoprompt, send_screenshots, t3code
from sources.state_io import json_text, locked_path, replace_json

STATE_DIR = os.path.expanduser("~/Library/Application Support/minibrain")
LAUNCH_AGENTS_DIR = os.path.expanduser("~/Library/LaunchAgents")
LOGIN_ITEM_LABEL = "io.github.crstdr.minibrain"
HERE = os.path.dirname(os.path.abspath(__file__))
WEB_DIR = os.path.join(HERE, "web")
DEFAULT_PORT = 47613  # fixed, so the page keeps one origin (browser settings stick to it)
SERVER_VERSION = "7"
GRID = [60, 31]  # cell size in page pixels; an arrangement stores positions in cells
HISTORY_LIMIT = 50
MAX_BODY = 1 << 20
MAX_CHAT_PAGE = 100   # messages in one /api/chat reply
CHAT_NUMBER = re.compile(r"[0-9]{1,15}", re.ASCII)
CHAT_FIELDS = ("role", "at", "other", "sender", "placed", "part", "writing", "request", "kind", "hash", "status", "screenshot", "attachment", "attachments")   # beside its id and text
CHAT_THREAD = re.compile(threads.REF)
SCREENSHOT_NOTE = "Pasted screenshot (local PNG, expires in 7 days):\n"   # what a send adds for a pasted image, before its path
SCREENSHOT_END = re.compile(
    r"(?:\A|\n\n)Pasted screenshot \(local PNG, expires in 7 days\)"
    r"(?::|\. If permitted, view just this file read-only with your image viewer\. If you can't open it, say so:)\n"
    r"[^\n]*[/\\]%s[/\\]%s\s*\Z" % (
        re.escape(send_screenshots.DIRECTORY), send_screenshots.NAME.pattern))
ATTACHMENT_NOTE = "Attached file (%s, expires in 7 days):\n"
ATTACHMENT_END = re.compile(
    r"(?:\A|\n\n)Attached file \((?P<name>%s), expires in 7 days\)"
    r"(?::|\. If permitted, read just this file read-only:)\n[^\n]*[/\\]%s[/\\]%s\s*\Z" % (
        send_screenshots.SAFE_FILENAME.pattern,
        re.escape(send_screenshots.ATTACH_DIRECTORY),
        send_screenshots.ATTACH_NAME.pattern))


# ---------------------------------------------------------------- arrangement store

def load_json(path):
    with open(path, "r", encoding="utf-8") as handle:
        return json.load(handle)


# The RepoPrompt collector upper-cases every id, and prefixes those of Minibrain Agent; T3 Code ids
# keep their own text after a prefix.
ID_RE = re.compile(r"^(?:(?:minibrain-agent:)?[0-9A-Z][0-9A-Z-]{0,79}|t3code:[^\x00-\x1f\x7f-\x9f\ud800-\udfff]{1,258})\Z")
GROUP_ID_RE = re.compile(r"^g[0-9a-z]{4,12}$")
SUBGROUP_ID_RE = re.compile(r"s[0-9a-f]{12}")
SAVE_ID_RE = re.compile(r"^s[0-9a-f]{8,20}$")
DECORATION_RE = re.compile(r"[a-z][a-z0-9_-]{0,63}")
SLOT_RE = re.compile(r"^[a-z][a-z0-9]{0,7}$")
FILL_RE = re.compile(r"^[a-z]{3,8}-[1-9]$")  # background colour: hue-intensity, e.g. "blue-3"
HUE_IDS = (
    "red", "orange", "yellow", "lime", "green", "teal", "aqua",
    "blue", "indigo", "violet", "magenta", "pink", "brown", "grey",
)  # as web/colors.js HUES
VIEW_SWITCHES = ("links", "recent", "live")  # the View panel's switches in version 1 arrangements


class Invalid(ValueError):
    """An arrangement or request field that fails validation; the text names the field."""


class RouteRefused(Exception):
    """A link repair stopped before writing: the reply's status and a fixed, path-free text."""
    def __init__(self, status, text):
        super().__init__(text)
        self.status = status


class StaleTask(Exception):
    pass


class Conflict(Exception):
    """The caller's base revision is not the current one."""


def _integer(value, low, high, field):
    if isinstance(value, bool) or not isinstance(value, int) or not low <= value <= high:
        raise Invalid(field)
    return value


def _fill(raw, item, field):
    fill = raw.get("fill")
    if fill is not None:
        if not isinstance(fill, str) or not FILL_RE.match(fill):
            raise Invalid(field + ".fill")
        item["fill"] = fill


def _links(raw, item, field):
    """"show" or "hide": the item's links regardless of the page's Links button. Absent: follow it.
    The older "hide": true means "hide"."""
    links = raw.get("links")
    if links is None and raw.get("hide") is True:
        links = "hide"
    if links is not None:
        if links not in ("show", "hide"):
            raise Invalid(field + ".links")
        item["links"] = links


def _link_settings(raw, item, field):
    """Per-item settings: links shown or hidden, link colour, background colour."""
    _links(raw, item, field)
    color = raw.get("color")
    if color is not None:
        if not isinstance(color, str) or not SLOT_RE.match(color):
            raise Invalid(field + ".color")
        item["color"] = color
    _fill(raw, item, field)


def _text(value, limit, field):
    if not isinstance(value, str):
        raise Invalid(field)
    value = "".join(ch for ch in value if ch.isprintable()).strip()
    if not 1 <= len(value) <= limit:
        raise Invalid(field)
    return value


def clean_arrangement(raw):
    """Validated copy of an arrangement; raises Invalid naming the first bad field."""
    if not isinstance(raw, dict):
        raise Invalid("arrangement")
    if raw.get("grid") != GRID:
        raise Invalid("grid")
    windows, agents, groups = raw.get("windows", {}), raw.get("agents", {}), raw.get("groups", [])
    if not isinstance(windows, dict) or not isinstance(agents, dict) or len(windows) + len(agents) > 5000:
        raise Invalid("windows")
    if not isinstance(groups, list) or len(groups) > 200:
        raise Invalid("groups")
    out = {"grid": list(GRID), "windows": {}, "agents": {}, "groups": []}
    for wid, value in windows.items():
        if not ID_RE.match(wid) or not isinstance(value, dict):
            raise Invalid("windows")
        item = {}
        if "x" in value or "y" in value:
            item = {coord: _integer(value.get(coord), -100000, 100000, "windows." + coord) for coord in ("x", "y")}
        if value.get("cols") is not None:
            item["cols"] = _integer(value["cols"], 1, 6, "windows.cols")
            if value.get("fixed") is True:  # columns chosen by the user, not by agent count
                item["fixed"] = True
        _link_settings(value, item, "windows")
        out["windows"][wid] = item
    for sid, value in agents.items():
        if not ID_RE.match(sid) or not isinstance(value, dict):
            raise Invalid("agents")
        item = {}
        _link_settings(value, item, "agents")
        if item:
            out["agents"][sid] = item
    taken, group_ids, subgroup_ids = set(), set(), set()
    for value in groups:
        if not isinstance(value, dict):
            raise Invalid("groups")
        gid, members = value.get("id"), value.get("members")
        if not isinstance(gid, str) or not GROUP_ID_RE.match(gid) or gid in group_ids:
            raise Invalid("groups.id")
        if not isinstance(members, list) or len(members) > 1000:
            raise Invalid("groups.members")
        for wid in members:
            if not isinstance(wid, str) or not ID_RE.match(wid) or wid in taken:
                raise Invalid("groups.members")
            taken.add(wid)
        group_ids.add(gid)
        group = {"id": gid, "name": _text(value.get("name"), 80, "groups.name"), "members": list(members)}
        _links(value, group, "groups")
        _fill(value, group, "groups")   # the older way to colour a group: kept; the page reads its hue until the group is given one
        if value.get("hue") is not None:
            if value["hue"] not in HUE_IDS:
                raise Invalid("groups.hue")
            group["hue"] = value["hue"]
        _attach_subgroups(value, group, subgroup_ids)
        out["groups"].append(group)
    view = raw.get("view")
    if view is not None:   # the View panel's settings; absent ones take the page's defaults
        if not isinstance(view, dict):
            raise Invalid("view")
        out["view"] = {}
        for key in VIEW_SWITCHES:
            if key in view:
                if not isinstance(view[key], bool):
                    raise Invalid("view." + key)
                out["view"][key] = view[key]
        if view.get("theme") is not None:
            if view["theme"] not in ("light", "dark"):
                raise Invalid("view.theme")
            out["view"]["theme"] = view["theme"]
    return out


def write_json(path, data):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as handle:
        json.dump(data, handle, ensure_ascii=False, separators=(",", ":"))
    os.replace(tmp, path)


LAYOUT_ID_RE = re.compile(r"main|l[0-9a-f]{12}")
CELL_LIMIT = 1_000_000
LINK_MODES = ("never", "active", "hover", "always")   # each draws what the one before it does, and more
SWITCH_DEFAULTS = {"links": "always", "recent": True, "autopack": False, "autofit": False}
REQUIRED_SWITCHES = ("links", "recent")
SETTINGS_DEFAULTS = {"current": "main", "live": True, "theme": None}
RETIRED_SWITCHES, RETIRED_SETTINGS = ("counts", "wake"), ("transition",)   # dropped when stored state has them
REQUIRED_SETTINGS = ("current", "live", "theme")
# The host apps `settings.sources` can switch off. Stored only once the user has chosen; all are on until then.
SOURCE_HOSTS = (repoprompt.REPOPROMPT_CE.host, repoprompt.MINIBRAIN_AGENT.host, t3code.HOST)
LINK_KINDS = {"agents": ID_RE, "windows": ID_RE, "groups": GROUP_ID_RE}


def _fields(raw, allowed, field, required=()):
    if not isinstance(raw, dict) or raw.keys() - set(allowed) or set(required) - raw.keys():
        raise Invalid(field)
    return raw


def _without(raw, retired):
    return {key: value for key, value in raw.items() if key not in retired} if isinstance(raw, dict) else raw


def _link_mode(value):
    """Older state stored the Links switch as a boolean."""
    return ("always" if value else "hover") if isinstance(value, bool) else value


def _switches(raw, stored):
    raw = _fields(_without(raw, RETIRED_SWITCHES) if stored else raw, SWITCH_DEFAULTS, "switches",
                  REQUIRED_SWITCHES if stored else ())
    out = dict(SWITCH_DEFAULTS) if stored else {}
    for key, value in raw.items():
        if key == "links":
            out[key] = _choice(_link_mode(value) if stored else value, LINK_MODES, "switches.links")
        else:
            out[key] = _bool(value, "switches." + key)
    return out


def _id(value, pattern, field):
    if not isinstance(value, str) or not pattern.fullmatch(value):
        raise Invalid(field)
    return value


def _chat_text(text, resolver=None, files=None, nonce=""):
    """A message without this computer's paths; web addresses and routes stay.
    When `resolver` is provided, allowed files inside safe roots become non-spoofable
    tokens recorded in `files` instead of `[path]`."""
    if resolver is None or files is None:
        return tasks._redact_chat_paths(text)
    out, at = [], 0
    while True:
        found = tasks._CHAT_PATH.search(text, at)
        if not found:
            return "".join(out) + text[at:]
        end = found.end()
        if not found["url"]:
            end = max(end, tasks._chat_path_end(text, found.start(), end))
            hit = resolver.resolve(text[found.start():end])
            if hit is not None:
                info, suffix = hit
                token = "\ue000%s:%d\ue001" % (nonce, len(files))
                files.append({**info, "token": token})
                out += text[at:found.start()], token + suffix
                at = end
                continue
        elif not (tasks._has_host_path(found["url"]) or tasks._CHAT_URL_PATH.search(found["url"])):
            out.append(text[at:end])
            at = end
            continue
        out += text[at:found.start()], "[path]"
        at = end


class _ChatImages:
    """Resolve only this chat's own sends, before dropping private fields at the page boundary."""

    def __init__(self, server, agent, env):
        self.server, self.agent, self.env = server, agent, env
        self.owners = None

    def _belongs(self, path, message):
        if self.owners is None:
            try:
                entries = (self.server.threads.read() or {}).get("entries", ())
            except OSError:
                return False
            self.owners = {e["image_batch"]: e for e in entries if isinstance(e.get("image_batch"), str)}
        owner = self.owners.get(os.path.basename(path)[:32])
        if not owner:
            return True  # historical sends and launches have only their wire markup
        if owner.get("env") != self.env or not isinstance(owner.get("agent"), str):
            return False
        if self.env:
            return owner["agent"] == self.agent
        if owner["agent"].lower() != self.agent.lower():
            return False
        # Never use a request inferred by threads.page from words.
        request = message.get("_source_request", message.get("request"))
        return bool(request and request.lower() == owner["id"].lower())

    def previews(self, message, paths):
        state = self.server.store.dir
        prefix = message.get("_image_batch")
        if isinstance(prefix, str) and chat_files.FILE_ID_RE.fullmatch(prefix):
            # Only a standalone log row can use the saved batch.
            names = message.get("attachments") or [message.get("attachment")]
            if not isinstance(names, list) or len(names) > send_screenshots.MAX_ITEMS:
                return []
            if any(name is not None and not isinstance(name, str) for name in names):
                return []
            batch = [(name, None) for name in names]
            paths = [os.path.join(state, folder, name) for folder, name, _ in send_screenshots.artifacts(prefix, batch)]
        elif self.env and not message.get("_map_verified"):
            return []
        if not paths or len(paths) > send_screenshots.MAX_ITEMS:
            return []
        return [self.server.chat_images.register(path)["id"]
                if self._belongs(path, message) and send_screenshots.sent_image(state, path, probe=True) else None
                for path in paths]


def _chat_message(message, resolver=None, *, parsed=False, images=None):
    """One message for the page: without host paths, and with a mark in place of a pasted screenshot or attachment note."""
    text, shown_id = message["text"].rstrip(), message["id"]
    names, previews = [], []
    if message["role"] == "user" and not message.get("other") and not threads.other_text(text):
        paths = message.get("_sent_files", [])
        tag = None if parsed else threads.parse_tag(text)
        if tag:
            _, paths = threads.split_files(tag["body"])
            text = threads.display_tag(tag["attrs"], tag["body"])
        elif not parsed:
            text, paths = threads.split_files(text)
        if paths:
            names = threads.file_names(paths)
        elif not tag and not message.get("_image_batch"):
            # Older sends used a label followed by the exact stored path.
            paths = []
            for _ in range(send_screenshots.MAX_ITEMS):
                note = SCREENSHOT_END.search(text) or ATTACHMENT_END.search(text)
                if not note:
                    break
                name = note.groupdict().get("name")
                path = note[0].rstrip().rsplit("\n", 1)[-1]
                names.insert(0, name)
                paths.insert(0, path if threads.file_names([path]) == [name] else "")
                text = text[:note.start()].rstrip()
        if images is not None:
            previews = images.previews(message, paths)
    if shown_id[:1] in ("/", "\\", "~") or _chat_text(shown_id) != shown_id:
        shown_id = "id-%08x" % zlib.crc32(shown_id.encode("utf-8", "replace"))   # the same in every reply, so pages still join
    body = text
    files = []
    if resolver is not None:
        nonce = secrets.token_hex(6)
        while nonce in body:
            nonce = secrets.token_hex(6)
        clean_body = _chat_text(body, resolver, files, nonce)
    else:
        clean_body = _chat_text(body)
    out = {"id": shown_id, "text": clean_body, **{key: message[key] for key in CHAT_FIELDS if key in message}}
    out.update(threads.attachment_marks(names))
    if any(previews):
        out["attachment_previews"] = previews
    if files:
        out["files"] = files
    return out


def _chat_progress(progress):
    """Sanitize a live progress object for the browser boundary; never forward host paths."""
    if not isinstance(progress, dict):
        return None
    raw_step = progress.get("step") if isinstance(progress.get("step"), str) else ""
    step = tasks._clean_text(tasks._redact_host_paths(_chat_text(raw_step)), 120)
    raw_since = progress.get("since")
    since = raw_since if type(raw_since) is int and raw_since > 0 else None
    raw_turn_id = progress.get("turn_id")
    turn_id = (raw_turn_id if isinstance(raw_turn_id, str) and 1 <= len(raw_turn_id) <= 256
               and raw_turn_id.isprintable() and raw_turn_id[:1] not in ("/", "\\", "~")
               and tasks._redact_host_paths(_chat_text(raw_turn_id)) == raw_turn_id else None)
    active_turn_id = repoprompt._safe_live_id(progress.get("active_turn_id"))
    out = {"step": step, "since": since, "turn_id": turn_id,
           "can_stop": progress.get("can_stop") is True and bool(active_turn_id or turn_id)}
    if active_turn_id:
        out["active_turn_id"] = active_turn_id
    changed_files = progress.get("changed_files")
    if type(changed_files) is int and changed_files > 0:
        out["changed_files"] = changed_files
    raw_plan = progress.get("pending_plan")
    if isinstance(raw_plan, str) and raw_plan.strip():
        plan = tasks._clean_text(tasks._redact_host_paths(_chat_text(raw_plan)), 100)
        if plan:
            out["pending_plan"] = plan
    raw_pending_kind = progress.get("pending_kind")
    if isinstance(raw_pending_kind, str):
        kind = raw_pending_kind.strip()
        if re.fullmatch(r"[A-Za-z0-9_-]{1,40}", kind):
            out["pending_kind"] = kind
    return out


def _bool(value, field):
    if not isinstance(value, bool):
        raise Invalid(field)
    return value


def _choice(value, choices, field):
    if value not in choices:
        raise Invalid(field)
    return value


def _pair(raw, keys, limit, field):
    _fields(raw, keys, field, keys)
    return {key: _integer(raw[key], -limit, limit, field + "." + key) for key in keys}


def _options(raw, patterns, field):
    return {key: _id(raw[key], pattern, field + "." + key)
            for key, pattern in patterns.items() if key in raw}


def _attach_subgroups(raw, parent, ids):
    field = "groups.subgroups"
    subgroups = raw.get("subgroups", [])
    if not isinstance(subgroups, list) or len(subgroups) > 100:
        raise Invalid(field)
    remaining, cleaned = set(parent["members"]), []
    for sg in subgroups:
        required = ("id", "name", "members")
        _fields(sg, (*required, "hue"), field, required)
        sid = _id(sg["id"], SUBGROUP_ID_RE, field + ".id")
        if sid in ids:
            raise Invalid(field + ".id")
        ids.add(sid)
        members = sg["members"]
        if not isinstance(members, list) or not members or len(members) > len(remaining):
            raise Invalid(field + ".members")
        for wid in members:
            _id(wid, ID_RE, field + ".members")
            if wid not in remaining:
                raise Invalid(field + ".members")
            remaining.remove(wid)
        item = {"id": sid, "name": _text(sg["name"], 80, field + ".name"), "members": list(members)}
        if "hue" in sg:
            item["hue"] = _choice(sg["hue"], HUE_IDS, field + ".hue")
        cleaned.append(item)
    if cleaned:
        parent["subgroups"] = cleaned


def _chat_ref(ref):
    """Only a destination from conversation.js, including its workspace and environment."""
    if not isinstance(ref, str) or len(ref) > 4096:
        raise Invalid("chat reference")
    try:
        parts = json.loads(ref)
    except (ValueError, RecursionError):
        raise Invalid("chat reference") from None
    if not isinstance(parts, list) or len(parts) not in (5, 7) or not all(isinstance(p, str) for p in parts):
        raise Invalid("chat reference")
    kind, host, window, agent, env = parts[:5]
    _id(window, ID_RE, "chat workspace")
    _id(agent, ID_RE, "chat agent")
    for value in (agent, window):
        expected = value.split(':', 1)[0] if ':' in value else repoprompt.REPOPROMPT_CE.host
        if host != expected:
            raise Invalid("chat host")
    if (host == t3code.HOST and not t3code.is_session_id(agent)) or (env and host != t3code.HOST):
        raise Invalid("chat agent")
    if len(env) > 256 or not env.isprintable():
        raise Invalid("chat environment")
    if kind == 'thread' and len(parts) == 7:
        topic, talk = parts[5:]
        thread = topic[5:]
        if not CHAT_THREAD.fullmatch(thread) or topic != ('card:' if '/' in thread else 'chat:') + thread:
            raise Invalid("chat topic")
        if talk != json.dumps([env, agent, thread], ensure_ascii=False, separators=(',', ':')):
            raise Invalid("chat address")
    elif kind != 'session' or len(parts) != 5:
        raise Invalid("chat kind")
    return json.dumps(parts, ensure_ascii=False, separators=(',', ':'))


def _workspace(raw):
    keys = ('chats', 'decorations')
    _fields(raw, keys, 'workspace', keys)
    # Width determines how many windows are open. Keep the existing bound
    # on the whole workspace and store only destinations, never subjects.
    max_chats = 503
    limits = {'open': max_chats, 'minimized': 500, 'pinned': 64}
    chats = _fields(raw['chats'], {*limits, 'chips', 'expandedRefs'}, 'chats', limits)
    clean = {}
    for key, limit in limits.items():
        if not isinstance(chats[key], list) or len(chats[key]) > limit:
            raise Invalid('chats.' + key)
        clean[key] = [_chat_ref(ref) for ref in chats[key]]
    placed, pins = clean['open'] + clean['minimized'], clean['pinned']
    if len(placed) > max_chats or len(set(placed)) != len(placed) or len(set(pins)) != len(pins) or set(pins) - set(placed):
        raise Invalid('chat placement')
    for key, allowed in (('chips', placed), ('expandedRefs', clean['open'])):
        if key not in chats:
            continue
        refs = chats[key]
        if not isinstance(refs, list) or len(refs) > len(allowed):
            raise Invalid('chats.' + key)
        clean[key] = [_chat_ref(ref) for ref in refs]
        if len(set(clean[key])) != len(clean[key]) or set(clean[key]) - set(allowed):
            raise Invalid('chat placement')
    # Older layouts could place several subjects of the same agent. Validate
    # the original addresses above, then keep the first place and any pin.
    if any(ref.startswith('["thread",') for ref in placed):
        agents = {ref: json.dumps(['session', *json.loads(ref)[1:5]], ensure_ascii=False, separators=(',', ':')) for ref in placed}
        for key, refs in clean.items():
            clean[key] = list(dict.fromkeys(agents[ref] for ref in refs))
        clean['minimized'] = [ref for ref in clean['minimized'] if ref not in clean['open']]
    marks = raw['decorations']
    if not isinstance(marks, dict) or len(marks) > 5000:
        raise Invalid('decorations')
    # Only the browser knows the available presets. It ignores unknown keys.
    decorations = {_id(a, ID_RE, 'agent'): _id(key, DECORATION_RE, 'decoration') for a, key in marks.items()}
    return {'chats': clean, 'decorations': decorations}


def clean_save(raw):
    """Shared structure only; layout-owned fields are errors."""
    _fields(raw, ("grid", "windows", "agents", "groups", "hidden_windows"), "save", ("grid",))
    if raw["grid"] != GRID:
        raise Invalid("grid")
    windows, agents, groups = raw.get("windows", {}), raw.get("agents", {}), raw.get("groups", [])
    if not isinstance(windows, dict) or not isinstance(agents, dict) or len(windows) + len(agents) > 5000:
        raise Invalid("windows/agents")
    if not isinstance(groups, list) or len(groups) > 200:
        raise Invalid("groups")
    taken, group_ids, subgroup_ids, clean_groups = set(), set(), set(), []
    for group in groups:
        _fields(group, ("id", "name", "members", "hue", "fill", "subgroups"), "groups", ("id", "name", "members"))
        gid = _id(group["id"], GROUP_ID_RE, "groups.id")
        members = group["members"]
        if gid in group_ids or not isinstance(members, list) or len(members) > 1000:
            raise Invalid("groups")
        group_ids.add(gid)
        for member in members:
            _id(member, ID_RE, "groups.members")
            if member in taken:
                raise Invalid("groups.members")
            taken.add(member)
        item = dict(_options(group, {"fill": FILL_RE}, "groups"),
                    id=gid, name=_text(group["name"], 80, "groups.name"), members=list(members))
        if "hue" in group:
            item["hue"] = _choice(group["hue"], HUE_IDS, "groups.hue")
        _attach_subgroups(group, item, subgroup_ids)
        clean_groups.append(item)

    options = {"color": SLOT_RE, "fill": FILL_RE}
    clean_windows, clean_agents = {}, {}
    for wid, raw_item in windows.items():
        _id(wid, ID_RE, "windows")
        _fields(raw_item, ("dx", "dy", "cols", "fixed", *options), "windows")
        item = _options(raw_item, options, "windows")
        if "cols" in raw_item:
            item["cols"] = _integer(raw_item["cols"], 1, 6, "windows.cols")
        if "fixed" in raw_item:
            if "cols" not in item:
                raise Invalid("windows.fixed")
            item["fixed"] = _bool(raw_item["fixed"], "windows.fixed")
        offsets = {key: raw_item[key] for key in ("dx", "dy") if key in raw_item}
        if offsets:
            if wid not in taken:
                raise Invalid("windows offsets")
            item.update(_pair(offsets, ("dx", "dy"), 2 * CELL_LIMIT, "windows"))
        clean_windows[wid] = item
    for aid, item in agents.items():
        _id(aid, ID_RE, "agents")
        _fields(item, options, "agents")
        clean_item = _options(item, options, "agents")
        if clean_item:
            clean_agents[aid] = clean_item
    save = {"grid": list(GRID), "windows": clean_windows, "agents": clean_agents, "groups": clean_groups}
    hidden = raw.get("hidden_windows", [])   # windows the user removed from the map; absent when there are none
    if not isinstance(hidden, list) or len(hidden) > HIDDEN_LIMIT:
        raise Invalid("hidden_windows")
    hidden = {_id(wid, ID_RE, "hidden_windows") for wid in hidden}
    if hidden & taken:
        raise Invalid("hidden_windows")
    if hidden:
        save["hidden_windows"] = sorted(hidden)
    return save


def _positions(raw, pattern, field):
    if not isinstance(raw, dict):
        raise Invalid(field)
    return {_id(key, pattern, field): _pair(value, ("x", "y"), CELL_LIMIT, field)
            for key, value in raw.items()}


def _viewport(raw):
    keys = ("k", "tx", "ty", "auto")
    _fields(raw, keys, "viewport", keys)
    for key, low, high in (("k", .12, 2.6), ("tx", -1e9, 1e9), ("ty", -1e9, 1e9)):
        value = raw[key]
        if type(value) not in (int, float) or not low <= value <= high:
            raise Invalid("viewport." + key)
    _bool(raw["auto"], "viewport.auto")
    return dict(raw)


INCLUDE_LIMIT = 5000
HIDDEN_LIMIT = 500   # as in actions.js


def _include(raw):
    if not isinstance(raw, list) or len(raw) > INCLUDE_LIMIT:
        raise Invalid("include")
    if any(not isinstance(key, str) or not (ID_RE.fullmatch(key) or GROUP_ID_RE.fullmatch(key)) for key in raw):
        raise Invalid("include")
    return list(dict.fromkeys(raw))


def _top_level(save, windows):
    save = save or {"windows": {}, "groups": []}
    members = _membership(save)
    return list(dict.fromkeys([g["id"] for g in save["groups"]] +
                              [wid for wid in (*save["windows"], *windows) if wid not in members]))


def _layout_patch(raw, stored=False):
    keys = ("groups", "windows", "hidden", "viewport", "switches", "links")
    _fields(raw, (*keys, "include"), "patch", keys if stored else ())
    out = {}
    if "include" in raw:
        out["include"] = None if stored and raw["include"] is None else _include(raw["include"])
    for kind in ("groups", "windows"):
        if kind in raw:
            out[kind] = _positions(raw[kind], LINK_KINDS[kind], kind)
    if "hidden" in raw:
        out["hidden"] = {}
        if not isinstance(raw["hidden"], dict):
            raise Invalid("hidden")
        for key, value in raw["hidden"].items():
            if not (ID_RE.fullmatch(key) or GROUP_ID_RE.fullmatch(key)):
                raise Invalid("hidden")
            out["hidden"][key] = _bool(value, "hidden")
    if "viewport" in raw:
        # Null is the initial value and can also appear in a full Retry snapshot.
        out["viewport"] = None if raw["viewport"] is None else _viewport(raw["viewport"])
    if "switches" in raw:
        out["switches"] = _switches(raw["switches"], stored)
    if "links" in raw:
        links = _fields(raw["links"], LINK_KINDS, "links", LINK_KINDS if stored else ())
        choices = ("show", "hide") if stored else ("show", "hide", None)
        out["links"] = {}
        for kind, values in links.items():
            if not isinstance(values, dict):
                raise Invalid("links." + kind)
            out["links"][kind] = {_id(key, LINK_KINDS[kind], "links"): _choice(value, choices, "links")
                                  for key, value in values.items()}
    return out


def _enabled_sources(settings):
    chosen = settings.get("sources", {})
    return {host: chosen.get(host, True) for host in SOURCE_HOSTS}


def _settings_patch(raw):
    _fields(raw, ("live", "theme", "sources", "your_name"), "settings")
    if "your_name" in raw and raw["your_name"] != "" and not threads.valid_sender(raw["your_name"]):
        raise Invalid("your_name")
    if "live" in raw:
        _bool(raw["live"], "live")
    if "theme" in raw:
        _choice(raw["theme"], (None, "light", "dark"), "theme")
    if "sources" in raw:
        for host, enabled in _fields(raw["sources"], SOURCE_HOSTS, "sources").items():
            _bool(enabled, "sources." + host)
        return dict(raw, sources=dict(raw["sources"]))
    return dict(raw)


def _main_layout():
    return {"id": "main", "name": "Everything", "groups": {}, "windows": {}, "hidden": {}, "include": None,
            "viewport": None, "switches": dict(SWITCH_DEFAULTS), "links": {kind: {} for kind in LINK_KINDS}}


def _legacy_parts(raw):
    arrangement = clean_arrangement(raw)
    main = _main_layout()
    view = arrangement.get("view", {})
    main["switches"].update({key: _link_mode(view[key]) if key == "links" else view[key]
                             for key in SWITCH_DEFAULTS if key in view})
    settings = dict(SETTINGS_DEFAULTS)
    settings.update(_settings_patch({key: view[key] for key in ("live", "theme") if key in view}))

    windows, agents, groups = arrangement["windows"], arrangement["agents"], arrangement["groups"]
    for kind, items in (("windows", windows.items()), ("agents", agents.items()),
                        ("groups", ((group["id"], group) for group in groups))):
        for key, item in items:
            if "links" in item:
                main["links"][kind][key] = item.pop("links")
    for wid, item in windows.items():
        if "x" in item:
            main["windows"][wid] = {coord: item.pop(coord) for coord in ("x", "y")}
    for group in groups:
        positioned = [wid for wid in group["members"] if wid in main["windows"]]
        if positioned:
            origin = {coord: min(main["windows"][wid][coord] for wid in positioned) for coord in ("x", "y")}
            main["groups"][group["id"]] = origin
            for wid in positioned:
                windows[wid].update({"d" + coord: main["windows"][wid][coord] - origin[coord] for coord in origin})
    return clean_save({"grid": GRID, "windows": windows, "agents": agents, "groups": groups}), main, settings


def _revision(raw):
    if type(raw) is not int or raw < 0:
        raise Invalid("base_rev/rev")
    return raw


def _history_parts(raw, version):
    if not isinstance(raw, dict) or type(raw.get("version")) is not int or raw["version"] != version:
        raise Invalid("version")
    entries = raw.get("entries")
    if not isinstance(entries, list) or len(entries) > HISTORY_LIMIT:
        raise Invalid("entries")
    cursor = _integer(raw.get("cursor"), 0 if entries else -1, len(entries) - 1, "cursor")
    return _revision(raw.get("rev")), cursor, entries


def _entry_meta(entry):
    if not isinstance(entry, dict) or type(entry.get("t")) is not int:
        raise Invalid("entry timestamp")
    _text(entry.get("label"), 120, "label")
    return {"t": entry["t"], "label": entry["label"]}


def _migrate(raw):
    rev, cursor, entries = _history_parts(raw, 1)
    converted, main, settings = [], _main_layout(), dict(SETTINGS_DEFAULTS)
    for index, entry in enumerate(entries):
        meta = _entry_meta(entry)
        save, layout, prefs = _legacy_parts(entry["arrangement"])
        converted.append(dict(meta, save=save))
        if index == cursor:
            main, settings = layout, prefs
    return {"version": 2, "rev": rev, "cursor": cursor, "entries": converted,
            "layouts": [main], "settings": settings}


def _entry_layout(raw):
    _fields(raw, ("id", "before", "after"), "entry.layout", ("id", "before", "after"))
    lid = _id(raw["id"], LAYOUT_ID_RE, "entry.layout.id")
    out = {"id": lid}
    for side in ("before", "after"):
        snap = _fields(raw[side], ("groups", "windows"), "entry.layout." + side, ("groups", "windows"))
        out[side] = {
            "groups": _positions(snap["groups"], GROUP_ID_RE, "entry.layout." + side + ".groups"),
            "windows": _positions(snap["windows"], ID_RE, "entry.layout." + side + ".windows"),
        }
    return out


def _entry_includes(raw):
    """What a step did to custom Views: for the ids it regrouped, which each View listed before and after."""
    field = "entry.includes"
    _fields(raw, ("ids", "layouts"), field, ("ids", "layouts"))
    if not isinstance(raw["layouts"], dict) or len(raw["layouts"]) > 20:
        raise Invalid(field + ".layouts")
    ids, layouts = _include(raw["ids"]), {}
    known = set(ids)
    for lid, snap in raw["layouts"].items():
        _id(lid, LAYOUT_ID_RE, field + ".layouts")
        _fields(snap, ("before", "after"), field + ".layouts", ("before", "after"))
        layouts[lid] = {side: _include(snap[side]) for side in ("before", "after")}
        if not known.issuperset(layouts[lid]["before"] + layouts[lid]["after"]):
            raise Invalid(field)
    return {"ids": ids, "layouts": layouts}


def _load_v2(raw):
    rev, cursor, entries = _history_parts(raw, 2)
    _fields(raw, ("version", "rev", "cursor", "entries", "layouts", "settings"), "state")
    history = []
    for entry in entries:
        _fields(entry, ("t", "label", "save", "layout", "includes", "restore_id"), "entry", ("t", "label", "save"))
        item = dict(_entry_meta(entry), save=clean_save(entry.get("save")))
        if "restore_id" in entry:
            item["restore_id"] = _id(entry["restore_id"], re.compile(r"[0-9a-f]{24}"), "restore_id")
        if "layout" in entry:
            item["layout"] = _entry_layout(entry["layout"])
        if "includes" in entry:
            item["includes"] = _entry_includes(entry["includes"])
        history.append(item)
    layouts, ids = [], set()
    if not isinstance(raw.get("layouts"), list) or not 1 <= len(raw["layouts"]) <= 20:
        raise Invalid("layouts")
    for record in raw["layouts"]:
        if not isinstance(record, dict):
            raise Invalid("layouts")
        lid = _id(record.get("id"), LAYOUT_ID_RE, "layouts.id")
        if lid in ids or (not layouts and lid != "main"):
            raise Invalid("layouts.id")
        ids.add(lid)
        fields = {key: val for key, val in record.items() if key not in ("id", "name")}
        extra = {}
        if lid == "main":
            fields.pop("include", None)
        elif "subgroup" in fields:   # a View of one subgroup, wherever that is now; its include stays empty
            extra["subgroup"] = _id(fields.pop("subgroup"), SUBGROUP_ID_RE, "layouts.subgroup")
        patch = _layout_patch(fields, stored=True)
        if lid == "main":
            name, include = "Everything", None
        else:
            name = _text(record.get("name"), 80, "name")
            if "include" in patch:
                include = _include(patch["include"])
            else:
                save = history[cursor]["save"] if cursor >= 0 else None
                include = [key for key in _top_level(save, patch["windows"])
                           if patch["hidden"].get(key) is not True][:INCLUDE_LIMIT]
        layouts.append(dict(patch, id=lid, name=name, include=include, hidden={}, **extra))
    prefs = _fields(_without(raw.get("settings"), RETIRED_SETTINGS), (*SETTINGS_DEFAULTS, "sources", "your_name"), "settings",
                    REQUIRED_SETTINGS)
    current = _id(prefs["current"], LAYOUT_ID_RE, "settings.current")
    if current not in ids:
        raise Invalid("settings.current")
    patch = _settings_patch({key: value for key, value in prefs.items() if key != "current"})
    return {"version": 2, "rev": rev, "cursor": cursor, "entries": history, "layouts": layouts,
            "settings": dict(SETTINGS_DEFAULTS, **patch, current=current)}


def _membership(save):
    return {wid: group["id"] for group in save["groups"] for wid in group["members"]}


def _membership_affected(before, after):
    """Ids whose top-level presence in a View can change between two saves: groups added or
    removed, and windows that became standalone or stopped being standalone."""
    before = before or {"groups": []}
    old, new = _membership(before), _membership(after)
    groups = {g["id"] for g in before["groups"]} ^ {g["id"] for g in after["groups"]}
    return sorted(groups | (old.keys() ^ new.keys()))


def _custom_includes(layouts):
    return {item["id"]: list(item["include"]) for item in layouts if item["include"] is not None}


def _include_delta(previous, save, live, layouts, amended=None):
    """The record _entry_includes reads back for the step from `previous` to `save`, or None when it
    changes no custom View. `live` holds the Views' lists from before reconcile. `amended` is the entry
    this save replaces: what it recorded stays, for the ids it knew, unless this save changes it."""
    affected = _membership_affected(previous, save)
    if not live or not affected or len(affected) > INCLUDE_LIMIT:   # a longer record could not be reloaded
        return None
    old = (amended or {}).get("includes") or {"ids": [], "layouts": {}}
    regrouped = amended is not None and bool(_membership_affected(previous, amended["save"]))
    known, after, views = set(old["ids"]), _custom_includes(layouts), {}
    for lid, include in live.items():
        snap = old["layouts"].get(lid)
        if snap is None and regrouped:
            continue   # a View made after the step: what it would have listed before is not known
        was, now = set(include), set(after[lid])
        old_before, old_after = (set(snap[side]) if snap else set() for side in ("before", "after"))
        view = views[lid] = {"before": [], "after": []}
        for key in affected:
            recorded = snap is not None and key in known
            if key in (old_before if recorded else was):
                view["before"].append(key)
            # A recorded key this save leaves alone may differ now only by hand: not the step's doing.
            if key in (old_after if recorded and (key in was) == (key in now) else now):
                view["after"].append(key)
    return {"ids": affected, "layouts": views} if views else None


def _step_includes(delta, offset, before, layouts, save):
    """Gives custom Views back what the step being undone or redone changed in them. `before` holds their
    lists from before reconcile; what was shown or hidden by hand since the step stays that way.
    Returns the record for the step's next crossing: the side left behind as it really was."""
    sides = ("before", "after") if offset == -1 else ("after", "before")
    ids, members, groups = set(delta["ids"]), _membership(save), {g["id"] for g in save["groups"]}
    views = dict(delta["layouts"])
    for item in layouts:
        snap = delta["layouts"].get(item["id"])
        if snap is None or item["include"] is None:
            continue
        want, prev = (dict.fromkeys(snap[side]) for side in sides)
        by_hand = set(before[item["id"]]) - prev.keys()
        include = dict.fromkeys(key for key in item["include"] if key not in ids or key in want or key in by_hand)
        include.update(dict.fromkeys(key for key in want if key not in prev and key not in members
                                     and (key in groups or not GROUP_ID_RE.fullmatch(key))))
        item["include"] = list(include)[:INCLUDE_LIMIT]
        views[item["id"]] = dict(snap, **{sides[1]: [key for key in before[item["id"]] if key in ids]})
    return {"ids": delta["ids"], "layouts": views}


def _effective(save, membership, layout, wid):
    gid = membership.get(wid)
    if gid is None:
        return layout["windows"].get(wid)
    anchor, window = layout["groups"].get(gid), save["windows"].get(wid, {})
    if anchor is not None and "dx" in window:
        return {coord: anchor[coord] + window["d" + coord] for coord in ("x", "y")}
    return None


def _derived_slot(point):
    # A composed position can exceed the stored slot limits. Keep the candidate reloadable.
    return {key: max(-CELL_LIMIT, min(CELL_LIMIT, value)) for key, value in point.items()}


def reconcile(before, after, layouts, initiating_id, mode, seeds, *, history_step=False):
    before = before or {"windows": {}, "groups": []}
    old_members, new_members = _membership(before), _membership(after)
    old_groups = {g["id"]: g["members"] for g in before["groups"]}
    detached = old_members.keys() - new_members.keys()
    removed = set(after.get("hidden_windows", ()))
    main = layouts[0]
    initiating = next(layout for layout in layouts if layout["id"] == initiating_id)
    group_seeds, window_seeds, discovery = (seeds.get(key, {}) for key in ("groups", "windows", "main_windows"))
    remaining_groups = {g["id"] for g in after["groups"]}
    removed_groups = old_groups.keys() - remaining_groups
    changed_groups = {g["id"] for g in after["groups"] if old_groups.get(g["id"]) != g["members"]}
    standalone = after["windows"].keys() - new_members.keys()
    known = after["windows"].keys() | new_members.keys()
    if (group_seeds.keys() - changed_groups
            or group_seeds.keys() & old_groups.keys() & initiating["groups"].keys()
            or window_seeds.keys() - (detached | (standalone - initiating["windows"].keys()))
            or discovery.keys() - (known - main["windows"].keys())):
        raise Invalid("seeds")

    ordered = [initiating] + [layout for layout in layouts if layout is not initiating]
    for layout in ordered:
        primary = layout is initiating
        # Read former geometry and visibility before making any changes in this layout.
        positions = {wid: _effective(before, old_members, layout, wid) for wid in known | detached}
        layout["hidden"] = {}
        if layout is main:
            layout["include"] = None
        include = layout.get("include")
        included = (dict.fromkeys(key for key in include if key not in new_members and key not in removed_groups)
                    if isinstance(include, list) and "subgroup" not in layout else None)
        original = set(include or ())
        active_edit = primary and mode == "edit"
        for group in after["groups"]:
            gid, members = group["id"], group["members"]
            if primary and gid in group_seeds:
                layout["groups"][gid] = group_seeds[gid]
            if gid not in layout["groups"]:
                anchor = next(({coord: positions[wid][coord] - after["windows"][wid]["d" + coord]
                                for coord in ("x", "y")}
                               for wid in members if positions[wid] is not None
                               and "dx" in after["windows"].get(wid, {})), None)
                layout["groups"][gid] = _derived_slot(
                    anchor if anchor is not None else initiating["groups"].get(gid, {"x": 0, "y": 0}))
            if included is not None and gid not in old_groups:
                contributors = [old_members.get(wid, wid) for wid in members
                                if wid in old_members or wid in before["windows"]
                                or positions[wid] is not None or wid in original]
                if active_edit or (contributors and all(key in original for key in contributors)):
                    included[gid] = None

        for wid in sorted(detached):
            gid = old_members[wid]
            if included is not None and ((gid not in remaining_groups and gid in original)
                                         or (gid in remaining_groups and active_edit)):
                included[wid] = None
            if wid in removed:   # off the map, not beside its group: when restored it gets a free place
                layout["windows"].pop(wid, None)
                continue
            if history_step and wid not in known and wid not in layout["windows"]:
                continue
            if mode == "edit":
                if positions[wid] is not None:
                    layout["windows"][wid] = _derived_slot(positions[wid])
            else:
                if positions[wid] is not None:
                    layout["windows"].setdefault(wid, _derived_slot(positions[wid]))
        if included is not None:
            layout["include"] = list(included)[:INCLUDE_LIMIT]
        for wid, point in discovery.items():
            layout["windows"].setdefault(wid, point)
        if primary:
            layout["windows"].update(window_seeds)


def _check_state_dir(state_dir, forbidden=()):
    resolved = os.path.realpath(os.path.expanduser(state_dir))
    for parent in forbidden:
        parent = os.path.realpath(parent)
        if resolved == parent or resolved.startswith(parent + os.sep):
            raise SystemExit("state folder must not be inside " + parent)
    return resolved


class Store:
    """Atomic shared history, layout catalogue and settings; named saves stay separate."""

    def __init__(self, state_dir, forbidden=()):
        self.dir = _check_state_dir(state_dir, forbidden=forbidden)
        self.saves_dir = os.path.join(self.dir, "saves")
        self.path = os.path.join(self.dir, "state.v2.json")
        self.lock = threading.Lock()
        os.makedirs(self.saves_dir, exist_ok=True)
        if os.path.lexists(self.path):
            self.history = self._read_state(self.path, _load_v2)
        else:
            legacy = os.path.join(self.dir, "history.json")
            empty = {"version": 1, "rev": 0, "cursor": -1, "entries": []}
            candidate = self._read_state(legacy, _migrate) if os.path.lexists(legacy) else _migrate(empty)
            self._publish(candidate)

    @staticmethod
    def _read_state(path, convert):
        try:
            return convert(load_json(path))
        except (OSError, ValueError, KeyError, TypeError, RecursionError) as error:
            raise SystemExit("%s unreadable or invalid: %s" % (os.path.basename(path), error)) from None

    @staticmethod
    def _save(doc):
        cursor = doc["cursor"]
        return doc["entries"][cursor]["save"] if cursor >= 0 else None

    def _state(self, full=True):
        hist = self.history
        entries, cursor = hist["entries"], hist["cursor"]
        state = {
            "rev": hist["rev"],
            "undo": entries[cursor]["label"] if cursor > 0 else None,
            "redo": entries[cursor + 1]["label"] if cursor + 1 < len(entries) else None,
        }
        if full:
            state.update(version=2, save=self._save(hist), layouts=hist["layouts"], settings=hist["settings"])
        return state

    def _expect(self, base_rev):
        if base_rev != self.history["rev"]:
            raise Conflict()

    def _publish(self, candidate):
        write_json(self.path, candidate)
        self.history = candidate

    def current(self):
        with self.lock:
            return self._state()

    def sender_name(self):
        with self.lock:
            return self.history["settings"].get("your_name") or "user"

    def sources_enabled(self):
        """{host: whether the user wants that desktop app on the map}."""
        with self.lock:
            return _enabled_sources(self.history["settings"])

    def known_windows(self):
        with self.lock:
            return self._known_windows(self.history)

    @classmethod
    def _known_windows(cls, hist):
        save = cls._save(hist) or {}
        ids = set(save.get("windows", {})) | set(save.get("hidden_windows", ()))
        for group in save.get("groups", ()):
            ids.update(group["members"])
        for layout in hist["layouts"]:
            ids.update(layout["windows"])
        return ids

    @classmethod
    def saved_windows(cls, state_dir):
        """The same without a store: read only, and none where no state can be read."""
        try:
            return cls._known_windows(_load_v2(load_json(os.path.join(state_dir, "state.v2.json"))))
        except Exception:   # as in _saved_recent_setting
            return set()

    def put(self, data):
        op = data.get("op")
        base_rev = None
        layout_patch = None
        if op == "save":
            _fields(data, ("op", "base_rev", "layout_id", "save", "label", "amend", "mode", "seeds", "layout_patch"), "save request")
            save = clean_save(data.get("save"))
            label = _text(data.get("label"), 120, "label")
            mode = _choice(data.get("mode"), ("edit", "restore"), "mode")
            amend = _bool(data.get("amend", False), "amend")
            if mode == "restore" and data.get("amend") is not False:
                raise Invalid("restore requires amend:false")
            base_rev = _revision(data.get("base_rev"))
            raw_seeds = _fields(data.get("seeds", {}), ("groups", "windows", "main_windows"), "seeds")
            seeds = {key: _positions(val, GROUP_ID_RE if key == "groups" else ID_RE, "seeds." + key)
                     for key, val in raw_seeds.items()}
            if (mode == "restore" and any(seeds.values())) or (seeds.get("main_windows") and not amend):
                raise Invalid("seeds")
            raw_lp = data.get("layout_patch")
            if raw_lp is not None:
                if mode != "edit" or amend:
                    raise Invalid("layout_patch")
                _fields(raw_lp, ("groups", "windows"), "layout_patch")
                lp = {}
                if "groups" in raw_lp:
                    lp["groups"] = _positions(raw_lp["groups"], GROUP_ID_RE, "layout_patch.groups")
                if "windows" in raw_lp:
                    lp["windows"] = _positions(raw_lp["windows"], ID_RE, "layout_patch.windows")
                if lp.get("groups") or lp.get("windows"):
                    layout_patch = lp
        elif op == "forget":
            _fields(data, ("op", "base_rev", "window_id", "label"), "forget request")
            wid = _id(data.get("window_id"), ID_RE, "window id")
            label = _text(data.get("label"), 120, "label")
            base_rev = _revision(data.get("base_rev"))
            amend = False
        elif op == "layout":
            _fields(data, ("op", "layout_id", "patch", "base_rev"), "layout request")
            patch = _layout_patch(data.get("patch"))
            if patch.keys() & {"groups", "windows", "hidden", "include"}:
                base_rev = _revision(data.get("base_rev"))
        elif op == "settings":
            _fields(data, ("op", "patch"), "settings request")
            patch = _settings_patch(data.get("patch"))
        elif op in ("create", "rename"):
            keys = ("op", "source_id", "name", "include", "subgroup") if op == "create" else ("op", "layout_id", "name")
            _fields(data, keys, op)
            name = _text(data.get("name"), 80, "name")
            include = _include(data["include"]) if "include" in data else None
            subgroup = _id(data["subgroup"], SUBGROUP_ID_RE, "subgroup") if "subgroup" in data else None
            if include is not None and subgroup is not None:
                raise Invalid("include/subgroup")
        elif op in ("delete", "select"):
            _fields(data, ("op", "layout_id"), op)
        elif op == "reorder":
            _fields(data, ("op", "layout_ids"), op, ("layout_ids",))
            order = data["layout_ids"]
            if (not isinstance(order, list) or not order or len(order) > 20 or order[0] != "main"
                    or not all(isinstance(i, str) and LAYOUT_ID_RE.fullmatch(i) for i in order)
                    or len(set(order)) != len(order)):
                raise Invalid("layout_ids")
        else:
            raise Invalid("op")

        lid = None if op in ("settings", "forget", "reorder") else _id(data.get("source_id" if op == "create" else "layout_id"),
                                                LAYOUT_ID_RE, "layout id")
        with self.lock:
            if base_rev is not None:
                self._expect(base_rev)
            # Entries are immutable after publication; only the catalogue needs a deep copy.
            doc = dict(self.history, layouts=deepcopy(self.history["layouts"]), settings=dict(self.history["settings"]))
            layouts, settings = doc["layouts"], doc["settings"]
            layout = next((item for item in layouts if item["id"] == lid), None)
            ack = {"ok": True}
            if layout is None and lid is not None:
                if op == "delete":
                    return ack
                raise Conflict()

            if lid == "main" and op in ("rename", "delete"):
                raise Invalid("Everything cannot be renamed or deleted")
            if op == "layout" and (patch.get("hidden") or (lid == "main" and "include" in patch)):
                raise Invalid("View membership must use include on a custom View")

            layout_delta = include_delta = None
            if op == "save":
                live_includes, previous, amended = _custom_includes(layouts), self._save(doc), None
                reconcile(previous, save, layouts, lid, mode, seeds)
                if amend and doc["cursor"] >= 0:
                    # The step now leads here from the entry before the amended one.
                    amended = doc["entries"][doc["cursor"]]
                    previous = doc["entries"][doc["cursor"] - 1]["save"] if doc["cursor"] else None
                include_delta = _include_delta(previous, save, live_includes, layouts, amended)
                if layout_patch:
                    before_snap = {"groups": deepcopy(layout["groups"]), "windows": deepcopy(layout["windows"])}
                    if "groups" in layout_patch:
                        layout["groups"].update(layout_patch["groups"])
                    if "windows" in layout_patch:
                        layout["windows"].update(layout_patch["windows"])
                    after_snap = {"groups": deepcopy(layout["groups"]), "windows": deepcopy(layout["windows"])}
                    layout_delta = {"id": lid, "before": before_snap, "after": after_snap}
            elif op == "forget":
                save = deepcopy(self._save(doc)) or clean_save({"grid": GRID})
                save["windows"].pop(wid, None)
                emptied = set()
                for group in save["groups"]:
                    if wid in group["members"]:
                        group["members"].remove(wid)
                        if not group["members"]:
                            emptied.add(group["id"])
                        if "subgroups" in group:
                            subgroups = group.pop("subgroups")
                            for sg in subgroups:
                                if wid in sg["members"]:
                                    sg["members"].remove(wid)
                            if any(sg["members"] for sg in subgroups):
                                group["subgroups"] = [sg for sg in subgroups if sg["members"]]
                for item in layouts:
                    item["windows"].pop(wid, None)
                    if item["include"] is not None:
                        item["include"] = [key for key in item["include"] if key != wid and key not in emptied]
                    item["links"]["windows"].pop(wid, None)

            if op in ("save", "forget"):
                entries, cursor = doc["entries"], doc["cursor"]
                if amend and cursor >= 0:
                    entries = list(entries)
                    entries[cursor] = dict(entries[cursor], save=save)
                    entries[cursor].pop("includes", None)
                    if include_delta is not None:   # only a save makes one; an amend is always a save
                        entries[cursor]["includes"] = include_delta
                else:
                    new_entry = {"t": int(time.time()), "label": label, "save": save}
                    if op == "save" and mode == "restore":
                        new_entry["restore_id"] = os.urandom(12).hex()
                    if layout_delta is not None:
                        new_entry["layout"] = layout_delta
                    if include_delta is not None:
                        new_entry["includes"] = include_delta
                    entries = (entries[:cursor + 1] + [new_entry])[-HISTORY_LIMIT:]
                    cursor = len(entries) - 1
                doc.update(entries=entries, cursor=cursor, rev=doc["rev"] + 1)
            elif op == "layout":
                if "include" in patch:
                    layout["include"] = patch["include"]
                for key in ("groups", "windows", "switches"):
                    if key in patch:
                        layout[key].update(patch[key])
                if "viewport" in patch:
                    layout["viewport"] = patch["viewport"]
                for kind, values in patch.get("links", {}).items():
                    for key, value in values.items():
                        if value is None:
                            layout["links"][kind].pop(key, None)
                        else:
                            layout["links"][kind][key] = value
            elif op == "settings":
                if "sources" in patch:   # a choice for one app leaves the other's alone
                    patch["sources"] = {**_enabled_sources(settings), **patch["sources"]}
                settings.update(patch)
            elif op == "create":
                if len(layouts) >= 20:
                    raise Invalid("layout count")
                ids = {item["id"] for item in layouts}
                new_id = "l" + os.urandom(6).hex()
                while new_id in ids:
                    new_id = "l" + os.urandom(6).hex()
                item = deepcopy(layout)   # a plain copy of a subgroup View shows that subgroup too
                if subgroup is not None:
                    save = self._save(doc) or {"groups": []}
                    if not any(sg["id"] == subgroup for group in save["groups"] for sg in group.get("subgroups", ())):
                        raise Conflict()   # another tab removed it
                    include, item["subgroup"] = [], subgroup
                elif include is not None:
                    item.pop("subgroup", None)
                else:
                    include = layout["include"]
                    if include is None:
                        include = _top_level(self._save(doc), layout["windows"])[:INCLUDE_LIMIT]
                layouts.append(dict(item, id=new_id, name=name, include=list(include), hidden={}, viewport=None))
                settings["current"] = ack["id"] = new_id
            elif op == "rename":
                layout["name"] = name
            elif op == "delete":
                layouts.remove(layout)
                if settings["current"] == lid:
                    settings["current"] = "main"
            elif op == "select":
                settings["current"] = lid
            elif op == "reorder":
                by_id = {item["id"]: item for item in layouts}
                if set(order) != by_id.keys():
                    raise Conflict()   # another tab created or deleted a View
                doc["layouts"] = [by_id[i] for i in order]

            self._publish(doc)
            if op == "save" and mode == "restore":
                return dict(self._state(full=False), restore_id=new_entry["restore_id"],
                            restore_ids=[e["restore_id"] for e in entries if "restore_id" in e])
            return self._state(full=False) if op in ("save", "forget") else ack

    def step(self, base_rev, offset):
        _revision(base_rev)
        with self.lock:
            self._expect(base_rev)
            hist = self.history
            target = hist["cursor"] + offset
            if hist["cursor"] >= 0 and 0 <= target < len(hist["entries"]):
                doc = dict(hist, cursor=target, rev=hist["rev"] + 1, layouts=deepcopy(hist["layouts"]))
                live_includes = _custom_includes(doc["layouts"])
                reconcile(self._save(hist), self._save(doc), doc["layouts"], doc["settings"]["current"], "restore", {}, history_step=True)
                index = hist["cursor"] if offset == -1 else target
                entry = hist["entries"][index]
                if offset in (-1, 1) and "includes" in entry:
                    crossed = _step_includes(entry["includes"], offset, live_includes, doc["layouts"], self._save(doc))
                    doc["entries"] = list(hist["entries"])   # published entries are immutable
                    doc["entries"][index] = dict(entry, includes=crossed)
                delta = entry.get("layout") if offset in (-1, 1) else None
                if delta:
                    target_layout = next((item for item in doc["layouts"] if item["id"] == delta["id"]), None)
                    if target_layout is not None:
                        snap = delta["before"] if offset == -1 else delta["after"]
                        for kind in ("groups", "windows"):
                            for key, pos in snap[kind].items():
                                if key in target_layout[kind]:
                                    target_layout[kind][key] = deepcopy(pos)
                self._publish(doc)
                if "restore_id" in entry:
                    return dict(self._state(), restore_id=entry["restore_id"])
            return self._state()

    def _save_path(self, save_id):
        if not isinstance(save_id, str) or not SAVE_ID_RE.fullmatch(save_id):
            raise KeyError(save_id)
        return os.path.join(self.saves_dir, save_id + ".json")

    @staticmethod
    def _read_save(path, save_id):
        raw = load_json(path)
        version = raw["version"]
        if version == 2:
            save = clean_save(raw["save"])
        elif version == 1:
            save, _, _ = _legacy_parts(raw["arrangement"])
        else:
            raise Invalid("save version")
        result = {"version": 2, "id": save_id, "name": _text(raw["name"], 80, "name"),
                  "t": int(raw["t"]), "save": save}
        if version == 2 and 'workspace' in raw:
            result['workspace'] = _workspace(raw['workspace'])
        return result

    def saves(self):
        found = []
        with self.lock:
            for path in glob.glob(os.path.join(self.saves_dir, "s*.json")):
                try:
                    save = self._read_save(path, os.path.basename(path)[:-5])
                    summary = {"id": save["id"], "name": save["name"], "t": save["t"],
                               "windows": len(save["save"]["windows"].keys() - set(save["save"].get("hidden_windows", ())))}
                    if 'workspace' in save:
                        chats = save['workspace']['chats']
                        summary.update(chats=len(chats['open']) + len(chats['minimized']),
                                       decorations=len(save['workspace']['decorations']))
                    found.append(summary)
                except (OSError, ValueError, KeyError, TypeError, OverflowError, RecursionError):
                    print("unreadable save skipped: " + os.path.basename(path), file=sys.stderr)
        return sorted(found, key=lambda s: -s["t"])

    def add_save(self, name, save, workspace=None):
        record = {"version": 2, "name": _text(name, 80, "name"), "save": clean_save(save)}
        if workspace is not None:
            record['workspace'] = _workspace(workspace)
        with self.lock:
            save_id = "s%x%s" % (int(time.time()), os.urandom(3).hex())
            write_json(self._save_path(save_id), dict(record, id=save_id, t=int(time.time())))
            return {"id": save_id}

    def get_save(self, save_id):
        with self.lock:
            try:
                return self._read_save(self._save_path(save_id), save_id)
            except (OSError, ValueError, KeyError, TypeError, OverflowError, RecursionError):
                raise KeyError(save_id)

    def delete_save(self, save_id):
        with self.lock:
            try:
                os.remove(self._save_path(save_id))
            except OSError:
                raise KeyError(save_id)


# ---------------------------------------------------------------- server

def _demo_roadmap_dir():
    """Bundled synthetic roadmap sample (exported plugin copy first, else workshop path)."""
    for candidate in (
        os.path.join(HERE, "sample", "collection.roadmap"),
        os.path.join(HERE, "tools", "export", "roadmap_sample", "collection.roadmap"),
    ):
        if os.path.isdir(candidate):
            return candidate
    return None


def _cap_graph_warnings(warnings):
    """Keep the discovery-limit warning visible even when other sources flood the cap."""
    if folders.SCAN_LIMIT_WARNING in warnings:
        warnings = [folders.SCAN_LIMIT_WARNING] + [w for w in warnings if w != folders.SCAN_LIMIT_WARNING]
    return warnings[:20]


class Sources:
    """RepoPrompt CE and Minibrain Agent, each when its data is present and the user has not switched it off,
    merged with a connected T3 Code app and the brains found in watched folders.

    `sources_enabled` returns {host: bool} for the two apps; a MapServer replaces it with its store's answer."""

    def __init__(self, app_support, folders_file, collections_file=None, t3_source=None, minibrain_agent_support=None,
                 sources_enabled=None):
        self.sources_enabled = sources_enabled or (lambda: _enabled_sources({}))
        self.t3 = t3_source
        self.app_support = app_support
        self.minibrain_agent_support = minibrain_agent_support
        self.agent_live = None
        self.on_agent_live = None
        self.folders_file = folders_file
        self.collections_file = collections_file

    def _scan(self, listed):
        entries = tasks.read_registry(self.collections_file)[0] if self.collections_file else []
        return folders.scan(listed, (tasks._canonical_path(e["collection"]) for e in entries))

    def __call__(self, recent=False, known=()):
        return self.snapshot(recent=recent, known=known)[0]

    def has_minibrain_agent(self):
        return bool(self.minibrain_agent_support) and repoprompt.available(self.minibrain_agent_support)

    def closed(self):
        """(sessions, warnings) of the desktop apps that are on, closed ones only: see repoprompt.closed_sessions.
        T3 Code has none to give: its thread list leaves archived and deleted threads out."""
        apps = ((repoprompt.REPOPROMPT_CE, self.app_support, repoprompt.available(self.app_support)),
                (repoprompt.MINIBRAIN_AGENT, self.minibrain_agent_support, self.has_minibrain_agent()))
        enabled, sessions, warnings = self.sources_enabled(), [], []
        for product, base, here in apps:
            if not here or not enabled[product.host]:
                continue
            others = [b for b in (self.app_support, self.minibrain_agent_support) if b and b != base]
            try:
                found, notes = repoprompt.closed_sessions(base, product, others)
            except Exception as error:
                print("%s closed sessions failed: %r" % (product.name, error), file=sys.stderr)
                found, notes = [], ["Closed sessions of %s are unreadable." % product.name]
            sessions += found
            warnings += notes
        return sessions, warnings

    def read_messages(self, agent_id, limit, before, env_id=None, **since):
        """One page of one agent's conversation, read from its app now. `env_id`: the T3 Code environment of the thread on
        the page. With `since`, its turns instead (see threads.py)."""
        if t3code.is_session_id(agent_id):
            if not self.sources_enabled().get(t3code.HOST, True):
                return {"ok": False, "error": "source_off"}
            return (self.t3.read_messages(agent_id, env_id, limit, before, **since) if self.t3 is not None else
                    {"ok": False, "error": "not_connected"})
        ours = repoprompt.is_minibrain_agent_id(agent_id)
        product = repoprompt.MINIBRAIN_AGENT if ours else repoprompt.REPOPROMPT_CE
        base, other = ((self.minibrain_agent_support, self.app_support) if ours else
                       (self.app_support, self.minibrain_agent_support))
        if not self.sources_enabled()[product.host]:
            return {"ok": False, "error": "source_off"}
        if not base:
            return {"ok": False, "error": "closed_or_missing"}
        return repoprompt.read_messages(base, agent_id, None, limit, before, **since, product=product,
                                        other_bases=[other] if other and other != base else ())

    def _agent_snapshot(self, live):
        self.agent_live = live
        observe = self.on_agent_live
        if live and observe:
            observe(live)

    def _collect_products(self, recent, known, shown, saved_tabs, project_roots):
        """One document of RepoPrompt CE and Minibrain Agent. One that cannot be read leaves only a
        warning beside the other; with nothing else to show, its error is raised. One that is switched
        off is not read at all: only `sources` still says that it is there."""
        apps = ((repoprompt.REPOPROMPT_CE, self.app_support, repoprompt.available(self.app_support)),
                (repoprompt.MINIBRAIN_AGENT, self.minibrain_agent_support, self.has_minibrain_agent()))
        enabled = self.sources_enabled()
        present = [(product, base) for product, base, here in apps if here and enabled[product.host]]
        data = {"schema": 2, "generated": int(time.time()), "windows": [], "agents": [], "links": [],
                "hidden": {"archived": 0, "no_window": 0, "no_tab": 0, "missing": 0, "links": 0},
                "warnings": [],
                "sources": {product.host: {"available": here, "enabled": enabled[product.host]} for product, _, here in apps}}
        saved = {"sessions": [], "workspaces": [], "running": [], "complete": False, "names": {}, "brains": {}}
        running, problem = {}, None
        for product, base in present:
            roots, tabs = {}, None if saved_tabs is None else {}
            try:
                doc = repoprompt.collect(base, recent=recent, known=known, brain_roots=roots, saved_tabs=tabs, product=product,
                                         on_live=self._agent_snapshot if product == repoprompt.MINIBRAIN_AGENT else None,
                                         project_roots=project_roots if product == repoprompt.MINIBRAIN_AGENT else None,
                                         other_bases=[b for b in (self.app_support, self.minibrain_agent_support) if b and b != base])
            except Exception as error:
                problem = error
                if len(present) > 1:
                    print("%s collection failed: %r" % (product.name, error), file=sys.stderr)
                    data["warnings"].append(product.name[0].upper() + product.name[1:] + " data is unreadable.")
                continue
            for key in ("windows", "agents", "links", "warnings"):
                data[key] += doc[key]
            for key, count in doc["hidden"].items():
                data["hidden"][key] += count
            running[product.host] = doc["app_running"]
            for root, windows in roots.items():
                shown.setdefault(root, []).extend(windows)
            if tabs:
                saved["names"].update(tabs["names"])
                for root, windows in tabs["brains"].items():
                    saved["brains"].setdefault(root, []).extend(windows)
                for key in ("sessions", "workspaces"):
                    saved[key] += tabs[key]
            if tabs and tabs["complete"]:   # the links of an app whose tabs are not all known are not judged
                saved["complete"] = True
                saved["running"] += tabs["running"]
        if problem is not None and not running:
            raise problem
        if running:
            data.update(app_running=any(running.values()), apps_running=running)
            if saved_tabs is not None:
                saved_tabs.update(saved)
        return data, bool(present)

    def snapshot(self, recent=False, known=(), saved_tabs=None):
        """(graph document, [(brain, has its own cards), ...]). The second part holds paths
        and stays in the server. So does `saved_tabs`, when given: it is filled as by repoprompt.collect, with the
        windows of T3 Code in `brains` as well (see routing.Roster)."""
        shown, project_roots = {}, {}
        # The counterpart shortcuts need names of open tabs even when Recent is off.
        tabs = {} if saved_tabs is None and self.t3 is not None else saved_tabs
        data, has_repoprompt = self._collect_products(recent, known, shown, tabs, project_roots)
        if self.t3 is not None:
            t3_enabled = self.sources_enabled().get(t3code.HOST, True)
            data["sources"][t3code.HOST] = {"available": True, "enabled": t3_enabled}
            try:
                if t3_enabled:
                    extra = self.t3.collect(brain_roots=shown, project_roots=project_roots)
                    data["t3"] = self.t3.status()
                    self.t3.follow_talks()
                else:
                    extra = {"windows": [], "agents": [], "links": [], "warnings": []}
                    data["t3"] = self.t3.status()
            except Exception as error:   # one source must not take the others down; no detail that could hold a reply
                print("T3 Code collection failed: %s" % type(error).__name__, file=sys.stderr)
                extra = {"windows": [], "agents": [], "warnings": [t3code.UNREADABLE_WARNING]}
            for key in ("windows", "agents", "links", "warnings"):
                data[key] = [*data[key], *extra.get(key, [])]
        if (data["sources"][repoprompt.MINIBRAIN_AGENT.host]["enabled"]
                and data["sources"].get(t3code.HOST, {}).get("enabled")):
            _other_host_links(data, project_roots, self.minibrain_agent_support, self.app_support, tabs)
        listed, notes = folders.read_folders(self.folders_file)
        found = self._scan(listed)
        def identity(path):
            try:
                info = os.stat(path)
                return info.st_dev, info.st_ino
            except OSError:
                return path

        if saved_tabs is not None:
            for root, windows in shown.items():
                saved_tabs.setdefault("brains", {}).setdefault(root, []).extend(windows)
        shown_ids = {identity(path) for path in shown}
        open_agent_wins = {a["ws"] for a in data["agents"] if not a.get("closed") and not a.get("brain")}
        shared_open = {wid for wids in shown.values() if any(w in open_agent_wins for w in wids) for wid in wids}
        for window in data["windows"]:
            if window.get("can_launch") and (window["id"] in open_agent_wins or window["id"] in shared_open):
                window["has_open_agent"] = True
        brains = []
        for brain in found.brains:
            own = brain.path not in shown and identity(brain.path) not in shown_ids   # a brain another source already shows is not drawn twice
            if own:
                window, agents = folders.cards(brain)
                data["windows"].append(window)
                data["agents"].extend(agents)
            brains.append((brain, own))
        data["warnings"] = _cap_graph_warnings(notes + found.notes + data["warnings"])
        data["watch"] = {"folders": len(listed), "choose": folders.can_choose(), "reveal": folders.can_reveal(),
                         "repoprompt": has_repoprompt}
        return data, brains

    def brains(self):
        """Discovery alone, for operations that only need collection IDs and paths."""
        return self._scan(folders.read_folders(self.folders_file)[0]).brains

    def watched(self):
        """The Watched folders panel's document: each folder with the brains found in it."""
        listed, notes = folders.read_folders(self.folders_file)
        found = self._scan(listed)
        by_path = {brain.path: brain for brain in found.brains}
        return {
            "folders": [{"path": path, "note": note,
                         "brains": [{"id": folders.window_id(by_path[b]), "name": by_path[b].name,
                                     "path": b, "version": by_path[b].version} for b in inside]}
                        for path, note, inside in found.folders],
            "notes": notes + found.notes, "choose": folders.can_choose(), "reveal": folders.can_reveal(),
        }

    def brain_path(self, window_id):
        """The folder of a discovered brain, by its window id; None for anything else."""
        found = self._scan(folders.read_folders(self.folders_file)[0])
        return next((brain.path for brain in found.brains if folders.window_id(brain) == window_id), None)

    def safe_roots(self):
        """Known open/closed workspace roots and registered/discovered brain roots."""
        roots = []
        apps = ((repoprompt.REPOPROMPT_CE, self.app_support, repoprompt.available(self.app_support)),
                (repoprompt.MINIBRAIN_AGENT, self.minibrain_agent_support, self.has_minibrain_agent()))
        enabled = self.sources_enabled()
        for product, base, here in apps:
            if not here or not enabled[product.host]:
                continue
            others = [b for b in (self.app_support, self.minibrain_agent_support) if b and b != base]
            roots.extend(repoprompt.workspace_roots(base, others, product=product))
        if self.t3 is not None and enabled.get(t3code.HOST, True):
            roots.extend(self.t3.workspace_roots())
        if self.collections_file:
            for entry in tasks.read_registry(self.collections_file)[0]:
                col = entry.get("collection")
                if isinstance(col, str) and col:
                    roots.append(col)
                    if os.path.basename(col).endswith((".tasks", ".roadmap")):
                        roots.append(os.path.dirname(col))
        try:
            for brain in self.brains():
                roots.append(brain.path)
        except OSError:
            pass
        return roots


def _snapshot(collect, recent, known=(), saved_tabs=None):
    """(graph document, discovered brains) from any source; a plain source discovers none.
    Only a source with a snapshot method can fill `saved_tabs` (see Sources.snapshot)."""
    snapshot = getattr(collect, "snapshot", None)
    if snapshot is not None:
        if saved_tabs is not None:
            return snapshot(recent=recent, known=known, saved_tabs=saved_tabs)
        return snapshot(recent=recent, known=known)
    return collect(recent=recent, known=known), []


def all_entries(registered, brains):
    """Registered collections followed by those found in watched brains. A folder that is both
    is shown once, as registered."""
    if not brains:
        return registered
    # Registered identity and title win, but in the absence of host cards a watched
    # brain routes its records locally instead of to unrelated host sessions.
    owners = folders.collection_owners(brains)
    enriched = []
    for entry in registered:
        owner = owners.get(tasks._canonical_path(entry["collection"]))
        if owner:
            brain, own = owner
            entry = dict(entry, brain_path=brain.path)
            if own:
                entry.update(scope=folders.window_id(brain), lane=brain.name if brain.own else "", lane_link="")
        enriched.append(entry)
    registered = enriched
    return registered + folders.entries(
        brains, taken_ids={entry["id"] for entry in registered},
        taken_paths={tasks._canonical_path(entry["collection"]) for entry in registered})


def _scheme_aliases(data):
    """{link scheme of RepoPrompt CE: that of Minibrain Agent} while only Minibrain Agent is on the map, else {}.

    Records written for RepoPrompt CE then keep working by session ID (see routing.Roster). While both
    apps are on the map, a link names a session of its own app only. Taken from the graph document, so links are
    read by the same choice of apps as the agents beside them."""
    def active(product):
        state = data.get("sources", {}).get(product.host, {})
        return bool(state.get("available") and state.get("enabled"))

    old, new = repoprompt.REPOPROMPT_CE, repoprompt.MINIBRAIN_AGENT
    return {old.scheme: new.scheme} if active(new) and not active(old) else {}


def _roster(data, entries, saved_tabs):
    """Whom records and commands mean among the agents of a graph document (see routing.Roster)."""
    return routing.Roster(data.get("agents", []), entries, saved_tabs, _scheme_aliases(data))


def _other_host_links(data, project_roots, base, other, tabs):
    """Pair one T3 project with one Agent workspace on the same local directory."""
    if not base or not any(w.startswith(t3code.WINDOW_PREFIX) for w in project_roots):
        return
    # Closed workspaces are still valid destinations for Open in Agent.
    try:
        files, _ = repoprompt.workspace_files(base, [other] if other else [])
    except (OSError, ValueError):
        files = {}
    for wid, path in files.items():
        key = repoprompt.prefix_product_id(wid, repoprompt.MINIBRAIN_AGENT)
        if key in project_roots:
            continue
        try:
            info = os.stat(path)
            project_roots[key] = repoprompt._saved_roots(path, info.st_mtime_ns, info.st_size)
        except (OSError, ValueError, RecursionError):
            continue

    # Match the directory itself, including aliases. Ambiguous and missing roots stay separate.
    def directory(path):
        if not os.path.isabs(path):
            return None
        try:
            info = os.stat(path)
        except (OSError, ValueError):
            return None
        return (info.st_dev, info.st_ino) if stat.S_ISDIR(info.st_mode) else None

    pairs = {}
    for wid, paths in project_roots.items():
        roots = {directory(p) for p in set(paths)}
        if len(roots) == 1 and None not in roots:
            pairs.setdefault(roots.pop(), []).append(wid)
    windows, peers = {}, {}
    for root, ids in pairs.items():
        if len(ids) != 2:
            continue
        agent = [wid for wid in ids if repoprompt.is_minibrain_agent_id(wid)]
        t3 = [wid for wid in ids if wid.startswith(t3code.WINDOW_PREFIX)]
        if len(agent) == len(t3) == 1:
            windows[agent[0]] = windows[t3[0]] = root
            peers[t3[0]] = agent[0]
    for window in data["windows"]:
        if window["id"] in peers:
            window["agent_workspace_id"] = peers[window["id"]]

    agents = data["agents"]
    # A filter must never turn two open chats into one apparent match. Unshown
    # tabs can disqualify a shortcut, but are never offered as its destination.
    shown = {a["id"] for a in agents if not a.get("stale")}
    unshown = set()
    for session in tabs.get("sessions", ()):
        sid, ws = session["id"], session["ws"]
        if sid in shown or session.get("closed") or ws not in windows:
            continue
        record = tabs.get("names", {}).get(sid)
        if record and record[1]:
            unshown.add((windows[ws], repoprompt._clean_live_text(record[1])))
    chats = {}
    for a in agents:
        root = windows.get(a.get("ws"))
        name = a.get("name")
        if (root and name and name.strip() and (root, name) not in unshown
                and not (a.get("closed") or a.get("subagent_of") or a.get("stale"))):
            chats.setdefault((root, a.get("host"), name), []).append(a)
    agent_host = repoprompt.MINIBRAIN_AGENT.host
    for a in agents:
        root, host, name = windows.get(a.get("ws")), a.get("host"), a.get("name")
        if not root or host not in (t3code.HOST, agent_host) or a.get("closed"):
            continue
        other_host = agent_host if host == t3code.HOST else t3code.HOST
        origin = chats.get((root, host, name), ())
        matches = chats.get((root, other_host, name), ())
        if len(origin) != 1 or origin[0] is not a or len(matches) != 1 or not matches[0].get("tab"):
            continue
        url = _workspace_open_link(matches[0])
        if url:
            a["other_host_url"] = url


def _workspace_open_link(agent):
    if not agent or not agent.get("ws") or agent.get("brain"):   # a folder card has no chat to open
        return None
    if agent.get("host") == t3code.HOST:
        link = agent.get("open_url")
        return link if isinstance(link, str) and t3code.THREAD_LINK.fullmatch(link) else None
    product = repoprompt.MINIBRAIN_AGENT if repoprompt.is_minibrain_agent_id(agent["ws"]) else repoprompt.REPOPROMPT_CE
    params = {"workspace_id": repoprompt.strip_product_prefix(agent["ws"], product)}
    if agent.get("tab"):
        params.update(tab_id=agent["tab"], session_id=repoprompt.strip_product_prefix(agent["id"], product))
    return product.scheme + "://workspace/open?" + urllib.parse.urlencode(params)


def _turn(agent, host):
    """What an agent's card says of a message sent to it now: None (it reads it at once), "working" (after its turn) or
    the code a send is refused with. A desktop app can have more reasons to refuse, which only it knows."""
    state = agent.get("state") or "unknown"
    if host != t3code.HOST:
        if agent.get("stale"):
            return None
        if state in ("waitingForApproval", "waitingForQuestion"):   # waitingForUser waits for a message like this one
            return "protected_prompt"
        return "working" if state == "running" and agent.get("cli") in repoprompt.QUEUED_CLIS else None
    if state.startswith("waiting"):
        return "needs_approval"
    if state == "stopped":
        return "thread_stopped"
    # With bg_subagents only its subagents work, and it is free itself.
    return "working" if state == "queued" or (state == "running" and not agent.get("bg_subagents")) else None


def _open_agents(agents):
    return [a for a in agents if not a.get("closed")]


def _roadmap_entry_summary(block):
    return {
        "id": block["id"],
        "title": block["title"],
        "lane": block["lane"],
        "owner_id": block["owner_id"],
        "open": block["open"],
        "attention": block["attention"],
        "lanes": block["lanes"],
    }


def roadmap_document(collections_file, collection_id, collect, known=()):
    """Full graph document for one registered or discovered collection id, enriched with live lane links."""
    saved = {}
    try:
        graph_data, brains = _snapshot(collect, False, known, saved_tabs=saved)
    except Exception:
        graph_data, brains = {"agents": []}, []
    entries = all_entries(tasks.read_registry(collections_file)[0], brains)
    entry = next((e for e in entries if e["id"] == collection_id), None)
    if not entry:
        raise KeyError(collection_id)
    doc, node_routing = tasks.document_from_registry(entries, collection_id)
    agents = graph_data.get("agents", [])
    by_id = {a["id"]: a for a in agents}
    roster = _roster(graph_data, entries, saved)
    # Whom the closed sessions would have it from: their workspaces can still be opened.
    closed = _roster({**graph_data, "agents": [{**a, "closed": False} for a in agents if a.get("closed")]}, entries, saved)
    names = {doc["lane"], *(n.get("lane") for n in doc["nodes"])} - {None, ""}
    doc["lanes"] = lanes = {lane: roster.route(entry, lane).agent for lane in names}
    away = {lane: closed.route(entry, lane).agent for lane, sid in lanes.items() if not sid}
    node_agents, nobody = {}, {}
    for n in doc["nodes"]:
        asked = node_routing[n["id"]]
        sid = roster.route(*asked).agent
        lane = n.get("lane") or ("" if n.get("external") else doc["lane"])
        beside = lanes.get(lane) or away.get(lane)
        if sid:
            node_agents[n["id"]] = sid
        elif beside and beside != closed.route(*asked).agent:
            nobody[n["id"]] = None   # the page would else go by the lane's name, to an agent that does not have it
    doc["node_agents"] = {**node_agents, **nobody}
    if graph_data.get("demo"):
        doc["open"] = {}
        doc["node_open"] = {}
    else:
        links = {}
        for lane, sid in lanes.items():
            agent = by_id.get(sid or away.get(lane))
            href = _workspace_open_link(agent)
            if href:
                links[lane] = {"href": href, "open": bool(sid)}
        node_open = {}
        for nid, sid in node_agents.items():
            agent = by_id.get(sid)
            href = _workspace_open_link(agent)
            if href:
                node_open[nid] = {"href": href, "open": not agent.get("closed"), "name": agent.get("name", "")}
        doc["open"] = links
        doc["node_open"] = {**node_open, **nobody}
    return doc


def _journeys_enabled(state_dir):
    """Whether the optional Journeys module is configured in state_dir and importable."""
    if not state_dir:
        return False
    base = os.path.realpath(os.path.expanduser(state_dir))
    if not os.path.isfile(os.path.join(base, "journeys.json")):
        return False
    try:
        import journeys
    except ImportError:
        return False
    return callable(getattr(journeys, "mount", None))


def _review_digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode("utf-8")).hexdigest()[:16]


def _route_targets(data, roster):
    """Bind each selectable session to the exact name, host, place and address shown at review."""
    places = {w["id"]: w.get("name") for w in data.get("windows", [])}
    targets = {}
    for agent in roster.open:
        if agent.get("subagent_of") or agent.get("stale") or not agent.get("tab"):
            continue
        link = _workspace_open_link(agent)
        if link and roster.linked(link) == agent["id"]:
            targets[agent["id"]] = _review_digest((link, agent.get("name"), agent.get("ws"), places.get(agent.get("ws"))))
    return targets


def _stale_routes(data, entries, link_refs, saved, roster):
    """The page's stale-route groups. The links of an app are judged only while all its sessions are known: not
    those of a desktop app that is not running or whose tabs are unreadable, nor T3 Code's while its cards are old.

    Links are checked against every saved tab (not only the agents shown, which Recent and
    quiet tabs thin out), so a hidden but open session is never called stale."""
    if data.get("demo"):
        return []
    agents, judged = [a for a in data.get("agents", []) if not a.get("brain")], []
    if data.get("app_running") and saved.get("complete") and saved.get("sessions"):
        open_apps = {routing.address(s)[0] for s in saved["sessions"] if s.get("id") and not s.get("closed")}
        running = open_apps.intersection(saved.get("running", routing.DESKTOP_SCHEMES))
        judged += [*running, *(old for old, new in roster.aliases.items() if new in running)]
    threads = [a for a in agents if a.get("host") == t3code.HOST]
    if any(not a.get("closed") for a in threads) and not any(a.get("stale") for a in threads):
        judged.append(t3code.HOST)
    known = [*saved.get("sessions", ()), *agents, *({"id": "", "ws": ws, "tab": ""} for ws in saved.get("workspaces", ()))]
    routes = tasks.stale_lane_links(entries, link_refs, known, roster, allowed_schemes=judged) if judged else []
    by_id = {e["id"]: e for e in entries}
    places = {routing.address({"ws": w["id"]})[::2]: w.get("name") for w in data.get("windows", [])}
    for group in routes:
        # The page asks for an agent only when routing by name also failed. The CLI still checks the address.
        group["collections"] = [c for c in group["collections"] if not roster.owner(by_id[c["id"]]).agent]
        members = [by_id[c["id"]] for c in group["collections"]]
        if not members:
            continue
        app, _, _, ws, _ = routing.link_parts(members[0]["lane_link"])
        group["old_host"] = app
        group["old_place"] = tasks._redact_host_paths(places.get((app, ws)) or ws or "Unknown workspace")
        # A changed lane, member, place or routed owner invalidates the whole confirmation, even on the same old link.
        group["review_digest"] = _review_digest((group["old_place"], [
            (e["id"], str(e["collection"]), e["lane"], e["title"], routing.link_identity(routing.link_parts(e["lane_link"])), roster.owner(e))
            for e in members]))
    return [r for r in routes if r["collections"] or r["items"]]


def _mark_closed_owners(data, entries, link_refs, roster):
    """Adds `closed_agent` to items no open agent has, where a lane-link names one closed session.

    The page shows those items on that session's faded box. `agent` stays None, so nothing can be
    sent there. As in routing, an item's own link or lane comes before its collection's; a lane
    name alone never picks a closed session."""
    if not any(a.get("closed") for a in data.get("agents", [])):
        return
    own_links = {(ref["source"], ref["id"]): ref["lane_link"] for ref in link_refs}
    by_id = {entry["id"]: entry for entry in entries}

    def closed(item, entry):
        link = own_links.get((entry["id"], item["id"]))
        return roster.closed(link) if link else roster.route(entry, item["lane"]).closed

    for block in data.get("collections", []):
        marks = {item["id"]: closed(item, by_id[block["id"]]) for item in block["items"] if not item["agent"]}
        block["items"] = [{**item, "closed_agent": marks[item["id"]]} if marks.get(item["id"]) else item
                          for item in block["items"]]   # cached: copied, never changed


def _prune_route_items(data):
    """Keep links for open cards and pending discussions after acknowledgments and replies."""
    if not (data.get("stale_routes") or data.get("routed_overrides")):
        return
    shown = {(block["id"], it["id"]) for block in data.get("collections", []) for it in block["items"]
             if not it.get("reply") or it["reply"].get("waiting")}
    for field in ("stale_routes", "routed_overrides"):
        kept = []
        for route in data.pop(field, []):
            items = [it for it in route["items"] if (it["source"], it["id"]) in shown]
            collections = [{**c, "cards": [key for key in c["cards"] if (c["id"], key) in shown]} for c in route["collections"]]
            count = len(items) + sum(len(c["cards"]) for c in collections)
            if count:
                kept.append({**route, "items": items, "collections": collections, "count": count})
        if kept:
            data[field] = kept


def graph_document(collect, recent, known=(), collections_file=None, *, registry=None, entries_out=None,
                   include_journey=False, warning_scope=None, stale_routes=False, closed_ids=(),
                   watched_keys=(), watched_status_out=None, update_status=None, edits=None):
    """The source's graph document plus registered and discovered collections and warnings.
    With stale_routes (the page), also lane-links that name no saved tab (`stale_routes`)
    and the closed sessions that unassigned items name (`closed_agent`). `closed_ids` as in tasks.load_collections.
    `watched_keys` / `watched_status_out` resolve explicit open/done/missing/removed/unconfirmed card statuses."""
    saved = {}
    data, brains = _snapshot(collect, recent, known, saved_tabs=saved)
    app_version = data.get("appVersion") if data.get("demo") else read_version_file(os.path.join(HERE, "VERSION"))
    if app_version:
        data["appVersion"] = app_version
    bundled = app_version if data.get("demo") else read_version_file(os.path.join(HERE, "STARTER_VERSION")) or app_version
    fetched = (update_status or {}).get("starter")
    target = max(filter(None, (fetched, bundled)), key=parse_version, default=None)
    if target:
        data["starterVersion"] = target
    for window in data["windows"]:
        for brain in window.get("minibrain", []):
            brain["status"] = updates.comparison(brain["version"], target)
    if update_status is not None:
        data["updates"] = updates.overview(update_status, app_version, target, data["windows"], saved.get("brains", {}), brains)
    col_notes, entries, registry_failed = [], [], False
    if registry is not None or collections_file:
        try:
            if registry is not None:
                entries, reg_notes = registry
            else:
                raw_entries, reg_notes = tasks.read_registry_result(collections_file)
                if raw_entries is None:
                    registry_failed = True
                    entries = []
                else:
                    entries = raw_entries
        except Exception as error:
            print("collections registry failed: %r" % error, file=sys.stderr)
            entries, reg_notes, registry_failed = [], ["Collections registry is unreadable."], True
        col_notes.extend(reg_notes)
    entries = all_entries(entries, brains)
    if entries_out is not None:
        entries_out.extend(entries)
    if entries:
        link_refs, roster = [] if stale_routes else None, _roster(data, entries, saved)
        blocks, load_notes = tasks.load_collections(entries, roster, include_journey=include_journey,
                                                    warning_ids=warning_scope(entries) if warning_scope else None,
                                                    link_refs=link_refs, closed_ids=closed_ids,
                                                    watched_keys=watched_keys, watched_status_out=watched_status_out, edits=edits)
        col_notes.extend(load_notes)
        if blocks:
            data["collections"] = blocks
        routes = _stale_routes(data, entries, link_refs, saved, roster) if stale_routes else []
        if routes:
            shown = {(b["id"], item["id"]): item.get("agent") for b in blocks for item in b["items"]}
            incomplete = {b["id"] for b in blocks if b.get("incomplete")}
            # Only cards inheriting the collection's link will follow a change to it.
            overrides = {(ref["source"], ref["id"]) for ref in link_refs}
            inherited = {b["id"]: [it["id"] for it in b["items"] if not it.get("agent") and
                                    (b["id"], it["id"]) not in overrides and it["lane"].casefold() == b["lane"].casefold()]
                         for b in blocks}
            for route in routes:
                for collection in route["collections"]:
                    collection["cards"] = inherited.get(collection["id"], [])
                quiet, unresolved = [], []
                for item in route["items"]:
                    target = item.get("routed_to")
                    agent = shown.get((item["source"], item["id"]))
                    if target and agent == target and item["source"] not in incomplete and _exact_link(roster, target):
                        quiet.append(item)
                    elif not agent:
                        item.pop("routed_to", None)
                        unresolved.append(item)
                if quiet:
                    data.setdefault("routed_overrides", []).append({**route, "collections": [], "items": quiet})
                if unresolved or route["collections"]:
                    data.setdefault("stale_routes", []).append({**route, "items": unresolved})
            if any(r["collections"] for r in routes):
                data["route_targets"] = _route_targets(data, roster)
        if stale_routes:
            _mark_closed_owners(data, entries, link_refs, roster)
    elif watched_status_out is not None and watched_keys:
        fallback = "unconfirmed" if registry_failed else "removed"
        for card_key in watched_keys:
            if isinstance(card_key, str) and "/" in card_key:
                watched_status_out[card_key] = fallback
    data["warnings"] = _cap_graph_warnings(col_notes + data["warnings"])
    return data


def _saved_recent_setting(state_dir):
    """Read-only lookup of the current layout's recent switch; returns (bool, from_state)."""
    if not state_dir:
        return SWITCH_DEFAULTS["recent"], False
    v2 = os.path.join(state_dir, "state.v2.json")
    if os.path.isfile(v2):
        try:
            doc = _load_v2(load_json(v2))
            cur = doc["settings"].get("current", "main")
            lay = next((x for x in doc["layouts"] if x["id"] == cur), doc["layouts"][0])
            return bool(lay["switches"].get("recent", SWITCH_DEFAULTS["recent"])), True
        except Exception:
            return SWITCH_DEFAULTS["recent"], False
    legacy = os.path.join(state_dir, "history.json")
    if os.path.isfile(legacy):
        try:
            doc = _migrate(load_json(legacy))
            return bool(doc["layouts"][0]["switches"].get("recent", SWITCH_DEFAULTS["recent"])), True
        except Exception:
            return SWITCH_DEFAULTS["recent"], False
    return SWITCH_DEFAULTS["recent"], False


def _saved_sources_setting(state_dir):
    """Read-only lookup of the desktop apps the user has on the map, {host: bool}, as Store.sources_enabled
    gives it. Both are on where no state says otherwise."""
    settings = {}
    if state_dir:
        try:
            settings = _load_v2(load_json(os.path.join(os.path.expanduser(state_dir), "state.v2.json")))["settings"]
        except Exception:   # missing or unreadable, as in _saved_recent_setting
            pass
    return _enabled_sources(settings)


def format_collection_routes(data, alt_data=None, active_recent=True, from_state=False):
    """Plain-text routing summary per registered or discovered collection (no paths or transcripts)."""
    cols = data.get("collections") or []
    warnings = list(data.get("warnings") or [])
    if alt_data:
        for w in alt_data.get("warnings") or []:
            if w not in warnings:
                warnings.append(w)
    by_id = {a["id"]: (a.get("name") or a["id"]) for a in data.get("agents", []) if a.get("id")}
    alt_by_id = {a["id"]: (a.get("name") or a["id"]) for a in (alt_data or {}).get("agents", []) if a.get("id")}
    alt_cols = {c["id"]: c for c in ((alt_data or {}).get("collections") or []) if c.get("id")}
    brain_names = {w["id"]: w.get("name") or w["id"] for w in data.get("windows", []) if w.get("brain")}
    card_brains = {a["id"]: brain_names.get(a.get("ws")) for a in data.get("agents", []) if a.get("brain")}

    def dest_label(key, names):
        if isinstance(key, tuple):   # nobody's: where it shows, and why (see routing.Route)
            return key[0] + (" (%s)" % key[1] if key[1] else "")
        if card_brains.get(key):   # a folder card has no session id worth printing
            return "%s (brain %s)" % (names.get(key, key), card_brains[key])
        return "%s (%s)" % (names.get(key, key), key)

    def summarize(col, names):
        is_ack = col.get("role") == "acknowledgment"
        items = col.get("items") or []
        if not items:
            default_key = col.get("owner_id") or ("top-bar Attention" if is_ack else "unattached", col.get("owner_why"))
            return ("empty", default_key), "empty; default target -> %s" % dest_label(default_key, names)
        counts = {}
        for it in items:
            top = is_ack or it.get("tier") in ("now", "later", "coming")
            key = it.get("agent") or ("top-bar Attention" if top else "unattached", it.get("agent_why"))
            counts[key] = counts.get(key, 0) + 1
        ordered = sorted(
            counts.items(),
            key=lambda kv: (-kv[1], isinstance(kv[0], tuple), dest_label(kv[0], names).lower()),
        )
        sig = tuple((k, n) for k, n in ordered)
        text = ", ".join("%d -> %s" % (n, dest_label(k, names)) for k, n in ordered)
        return sig, text

    cur_tag = ("recent shown" if active_recent else "recent hidden") + (", current" if from_state else ", default")
    alt_tag = "recent hidden" if active_recent else "recent shown"

    lines = []
    if not cols and not warnings:
        lines.append("No collections registered or found in watched folders.")
    for col in cols:
        is_ack = col.get("role") == "acknowledgment"
        kind = "acknowledgment" if is_ack else ("roadmap" if col.get("has_graph") else "tasks")
        unit = "pending" if is_ack else "open"
        items = col.get("items") or []
        header = "%s (%s, %d %s" % (col["id"], kind, len(items), unit)
        if items and not is_ack:
            labels = {"now": "Now", "later": "Backlog", "coming": "Coming"}
            counts = dict.fromkeys([*labels.values(), "Team"], 0)
            for item in items:
                counts[labels.get(item.get("tier"), "Team")] += 1
            header += ": " + ", ".join("%d %s" % (count, label) for label, count in counts.items() if count)
        header += "): "
        cur_sig, cur_text = summarize(col, by_id)
        alt_col = alt_cols.get(col.get("id")) if alt_data is not None else None
        if alt_col is not None:
            alt_sig, alt_text = summarize(alt_col, alt_by_id)
            if cur_sig != alt_sig:
                lines.append(
                    header + "[%s] %s | [%s] %s" % (cur_tag, cur_text, alt_tag, alt_text)
                )
                continue
        lines.append(header + cur_text)
    for col in cols:
        for item in col.get("items", ()):
            if item.get("map_updated") and tasks.SLUG.fullmatch(item["id"]):
                lines.append("Map updated %s after the user's reply; the owner saves it." % item["id"])
    if cols:
        lines.append("Note: routes show target assignment (cards can still be hidden by a layout or filter).")
    for w in warnings:
        lines.append("warning: %s" % w)
    return "\n".join(lines)


def stock_names(web_dir=WEB_DIR):
    """(name, short_name) of the stock installable app, from its manifest."""
    try:
        manifest = load_json(os.path.join(web_dir, "app.webmanifest"))
        return manifest["name"], manifest["short_name"]
    except (OSError, ValueError, KeyError, TypeError):
        return "minibrain", "minibrain"


CONTENT_TYPES = {".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
                 ".js": "text/javascript; charset=utf-8", ".webmanifest": "application/manifest+json",
                 ".png": "image/png", ".svg": "image/svg+xml"}
STATIC_NAME_RE = re.compile(r"^[a-z][a-z0-9_-]*\.(?:html|css|js|webmanifest|png|svg)$")
RESPONSE_HEADERS = (
    ("Cache-Control", "no-store"),
    ("X-Content-Type-Options", "nosniff"),
    ("Referrer-Policy", "no-referrer"),
    ("X-Agents-Map", SERVER_VERSION),
    ("Content-Security-Policy",
     "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; manifest-src 'self'; "
     "base-uri 'none'; form-action 'none'; frame-ancestors 'none'"),
)


# What agents ask for from the command line: {op: (required fields, optional fields)}.
BRIDGE_OPS = {
    "offer-update": (("state", "brain", "installed"), ()),
    "peers": ((), ("as", "peer")),
    "follow": (("as", "peer"), ()),
    "sent-by-user": (("message",), ()),
    "send": (("from", "to", "body", "idempotency_key"), ("reply_to",)),
    "status": (("message",), ()),
    "mute": (("as", "peer"), ("minutes",)),
    "unmute": (("as", "peer"), ()),
    "mutes": (("as",), ()),
}
ACK_HASH = re.compile(r"[0-9a-f]{64}")
ROUTE_DIGEST = re.compile(r"^[0-9a-f]{16}$")
IMAGE_HASH = re.compile(r"^[0-9a-f]{12}$")
QUESTION_REF = re.compile(r"[0-9a-f]{64}")
MINIBRAIN_CONTROL_OPS = {"/api/minibrain-agent/controls": "controls",
                         "/api/minibrain-agent/computer-use/options": "computer_options",
                         "/api/minibrain-agent/computer-use/queue": "queue_computer_use",
                         "/api/minibrain-agent/computer-use/cancel": "cancel_computer_use",
                         "/api/minibrain-agent/computer-use": "set_computer_use",
                         "/api/minibrain-agent/model": "set_model"}
MINIBRAIN_STOP_REASONS = frozenset({
    "stopped", "not_running", "turn_changed", "unsupported", "in_progress",
    "invalid_bearer_token", "not_connected", "app_unavailable", "outcome_unknown",
    "unavailable", "source_off", "closed_or_missing", "target_unavailable",
    "target_not_resident", "workspace_not_active",
})
TASK_IMAGE_SLOTS = frozenset({"prev", "a", "b", "c", "d"})
CHROMIUM = re.compile(r'"Chromium";v="([0-9]{1,6})"')
PREVIEW_CHROMIUM = 152   # the first version that keeps to Connection-Allowlist
PREVIEW_SANDBOX = "allow-scripts allow-forms"
PREVIEW_LINK_GUARD = (
    b'<script>(function(){document.addEventListener("click",function(e){'
    b'if(e.button!==0||e.metaKey||e.ctrlKey||e.shiftKey||e.altKey)return;'
    b'var a=e.target&&e.target.closest&&e.target.closest("a[href]");if(!a)return;'
    b'var raw=(a.getAttribute("href")||"").trim();if(!raw||raw[0]==="#")return;'
    b'e.preventDefault();},true);})();</script>'
)
_PREVIEW_SKIP = re.compile(
    rb"<!--.*?-->|<script\b[^>]*>.*?</script\s*>|<style\b[^>]*>.*?</style\s*>|"
    rb"<head\b[^>]*>|<body\b[^>]*>",
    re.I | re.S,
)
PREVIEW_TAB = """<!doctype html>
<html lang="en">
<meta charset="utf-8">
<title>%s</title>
<style>html, body { height: 100%%; margin: 0 } iframe { display: block; width: 100%%; height: 100%%; border: 0 }</style>
<iframe sandbox="%s" src="%s" autofocus></iframe>
"""


def _inject_preview_guard(payload):
    """Keep plain link clicks inside a sandboxed preview from navigating the iframe into a blocked error page."""
    bom = b"\xef\xbb\xbf" if payload.startswith(b"\xef\xbb\xbf") else b""
    rest = payload[len(bom):]
    doc = re.match(rb"\s*<!doctype\b[^>]*>", rest, re.I)
    pos = doc.end() if doc else 0
    body_start = None
    for m in _PREVIEW_SKIP.finditer(rest, pos):
        tok = m.group(0).lower()
        if tok.startswith(b"<head"):
            return bom + rest[:m.end()] + PREVIEW_LINK_GUARD + rest[m.end():]
        if tok.startswith(b"<body") and body_start is None:
            body_start = m.start()
    at = body_start if body_start is not None else pos
    return bom + rest[:at] + PREVIEW_LINK_GUARD + rest[at:]


def task_entry(entries, source):
    return next((entry for entry in entries if entry["id"] == source and not tasks._is_ack_entry(entry)), None)


def require_current_task(entries, task, edits=None):
    entry = task_entry(entries, task["source"])
    edit = edits and edits.get(task["source"] + "/" + task["id"])
    version = entry and tasks.task_version(entry["collection"], task["id"], entry_id=entry["id"], edit=edit)
    if not version or task["hash"] not in (version["hash"], version["disk"]):
        raise StaleTask("task changed")
    return {**version, "entry": entry}


def task_context(server, version, item_id, *, dismiss=False):
    """Capture the question before the map or the agent edits it."""
    entry = version["entry"]
    title, headers, fields, body, _, _ = tasks._parse_record(version["question"])
    item = tasks._build_item(item_id, title, headers, fields, body, tasks._collection_name(entry["collection"]))
    if dismiss and item["state"] != "awaiting-user":
        raise StaleTask("task changed")
    tasks.derive({item_id: item})
    item["content_hash"] = tasks._disk_hash(version["question"])

    def keep(suffix, payload):
        try:
            return send_screenshots.keep_question_file(server.store.dir, server.screenshot_lock, suffix, payload)
        except (OSError, send_screenshots.InvalidScreenshot):
            return None  # a missing attachment must not prevent an answer

    question = tasks.question_blocks(entry, item, keep)
    if question.pop("content_hash", item["content_hash"]) != version["hash"]:
        raise StaleTask("task changed")
    question.update(title=tasks._decision_text(title or item_id, 1000),
                    summary=tasks._card_text(item["summary"], 8000), next=tasks._card_text(item["next"], 2000),
                    nowReason=item["now_reason"], tier=item["tier"], priority=item["priority"])
    if item["due_date"]:
        question.update(due=item["due_date"], dueAt=item["due_at"], overdue=item["overdue"], entersNow=item["enters_now"])
    if item["stale"]:
        question.update(stale=True, recordDate=item["record_date"])
    if not dismiss:
        return question
    asked = {}
    clean_title = tasks._clean_text(tasks._redact_host_paths(item["title"] or item["id"]), 1000)
    if clean_title:
        asked["title"] = clean_title
    prose = []
    for raw_part in (item["now_reason"], item["summary"], item["next"]):
        part = tasks._clean_text(tasks._redact_host_paths(raw_part), 4000)
        if part and part not in prose:
            prose.append(part)
    if prose:
        asked["summary"] = threads._text("\n".join(prose), 13000)
    if item["choices"]:
        asked["options"] = {c["key"]: threads._text(c["label"], 200) for c in item["choices"][:4]}
        rec = next((c["key"] for c in item["choices"] if c.get("recommended")), "")
        if rec:
            asked["recommended"] = rec
    owner_name = tasks._clean_text(tasks._redact_host_paths(item["lane"] or entry.get("lane") or ""), 200) or None
    return owner_name, asked or None, question


def ack_items(data):
    items, undo = data.get("items"), data.get("undo", False)
    if not isinstance(items, list) or not 1 <= len(items) <= 500 or not isinstance(undo, bool):
        raise Invalid("ack request")
    changes = {}
    for item in items:
        if not isinstance(item, dict):
            raise Invalid("ack item")
        source, item_id, digest = (item.get(k) for k in ("source", "id", "hash"))
        if not all(isinstance(s, str) and s.strip() and "/" not in s for s in (source, item_id)):
            raise Invalid("ack item key")
        changes[source + "/" + item_id] = _id(digest, ACK_HASH, "ack hash")
    return changes, undo


class AckStore:
    def __init__(self, state_dir, memory_only):
        self.dir = state_dir
        self.path = None if memory_only else os.path.join(state_dir, "acks.json")
        self.lock = threading.Lock()
        self.memory = {}

    def snapshot(self, *, strict_version=False):
        if self.path is None:
            return self.memory
        try:
            fd = os.open(self.path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        except FileNotFoundError:
            return {}
        with os.fdopen(fd, encoding="utf-8") as handle:
            if not stat.S_ISREG(os.fstat(handle.fileno()).st_mode):
                raise OSError("not a regular acknowledgment store")
            try:
                doc = json.load(handle)
            except (ValueError, RecursionError) as error:
                raise OSError("invalid acknowledgment store") from error
        if (not isinstance(doc, dict) or doc.get("version") != 1 or not isinstance(doc.get("acks"), dict)
                or (strict_version and type(doc["version"]) is not int)):
            raise OSError("invalid acknowledgment store")
        return doc["acks"]

    def update(self, changes, undo, entries):
        """`entries` returns the registered and discovered collection entries, read only when needed."""
        with self.lock:
            acks = dict(self.snapshot())
            now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
            for key, digest in changes.items():
                if not undo:
                    acks[key] = {"hash": digest, "acked_at": now}
                elif ack_hash(acks, key) == digest:
                    del acks[key]
            if acks:
                sources = {key.partition("/")[0] for key in acks}
                entries = [e for e in entries() if e["id"] in sources and tasks._is_ack_entry(e)]
                blocks, _ = tasks.load_collections(entries, [])
                open_ids = {b["id"]: {it["id"] for it in b["items"]} for b in blocks
                            if b.get("role") == "acknowledgment" and not b.get("incomplete")}
                for key in list(acks):
                    source, _, item_id = key.partition("/")
                    if source in open_ids and item_id not in open_ids[source]:
                        del acks[key]
            if self.path is None:
                self.memory = acks
                return
            fd, tmp = tempfile.mkstemp(prefix=".acks-", dir=self.dir)
            try:
                with os.fdopen(fd, "w", encoding="utf-8") as handle:
                    json.dump({"version": 1, "acks": acks}, handle, separators=(",", ":"))
                os.replace(tmp, self.path)
            finally:
                try:
                    os.unlink(tmp)
                except FileNotFoundError:
                    pass


def ack_hash(acks, key):
    entry = acks.get(key)
    return entry.get("hash") if isinstance(entry, dict) else None


def filter_acks(data, acks):
    """Drop acknowledged items. Blocks may be shared with the collections cache: replace, never change them."""
    cols = data.get("collections", [])
    for i, block in enumerate(cols):
        if block.get("role") != "acknowledgment":
            continue
        items = [it for it in block["items"] if not it.get("content_hash") or
                 it["content_hash"] != ack_hash(acks, block["id"] + "/" + it["id"])]
        lanes = {}
        for it in items:
            if it["agent"]:
                slot = lanes.setdefault(it["agent"], {"lane": it["lane"], "open": 0, "attention": 0,
                                                       "now": 0, "later": 0, "coming": 0})
                slot["open"] += 1
                slot["attention"] += bool(it["attention"])
                if it.get("tier") in ("now", "later", "coming"):
                    slot[it["tier"]] += 1
        counts = {tier: sum(it.get("tier") == tier for it in items) for tier in ("now", "later", "coming")}
        cols[i] = {**block, "items": items, "open": len(items), "lanes": lanes, **counts,
                   "attention": sum(bool(it["attention"]) for it in items)}


MAX_REPLIES_BYTES = 256 * 1024
REPLY_FIELDS = ("kind", "choice", "summary")
REPLIED_AT = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z")


def reply_change(data):
    _fields(data, ("source", "id", "hash", "undo", "if_kind", "if_request", *REPLY_FIELDS), "reply request")
    source = _id(data.get("source"), tasks.SLUG, "reply source")
    item_id = _id(data.get("id"), tasks.SLUG, "reply item")
    digest = _id(data.get("hash"), ACK_HASH, "reply hash")
    undo = _bool(data.get("undo", False), "reply undo")
    if undo and any(field in data for field in REPLY_FIELDS):
        raise Invalid("reply undo")
    change = {"source": source, "id": item_id, "hash": digest, "undo": undo}
    if "if_kind" in data:
        if not undo or data["if_kind"] != "ask":
            raise Invalid("reply undo")
        change["if_kind"] = "ask"
    if "if_request" in data:
        if "if_kind" not in change or not repoprompt._send_uuid(data["if_request"]):
            raise Invalid("reply undo")
        change["if_request"] = data["if_request"]
    if not undo:
        kind = _choice(data.get("kind"), ("choice", "ask", "none", "reply"), "reply kind")
        choices = ("A", "B", "C", "D") if kind == "choice" else ("",)
        choice = _choice(data.get("choice", ""), choices, "reply choice")
        summary = data.get("summary")
        if not isinstance(summary, str) or not 1 <= len(summary) <= 160 or not summary.isprintable():
            raise Invalid("reply summary")
        summary = tasks._clean_text(tasks._redact_host_paths(summary), 160)
        if not summary:
            raise Invalid("reply summary")
        change.update(kind=kind, choice=choice, summary=summary)
    return change


def old_replies(state_dir):
    """The answers in replies.json, where versions before threads.json kept one for each card. Never written."""
    try:
        fd = os.open(os.path.join(state_dir, "replies.json"), os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return {}
    with os.fdopen(fd, "rb") as handle:
        if not stat.S_ISREG(os.fstat(handle.fileno()).st_mode):
            raise OSError("not a regular reply store")
        raw = handle.read(MAX_REPLIES_BYTES + 1)
    if len(raw) > MAX_REPLIES_BYTES:
        raise OSError("reply store too large")
    try:
        doc = json.loads(raw.decode("utf-8"))
        if (not isinstance(doc, dict) or type(doc.get("version")) is not int or doc["version"] != 1
                or not isinstance(doc.get("replies"), dict)):
            raise ValueError
        replies = {}
        for key, entry in doc["replies"].items():
            source, _, item_id = key.partition("/")
            _fields(entry, ("hash", "replied_at", *REPLY_FIELDS), "stored reply",
                    required=("hash", "replied_at", *REPLY_FIELDS))
            stamp = _id(entry["replied_at"], REPLIED_AT, "reply time")
            change = reply_change({"source": source, "id": item_id,
                                   **{field: entry[field] for field in ("hash", *REPLY_FIELDS)}})
            replies[key] = {"replied_at": stamp, **{field: change[field] for field in ("hash", *REPLY_FIELDS)}}
        return replies
    except (ValueError, RecursionError) as error:
        raise OSError("invalid reply store") from error


def open_items(entries, sources):
    """{collection id: ids of its open records} for those of `sources` that can be read."""
    blocks, _ = tasks.load_collections([entry for entry in entries if entry["id"] in sources], [])
    return {block["id"]: {item["id"] for item in block["items"]} for block in blocks if not block.get("incomplete")}


def graph_decisions(data, decisions):
    """Only visible cards and conversations, plus recent dismissals that have no conversation."""
    keys = {block["id"] + "/" + item["id"] for block in data.get("collections", ()) for item in block["items"]}
    keys.update(row["thread"] for row in data["threads"])
    keys.update(tid[5:] for tid in data["inbox"]["topics"] if tid.startswith("card:"))
    dismissed = [key for key, mark in decisions.items() if mark["kind"] == "dismissal" and key not in keys]
    keys.update(sorted(dismissed, key=lambda key: decisions[key]["replied_at"])[-threads.MAX_THREADS:])
    result = {}
    for key in sorted(keys & decisions.keys()):
        mark = decisions[key]
        if "question" in mark:
            result[key] = mark
        elif "asked" in mark:
            # Earlier pages supplied these fields themselves.
            asked = mark["asked"]
            safe = {k: tasks._redact_host_paths(asked[k]) for k in ("title", "summary", "details", "recommended") if k in asked}
            safe["options"] = {k: tasks._redact_host_paths(label) for k, label in asked.get("options", {}).items()}
            result[key] = {**mark, "asked": safe}
        else:
            result[key] = {**mark, "asked": {}}  # a summary-only reply imported from replies.json
    return result


def current_reply(item, mark, edit=None):
    """A writer who reinstates the original question has asked again, even if its old hash is identical."""
    if not mark or (mark.get("after") and not item.get("map_updated")):
        return None
    digest = item.get("content_hash")
    if edit and digest == edit["after"]:   # --check-collections reads the physical version
        digest = edit["hash"]
    return mark if mark["hash"] == digest else None


def user_turn(reply):
    return not reply or (reply["kind"] == "ask" and not reply.get("waiting"))


def attach_replies(data, replies, obfuscate=False):
    """Attach matching replies without modifying cached blocks or items."""
    if not replies or "collections" not in data:
        return
    cols = list(data["collections"])
    for index, block in enumerate(cols):
        if block.get("role") == "acknowledgment":
            continue
        items = list(block["items"])
        changed = False
        for offset, item in enumerate(items):
            reply = current_reply(item, replies.get(block["id"] + "/" + item["id"]))
            if reply:
                attached = {field: reply.get(field, "") for field in ("replied_at", *REPLY_FIELDS)}
                if reply.get("waiting"):
                    attached["waiting"] = True
                    if not obfuscate:
                        attached["request"] = reply["request"]
                if obfuscate:
                    attached["choice"] = ""
                    attached["summary"] = "Dismissed" if attached["kind"] == "dismissal" else "Replied"
                items[offset] = {**item, "reply": attached}
                changed = True
        if changed:
            cols[index] = {**block, "items": items}
    data["collections"] = cols


def app_command():
    """What starts this file in a shell."""
    return "%s -B %s" % (shlex.quote(sys.executable or "python3"), shlex.quote(os.path.join(HERE, "agents_map.py")))


def etag_matches(header, etag):
    """Whether an If-None-Match header names this entity tag (weak tags compare equal)."""
    for tag in (header or "").split(","):
        tag = tag.strip()
        if tag == "*" or (tag[2:] if tag.startswith("W/") else tag) == etag:
            return True
    return False


class Collecting:
    """Lets one request collect at a time. Requests that ask for the same while they wait share one answer.

    A request joins only work that has not started, so its answer is never older than the request itself:
    a page that has just changed something always gets an answer that includes the change."""

    def __init__(self):
        self.changed = threading.Condition()
        self.busy = False
        self.was_first = False   # whether the last work to start was `first`
        self.waiting = {}   # what is asked for -> its job, in the order they came; a job leaves when it starts

    def next(self):
        """The earliest job that is `first`, but after such a job the earliest that is not: neither kind waits
        behind a line of the other."""
        return min(self.waiting.values(), key=lambda job: job["first"] == self.was_first)

    def run(self, work, key=None, gone=lambda: False, first=False):
        """What `work()` returns or raises. Requests with the same `key` share it, so they must not change it;
        without a key it is shared with nobody. A request that is `gone()` when its turn comes raises
        ConnectionAbortedError, and work that nobody waits for any more never starts. `first`: ahead of the
        work that is not, for a request with a time limit or a lock (see next)."""
        key = object() if key is None else key
        with self.changed:
            job = self.waiting.setdefault(key, {"requests": 0, "result": None, "first": first})
            job["requests"] += 1
            while job["result"] is None and (self.busy or self.next() is not job):
                self.changed.wait()
            if job["result"] is None:
                if gone():
                    job["requests"] -= 1
                    if not job["requests"]:
                        del self.waiting[key]
                    self.changed.notify_all()
                    raise ConnectionAbortedError("the client is gone")
                del self.waiting[key]
                self.busy, self.was_first = True, job["first"]
        if job["result"] is None:
            try:
                result = work(), None
            except BaseException as error:
                result = None, error
            with self.changed:
                job["result"], self.busy = result, False
                self.changed.notify_all()
        value, error = job["result"]
        if error is not None:
            raise error
        return value


def page_mark(static):
    """Tells one version of the page's files from another by their sizes and times; empty when one can't be read."""
    try:
        files = [os.stat(path) for name, path in static.items() if name.endswith((".html", ".css", ".js"))]
    except OSError:
        return ""
    return "%x-%x" % (sum(f.st_size for f in files), sum(f.st_mtime_ns for f in files))


DEMO_PRESENCE_COUNTS = {"applied": 3, "requested": 0, "busy": 0, "none": 3, "unavailable": 0}


def presence_error(code):
    if not isinstance(code, str) or not re.fullmatch(r"[a-z_]{1,64}", code):
        code = "invalid_response"
    status, message = {
        "app_unavailable": (503, "minibrain Agent is not running"),
        "unsupported": (503, "Presence unavailable"),
        "connection_denied": (403, "Connection denied"),
        "invalid_request": (502, "Invalid presence request"),
    }.get(code, (502, "Could not update presence"))
    return status, {"ok": False, "error": code, "message": message}


class ComputerUseQueue:
    """Process-local choices. Only the worker can claim a choice for native dispatch."""

    def __init__(self):
        self.lock = threading.Lock()
        self.items = {}
        self.menus = {}
        self.workers = {}
        self.next_check = 0
        self.closed = False

    def graph(self):
        with self.lock:
            states = {}
            for item in self.items.values():
                data = item['data']
                if item['status'] in ('queued', 'sending'):
                    states[data['agent']] = item['status']
                elif item['status'] == 'applied' and not item.get('seen'):
                    states[data['agent']] = 'applied_on' if data['enabled'] else 'applied_off'
            return states

    def lookup(self, sid, *, cancel=None):
        with self.lock:
            item = self.items.get(sid)
            if not item:
                return None
            data = item['data']
            if cancel is not None:
                if any(cancel[k] != data[k] for k in ('request_id', 'target', 'enabled')):
                    return {'status': 'stale'}
                if item['status'] == 'queued':
                    item['status'] = 'cancelled'
                    item.pop('connection', None)
            return dict(status=item['status'], target=data['target'], request_id=data['request_id'], enabled=data['enabled'])

    def take_notice(self, sid, previous):
        with self.lock:
            item = self.items.get(sid)
            if item and item['data']['request_id'] == previous['request_id'] and not item.get('seen'):
                item['seen'] = True
                return item['status']

    def menu_revision(self, sid, previous, target, connection, turn, enabled):
        # Native v1 revisions change on streamed output. Keep a separate snapshot for
        # the busy menu. Only its revision goes to the page, never the connection.
        with self.lock:
            old = self.items.get(sid)
            if self.closed or (old and old['data']['request_id']) != (previous and previous['request_id']):
                return None
            if enabled is None:
                self.menus.pop(sid, None)
                return None
            snapshot = (target, connection, turn, enabled)
            menu = self.menus.get(sid)
            if not menu or menu[1] != snapshot:
                self.menus[sid] = (str(uuid.uuid4()), snapshot)
            return self.menus[sid][0]

    def add(self, sid, data, connection, turn):
        with self.lock:
            old = self.items.get(sid)
            snapshot = (data['target'], connection, turn, data['enabled'])
            if self.menus.get(sid) != (data['expected_revision'], snapshot):
                return {'status': 'stale'}
            if self.closed or (old and (old['status'] in ('queued', 'sending') or
                                        old['data']['request_id'] == data['request_id'])):
                return {'status': 'stale'}
            del self.menus[sid]
            self.items[sid] = dict(status='queued', data=data, connection=connection)
            return dict(status='queued', target=data['target'], request_id=data['request_id'], enabled=data['enabled'])

    def claim(self, sid, item):
        with self.lock:
            if self.closed or self.items.get(sid) is not item or item['status'] != 'queued':
                return False
            if time.monotonic() >= item['deadline']:
                return False
            if item['data']['enabled'] and any(other['status'] == 'sending' and other['data']['enabled']
                                                for other in self.items.values()):
                return False
            item['status'] = 'sending'
            return True

    def clear(self, *, closing=False):
        with self.lock:
            self.closed |= closing
            self.items.clear()
            self.menus.clear()

    def service(self, server, now):
        if now < self.next_check:
            return
        self.next_check = now + 2
        # A native On confirmation must not hold up an Off in a different session.
        self.workers = {sid: worker for sid, worker in self.workers.items() if worker.is_alive()}
        with self.lock:
            for sid, item in list(self.items.items()):
                if len(self.workers) >= 4:
                    break
                if sid in self.workers or item['status'] not in ('queued', 'sending'):
                    continue
                self.items[sid] = self.items.pop(sid)  # rotate through larger queues
                worker = threading.Thread(target=self.run, args=(server, sid, item), daemon=True)
                self.workers[sid] = worker
                worker.start()

    def run(self, server, sid, item):
        with self.lock:
            if self.items.get(sid) is not item or item['status'] not in ('queued', 'sending'):
                return
            check = item['status'] == 'sending'
        try:
            data = item['data'].copy()
            if check:
                del data['expected_revision']
            result = server.minibrain_controls('controls' if check else 'set_computer_use', data, queued=item)
            status = result['status']
        except Exception:
            status = 'uncertain'  # Never repeat a possible dispatch, even if the worker raised.
        with self.lock:
            if item['status'] == 'queued' and status == 'busy':
                return
            if item['status'] == 'sending' and status == 'pending':
                now = time.monotonic()
                if now < item.setdefault('receipt_deadline', now + 160):
                    return  # Future probes can only ask for this request's receipt.
                status = 'uncertain'
            if item['status'] in ('queued', 'sending'):
                item['status'] = 'applied' if status == 'controls' else status
                item.pop('connection', None)


class MapServer(ThreadingHTTPServer):
    daemon_threads = True
    read_only = False
    # A page load asks for all its files at once. The default backlog of 5 dropped one
    # request in about 25 loads, which left the page blank.
    request_queue_size = 128

    def __init__(self, port, collect, store, web_dir=WEB_DIR, collections_file=None, *,
                 demo_mode=False, direct_send=None, operator_presence=None):
        self.collect = collect
        self.collecting = Collecting()
        self.store = store
        self.send_token = secrets.token_hex(24)
        self.custom_send = direct_send is not None
        self.demo_mode = demo_mode or collect is demo.collect
        self.direct_send = None if self.demo_mode else (
            direct_send if self.custom_send else repoprompt.direct_send)
        self.operator_presence = operator_presence
        self._presence_lock = threading.Lock()
        self._presence_writing = threading.Lock()
        self._presence = None
        if self.demo_mode:
            self._presence = dict(state="here", announced=False, updated_at=time.time(), counts=DEMO_PRESENCE_COUNTS, app_epoch=None)
        self.screenshot_key = secrets.token_bytes(32)
        self.screenshot_locks = WeakValueDictionary()
        self.screenshot_locks_guard = threading.Lock()
        self.screenshot_sweep_at = 0
        self.chat_files = chat_files.ChatFileCache()
        self.chat_images = chat_files.ChatFileCache()  # never accepted by /api/open-file
        self.updates = updates.Checker(store.dir, self.demo_mode)
        self.acks = AckStore(store.dir, self.demo_mode)
        self.threads = threads.ThreadLog(store.dir, self.demo_mode, lambda sources: open_items(self.entries(), sources))
        self.replies = threads.Replies(self.threads)
        self.inbox = inbox_state.InboxStore(store.dir, self.demo_mode)
        self._inbox_meta_lock = threading.Lock()
        self._last_live_questions = {}
        self._last_open_obligations = set()
        self.reading = {app: Collecting() for app in ("t3", "minibrain", "repoprompt")}   # one conversation at a time from each
        self.bridges = None if self.demo_mode else bridge.BridgeStore(store.dir)
        self.follows = None
        self.minibrain_auth = None if self.demo_mode else minibrain_auth.MinibrainAuthStore(store.dir)
        self.computer_use = ComputerUseQueue()
        self.minibrain_confirmation = minibrain_auth.AgentConfirmation()
        self.minibrain_changing = threading.Lock()  # serialize confirmation, pasting a code and disconnecting
        self.question_secret = secrets.token_bytes(32)
        self.collections_file = collections_file if collections_file is not None else os.path.join(store.dir, "collections.json")
        self.sources = collect if isinstance(collect, Sources) and not self.demo_mode else None   # watched folders
        if self.sources:
            self.sources.sources_enabled = store.sources_enabled
        self.t3 = self.sources.t3 if self.sources else None
        # the only files ever served: names found in the page folder at start
        self.static = {name: os.path.join(web_dir, name) for name in os.listdir(web_dir) if STATIC_NAME_RE.match(name)}
        if "index.html" not in self.static:
            raise SystemExit("page files not found in " + web_dir)
        # an optional brand profile, read once: restart the app to apply a change
        self.brand = branding.load(store.dir)
        self.brand_status = self.brand.describe(*stock_names(web_dir))
        self.journeys = None
        if os.path.isfile(os.path.join(store.dir, "journeys.json")):
            try:
                import journeys
            except ImportError:
                pass  # optional module
            else:
                mount = getattr(journeys, "mount", None)
                if callable(mount):
                    self.journeys = mount(self)
        # Taken once: an update is complete when the server starts again, not while its files are still being copied.
        self.page_mark = page_mark(self.static)
        super().__init__(("127.0.0.1", port), Handler)  # loopback only
        if not self.demo_mode:   # only now: the port is ours, so no other server is sending
            try:
                self.follows = follows.Follows(self)
            except OSError:
                print("could not read follows", file=sys.stderr)
            try:
                self.threads.start(lambda: old_replies(store.dir))
            except OSError as error:
                print("record of answers not ready: %r" % error, file=sys.stderr)

    def screenshot_lock(self, name):
        with self.screenshot_locks_guard:
            return self.screenshot_locks.setdefault(name, threading.Lock())

    def service_actions(self):
        # serve_forever calls this even when idle.
        self.updates.tick()
        now = time.monotonic()
        if now >= self.screenshot_sweep_at:
            self.screenshot_sweep_at = now + 60
            try:
                send_screenshots.expire(self.store.dir, self.screenshot_lock)
            except OSError:
                pass  # never log screenshot filesystem paths
        if self.t3 is not None:
            self.t3.maintain(self.server_address[1])
        self.computer_use.service(self, now)
        if self.follows and self.follows.pending:
            self.follows.service(now)

    def server_close(self):
        self.computer_use.clear(closing=True)
        self.minibrain_confirmation.cancel(closing=True)
        if self.follows:
            self.follows.closed = True
            if self.t3 is not None:
                self.t3.on_shell = None
            if self.sources:
                self.sources.on_agent_live = None
        super().server_close()

    def minibrain_live(self):
        if self.sources and self.source_enabled(repoprompt.MINIBRAIN_AGENT):
            return repoprompt._load_live_state(self.sources.minibrain_agent_support, repoprompt.MINIBRAIN_AGENT,
                                               [self.sources.app_support])

    def minibrain_follow_state(self, agent_id):
        """An explicit Stop appears as cancelled in minibrain Agent's live state."""
        live = self.minibrain_live()
        if live:
            entry = live["sessions"].get(repoprompt.strip_product_prefix(agent_id, repoprompt.MINIBRAIN_AGENT).upper())
            if not entry:
                return "missing"
            state, pending, _ = repoprompt._live_run_state(entry)
            return "waitingForQuestion" if pending else state
        return None

    def source_enabled(self, product):
        return self.store.sources_enabled()[product.host]

    def read_chat(self, agent_id, limit, before, env_id=None):
        return (self.sources.read_messages(agent_id, limit, before, env_id) if self.sources else
                {"ok": False, "error": "unavailable"})

    def safe_file_roots(self):
        """Allowed safe roots for resolving clickable chat files."""
        if self.demo_mode:
            return []
        roots = self.sources.safe_roots() if self.sources else []
        if not self.sources and self.collections_file:
            for entry in tasks.read_registry(self.collections_file)[0]:
                col = entry.get("collection")
                if isinstance(col, str) and col:
                    roots.append(col)
                    if os.path.basename(col).endswith((".tasks", ".roadmap")):
                        roots.append(os.path.dirname(col))
        return roots

    def read_thread(self, agent_id, env_id, thread):
        """What belongs to one thread of an agent's conversation: see threads.py."""
        if not self.sources:
            return {"ok": False, "error": "unavailable"}
        return self.replies.thread(agent_id, env_id, thread, lambda since: self.sources.read_messages(agent_id, None, None, env_id, since=since))

    def _talk_fn(self, at_work=frozenset()):
        def talk(agent, env):
            if t3code.is_session_id(agent):
                return self.t3.outline(agent, env) if self.t3 else ((), False)
            return repoprompt.outline(agent, lambda: self.sources.read_messages(agent, None, None, since=0) if self.sources
                                      else {"ok": False}), agent in at_work
        return talk

    def task_edits(self):
        try:
            return {} if self.demo_mode else self.threads.edits()
        except OSError:   # the graph also reports the unreadable record
            return {}

    def watched_card_keys(self, inbox_topics=None):
        """All '<col>/<id>' card keys watched by inbox.json or threads.json."""
        keys = set()
        for tid, topic in (inbox_topics or {}).items():
            ck = topic.get("card_key") or inbox_state.infer_card_key(tid)
            if ck and "/" in ck:
                keys.add(ck)
        try:
            for entries in self.threads.sent().values():
                for entry in entries:
                    if "source" in entry and entry.get("item"):
                        keys.add(entry["source"] + "/" + entry["item"])
        except OSError:
            pass
        return keys

    def _inbox_sessions(self, inbox_topics):
        """(extra_sessions, watched_t3) extracted from inbox topics so open sessions with followed or settled
        topics continue watching for new replies even when Chat is closed."""
        extra, watched_t3 = set(), []
        t3_env_now = self.t3_env()
        for topic in (inbox_topics or {}).values():
            target = topic.get("target") if isinstance(topic.get("target"), dict) else {}
            agent = (target.get("asking_thread_id") or target.get("agent")
                     or target.get("session_id") or topic.get("agent") or "")
            env = target.get("asking_env") or target.get("env") or target.get("env_id")
            if not agent:
                continue
            if t3code.is_session_id(agent) and not env:
                env = t3_env_now
            extra.add((agent, env if t3code.is_session_id(agent) else None))
            if t3code.is_session_id(agent) and env:
                since = int(inbox_state.cursor_epoch(topic.get("settled_cursor") or topic.get("updated_at")) or 0)
                watched_t3.append((env, agent, since, topic.get("disposition") == "following"))
        return extra, watched_t3

    def sync_inbox(self, data, all_rows, inbox_doc, inbox_ok):
        """Run safe legacy standalone-chat migration and auto-wake checks against current graph facts."""
        open_obligations = set()
        for block in data.get("collections", ()):
            if block.get("role") == "acknowledgment":
                continue
            for item in block.get("items", ()):
                if item.get("state") == "awaiting-user" and user_turn(item.get("reply")):
                    open_obligations.add(block["id"] + "/" + item["id"])
        live_questions = {}
        for agent in data.get("agents", ()):
            for q in agent.get("t3_questions") or ():
                ref = q.get("ref")
                if isinstance(ref, str) and ref:
                    live_questions[ref] = {
                        "agent": agent["id"],
                        "asking_thread_id": q.get("asking_thread_id"),
                        "asking_env": q.get("asking_env"),
                    }
            if (agent.get("host") == repoprompt.MINIBRAIN_AGENT.host and self.minibrain_agent_connected()
                    and not agent.get("stale") and not agent.get("closed")):
                pkind = agent.get("pending_kind")
                if pkind not in ("question", "approval"):
                    state = agent.get("state")
                    pkind = "approval" if state == "waitingForApproval" else ("question" if state == "waitingForQuestion" else None)
                if pkind:
                    pid = agent.get("pending_interaction_id")
                    ref = f"{agent['id']}:{pid}" if pid else f"{agent['id']}:{pkind}"
                    live_questions[ref] = {"agent": agent["id"]}
        with self._inbox_meta_lock:
            self._last_open_obligations = open_obligations
            self._last_live_questions = live_questions

        if not inbox_ok:
            return inbox_doc, inbox_ok

        # Safe legacy migration: standalone chats with legacy `closed` in threads.json and no newer reply/delivery issue.
        candidates = []
        titles_cache = None
        for row in all_rows:
            closed_at = row.get("_legacy_closed_at")
            if closed_at is None or "/" in row["thread"]:
                continue
            tid = row["topic_id"]
            if tid in inbox_doc["topics"]:
                continue
            if row.get("delivery") in threads.UNRESOLVED_DELIVERIES:
                continue
            closed_ts = int(closed_at) if type(closed_at) is int else row["asked"]
            reply_at = row.get("reply_at")
            if reply_at is not None and reply_at > max(closed_ts, row["asked"]):
                continue
            if titles_cache is None:
                try:
                    titles_cache = {(t["agent"], t.get("env"), t["thread"]): t["title"]
                                    for t in self.replies.titles(all_rows=True)}
                except OSError:
                    titles_cache = {}
            title = titles_cache.get((row["agent"], row.get("env"), row["thread"]), "")
            candidates.append({
                "topic_id": tid,
                "settled_at": inbox_state.iso_utc(closed_ts),
                "settled_cursor": str(max(closed_ts, row["asked"], reply_at or 0)),
                "title": tasks._clean_text(_chat_text(title), 200) if title else "",
                "agent": row["agent"],
                "project": "",
                "target": {"agent": row["agent"], **({"env": row["env"]} if row.get("env") else {})},
            })
        if candidates:
            try:
                if self.inbox.migrate_legacy_chats(candidates):
                    inbox_doc, inbox_ok = self.inbox.snapshot_safe()
            except OSError:
                pass

        if not inbox_ok:
            return inbox_doc, inbox_ok

        # Auto-wake settled topics on delivery issue, new open awaiting-user obligation, or newer attributable reply.
        rows_by_topic = {}
        for row in all_rows:
            rows_by_topic.setdefault(row["topic_id"], []).append(row)
        wakes = {}
        for tid, topic in inbox_doc["topics"].items():
            if topic.get("disposition") != "settled":
                continue
            trows = rows_by_topic.get(tid, ())
            if any(r.get("delivery") in threads.UNRESOLVED_DELIVERIES for r in trows):
                wakes[tid] = "delivery"
                continue
            ck = topic.get("card_key") or inbox_state.infer_card_key(tid)
            if ck and ck in open_obligations:
                wakes[tid] = "obligation"
                continue
            if tid.startswith("question:") and tid[len("question:"):] in live_questions:
                wakes[tid] = "obligation"
                continue
            reply_times = [r["reply_at"] for r in trows if r.get("reply_at") is not None]
            if reply_times:
                latest_reply = max(reply_times)
                cursor = topic.get("settled_cursor") or topic.get("settled_at")
                if cursor is None or inbox_state.compare_cursors(str(latest_reply), cursor) > 0:
                    wakes[tid] = "reply"
        if wakes:
            try:
                if self.inbox.apply_wakes(wakes):
                    inbox_doc, inbox_ok = self.inbox.snapshot_safe()
            except OSError:
                pass
        return inbox_doc, inbox_ok

    def graph_threads(self, data, *, inbox_topics=None, return_all=False, update_cards=True):
        """The threads he wrote in, for the graph, by what was last seen of the agents' conversations."""
        at_work = {a["id"] for a in data.get("agents", ()) if a.get("state") in repoprompt.ACTIVE and not a.get("stale")}
        extra_sessions, watched_t3 = self._inbox_sessions(inbox_topics or {})
        talk = self._talk_fn(at_work)
        all_rows = self.replies.graph_all(data.get("collections", ()), talk,
                                          agents={a["id"]: a for a in data.get("agents", ())},
                                          extra_sessions=extra_sessions, update_cards=update_cards)
        if return_all:
            return all_rows, watched_t3
        rows = self.replies.filter_graph_rows(all_rows, inbox=inbox_topics)
        if self.t3:
            self.t3.want_replies(all_rows, watched=watched_t3)
        return rows

    def rpce_can_send(self):
        return self.direct_send is not None and self.source_enabled(repoprompt.REPOPROMPT_CE) and (
            self.custom_send or repoprompt.find_direct_send_cli() is not None)

    def minibrain_agent_can_send(self):
        return (self.direct_send is not None and self.source_enabled(repoprompt.MINIBRAIN_AGENT)
                and (self.sources is None or self.sources.has_minibrain_agent())
                and (self.custom_send or repoprompt.find_direct_send_cli(repoprompt.MINIBRAIN_AGENT) is not None))

    def presence_supported(self):
        if self.read_only:
            return False
        if self.demo_mode or self.operator_presence is not None:
            return True
        cli = repoprompt.find_direct_send_cli(repoprompt.MINIBRAIN_AGENT)
        return bool(cli and repoprompt.supports_operator_presence(cli))

    def _presence_epoch(self):
        if self.demo_mode:
            return None
        product = repoprompt.MINIBRAIN_AGENT
        base = self.sources.minibrain_agent_support if self.sources else product.app_support
        others = [self.sources.app_support] if self.sources and self.sources.app_support else []
        started, live = repoprompt._live_state_snapshot(base, product, others)
        epoch = (live or {}).get("app_epoch")
        return (started, epoch) if started is not None or epoch else None

    def presence_status(self):
        supported = self.presence_supported()
        with self._presence_lock:
            if self._presence and not self.demo_mode:
                epoch = self._presence_epoch()
                if epoch != self._presence["app_epoch"] or (epoch is None and self.operator_presence is None):
                    self._presence = None
            current = self._presence or dict(state=None, announced=False, updated_at=None, counts=None)
            return dict(supported=supported, state=current["state"], announced=current["announced"],
                        updated_at=current["updated_at"], counts=current["counts"])

    def change_presence(self, action, *, updated_at=None):
        # Serialize writes across tabs without making graph reads wait on the CLI.
        with self._presence_writing:
            if not self.presence_supported():
                return presence_error("unsupported")
            # Announce only the state the user chose in Map. A newer choice in
            # another tab or an Agent restart invalidates the button they saw.
            if action == "announce":
                current = self.presence_status()
                if not current["state"] or updated_at != current["updated_at"]:
                    return 409, {"ok": False, "error": "presence_changed", "message": "Presence changed. Nothing announced.",
                                 "operator_presence": current}
                if current["state"] == "away":
                    action = "announce_away"
            epoch = self._presence_epoch()
            result = {"counts": DEMO_PRESENCE_COUNTS}
            if not self.demo_mode:
                try:
                    response = (self.operator_presence or repoprompt.set_operator_presence)(action)
                except (OSError, subprocess.SubprocessError, ValueError):
                    return presence_error("app_unavailable")
                if not isinstance(response, dict) or response.get("status") != "ok":
                    return presence_error(response.get("error") if isinstance(response, dict) else None)
                results = response.get("results")
                if not isinstance(results, list) or not results or not isinstance(results[0], dict):
                    return presence_error("invalid_response")
                result = results[0]
            state = result.get("state", "away" if "away" in action else "here")
            counts = result.get("counts", {})
            if state not in ("here", "away") or not isinstance(counts, dict):
                return presence_error("invalid_response")
            counts = {k: counts[k] for k in DEMO_PRESENCE_COUNTS if type(counts.get(k)) is int and counts[k] >= 0}
            if epoch is None and not self.demo_mode and self.operator_presence is None:
                # A successful write can beat the five-second cache of an absent process.
                repoprompt._refresh_app_process(repoprompt.MINIBRAIN_AGENT)
                epoch = self._presence_epoch()
            current = dict(state=state, announced=action.startswith("announce"), updated_at=time.time(), counts=counts)
            with self._presence_lock:
                self._presence = dict(current, app_epoch=epoch)
            return 200, {"ok": True, "operator_presence": dict(current, supported=True)}

    def minibrain_agent_status(self):
        """One view for Settings and the bar. `connected` still means a saved sign-in for sends."""
        if self.demo_mode or self.minibrain_auth is None:
            return {"connected": False, "token_id": None, "connected_at": None, "state": "disconnected", "pending": False}
        # A confirmation clears pending only after saving. Read it first so a tab that
        # catches the old record during a save knows to keep polling.
        pending = self.minibrain_confirmation.pending
        saved = self.minibrain_auth.load_status()
        product = repoprompt.MINIBRAIN_AGENT
        base = self.sources.minibrain_agent_support if self.sources else None
        others = [self.sources.app_support] if self.sources and self.sources.app_support else []
        started, live = repoprompt._live_state_snapshot(base, product, others, load=saved["connected"])
        if started is None:
            state = "not_running" if repoprompt.find_direct_send_cli(product) else "not_installed"
        elif not saved["connected"]:
            state = "disconnected"
        elif live is None:
            state = "unchecked"
        else:
            state = "connected"
            # An older build has no ID. Even on a new build the file can predate the reply.
            if "connection_token_id" in live and live["connection_token_id"] != saved["token_id"]:
                updated = minibrain_auth.connection_time(live["updated_at"])
                if updated and updated > minibrain_auth.connection_time(saved["connected_at"]):
                    state = "needs_reconnect"
                    saved["reconnect_reason"] = "ended" if live["connection_token_id"] is None else "replaced"
        return {**saved, "state": state, "pending": pending}

    def minibrain_agent_token(self):
        if self.demo_mode or self.minibrain_auth is None:
            return None
        return self.minibrain_auth.token()

    def minibrain_agent_connected(self):
        return bool(self.minibrain_agent_can_send() and self.minibrain_agent_token())

    def minibrain_question_revision(self, agent_id, interaction):
        body = json.dumps([
            agent_id.lower(), interaction["id"].lower(), interaction["kind"],
            interaction["text"], interaction["free_text"], interaction["multiple"],
            interaction["options"],
        ], ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        return hmac.digest(self.question_secret, body, "sha256").hex()

    def t3_source_enabled(self):
        return self.store.sources_enabled().get(t3code.HOST, True)

    def t3_can_send(self):
        return self.t3 is not None and self.t3_source_enabled() and self.t3.can_send()

    def can_send(self):
        return self.rpce_can_send() or self.minibrain_agent_can_send() or self.t3_can_send()

    def t3_env(self):
        return self.t3.env_id() if self.t3 is not None else None

    def host_can_send(self, host):
        return {repoprompt.REPOPROMPT_CE.host: self.rpce_can_send, repoprompt.MINIBRAIN_AGENT.host: self.minibrain_agent_can_send,
                t3code.HOST: self.t3_can_send}[host]()

    def is_t3_send(self, payload):
        """Whether a send request is for a T3 Code thread, or asks about a send made to one."""
        if self.t3 is None:
            return False
        if payload["op"] == "receipt":
            return self.t3.owns_epoch(payload.get("app_epoch"))
        target = payload.get("target")
        return isinstance(target, dict) and t3code.is_session_id(target.get("session_id"))

    def bridge_address(self, target, *, notice=False):
        """Re-resolve the exact recipient just before a bridge message or automatic notice."""
        found = self.deliver_message("resolve", {"target": {"session_id": target["id"], "workspace_id": target["ws"]}})
        address = found.get("target")
        if not address:
            return None, bridge.host_code(found)
        if target["host"] == t3code.HOST:
            if address["session_id"] != target["id"]:
                return None, "target_changed"
            if address["persistent_binding_generation"] != target["env_id"]:
                return None, "env_mismatch"
            if not notice and found.get("stopped") is not False:
                return None, "thread_stopped"   # notices check for an explicit Stop again at submit
        elif (address["session_id"].lower(), address["workspace_id"].lower()) != (target["id"].lower(), target["ws"].lower()):
            return None, "target_changed"
        return address, None

    def page_message(self, text, *, t3=False, tagged=False, lines=()):
        """Build the same wire text for size checks and delivery. Only the page's own tags carry metadata."""
        if not isinstance(text, str):
            return text
        name = self.store.sender_name()
        if tagged:
            text = threads.add_attribute(text, "from", name)
            text = threads.add_tag_files(text, lines)
        elif lines:
            text += ("\n" if text else "") + "\n".join(lines)
        return t3code.label_user_message(text, tagged=tagged, name=name) if t3 else text

    def page_submit(self, payload, tagged):
        return self.page_message(payload.get("text"), t3=self.is_t3_send(payload), tagged=tagged)

    def deliver_message(self, op, data, *, from_page=False, tagged=False):
        payload = {**data, "version": 1, "op": op}
        if from_page and op == "submit":
            payload["text"] = self.page_submit(payload, tagged)
        if self.is_t3_send(payload):
            try:
                t3code.check_direct_send(payload)
            except ValueError:
                raise Invalid("send payload") from None
            try:
                response = self.t3.direct_send(payload)
            except Exception as error:   # its text could hold a reply
                print("T3 Code direct send failed: %s" % type(error).__name__, file=sys.stderr)
                response = t3code.direct_send_error(payload)
            result = t3code.sanitize_direct_send(payload, response)
            if from_page and op == "submit" and result.get("accepted"):
                target = payload["target"]
                self.t3.remember_user(target["persistent_binding_generation"], t3code.strip_agent_prefix(target["session_id"]),
                                      response.get("message_id"), payload["text"])
            return result
        try:
            product = repoprompt.send_product(payload)
            payload = repoprompt.strip_send(payload, product)
            repoprompt.encode_direct_send(payload)
            if from_page and product == repoprompt.MINIBRAIN_AGENT:
                tok = self.minibrain_agent_token()
                if tok:
                    payload = {**payload, "bearer_token": tok}
                    repoprompt.encode_direct_send(payload)
        except ValueError:
            raise Invalid("send payload") from None
        try:
            response = self.direct_send(payload, **({"product": product} if product.id_prefix else {}))
        except Exception:
            print("%s direct send failed" % product.name, file=sys.stderr)
            response = repoprompt.direct_send_error(payload)
        return repoprompt.prefix_send(repoprompt.sanitize_direct_send(payload, response), product)

    def entries(self):
        """Registered and discovered collection entries, for work that needs no agents."""
        try:
            brains = [(brain, False) for brain in self.sources.brains()] if self.sources else []
        except Exception:
            brains = []
        return all_entries(tasks.read_registry(self.collections_file)[0], brains)

    def minibrain_controls(self, op, data, *, queued=None):
        """Resolve a session, pin its controls revision and verify changes against a fresh read."""
        product = repoprompt.MINIBRAIN_AGENT
        options = op == 'computer_options'
        enqueue = op == 'queue_computer_use'
        cancel = op == 'cancel_computer_use'
        if options or enqueue or cancel:
            if 'model_id' in data or 'controls_version' in data or (options and 'request_id' in data):
                raise Invalid('computer use')
            op = 'set_computer_use' if enqueue else 'controls'
        write = op in repoprompt.CONTROL_VALUES
        check = not write and "request_id" in data
        if cancel and not check:
            raise Invalid('request id')
        change = op if write else ("set_model" if "model_id" in data else "set_computer_use")
        fields = {"agent"}
        v2 = "controls_version" in data
        if v2:
            # Computer Use mutations and their receipt checks always use the v1 snapshot.
            if (write or check) and change == "set_computer_use":
                raise Invalid("Computer Use requires v1 controls")
            if type(data["controls_version"]) is not int or data["controls_version"] != 2:
                raise Invalid("controls version")
            fields.add("controls_version")
            if change == "set_model" and "turn_id" in data:
                change = "set_next_model"
                fields.add("turn_id")
        read_op = "controls_v2" if v2 else "controls"
        value_key = repoprompt.CONTROL_VALUES[change]
        if write or check:
            fields.update(("target", value_key, "request_id"))
        if write:
            fields.add("expected_revision")
        _fields(data, fields, "controls", required=fields)
        agent = data["agent"]
        sid = repoprompt.strip_product_prefix(agent, product)
        if not repoprompt.is_minibrain_agent_id(agent) or not repoprompt._send_uuid(sid):
            raise Invalid("agent")
        if write or check:
            supplied = repoprompt.strip_send(data, product)["target"]
            if (repoprompt.send_product(data) != product or not repoprompt._control_target(supplied)
                    or supplied["session_id"].lower() != sid.lower()
                    or not repoprompt._control_change(data, change, receipt=check)):
                raise Invalid("controls")

        sid = sid.upper()
        if cancel:
            return self.computer_use.lookup(sid, cancel=data) or {'status': 'stale'}
        previous = None
        if options or (write and change == 'set_computer_use' and queued is None):
            previous = self.computer_use.lookup(sid)
            if previous and previous['status'] in ('queued', 'sending'):
                return previous if options else {'status': 'busy'}

        def before_dispatch(status):
            # A failed lookup says nothing about an earlier write. A new
            # change that failed before dispatch can never have a receipt.
            if check:
                status = "pending" if status in ("busy", "pending") else "uncertain"
            elif write and status in ("error", "pending", "uncertain"):
                status = "not_sent"
            return {"status": status}

        token = self.minibrain_agent_token()
        if not token or not self.minibrain_agent_can_send():
            return before_dispatch("unsupported")
        token_id = self.minibrain_auth.load_status()["token_id"]

        connection = (token_id, token)
        if queued and (queued.get('connection') != connection or self.read_only):
            return before_dispatch('denied')
        provider = None
        idle = running = False
        turn = None

        def blocked(target=None, *, dispatch=False):
            nonlocal provider, idle, running, turn
            live = self.minibrain_live()
            if not live:
                return {"status": "unsupported"}
            if "connection_token_id" in live and (not token_id or live["connection_token_id"] != token_id):
                return {"status": "denied"}
            entry = live["sessions"].get(sid.upper())
            provider = entry and entry.get("agent_kind")
            if (not provider or repoprompt._safe_live_id(provider) != provider or provider.lower() in ("unknown", "t3code", "t3")
                    or ((options or write) and change == "set_computer_use" and provider != "codexExec")):
                return {"status": "unsupported"}
            if target:
                raw = repoprompt.strip_send({"target": target}, product)["target"]
                if (raw["session_id"].lower() != sid.lower()
                        or raw["app_epoch"].upper() != repoprompt.upper(live.get("app_epoch"))
                        or any(raw[k].upper() != repoprompt.upper(entry.get(k)) for k in ("workspace_id", "tab_id"))):
                    return {"status": "stale"}
            state = entry.get("run_state")
            idle = state in ("idle", "completed", "cancelled")
            turn = entry.get('active_turn_id')
            running = (v2 or options or enqueue) and state in ("running", "working")
            if queued and queued['status'] == 'queued':
                # Allow a short settling interval after the first idle observation. Never
                # arm unexpectedly on a later visit to a previously ineligible tab.
                now = time.monotonic()
                if idle:
                    queued.setdefault('deadline', now + 15)
                if now >= queued.get('deadline', float('inf')):
                    return {'status': 'unsupported'}
            if queued and not idle and state not in ('running', 'working') and not str(state).startswith('waitingFor'):
                return {'status': 'stale'}
            if (not (idle or running or (v2 and state == "failed"))
                    or entry.get("has_pending_interaction", False) is not False):
                return {"status": "busy"}
            if dispatch and v2:
                if change == "set_next_model":
                    active = entry.get("active_turn_id")
                    if not running or (active is not None and repoprompt.upper(active) != data["turn_id"].upper()):
                        return {"status": "stale"}
                elif not idle:
                    return {"status": "busy"}

        def access_changed():
            return (self.read_only or not self.source_enabled(product)
                    or self.minibrain_agent_token() != token)

        def send(operation, **args):
            if access_changed():
                return {"status": "uncertain" if operation == "receipt" else "denied"}
            # Native confirmation can stay open for 120 seconds.
            confirm = operation in ("set_model", "set_next_model") or (operation == "set_computer_use" and args["enabled"])
            result = self.deliver_minibrain_op(operation, dict(args, bearer_token=token), timeout=160 if confirm else None,
                                               controls=True, receipt_op=change if operation == "receipt" else None)
            if (v2 or options or enqueue) and result["status"] == "controls" and (access_changed() or blocked(result["target"])):
                return {"status": "stale"}
            if result["status"] == "controls":
                capabilities = result["controls"]
                if provider != "codexExec" or not idle:
                    capabilities["can_set_computer_use"] = False
                if result.get("controls_version") == 2:
                    blocked_provider = capabilities["computer_use_enabled"] and provider != "codexExec"
                    if not idle or blocked_provider:
                        capabilities["can_set_model"] = False
                    if not running or blocked_provider:
                        capabilities["can_set_next_model"] = False
            return result

        if refusal := blocked(data['target'] if queued else None):
            return before_dispatch(refusal["status"])
        resolved = send("resolve", target={"session_id": agent})
        if resolved["status"] != "resolved":
            return before_dispatch(resolved["status"])
        target = resolved["target"]
        if (write or check) and data["target"] != target:
            return before_dispatch("stale")
        if refusal := blocked(target):
            return before_dispatch(refusal["status"])

        def receipt():
            return send("receipt", request_id=data["request_id"], app_epoch=target["app_epoch"])

        if check:
            result = receipt()
        else:
            original_provider = provider
            current = send(read_op, target=target)
            if current["status"] == "legacy":
                # Discovery only. A write must use the protocol of the original snapshot.
                if write:
                    return {"status": "not_sent"}
                if refusal := blocked(target):
                    return refusal
                return send("controls", target=target) if idle else {"status": "busy"}
            if current["status"] != "controls":
                return before_dispatch(current["status"])
            if ((options or write) and change == "set_computer_use"
                    and not current["controls"]["model_id"].startswith("codexExec:")):
                return before_dispatch("stale")
            if options:
                revision = self.computer_use.menu_revision(
                    sid, previous, target, connection, turn,
                    not current['controls']['computer_use_enabled'] if running else None)
                if revision:
                    current['queue_revision'] = revision
                if previous and previous['target'] == target:
                    current['previous'] = self.computer_use.take_notice(sid, previous)
            if not write:
                return current
            controls = current["controls"]
            if enqueue:
                if not running or controls['computer_use_enabled'] == data['enabled']:
                    return {'status': 'stale'}
                return self.computer_use.add(sid, data, connection, turn)
            # For queued choices, Agent atomically checks the fresh idle revision below.
            if not queued and controls["revision"] != data["expected_revision"]:
                return {"status": "stale"}
            if queued and controls['computer_use_enabled'] == data['enabled']:
                return current
            if change == "set_next_model":
                if controls.get("turn_id") != data["turn_id"]:
                    return {"status": "stale"}
                if not controls["can_set_next_model"] or data["model_id"] not in controls["next_model_ids"]:
                    return {"status": "denied"}
            elif change == "set_model":
                if not controls.get("can_set_model") or data["model_id"] not in controls["model_ids"]:
                    return {"status": "denied"}
            elif not controls["can_set_computer_use"]:
                return {"status": "busy" if queued else "denied"}
            if refusal := blocked(target, dispatch=True):
                return refusal
            if provider != original_provider:
                return {"status": "stale"}
            if queued:
                if not self.minibrain_agent_can_send() or access_changed():
                    return {'status': 'not_sent'}
                if not self.computer_use.claim(sid, queued):
                    return {'status': 'busy'}
            args = {value_key: data[value_key]}
            if change == "set_next_model":
                args["turn_id"] = data["turn_id"]
            result = send(change, target=target, request_id=data["request_id"],
                          expected_revision=controls["revision"], **args)
            if result["status"] == "uncertain":
                if v2 and blocked(target):
                    return result
                result = receipt()
        if result["status"] != "accepted":
            return result
        if result["target"] != target or blocked(target):
            return {"status": "uncertain"}
        after = send(read_op, target=target)
        if after["status"] != "controls":
            return {"status": "uncertain"}
        if change == "set_next_model":
            snapshot = after["controls"]
            if snapshot.get("turn_id") != data["turn_id"]:
                return dict(after, outcome="turn_changed")
            # Selecting the active model clears the pending choice.
            selected = snapshot.get("next_model_id", snapshot["model_id"])
            if selected != data["model_id"] or (write and snapshot["model_id"] != controls["model_id"]):
                return dict(after, outcome="mismatch")
            return after
        # Agent accepted the request but the operator may have changed this
        # setting again. A verified different value ends the original attempt.
        actual = after["controls"].get("model_id" if change == "set_model" else "computer_use_enabled")
        if actual is None:
            return {"status": "uncertain"}
        return after if actual == data[value_key] else {"status": "mismatch"}

    def deliver_minibrain_op(self, op, data, *, timeout=None, controls=False, receipt_op=None):
        """Send one Minibrain Agent op, never logging tokens or payloads."""
        product = repoprompt.MINIBRAIN_AGENT
        version = 2 if op in repoprompt.V2_OPS else 1
        payload = repoprompt.strip_send({**data, "version": version, "op": op}, product)
        try:
            repoprompt.encode_direct_send(payload)
        except ValueError:
            raise Invalid("send payload") from None
        kwargs = {"product": product}
        if not self.custom_send:
            if timeout is not None:
                kwargs["timeout"] = timeout
            if controls:
                kwargs["controls"] = True
        try:
            response = self.direct_send(payload, **kwargs)
        except Exception:
            if not controls:
                print("%s direct send failed" % product.name, file=sys.stderr)
            response = repoprompt.direct_send_error(payload)
        result = (repoprompt.sanitize_controls(payload, response, receipt_op=receipt_op) if controls else
                  repoprompt.sanitize_direct_send(payload, response))
        return repoprompt.prefix_send(result, product)


class Handler(BaseHTTPRequestHandler):
    server_version = "agents-map/" + SERVER_VERSION
    protocol_version = "HTTP/1.1"  # the browser reuses a few connections instead of opening one per file
    timeout = 30  # browsers open spare connections and leave them idle; do not keep a thread for each

    def log_message(self, format, *args):  # quiet: only problems are printed
        pass

    def reply(self, code, body=b"", content_type="application/json; charset=utf-8", headers=()):
        self.send_response(code)
        for name, value in {**dict(RESPONSE_HEADERS), **dict(headers)}.items():
            self.send_header(name, value)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        if code >= 400:  # the request's body may be unread: do not reuse the connection
            self.close_connection = True
            self.send_header("Connection", "close")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def reply_json(self, code, data):
        self.reply(code, json.dumps(data, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8"))

    def refused(self, api, mutating):
        """HTTP status for a request this server must not answer, or 0. Only this page,
        on this machine, may use the server: checks the address asked for (DNS rebinding)
        and where the request comes from (other pages)."""
        port = self.server.server_address[1]
        hosts = ("127.0.0.1:%d" % port, "localhost:%d" % port)
        if self.headers.get("Host") not in hosts:
            return 403
        origin = self.headers.get("Origin")
        if origin is not None and origin not in tuple("http://" + host for host in hosts):
            return 403
        if api and self.headers.get("Sec-Fetch-Site") not in (None, "same-origin", "none"):
            return 403
        if mutating:
            if origin is None:
                return 403
            if (self.headers.get("Content-Type") or "").split(";")[0].strip().lower() != "application/json":
                return 415
        return 0

    def body(self, *, strict=False, screenshot_submit=False, max_attachments=1):
        try:
            length = int(self.headers.get("Content-Length") or "")
        except ValueError:
            raise Invalid("length")
        if length < 0:
            raise Invalid("length")
        if length > MAX_BODY + (max_attachments * send_screenshots.BASE64_LIMIT if screenshot_submit else 0):
            self.close_connection = True  # unread bytes must not become a new request
            if screenshot_submit:
                raise send_screenshots.InvalidScreenshot('Send request too large (attachments up to 8 MiB each).')
            raise OverflowError()
        def unique_fields(pairs):
            result = dict(pairs)
            if len(result) != len(pairs):
                raise ValueError("duplicate fields")
            return result

        try:
            data = json.loads(self.rfile.read(length).decode("utf-8"),
                              object_pairs_hook=unique_fields if strict else None)
        except (ValueError, RecursionError):
            raise Invalid("json")
        if not isinstance(data, dict):
            raise Invalid("body")
        return data

    def route(self):
        url = urllib.parse.urlsplit(self.path)
        path, method = url.path, "GET" if self.command == "HEAD" else self.command
        api = path.startswith("/api/") or path.startswith(branding.ICON_ROUTE)
        bridge_op = path[len("/api/bridge/"):] if method == "POST" and path.startswith("/api/bridge/") else None
        bridge_op = bridge_op if bridge_op in BRIDGE_OPS else None
        # An agent's command is no page and names no Origin; one that is named must still be this server's.
        status = self.refused(api, method != "GET" and not bridge_op)
        if path in MINIBRAIN_CONTROL_OPS:
            if status or method != "POST" or not self.page_token() or self.server.read_only or self.server.demo_mode:
                return self.reply_json(status or 403, {"status": "denied"})
            try:
                if url.query:
                    raise Invalid("controls query")
                result = self.server.minibrain_controls(MINIBRAIN_CONTROL_OPS[path], self.body(strict=True))
            except ValueError:
                return self.reply_json(400, {"status": "error"})
            except OverflowError:
                return self.reply_json(413, {"status": "error"})
            except OSError:
                return self.reply_json(500, {"status": "error"})
            return self.reply_json(200, result)
        if status:
            if method == "POST" and path in (
                "/api/send", "/api/send/promote", "/api/stop", "/api/launch", "/api/journeys/send",
                "/api/open-file", "/api/minibrain-agent/connect", "/api/minibrain-agent/connect/cancel", "/api/minibrain-agent/disconnect",
                "/api/questions/answer", "/api/updates", "/api/operator-presence",
            ):
                self.close_connection = True  # the guarded body was not read
            return self.reply_json(status, {"error": "refused"})
        store = self.server.store
        try:
            if self.server.journeys and self.server.journeys.handles(path):
                return self.server.journeys.route(self, method, url)
            if bridge_op:
                return self.bridge_message(bridge_op)
            if method == "POST" and path == "/api/operator-presence":
                if not self.page_token() or self.server.read_only:
                    self.close_connection = True
                    return self.reply_json(403, {"ok": False, "error": "refused", "message": "Connection denied"})
                data = self.body(strict=True)
                # Older pages combined changing state and announcing via a saved checkbox.
                quiet = data.keys() == {"action"} and data["action"] in ("here", "away")
                announce = (data.keys() == {"action", "updated_at"} and data["action"] == "announce"
                            and type(data["updated_at"]) in (int, float))
                if not (quiet or announce):
                    return self.reply_json(400, {"ok": False, "error": "invalid_request", "message": "Invalid presence action"})
                return self.reply_json(*self.server.change_presence(data["action"], updated_at=data.get("updated_at")))
            if method == "POST" and path == "/api/updates":
                if not self.page_token():
                    self.close_connection = True
                    return self.reply_json(403, {"error": "refused"})
                data = self.body(strict=True)
                _fields(data, ("enabled",), "updates")
                if "enabled" in data:
                    self.server.updates.enable(_bool(data["enabled"], "enabled"))
                    if data["enabled"]:
                        self.server.updates.check()
                else:
                    self.server.updates.check(manual=True)
                return self.reply_json(200, self.server.updates.status())
            if path == "/api/bridges" and method in ("GET", "POST"):
                return self.bridges(method)
            if path.startswith("/api/minibrain-agent/"):
                return self.minibrain_agent_route(method, path)
            if (method, path) in (("GET", "/api/questions"), ("POST", "/api/questions/answer")):
                return self.minibrain_questions(method, path, url.query)
            if path.startswith("/api/inbox/"):
                return self.inbox_route(method, path, url.query)
            if method == "POST" and path == "/api/stop":
                return self.stop_agent()
            if method == "POST" and path == "/api/send/promote":
                return self.promote_send()
            send_ops = {"/api/send/resolve": "resolve", "/api/send": "submit", "/api/send/receipt": "receipt"}
            if method == "POST" and path in send_ops:
                return self.send_message(send_ops[path])
            if method == "POST" and path == "/api/launch":
                return self.launch_session()
            if method == "POST" and path == "/api/open-file":
                return self.open_chat_file()
            if method == "POST" and path.startswith("/api/folders/"):
                return self.folders_change(path[len("/api/folders/"):])
            if path == "/t3" or path.startswith("/api/t3/"):
                return self.t3_route(method, path, url.query)
            if method == "POST" and path == "/api/routes/repair":
                return self.repair_route()
            if method == "POST" and path == "/api/task-dismiss":
                return self.task_dismiss()
            if method == "POST" and path == "/api/replies":
                change = reply_change(self.body(strict=True))
                try:
                    self.save_reply(change)
                except OSError as error:
                    print("reply write failed: %r" % error, file=sys.stderr)
                    return self.reply_json(500, {"error": "could not save replies"})
                return self.reply_json(200, {"ok": True})
            data = None if method == "GET" else self.body()  # always read: the connection is reused
            if method == "GET" and path == "/":
                if self.server.journeys:
                    return self.server.journeys.shell(self)
                return self.static_file("index.html", inject_send_token=True)
            if method == "GET" and (path in ("/roadmap", "/roadmap/") or path.startswith("/roadmap/")):
                return self.static_file("roadmap.html")
            if method == "GET" and path.startswith(branding.ICON_ROUTE):
                return self.brand_icon(path[len(branding.ICON_ROUTE):])
            if method == "GET" and path.startswith("/static/"):
                return self.static_file(path[len("/static/"):])
            if method == "GET" and path == "/api/brand":
                return self.reply_json(200, self.server.brand_status)
            if method == "GET" and path == "/api/page":   # an open page loads itself again when this is no longer its own
                return self.reply_json(200, {"page": self.server.page_mark})
            if method == "GET" and path.startswith("/api/task-image/"):
                return self.task_image(path[len("/api/task-image/"):], url.query)
            if method == "GET" and path.startswith("/api/task-preview/"):
                return self.task_preview(path[len("/api/task-preview/"):])
            if method == "GET" and path == "/api/graph":
                qs = urllib.parse.parse_qs(url.query)
                return self.graph(qs.get("recent") == ["1"], qs.get("obfuscate") == ["1"])
            if method == "GET" and path.startswith("/api/chat-image/"):
                return self.chat_image(path[len("/api/chat-image/"):], url.query)
            if method == "GET" and path == "/api/chat":
                return self.chat(url.query)
            if (method, path) in (("GET", "/api/chats"), ("POST", "/api/chats/close")):
                return self.chats(data)
            if method == "GET" and path == "/api/folders" and self.server.sources:
                if not self.page_token(require_origin=False):
                    return self.reply_json(403, {"error": "refused"})
                return self.reply_json(200, self.server.sources.watched())
            if method == "GET" and path == "/api/roadmaps":
                return self.roadmaps_list()
            if method == "GET" and path.startswith("/api/roadmap/"):
                return self.roadmap_one(urllib.parse.unquote(path[len("/api/roadmap/"):]))
            if method == "GET" and path == "/api/arrangement":
                return self.reply_json(200, store.current())
            if method == "PUT" and path == "/api/arrangement":
                saved = store.put(data)
                if data.get('op') == 'settings' and data['patch'].get('sources', {}).get('minibrain-agent') is False:
                    self.server.computer_use.clear()
                return self.reply_json(200, saved)
            if method == "POST" and path == "/api/ack":
                changes, undo = ack_items(data)
                try:
                    self.server.acks.update(changes, undo, self.server.entries)
                except OSError as error:
                    print("acknowledgment write failed: %r" % error, file=sys.stderr)
                    return self.reply_json(500, {"error": "could not save acknowledgments"})
                return self.reply_json(200, {"ok": True, "count": len(changes)})
            if method == "POST" and path in ("/api/undo", "/api/redo"):
                return self.reply_json(200, store.step(data.get("base_rev"), -1 if path == "/api/undo" else 1))
            if method == "GET" and path == "/api/saves":
                return self.reply_json(200, store.saves())
            if method == "POST" and path == "/api/saves":
                _fields(data, ('name', 'save', 'workspace'), 'named save')
                return self.reply_json(200, store.add_save(data.get("name"), data.get("save"), data.get("workspace")))
            if path.startswith("/api/saves/"):
                save_id = path[len("/api/saves/"):]
                if method == "GET":
                    return self.reply_json(200, store.get_save(save_id))
                if method == "DELETE":
                    store.delete_save(save_id)
                    return self.reply_json(200, {})
            return self.reply_json(404, {"error": "not found"})
        except StaleTask:
            return self.reply_json(409, {"error": "task changed", "code": "task_stale"})
        except Conflict:
            return self.reply_json(409, store.current())
        except Invalid as error:
            return self.reply_json(400, {"error": "invalid: %s" % error})
        except send_screenshots.InvalidScreenshot as error:
            return self.reply_json(400, {"error": str(error)})
        except OverflowError:
            return self.reply_json(413, {"error": "too large"})
        except KeyError:
            return self.reply_json(404, {"error": "not found"})
        except ConnectionError:
            self.close_connection = True
            return None  # the browser went away before or during the reply
        except OSError as error:  # the text holds a path: terminal only
            print("disk error: %r" % error, file=sys.stderr)
            return self.reply_json(500, {"error": "could not read or write the layout files"})

    def client_gone(self):
        """Whether the client has closed the connection, as a page does that gives up on a request."""
        try:
            return bool(select.select([self.connection], [], [], 0)[0]) and not self.connection.recv(1, socket.MSG_PEEK)
        except ValueError:   # more open files than select can watch
            return False
        except OSError:
            return True

    def page_token(self, require_origin=True):
        """Whether the request carries this page's token: for actions beyond the layout files."""
        tokens = self.headers.get_all("X-Agents-Map-Token", [])
        origins = self.headers.get_all("Origin", [])
        return ((origins == ["http://" + self.headers["Host"]] or (not require_origin and not origins))
                and len(tokens) == 1
                and hmac.compare_digest(tokens[0].encode("latin-1"), self.server.send_token.encode("ascii")))

    def chat(self, query):
        """One page of an agent's conversation, for the page that opened it. Errors are fixed codes."""
        if not self.page_token(require_origin=False):
            return self.reply_json(403, {"error": "refused"})
        if self.server.demo_mode:
            return self.reply_json(403, {"ok": False, "error": "demo"})
        try:
            fields = urllib.parse.parse_qs(query, keep_blank_values=True, max_num_fields=5)
        except ValueError:
            raise Invalid("chat request")
        if (fields.keys() - {"agent", "env", *(("thread",) if "thread" in fields else ("limit", "before"))}
                or any(len(values) != 1 for values in fields.values())):
            raise Invalid("chat request")
        agent, env_id = self.chat_agent({key: values[0] for key, values in fields.items()})
        limit = int(_id(fields.get("limit", ["24"])[0], CHAT_NUMBER, "limit"))
        before = _id(fields["before"][0], CHAT_NUMBER, "before") if "before" in fields else None
        thread = _id(fields["thread"][0], CHAT_THREAD, "thread") if "thread" in fields else None
        if not 1 <= limit <= MAX_CHAT_PAGE:
            raise Invalid("limit")
        app = "t3" if env_id else "minibrain" if repoprompt.is_minibrain_agent_id(agent) else "repoprompt"
        try:
            result = self.server.reading[app].run(
                lambda: self.server.read_thread(agent, env_id, thread) if thread else self.server.read_chat(agent, limit, before, env_id),
                (agent, env_id, thread, limit, before), self.client_gone)
        except ConnectionError:
            raise
        except Exception as error:   # its text could hold a message or a path
            print("chat read failed: %s" % type(error).__name__, file=sys.stderr)
            result = {"ok": False, "error": "unavailable"}
        if not result["ok"]:
            return self.reply_json(403 if result["error"] == "source_off" else 200, result)
        if not thread:
            seen_reqs = [
                m["request"] for m in result["messages"]
                if isinstance(m, dict) and m.get("role") == "user" and not m.get("other")
                and not threads.other_text(m.get("text", "")) and m.get("request")
            ]
            if seen_reqs:
                try:
                    self.server.threads.settle_seen(seen_reqs, agent, env_id)
                except OSError:
                    pass
        progress = result.get("progress")
        if (isinstance(progress, dict) and repoprompt.is_minibrain_agent_id(agent)
                and self.server.minibrain_agent_connected()
                and repoprompt._send_uuid(progress.get("active_turn_id") or progress.get("turn_id"))):
            progress = {**progress, "can_stop": True}
        resolver = chat_files.Resolver(self.server.chat_files, self.server.safe_file_roots(),
                                       deny_roots=(self.server.store.dir,))
        images = _ChatImages(self.server, agent, env_id)
        return self.reply_json(200, {**result,
                                     "messages": [_chat_message(message, resolver, images=images,
                                                                parsed=bool(thread) or message.get("tag_parsed") is True)
                                                  for message in result["messages"]],
                                     "progress": _chat_progress(progress)})

    def chat_image(self, image_id, query):
        if not self.page_token(require_origin=False):
            return self.reply_json(403, {"error": "refused"})
        if self.server.demo_mode:
            return self.reply_json(403, {"ok": False, "error": "demo"})
        path = self.server.chat_images.get(image_id) if not query else None
        image = path and send_screenshots.sent_image(self.server.store.dir, path)
        if not image:
            return self.reply_json(404, {"error": "unavailable"})
        mime, raw = image
        return self.reply_json(200, {"mime": mime, "data": base64.b64encode(raw).decode("ascii")})

    def open_chat_file(self):
        """Open or reveal a previously resolved chat file by ephemeral id."""
        if not self.page_token():
            self.close_connection = True
            return self.reply_json(403, {"error": "refused"})
        if self.server.demo_mode:
            self.close_connection = True
            return self.reply_json(403, {"error": "demo"})
        data = self.body(strict=True)
        _fields(data, ("file_id", "obfuscate"), "open file request", required=("file_id",))
        if "obfuscate" in data:
            if _bool(data["obfuscate"], "obfuscate"):
                return self.reply_json(403, {"error": "obfuscated"})
        file_id = _id(data["file_id"], chat_files.FILE_ID_RE, "file_id")
        real_path = self.server.chat_files.get(file_id)
        if not real_path:
            return self.reply_json(404, {"error": "not found"})
        verified = chat_files.resolve_allowed(real_path, self.server.safe_file_roots(),
                                              deny_roots=(self.server.store.dir,))
        if verified is None or verified != real_path:
            self.server.chat_files.evict(file_id)
            return self.reply_json(404, {"error": "not found"})
        action = chat_files.action_for(verified)
        try:
            chat_files.open_file(verified, action)
        except ValueError as error:
            return self.reply_json(400, {"error": str(error)})
        return self.reply_json(200, {"ok": True, "action": action})

    @staticmethod
    def chat_agent(fields):
        """(agent, its T3 Code environment or None) of a request about one conversation."""
        agent, env_id = _id(fields.get("agent"), ID_RE, "agent"), fields.get("env")
        if t3code.is_session_id(agent) != bool(env_id):   # a thread id counts within its environment only
            raise Invalid("env")
        return agent, env_id

    def _inbox_read_context(self):
        """Gather (data, all_rows, inbox_doc, inbox_ok, watched_status) and run auto-wake for /api/chats and /api/inbox/topics."""
        inbox_doc, inbox_ok = self.server.inbox.snapshot_safe()
        watched_keys = self.server.watched_card_keys(inbox_doc["topics"])
        watched_status = {}
        data, update_cards = {"agents": [], "windows": [], "collections": []}, True
        try:
            data = graph_document(self.server.collect, False,
                                  known=self.server.store.known_windows(),
                                  collections_file=self.server.collections_file,
                                  include_journey=False,
                                  stale_routes=False,
                                  closed_ids=self.server.replies.chat_ids(),
                                  watched_keys=watched_keys,
                                  watched_status_out=watched_status, edits=self.server.task_edits())
        except Exception:
            update_cards = False
            entries = self.server.entries()
            if entries:
                blocks, _ = tasks.load_collections(entries, [], closed_ids=self.server.replies.chat_ids(),
                                                   watched_keys=watched_keys, watched_status_out=watched_status, edits=self.server.task_edits())
                data["collections"] = blocks
            else:
                for ck in watched_keys:
                    watched_status[ck] = "unconfirmed"
        try:
            filter_acks(data, self.server.acks.snapshot())
        except OSError:
            pass
        all_rows = []
        try:
            all_rows, _ = self.server.graph_threads(data, inbox_topics=inbox_doc["topics"],
                                                    return_all=True, update_cards=update_cards)
            attach_replies(data, self.server.threads.marks())
        except OSError:
            all_rows = []
        inbox_doc, inbox_ok = self.server.sync_inbox(data, all_rows, inbox_doc, inbox_ok)
        if self.server.t3 and self.server.t3_source_enabled() and all_rows:
            _, watched_t3 = self.server._inbox_sessions(inbox_doc["topics"])
            want_rows = [{**r, "disposition": inbox_doc["topics"].get(r["topic_id"], {}).get("disposition", "following")}
                         for r in all_rows]
            self.server.t3.want_replies(want_rows, watched=watched_t3)
        return data, all_rows, inbox_doc, inbox_ok, watched_status

    def chats(self, closing):
        """The titles of his conversations (enriched with inbox disposition & source_status), or the close of a chat."""
        if not self.page_token(require_origin=closing is not None):
            return self.reply_json(403, {"error": "refused"})
        if self.server.demo_mode:
            return self.reply_json(403, {"ok": False, "error": "demo"})
        if closing is None:
            data, all_rows, inbox_doc, _, watched_status = self._inbox_read_context()
            topics = inbox_doc["topics"]
            raw_chats = self.server.replies.titles(inbox=topics, graph_rows=all_rows)
            out = []
            for chat in raw_chats:
                thread = chat["thread"]
                topic_id = inbox_state.canonical_topic_id(thread)
                card_key = thread if "/" in thread else None
                meta = topics.get(topic_id)
                target = (meta.get("target") if meta else None) or {}
                asking_tid = target.get("asking_thread_id")
                asking_env = target.get("asking_env")
                entry = {
                    **chat,
                    "title": tasks._clean_text(_chat_text(chat["title"]), 200),
                    "topic_id": topic_id,
                    "disposition": meta["disposition"] if meta else "following",
                    "settled_at": meta["settled_at"] if meta else None,
                    "settled_cursor": meta["settled_cursor"] if meta else None,
                    "seen_cursor": meta["seen_cursor"] if meta else None,
                    "woke_reason": meta["woke_reason"] if meta else None,
                    "source_status": watched_status.get(card_key) if card_key else None,
                }
                if asking_tid:
                    entry["asking_thread_id"] = asking_tid
                if asking_env:
                    entry["asking_env"] = asking_env
                out.append(entry)
            return self.reply_json(200, {"chats": out})
        _fields(closing, ("agent", "env", "thread"), "chat request", required=("agent", "thread"))
        agent, env_id = self.chat_agent(closing)
        thread = _id(closing["thread"], tasks.SLUG, "thread")
        self.server.threads.close_chat(agent, env_id, thread)
        try:
            self.server.inbox.settle(
                "chat:" + thread,
                "legacy-close:" + uuid.uuid4().hex[:12],
                meta={"agent": agent, "kind": "chat",
                      "target": {"agent": agent, **({"env": env_id} if env_id else {})}},
                safety_check=lambda tid, existing, ck: self.server.replies.topic_safety_facts(
                    tid, self.server._talk_fn(), agent=agent, env=env_id),
            )
        except (OSError, ValueError):
            pass
        return self.reply_json(200, {"ok": True})

    # ---- shared inbox disposition, seen cursor, follow & paged discovery

    def inbox_route(self, method, path, query):
        if path == "/api/inbox/topics":
            if method != "GET":
                self.close_connection = True
                return self.reply_json(404, {"error": "not found"})
            if not self.page_token(require_origin=False):
                return self.reply_json(403, {"error": "refused"})
            return self.inbox_topics(query)
        ops = {
            "/api/inbox/settle": self.inbox_settle,
            "/api/inbox/restore": self.inbox_restore,
            "/api/inbox/seen": self.inbox_seen,
            "/api/inbox/follow": self.inbox_follow,
        }
        handler = ops.get(path) if method == "POST" else None
        if handler is None:
            if method != "GET":
                self.close_connection = True
            return self.reply_json(404, {"error": "not found"})
        if not self.page_token(require_origin=True):
            self.close_connection = True
            return self.reply_json(403, {"error": "refused"})
        return handler()

    def _inbox_safety_check(self, meta):
        """Build a deadlock-free safety_check callback executed under InboxStore's lock."""
        def check(topic_id, existing, card_key):
            def talk(agent, env):
                if t3code.is_session_id(agent):
                    return self.server.t3.outline(agent, env) if self.server.t3 else ((), False)
                if self.server.sources:
                    found = self.server.sources.read_messages(agent, None, None, since=0)
                    if found.get("ok"):
                        return threads.outline(found["turns"]), False
                return repoprompt.outline(agent, lambda: {"ok": False}), False
            existing_target = (existing.get("target") if existing else None) or {}
            req_target = meta.get("target") if isinstance(meta.get("target"), dict) else {}
            hint_agent = (req_target.get("agent") or req_target.get("session_id")
                          or meta.get("agent") or existing_target.get("agent")
                          or (existing.get("agent") if existing else None) or None)
            hint_env = (req_target.get("env") or req_target.get("env_id")
                        or existing_target.get("env") or existing_target.get("env_id") or None)
            try:
                tfacts = self.server.replies.topic_safety_facts(
                    topic_id, talk, card_key=card_key,
                    agent=hint_agent if topic_id.startswith("chat:") else None,
                    env=hint_env if topic_id.startswith("chat:") else None,
                )
            except OSError:
                return {"unreadable": "threads_unreadable"}

            open_obligation = False
            source_status = None
            if card_key and "/" in card_key:
                raw_entries = None
                try:
                    raw_entries, _ = tasks.read_registry_result(self.server.collections_file)
                except Exception:
                    raw_entries = None
                if raw_entries is None:
                    source_status = "unconfirmed"
                else:
                    try:
                        brains = [(brain, False) for brain in self.server.sources.brains()] if self.server.sources else []
                    except Exception:
                        brains = []
                    entries = all_entries(raw_entries, brains)
                    if entries:
                        ws = {}
                        blocks, _ = tasks.load_collections(entries, [], watched_keys=(card_key,), watched_status_out=ws,
                                                           edits=self.server.task_edits())
                        source_status = ws.get(card_key)
                        try:
                            marks = self.server.threads.marks()
                        except OSError:
                            return {"unreadable": "threads_unreadable"}
                        col_id, _, item_id = card_key.partition("/")
                        for block in blocks:
                            if block["id"] != col_id or block.get("role") == "acknowledgment":
                                continue
                            for it in block["items"]:
                                if it["id"] == item_id:
                                    if it.get("state") == "awaiting-user":
                                        open_obligation = user_turn(current_reply(it, marks.get(card_key)))
                                    if not tfacts["fallback_meta"].get("title") and it.get("title"):
                                        tfacts["fallback_meta"]["title"] = it["title"]
                                    if block.get("title"):
                                        tfacts["fallback_meta"].setdefault("project", block["title"])
                                    break
                    else:
                        source_status = "removed"
                        if self.server.demo_mode:
                            with self.server._inbox_meta_lock:
                                open_obligation = card_key in self.server._last_open_obligations
            elif topic_id.startswith("question:"):
                qref = topic_id[len("question:"):]
                if self.server.t3 and self.server.t3.live_question_info(qref):
                    open_obligation = True
                else:
                    with self.server._inbox_meta_lock:
                        if qref in self.server._last_live_questions:
                            open_obligation = True

            return {
                **tfacts,
                "open_obligation": open_obligation,
                "source_status": source_status,
            }
        return check

    def inbox_settle(self):
        data = self.body(strict=True)
        allowed = ("topic_id", "expected_cursor", "expected_revision", "op_id",
                   "title", "agent", "project", "kind", "card_key", "target")
        _fields(data, allowed, "inbox settle request", required=("topic_id", "op_id"))
        meta = {k: data[k] for k in ("title", "agent", "project", "kind", "card_key", "target") if k in data}
        try:
            status, result = self.server.inbox.settle(
                data["topic_id"],
                data["op_id"],
                expected_cursor=data.get("expected_cursor"),
                expected_revision=data.get("expected_revision"),
                meta=meta,
                safety_check=self._inbox_safety_check(meta),
            )
        except ValueError as error:
            raise Invalid(str(error)) from None
        except OSError as error:
            print("inbox settle failed: %r" % error, file=sys.stderr)
            return self.reply_json(500, {"ok": False, "error": "could not save inbox state"})
        return self.reply_json(status, result)

    def inbox_restore(self):
        data = self.body(strict=True)
        _fields(data, ("topic_id", "op_id", "undo_op_id"), "inbox restore request", required=("topic_id", "op_id"))
        try:
            status, result = self.server.inbox.restore(
                data["topic_id"],
                data["op_id"],
                undo_op_id=data.get("undo_op_id"),
            )
        except ValueError as error:
            raise Invalid(str(error)) from None
        except OSError as error:
            print("inbox restore failed: %r" % error, file=sys.stderr)
            return self.reply_json(500, {"ok": False, "error": "could not save inbox state"})
        return self.reply_json(status, result)

    def inbox_seen(self):
        data = self.body(strict=True)
        _fields(data, ("topic_id", "seen_cursor"), "inbox seen request", required=("topic_id", "seen_cursor"))
        try:
            result = self.server.inbox.seen(data["topic_id"], data["seen_cursor"])
        except ValueError as error:
            raise Invalid(str(error)) from None
        except OSError as error:
            print("inbox seen failed: %r" % error, file=sys.stderr)
            return self.reply_json(500, {"ok": False, "error": "could not save inbox state"})
        return self.reply_json(200, result)

    def inbox_follow(self):
        data = self.body(strict=True)
        allowed = ("topic_id", "title", "agent", "project", "kind", "card_key", "target")
        _fields(data, allowed, "inbox follow request", required=("topic_id",))
        meta = {k: data[k] for k in ("title", "agent", "project", "kind", "card_key", "target") if k in data}
        try:
            result = self.server.inbox.follow(data["topic_id"], meta=meta)
        except ValueError as error:
            raise Invalid(str(error)) from None
        except OSError as error:
            print("inbox follow failed: %r" % error, file=sys.stderr)
            return self.reply_json(500, {"ok": False, "error": "could not save inbox state"})
        return self.reply_json(200, result)

    def inbox_topics(self, query):
        try:
            params = urllib.parse.parse_qs(query, keep_blank_values=True, max_num_fields=20)
        except ValueError:
            raise Invalid("query") from None
        disposition = (params.get("disposition") or ["all"])[0]
        if disposition not in ("all", "following", "settled"):
            raise Invalid("disposition")
        q = (params.get("q") or [""])[0].strip()
        if len(q) > 200:
            raise Invalid("q")
        cursor_raw = (params.get("cursor") or ["0"])[0].strip() or "0"
        if not cursor_raw.isdigit():
            raise Invalid("cursor")
        offset = int(cursor_raw)
        limit_raw = (params.get("limit") or ["50"])[0].strip() or "50"
        if not limit_raw.isdigit():
            raise Invalid("limit")
        limit = int(limit_raw)
        if limit <= 0:
            raise Invalid("limit")
        limit = min(limit, 200)
        if (params.get("obfuscate") or [""])[0] == "1":
            return self.reply_json(200, {"items": [], "next_cursor": None, "total": 0})

        data, all_rows, inbox_doc, _, watched_status = self._inbox_read_context()
        topics = inbox_doc["topics"]
        agent_names = {a["id"]: (a.get("name") or "") for a in data.get("agents", ()) if a.get("id")}
        windows_by_id = {w["id"]: (w.get("name") or "") for w in data.get("windows", ()) if w.get("id")}
        agent_projects = {a["id"]: windows_by_id.get(a.get("ws"), "") for a in data.get("agents", ()) if a.get("id")}
        col_titles = {b["id"]: (b.get("title") or "") for b in data.get("collections", ()) if b.get("id")}
        live_questions = {}
        for agent in data.get("agents", ()):
            for qobj in agent.get("t3_questions") or ():
                if isinstance(qobj.get("ref"), str):
                    live_questions[qobj["ref"]] = qobj

        combined = {}
        for tid, item in topics.items():
            ck = item.get("card_key") or inbox_state.infer_card_key(tid)
            target = item.get("target") or {}
            project = item.get("project") or (col_titles.get(ck.partition("/")[0], "") if ck else "") or agent_projects.get(item.get("agent", ""), "")
            entry = {
                **item,
                "project": project,
                "source_status": watched_status.get(ck) if ck else None,
            }
            if tid.startswith("card:") and ck:
                entry["thread"] = ck
            elif tid.startswith("chat:"):
                entry["thread"] = tid[5:]
            env = target.get("env") or target.get("env_id")
            if env:
                entry["env"] = env
            asking_tid = target.get("asking_thread_id")
            asking_env = target.get("asking_env")
            if tid.startswith("question:"):
                live_q = live_questions.get(tid[len("question:"):])
                if live_q:
                    asking_tid = asking_tid or live_q.get("asking_thread_id")
                    asking_env = asking_env or live_q.get("asking_env")
            if asking_tid:
                entry["asking_thread_id"] = asking_tid
            if asking_env:
                entry["asking_env"] = asking_env
            sort_ts = max(
                inbox_state.cursor_epoch(item.get("updated_at")) or 0.0,
                inbox_state.cursor_epoch(item.get("settled_at")) or 0.0,
            )
            combined[tid] = [sort_ts, entry]

        try:
            all_titles = self.server.replies.titles(all_rows=True, graph_rows=all_rows)
        except OSError:
            all_titles = []
        for trow in all_titles:
            tid = trow["topic_id"]
            thread = trow["thread"]
            ck = thread if "/" in thread else None
            clean_title = tasks._clean_text(_chat_text(trow["title"]), 200)
            sort_ts = float(max(trow.get("asked") or 0, trow.get("replied") or 0))
            if tid in combined:
                cur_ts, entry = combined[tid]
                if not entry.get("title") and clean_title:
                    entry["title"] = clean_title
                if not entry.get("agent") and trow.get("agent"):
                    entry["agent"] = trow["agent"]
                if not entry.get("project"):
                    entry["project"] = (col_titles.get(ck.partition("/")[0], "") if ck else "") or agent_projects.get(trow["agent"], "")
                if trow.get("env") and "env" not in entry:
                    entry["env"] = trow["env"]
                entry.setdefault("thread", thread)
                if trow.get("asked"):
                    entry["asked"] = trow["asked"]
                if trow.get("replied") is not None:
                    entry["replied"] = trow["replied"]
                combined[tid][0] = max(cur_ts, sort_ts)
            else:
                legacy_closed = trow.get("legacy_closed_at")
                disp = "following"
                settled_at, settled_cursor = None, None
                if (legacy_closed is not None and "/" not in thread
                        and trow.get("delivery") not in threads.UNRESOLVED_DELIVERIES):
                    closed_ts = int(legacy_closed) if type(legacy_closed) is int else (trow.get("asked") or 0)
                    if not (trow.get("replied") and trow["replied"] > max(closed_ts, trow.get("asked") or 0)):
                        disp = "settled"
                        settled_at = inbox_state.iso_utc(closed_ts)
                        settled_cursor = str(max(closed_ts, trow.get("asked") or 0))
                project = (col_titles.get(ck.partition("/")[0], "") if ck else "") or agent_projects.get(trow["agent"], "")
                entry = {
                    "topic_id": tid,
                    "disposition": disp,
                    "settled_at": settled_at,
                    "settled_cursor": settled_cursor,
                    "seen_cursor": None,
                    "woke_reason": None,
                    "updated_at": inbox_state.iso_utc(int(sort_ts)) if sort_ts > 0 else inbox_state.iso_utc(time.time()),
                    "title": clean_title,
                    "agent": trow["agent"],
                    "project": project,
                    "kind": "fyi" if trow.get("fyi") else ("task" if ck else "chat"),
                    "card_key": ck,
                    "target": {"agent": trow["agent"], **({"env": trow["env"]} if trow.get("env") else {})},
                    "last_op_id": None,
                    "source_status": watched_status.get(ck) if ck else None,
                    "thread": thread,
                    **({"env": trow["env"]} if trow.get("env") else {}),
                    **({"asked": trow["asked"]} if trow.get("asked") else {}),
                    **({"replied": trow["replied"]} if trow.get("replied") is not None else {}),
                }
                combined[tid] = [sort_ts, entry]

        needle = q.casefold()
        tokens = needle.split() if needle else []
        matched = []
        for sort_ts, entry in combined.values():
            if disposition != "all" and entry["disposition"] != disposition:
                continue
            if needle:
                fields = (
                    entry.get("title") or "",
                    entry.get("agent") or "",
                    agent_names.get(entry.get("agent") or "", ""),
                    entry.get("project") or "",
                    entry.get("topic_id") or "",
                    entry.get("card_key") or "",
                )
                direct_hit = any(needle in f.casefold() for f in fields)
                if not direct_hit:
                    # Multi-word search across human-readable fields (avoid matching short digits inside opaque agent UUIDs).
                    human = " ".join((
                        entry.get("title") or "",
                        agent_names.get(entry.get("agent") or "", ""),
                        entry.get("project") or "",
                        entry.get("topic_id") or "",
                        entry.get("card_key") or "",
                    )).casefold()
                    if not (len(tokens) > 1 and all(tok in human for tok in tokens)):
                        continue
            matched.append((sort_ts, entry["topic_id"], entry))

        matched.sort(key=lambda row: (-row[0], row[1]))
        total = len(matched)
        page_items = [row[2] for row in matched[offset:offset + limit]]
        next_cursor = str(offset + limit) if (offset + limit) < total else None
        return self.reply_json(200, {"items": page_items, "next_cursor": next_cursor, "total": total})

    def folders_change(self, op):
        """Change the watched folders, or reveal a discovered brain. Replies with the panel's document."""
        sources = self.server.sources
        if not self.page_token():
            return self.reply_json(403, {"error": "refused"})
        if sources is None or op not in ("add", "remove", "rescan", "choose", "reveal"):
            return self.reply_json(404, {"error": "not found"})
        data = self.body(strict=True)
        wanted = {"add": ("path",), "remove": ("path",), "reveal": ("id",)}.get(op, ())
        _fields(data, wanted, op + " request", wanted)
        window_id = _id(data["id"], ID_RE, "id") if op == "reveal" else None
        try:
            if op == "add":
                folders.add_folder(sources.folders_file, data["path"])
            elif op == "remove":
                folders.remove_folder(sources.folders_file, data["path"])
            elif op == "rescan":
                folders.forget()
            elif op == "choose":
                picked = folders.choose_folder()
                if picked is None:
                    return self.reply_json(200, {"cancelled": True})
                folders.add_folder(sources.folders_file, picked)
            else:
                brain = sources.brain_path(window_id)
                if brain is None:   # only a brain found under a watched folder can be revealed
                    return self.reply_json(404, {"error": "not found"})
                folders.reveal(brain)
                return self.reply_json(200, {"ok": True})
        except ValueError as error:   # the reasons are fixed texts without paths
            return self.reply_json(400, {"error": str(error)})
        return self.reply_json(200, sources.watched())

    def minibrain_agent_route(self, method, path):
        """Status, connect and disconnect for Minibrain Agent bearer-token auth."""
        if self.server.demo_mode or self.server.minibrain_auth is None:
            if method != "GET":
                self.close_connection = True
            return self.reply_json(403, {"error": "demo"})
        if method == "GET" and path == "/api/minibrain-agent/status":
            if not self.page_token(require_origin=False):
                return self.reply_json(403, {"error": "refused"})
            if urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query).get("obfuscate") == ["1"]:
                return self.reply_json(403, {"error": "obfuscated"})
            return self.reply_json(200, self.server.minibrain_agent_status())
        op = path[len("/api/minibrain-agent/"):]
        if method != "POST" or op not in ("connect", "connect/cancel", "disconnect"):
            if method != "GET":
                self.close_connection = True
            return self.reply_json(404, {"error": "not found"})
        if not self.page_token():
            self.close_connection = True
            return self.reply_json(403, {"error": "refused"})
        data = self.body(strict=True)
        if "obfuscate" in data and _bool(data.pop("obfuscate"), "obfuscate"):
            return self.reply_json(403, {"error": "obfuscated"})
        _fields(data, ("payload",) if op == "connect" else (), op + " request")
        if op == "connect/cancel":
            self.server.minibrain_confirmation.cancel()
            outcome = "cancelled"
        elif not self.server.minibrain_changing.acquire(blocking=False):
            outcome = "busy"
        else:
            try:
                if op == "disconnect" or "payload" in data:
                    return self.minibrain_saved_connection(op, data)
                outcome = self.server.minibrain_confirmation.connect(self.server.minibrain_auth)
            finally:
                self.server.minibrain_changing.release()
        ok = outcome in ("connected", "cancelled")
        return self.reply_json(500 if outcome == "not_saved" else 200, {
            "ok": ok, "status": outcome, "error": None if ok else outcome,
            "minibrain_agent": self.server.minibrain_agent_status(),
        })

    def minibrain_saved_connection(self, op, data):
        """The existing code path for older builds, and removal of a saved connection."""
        if op == "connect":
            try:
                doc = minibrain_auth.parse_connect_payload(data["payload"])
            except ValueError:
                return self.reply_json(400, {
                    "ok": False, "error": "invalid_payload",
                    "minibrain_agent": self.server.minibrain_agent_status(),
                })
            if self.server.minibrain_agent_can_send():
                probe = self.server.deliver_minibrain_op(
                    "resolve",
                    {"target": {"session_id": "00000000-0000-0000-0000-000000000000"}, "bearer_token": doc["token"]},
                    timeout=5,
                )
                probe_code = (probe.get("reason") or {}).get("code")
                if probe_code == "invalid_bearer_token":
                    return self.reply_json(400, {
                        "ok": False, "error": "invalid_bearer_token",
                        "minibrain_agent": self.server.minibrain_agent_status(),
                    })
                if probe_code in ("invalid_request", "unsupported_method", "unsupported_version"):
                    return self.reply_json(400, {
                        "ok": False, "error": "unsupported",
                        "minibrain_agent": self.server.minibrain_agent_status(),
                    })
            try:
                self.server.minibrain_auth.connect_payload(doc)
            except OSError:
                print("minibrain-agent auth write failed", file=sys.stderr)
                return self.reply_json(500, {
                    "ok": False, "error": "not_saved",
                    "minibrain_agent": self.server.minibrain_agent_status(),
                })
            return self.reply_json(200, {"ok": True, "status": "connected", "minibrain_agent": self.server.minibrain_agent_status()})

        def revoke_fn(tok):
            # Disconnect is available before Agent has saved its first workspace.
            return self.server.deliver_minibrain_op("revoke", {"bearer_token": tok}, timeout=5)

        try:
            self.server.computer_use.clear()
            outcome = self.server.minibrain_auth.disconnect(revoke_fn=revoke_fn)
        except OSError:
            print("minibrain-agent auth delete failed", file=sys.stderr)
            return self.reply_json(500, {
                "ok": False, "error": "not_deleted",
                "minibrain_agent": self.server.minibrain_agent_status(),
            })
        return self.reply_json(200, {
            "ok": True, "status": "disconnected", "revoked": outcome["revoked"],
            "minibrain_agent": self.server.minibrain_agent_status(),
        })

    def _pending_to_response(self, agent_id, pending_res, connected):
        status = pending_res.get("status")
        code = (pending_res.get("reason") or {}).get("code")
        if status == "waiting" and isinstance(pending_res.get("interaction"), dict):
            inter = pending_res["interaction"]
            revision = self.server.minibrain_question_revision(agent_id, inter)
            if inter["kind"] == "approval":
                return {
                    "status": "approval",
                    "host": repoprompt.MINIBRAIN_AGENT.host,
                    "agent": agent_id,
                    "interaction_id": inter["id"],
                    "kind": "approval",
                    "interaction": {
                        "id": inter["id"], "kind": "approval", "text": "",
                        "free_text": False, "multiple": False, "options": [],
                    },
                    "can_respond": False,
                    "error": "manual_approval_required",
                }
            question_item = {
                "header": "",
                "question": inter["text"],
                "options": [
                    {"label": o["label"], "description": o["description"], "preview": ""}
                    for o in inter["options"]
                ],
                "multiSelect": inter["multiple"],
                "minSelections": 1,
                "allowCustomAnswer": inter["free_text"] or not inter["options"],
                "required": True,
            }
            return {
                "status": "ready",
                "host": repoprompt.MINIBRAIN_AGENT.host,
                "agent": agent_id,
                "interaction_id": inter["id"],
                "kind": "question",
                "revision": revision,
                "questions": [question_item],
                "interaction": inter,
                "can_respond": bool(connected),
            }
        if status == "none":
            return {"status": "none", "host": repoprompt.MINIBRAIN_AGENT.host, "agent": agent_id, "interaction": None}
        if code == "invalid_bearer_token":
            return {"status": "error", "error": "invalid_bearer_token"}
        if code in ("invalid_request", "unsupported_method", "unsupported_version"):
            return {"status": "error", "error": "unsupported"}
        if code in ("closed_or_missing", "target_unavailable", "target_not_resident", "workspace_not_active"):
            return {"status": "error", "error": "interaction_gone"}
        return {"status": "error", "error": "unavailable"}

    @staticmethod
    def _minibrain_answers_to_wire(inter, answers):
        """Convert T3-style [{choices: [...], text: '...'}] into Build 80 answer payload."""
        if not isinstance(answers, list) or len(answers) != 1:
            return None
        item = answers[0]
        if not isinstance(item, dict) or item.keys() != {"choices", "text"}:
            return None
        choices, text = item["choices"], item["text"]
        opts = inter["options"]
        if (not isinstance(choices, list) or any(type(n) is not int or not 0 <= n < len(opts) for n in choices)
                or len(set(choices)) != len(choices) or not isinstance(text, str)):
            return None
        cleaned = text.strip()
        if cleaned:
            if (choices or not (inter["free_text"] or not opts)
                    or len(cleaned) > 2048
                    or any(unicodedata.category(ch) in ("Cc", "Cs") and ch not in "\r\n\t" for ch in cleaned)):
                return None
            try:
                if len(cleaned.encode("utf-8")) > 8192:
                    return None
            except UnicodeError:
                return None
            return {"options": [], "text": cleaned}
        if not choices or (len(choices) > 1 and not inter["multiple"]):
            return None
        return {"options": [opts[n]["id"] for n in sorted(choices)]}

    def minibrain_questions(self, method, path, query):
        """Read pending interactions or submit answers for Minibrain Agent sessions."""
        if not self.page_token(require_origin=(method != "GET")):
            if method != "GET":
                self.close_connection = True
            return self.reply_json(403, {"error": "refused"})
        if self.server.demo_mode:
            if method != "GET":
                self.close_connection = True
            return self.reply_json(403, {"status": "error", "error": "demo"})
        if not self.server.source_enabled(repoprompt.MINIBRAIN_AGENT):
            if method != "GET":
                self.close_connection = True
            return self.reply_json(403, {"status": "error", "error": "source_off"})

        if method == "GET" and path == "/api/questions":
            try:
                fields = urllib.parse.parse_qs(query, keep_blank_values=True, max_num_fields=5)
            except ValueError:
                raise Invalid("question request")
            if fields.keys() - {"agent", "ws", "tab"} or any(len(v) != 1 for v in fields.values()):
                raise Invalid("question request")
            token = self.server.minibrain_agent_token()
            if "agent" in fields:
                agent = _id(fields["agent"][0], ID_RE, "agent")
                if not repoprompt.is_minibrain_agent_id(agent):
                    raise Invalid("agent")
                if not self.server.minibrain_agent_can_send():
                    return self.reply_json(200, {"status": "error", "error": "unavailable"})
                lookup = {"session_id": agent}
                if "ws" in fields and fields["ws"][0]:
                    ws_val = _id(fields["ws"][0], ID_RE, "ws")
                    if not repoprompt.is_minibrain_agent_id(ws_val):
                        raise Invalid("ws")
                    lookup["workspace_id"] = ws_val
                if "tab" in fields and fields["tab"][0]:
                    tab_val = fields["tab"][0].strip()
                    if not tab_val or len(tab_val) > 256:
                        raise Invalid("tab")
                    lookup["tab_id"] = tab_val
                req = {"target": lookup, **({"bearer_token": token} if token else {})}
                res = self.server.deliver_minibrain_op("pending", req)
                return self.reply_json(200, self._pending_to_response(agent, res, connected=bool(token)))
            if not self.server.minibrain_agent_can_send():
                return self.reply_json(200, {"questions": []})
            try:
                snap, _ = self.server.collecting.run(
                    lambda: _snapshot(self.server.collect, True, self.server.store.known_windows()),
                    "questions", self.client_gone,
                )
            except Exception:
                return self.reply_json(200, {"questions": []})
            found = []
            for agent_doc in snap.get("agents", ()):
                is_waiting = (
                    agent_doc.get("pending_kind") in ("question", "approval")
                    or agent_doc.get("state") in ("waitingForQuestion", "waitingForApproval")
                )
                if (agent_doc.get("host") != repoprompt.MINIBRAIN_AGENT.host or agent_doc.get("stale")
                        or agent_doc.get("closed") or not is_waiting):
                    continue
                lookup = {"session_id": agent_doc["id"]}
                if agent_doc.get("ws"):
                    lookup["workspace_id"] = agent_doc["ws"]
                if agent_doc.get("tab"):
                    lookup["tab_id"] = agent_doc["tab"]
                req = {"target": lookup, **({"bearer_token": token} if token else {})}
                item = self._pending_to_response(agent_doc["id"], self.server.deliver_minibrain_op("pending", req), connected=bool(token))
                if item.get("status") in ("ready", "approval"):
                    found.append(item)
            return self.reply_json(200, {"questions": found})

        data = self.body(strict=True)
        _fields(
            data, ("agent", "interaction_id", "revision", "answers", "answer", "target", "request_id"),
            "question answer request", required=("agent", "interaction_id"),
        )
        agent = _id(data["agent"], ID_RE, "agent")
        if not repoprompt.is_minibrain_agent_id(agent):
            raise Invalid("agent")
        interaction_id = data["interaction_id"]
        if not repoprompt._send_uuid(interaction_id):
            raise Invalid("interaction_id")
        if ("answers" in data) == ("answer" in data):
            raise Invalid("answer")
        request_id = data.get("request_id")
        if request_id is None:
            request_id = str(uuid.uuid4())
        elif not repoprompt._send_uuid(request_id):
            raise Invalid("request_id")
        revision = data.get("revision")
        if revision is not None:
            _id(revision, QUESTION_REF, "revision")
        target = data.get("target")
        if target is not None:
            try:
                target_product = repoprompt.send_product({"op": "resolve", "target": target})
            except ValueError:
                raise Invalid("target") from None
            stripped_target = repoprompt.strip_send({"op": "resolve", "target": target}, repoprompt.MINIBRAIN_AGENT).get("target")
            raw_agent = repoprompt.strip_product_prefix(agent, repoprompt.MINIBRAIN_AGENT)
            if (target_product != repoprompt.MINIBRAIN_AGENT or not repoprompt._send_target(stripped_target)
                    or stripped_target["session_id"].lower() != raw_agent.lower()):
                raise Invalid("target")
        if "answer" in data:
            if isinstance(data["answer"], dict) and "decision" in data["answer"]:
                return self.reply_json(200, {"status": "needs_approval", "error": "manual_approval_required"})
            if not repoprompt._send_answer(data["answer"]):
                raise Invalid("answer")
        if not self.server.minibrain_agent_can_send():
            return self.reply_json(200, {"status": "error", "error": "unavailable"})
        token = self.server.minibrain_agent_token()
        if not token:
            return self.reply_json(200, {"status": "error", "error": "not_connected"})

        lookup = target if target is not None else {"session_id": agent}
        live = self.server.deliver_minibrain_op("pending", {"target": lookup, "bearer_token": token})
        live_code = (live.get("reason") or {}).get("code")
        if live_code == "invalid_bearer_token":
            return self.reply_json(200, {"status": "error", "error": "invalid_bearer_token"})
        if live_code in ("invalid_request", "unsupported_method", "unsupported_version"):
            return self.reply_json(200, {"status": "error", "error": "unsupported"})
        if live.get("status") == "none" or live_code in (
            "closed_or_missing", "target_unavailable", "target_not_resident", "workspace_not_active",
        ):
            return self.reply_json(200, {"status": "error", "error": "interaction_gone"})
        if live.get("status") != "waiting" or not isinstance(live.get("interaction"), dict) or not live.get("target"):
            return self.reply_json(200, {"status": "error", "error": "unavailable"})
        live_inter = live["interaction"]
        if live_inter["id"].lower() != interaction_id.lower():
            return self.reply_json(200, {"status": "error", "error": "interaction_changed"})
        if live_inter["kind"] == "approval":
            return self.reply_json(200, {"status": "needs_approval", "error": "manual_approval_required"})
        if revision is not None:
            cur_rev = self.server.minibrain_question_revision(agent, live_inter)
            if not hmac.compare_digest(cur_rev, revision):
                return self.reply_json(200, {"status": "error", "error": "interaction_changed"})
        target = live["target"]

        if "answers" in data:
            wire_answer = self._minibrain_answers_to_wire(live_inter, data["answers"])
            if wire_answer is None:
                return self.reply_json(200, {"status": "error", "error": "invalid"})
        else:
            wire_answer = data["answer"]

        res = self.server.deliver_minibrain_op("respond", {
            "request_id": request_id, "target": target,
            "interaction_id": interaction_id, "answer": wire_answer, "bearer_token": token,
        })
        res_status = res.get("status")
        res_code = (res.get("reason") or {}).get("code")
        if res_status == "needs_approval" or res_code == "manual_approval_required":
            return self.reply_json(200, {"status": "needs_approval", "error": "manual_approval_required"})
        if res_status in ("responded", "recorded", "answered", "accepted", "ok") or res.get("accepted") is True:
            return self.reply_json(200, {"status": "recorded", "request_id": request_id})
        if res_status == "interaction_gone" or res_code == "interaction_gone":
            return self.reply_json(200, {"status": "error", "error": "interaction_gone"})
        if res_status == "interaction_changed" or res_code == "interaction_changed":
            return self.reply_json(200, {"status": "error", "error": "interaction_changed"})
        if res_code in ("invalid_bearer_token", "busy"):
            return self.reply_json(200, {"status": "error", "error": res_code})
        if res_code in ("invalid_request", "unsupported_method", "unsupported_version"):
            return self.reply_json(200, {"status": "error", "error": "unsupported"})
        if (res.get("reason") or {}).get("acceptance_unknown") is True or res_code == "outcome_unknown":
            return self.reply_json(200, {"status": "error", "error": "uncertain"})
        return self.reply_json(200, {"status": "error", "error": "unavailable"})

    def t3_route(self, method, path, query):
        """Connect, disconnect and status of the T3 Code source. Replies hold fixed words and
        flags; only the approval address carries anything of a sign-in in progress."""
        t3 = self.server.t3
        if t3 is None:
            if method != "GET":
                self.close_connection = True   # the body was not read
            return self.reply_json(404, {"error": "not found"})
        if method == "GET" and path == "/api/t3/status":
            return self.reply_json(200, t3.status())
        if path == "/t3" and self.command == "GET":   # a HEAD must not use up the one-time code
            try:
                fields = urllib.parse.parse_qs(query, keep_blank_values=True, max_num_fields=20)
            except ValueError:
                fields = {}
            t3.finish_fallback_callback(fields)
            # The page shows the outcome from its status. A redirect keeps the code out of the history.
            return self.reply(303, b'<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=/">'
                                   b'<title>T3 Code</title><p><a href="/">Back to the map</a></p>',
                              "text/html; charset=utf-8", headers=(("Location", "/"),))
        if method == "POST" and path == "/api/t3/model":
            if query or not self.page_token() or self.server.read_only or self.server.demo_mode or not self.server.t3_can_send():
                self.close_connection = True
                return self.reply_json(403, {"status": "denied"})
            try:
                result = t3_models.controls(t3, self.body(strict=True), self.server.t3_source_enabled)
            except ValueError:
                return self.reply_json(400, {"status": "error"})
            return self.reply_json(200, result)

        if method == "POST" and path in ("/api/t3/question/read", "/api/t3/question/respond"):
            return self.t3_question(path.rsplit("/", 1)[1])
        port = self.server.server_address[1]
        actions = {"/api/t3/connect": lambda: t3.connect(port),
                   "/api/t3/connect/fallback": lambda: t3.start_fallback_connect(port),
                   "/api/t3/connect/cancel": t3.cancel_fallback_connect,
                   "/api/t3/disconnect": t3.disconnect}
        if method != "POST" or path not in actions:
            if method != "GET":
                self.close_connection = True
            return self.reply_json(404, {"error": "not found"})
        if not self.page_token():
            self.close_connection = True
            return self.reply_json(403, {"error": "refused"})
        _fields(self.body(strict=True), (), "T3 Code request")
        return self.reply_json(200, {**actions[path](), "t3": t3.status()})

    def t3_question(self, op):
        """Read or answer one question of a T3 Code thread. Its text goes only to the page that opened it."""
        if not self.page_token():
            self.close_connection = True
            return self.reply_json(403, {"error": "refused"})
        if not self.server.t3_source_enabled():
            self.close_connection = True
            return self.reply_json(403, {"status": "error", "error": "source_off"})
        data = self.body(strict=True)
        fields = ("ref",) if op == "read" else ("ref", "revision", "answers")
        _fields(data, fields, "question request", fields)
        for field in fields[:2]:
            _id(data[field], QUESTION_REF, field)
        try:
            result = (self.server.t3.read_question(data["ref"]) if op == "read" else
                      self.server.t3.respond_question(data["ref"], data["revision"], data["answers"]))
        except Exception as error:   # its text could hold a question or an answer
            print("T3 Code question failed: %s" % type(error).__name__, file=sys.stderr)
            result = {"status": "error", "error": "unavailable" if op == "read" else "uncertain"}
        return self.reply_json(200, result)

    def repair_route(self):
        """Point the chosen registered collections' lane-link at one open session the user picked.

        The link is built here from the live session, never taken from the page. Every
        collection must still carry the link the page saw, and that link must still be
        stale, or nothing changes (409)."""
        if not self.page_token():
            return self.reply_json(403, {"error": "refused"})
        if self.server.demo_mode or not self.server.collections_file:
            return self.reply_json(400, {"error": "repair unavailable"})
        data = self.body(strict=True)
        fields = ("collections", "expected_digest", "target_agent_id", "review_digest", "target_digest")
        _fields(data, (*fields, "recent"), "repair request", fields)
        recent = _bool(data.get("recent", True), "recent")
        ids = data["collections"]
        if (not isinstance(ids, list) or not 0 < len(ids) <= tasks.MAX_COLLECTIONS
                or len(set(map(str, ids))) != len(ids)):
            raise Invalid("collections")
        for cid in ids:
            _id(cid, tasks.SLUG, "collection")
        digest = _id(data["expected_digest"], ROUTE_DIGEST, "expected_digest")
        target = _id(data["target_agent_id"], ID_RE, "target_agent_id")
        review = _id(data["review_digest"], ROUTE_DIGEST, "review_digest")
        destination = _id(data["target_digest"], ROUTE_DIGEST, "target_digest")

        def live_link(registered):   # runs under the registry lock, so waiting for it cannot age the answer
            saved = {}
            # As in graph(): errors can disclose file paths; log them only to the terminal.
            try:
                snapshot, brains = self.server.collecting.run(lambda: _snapshot(
                    self.server.collect, recent, self.server.store.known_windows(), saved_tabs=saved), first=True)
            except ValueError as error:
                print("collection failed: %r" % error, file=sys.stderr)
                raise RouteRefused(503, "app data is being written; try again") from None
            except Exception as error:
                print("collection failed: %r" % error, file=sys.stderr)
                raise RouteRefused(503, "app data unreadable") from None
            if snapshot.get("demo"):
                raise RouteRefused(400, "repair unavailable")
            entries = all_entries(registered, brains)
            roster = _roster(snapshot, entries, saved)
            link = _exact_link(roster, target)
            if not link:
                raise RouteRefused(400, "session not open")
            # Nothing is stale in a watched brain, or while any saved tabs are unreadable.
            routes = _stale_routes(snapshot, entries, [], saved, roster)
            if _route_targets(snapshot, roster).get(target) != destination:
                return None
            for route in routes:
                if (route.get("review_digest") == review and route["old_link_digest"] == digest
                        and {c["id"] for c in route["collections"]} == set(ids)):
                    return link
            return None

        try:
            updated = _repair_registry(self.server.collections_file, ids,
                                       lambda link: routing.lane_link_digest(link) == digest, live_link)
        except RouteRefused as refused:
            return self.reply_json(refused.status, {"error": str(refused)})
        except ValueError as error:   # fixed texts without paths
            return self.reply_json(400, {"error": str(error)})
        if updated is None:
            return self.reply_json(409, {"error": "link changed", "code": "route_stale"})
        return self.reply_json(200, {"updated": updated, "target_id": target})

    # ---- bridges: the page manages them with its token, agents use them from the command line

    def bridges(self, method):
        """List the bridges and mutes, or change them. An answer to a request that waits also sends or drops its message."""
        store = self.server.bridges
        if not self.page_token(require_origin=method != "GET"):
            self.close_connection = True
            return self.reply_json(403, {"error": "refused"})
        if store is None:
            self.close_connection = True
            return self.reply_json(400, {"error": "bridges unavailable"})
        by_id = {"approve": self.approve_bridge, "deny": store.deny, "pause": store.pause, "resume": store.resume,
                 "remove": store.remove, "unmute": store.remove_mute}
        result = None
        pending_held = None
        try:
            if method != "GET":
                data = self.body(strict=True)
                op = data.get("op") if isinstance(data.get("op"), str) else None
                if op == "mode":
                    _fields(data, ("op", "mode", "approve_pending"), "bridge request", ("op", "mode"))
                    approve_pending = _bool(data["approve_pending"], "approve_pending") if "approve_pending" in data else False
                    pending_held = self.bridge_mode(_choice(data["mode"], bridge.MODES, "mode"),
                                                    approve_pending=approve_pending)
                elif op == "create":
                    _fields(data, ("op", "a", "b"), "bridge request", ("op", "a", "b"))
                    self.create_bridge(_id(data["a"], ID_RE, "a"), _id(data["b"], ID_RE, "b"))
                elif op == "unfollow" and self.server.follows:
                    _fields(data, ("op", "id"), "bridge request", ("op", "id"))
                    self.server.follows.remove(_id(data["id"], follows.FOLLOW_ID, "id"))
                elif op in by_id:
                    _fields(data, ("op", "id"), "bridge request", ("op", "id"))
                    result = by_id[op](_id(data["id"], bridge.MUTE_ID if op == "unmute" else bridge.LINK_ID, "id"))
                else:
                    raise Invalid("op")
            payload = {**store.summary(self.server.t3_env()), **({"receipt": result} if result else {})}
            if self.server.follows and self.server.follows.ids:
                payload["follows"] = self.server.follows.summary()
            if pending_held is not None:
                payload["pending_held"] = pending_held
            return self.reply_json(200, payload)
        except bridge.BridgeError as error:   # fixed texts
            return self.reply_json(400, {"error": str(error)})
        except OSError as error:   # its text can hold a path
            print("bridges failed: %r" % error, file=sys.stderr)
            return self.reply_json(500, {"error": "could not read or save the bridges"})

    def bridge_agents(self, include_stale=False):
        """(the agents that can message each other, which is every open session but the cards of brains; their Roster)."""
        def look():
            saved = {}
            data, brains = _snapshot(self.server.collect, True, self.server.store.known_windows(), saved_tabs=saved)
            live = self.server.sources.agent_live if self.server.sources else None
            return data, _roster(data, all_entries(tasks.read_registry(self.server.collections_file)[0], brains), saved), live

        try:
            data, roster, live = self.server.collecting.run(look, "bridges", first=True)
        except Exception as error:
            print("collection failed: %r" % error, file=sys.stderr)
            raise bridge.BridgeError("app data unreadable") from None
        windows = {window["id"]: window.get("name") for window in data.get("windows", [])}
        agents, running = [], data.get("apps_running", {})
        for agent in _open_agents(data.get("agents", [])) if not data.get("demo") else ():
            host = agent.get("host", repoprompt.REPOPROMPT_CE.host)
            if not agent.get("tab") or agent.get("brain") or host not in bridge.HOST_NAMES:
                continue
            found = {"id": agent["id"], "ws": agent["ws"], "name": bridge.clean_name(agent.get("name")), "host": host,
                     "window": bridge.clean_name(windows.get(agent["ws"])),
                     "turn": _turn(agent, host) if running.get(host, True) else "app_unavailable"}
            if host == t3code.HOST:
                found["env_id"] = t3code.link_env(agent.get("open_url"))
                if found["env_id"] is None or (agent.get("stale") and not include_stale):
                    continue
            if include_stale:
                found["observation"] = follows.state({**agent, **found}, self.server.t3, live)
            agents.append(found)
        return agents, roster

    def create_bridge(self, a_id, b_id):
        agents = {agent["id"]: agent for agent in self.bridge_agents()[0]}
        if a_id not in agents or b_id not in agents:
            raise bridge.BridgeError("agent is not open")
        self.server.bridges.create(agents[a_id], agents[b_id])

    def bridge_mode(self, mode, approve_pending=False):
        """Switch bridge mode. Switching to open applies to new pairs; existing pending pairs stay held
        unless approve_pending=True (D29). Returns count of still-pending pairs."""
        store = self.server.bridges
        store.set_mode(mode)
        if mode == "open" and approve_pending:
            for link in store.summary()["links"]:
                if link["pending_from"]:
                    try:
                        self.approve_bridge(link["id"])
                    except (bridge.BridgeError, KeyError):   # answered meanwhile
                        pass
        return store.pending_count()

    def approve_bridge(self, link_id):
        """Approve a pair and send the message that waited for it; returns the receipt."""
        agents, _ = self.bridge_agents()
        held, done = self.server.bridges.approve(link_id)
        if done:
            return done
        live = {(agent["id"], agent.get("env_id")): agent for agent in agents}

        def current(end):   # in the workspace it is in now; a thread with its id in another T3 Code environment is not it
            now = live.get((end["id"], end.get("env_id")), end)
            return {**end, "ws": now["ws"], "name": now["name"]}
        side = held["pending_from"]
        return self.bridge_deliver(link_id, current(held[side]), current(held[bridge.OTHER[side]]), held["pending_message_id"],
                                   held["pending_reply_to"], held["pending_text"])

    def bridge_message(self, op):
        """Answer an agent's command. It names itself: any program of this user on this Mac may ask."""
        if (self.headers.get("Content-Type") or "").split(";")[0].strip().lower() != "application/json":
            return self.reply_json(415, {"error": "refused"})
        data = self.body(strict=True)
        required, optional = BRIDGE_OPS[op]
        _fields(data, (*required, *optional), "bridge request", required)
        store = self.server.bridges
        try:
            if store is None:
                raise bridge.Refused("demo_mode")
            if op == "offer-update":
                return self.reply_json(200, {"starter": updates.claim(self.server.store.dir, **data)})
            if op == "status":
                result = store.status(data["message"])
            elif op == "sent-by-user":
                result = bridge.receipt(**self.server.t3.sent_by_user(data["message"])) if (
                    self.server.t3 and self.server.t3_source_enabled()) else bridge.receipt("unknown")
            else:
                agents, roster = self.bridge_agents(include_stale=op in ("peers", "follow"))

                def successor(wanted):   # as it can be messaged now
                    end = store.end(wanted) or {"id": wanted, "ws": None, "name": ""}
                    now = roster.successor(end["id"], end["ws"], end["name"])
                    return next((agent for agent in agents if now and agent["id"] == now["id"]), None)

                def find(field, role, asker=None, among=agents):
                    def sure(agent):   # by the rule for records: a name the asker uses never means a namesake elsewhere
                        name = next((a.get("name") for a in roster.open if a["id"] == agent["id"]), "")
                        return roster.meant(name, asker["id"]).agent == agent["id"]
                    return bridge.find(among, data[field], role, successor, sure if asker else None)

                if op in ("follow", "send") and self.client_gone():   # don't consume a stop or send after a slow collection
                    self.close_connection = True
                    return None
                if op == "follow":
                    me = find("as", "sender")
                    peer = find("peer", "target", me)
                    own = me["observation"]
                    if not self.server.follows or (me["host"] == t3code.HOST and (
                            own["state"] == "unknown" or own.get("followable") is False)):
                        result = bridge.receipt("unknown")
                    else:
                        result = self.server.follows.follow(me, peer, peer["observation"])
                elif op == "peers":
                    me = find("as", "sender") if "as" in data else None
                    if "peer" in data:
                        agents = bridge.matching(agents, data["peer"])
                    takes = self.bridge_takes(agents, me, ask="peer" in data)
                    result = bridge.receipt("ok", **store.summary(self.server.t3_env(), text=False), peers=[
                        {**{key: agent[key] for key in ("id", "name", "host", "window")}, **takes[agent["id"]],
                         "state": agent["observation"]["state"], "since": agent["observation"]["since"]} for agent in agents])
                elif op == "send":
                    me = find("from", "sender")
                    result = self.bridge_send(me, find("to", "target", me), data)
                else:
                    result = self.bridge_mutes(op, agents, find, data)
        except bridge.Refused as refusal:
            result = bridge.receipt("refused", refusal.code, retry_after=refusal.retry_after, **refusal.who)
        except (bridge.BridgeError, OSError) as error:   # before anything was sent: see bridge_deliver
            print("bridges failed: %r" % error, file=sys.stderr)
            result = bridge.receipt("refused", "bridge_unavailable")
        return self.reply_json(200, result)

    def bridge_mutes(self, op, agents, find, data):
        store, me = self.server.bridges, find("as", "sender")
        if op == "mute":
            return bridge.receipt("muted", mute=store.mute(me, find("peer", "target", me), data.get("minutes")))
        mine = [mute for mute in store.summary()["mutes"] if bridge.same_agent(mute["by"], me)]
        if op == "mutes":
            return bridge.receipt("ok", mutes=mine)
        # A muted agent may have closed since: its mute still knows it.
        known = {**{mute["blocked"]["id"]: mute["blocked"] for mute in mine}, **{agent["id"]: agent for agent in agents}}
        store.unmute(me, find("peer", "target", among=list(known.values())))
        return bridge.receipt("unmuted")

    def bridge_frame(self, sender, target, message_id, reply_to, body):
        return bridge.frame(sender, target, message_id, reply_to, body, app_command(), self.server.server_address[1])

    def bridge_send(self, sender, target, data):
        store, key, body, reply_to = self.server.bridges, data["idempotency_key"], data["body"], data.get("reply_to")
        earlier = store.lookup(sender, target, key, body, reply_to)
        if earlier:
            return earlier
        if not self.server.host_can_send(target["host"]):
            raise bridge.Refused("app_unavailable")
        self.bridge_frame(sender, target, "0" * 36, reply_to, body)   # too long is known before the send is written down
        link_id, message_id, done = store.reserve(sender, target, key, body, reply_to)
        return done or self.bridge_deliver(link_id, sender, target, message_id, reply_to, body)

    def bridge_deliver(self, link_id, sender, target, message_id, reply_to, body):
        """Send a message that is written down as "sending", and write down what came of it."""
        try:
            status, code = self.bridge_dispatch(link_id, sender, target, message_id,
                                                self.bridge_frame(sender, target, message_id, reply_to, body))
        except bridge.Refused as refusal:
            status, code = "refused", refusal.code
        except Invalid:   # found before anything reached an app
            status, code = "refused", "invalid_request"
        except Exception as error:   # its text could hold a reply
            print("bridge send failed: %s" % type(error).__name__, file=sys.stderr)
            status, code = "uncertain", None
        try:
            return self.server.bridges.settle(message_id, status, code)
        except (OSError, KeyError) as error:   # it stays "sending", so it is never sent again
            print("bridge outcome not saved: %s" % type(error).__name__, file=sys.stderr)
            return bridge.receipt(status, code, message_id=message_id)

    def bridge_takes(self, agents, sender, ask=False):
        """{agent id: {takes, reason, retry_after}}: what a message to each would come to, by the checks of a send in
        their order. Without a `sender`, what lies between two agents is left out: mutes, pauses, limits and approval.
        With `ask`, each app is asked too, one agent after the other. Else this is what the map last saw."""
        can_send, takes = {host: self.server.host_can_send(host) for host in {agent["host"] for agent in agents}}, {}
        for agent in agents:
            try:
                waits = self.server.bridges.outlook(sender, agent, can_send[agent["host"]])
            except bridge.Refused as refusal:
                takes[agent["id"]] = {"takes": "no", "reason": refusal.code,
                                      **({"retry_after": refusal.retry_after} if refusal.retry_after else {})}
                continue
            if waits:   # the user is asked before the app is
                takes[agent["id"]] = {"takes": "when_allowed", "reason": "pending"}
                continue
            reason = agent["turn"]
            if ask:
                try:
                    code = self.server.bridge_address(agent)[1]
                except Invalid:
                    code = "invalid_request"
                # A desktop app that takes it runs and has no question open, whatever the map saw.
                reason = code or (reason if reason == "working" or agent["host"] == t3code.HOST else None)
            takes[agent["id"]] = ({"takes": "now"} if reason is None else
                                  {"takes": "after_turn" if reason == "working" else "no", "reason": reason})
        return takes

    def bridge_dispatch(self, link_id, sender, target, message_id, text):
        """(status, code) of one submit. A stopped T3 Code thread is never started again from here."""
        address, code = self.server.bridge_address(target)
        if code:
            return "refused", code
        # The lookup can take a while: something may have been switched off or muted meanwhile.
        self.server.bridges.still_open(link_id, sender, target)
        enabled = self.server.store.sources_enabled()
        if not all(enabled.get(agent["host"], True) for agent in (sender, target)):
            return "refused", "source_disabled"
        if sender["host"] == t3code.HOST and self.server.t3_env() != sender["env_id"]:   # it may have waited since
            return "refused", "env_mismatch" if self.server.t3_env() else "not_connected"
        return bridge.outcome(self.deliver_message("submit", {"request_id": message_id, "target": address, "text": text}))

    def stop_agent(self):
        """Stop one active turn on a T3 Code thread, failing closed if the turn ended or changed."""
        if not self.page_token():
            self.close_connection = True
            return self.reply_json(403, {"error": "refused"})
        if self.server.demo_mode:
            self.close_connection = True
            return self.reply_json(403, {"ok": False, "status": "unsupported", "reason": "demo"})
        data = self.body(strict=True)
        _fields(data, ("agent", "env", "turn_id", "request_id"), "stop request", required=("agent", "turn_id", "request_id"))
        agent, env_id = self.chat_agent(data)
        turn_id, request_id = data["turn_id"], data["request_id"]
        if not isinstance(turn_id, str) or not 1 <= len(turn_id) <= 256 or not turn_id.isprintable():
            raise Invalid("turn_id")
        if not repoprompt._send_uuid(request_id):
            raise Invalid("request_id")
        if not t3code.is_session_id(agent):
            product = repoprompt.MINIBRAIN_AGENT if repoprompt.is_minibrain_agent_id(agent) else repoprompt.REPOPROMPT_CE
            if not self.server.source_enabled(product):
                return self.reply_json(403, {"ok": False, "status": "error", "reason": "source_off"})
            token = self.server.minibrain_agent_token() if product == repoprompt.MINIBRAIN_AGENT else None
            if product != repoprompt.MINIBRAIN_AGENT or not token:
                return self.reply_json(200, {"ok": False, "status": "unsupported", "reason": "unsupported"})
            if not self.server.minibrain_agent_can_send():
                return self.reply_json(200, {"ok": False, "status": "error", "reason": "app_unavailable"})
            if not repoprompt._send_uuid(turn_id):
                raise Invalid("turn_id")
            resolved = self.server.deliver_minibrain_op("resolve", {"target": {"session_id": agent}, "bearer_token": token})
            if not resolved.get("target") or resolved["target"]["session_id"].lower() != agent.lower():
                code = (resolved.get("reason") or {}).get("code")
                if resolved.get("target"):
                    return self.reply_json(200, {"ok": False, "status": "turn_changed", "reason": "turn_changed"})
                if code == "invalid_bearer_token":
                    return self.reply_json(200, {"ok": False, "status": "error", "reason": "invalid_bearer_token"})
                if code in ("invalid_request", "unsupported_method", "unsupported_version"):
                    return self.reply_json(200, {"ok": False, "status": "unsupported", "reason": "unsupported"})
                if code in ("closed_or_missing", "target_unavailable", "target_not_resident", "workspace_not_active"):
                    return self.reply_json(200, {"ok": False, "status": "not_running", "reason": "not_running"})
                return self.reply_json(200, {
                    "ok": False, "status": "error",
                    "reason": code if code in MINIBRAIN_STOP_REASONS else "app_unavailable",
                })
            res = self.server.deliver_minibrain_op("stop", {
                "request_id": request_id, "target": resolved["target"],
                "turn_id": turn_id, "bearer_token": token,
            })
            res_status = res.get("status")
            code = (res.get("reason") or {}).get("code")
            if res_status == "stopped":
                return self.reply_json(200, {"ok": True, "status": "stopped", "reason": "stopped"})
            if res_status == "turn_changed" or code == "turn_changed":
                return self.reply_json(200, {"ok": False, "status": "turn_changed", "reason": "turn_changed"})
            if res_status == "not_running" or code == "not_running":
                return self.reply_json(200, {"ok": False, "status": "not_running", "reason": "not_running"})
            if code == "invalid_bearer_token":
                return self.reply_json(200, {"ok": False, "status": "error", "reason": "invalid_bearer_token"})
            if code in ("invalid_request", "unsupported_method", "unsupported_version"):
                return self.reply_json(200, {"ok": False, "status": "unsupported", "reason": "unsupported"})
            if res_status == "in_progress" or code == "in_progress":
                return self.reply_json(200, {"ok": False, "status": "in_progress", "reason": "in_progress"})
            return self.reply_json(200, {
                "ok": False, "status": "error",
                "reason": code if code in MINIBRAIN_STOP_REASONS else "outcome_unknown",
            })
        if not self.server.t3_source_enabled():
            return self.reply_json(403, {"ok": False, "status": "error", "reason": "source_off"})
        if self.server.t3 is None:
            return self.reply_json(200, {"ok": False, "status": "error", "reason": "not_connected"})
        try:
            raw = self.server.t3.interrupt_thread(agent, env_id, turn_id, request_id)
        except Exception as error:   # never leak host paths or reply text
            print("T3 Code stop failed: %s" % type(error).__name__, file=sys.stderr)
            raw = {"ok": False, "status": "error", "reason": "outcome_unknown"}
        status = raw.get("status") if isinstance(raw, dict) and raw.get("status") in t3code.STOP_STATUSES else "error"
        reason = raw.get("reason") if isinstance(raw, dict) and raw.get("reason") in t3code.STOP_REASONS else "unavailable"
        return self.reply_json(200, {"ok": raw.get("ok") is True and status == "stopped", "status": status, "reason": reason})

    def promote_send(self):
        """Promote a queued T3 Code message into a steer on the active turn without duplicating it."""
        if not self.page_token():
            self.close_connection = True
            return self.reply_json(403, {"error": "refused"})
        if self.server.demo_mode:
            self.close_connection = True
            return self.reply_json(403, {"ok": False, "status": "unsupported", "reason": "demo"})
        data = self.body(strict=True)
        _fields(data, ("agent", "env", "request_id", "turn_id"), "promote request", required=("agent", "request_id"))
        agent, env_id = self.chat_agent(data)
        request_id, turn_id = data["request_id"], data.get("turn_id")
        if not repoprompt._send_uuid(request_id):
            raise Invalid("request_id")
        if turn_id is not None and (not isinstance(turn_id, str) or not 1 <= len(turn_id) <= 256 or not turn_id.isprintable()):
            raise Invalid("turn_id")
        if not t3code.is_session_id(agent):
            product = repoprompt.MINIBRAIN_AGENT if repoprompt.is_minibrain_agent_id(agent) else repoprompt.REPOPROMPT_CE
            if not self.server.source_enabled(product):
                return self.reply_json(403, {"ok": False, "status": "error", "reason": "source_off"})
            return self.reply_json(200, {"ok": False, "status": "unsupported", "reason": "unsupported"})
        if not self.server.t3_source_enabled():
            return self.reply_json(403, {"ok": False, "status": "error", "reason": "source_off"})
        if self.server.t3 is None:
            return self.reply_json(200, {"ok": False, "status": "error", "reason": "not_connected"})
        message_text, thread_ref, found_entry = None, None, None
        try:
            doc = self.server.threads.read()
            for entry in (doc.get("entries") or ()) if isinstance(doc, dict) else ():
                if (entry.get("id", "").lower() == request_id.lower()
                        and entry.get("agent") == agent and entry.get("env") == env_id):
                    found_entry = entry
                    break
        except OSError:
            pass
        if found_entry is not None:
            if found_entry.get("delivery") == "queued":
                message_text = (found_entry.get("lead", "") + found_entry.get("words", "")).strip() or None
                thread_ref = (found_entry["source"] + "/" + found_entry["item"]) if "source" in found_entry else found_entry.get("item")
            else:
                cached = self.server.t3.cached_promote(agent, env_id, request_id)
                if cached is not None:
                    return self.reply_json(200, cached)
                return self.reply_json(200, {"ok": False, "status": "not_queued", "reason": "not_queued"})
        try:
            raw = self.server.t3.promote_queued(agent, env_id, request_id, turn_id, message_text=message_text, thread_ref=thread_ref)
        except Exception as error:
            print("T3 Code promote failed: %s" % type(error).__name__, file=sys.stderr)
            raw = {"ok": False, "status": "error", "reason": "outcome_unknown"}
        status = raw.get("status") if isinstance(raw, dict) and raw.get("status") in t3code.PROMOTE_STATUSES else "error"
        reason = raw.get("reason") if isinstance(raw, dict) and raw.get("reason") in t3code.PROMOTE_REASONS else "unavailable"
        ok = raw.get("ok") is True and status == "promoted"
        if ok:
            try:
                self.server.threads.promote(request_id)
            except OSError as error:
                print("promoted status not recorded: %r" % error, file=sys.stderr)
        return self.reply_json(200, {"ok": ok, "status": status, "reason": reason})

    def send_message(self, op):
        if not self.page_token():
            self.close_connection = True
            return self.reply_json(403, {"error": "refused"})
        ready = {repoprompt.REPOPROMPT_CE.host: self.server.rpce_can_send(),
                 repoprompt.MINIBRAIN_AGENT.host: self.server.minibrain_agent_can_send()}
        if self.server.demo_mode or not (any(ready.values()) or self.server.t3):
            self.close_connection = True
            return self.reply_json(400, {"error": "direct send unavailable"})
        data = self.body(strict=True, screenshot_submit=(op == "submit"), max_attachments=send_screenshots.MAX_ITEMS)
        if data.keys() & {"version", "op", "bearer_token"}:
            raise Invalid("send fields")
        tagged = data.pop("tagged", False)
        if type(tagged) is not bool or (tagged and op != "submit"):
            raise Invalid("send fields")
        if self.server.is_t3_send({**data, "op": op}):
            if not self.server.t3_source_enabled():
                return self.reply_json(400, {"error": "direct send unavailable"})
        elif not ready[self.send_product({**data, "op": op}).host]:
            # T3 Code answers for its own targets
            return self.reply_json(400, {"error": "direct send unavailable"})
        if "allow_resume" in data:
            if op != "submit" or type(data["allow_resume"]) is not bool:
                raise Invalid("send fields")
            if not self.server.is_t3_send({**data, "op": op}):   # RepoPrompt has no stopped threads
                del data["allow_resume"]
        if "when" in data:
            if op != "submit" or data["when"] != "after_turn":
                raise Invalid("send fields")
            if (self.server.is_t3_send({**data, "op": op})
                    or self.send_product({**data, "op": op}) != repoprompt.MINIBRAIN_AGENT
                    or not self.server.minibrain_agent_connected()):
                del data["when"]
        # Decode and check everything before any file is saved or the CLI is called.
        batch = send_screenshots.read_batch(data) if op == "submit" else []
        record = self.sent_record(data) if op == "submit" and "record" in data else None
        version = None
        if "task" in data:
            if op != "submit":
                raise Invalid("send fields")
            task = data.pop("task")
            fields = ("source", "id", "hash")
            _fields(task, fields, "task", required=fields)
            for field, pattern in (("source", tasks.SLUG), ("id", tasks.SLUG), ("hash", ACK_HASH)):
                _id(task[field], pattern, "task " + field)
            version = require_current_task(self.server.entries(), task, self.server.task_edits())
        if record is not None:
            return self.reply_json(200, self.deliver_recorded(record, data, batch, tagged=tagged, version=version))
        if batch:
            return self.reply_json(200, self.deliver_attachments(data, batch, tagged=tagged))
        if op == "receipt":
            self.check_send_payload({**data, "version": 1, "op": op})
            name = self.screenshot_name(data["app_epoch"], data["request_id"])
            with self.server.screenshot_lock(name):
                result = self.deliver_message(op, data, attach_bearer=True)
                # A failed lookup is not a refusal of the original submit.
                refused = (self.definitive_refusal(result) and result.get("reason", {}).get("code") not in
                           {"app_unavailable", "receipt_unavailable", "epoch_mismatch", "in_progress"})
                if refused:
                    state = self.server.store.dir
                    try:
                        send_screenshots.remove_batch(state, send_screenshots.request_files(state, name[:32]))
                    except OSError:
                        pass  # Best effort after handoff.
            if refused or result.get("accepted") is True:
                result = self.settle(data["request_id"], result)
        else:
            result = self.deliver_message(op, data, attach_bearer=True, tagged=tagged)
        return self.reply_json(200, result)

    @staticmethod
    def launch_title(raw_title, text, batch):
        """A short safe title for a new session: the caller's title, else the first line of `text` up to 60 chars."""
        if raw_title is not None:
            if not isinstance(raw_title, str):
                raise Invalid("title")
            clean = tasks._clean_text(tasks._redact_host_paths(raw_title), 120)
            if clean:
                return clean
        first = next((part.strip() for part in text.splitlines() if part.strip()), "")
        clean = tasks._clean_text(tasks._redact_host_paths(first), 60)
        if clean:
            return clean
        if batch:
            return batch[0][0] or "Screenshot"
        raise Invalid("title")

    def launch_content(self, data, *, t3=False):
        batch = send_screenshots.read_batch(data)
        text = data.get("text", "")
        if not isinstance(text, str):
            raise Invalid("text")
        if not batch:
            if not text.strip():
                raise Invalid("text")
            wire = self.server.page_message(text, t3=True) if t3 else text.strip()
            try:
                if not 1 <= len(wire.strip().encode("utf-8")) <= 8192:
                    raise Invalid("text")
            except UnicodeError:
                raise Invalid("text") from None
        return batch, text if batch else wire, self.launch_title(data.get("title"), text, batch)

    def launch_session(self):
        """Start a fresh session in a connected T3 Code project or Minibrain Agent workspace."""
        if not self.page_token():
            self.close_connection = True
            return self.reply_json(403, {"error": "refused"})
        if self.server.demo_mode:
            self.close_connection = True
            return self.reply_json(400, {"error": "launch unavailable"})
        data = self.body(strict=True, screenshot_submit=True, max_attachments=send_screenshots.MAX_ITEMS)
        _fields(data, ("host", "project", "workspace_id", "env", "title", "text", "request_id", "screenshot", "attachment", "attachments"),
                "launch request", required=("request_id",))
        host = data.get("host")
        if host is not None and host not in (t3code.HOST, repoprompt.MINIBRAIN_AGENT.host):
            raise Invalid("host")
        is_minibrain = (
            host == repoprompt.MINIBRAIN_AGENT.host
            or ("workspace_id" in data and host is None)
            or (host is None and isinstance(data.get("project"), str) and repoprompt.is_minibrain_agent_id(data["project"]))
        )
        if is_minibrain:
            return self.launch_minibrain_session(data)
        if not self.server.t3_source_enabled():
            return self.reply_json(403, {"ok": False, "status": "refused", "reason": "source_off"})
        if self.server.t3 is None:
            return self.reply_json(400, {"error": "launch unavailable"})
        if "project" not in data or "workspace_id" in data:
            raise Invalid("project")
        project, request_id = data["project"], data["request_id"]
        if not isinstance(project, str) or not t3code._raw_id(project):
            raise Invalid("project")
        if not t3code._uuid(request_id):
            raise Invalid("request_id")
        env = data.get("env")
        if env in (None, ""):
            env = None
        elif not isinstance(env, str) or not t3code._raw_id(env):
            raise Invalid("env")
        batch, text, title = self.launch_content(data, t3=True)

        def run_launch(labeled):
            try:
                result = self.server.t3.launch_thread(project, title, labeled, request_id, env_id=env)
                if result.get("ok"):
                    tid = result["thread_id"]   # the launch's first message has the thread's id
                    self.server.t3.remember_user(result["env_id"], tid, tid, labeled)
                return result
            except Exception as error:   # its text could hold a reply or path
                print("T3 Code launch failed: %s" % type(error).__name__, file=sys.stderr)
                return t3code._launch_result(False, "uncertain", reason="outcome_unknown")

        result = self.with_attachments("launch:" + (env or "t3"), request_id, text, batch, run_launch,
                                       lambda reply: reply.get("status") == "refused", t3=True)

        if result.get("ok") is True:
            return self.reply_json(200, {
                "ok": True, "status": "launched", "agent_id": result["agent_id"],
                "env": result["env_id"], "thread_id": result["thread_id"], "title": title,
            })
        return self.reply_json(200, {
            "ok": False, "status": result.get("status", "uncertain"),
            "reason": result.get("reason") or "outcome_unknown",
        })

    def launch_minibrain_session(self, data):
        """Start a fresh Minibrain Agent session via Build 80 op: create."""
        if not self.server.source_enabled(repoprompt.MINIBRAIN_AGENT):
            return self.reply_json(403, {"ok": False, "status": "refused", "reason": "source_off"})
        raw_ws = data.get("workspace_id") if "workspace_id" in data else data.get("project")
        if ("workspace_id" in data and "project" in data
                and repoprompt.strip_product_prefix(data["workspace_id"], repoprompt.MINIBRAIN_AGENT)
                != repoprompt.strip_product_prefix(data["project"], repoprompt.MINIBRAIN_AGENT)):
            raise Invalid("workspace_id")
        if not isinstance(raw_ws, str):
            raise Invalid("workspace_id")
        ws_id = repoprompt.strip_product_prefix(raw_ws, repoprompt.MINIBRAIN_AGENT)
        if not repoprompt._send_uuid(ws_id):
            raise Invalid("workspace_id")
        request_id = data["request_id"]
        if not repoprompt._send_uuid(request_id):
            raise Invalid("request_id")
        if data.get("env") not in (None, ""):
            raise Invalid("env")
        batch, text, title = self.launch_content(data)
        token = self.server.minibrain_agent_token()
        if not token:
            return self.reply_json(200, {"ok": False, "status": "refused", "reason": "not_connected"})
        if not self.server.minibrain_agent_can_send():
            return self.reply_json(200, {"ok": False, "status": "refused", "reason": "app_unavailable"})

        def run_create(message_text):
            return self.server.deliver_minibrain_op("create", {
                "request_id": request_id, "workspace_id": ws_id,
                "text": message_text, "bearer_token": token,
            })

        def refused(reply):
            code = (reply.get("reason") or {}).get("code")
            return self.definitive_refusal(reply) or code in (
                "invalid_request", "invalid_bearer_token", "unsupported_method", "unsupported_version")

        res = self.with_attachments("launch:minibrain-agent", request_id, text, batch, run_create, refused)
        target = res.get("target")
        if res.get("accepted") is True and isinstance(target, dict) and isinstance(target.get("session_id"), str):
            raw_sid = repoprompt.upper(repoprompt.strip_product_prefix(target["session_id"], repoprompt.MINIBRAIN_AGENT))
            agent_id = repoprompt.prefix_product_id(raw_sid, repoprompt.MINIBRAIN_AGENT)
            repoprompt._invalidate_dir_caches()
            return self.reply_json(200, {
                "ok": True, "status": "launched", "host": repoprompt.MINIBRAIN_AGENT.host,
                "agent_id": agent_id, "thread_id": raw_sid, "title": title,
            })
        code = (res.get("reason") or {}).get("code")
        if code in ("invalid_request", "unsupported_method", "unsupported_version"):
            return self.reply_json(200, {"ok": False, "status": "refused", "reason": "unsupported"})
        if code == "invalid_bearer_token":
            return self.reply_json(200, {"ok": False, "status": "refused", "reason": "invalid_bearer_token"})
        if self.definitive_refusal(res) or (res.get("reason") or {}).get("acceptance_unknown") is False:
            return self.reply_json(200, {"ok": False, "status": "refused", "reason": code or "invalid_request"})
        return self.reply_json(200, {"ok": False, "status": "uncertain", "reason": code or "outcome_unknown"})

    @staticmethod
    def sent_record(data):
        """Takes from a submit what the page says about it, checked, as it is written down."""
        raw, task = data.pop("record"), data.get("task")
        mark = raw.pop("mark", None) if isinstance(raw, dict) else None
        stakes = raw.pop("stakes", None) if isinstance(raw, dict) else None
        try:
            record = threads.record(raw, data.get("text"))
        except ValueError as error:
            raise Invalid("record %s" % error) from None
        about = {"source": record.get("source"), "id": record.get("item"), "hash": record.get("hash")}
        # An answer to a task is an answer to one version of it, which require_current_task() then checks.
        if (task or record["kind"] in threads.ANSWERS - {"acknowledgment"}) and task != about:
            raise Invalid("record card")
        if mark is not None:
            _fields(mark, REPLY_FIELDS, "record mark", required=REPLY_FIELDS)
            # Only a label, so never a reason to refuse: this Python can call an emoji unprintable that the page let through.
            summary = mark["summary"] if isinstance(mark["summary"], str) else ""
            summary = tasks._clean_text(tasks._redact_host_paths(summary), 160) or "Replied"
            change = reply_change({**about, **mark, "summary": summary})
            record["mark"] = {field: change[field] for field in REPLY_FIELDS}
        record["stakes"] = stakes == "high" and record["kind"] in threads.ANSWERS
        return record

    def prepare_card(self, version, record, data, batch):
        """Prepare a reversible edit for a checked question. Whether it can be written has no bearing on the turn."""
        if (not version or self.server.demo_mode or record.get("fyi")
                or record["kind"] not in threads.ANSWERS | {"discussion"}):
            return None
        record["hash"] = version["hash"]
        record["question"] = task_context(self.server, version, record["item"])
        fields = tasks._parse_record(version["question"])[2]
        if tasks.parse_state(fields.get("state"))[0] != "awaiting-user":
            return None
        if fields.get("needs"):
            # An awaiting-user task with unmet dependencies is still in Coming.
            blocks, _ = tasks.load_collections(self.server.entries(), [], edits=self.server.task_edits())
            if not any(it["id"] == record["item"] and it["content_hash"] == record["hash"] and it["tier"] in ("now", "later")
                       for block in blocks if block["id"] == record["source"] for it in block["items"]):
                return None
        if record["kind"] == "discussion":
            record["mark"] = {**record.get("mark", {}), "kind": "ask", "choice": "", "waiting": True}
            record["mark"].setdefault("summary", "Asked")
        parsed = threads.wrapped(data.get("text"))
        if not parsed or parsed["attrs"].get("reply_to") not in (record["item"], record["source"] + "/" + record["item"]):
            return None
        # Registration can change without changing a single byte of the task.
        try:
            saved = {}
            snapshot, brains = _snapshot(self.server.collect, True, self.server.store.known_windows(), saved_tabs=saved)
            entries = all_entries(tasks.read_registry(self.server.collections_file)[0], brains)
            entry = task_entry(entries, record["source"])
            if not entry or entry["collection"] != version["entry"]["collection"]:
                return None
            owner = _roster(snapshot, entries, saved).route(entry, fields.get("lane", ""), fields.get("lane-link", "")).agent
            if owner != record["agent"] or (record.get("env") and self.server.t3_env() != record["env"]):
                return None
        except Exception:
            return None  # routing is best effort here, never a reason to drop a send
        labeled = self.with_label(data, batch, threads.add_attribute(data["text"], "card", "in-progress"))
        if labeled is data:
            return None   # no room on the wire
        try:
            after, edit = tasks.reply_edit(version["text"], version["slots"], record,
                                            self.server.threads.clock(), version["edit"])
            record["edit"] = {**edit, "by": data["request_id"], "folder": tasks._folder_id(version["folder"])}
        except (ValueError, KeyError, OSError):
            return None
        return after, labeled

    def deliver_recorded(self, record, data, batch, *, tagged=False, version=None):
        """Write the message down, deliver it, and write down what came of it. An answer that can't be written down does not
        go out. Anything else does, a "Stop" above all, and the result says that it is not on record."""
        target, message_id = data.get("target"), data.get("request_id")
        if record.pop("stakes", False):
            data = self.with_check_command(record, data, batch)
            # The server can supply the tag itself for an answer from an older page.
            tagged = tagged or threads.wrapped(data.get("text")) is not None
        self.check_send_payload({**data, "text": data.get("text") or "screenshot", "version": 1, "op": "submit"}, tagged=tagged)
        record["agent"] = target["session_id"]
        record.update(threads.attachment_marks([name for name, _ in batch]))
        if batch:
            record["image_batch"] = self.screenshot_name(target["app_epoch"], message_id)[:32]
        if t3code.is_session_id(target["session_id"]):
            record["env"] = target["persistent_binding_generation"]
        else:
            # A resolved UUID can be lower-case. Record the graph's spelling so a closed card keeps its agent.
            product = repoprompt.MINIBRAIN_AGENT if repoprompt.is_minibrain_agent_id(record["agent"]) else repoprompt.REPOPROMPT_CE
            session = repoprompt.strip_product_prefix(record["agent"], product)
            record["agent"] = repoprompt.prefix_product_id(session.upper(), product)

        def send_now():
            if batch:
                return self.deliver_attachments(data, batch, tagged=tagged)
            return self.deliver_message("submit", data, attach_bearer=True, tagged=tagged)

        plan = self.prepare_card(version, record, data, batch)
        try:
            try:
                new = self.server.threads.begin(message_id, record)
            except OSError:
                if not plan:
                    raise
                # Even the extra bytes of the undo record must never cost him his message.
                plan = None
                record.pop("edit")
                new = self.server.threads.begin(message_id, record)
        except OSError as error:
            print("message not recorded: %r" % error, file=sys.stderr)
            if record["kind"] in threads.ANSWERS:
                return {"version": 1, "status": "error", "accepted": False,
                        "reason": {"code": "not_recorded", "acceptance_unknown": False}}
            result = send_now()
            return {**result, "recorded": False}
        written = None
        if plan:
            after, labeled = plan
            if new:
                written = tasks.replace_task(version["folder"], record["item"], version["text"], after, version["disk"])
            if written or (not new and (self.server.threads.request(message_id) or {}).get("edit")):
                data = labeled   # repeats keep the original wire without writing twice
        try:
            result = send_now()
        except (Invalid, send_screenshots.InvalidScreenshot):   # nothing reached an app
            if new:
                self.settle(message_id, {"accepted": False, "reason": {"acceptance_unknown": False}}, written=written)
            raise
        # A refused repeat need not describe the original delivery.
        settled_result = self.settle(message_id, result, written=written) if new or result.get("accepted") is True else result
        if "item" in record:
            outcome_status = bridge.outcome(settled_result)[0]
            if outcome_status != "refused":
                topic_id = ("card:" + record["source"] + "/" + record["item"]) if "source" in record else ("chat:" + record["item"])
                woke = "delivery" if outcome_status in ("uncertain", "saved_not_started") else None
                try:
                    self.server.inbox.follow_if_settled(topic_id, woke_reason=woke)
                except OSError:
                    pass
        return settled_result

    def restore_card(self, source, item, edit, *, refusal=False):
        if self.server.demo_mode or not edit:
            return False
        try:
            entry = task_entry(self.server.entries(), source)
            version = entry and tasks.task_version(entry["collection"], item, entry_id=source, edit=edit)
            if version and version["edit"]:
                before = tasks.original_task(version["text"], edit, refusal=refusal)
                return tasks.replace_task(version["folder"], item, version["text"], before, version["disk"])
        except (ValueError, OSError, KeyError):
            pass
        return False

    def settle(self, message_id, result, *, written=None):
        """Undo a definite refusal, including a later receipt. Never undo an uncertain handoff."""
        try:
            outcome = bridge.outcome(result)[0]
            if written is not False and outcome in ("refused", "saved_not_started"):
                sent = self.server.threads.request(message_id)
                if sent and sent["delivery"] in threads.OPEN and sent.get("edit"):
                    # Two discussions in the same minute can write identical bytes. Only the last owns the edit.
                    latest = self.server.threads.edits().get(sent["source"] + "/" + sent["item"])
                    if latest and latest["by"] == message_id and self.restore_card(sent["source"], sent["item"], latest, refusal=True):
                        written = False
                    elif outcome == "refused":
                        outcome = "failed"   # retain the undo and the delivery problem if the file could not go back
            self.server.threads.settle(message_id, outcome, written=written)
        except OSError as error:   # it stays "sending": the agent may have it
            print("outcome not recorded: %r" % error, file=sys.stderr)
            return {**result, "settled": False}
        return result

    def with_check_command(self, record, data, batch=()):
        """An answer with high stakes comes with the command that checks it, when there is room for it."""
        options = ["--answers", record["source"] + "/" + record["item"]]
        if os.path.realpath(self.server.store.dir) != os.path.realpath(STATE_DIR):
            options += ["--state-dir", self.server.store.dir]
        original = data.get("text", "")
        if threads.wrapped(original):
            text = threads.add_attribute(original, "stakes", "high")
        else:
            text = threads.tag_message({"from": "user", "reply_to": record.get("item", "")}, original)
            text = threads.add_attribute(text, "stakes", "high")
        return self.with_label(data, batch, text)

    def with_label(self, data, batch, text):
        # Reserve every attachment path before deciding whether the attribute fits.
        wire = text
        if batch:
            wire = threads.add_tag_files(text, self.attachment_lines(batch, send_screenshots.artifacts('0' * 32, batch)))
        wire = self.server.page_message(wire, t3=self.server.is_t3_send({**data, "op": "submit"}), tagged=True)
        return {**data, "text": text} if len(wire.encode("utf-8", "replace")) <= 8192 else data

    def save_reply(self, change):
        """Reopen, or a dismissed question. A page from before threads.json also saves its answers here."""
        key = change["source"] + "/" + change["id"]
        if change["undo"]:
            edit = self.server.task_edits().get(key)
            digest = change["hash"]
            if edit and digest == edit["after"]:
                digest = edit["hash"]
            request = change.get("if_request")
            changed = self.server.threads.withdraw(change["source"], change["id"], digest,
                                                   asks_only="if_kind" in change, request=request)
            if request and not changed:
                raise StaleTask("discussion changed")
            if changed and (request or "if_kind" not in change) and edit and digest == edit["hash"]:
                self.restore_card(change["source"], change["id"], edit)
            return
        if not self.server.demo_mode:
            require_current_task(self.server.entries(), change, self.server.task_edits())
        return self.server.threads.save_mark(key, change)

    def task_dismiss(self):
        """Dismiss an open task locally without waking its agent, or retract that dismissal when undo is true."""
        if not self.page_token():
            self.close_connection = True
            return self.reply_json(403, {"error": "refused"})
        data = self.body(strict=True)
        _fields(data, ("source", "id", "hash", "undo"), "task dismiss request", required=("source", "id", "hash"))
        source = _id(data.get("source"), tasks.SLUG, "dismiss source")
        item_id = _id(data.get("id"), tasks.SLUG, "dismiss item")
        digest = _id(data.get("hash"), ACK_HASH, "dismiss hash")
        undo = _bool(data.get("undo", False), "dismiss undo")
        try:
            if undo:
                self.server.threads.undismiss(source, item_id, digest)
                return self.reply_json(200, {"ok": True})
            owner_name, asked, question = None, None, None
            if not self.server.demo_mode:
                task = {"source": source, "id": item_id, "hash": digest}
                version = require_current_task(self.server.entries(), task, self.server.task_edits())
                owner_name, asked, question = task_context(self.server, version, item_id, dismiss=True)
                digest = version["hash"]
            self.server.threads.dismiss(source, item_id, digest, name=owner_name, asked=asked, question=question)
        except threads.ActiveSend:
            return self.reply_json(409, {"error": "send in progress", "code": "send_in_progress"})
        except OSError as error:
            print("task dismiss write failed: %r" % error, file=sys.stderr)
            return self.reply_json(500, {"error": "could not save dismissal"})
        return self.reply_json(200, {"ok": True})

    @staticmethod
    def read_screenshot(data):
        return send_screenshots.decode(data.pop("screenshot")) if "screenshot" in data else None

    @staticmethod
    def definitive_refusal(result):
        return (result.get("accepted") is False and not result.get("persisted") and not result.get("dispatched")
                and result.get("reason", {}).get("acceptance_unknown") is False)

    def screenshot_name(self, epoch, request_id):
        # Unpredictable to the client, stable for a submit replay / receipt on this server.
        key = self.server.screenshot_key
        identity = (epoch.lower() + ":" + request_id.lower()).encode("utf-8")
        return hmac.digest(key, identity, "sha256").hex()[:32] + ".png"

    def screenshot_message(self, text):
        # Journeys uses a placeholder of the same byte length before resolving the recipient.
        batch = [(None, b'')]
        return self.attachment_message(text, batch, send_screenshots.artifacts('0' * 32, batch), tagged=True)

    def attachment_lines(self, batch, files):
        lines = []
        for (_, _), (folder, disk_name, _) in zip(batch, files):
            path = os.path.join(self.server.store.dir, folder, disk_name)
            lines.append(threads.file_line(path))
        return lines

    def attachment_notes(self, batch, files):
        return "\n".join(self.attachment_lines(batch, files))

    def attachment_message(self, text, batch, files, *, t3=False, tagged=False):
        if not isinstance(text, str):
            raise Invalid("send text")
        message = self.server.page_message(text, t3=t3, tagged=tagged,
                                           lines=self.attachment_lines(batch, files))
        try:
            if len(message.encode("utf-8")) <= 8192:
                return message
        except UnicodeError:
            pass
        raise send_screenshots.InvalidScreenshot("Over 8192 bytes including attachment paths.")

    def with_attachments(self, epoch, request_id, text, batch, send, refused, *, t3=False, tagged=False):
        """Validate the complete message before writing. Keep files on uncertain delivery."""
        if not batch:
            return send(text)
        key = self.screenshot_name(epoch, request_id)
        files = list(send_screenshots.artifacts(key[:32], batch))
        text = self.attachment_message(text, batch, files, t3=t3, tagged=tagged)
        state = self.server.store.dir
        with self.server.screenshot_lock(key):
            created = send_screenshots.save_batch(state, key[:32], files)
            try:
                result = send(text)
            except Invalid:
                send_screenshots.remove_batch(state, created)
                raise
            if refused(result):
                send_screenshots.remove_batch(state, created)
            return result

    def deliver_attachments(self, data, batch, *, tagged=False):
        self.check_send_payload({**data, "text": "attachment", "version": 1, "op": "submit"})

        def submit(text):
            return self.deliver_message("submit", {**data, "text": text}, attach_bearer=True, tagged=True)

        return self.with_attachments(data["target"]["app_epoch"], data["request_id"], data.get("text", ""),
                                     batch, submit, self.definitive_refusal,
                                     t3=t3code.is_session_id(data["target"]["session_id"]), tagged=tagged)

    @staticmethod
    def send_product(payload):
        try:
            return repoprompt.send_product(payload)
        except ValueError:
            raise Invalid("send payload") from None

    def check_send_payload(self, payload, *, tagged=False):
        try:
            if payload["op"] == "submit":
                payload = {**payload, "text": self.server.page_submit(payload, tagged)}
            if self.server.is_t3_send(payload):
                t3code.check_direct_send(payload)
            else:
                repoprompt.encode_direct_send(repoprompt.strip_send(payload, repoprompt.send_product(payload)))
        except ValueError:
            raise Invalid("send payload") from None

    def deliver_message(self, op, data, *, attach_bearer=False, tagged=False):
        return self.server.deliver_message(op, data, from_page=attach_bearer, tagged=tagged)

    def static_file(self, name, *, inject_send_token=False, transform=None, headers=()):
        path = self.server.static.get(name)
        if not path:
            return self.reply_json(404, {"error": "not found"})
        with open(path, "rb") as handle:
            body = self.server.brand.render(name, handle.read())
        if inject_send_token:
            meta = '<meta name="agents-map-token" content="%s"><meta name="agents-map-page" content="%s">' % (
                self.server.send_token, self.server.page_mark)
            body = body.replace(b"</head>", meta.encode("ascii") + b"</head>", 1)
        if transform:
            body = transform(body)
        self.reply(200, body, CONTENT_TYPES[os.path.splitext(name)[1]], headers)

    def brand_icon(self, name):
        """The active brand profile's icon, from the snapshot taken at start."""
        body = self.server.brand.icons.get(name)
        if not body:
            return self.reply_json(404, {"error": "not found"})
        return self.reply(200, body, "image/png", headers=(
            ("Cross-Origin-Resource-Policy", "same-origin"),
            ("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'; sandbox"),
        ))

    def page_policy(self, *, frame_directive):
        policy = dict(RESPONSE_HEADERS)["Content-Security-Policy"]
        return (("Content-Security-Policy", policy.replace("frame-ancestors 'none'", frame_directive)),)

    def task_image(self, route, query):
        parts = [urllib.parse.unquote(part) for part in route.split("/")]
        params = urllib.parse.parse_qs(query, keep_blank_values=True)
        versions = params.get("v", [])
        status = 404
        slot = "main" if len(parts) == 2 else (parts[2] if len(parts) == 3 and parts[2] in TASK_IMAGE_SLOTS else None)
        if not self.server.demo_mode and len(parts) == 2 and parts[0] == "kept" and not query:
            mime = tasks._IMAGE_TYPES.get(os.path.splitext(parts[1])[1])
            payload = mime and send_screenshots.question_file(self.server.store.dir, parts[1])
            if payload:
                return self.image_response(payload, mime)
        if (not self.server.demo_mode and slot is not None
                and all(tasks.SLUG.fullmatch(part) for part in parts[:2])
                and set(params) == {"v"} and len(versions) == 1 and IMAGE_HASH.fullmatch(versions[0])):
            source, item_id = parts[:2]
            entry = task_entry(self.server.entries(), source)
            image = tasks.task_image_result(entry["collection"], item_id, slot=slot) if entry else None
            if image:
                payload, mime, digest = image
                if digest == versions[0]:
                    return self.image_response(payload, mime)
                status = 409
        return self.reply(status, content_type="text/plain; charset=utf-8",
                          headers=(("Cache-Control", "no-store"),))

    def image_response(self, payload, mime):
        return self.reply(200, payload, mime, headers=(
            ("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'; sandbox"),
            ("Cache-Control", "private, max-age=60"),
        ))

    def task_preview(self, route):
        """A page that an agent wrote, opened from its card. Its scripts run, so three locks keep it from the map and
        the network; each one alone leaves a way out.
        - The sandbox gives it an origin of its own: it cannot read the map, and the map refuses what it asks for.
        - The content policies let it load nothing, and its frame show no other address: it cannot leave with data in a link.
        - Connection-Allowlist also stops what no content policy covers: DNS lookups, early connections and WebRTC.
          Only Chromium knows it, so no other browser gets the page.
        No lock stops what he has Chrome do with a link or form of the page: Option-click or Option-Enter downloads
        its address, with whatever the page put in it, and a Cmd-click opens a tab that fails until he reloads it.
        The page can do neither by itself."""
        def refuse(status, text):
            return self.reply(status, text.encode("utf-8"), "text/plain; charset=utf-8")

        chromium = CHROMIUM.search(self.headers.get("Sec-CH-UA") or "")
        if not chromium or int(chromium.group(1)) < PREVIEW_CHROMIUM:
            return refuse(403, "Open this page in Chrome %d or newer. This browser can't keep it off the network." % PREVIEW_CHROMIUM)
        parts, page = route.split("/"), None
        framed = parts[2:] == ["page"] and self.headers.get("Sec-Fetch-Dest") == "iframe"
        if self.server.demo_mode or not (framed or len(parts) == 2):
            return refuse(404, "This page is no longer there.")
        if parts[0] == "kept" and parts[1].endswith(".html"):
            raw = send_screenshots.question_file(self.server.store.dir, parts[1])
            if raw:
                page = raw, "Open page"
        elif all(tasks.SLUG.fullmatch(part) for part in parts[:2]):
            entry = task_entry(self.server.entries(), parts[0])
            page = tasks.task_preview_result(entry["collection"], parts[1]) if entry else None
        if not page:
            return refuse(404, "This page is no longer there. Its card was closed or its file was removed.")
        payload, title = page
        if framed:
            return self.reply(200, _inject_preview_guard(payload), CONTENT_TYPES[".html"], headers=(
                ("Connection-Allowlist", "()"),
                ("Content-Security-Policy",
                 "sandbox %s; default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; "
                 "style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; "
                 "base-uri 'none'; form-action 'none'; frame-ancestors 'self'" % PREVIEW_SANDBOX),
            ))
        address = "/api/task-preview/%s/%s/page" % tuple(parts)
        return self.reply(200, (PREVIEW_TAB % (html.escape(title), PREVIEW_SANDBOX, address)).encode("utf-8"), CONTENT_TYPES[".html"], headers=(
            ("Cross-Origin-Opener-Policy", "same-origin"),
            ("Content-Security-Policy",
             "default-src 'none'; style-src 'unsafe-inline'; frame-src http://%s%s; "
             "base-uri 'none'; form-action 'none'; frame-ancestors 'none'" % (self.headers["Host"], address)),
        ))

    def graph(self, recent, obfuscate=False):
        status, body, etag, stamp = self.server.collecting.run(
            lambda: self.graph_answer(recent, obfuscate=obfuscate), ("graph", recent, obfuscate), self.client_gone)
        if status != 200:
            return self.reply_json(status, body)
        headers = (("ETag", etag), ("X-Generated", stamp.decode("ascii")))
        if etag_matches(self.headers.get("If-None-Match"), etag):
            self.send_response(304)
            for name, value in (*RESPONSE_HEADERS, *headers):
                self.send_header(name, value)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return None
        body = b'{"generated":' + stamp + (b"}" if body == b"{}" else b"," + body[1:])
        return self.reply(200, body, headers=headers)

    def graph_answer(self, recent, obfuscate=False):
        """(status, body, ETag, snapshot time) for every request that asks for this graph. It reads nothing from
        its own request, and everything after its turn began (see Collecting)."""
        inbox_doc, inbox_ok = self.server.inbox.snapshot_safe()
        watched_keys = self.server.watched_card_keys(inbox_doc["topics"])
        watched_status = {}
        # Errors can disclose file paths; log them only to the terminal.
        try:
            data = graph_document(self.server.collect, recent,
                                  known=self.server.store.known_windows(),
                                  collections_file=self.server.collections_file,
                                  include_journey=bool(self.server.journeys),
                                  stale_routes=not self.server.demo_mode,
                                  closed_ids=self.server.replies.chat_ids(),
                                  watched_keys=watched_keys,
                                  watched_status_out=watched_status, update_status=self.server.updates.status(),
                                  edits=self.server.task_edits())
        except ValueError as error:
            print("collection failed: %r" % error, file=sys.stderr)
            return 503, {"error": "app data is being written; try again"}, None, None
        except Exception as error:  # the server must outlive any unreadable app state
            print("collection failed: %r" % error, file=sys.stderr)
            return 503, {"error": "app data unreadable"}, None, None
        if not inbox_ok:
            data["warnings"] = _cap_graph_warnings(["Inbox state is unreadable."] + data["warnings"])
        try:
            filter_acks(data, self.server.acks.snapshot())
        except OSError as error:
            print("acknowledgment read failed: %r" % error, file=sys.stderr)
            data["warnings"] = _cap_graph_warnings(["Acknowledgments are unreadable."] + data["warnings"])
        data["threads"] = []
        all_rows, decisions = [], {}
        try:
            all_rows, _ = self.server.graph_threads(data, inbox_topics=inbox_doc["topics"], return_all=True)
            attach_replies(data, self.server.threads.marks(), obfuscate=obfuscate)
            if not obfuscate:
                decisions = self.server.threads.decisions()
        except OSError as error:
            print("reply read failed: %r" % error, file=sys.stderr)
            data["warnings"] = _cap_graph_warnings(["Replies are unreadable."] + data["warnings"])
        if obfuscate:
            for field in ("stale_routes", "routed_overrides", "route_targets"):
                data.pop(field, None)
        else:
            _prune_route_items(data)
        inbox_doc, inbox_ok = self.server.sync_inbox(data, all_rows, inbox_doc, inbox_ok)
        if all_rows:
            data["threads"] = self.server.replies.filter_graph_rows(all_rows, inbox=inbox_doc["topics"])
            if self.server.t3 and self.server.t3_source_enabled():
                _, watched_t3 = self.server._inbox_sessions(inbox_doc["topics"])
                want_rows = [{**r, "disposition": inbox_doc["topics"].get(r["topic_id"], {}).get("disposition", "following")}
                             for r in all_rows]
                self.server.t3.want_replies(want_rows, watched=watched_t3)
        elif self.server.t3 and self.server.t3_source_enabled():
            _, watched_t3 = self.server._inbox_sessions(inbox_doc["topics"])
            self.server.t3.want_replies((), watched=watched_t3)
        active_topic_ids = {row["topic_id"] for row in data["threads"] if "topic_id" in row}
        data["inbox"] = {
            "version": inbox_state.SCHEMA_VERSION,
            "revision": inbox_doc["revision"],
            "topics": inbox_state.graph_topics_view(inbox_doc["topics"], active_topic_ids=active_topic_ids, obfuscate=obfuscate),
            "watched_status": watched_status,
        }
        if decisions:
            data["decisions"] = graph_decisions(data, decisions)
        live = not self.server.demo_mode and not data.get("demo")
        if obfuscate or not live:
            for agent in data.get("agents", ()):
                agent.pop("step_key", None)
        if not live:
            for window in data.get("windows", ()):
                for key in ("can_launch", "project_id", "env", "has_open_agent"):
                    window.pop(key, None)
        data["send_hosts"] = {"repoprompt": bool(live and self.server.rpce_can_send()),
                              "minibrain-agent": bool(live and self.server.minibrain_agent_can_send()),
                              "t3code": bool(live and self.server.t3_can_send())}
        data["can_send"] = any(data["send_hosts"].values())
        data["operator_presence"] = self.server.presence_status()
        if live and not obfuscate and self.server.minibrain_auth is not None:
            mb_status = self.server.minibrain_agent_status()
            data["minibrain_agent"] = mb_status
            if mb_status["connected"] and data["send_hosts"]["minibrain-agent"]:
                if queue := self.server.computer_use.graph():
                    data['computer_use'] = queue
                open_agent_wins = {a["ws"] for a in data.get("agents", ()) if not a.get("closed") and not a.get("brain")}
                for window in data.get("windows", ()):
                    if (window.get("host") == repoprompt.MINIBRAIN_AGENT.host
                            and not window.get("closed") and not window.get("brain")):
                        raw_wid = repoprompt.strip_product_prefix(window["id"], repoprompt.MINIBRAIN_AGENT)
                        if repoprompt._send_uuid(raw_wid):
                            window["can_launch"] = True
                            window["project_id"] = raw_wid
                            if window["id"] in open_agent_wins:
                                window["has_open_agent"] = True
        if live and self.server.bridges:
            try:
                data["bridge_mode"], data["bridges"], data["bridge_mutes"] = self.server.bridges.graph(self.server.t3_env())
                if self.server.follows and self.server.follows.ids:
                    data["follow_ids"] = self.server.follows.ids
            except OSError as error:
                print("bridges read failed: %r" % error, file=sys.stderr)
                data["warnings"] = _cap_graph_warnings(["Bridges are unreadable."] + data["warnings"])
        if self.server.journeys:
            data["journeys"] = True
        # The tag covers everything but the snapshot time, so Live polls of an unchanged
        # map get an empty 304 (with the new time in X-Generated).
        generated = data.pop("generated", None)
        body = json.dumps(data, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8")
        etag = '"%s"' % hashlib.blake2b(body, digest_size=16).hexdigest()
        return 200, body, etag, json.dumps(generated).encode("ascii")

    def roadmaps_list(self):
        return self.reply_json(200, self.server.collecting.run(self.roadmaps_answer, "roadmaps", self.client_gone))

    def roadmaps_answer(self):
        if not self.server.collections_file:
            return {"roadmaps": [], "collections": 0, "warnings": []}
        try:
            entries, warnings = tasks.read_registry(self.server.collections_file)
        except Exception as error:
            print("collections registry failed: %r" % error, file=sys.stderr)
            entries, warnings = [], ["Collections registry is unreadable."]
        saved = {}
        try:
            data, brains = _snapshot(self.server.collect, False, self.server.store.known_windows(), saved_tabs=saved)
        except Exception:
            data, brains = {}, []
        entries = all_entries(entries, brains)
        if not entries:
            return {"roadmaps": [], "collections": 0, "warnings": warnings[:20]}
        blocks, notes = tasks.load_collections(entries, _roster(data, entries, saved))
        summaries = [_roadmap_entry_summary(b) for b in blocks if b["has_graph"]]
        return {"roadmaps": summaries, "collections": len(entries), "warnings": (warnings + notes)[:20]}

    def roadmap_one(self, roadmap_id):
        if not self.server.collections_file or not tasks.SLUG.match(roadmap_id):
            return self.reply_json(404, {"error": "not found"})
        try:
            doc = self.server.collecting.run(
                lambda: roadmap_document(self.server.collections_file, roadmap_id, self.server.collect,
                                         known=self.server.store.known_windows()),
                ("roadmap", roadmap_id), self.client_gone)
        except KeyError:
            return self.reply_json(404, {"error": "not found"})
        except ConnectionAbortedError:
            raise
        except Exception as error:
            print("roadmap failed: %r" % error, file=sys.stderr)
            return self.reply_json(500, {"error": "roadmap unavailable"})
        return self.reply_json(200, doc)

    do_GET = do_HEAD = do_PUT = do_POST = do_DELETE = route


def map_server_version(port):
    """Return the X-Agents-Map header value from 127.0.0.1:<port>, or None."""
    request = urllib.request.Request("http://127.0.0.1:%d/" % port, method="HEAD")
    try:
        with urllib.request.urlopen(request, timeout=2) as response:
            return response.headers.get("X-Agents-Map")
    except OSError:
        return None


def map_server_running(port):
    """True when the port is already held by a current-version map server."""
    return map_server_version(port) == SERVER_VERSION


def _launchctl_not_loaded(result):
    text = ((result.stderr or "") + " " + (result.stdout or "")).lower()
    return result.returncode in (3, 113) or any(
        hint in text for hint in ("could not find service", "no such process", "not loaded")
    )


def _run_launchctl(argv):
    return subprocess.run(argv, capture_output=True, text=True, check=False)


def _app_folders(app_support, minibrain_agent_support, must_exist=False):
    """The data folders of RepoPrompt CE and Minibrain Agent: those the user named, else the apps' own.
    Either app can be missing; with `must_exist`, only a folder the user named is an error then."""
    found = []
    for name, named, default in (("RepoPrompt CE", app_support, repoprompt.APP_SUPPORT),
                                 ("Minibrain Agent", minibrain_agent_support, repoprompt.MINIBRAIN_AGENT.app_support)):
        folder = os.path.abspath(os.path.expanduser(named or default))
        if must_exist and named and not os.path.isdir(folder):
            raise SystemExit("%s data folder not found: %s" % (name, folder))
        found.append(folder)
    return tuple(found)


def login_item_plist(
    port=DEFAULT_PORT,
    state_dir=None,
    app_support=None,
    collections_file=None,
    script_path=None,
    python_path=None,
    label=LOGIN_ITEM_LABEL,
    t3_home=None,
    minibrain_agent_support=None,
):
    """Build the launchd plist dict for starting minibrain app at login."""
    py = sys.executable if python_path is None else python_path
    if not py or not os.path.isabs(py):
        raise SystemExit("cannot determine absolute Python path")
    if isinstance(port, bool) or not isinstance(port, int) or not 1 <= port <= 65535:
        raise SystemExit("--port must be between 1 and 65535")
    script = os.path.abspath(os.path.expanduser(script_path or __file__))
    effective_state = os.path.abspath(os.path.expanduser(state_dir or STATE_DIR))
    log_path = os.path.join(effective_state, "server.log")
    argv = [py, "-B", script, "--no-open"]
    if port != DEFAULT_PORT:
        argv += ["--port", str(port)]
    if state_dir:
        argv += ["--state-dir", effective_state]
    if app_support:
        argv += ["--app-support", os.path.abspath(os.path.expanduser(app_support))]
    if minibrain_agent_support:
        argv += ["--minibrain-agent-support", os.path.abspath(os.path.expanduser(minibrain_agent_support))]
    if collections_file:
        argv += ["--collections", os.path.abspath(os.path.expanduser(collections_file))]
    if t3_home:
        argv += ["--t3-home", os.path.abspath(os.path.expanduser(t3_home))]
    return {
        "Label": label,
        "ProgramArguments": argv,
        "RunAtLoad": True,
        "KeepAlive": False,
        # Otherwise launchd throttles the server like a background job, while the page waits for its answers.
        "ProcessType": "Interactive",
        # macOS keeps freed large buffers for the process. After reading large session files that was up to 1 GB.
        "EnvironmentVariables": {"MallocLargeCache": "0"},
        "StandardOutPath": log_path,
        "StandardErrorPath": log_path,
    }


def _login_item_cleanup_commands(domain_target, plist_path):
    return (
        "launchctl bootout " + domain_target,
        "rm -f " + shlex.quote(plist_path),
    )


def _write_plist(plist_path, payload):
    data = plistlib.dumps(payload, fmt=plistlib.FMT_XML)
    parent = os.path.dirname(plist_path)
    os.makedirs(parent, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".minibrain-plist-", dir=parent)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
        os.replace(tmp, plist_path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def login_item_on(
    port=DEFAULT_PORT,
    state_dir=None,
    app_support=None,
    collections_file=None,
    launch_agents_dir=None,
    label=LOGIN_ITEM_LABEL,
    runner=None,
    running_check=None,
    wait_seconds=10.0,
    poll_interval=0.2,
    uid=None,
    script_path=None,
    python_path=None,
    platform=None,
    t3_home=None,
    minibrain_agent_support=None,
):
    """Install (or replace) the macOS login item and wait for it to answer."""
    if (platform or sys.platform) != "darwin":
        raise SystemExit("--login-item is only supported on macOS")
    if isinstance(port, bool) or not isinstance(port, int) or not 1 <= port <= 65535:
        raise SystemExit("--port must be between 1 and 65535")
    launch_agents_dir = LAUNCH_AGENTS_DIR if launch_agents_dir is None else launch_agents_dir
    runner = _run_launchctl if runner is None else runner
    use_default_check = running_check is None
    running_check = map_server_running if use_default_check else running_check
    effective_state = _check_state_dir(state_dir or STATE_DIR, forbidden=(
        *_app_folders(app_support, minibrain_agent_support, must_exist=True), HERE))
    payload = login_item_plist(
        port=port,
        state_dir=state_dir,
        app_support=app_support,
        collections_file=collections_file,
        script_path=script_path,
        python_path=python_path,
        label=label,
        t3_home=t3_home,
        minibrain_agent_support=minibrain_agent_support,
    )
    uid = os.getuid() if uid is None else uid
    domain = "gui/%d" % uid
    domain_target = "%s/%s" % (domain, label)
    plist_path = os.path.join(os.path.abspath(os.path.expanduser(launch_agents_dir)), label + ".plist")
    url = "http://127.0.0.1:%d/" % port

    def _fail_if_port_busy():
        if use_default_check:
            ver = map_server_version(port)
            if ver is not None and ver != SERVER_VERSION:
                raise SystemExit(
                    "An older minibrain Map (version %s) is running at %s. Stop it first, then rerun --login-item on."
                    % (ver, url)
                )
            if ver == SERVER_VERSION:
                raise SystemExit(
                    "A map is already running at %s. Stop it first (--login-item off or Ctrl-C), then rerun --login-item on."
                    % url
                )
        elif running_check(port):
            raise SystemExit(
                "A map is already running at %s. Stop it first (--login-item off or Ctrl-C), then rerun --login-item on."
                % url
            )

    if not os.path.lexists(plist_path):
        _fail_if_port_busy()
    bootout = runner(["launchctl", "bootout", domain_target])
    if bootout.returncode != 0 and not _launchctl_not_loaded(bootout):
        detail = (bootout.stderr or bootout.stdout or "").strip() or ("exit %d" % bootout.returncode)
        raise SystemExit("Could not stop existing login item: " + detail)
    if bootout.returncode == 0:
        deadline = time.monotonic() + min(2.0, wait_seconds)
        still_up = (lambda: map_server_version(port) is not None) if use_default_check else (lambda: running_check(port))
        while still_up() and time.monotonic() < deadline:
            time.sleep(poll_interval)
    _fail_if_port_busy()

    os.makedirs(effective_state, exist_ok=True)
    _write_plist(plist_path, payload)
    boot = runner(["launchctl", "bootstrap", domain, plist_path])
    if boot.returncode != 0:
        try:
            os.unlink(plist_path)
        except OSError:
            pass
        detail = (boot.stderr or boot.stdout or "").strip() or ("exit %d" % boot.returncode)
        raise SystemExit("Could not load login item: " + detail)

    deadline = time.monotonic() + wait_seconds
    answered = running_check(port)
    while not answered and time.monotonic() < deadline:
        time.sleep(poll_interval)
        answered = running_check(port)
    if not answered:
        runner(["launchctl", "bootout", domain_target])
        try:
            os.unlink(plist_path)
        except OSError:
            pass
        raise SystemExit(
            "minibrain app did not answer at %s within %ds; login item removed. Log: %s"
            % (url, int(round(wait_seconds)), payload["StandardOutPath"])
        )

    cmd_bootout, cmd_rm = _login_item_cleanup_commands(domain_target, plist_path)
    print("minibrain app starts at login: %s" % url)
    print("Plist: %s" % plist_path)
    print("Log: %s" % payload["StandardOutPath"])
    print("Cleanup if the app folder is deleted:")
    print("  %s" % cmd_bootout)
    print("  %s" % cmd_rm)
    return plist_path


def login_item_off(
    launch_agents_dir=None,
    label=LOGIN_ITEM_LABEL,
    runner=None,
    uid=None,
    platform=None,
):
    """Stop and remove the macOS login item; succeeds if nothing was installed."""
    if (platform or sys.platform) != "darwin":
        raise SystemExit("--login-item is only supported on macOS")
    launch_agents_dir = LAUNCH_AGENTS_DIR if launch_agents_dir is None else launch_agents_dir
    runner = _run_launchctl if runner is None else runner
    uid = os.getuid() if uid is None else uid
    domain_target = "gui/%d/%s" % (uid, label)
    plist_path = os.path.join(os.path.abspath(os.path.expanduser(launch_agents_dir)), label + ".plist")

    bootout = runner(["launchctl", "bootout", domain_target])
    unloaded = bootout.returncode == 0
    if bootout.returncode != 0 and not _launchctl_not_loaded(bootout):
        detail = (bootout.stderr or bootout.stdout or "").strip() or ("exit %d" % bootout.returncode)
        raise SystemExit("Could not stop login item: " + detail)

    removed = False
    if os.path.lexists(plist_path):
        try:
            os.unlink(plist_path)
            removed = True
        except OSError as error:
            raise SystemExit("Could not remove plist %s: %s" % (plist_path, error)) from None

    if unloaded or removed:
        print("Login item stopped and removed (plist: %s)." % plist_path)
    else:
        print("No login item installed (%s)." % plist_path)
    return unloaded or removed


def _brain_directory(path):
    brain = os.path.realpath(os.path.expanduser(path))
    if not os.path.isdir(brain):
        raise SystemExit("--brain must be an existing directory")
    return brain


def _registration_slug(value):
    return re.sub(r"[^a-z0-9]+", "-", value.lower()).strip("-")


def _exact_link(roster, agent_id):
    """The link that names this open agent and no other one, or None. A T3 Code card may be old: then it names nobody."""
    agent = next((a for a in roster.open if a["id"] == agent_id), None)
    if not agent or not agent.get("tab") or agent.get("host") == t3code.HOST and agent.get("stale"):
        return None
    link = _workspace_open_link(agent)
    return link if link and roster.linked(link) == agent_id else None


def _agent_lines(data, ids):
    """A line for each of these agents, with what tells it from another one of its name."""
    windows = {window["id"]: window.get("name") for window in data.get("windows", [])}
    return ["  %s | %s | %s | %s | %s" % (
        agent.get("name") or "Untitled", windows.get(agent.get("ws")) or "no project",
        bridge.HOST_NAMES[agent.get("host") or repoprompt.REPOPROMPT_CE.host], agent["id"], _workspace_open_link(agent) or "no link")
        for agent in data.get("agents", []) if agent["id"] in ids]


def _replace_registry(path, raw):
    replace_json(path, raw, tasks.MAX_REGISTRY_BYTES, prefix=".collections-",
                 too_large="Collections registry would be too large.")


def _repair_registry(path, ids, expected, live_link):
    """Set `lane-link` on exactly these registry entries, all or none, under the registry lock.

    `live_link(entries)` returns the new link, or None when any of these entries is not stale now.
    Returns the updated ids, or None when that happens, or when any entry is gone or its link is no longer
    the one the caller saw, as `expected(link)` tells. Raises ValueError (fixed texts) for an unusable
    registry, and whatever `live_link` raises."""
    registry_path = os.path.abspath(os.path.expanduser(path))
    with locked_path(registry_path) as real:
        try:
            with open(real, "rb") as handle:
                payload = handle.read(tasks.MAX_REGISTRY_BYTES + 1)
        except FileNotFoundError:
            return None
        if len(payload) > tasks.MAX_REGISTRY_BYTES:
            raise ValueError("Collections registry is too large.")
        try:
            raw = json.loads(payload.decode("utf-8"))
        except (ValueError, RecursionError):
            raise ValueError("Collections registry is unreadable.") from None
        entries, warnings = tasks.read_registry_result(registry_path, missing_ok=False, raw=raw)
        raw_entries = raw if isinstance(raw, list) else raw.get("collections") if isinstance(raw, dict) else None
        if entries is None or warnings or not isinstance(raw_entries, list) or len(raw_entries) != len(entries):
            raise ValueError("Collections registry contains invalid entries.")
        index = {entry["id"]: i for i, entry in enumerate(entries)}
        if any(cid not in index or not expected(entries[index[cid]]["lane_link"]) for cid in ids):
            return None
        link = live_link(entries)
        if link is None:
            return None
        for cid in ids:
            raw_entries[index[cid]]["lane-link"] = link
        _replace_registry(real, raw)
    return list(ids)


def _has_both_ack_folders(parent):
    return all(os.path.lexists(os.path.join(parent, folder)) for folder in tasks.ACK_COLLECTION_FOLDERS)


def _legacy_repoint_matches(entries, collection):
    if os.path.basename(collection) != tasks.ACK_COLLECTION_FOLDER:
        return []
    legacy = os.path.join(os.path.dirname(collection), tasks.LEGACY_ACK_COLLECTION_FOLDER)
    if os.path.lexists(legacy):
        return []
    return [i for i, e in enumerate(entries)
            if os.path.realpath(e["collection"]) == legacy and not os.path.lexists(e["collection"])]


def _merge_registration(path, collection, cid, title, lane, link, target_sid, owner, *, explicit_id, explicit_title, local=False):
    """Merge only an exact match or a new entry, under a stable sidecar lock. `owner(entry)`: where a registered
    collection leads now (see routing.Route)."""
    # Keep the caller's registry pathname for relative collection paths; use the
    # physical file for the lock and atomic replacement, even through an alias.
    registry_path = os.path.abspath(os.path.expanduser(path))
    with locked_path(registry_path) as path:
        try:
            with open(path, "rb") as handle:
                payload = handle.read(tasks.MAX_REGISTRY_BYTES + 1)
            if len(payload) > tasks.MAX_REGISTRY_BYTES:
                raise Invalid("Collections registry is too large.")
            raw = json.loads(payload.decode("utf-8"))
        except FileNotFoundError:
            raw = {"version": 1, "collections": []}
        entries, warnings = tasks.read_registry_result(registry_path, missing_ok=True, raw=raw)
        if entries is None or warnings:
            raise Invalid("; ".join(warnings))
        if isinstance(raw, list):
            raw_entries = raw
        elif (isinstance(raw, dict) and type(raw.get("version")) is int
              and raw["version"] == 1 and isinstance(raw.get("collections"), list)):
            raw_entries = raw["collections"]
        else:
            raise Invalid("Collections registry ignored: bad header.")
        if len(raw_entries) != len(entries):
            raise Invalid("Collections registry contains invalid entries.")
        if os.path.basename(collection) in tasks.ACK_COLLECTION_FOLDERS and _has_both_ack_folders(os.path.dirname(collection)):
            raise Invalid("Both %s and %s exist in the same folder; consolidate both into %s first." % (
                tasks.ACK_COLLECTION_FOLDER, tasks.LEGACY_ACK_COLLECTION_FOLDER, tasks.ACK_COLLECTION_FOLDER))
        match = next((i for i, e in enumerate(entries)
                      if os.path.realpath(e["collection"]) == collection), None)
        repointing = False
        if match is None:
            legacy_matches = _legacy_repoint_matches(entries, collection)
            if len(legacy_matches) == 1:
                match, repointing = legacy_matches[0], True
        pure_repoint = repointing and not local and lane is None and link is None
        if local and os.path.basename(collection) in folders.AUTO_COLLECTIONS and not repointing:
            raise Invalid("This collection is discovered in a watched folder and routes to folder cards; no registration is needed. Use --check-collections --brain to verify its route.")
        if not local and lane is None and link is None and not pure_repoint:
            raise Invalid("Provide a non-empty --lane or --lane-link.")
        if match is not None:
            existing = entries[match]
            if os.path.islink(existing["collection"]):
                raise Invalid("Existing collection registration points to a symlink; refusing to modify it.")
            if explicit_id and existing["id"] != cid:
                raise Invalid("Collection path already registered under a different id.")
            cid = existing["id"]
            moved = link is not None and existing["lane_link"] and link != existing["lane_link"]
            if (lane is not None and lane != existing["lane"]) or (explicit_title and title != existing["title"]) or moved:
                raise Invalid("Existing collection registration conflicts with requested fields." + (
                    " New session of the same agent? Run --relink %s --lane-link %s --brain DIR." % (
                        shlex.quote(existing["lane_link"]), shlex.quote(link))
                    if moved and owner(existing).agent in (None, target_sid) else ""))
            if not local and not pure_repoint:
                now = owner(existing)
                # The one agent of that name may be in a window that doesn't show this brain: its link settles that.
                settles = link is not None and not existing["lane_link"] and now.fits == (target_sid,)
                if now.agent != target_sid and not settles:
                    raise Invalid("Existing collection destination is different or unresolved; refusing to retarget.")
            fill_link = link is not None and not existing["lane_link"]
            if repointing or fill_link:
                if repointing:
                    raw_entries[match]["collection"] = collection
                if fill_link:
                    raw_entries[match]["lane-link"] = link
                _replace_registry(path, raw)
                existing = dict(existing,
                                **({"collection": collection} if repointing else {}),
                                **({"lane_link": link} if fill_link else {}))
                entries[match] = existing
                return ("repointed" if repointing else "updated"), existing, entries
            return "already registered", existing, entries
        if not tasks.SLUG.fullmatch(cid) or cid in tasks.RESERVED_IDS:
            raise Invalid("Invalid collection id; pass --id with a unique slug.")
        if any(e["id"] == cid for e in entries):
            raise Invalid("Collection id already registered for a different path.")
        if len(entries) >= tasks.MAX_COLLECTIONS:
            raise Invalid("Collections registry is full.")
        entry = {"id": cid, "collection": collection, "title": title}
        if lane is not None:
            entry["lane"] = lane
        if link is not None:
            entry["lane-link"] = link
        raw_entries.append(entry)
        _replace_registry(path, raw)
        normalized = dict(id=cid, collection=collection, title=title, lane=lane or "", lane_link=link or "")
        return "registered", normalized, entries + [normalized]


def register_collection(args, collect):
    brain = _brain_directory(args.brain)
    collection = os.path.abspath(os.path.expanduser(args.register))
    if os.path.islink(collection) or not os.path.isdir(collection):
        raise SystemExit("--register must be an existing non-symlink directory")
    collection = os.path.realpath(collection)
    name = os.path.basename(collection)
    owned, _, cut = folders.inspect_collections(brain, all_collections=True)
    if cut:
        raise SystemExit("Could not inspect all collections in --brain; registration not changed.")
    if collection not in owned:
        raise SystemExit("--register must be a collection.<name> directory inside --brain or a non-brain folder directly inside it")
    suffix = name[len("collection."):]
    brain_name = os.path.basename(brain)
    is_ack = name in tasks.ACK_COLLECTION_FOLDERS
    if is_ack and _has_both_ack_folders(os.path.dirname(collection)):
        raise SystemExit("Both %s and %s exist in the same folder; consolidate both into %s first." % (
            tasks.ACK_COLLECTION_FOLDER, tasks.LEGACY_ACK_COLLECTION_FOLDER, tasks.ACK_COLLECTION_FOLDER))
    cid = args.id if args.id is not None else "%s-%s" % (
        _registration_slug(brain_name),
        "acknowledgments" if name == tasks.LEGACY_ACK_COLLECTION_FOLDER else _registration_slug(suffix))
    if args.id is not None and (not tasks.SLUG.fullmatch(cid) or cid in tasks.RESERVED_IDS):
        raise SystemExit("Invalid --id; use a unique slug other than default.")
    title = tasks._clean_text(args.title if args.title is not None else
                             "%s %s" % (brain_name.replace("-", " ").replace("_", " ").title(),
                                        "FYIs" if is_ack else suffix), 80)
    if not title:
        raise SystemExit("--title must not be empty")
    lane = args.lane.strip() if args.lane is not None else None
    link = args.lane_link.strip() if args.lane_link is not None else None
    if (lane is not None and tasks._clean_text(lane, 80) != lane
            or link is not None and tasks._clean_text(link, 512) != link):
        raise SystemExit("Invalid or overlong --lane or --lane-link.")
    if (lane is not None and not lane) or (link is not None and not link):
        raise SystemExit("Provide a non-empty --lane or --lane-link.")
    entry = {"id": cid, "collection": collection, "lane": lane or "", "lane_link": ""}

    def look(recent):
        """(graph document, brains, Roster, ID of the agent that --lane or --lane-link names, or None)"""
        saved = {}
        data, brains = _snapshot(collect, recent, saved_tabs=saved)
        # No stand-in app: a new link names its own.
        roster = routing.Roster(data.get("agents", []), all_entries(tasks.read_registry(args.collections)[0], brains), saved)
        return data, brains, roster, roster.linked(link) if link is not None else roster.owner(entry).agent

    try:
        active_recent, _ = _saved_recent_setting(args.state_dir)
        snapshot, brains, roster, target_sid = look(active_recent)
        registered_entries, reg_warnings = tasks.read_registry_result(args.collections, missing_ok=True)
        if registered_entries is None or reg_warnings:
            raise Invalid("; ".join(reg_warnings))
        exact_registered = any(os.path.realpath(e["collection"]) == collection for e in registered_entries)
        repoint_ready = not exact_registered and len(_legacy_repoint_matches(registered_entries, collection)) == 1
        if any(found.path == brain and own for found, own in brains):
            if name in folders.AUTO_COLLECTIONS and not repoint_ready:
                raise Invalid("This collection is discovered in a watched folder and routes to folder cards; no registration is needed. Use --check-collections --brain to verify its route.")
            if lane is not None or link is not None:
                raise Invalid("This watched brain routes by each record's lane. Omit --lane and --lane-link when registering its collection.")
            status, entry, _ = _merge_registration(
                args.collections, collection, cid, title, None, None, None, None,
                explicit_id=args.id is not None, explicit_title=args.title is not None, local=True)
            data = graph_document(collect, active_recent, collections_file=args.collections)
            data["collections"] = [block for block in data["collections"] if block["id"] == entry["id"]]
            print("%s: %s" % (status, entry["id"]))
            print(format_collection_routes(data))
            return
        agents = roster.open
        if not (lane or link):
            if not repoint_ready:
                raise Invalid("Provide a non-empty --lane or --lane-link.")
            status, entry, entries = _merge_registration(
                args.collections, collection, cid, title, None, None, None, None,
                explicit_id=args.id is not None, explicit_title=args.title is not None)
            blocks, warnings = tasks.load_collections(entries, roster)
            matching = [b for b in blocks if b["id"] == entry["id"]]
            routes = format_collection_routes({"collections": matching, "agents": agents, "warnings": warnings})
            owner_sid = matching[0].get("owner_id") if matching else None
            owner_agent = next((a for a in agents if a["id"] == owner_sid), None) if owner_sid else None
            print("%s: %s -> %s (%s)" % (status, entry["id"], owner_agent.get("name") or owner_sid, owner_sid)
                  if owner_agent else "%s: %s" % (status, entry["id"]))
            print(routes)
            return
        if target_sid is None:
            if not active_recent:
                alternate_sid = look(True)[3]
                if alternate_sid and not any(a["id"] == alternate_sid for a in agents):
                    raise Invalid('Target session is hidden under the map\'s current "recent hidden" setting.')
            found = roster.route(entry, lane or "", link or "")
            if found.why == routing.HIDDEN:
                raise Invalid("That agent is open, but not on the map, as it has been quiet. Run this again once it is active.")
            candidates = _agent_lines(snapshot, [found.agent] if found.agent else found.fits)
            if link is not None:
                raise Invalid("\n".join(["--lane-link must resolve to a unique open session." + " Candidates:" * bool(candidates), *candidates]))
            raise Invalid("\n".join([{
                routing.AMBIGUOUS: "--lane fits several open agents. Pass the --lane-link of the right one:",
                routing.ELSEWHERE: "No open agent of this --lane is known to be in this brain. Pass the --lane-link of the right one:",
            }.get(found.why, "No open agent has this --lane. Pass its exact name, or --lane-link."), *candidates]))
        target = next(a for a in agents if a["id"] == target_sid)
        if link is not None:
            query = urllib.parse.parse_qs(urllib.parse.urlsplit(link).query, keep_blank_values=True)
            if "tab_id" in query and (len(query["tab_id"]) != 1 or not query["tab_id"][0].strip()
                    or query["tab_id"][0].strip().lower() != (target.get("tab") or "").strip().lower()):
                raise Invalid("--lane-link tab_id does not match the target session.")
            if lane is not None and not routing.lane_fits(lane, target.get("name"), tasks._is_ack_entry(entry)):
                raise Invalid("--lane does not match the --lane-link session.")
            if target.get("host") == t3code.HOST:
                link = target["open_url"]   # the short form opens nothing in T3 Code
        status, entry, entries = _merge_registration(
            args.collections, collection, cid, title, lane, link, target_sid, roster.owner,
            explicit_id=args.id is not None, explicit_title=args.title is not None)
    except (OSError, ValueError, RecursionError) as error:
        raise SystemExit(str(error)) from None
    blocks, warnings = tasks.load_collections(entries, roster)
    matching = [b for b in blocks if b["id"] == entry["id"]]
    routes = format_collection_routes({"collections": matching, "agents": agents, "warnings": warnings})
    if not matching or matching[0].get("owner_id") != target_sid:
        print(routes)
        raise SystemExit("Collection registration destination could not be verified; inspect the route before recording an FYI.")
    print("%s: %s -> %s (%s)" % (status, entry["id"], target.get("name") or target_sid, target_sid))
    print(routes)


def relink_collections(args, collect):
    """--relink: lead an agent's collections in --brain from its old session to its new one, or only say what would
    change. The registry alone changes. An open record that itself links to the old session is listed: what the user
    acknowledged or answered belongs to its exact text, so a new link would bring it back."""
    brain, old = _brain_directory(args.brain), routing.session_of(args.relink)
    try:
        if not old:
            raise Invalid("--relink must be the old session's deep link or ID.")
        registered, warnings = tasks.read_registry_result(args.collections, missing_ok=False)
        if registered is None:
            raise Invalid("; ".join(warnings))
        owned, _, cut = folders.inspect_collections(brain, {tasks._canonical_path(e["collection"]) for e in registered})
        if cut:
            raise Invalid("Could not inspect all collections in --brain.")
        saved, records = {}, []
        data, brains = _snapshot(collect, True, saved_tabs=saved)
        entries = all_entries(registered, brains)
        roster = routing.Roster(data.get("agents", []), entries, saved)   # no stand-in app: a new link names its own
        target = roster.linked(args.lane_link)
        link = _exact_link(roster, target)
        if not link:
            raise Invalid("--lane-link must resolve to a unique open session.")
        inside = set(_brain_paths(brain, entries, owned).values())
        linked = [e for e in entries if e["id"] in inside and e["lane_link"] and not e.get("scope")]
        mine = [e for e in linked if routing.session_of(e["lane_link"]) == old
                and (args.lane is None or e["lane"].lower() == args.lane.strip().lower())]
        if not mine:
            raise Invalid("\n".join(["No collection of this brain has that link%s. It has:" % (" and --lane" * (args.lane is not None)),
                                     *("  %s | %s | %s" % (e["id"], e["lane"] or "no lane", e["lane_link"]) for e in linked)]))
        lanes = {e["lane"].lower(): e["lane"] or '""' for e in reversed(mine)}
        if len(lanes) > 1:
            raise Invalid("That link has several lanes. Pass one as --lane: %s" % ", ".join(sorted(lanes.values())))
        lane, name = mine[0]["lane"], next(a.get("name") for a in roster.open if a["id"] == target)
        doubt = ('"%s" fits neither the lane "%s" nor the old session\'s name.' % (name, lane)
                 if not any(routing.lane_fits(known, name) for known in (lane, roster.called(old)))
                 else 'That "%s" works in another brain.' % name if roster.elsewhere(target, old) else "")
        if doubt and args.lane is None:
            raise Invalid("%s If it is the same agent, pass --lane %s." % (doubt, shlex.quote(lane)))
        tasks.load_collections(entries, roster, link_refs=records)
        if not args.dry_run and not _repair_registry(
                args.collections, [e["id"] for e in mine], lambda raw: routing.session_of(raw) == old, lambda _: link):
            raise Invalid("The registry changed meanwhile. Run this again.")
    except (OSError, ValueError, RecursionError) as error:
        raise SystemExit("%s\nNothing was changed." % error) from None
    for entry in mine:
        print("%s: %s (%s) -> %s (%s)" % ("would relink" if args.dry_run else "relinked", entry["id"], entry["lane"] or "no lane", name, target))
    if any(routing.address(item)[:2] == old and not item.get("closed") for item in (*roster.open, *saved.get("sessions", ()))):
        print("note: the old session is still open")
    for ref in records:
        if ref["source"] in inside and routing.session_of(ref["lane_link"]) == old:
            print("still links to the old session: %s/%s" % (ref["source"], ref["id"]))


def _brain_paths(brain, entries, owned):
    owned = set(owned)
    parents = {brain, *(os.path.dirname(p) for p in owned)}
    paths = {}
    for entry in entries:
        path = tasks._canonical_path(entry["collection"])
        owner = entry.get("brain_path")
        if owner == brain or (owner is None and (path in owned or os.path.dirname(path) in parents)):
            paths[path] = entry["id"]
    return paths


def report_scoped_acks(blocks, paths, state_dir):
    # A registry ID alone can give a non-inbox collection the acknowledgment role.
    inboxes = {cid for path, cid in paths.items()
               if os.path.basename(path) in tasks.ACK_COLLECTION_FOLDERS and tasks.SLUG.fullmatch(cid)}
    if not inboxes:
        return
    try:
        acks = AckStore(os.path.expanduser(state_dir), memory_only=False).snapshot(strict_version=True)
    except OSError:
        print('warning: could not read app acknowledgments')
        return
    for block in blocks:
        if block['id'] not in inboxes or block.get('role') != 'acknowledgment':
            continue
        for item in block['items']:  # Current open records only; leave route counts intact.
            if not tasks.SLUG.fullmatch(item['id']):
                continue
            ref = block['id'] + '/' + item['id']
            ack = acks.get(ref)
            if not isinstance(ack, dict) or not item.get('content_hash') or ack.get('hash') != item['content_hash']:
                continue
            stamp = ack.get('acked_at')
            if isinstance(stamp, str) and stamp.strip():
                print(f'notice: app acknowledgment for {ref}; review the open record for closure')


HINT_WORDS = 90   # a decision card with more visible text than this is slow to read without something to look at


def _card_words(item):
    """How many words a decision card shows."""
    texts = [item.get(key) for key in ("title", "now_reason", "summary", "next", "impact", "continuing")]
    for key, fields in (("choices", ("label", "note")), ("checks", ("label", "meta")), ("metrics", ("value", "label"))):
        texts += [part.get(field) for part in item.get(key) or () for field in fields]
    return sum(len(text.split()) for text in texts if text)


def _shows_something(item):
    """Whether a card has a picture, a table or a page to open."""
    return bool(item.get("image") or item.get("prev_image") or item.get("table") or item.get("preview")
                or any(choice.get("image") for choice in item.get("choices") or ()))


def _hint_refs(refs):
    return ", ".join(refs[:5]) + (f" and {len(refs) - 5} more" if len(refs) > 5 else "")


def hard_to_read(blocks):
    """One line for each collection with decisions that wait for the user in long text alone."""
    lines = []
    for block in blocks:
        if block.get("role") == "acknowledgment" or not tasks.SLUG.fullmatch(block["id"]):
            continue
        # Now and Backlog hold what the user can decide today; the rest waits for others.
        refs = [block["id"] + "/" + item["id"] for item in block["items"]
                if item.get("tier") in ("now", "later") and tasks.SLUG.fullmatch(item["id"])
                and _card_words(item) > HINT_WORDS and not _shows_something(item)]
        if refs:
            lines.append("hint: long text without a picture or table: " + _hint_refs(refs))
    return lines


def long_summaries(blocks):
    """Flag long summaries on decisions and FYIs waiting for the user."""
    lines = []
    for block in blocks:
        if not tasks.SLUG.fullmatch(block["id"]):
            continue
        fyi = block.get("role") == "acknowledgment"
        limit = 20 if fyi else 35
        refs = []
        for item in block["items"]:
            waiting = item.get("state") == "awaiting-user" if fyi else item.get("tier") in ("now", "later")
            if waiting and tasks.SLUG.fullmatch(item["id"]) and len((item.get("summary") or "").split()) > limit:
                refs.append(block["id"] + "/" + item["id"])
        if refs:
            lines.append(f"hint: long summary (>{limit} words): {_hint_refs(refs)}")
    return lines


def report_answers(blocks, state_dir):
    """Which open records have an answer or dismissal for the version they show now."""
    try:
        log = threads.ThreadLog(os.path.expanduser(state_dir))
        marks, edits = log.marks(), log.edits()
    except OSError:
        print('warning: could not read app answers')
        return
    for block in blocks:
        for item in block['items']:
            ref = block['id'] + '/' + item['id']
            mark = current_reply(item, marks.get(ref), edits.get(ref))
            if mark and mark['kind'] != 'ask':
                if mark['kind'] == 'dismissal':
                    print(f'notice: app dismissal for {ref}; user dismissed this without answering (no approval); read --answers {ref} and review for closure')
                else:
                    print(f'notice: app answer for {ref}; read it with --answers {ref}, then update the record')


def print_answers(args):
    """--answers: what the user sent about one card. It reads the record, the registry and that card's own file."""
    state_dir = os.path.expanduser(args.state_dir or STATE_DIR)
    source, _, item = args.answers.rpartition("/")
    if args.brain is None and not source:
        raise SystemExit("--answers needs --brain, or an ID in the form <collection>/<id>")
    registered, notes = tasks.read_registry(args.collections or os.path.join(state_dir, "collections.json"))
    found = folders.scan(folders.read_folders(os.path.join(state_dir, folders.FILE_NAME))[0]).brains
    entries = all_entries(registered, [(brain, False) for brain in found])
    sources = {source}
    if not source:
        brain = _brain_directory(args.brain)
        owned = folders.inspect_collections(brain, {tasks._canonical_path(entry["collection"]) for entry in registered})[0]
        sources = set(_brain_paths(brain, entries, owned).values())
        if not sources:
            raise SystemExit("\n".join([*notes, "No collection of this brain is on the map."]))
    links = [link for entry in entries if entry["id"] in sources
             for link in (entry["lane_link"], tasks.record_link(entry["collection"], item))]
    sessions = [":".join(session) for session in map(routing.session_of, links) if session]
    try:
        doc = threads.ThreadLog(state_dir).read()
        if doc is None:
            raise SystemExit("No record of answers in this state folder: start the app once, or pass its --state-dir.")
        messages = threads.answers(doc["entries"], item, sources, sessions)
    except OSError:
        raise SystemExit("The record of answers is unreadable.") from None
    except ValueError as error:
        raise SystemExit(str(error)) from None
    print(threads.printed(item, messages))


def lanes_unlike_names(data):
    """One line for each lane whose collections lead to an agent by link alone: its name doesn't fit the lane, so
    nothing leads there any more once the agent has a new session."""
    names, found = {a["id"]: a.get("name") for a in data.get("agents", []) if not a.get("brain")}, {}
    for block in data.get("collections", []):
        lane, name = block.get("lane"), names.get(block.get("owner_id"))
        if lane and name and tasks.SLUG.fullmatch(block["id"]) and not routing.lane_fits(
                lane, name, block.get("role") == "acknowledgment"):
            found.setdefault((lane, name), []).append(block["id"])
    return ['hint: lane "%s" doesn\'t fit its agent\'s name "%s": %s' % (lane, name, ", ".join(ids))
            for (lane, name), ids in found.items()]


def print_collection_hints(data, text_hints):
    blocks = data.get("collections", [])
    for line in (*hard_to_read(blocks), *long_summaries(blocks), *lanes_unlike_names(data),
                 *tasks.collection_hints(blocks, text_hints=text_hints)):
        print(line)


def in_progress_hint(blocks):
    """One reminder for this brain, using the task order and effective lanes already on the Map."""
    active = [(block, item) for block in blocks
              if block.get("role") != "acknowledgment" and tasks.SLUG.fullmatch(block["id"])
              for item in block["items"] if item["state"] == "in-progress" and tasks.SLUG.fullmatch(item["id"])]
    if not active:
        return ""
    qualify = len({block["id"] for block, _ in active}) > 1
    groups = {}
    for block, item in active[:10]:
        lane = item.get("lane") or ""
        # A record's own link can route away from the group whose lane it inherited.
        inherited_elsewhere = lane == block.get("lane") and item.get("agent") != block.get("owner_id")
        if (inherited_elsewhere or len(lane) > 80 or not lane.isprintable()
                or any(c in lane for c in ("/", "\\", "|", "[path]"))):
            lane = ""
        ref = (block["id"] + "/" if qualify else "") + item["id"]
        groups.setdefault(lane, []).append(ref)
    parts = [(f"({lane}) " if lane else "") + "· " + ", ".join(refs) for lane, refs in groups.items()]
    more = f", +{len(active) - 10} more" if len(active) > 10 else ""
    return "hint: In progress " + " | ".join(parts) + more


def check_brain_collections(brain, entries, inspection, cur_data, alt_data, active_recent, from_state,
                            *, state_dir=None, text_hints=False):
    owned, invalid, cut = inspection
    paths = _brain_paths(brain, entries, owned)
    registered_entries = [e for e in entries if not e.get("auto_discovered")]
    registered_paths = {tasks._canonical_path(e["collection"]) for e in registered_entries}
    missing = list(invalid)
    ack_parents = sorted({
        os.path.dirname(path) for path in (*owned, *invalid)
        if os.path.basename(path) in tasks.ACK_COLLECTION_FOLDERS
    })
    conflicts = [parent for parent in ack_parents if _has_both_ack_folders(parent)]
    for path in sorted(invalid):
        print("INVALID: %s (symlink)" % os.path.relpath(path, brain))
    for parent in conflicts:
        place = "brain root" if parent == brain else os.path.relpath(parent, brain)
        print("CONFLICT: both %s and %s exist in %s; consolidate into %s" % (
            tasks.ACK_COLLECTION_FOLDER, tasks.LEGACY_ACK_COLLECTION_FOLDER, place, tasks.ACK_COLLECTION_FOLDER))
    for path in sorted(set(owned) - paths.keys()):
        missing.append(path)
        print("UNREGISTERED: " + os.path.relpath(path, brain))
    repoint_needed = [
        path for path in sorted(set(owned) - registered_paths)
        if os.path.basename(path) == tasks.ACK_COLLECTION_FOLDER
        and len(_legacy_repoint_matches(registered_entries, path)) == 1
    ]
    for path in repoint_needed:
        print("hint: %s was renamed to %s; run --register %s --brain %s" % (
            tasks.LEGACY_ACK_COLLECTION_FOLDER, tasks.ACK_COLLECTION_FOLDER,
            shlex.quote(path), shlex.quote(brain)))
    if cut:
        print("Could not inspect all collections in brain.")
    if not paths and not missing and not conflicts and not repoint_needed and not cut:
        print("No collections found in brain.")
        return
    ids = set(paths.values())
    for data in (cur_data, alt_data):
        data["collections"] = [b for b in data.get("collections", []) if b["id"] in ids]
    if paths:
        print(format_collection_routes(cur_data, alt_data=alt_data, active_recent=active_recent, from_state=from_state))
    blocks = cur_data["collections"]
    if state_dir is not None:
        report_scoped_acks(blocks, paths, state_dir)
        report_answers(blocks, state_dir)
    print_collection_hints(cur_data, text_hints)
    reminder = in_progress_hint(blocks)
    if reminder:
        try:
            print(reminder)
        except UnicodeEncodeError:  # A plain-text pipe must not turn a hint into a failed check.
            print(reminder.replace("·", "-").encode("ascii", "backslashreplace").decode("ascii"))
    discovered = {e["id"] for e in entries if e.get("auto_discovered")}
    failed = cut or missing or conflicts or repoint_needed or ids - {b["id"] for b in blocks} or any(
        any(not item.get("agent") for item in b["items"]) if b["items"] else b["id"] not in discovered and not b.get("owner_id")
        for b in blocks)
    if failed:
        raise SystemExit(1)


# ---------------------------------------------------------------- moving to Minibrain Agent

def _minibrain_agent_ids(base, other_base):
    """(workspace ids, session ids, saved tabs) of Minibrain Agent. The ids are bare, as RepoPrompt CE's copies
    have them; saved tabs are {id, ws, tab} as repoprompt.collect gives them."""
    product = repoprompt.MINIBRAIN_AGENT
    files, _ = repoprompt.workspace_files(base, [other_base])
    tabs = {}
    doc = repoprompt.collect(base, recent=True, known={product.id_prefix + wid for wid in files}, saved_tabs=tabs,
                             product=product, other_bases=[other_base])

    def bare(ids):
        return {repoprompt.strip_product_prefix(value, product) for value in ids}

    return (files.keys() | bare(tabs["workspaces"]),
            bare(item["id"] for item in (*doc["agents"], *tabs["sessions"]))
            | repoprompt.indexed_session_ids(base, files, [other_base]),
            tabs["sessions"])


def _migrated_state(raw, workspaces, sessions):
    """(a copy of a version 2 state with Minibrain Agent's ids, workspaces renamed, agents renamed).

    While both apps were on the map, a workspace had two ids: the bare one the user arranged, and the prefixed one,
    placed automatically. Where both appear, the bare one's settings stay and the copy goes."""
    product = repoprompt.MINIBRAIN_AGENT
    doc, renamed_workspaces, renamed_agents = deepcopy(raw), set(), set()

    def rename(key, known, renamed):
        if key not in known:
            return key
        renamed.add(key)
        return product.id_prefix + key

    def is_copy(key, known, present):
        own = repoprompt.strip_product_prefix(key, product)
        return own != key and own in known and own in present

    def keyed(items, known=workspaces, renamed=renamed_workspaces):
        return {rename(key, known, renamed): value for key, value in items.items() if not is_copy(key, known, items)}

    def listed(ids):
        return list(dict.fromkeys(rename(key, workspaces, renamed_workspaces) for key in ids))

    def grouped(save):
        return {wid for group in (save or {}).get("groups", ()) for wid in group["members"]}

    def move_save(save):
        members = grouped(save)
        if "hidden_windows" in save:
            hidden, known = set(save.pop("hidden_windows")), members | save.get("windows", {}).keys()
            kept = set()
            for wid in hidden:
                bare = repoprompt.strip_product_prefix(wid, product)
                twin = product.id_prefix + bare if wid == bare else bare
                if bare not in workspaces or twin in hidden or twin not in known:   # only one of the two was removed: it stays on the map
                    kept.add(rename(wid, workspaces, renamed_workspaces))
            if kept:
                save["hidden_windows"] = sorted(kept)
        if "windows" in save:
            before, save["windows"] = save["windows"], keyed(save["windows"])
            for wid in before.keys() & workspaces:
                copy = product.id_prefix + wid
                if copy in members and wid not in members:   # the user grouped the copy: it keeps its place there
                    save["windows"][copy].update({key: before[copy][key] for key in ("dx", "dy") if key in before.get(copy, {})})
        if "agents" in save:
            save["agents"] = keyed(save["agents"], sessions, renamed_agents)
        for group in save.get("groups", ()):
            for part in (group, *group.get("subgroups", ())):
                part["members"] = listed(wid for wid in part["members"] if not is_copy(wid, workspaces, members))
            if not all(part["members"] for part in group.get("subgroups", ())):   # an empty one cannot be stored
                group["subgroups"] = [part for part in group["subgroups"] if part["members"]]

    placed = grouped(Store._save(raw)) & workspaces   # by their group: a copy's own position is a leftover
    for layout in doc["layouts"]:
        layout["windows"] = keyed({key: point for key, point in layout["windows"].items()
                                   if not is_copy(key, workspaces, placed)})
        layout["hidden"] = keyed(layout["hidden"])
        if layout.get("include") is not None:
            layout["include"] = listed(layout["include"])
        links = layout["links"]
        links.update(windows=keyed(links["windows"]), agents=keyed(links["agents"], sessions, renamed_agents))
    for entry in doc["entries"]:
        move_save(entry["save"])
        if "layout" in entry:
            for side in ("before", "after"):
                entry["layout"][side]["windows"] = keyed(entry["layout"][side]["windows"])
        if "includes" in entry:
            entry["includes"]["ids"] = listed(entry["includes"]["ids"])
            for snap in entry["includes"]["layouts"].values():
                snap.update({side: listed(snap[side]) for side in ("before", "after")})
    doc["settings"]["sources"] = {repoprompt.REPOPROMPT_CE.host: False, product.host: True}
    return doc, len(renamed_workspaces), len(renamed_agents)


def _migrated_registry(raw, saved_tabs):
    """(a copy of collections.json, links moved, links left). A link moves when Minibrain Agent has a saved tab
    with its session ID, in its workspace when it names one."""
    raw, moved, left = deepcopy(raw), 0, 0
    old = repoprompt.REPOPROMPT_CE.scheme
    for row in raw if isinstance(raw, list) else raw["collections"]:
        link = row.get("lane-link") if isinstance(row, dict) else None
        if not isinstance(link, str) or routing.link_scheme(link) != old:
            continue
        target = routing.moved_link(link, saved_tabs, {old: repoprompt.MINIBRAIN_AGENT.scheme})
        if target:
            row["lane-link"] = target
            moved += 1
        else:
            left += 1
    return raw, moved, left


def _back_up(path, stamp):
    copy = "%s.pre-minibrain-agent-%s" % (path, stamp)
    with open(path, "rb") as source, open(copy, "xb") as target:   # never over an earlier backup
        shutil.copyfileobj(source, target)
    shutil.copystat(path, copy)


def migrate_to_minibrain_agent(args):
    """--migrate-to-minibrain-agent: give saved layouts and registered lane-links Minibrain Agent's ids, and
    switch RepoPrompt CE off. Everything is worked out and checked first, then backed up, then written; a second
    run finds nothing left to change."""
    other_base, base = _app_folders(args.app_support, args.minibrain_agent_support)
    if not repoprompt.available(base):
        raise SystemExit("Minibrain Agent data folder is not available. Nothing was changed.")
    state_dir = _check_state_dir(args.state_dir or STATE_DIR, forbidden=(other_base, base, HERE))
    if not os.path.isdir(state_dir):
        raise SystemExit("State folder not found. Nothing was changed.")
    # A running map keeps its state in memory and would write the old one back.
    port = DEFAULT_PORT if args.port is None else args.port
    if ((args.port is not None or state_dir == os.path.realpath(STATE_DIR)) and map_server_version(port) is not None):
        raise SystemExit("A map is running at http://127.0.0.1:%d/. Stop it first. Nothing was changed." % port)
    try:
        workspaces, sessions, saved_tabs = _minibrain_agent_ids(base, other_base)
    except (OSError, ValueError):
        raise SystemExit("Minibrain Agent data is unreadable. Nothing was changed.") from None

    state_path = os.path.join(state_dir, "state.v2.json")
    stored = os.path.lexists(state_path)
    legacy = os.path.join(state_dir, "history.json")
    if stored:
        state = Store._read_state(state_path, lambda raw: _load_v2(raw) and raw)
    elif os.path.lexists(legacy):
        state = Store._read_state(legacy, _migrate)
    else:
        state = _migrate({"version": 1, "rev": 0, "cursor": -1, "entries": []})
    new_state, workspace_count, agent_count = _migrated_state(state, workspaces, sessions)
    state_changed = new_state != state
    if state_changed:
        new_state["rev"] += 1
        try:
            _load_v2(new_state)
        except (ValueError, KeyError, TypeError) as error:
            raise SystemExit("The migrated state is invalid: %s. Nothing was changed." % error) from None

    collections = os.path.abspath(args.collections or os.path.join(state_dir, "collections.json"))
    registered = os.path.isfile(collections)
    moved = left = 0
    registry_changed = False
    with locked_path(collections) if registered else nullcontext() as registry_path:
        if registered:
            try:
                registry = load_json(registry_path)
            except (OSError, ValueError, RecursionError):
                raise SystemExit("Collections registry is unreadable. Nothing was changed.") from None
            entries, notes = tasks.read_registry_result(collections, raw=registry)
            if entries is None:
                raise SystemExit(" ".join(notes) + " Nothing was changed.")
            new_registry, moved, left = _migrated_registry(registry, saved_tabs)
            registry_changed = moved > 0
            try:   # before the state is written: both files change, or neither
                if registry_changed:
                    json_text(new_registry, tasks.MAX_REGISTRY_BYTES, "Collections registry would be too large.")
            except ValueError as error:
                raise SystemExit("%s Nothing was changed." % error) from None
        try:
            stamp = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
            if state_changed and stored:
                _back_up(state_path, stamp)
            if registry_changed:
                _back_up(registry_path, stamp)
            if state_changed:
                write_json(state_path, new_state)
            if registry_changed:
                _replace_registry(registry_path, new_registry)
        except (OSError, ValueError) as error:
            raise SystemExit("Migration not finished: %s. Run it again." % (getattr(error, "strerror", None) or error)) from None
    print("Migrated: %d workspaces, %d agents, %d collections (%d skipped)" % (workspace_count, agent_count, moved, left))
    print("state.v2.json: %s" % ("changed" if state_changed else "unchanged"))
    print("collections.json: %s" % ("changed" if registry_changed else "unchanged" if registered else "not found"))


# The commands for agents: {option: (options it needs, options it takes)}. All take --port.
BRIDGE_COMMANDS = {
    "bridge_peers": ((), ("as", "peer")),
    "follow": (("as", "peer"), ()),
    "sent_by_user": ((), ()),
    "bridge_send": (("from", "to"), ("idempotency_key", "reply_to")),
    "bridge_status": (("message",), ()),
    "bridge_mute": (("as", "peer"), ("duration",)),
    "bridge_unmute": (("as", "peer"), ()),
    "bridge_mutes": (("as",), ()),
}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--port", type=int, help="port on 127.0.0.1 (default: 47613, demo: 47614)")
    parser.add_argument("--demo", action="store_true", help="show sample data without RepoPrompt CE")
    parser.add_argument("--no-open", action="store_true", help="do not open the map in the browser")
    parser.add_argument("--app-support", default=None, help="RepoPrompt CE data folder")
    parser.add_argument("--minibrain-agent-support", metavar="DIR", help="Minibrain Agent data folder")
    parser.add_argument("--t3-home", metavar="DIR", help="T3 Code data folder (default: $T3CODE_HOME, else ~/.t3; never used in demo mode)")
    parser.add_argument("--state-dir", help="where layouts and collections.json live (temporary in demo mode)")
    parser.add_argument("--collections", metavar="FILE", help="JSON registry of collections (default: <state-dir>/collections.json)")
    parser.add_argument("--json", action="store_true", help="print one snapshot and exit")
    parser.add_argument("--closed", action="store_true",
                        help="with --json: also the RepoPrompt CE and Minibrain Agent sessions closed in the last 7 days, marked closed")
    parser.add_argument("--check-collections", action="store_true", help="print where each registered or discovered collection routes and exit")
    parser.add_argument("--offer-update", action="store_true", help="with --check-collections --brain, report a cached update once")
    parser.add_argument("--check-text-hints", action="store_true", help="with --check-collections, flag wording that may describe a wait for the user")
    parser.add_argument("--answers", metavar="ID", help="print what the user answered on a card, as JSON, and exit: "
                                                         "<id> with --brain, or <collection>/<id>")
    parser.add_argument("--login-item", choices=("on", "off"), help="start at login (on) or stop and remove that (off)")
    parser.add_argument("--register", metavar="DIR", help="safely register a collection inside --brain")
    parser.add_argument("--relink", metavar="OLD", help="lead an agent's collections in --brain from its old session (deep link or ID) "
                                                        "to the open one at --lane-link, and list its records that still name the old one")
    parser.add_argument("--dry-run", action="store_true", help="only print what --relink would change")
    parser.add_argument("--brain", metavar="DIR", help="brain directory for registration, --relink or scoped collection checks")
    parser.add_argument("--id", metavar="SLUG", help="collection id (registration only)")
    parser.add_argument("--title", metavar="TEXT", help="collection title (registration only)")
    parser.add_argument("--lane", metavar="NAME", help="owning agent name (registration and --relink only)")
    parser.add_argument("--lane-link", metavar="URL", help="owning agent deep link (registration and --relink only)")
    parser.add_argument("--add-folder", metavar="PATH", action="append", default=[],
                        help="watch a folder for minibrain brains and exit (repeatable; the running app sees it at its next refresh)")
    parser.add_argument("--remove-folder", metavar="PATH", action="append", default=[], help="stop watching a folder and exit")
    parser.add_argument("--list-folders", action="store_true", help="print the watched folders and the brains found in them, and exit")
    parser.add_argument("--migrate-to-minibrain-agent", action="store_true",
                        help="back up saved layouts and collections.json, move their RepoPrompt CE ids and links to "
                             "Minibrain Agent, switch RepoPrompt CE off, and exit (stop the app first)")
    parser.add_argument("--version", action="store_true", help="print the app's version and exit")
    parser.add_argument("--brand-status", action="store_true",
                        help="print, as JSON, the brand profile in <state-dir>/branding that the app applies at its next start, and exit")
    parser.add_argument("--bridge-peers", action="store_true",
                        help="print the open agents and whether each takes a message now, the bridges and the mutes as JSON and exit; "
                             "with --peer only the agents of that name or id, and their app is asked too")
    parser.add_argument("--follow", action="store_true",
                        help="wake --as once when --peer next stops: finished, interrupted, failed or waiting for the user; prints its state now")
    parser.add_argument("--sent-by-user", metavar="MESSAGE",
                        help="whether the user sent the T3 Code message with this ID from the map, when and to whom")
    parser.add_argument("--bridge-send", action="store_true",
                        help="send the message on standard input from one agent to another, print its receipt as JSON and exit: "
                             "0 when an app took it, 1 when refused, 2 when it waits for the user, 3 when uncertain (do not send it again)")
    parser.add_argument("--bridge-status", action="store_true", help="print the receipt of an earlier bridge message as JSON and exit")
    parser.add_argument("--bridge-mute", action="store_true", help="take no bridge messages from an agent, and exit")
    parser.add_argument("--bridge-unmute", action="store_true", help="take bridge messages from a muted agent again, and exit")
    parser.add_argument("--bridge-mutes", action="store_true", help="print the agents you muted as JSON and exit")
    parser.add_argument("--from", metavar="AGENT", help="you, by id or unique name (--bridge-send only)")
    parser.add_argument("--to", metavar="AGENT", help="the agent to message, by id or unique name (--bridge-send only)")
    parser.add_argument("--as", metavar="AGENT", help="you, by id or unique name (bridge mutes, --bridge-peers and --follow)")
    parser.add_argument("--peer", metavar="AGENT", help="the agent to mute, unmute, follow or look up, by id or unique name")
    parser.add_argument("--duration", metavar="MINUTES", type=int, help="end the mute after this long (--bridge-mute only)")
    parser.add_argument("--idempotency-key", metavar="ID", help="names this message: the same ID never sends it twice (--bridge-send only)")
    parser.add_argument("--reply-to", metavar="MESSAGE", help="message this one answers (--bridge-send only)")
    parser.add_argument("--message", metavar="MESSAGE", help="message to look up (--bridge-status only)")
    args = parser.parse_args(argv)
    if args.offer_update and (not args.check_collections or args.brain is None):
        parser.error("--offer-update requires --check-collections --brain")
    given = {name for name, value in vars(args).items() if value is not None and value is not False and value != []}
    commands = given & BRIDGE_COMMANDS.keys()
    if commands:
        command = sorted(commands)[0]
        required, optional = BRIDGE_COMMANDS[command]
        flags = " and ".join("--" + name for name in required)
        if len(commands) > 1 or given - {command, "port", *required, *optional}:
            parser.error("--%s takes no other modes or options than %s" % (command.replace("_", "-"), ", ".join(
                "--" + name.replace("_", "-") for name in (*required, *optional, "port"))))
        if set(required) - given:
            parser.error("--%s needs %s" % (command.replace("_", "-"), flags))
        if command == "sent_by_user":
            args.message = args.sent_by_user
        raise SystemExit(bridge_client(command.removeprefix("bridge_").replace("_", "-"), vars(args)))
    stray = given & {name for options in BRIDGE_COMMANDS.values() for names in options for name in names}
    if stray:
        parser.error("%s: for bridges only" % ", ".join("--" + name.replace("_", "-") for name in sorted(stray)))
    if args.answers is not None:
        # The installed options may come along, as with --check-collections.
        if given - {"answers", "brain", "state_dir", "collections", "app_support", "minibrain_agent_support", "t3_home", "port", "no_open"}:
            parser.error("--answers cannot be combined with other modes")
        print_answers(args)
        return
    if args.migrate_to_minibrain_agent and (
            args.register is not None or args.login_item or args.json or args.check_collections or args.demo or args.version
            or args.add_folder or args.remove_folder or args.list_folders or args.brand_status):
        raise SystemExit("--migrate-to-minibrain-agent cannot be combined with other modes")
    if args.relink is not None:
        if given - {"relink", "dry_run", "brain", "lane", "lane_link", "port", "state_dir", "collections", "app_support",
                    "minibrain_agent_support", "t3_home"}:
            raise SystemExit("--relink cannot be combined with other modes")
        if args.brain is None or args.lane_link is None:
            raise SystemExit("--relink requires --brain and --lane-link")
    elif args.dry_run:
        raise SystemExit("--dry-run requires --relink")
    elif args.register is not None:
        if args.login_item or args.json or args.check_collections or args.demo or args.version or args.add_folder or args.remove_folder or args.list_folders or args.brand_status:
            raise SystemExit("--register cannot be combined with other modes")
        if args.brain is None:
            raise SystemExit("--register requires --brain")
    elif any(value is not None for value in (args.id, args.title, args.lane, args.lane_link)):
        raise SystemExit("--id, --title, --lane and --lane-link require --register")
    if args.brain is not None and args.relink is None and (
            args.login_item or args.json or not (args.register is not None or args.check_collections)):
        raise SystemExit("--brain requires --register or --check-collections, not --login-item or --json")
    if args.check_text_hints and not args.check_collections:
        parser.error("--check-text-hints requires --check-collections")
    if args.closed and not args.json:
        raise SystemExit("--closed requires --json")
    explicit_registry = args.collections is not None
    args.collections = os.path.expanduser(args.collections) if args.collections else None

    if args.migrate_to_minibrain_agent:
        migrate_to_minibrain_agent(args)
        return
    if args.version:
        if args.add_folder or args.remove_folder or args.list_folders or args.demo or args.json or args.check_collections or args.login_item or args.brand_status:
            raise SystemExit("--version cannot be combined with other modes")
        print(read_version_file(os.path.join(HERE, "VERSION")) or "unknown")
        return
    if args.brand_status:
        if args.add_folder or args.remove_folder or args.list_folders or args.demo or args.json or args.check_collections or args.login_item:
            raise SystemExit("--brand-status cannot be combined with other modes")
        state_dir = _check_state_dir(args.state_dir or STATE_DIR, forbidden=(
            *_app_folders(args.app_support, args.minibrain_agent_support), HERE))
        status = branding.load(state_dir).describe(*stock_names(WEB_DIR))
        print(json.dumps(status, ensure_ascii=False, indent=1))
        return
    if args.add_folder or args.remove_folder or args.list_folders:
        if args.demo or args.json or args.check_collections or args.login_item:
            raise SystemExit("--add-folder, --remove-folder and --list-folders cannot be used with other modes")
        manage_folders(args)
        return

    if args.login_item:
        if args.demo or args.json or args.check_collections:
            raise SystemExit("--login-item cannot be used with --demo, --json, or --check-collections")
        if args.login_item == "off":
            login_item_off()
            return
        port = DEFAULT_PORT if args.port is None else args.port
        login_item_on(
            port=port,
            state_dir=args.state_dir,
            app_support=args.app_support,
            collections_file=args.collections,
            t3_home=args.t3_home,
            minibrain_agent_support=args.minibrain_agent_support,
        )
        return

    if args.port is None:
        args.port = 47614 if args.demo else DEFAULT_PORT

    # Without either app the map runs on watched folders alone.
    app_folders = _app_folders(args.app_support, args.minibrain_agent_support, must_exist=not args.demo)
    args.app_support, args.minibrain_agent_support = app_folders
    collect = demo.collect
    forbidden = (*app_folders, HERE)
    with tempfile.TemporaryDirectory(prefix="agents-map-demo-") if args.demo else nullcontext() as temporary:
        if args.demo:
            args.state_dir = args.state_dir or temporary
            forbidden += (STATE_DIR, *_app_folders(None, None))
            if args.collections is None:
                sample_dir = _demo_roadmap_dir()
                if sample_dir:
                    args.collections = os.path.join(temporary, "collections.json")
                    write_json(args.collections, {"version": 1, "collections": [{
                        "id": "studio-roadmap",
                        "title": "Studio roadmap",
                        "collection": sample_dir,
                        "lane": "Studio lead",
                    }]})
        else:
            if args.state_dir is None:
                args.state_dir = STATE_DIR
            if args.collections is None:
                args.collections = os.path.join(args.state_dir, "collections.json")
            collect = Sources(args.app_support, os.path.join(os.path.realpath(os.path.expanduser(args.state_dir)), folders.FILE_NAME),
                              args.collections, t3code.T3Source(args.t3_home or os.environ.get("T3CODE_HOME") or "~/.t3", args.state_dir),
                              args.minibrain_agent_support, lambda: _saved_sources_setting(args.state_dir))
        if args.json:
            doc = graph_document(collect, False, collections_file=args.collections,
                                 include_journey=_journeys_enabled(args.state_dir))
            for agent in doc["agents"]:
                agent.pop("t3_questions", None)   # these references work only in the server that made them
                link = None if args.demo else _workspace_open_link(agent)   # sample agents have no chat to open
                if link:
                    agent["deep_link"] = link
            if args.closed and not args.demo:   # last, so that nothing is routed to them and none gets a link to open
                sessions, notes = collect.closed()
                doc["agents"] = [*doc["agents"], *sessions]
                doc["warnings"] = [*doc["warnings"], *notes]
            json.dump(doc, sys.stdout, ensure_ascii=False, indent=1)
            print()
            return
        if args.register is not None:
            register_collection(args, collect)
            return
        if args.relink is not None:
            relink_collections(args, collect)
            return
        if args.check_collections:
            brain = _brain_directory(args.brain) if args.brain is not None else None
            if args.offer_update and not args.demo:
                updates.offer(args.state_dir, brain, args.port)
            active_recent, from_state = (SWITCH_DEFAULTS["recent"], False) if args.demo else _saved_recent_setting(args.state_dir)
            known = () if args.demo else Store.saved_windows(args.state_dir)   # the page shows closed ones as well
            registry = tasks.read_registry_result(args.collections, missing_ok=brain is not None or not explicit_registry)
            if registry[0] is None:
                raise SystemExit("\n".join(registry[1]))
            warning_scope = None
            if brain is not None:
                registered = {tasks._canonical_path(e["collection"]) for e in registry[0]}
                inspection = folders.inspect_collections(brain, registered)

                def warning_scope(entries):
                    return set(_brain_paths(brain, entries, inspection[0]).values())

            entries = []
            cur_data = graph_document(collect, active_recent, known, registry=registry, entries_out=entries,
                                      warning_scope=warning_scope)
            alt_data = graph_document(collect, not active_recent, known, registry=registry, warning_scope=warning_scope)
            in_scope = warning_scope(entries) if warning_scope else {entry["id"] for entry in entries}
            cur_data["warnings"] += tasks.preview_problems([entry for entry in entries if entry["id"] in in_scope])
            if brain is not None:
                check_brain_collections(brain, entries, inspection, cur_data, alt_data, active_recent, from_state,
                                        state_dir=None if args.demo else args.state_dir, text_hints=args.check_text_hints)
            else:
                print(format_collection_routes(cur_data, alt_data=alt_data, active_recent=active_recent, from_state=from_state))
                print_collection_hints(cur_data, args.check_text_hints)
            return
        previous = signal.signal(signal.SIGTERM, stop_server)
        try:
            serve(args, collect, forbidden)
        finally:
            signal.signal(signal.SIGTERM, previous)


def bridge_client(op, options):
    """Ask the running app over loopback, print its reply as one line of JSON, return the exit status."""
    def finish(result):
        print(json.dumps(result, ensure_ascii=False))
        return {"refused": 1, "pending": 2, "uncertain": 3}.get(result["status"], 0)

    data = {name: options[name] for name in ("from", "to", "as", "peer", "message", "reply_to") if options[name] is not None}
    if options["duration"] is not None:
        data["minutes"] = options["duration"]
    lost = bridge.receipt("refused", "app_unavailable")   # what no answer means: nothing changed, or
    if op == "send":
        key = options["idempotency_key"]
        data["idempotency_key"] = str(uuid.uuid4()) if key is None else key   # an empty one is refused, never replaced
        lost = bridge.receipt("uncertain", idempotency_key=data["idempotency_key"])   # it may have been sent
        try:
            data["body"] = sys.stdin.buffer.read(bridge.MAX_BODY + 1).decode("utf-8")
        except UnicodeDecodeError as error:
            # Cut inside a character by the limit, or not UTF-8 at all.
            return finish(bridge.receipt("refused", "body_too_large" if error.end > bridge.MAX_BODY else "invalid_request"))
        if not data["body"].strip():
            print("the message goes on standard input", file=sys.stderr)
    try:
        payload = json.dumps(data).encode("ascii")
        # Longer than both steps of a send may take.
        port = DEFAULT_PORT if options["port"] is None else options["port"]
        connection = http.client.HTTPConnection("127.0.0.1", port, timeout=150)
        try:
            connection.connect()
        except (OSError, OverflowError):
            return finish(bridge.receipt("refused", "app_unavailable"))
        try:
            connection.request("POST", "/api/bridge/" + op, payload, {"Content-Type": "application/json"})
            response = connection.getresponse()
            result = json.loads(response.read().decode("utf-8"))
        finally:
            connection.close()
    except (OSError, http.client.HTTPException, ValueError):
        return finish(lost)
    replies = {"follow": {"following", "already_stopped", "mutual", "unknown"}, "sent-by-user": {"yes", "changed", "unknown"}}
    if isinstance(result, dict) and result.get("status") in bridge.REPLIES | replies.get(op, set()):
        return finish(result)
    if response.status in (400, 403, 404, 413, 415):   # refused before the bridge: also by an app without bridges
        return finish(bridge.receipt("refused", "invalid_request" if response.status == 400 else "bridge_unavailable"))
    return finish(lost)


def manage_folders(args):
    """--add-folder, --remove-folder and --list-folders: edit or print folders.json, with or without a running app.
    Adding a folder already watched, or removing one that is not, changes nothing and is not an error."""
    state_dir = _check_state_dir(args.state_dir or STATE_DIR, forbidden=(
        *_app_folders(args.app_support, args.minibrain_agent_support), HERE))
    path = os.path.join(state_dir, folders.FILE_NAME)
    for raw, add in [(raw, True) for raw in args.add_folder] + [(raw, False) for raw in args.remove_folder]:
        given = os.path.abspath(os.path.expanduser(raw))
        try:
            if add:
                real, added = folders.add_folder(path, given)
                print(("Watching %s" if added else "Already watching %s") % real)
            else:
                print(("No longer watching %s" if folders.remove_folder(path, given) else "Not watched: %s") % given)
        except ValueError as error:
            raise SystemExit("%s: %s" % (given, error)) from None
    if args.list_folders:
        listed, warnings = folders.read_folders(path)
        if warnings:
            raise SystemExit("\n".join(warnings))
        found = folders.scan(listed)
        names = {brain.path: brain for brain in found.brains}
        if not listed:
            print("No watched folders.")
        for folder, note, inside in found.folders:
            print(folder)
            if note:
                print("  note: %s" % note)
            for brain in inside:
                print("  %s (minibrain %s): %s" % (names[brain].name, names[brain].version or "unmarked",
                                                    os.path.relpath(brain, folder)))
            if not inside and not note:
                print("  no brains found")


def stop_server(signum, frame):
    raise SystemExit(0)  # close an open confirmation and unwind any temporary demo state


def serve(args, collect, forbidden):
    url = "http://127.0.0.1:%d/" % args.port
    store = Store(args.state_dir, forbidden=forbidden)
    try:
        server = MapServer(args.port, collect, store, collections_file=args.collections, demo_mode=args.demo)
    except OSError:
        if args.demo:
            raise SystemExit("port %d is in use; pass --port" % args.port)
        ver = map_server_version(args.port)
        if ver == SERVER_VERSION:
            print("the map is already running at " + url)
            if not args.no_open:
                webbrowser.open(url)
            return
        if ver is not None:
            raise SystemExit("an older minibrain Map (version %s) is already running at %s; stop it first" % (ver, url))
        raise SystemExit("port %d is in use; pass --port" % args.port)
    if server.brand.status == "invalid":
        print("brand profile not applied: %s" % server.brand.reason, file=sys.stderr)
    actual_url = "http://127.0.0.1:%d/" % server.server_address[1]
    print("minibrain Map at %s  (Ctrl-C stops it)" % actual_url, flush=True)
    if not args.no_open:
        webbrowser.open(actual_url)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
