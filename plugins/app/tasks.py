#!/usr/bin/env python3
"""Task collection reader, validator, attention derivation and standalone Roadmap viewer.

Reads a minibrain collection folder (collection.<name>/*.md) and produces:
  - open tasks with derived Attention, Blocked and Overdue flags for Agents Map;
  - a dependency graph document (needs/serves) for the Roadmap view;
  - CLI commands: check, summary, json and standalone serve on 127.0.0.1.

Only Map's reply and Reopen actions can edit a task. Bound to 127.0.0.1 only. Errors, warnings and
metadata never expose host filesystem paths; configured record fields and body prose
are served only to the local viewer. Python 3.9 standard library only.

Usage:
  python3 tasks.py --collection PATH serve [--title TEXT] [--port 47615] [--no-open]
  python3 tasks.py --collection PATH check
  python3 tasks.py --collection PATH summary
  python3 tasks.py --collection PATH json
"""
import argparse
import contextlib
import ctypes
import datetime
import hashlib
import difflib
import json
import os
import re
import stat
import sys
import threading
import urllib.parse
import uuid
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from routing import (ACK_COLLECTION_FOLDER, ACK_COLLECTION_FOLDERS, ALLOWED_LINK_SCHEMES,
                     LEGACY_ACK_COLLECTION_FOLDER, T3_SCHEME, Roster, address, lane_link_digest,
                     link_identity, link_parts)
from routing import is_ack_entry as _is_ack_entry

HERE = Path(__file__).resolve().parent
WEB_DIR = HERE / "web"
DEFAULT_PORT = 47615
MAX_REGISTRY_BYTES = 1024 * 1024
MAX_COLLECTIONS = 500

RESERVED_STATES = ("done", "in-progress", "blocked", "awaiting-user")
USER_REPLY = "user-reply"   # separate from the older, unrelated reply field
SEMANTIC_FIELDS = frozenset({
    "state", "needs", "serves", "due", "lane", "lane-link", "now", "lead", "priority",
    "choice-a", "choice-b", "choice-c", "choice-d",
    "choice-a-note", "choice-b-note", "choice-c-note", "choice-d-note",
    "choice-a-image", "choice-b-image", "choice-c-image", "choice-d-image",
    "recommend", "impact", "reply", USER_REPLY, "image", "prev-image", "preview",
    "layout", "effort", "gate", "stakes", "actions", "metrics", "checks", "continuing", "delivery",
})
IMAGE_SLOTS = (
    ("main", "image"),
    ("prev", "prev-image"),
    ("a", "choice-a-image"),
    ("b", "choice-b-image"),
    ("c", "choice-c-image"),
    ("d", "choice-d-image"),
)
_IMAGE_SLOT_FIELDS = dict(IMAGE_SLOTS)
FILE_SLOTS = (*IMAGE_SLOTS, ("preview", "preview"))   # every file a record can show: when one changes, so does its card
_LAYOUT_VALUES = {"visual-grid": "visual-grid", "hero-choices": "hero-choices"}
_STAKES_HIGH = frozenset({"high", "irreversible"})
_IMAGE_HEADER_RE = re.compile(r"\s*[-*+]\s+(?:image|prev-image|choice-[a-d]-image)\s*", re.IGNORECASE)
_TABLE_SEP_CELL = re.compile(r":?-{1,}:?")
_LIST_MARKER = re.compile(r"[ \t]*(?:[-*+]|[0-9]{1,9}[.)])[ \t]+")
_TASK_ITEM = re.compile(r"\s*[-*+][ \t]{1,4}\[([ xX])\][ \t]+(\S.*)")
# A fence may open right after list markers or blockquote marks.
_FENCE_OPEN = re.compile(r"((?:[ \t]*(?:(?:[-*+]|[0-9]{1,9}[.)])(?=[ \t])|>))*)[ \t]*(`{3,}(?!.*`)|~{3,})")
_DELIVERY_FIELDS = ("delivery", "delivery_date", "delivery_at", "past_delivery")
DEFAULT_LEAD_DAYS = 14
_PRIORITY_VALUES = {"high": "high", "medium": "medium", "med": "medium", "low": "low"}
_PRIORITY_RANK = {"high": 0, "medium": 1, "": 1, "low": 2}
SOON_WINDOW_DAYS = 7
IMMINENT_WINDOW_SECONDS = 24 * 60 * 60
STALE_LATER_DAYS = 21
RESERVED_IDS = frozenset({"default"})
TASK_COLLECTION_FOLDER = "collection.tasks"

SLUG = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
FIELD = re.compile(r"^- ([A-Za-z][\w-]*):(?:[ \t](.*)|$)")
FIELDLIKE = re.compile(r"^\s*[-*+][ \t]+[^\s:]+[ \t]*:(?!//)")
DATE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
ARCHIVED = re.compile(r"<!-- archived: (\S+) (\d{4}-\d{2}-\d{2}) -->(\r?\n)")
ARCHIVE_MARKER = re.compile(r"<!--\s*(?:end\s+)?archived:", re.I)

_COLLAPSED_STATES = {re.sub(r"[^a-z]", "", s): s for s in RESERVED_STATES}
_NEAR_MISS_EXACT = {
    "dnoe": "done",
    "don": "done",
    "block": "blocked",
    "blocking": "blocked",
    "blockd": "blocked",
    "bloked": "blocked",
    "in-prog": "in-progress",
    "in_prog": "in-progress",
    "inprog": "in-progress",
    "in-progres": "in-progress",
    "waiting-user": "awaiting-user",
    "waiting_user": "awaiting-user",
    "waiting-for-user": "awaiting-user",
    "waiting_for_user": "awaiting-user",
    "await-user": "awaiting-user",
    "await_user": "awaiting-user",
    "needs-user": "awaiting-user",
    "needs_user": "awaiting-user",
    "need-user": "awaiting-user",
    "need_user": "awaiting-user",
    "needs-you": "awaiting-user",
    "needs_you": "awaiting-user",
}
_NEAR_MISS_TWO = {
    ("in", "progress"): "in-progress",
    ("in", "prog"): "in-progress",
    ("awaiting", "user"): "awaiting-user",
    ("waiting", "user"): "awaiting-user",
    ("await", "user"): "awaiting-user",
    ("needs", "user"): "awaiting-user",
    ("need", "user"): "awaiting-user",
    ("needs", "you"): "awaiting-user",
}
_NEAR_MISS_THREE = {
    ("waiting", "for", "user"): "awaiting-user",
    ("waiting", "on", "user"): "awaiting-user",
    ("waiting", "for", "you"): "awaiting-user",
    ("waiting", "on", "you"): "awaiting-user",
}

CONTENT_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".svg": "image/svg+xml",
}
STATIC_NAME_RE = re.compile(r"^[a-z][a-z0-9_-]*\.(?:html|css|js|svg)$")
RESPONSE_HEADERS = (
    ("Cache-Control", "no-store"),
    ("X-Content-Type-Options", "nosniff"),
    ("Referrer-Policy", "no-referrer"),
    ("X-Roadmap-Server", "1"),
    ("Content-Security-Policy",
     "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; "
     "base-uri 'none'; form-action 'none'; frame-ancestors 'none'"),
)


# ---------------------------------------------------------------- parsing & validation

def _record_lines(text):
    lines = re.findall(r"[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$", text)
    return lines, 2 if len(lines) > 1 and not lines[1].strip() else 1


def _parse_record(text):
    """(title, headers, fields, body, seen_keys, parse_errors) matching minibrain header rules."""
    lines, at = _record_lines(text)
    first = lines[0].rstrip("\r\n") if lines else ""
    title = first[2:].strip() if first.startswith("# ") else ""
    headers, fields, seen_keys, errors = [], {}, set(), []
    while at < len(lines):
        raw = lines[at].rstrip("\r\n")
        match = FIELD.fullmatch(raw)
        if match:
            key = match.group(1).lower()
            value = (match.group(2) or "").strip()
            if key in seen_keys:
                errors.append("duplicate header field %s" % key)
            else:
                seen_keys.add(key)
                fields[key] = value
                headers.append((key, value))
        elif FIELDLIKE.match(raw):
            field, _, _ = raw.partition(":")
            if _IMAGE_HEADER_RE.fullmatch(field):
                errors.append("malformed image header")
            else:
                errors.append("malformed header field: %s" % _redact_host_paths(raw)[:60])
        else:
            if seen_keys and raw.strip():
                errors.append("malformed header line (separate the body with a blank line)")
            break
        at += 1
    body = re.sub(r"\A\s*[\r\n]", "", "".join(lines[at:])).rstrip()   # the first line keeps its indent
    return title, headers, fields, body, seen_keys, errors


def parse(text):
    """(title, fields, body) of one record: '# Title', '- key: value' lines, optional blank line, body."""
    title, _, fields, body, _, _ = _parse_record(text)
    return title, fields, body


def parse_state(raw):
    """(first_word, detail) from a raw state header value."""
    text = (raw or "").strip()
    if not text:
        return "", ""
    parts = text.split(None, 1)
    return parts[0], (parts[1].strip() if len(parts) > 1 else "")


def near_miss_state(raw):
    """Reserved state name if raw state is a likely near-miss, else None."""
    text = (raw or "").strip()
    if not text:
        return None
    words = text.split()
    first = words[0]
    if first in RESERVED_STATES:
        return None
    cleaned = first.rstrip(":;,.").lower()
    if cleaned in RESERVED_STATES:
        return cleaned
    if cleaned in _NEAR_MISS_EXACT:
        return _NEAR_MISS_EXACT[cleaned]
    collapsed = re.sub(r"[^a-z]", "", cleaned)
    if collapsed in _COLLAPSED_STATES:
        return _COLLAPSED_STATES[collapsed]
    if len(words) >= 3:
        tri = tuple(w.rstrip(":;,.").lower() for w in words[:3])
        if tri in _NEAR_MISS_THREE:
            return _NEAR_MISS_THREE[tri]
    if len(words) >= 2:
        pair = (cleaned, words[1].rstrip(":;,.").lower())
        if pair in _NEAR_MISS_TWO:
            return _NEAR_MISS_TWO[pair]
    norm = cleaned.replace("_", "-")
    if len(norm) >= 5:
        hit = difflib.get_close_matches(norm, ("in-progress", "blocked", "awaiting-user"), n=1, cutoff=0.78)
        if hit:
            return hit[0]
    return None


def _day(value):
    text = (value or "").strip()
    if not DATE.match(text):
        return None
    try:
        return datetime.date.fromisoformat(text)
    except ValueError:
        return None


_RECORD_TIME = r"[0-9]{4}-[0-9]{2}-[0-9]{2}[Tt ][0-9]{2}:[0-9]{2}(?::[0-9]{2})?(?:[Zz]|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])?"


def _parse_record_date(value):
    text = (value or "").strip()
    day = _day(text)
    if day is not None:
        return day, None
    if re.fullmatch(_RECORD_TIME, text):
        try:
            dt = datetime.datetime.fromisoformat(text[:-1] + "+00:00" if text[-1] in "Zz" else text)
            return dt.date(), dt
        except ValueError:
            pass
    return None, None


def _record_date(fields, source):
    for key in ("updated", "evidenced", "fact-date", "date"):
        parsed = _parse_record_date(fields.get(key))
        if parsed[0] is not None:
            return parsed
    _, sep, observation = source.rpartition(" @ ")
    # Capture the entire date-like token so malformed times cannot become date-only records.
    dates = re.findall(r"(?<![\w-])[0-9]{4}-[0-9]{2}-[0-9]{2}(?:[Tt][^\s.,;)\]}]*| [0-9]{2}:[^\s.,;)\]}]*)?(?![\w-])", observation) if sep else []
    return _parse_record_date(dates[0]) if len(dates) == 1 else (None, None)


def _lead_days(value):
    if isinstance(value, str) and re.fullmatch(r"[0-9]+", value):
        digits = value.lstrip("0")
        if 0 < len(digits) <= 4 and int(digits) <= 3650:
            return int(digits)
    return None


def _parse_priority(raw):
    """'' when unset, canonical high/medium/low when recognized, None when invalid."""
    value = (raw or "").strip().lower()
    if not value:
        return ""
    return _PRIORITY_VALUES.get(value)


def _due_epoch(day_obj):
    if not day_obj:
        return None
    return int(datetime.datetime(day_obj.year, day_obj.month, day_obj.day).timestamp())


def _collection_name(folder):
    name = Path(folder).name
    return name[len("collection."):] if name.startswith("collection.") else name


def _parse_refs(value, collection_name):
    """(local_ids, external_refs) from a needs/serves value.

    A bare ID or '<this-collection>/ID' is local; '<other>/ID' is cross-collection.
    """
    prefix = collection_name + "/"
    local, external = [], []
    for raw in re.findall(r"[^,\s]+", value or ""):
        if raw.startswith(prefix):
            ref = raw[len(prefix):]
            if ref and ref not in local:
                local.append(ref)
        elif "/" in raw:
            if raw not in external:
                external.append(raw)
        elif raw not in local:
            local.append(raw)
    return local, external


def is_open(item):
    return item["state"] != "done"


def _clean_text(value, limit):
    if not isinstance(value, str):
        return ""
    value = "".join(ch for ch in value if ch.isprintable()).strip()
    return value[:limit] if value else ""


def _card_text(value, limit):
    """What a card says for a decision. Longer text ends between two words, marked, so that nobody takes it for all of it."""
    text = _clean_text(_redact_host_paths(value), None)
    return text if len(text) <= limit else text[:limit - 2].rsplit(" ", 1)[0] + " \u2026"


_POSIX_SEGMENT = r"[^/\s<>\"'`()\[\]{},;]+"
_ABS_PATH = re.compile(
    rf"(?:file://\S+|~/\S+|[a-z]:[\\/]\S+|\\\\[^\s\\]+\\\S+|/{_POSIX_SEGMENT}/{_POSIX_SEGMENT})",
    re.IGNORECASE,
)
_PATH_TOKEN = re.compile(r"[^\s<>\"'`]+")
_PATH_SIGN = re.compile(r"[/\\%]")   # in every path, encoded or not
_PATH_BOUNDARY = re.compile(r"^|(?<=[(\[{=:*_`])")
_URL_DATA_BOUNDARY = re.compile(r"^|(?<=[(\[{=:&?#\s])")
_URL_FILESYSTEM_ROOT = re.compile(r"^/(?:Users|home|private|tmp|var|Volumes|opt|etc|Library|proc|sys)/", re.IGNORECASE)
_URL_PATH_MARKER = re.compile(r"file://|~/|(?<![a-z0-9])[a-z]:[/\\]|\\", re.IGNORECASE)


def _decoded_forms(value, passes=2):
    yield value
    for _ in range(passes):
        decoded = urllib.parse.unquote(value)
        if decoded == value:
            break
        yield decoded
        value = decoded


def _has_host_path(url):
    try:
        parts = urllib.parse.urlsplit(url)
    except ValueError:
        return False
    home = re.compile(re.escape(str(Path.home())) + r"(?=$|[/\\?&#\s])")
    for path in _decoded_forms(parts.path):
        if home.search(path) or _URL_PATH_MARKER.search(path) or _URL_FILESYSTEM_ROOT.match(path):
            return True
    data = [(parts.query, 2), (parts.fragment, 2)]
    data.extend((param, 2) for param in parts.path.split(";")[1:])

    def contains_path(text):
        return any(_ABS_PATH.match(text, boundary.start()) or home.match(text, boundary.start())
                   for boundary in _URL_DATA_BOUNDARY.finditer(text))

    # A slash encoded inside a URL segment can carry an entire filesystem path.
    for segment in parts.path.split("/"):
        for decoded in _decoded_forms(segment):
            if decoded != segment and "/" in decoded:
                if contains_path(decoded) or _ABS_PATH.match("/" + decoded.lstrip("/")):
                    return True
    for key, value in urllib.parse.parse_qsl(parts.query, keep_blank_values=True):
        data.extend(((key, 1), (value, 1)))
    for field, passes in data:
        for text in _decoded_forms(field, passes):
            if contains_path(text):
                return True
    return False


def _redact_host_paths(value):
    if not _PATH_SIGN.search(value):
        return value
    home = re.compile(re.escape(str(Path.home())) + r"(?=$|[/\\])")

    def redact(match):
        token = match.group()
        if not _PATH_SIGN.search(token):
            return token
        suffix = re.search(r"[)\]},;.!?*_`]+$", token)
        end = suffix.start() if suffix else len(token)
        for boundary in _PATH_BOUNDARY.finditer(token, 0, end):
            start = boundary.start()
            for text in _decoded_forms(token[start:end]):
                if text.startswith(("http://", "https://")):
                    if not _has_host_path(text):
                        return token
                elif not (_ABS_PATH.match(text) or home.match(text)):
                    continue
                return token[:start] + "[path]" + token[end:]
        return token

    return _PATH_TOKEN.sub(redact, value)


# Where a host path starts in prose: a known top folder, a home, a file address or a drive. Any other slash text,
# such as /api/chat, is left alone. \/ is a slash inside JSON.
_CHAT_SEP = r"(?:\\{0,2}/)"
_CHAT_ROOTS = (r"(?i:Users|home|var|private|tmp|etc|opt|usr|Applications|Library|System|Volumes|Network|root|mnt|media|srv|proc|sys|run"
               r"|cores|bin|sbin|dev|nix|snap)")
_CHAT_PATH = re.compile(
    r"(?P<url>(?<![A-Za-z0-9+.-])(?!file:)[A-Za-z][A-Za-z0-9+.-]{1,30}://[^\s<>\"`|]+)"
    r"|(?:file:/+"
    r"|(?:(?<![A-Za-z0-9_/~\\])(?<![^.]\.)(?<![^.]\.\.)|(?<=\s-[A-Za-z])|(?<=^-[A-Za-z]))" + _CHAT_SEP + "+" + _CHAT_ROOTS + _CHAT_SEP +
    r"|(?<![A-Za-z0-9_/~])~(?:[A-Za-z_][\w.-]*)?" + _CHAT_SEP +
    r"|(?<![A-Za-z0-9])[A-Za-z]:[\\/]"
    r"|(?<!\\)\\\\[A-Za-z0-9.-]+\\"
    r"|(?i:(?:%(?:25){0,3}2F){1,3}(?:Users|home|private|var|Volumes)%(?:25){0,3}2F))(?=[^\s|])")
# A path inside an address: after an empty host, as a dev server's own file route, or in one of the usual top folders.
_CHAT_URL_PATH = re.compile(r":///+" + _CHAT_ROOTS + r"/|/@fs/|(?<!:/)/(?:Users|home|private|var|Volumes)/")
_CHAT_PATH_RUN = re.compile(r"(?:\\ |[^\s|<>\"`\u201c\u201d])*")
# A folder or app name goes on over a space: one that macOS has, an app, or words with a slash after them that do not
# read as the sentence around the path.
_CHAT_PATH_NAMES = re.compile(
    r"(?:Application Support|Group Containers|Mobile Documents|Saved Application State|Internet Plug-Ins|Application Scripts"
    r"|Program Files(?: \(x86\))?)(?![A-Za-z0-9])")
_CHAT_APP = re.compile(r"[^\s/\\|<>\"`]+(?: [^\s/\\|<>\"`]+){1,6}?\.app(?![A-Za-z0-9])")
_CHAT_PATH_WORDS = re.compile(
    r"[^\s/\\.]+(?:\.\w+)*(?:(?<![,;:!?)]) (?:[-&]|\([^\s/\\|<>\"`]*|(?<=[A-Za-z] )\d+(?![/\\]\d)"
    r"|(?!(?:a|also|an|and|are|as|at|but|by|for|from|has|in|into|is|it|its|not|of|on|onto|or|over|plus|see|so|than|that|the|then"
    r"|this|to|under|uses|using|via|vs|was|were|when|where|which|while|with)(?![\w'-]))[^\W\d][^\s/\\|<>\"`:=]*)){1,6}(?=[/\\])")
_CHAT_QUOTES = {'"': '"', "'": "'", "`": "`", "\u201c": "\u201d", "\u2018": "\u2019"}


def _chat_path_end(text, start, end):
    """Where the host path text[start:] ends; its first `end` characters are known to be part of it."""
    before = text[max(0, start - 2):start].rstrip("@")[-1:]
    if before in _CHAT_QUOTES:
        close = text.find(_CHAT_QUOTES[before], end, end + 1024)
        if close > 0 and "\n" not in text[start:close]:
            return close
    while True:
        end = _CHAT_PATH_RUN.match(text, end).end()
        name = max(text.rfind("/", start, end), text.rfind("\\", start, end)) + 1
        more = _CHAT_PATH_NAMES.match(text, name) or (
            _CHAT_APP.match(text, name) if text.endswith("Applications/", start, name) else None)
        if not more and not re.search(r"\.\w{1,5}\W*\Z", text[name:end]):   # a file name ends the path
            more = _CHAT_PATH_WORDS.match(text, name)
        if not more or more.end() <= end:
            break
        end = more.end()
    return start + len(re.sub(r"[)\]},;:.!?*_'\u2019]+\Z", "", text[start:end]))


def _redact_chat_paths(text):
    """A message without this computer's paths (including spaced macOS paths); web addresses and routes stay."""
    out, at = [], 0
    while True:
        found = _CHAT_PATH.search(text, at)
        if not found:
            return "".join(out) + text[at:]
        end = found.end()
        if not found["url"]:
            end = max(end, _chat_path_end(text, found.start(), end))
        elif not (_has_host_path(found["url"]) or _CHAT_URL_PATH.search(found["url"])):
            out.append(text[at:end])
            at = end
            continue
        out += text[at:found.start()], "[path]"
        at = end


def _https_url(value):
    value = (value or "").strip()
    if not value.startswith("https://"):
        return ""
    url = value.split(maxsplit=1)[0]
    if len(url) > 2048 or "\\" in url or any(
        ch.isspace() or ord(ch) < 32 or 127 <= ord(ch) <= 159 for ch in url
    ):
        return ""
    try:
        parts = urllib.parse.urlsplit(url)
        _ = parts.port
        if (parts.scheme != "https" or not parts.hostname or parts.username is not None
                or parts.password is not None or "@" in parts.netloc or _has_host_path(url)):
            return ""
    except ValueError:
        return ""
    return url


_NOW_TRUE = frozenset({"true", "yes"})
_NOW_FALSE = frozenset({"false", "no"})


def _parse_now(raw):
    text = _clean_text(_redact_host_paths(raw), 2000)
    value = text.lower()
    if not text or value in _NOW_FALSE:
        return False, ""
    if value in _NOW_TRUE:
        return True, ""
    return True, text


def _printable(value):
    """Tabs and other odd spacing become spaces, so a path beside one keeps its boundary."""
    return "".join(" " if ch.isspace() else ch for ch in value if ch.isspace() or ch.isprintable()).strip()


def _decision_text(value, limit):
    return _clean_text(_redact_host_paths(_printable(value)), limit)


def _parse_actions(raw):
    out, seen = [], set()
    for part in (raw or "").split("|"):
        label = _decision_text(part, 40)
        if label and label not in seen:
            seen.add(label)
            out.append(label)
            if len(out) >= 4:
                break
    return out


def _parse_metrics(raw):
    out = []
    for part in (raw or "").split("|"):
        chunk = _printable(part)
        if not chunk or "::" not in chunk:
            continue
        tone = ""
        if chunk.startswith("\u2713 "):
            tone = "good"
            chunk = chunk[2:].strip()
        elif chunk.startswith("! "):
            tone = "warn"
            chunk = chunk[2:].strip()
        raw_val, raw_label = chunk.split("::", 1)
        value = _decision_text(raw_val, 32)
        label = _decision_text(raw_label, 48)
        if not value or not label:
            continue
        tile = {"value": value, "label": label}
        if tone:
            tile["tone"] = tone
        out.append(tile)
        if len(out) >= 4:
            break
    return out


def _parse_checks(raw):
    out = []
    for part in (raw or "").split("|"):
        chunk = _printable(part)
        if not chunk:
            continue
        ok = True
        if chunk.startswith("! "):
            ok = False
            chunk = chunk[2:].strip()
        elif chunk.startswith("\u2713 "):
            chunk = chunk[2:].strip()
        if "::" in chunk:
            raw_label, raw_meta = chunk.split("::", 1)
        else:
            raw_label, raw_meta = chunk, ""
        label = _decision_text(raw_label, 120)
        if not label:
            continue
        meta = _decision_text(raw_meta, 32)
        out.append({"label": label, "meta": meta, "ok": ok})
        if len(out) >= 6:
            break
    return out


def _columns(text, start=0):
    """The column after text that begins at column start, with tab stops every 4."""
    into = start % 4
    return start - into + len((" " * into + text).expandtabs(4))


def _fence_line(line, fence, quotes, inside):
    """What a line does to an open fence: "code", "close", or "leave" its list item or quote.

    quotes is the fence's blockquote depth; inside is its container's text column, counted
    from the quoted text when there is one."""
    quote = re.match(r"(?:[ \t]*>){%d}" % quotes, line)
    if not quote:
        return "leave"
    text = line[quote.end():].lstrip()
    offset = _columns(line[:len(line) - len(text)])
    if quotes:   # past the mark and its one optional space
        offset = max(0, offset - _columns(quote.group()) - 1)
    if text and offset < inside:
        return "leave"
    text = text.rstrip()
    # A closing run is as long as the opening one and at most 3 columns into the container.
    closes = offset < inside + 4 and text.startswith(fence) and not text.strip(fence[0])
    return "close" if closes else "code"


def _parse_markdown_checks(body):
    """Rows from the first Markdown task list in body, shaped like _parse_checks.

    Fenced and indented code is skipped. Blank and indented lines do not end the list."""
    if not isinstance(body, str) or "[" not in body:
        return []
    out, started = [], False
    lists = [0]   # the text column of each enclosing list item
    fence, quotes, inside = "", 0, 0   # the open fence, its blockquote depth and its container's text column
    for line in body.splitlines():
        if fence:
            effect = _fence_line(line, fence, quotes, inside)
            if effect != "code":
                fence = ""
            if effect != "leave":   # a line outside the fence's container is read as usual
                continue
        bare = line.lstrip()
        if not bare:
            continue
        indent = _columns(line[:len(line) - len(bare)])
        while lists[-1] > indent:
            lists.pop()
        if indent >= lists[-1] + 4:   # an indented code block
            continue
        item, mark, at, column = _TASK_ITEM.fullmatch(line), _FENCE_OPEN.match(line), 0, 0
        if started and not item and not indent:
            break
        while (marker := _LIST_MARKER.match(line, at)):
            at, column = marker.end(), _columns(marker.group(), column)
            lists.append(column)
        if item:
            started = True
            raw_label, _, raw_meta = item.group(2).partition("::")
            label = _decision_text(raw_label, 120)
            if label:
                out.append({"label": label, "meta": _decision_text(raw_meta, 32), "ok": item.group(1) != " "})
                if len(out) >= 6:
                    break
        elif mark:
            marks, fence = mark.groups()
            quotes, inside = marks.count(">"), lists[-1]
            if quotes:   # columns count from the quoted text; only a list inside the quote moves them
                last = marks.rindex(">") + 1
                inside = _columns(line[:mark.start(2)]) - _columns(marks[:last]) - 1 if marks[last:].strip() else 0
    return out


def _strip_outer_bold(text):
    text = text.strip()
    if len(text) >= 4 and text.startswith("**") and text.endswith("**") and "**" not in text[2:-2]:
        return text[2:-2].strip()
    return text


def _split_table_row(line):
    text = line.strip()
    if "|" not in text:
        return None
    if text.startswith("|"):
        text = text[1:]
    if text.endswith("|") and not text.endswith("\\|"):
        text = text[:-1]
    return [cell.replace("\\|", "|").strip() for cell in re.split(r"(?<!\\)\|", text)]


def _parse_markdown_table(body):
    """Extract the first valid GFM pipe table (2..6 cols, 1..8 data rows) from body."""
    if not isinstance(body, str) or "|" not in body:
        return None
    lines = body.splitlines()
    in_fence = False
    i = 0
    while i + 2 < len(lines):
        stripped = lines[i].lstrip()
        if stripped.startswith(("```", "~~~")):
            in_fence = not in_fence
            i += 1
            continue
        if in_fence:
            i += 1
            continue
        header_cells = _split_table_row(lines[i])
        sep_cells = _split_table_row(lines[i + 1]) if header_cells is not None else None
        if (header_cells is None or sep_cells is None
                or not (2 <= len(header_cells) <= 6)
                or len(sep_cells) != len(header_cells)
                or not all(_TABLE_SEP_CELL.fullmatch(cell) for cell in sep_cells)):
            i += 1
            continue
        ncols = len(header_cells)
        headers = [_decision_text(_strip_outer_bold(cell), 40) for cell in header_cells]
        if not any(headers):
            i += 1
            continue
        rows = []
        j = i + 2
        while j < len(lines):
            row_line = lines[j].strip()
            if not row_line or row_line.startswith(("```", "~~~")):
                break
            raw_cells = _split_table_row(lines[j])
            if raw_cells is None:
                break
            if len(rows) < 8:
                padded = (raw_cells + [""] * ncols)[:ncols]
                cells = [_decision_text(_strip_outer_bold(cell), 120) for cell in padded]
                if any(cells):
                    rows.append({
                        "cells": cells,
                        "recommended": "(recommended)" in cells[0].lower(),
                    })
            j += 1
        if rows:
            return {"headers": headers, "rows": rows}
        i = j
    return None


def _build_item(label, title, headers, fields, body, cname, archived=False):
    state_raw = fields.get("state", "").strip()
    state, state_detail = parse_state(state_raw)
    needs_local, needs_ext = _parse_refs(fields.get("needs"), cname)
    serves_local, serves_ext = _parse_refs(fields.get("serves"), cname)
    generic = [[k, v] for k, v in headers if k not in SEMANTIC_FIELDS and v]
    record_day, record_dt = _record_date(fields, fields.get("source", ""))
    priority = _parse_priority(fields.get("priority"))
    now_flag, now_reason = _parse_now(fields.get("now", ""))
    recommended = fields.get("recommend", "").strip().upper()
    choices = []
    for key in "ABCD":
        label_text = _decision_text(fields.get("choice-" + key.lower(), ""), 160)
        if label_text:
            choice = {"key": key, "label": label_text, "recommended": key == recommended}
            note_text = _decision_text(fields.get("choice-" + key.lower() + "-note", ""), 240)
            if note_text:
                choice["note"] = note_text
            choices.append(choice)
    return {
        "id": label,
        "title": title,
        "body": body,
        "archived": archived,
        "state_raw": state_raw,
        "state": state,
        "state_detail": state_detail,
        "due": fields.get("due", "").strip(),
        "_record_day": record_day,
        "_record_dt": record_dt,
        "_lead_days": _lead_days(fields.get("lead")),
        "_priority": priority,
        "priority": priority or "",
        "now_flag": now_flag,
        "now_reason": now_reason,
        "_map_updated": state == "in-progress" and fields.get(USER_REPLY, "").endswith(", via minibrain Map"),
        "lane": fields.get("lane", "").strip(),
        "lane_link": fields.get("lane-link", "").strip(),
        "kind": fields.get("kind", "").strip(),
        "tags": fields.get("tags", "").strip(),
        "source": fields.get("source", "").strip(),
        "summary": fields.get("summary", "").strip(),
        "next": fields.get("next", "").strip(),
        "headers": generic,
        "choices": choices,
        "impact": _decision_text(fields.get("impact", ""), 300),
        "layout": _LAYOUT_VALUES.get(fields.get("layout", "").strip().lower(), ""),
        "effort": _decision_text(fields.get("effort", ""), 32),
        "gate": _decision_text(fields.get("gate", ""), 48),
        "stakes": "high" if fields.get("stakes", "").strip().lower() in _STAKES_HIGH else "",
        "actions": _parse_actions(fields.get("actions", "")),
        "metrics": _parse_metrics(fields.get("metrics", "")),
        "checks": _parse_checks(fields["checks"]) if "checks" in fields else _parse_markdown_checks(body),
        "continuing": _decision_text(fields.get("continuing", ""), 160),
        "delivery": _decision_text(fields.get("delivery", ""), 160),
        "_image_raw": fields.get("image", "").strip(),
        "_file_raws": {slot: fields.get(field, "").strip() for slot, field in FILE_SLOTS},
        "_needs_local": needs_local,
        "_needs_ext": needs_ext,
        "_serves_local": serves_local,
        "_serves_ext": serves_ext,
        "needs": [],
        "serves": [],
        "archived_needs": [],
        "unresolved_needs": [],
        "unresolved_serves": [],
    }


# ---------------------------------------------------------------- read caches
# Parsed files are reused while their (inode, mtime_ns, size) stays the same. Only immutable
# parse results are kept; every load builds fresh item dicts from them, so derive() and
# cross-collection resolution never see another call's state.
_CACHE_LOCK = threading.Lock()
_FILE_CACHE = {}      # str(path) -> (sig, (title, headers, fields, body, seen_keys, parse_errors, content_hash))
_IMAGE_CACHE = {}     # canonical image path -> (stat signature, validated hash or None)
_ARCHIVE_CACHE = {}   # str(archive path) -> (sig, ((rid, title, headers, fields, body), ...), problems, incomplete)
_DIR_CACHE = {}       # str(collection dir) -> ((ino, mtime_ns), md file names)
_SNAPSHOT_CACHE = {}  # load_collections key -> (blocks, warnings, cacheable, next_flip, link_refs)
_FILE_CACHE_MAX = 40960
_SNAPSHOT_MAX = 8


def _stat_sig(path):
    """(inode, mtime_ns, size) without following a symlink, or None."""
    try:
        st = os.lstat(path)
    except OSError:
        return None
    return (st.st_ino, st.st_mtime_ns, st.st_size)


def _cache_get(cache, key, sig):
    with _CACHE_LOCK:
        hit = cache.get(key)
    return hit[1:] if hit and hit[0] == sig else None


def _cache_put(cache, key, value, limit=_FILE_CACHE_MAX):
    with _CACHE_LOCK:
        if len(cache) >= limit and key not in cache:
            cache.clear()
        cache[key] = value


_IMAGE_TYPES = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
                ".webp": "image/webp", ".gif": "image/gif"}
_PREVIEW_TYPES = {".html": "text/html"}
_IMAGE_LIMIT = 10 * 1024 * 1024   # of a preview too
_MAX_RECORD_BYTES = 1024 * 1024
_IMAGE_MAGIC = {"image/png": (b"\x89PNG\r\n\x1a\n",), "image/jpeg": (b"\xff\xd8\xff",),
                "image/gif": (b"GIF87a", b"GIF89a"), "text/html": (b"",)}   # a page can begin with anything


@contextlib.contextmanager
def _directory(path):
    """Pin a canonical directory without following links in any component."""
    fd = os.open(path.anchor, os.O_RDONLY | os.O_DIRECTORY)
    try:
        for part in path.parts[1:]:
            child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = child
        yield fd
    finally:
        os.close(fd)


def _open_regular(path):
    """Open an absolute canonical path without following symlinks during the open."""
    with _directory(path.parent) as fd:
        return _open_regular_at(fd, path.name)


def _open_regular_at(fd, name):
    file_fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
    try:
        if not stat.S_ISREG(os.fstat(file_fd).st_mode):
            raise OSError("not a regular file")
        return os.fdopen(file_fd, "rb")
    except BaseException:
        os.close(file_fd)
        raise


def _file_sig(st):
    return st.st_dev, st.st_ino, st.st_mtime_ns, st.st_size, st.st_ctime_ns


def _read_image(path, mime, sig):
    with _open_regular(path) as handle:
        before = os.fstat(handle.fileno())
        if _file_sig(before) != sig or not 1 <= before.st_size <= _IMAGE_LIMIT:
            return None
        header = handle.read(12)
        if mime == "image/webp":
            valid = header[:4] == b"RIFF" and header[8:12] == b"WEBP"
        else:
            valid = header.startswith(_IMAGE_MAGIC[mime])
        if not valid:
            return None
        payload = header + handle.read(max(0, before.st_size + 1 - len(header)))
        if len(payload) != before.st_size or _file_sig(os.fstat(handle.fileno())) != sig:
            return None
        return payload


def resolve_task_image(collection_dir, raw_image):
    """Return private path and validated raster metadata for a brain-local image."""
    resolved = _resolve_task_image(collection_dir, raw_image)
    return resolved[0] if resolved else None


def resolve_task_preview(collection_dir, raw):
    """The same for the brain-local HTML page a record names."""
    try:
        return _brain_file(collection_dir, raw, _PREVIEW_TYPES)[0]
    except ValueError:
        return None


def _resolve_slot(collection_dir, slot, raw):
    return (resolve_task_preview if slot == "preview" else resolve_task_image)(collection_dir, raw)


def _regular_marker(path):
    try:
        return stat.S_ISREG(path.lstat().st_mode)
    except FileNotFoundError:
        return False


def _resolve_task_image(collection_dir, raw_image, *, need_payload=False):
    try:
        return _brain_file(collection_dir, raw_image, _IMAGE_TYPES, need_payload=need_payload)
    except ValueError:
        return None


def _brain_file(collection_dir, raw, types, *, need_payload=False):
    """((path, MIME type, name, digest), bytes if needed) of the file inside the brain that a record names.
    ValueError says why it is refused, without the path."""
    parts = raw.split("/")
    if (not raw or len(raw) > 260 or raw.startswith(("/", "~"))
            or "\\" in raw or "://" in raw or any(part in ("", ".", "..") for part in parts)
            or any(ord(ch) < 32 or 127 <= ord(ch) <= 159 for ch in raw)):
        raise ValueError("the path must start at the brain's root and stay inside the brain, like work/page.html")
    mime = types.get(Path(raw).suffix)
    if not mime:
        raise ValueError("the file name must end in " + " or ".join(types))
    try:
        folder = Path(os.path.abspath(collection_dir))
        folder = folder.parent.resolve(strict=True) / folder.name
        if not stat.S_ISDIR(folder.lstat().st_mode):
            raise ValueError("the collection must be a folder, not a link")
        root = folder
        for parent in (folder.parent, folder.parent.parent):
            if (_regular_marker(parent / ".minibrain-version")
                    or all(_regular_marker(parent / marker) for marker in ("AGENTS.md", "MEMORY.md", "MAP.md"))):
                root = parent
                break
        candidate = root
        for part in parts:
            if not stat.S_ISDIR(candidate.lstat().st_mode):
                raise ValueError("every folder on the path must be a real one, not a link")
            candidate /= part
        st = candidate.lstat()
        path = Path(os.path.realpath(candidate))
        if (path != candidate or path == root or os.path.commonpath([root, path]) != str(root)
                or not stat.S_ISREG(st.st_mode)):
            raise ValueError("it must be a regular file, not a folder or a link")
        if not 1 <= st.st_size <= _IMAGE_LIMIT:
            raise ValueError("the file is empty or larger than 10 MB")
        sig = _file_sig(st)
        cached = _cache_get(_IMAGE_CACHE, path, sig)
        payload = None
        if cached is None:
            payload = _read_image(path, mime, sig)
            if not payload:
                raise ValueError("the file is not what its name says, or changed while it was read")
            digest = hashlib.sha256(payload).hexdigest()[:12]
            _cache_put(_IMAGE_CACHE, path, (sig, digest))
        else:
            digest = cached[0]
            if need_payload:
                payload = _read_image(path, mime, sig)
                if not payload or hashlib.sha256(payload).hexdigest()[:12] != digest:
                    raise ValueError("the file changed while it was read")
        return (path, mime, _clean_text(path.name, 120), digest), payload if need_payload else None
    except FileNotFoundError:
        raise ValueError("there is no such file; the path starts at the brain's root") from None
    except (OSError, RuntimeError):
        raise ValueError("the file cannot be read") from None


def _task_content_hash(normalized_text, image_digests=None, *, text_hash=None):
    """Reuse the cached text hash when adding resolved images to a loaded task."""
    if text_hash is None:
        text_hash = hashlib.sha256(normalized_text.strip().encode("utf-8")).hexdigest()
    if not image_digests:
        return text_hash
    if isinstance(image_digests, str):
        return hashlib.sha256((text_hash + "\0image:" + image_digests).encode("ascii")).hexdigest()
    pairs = [(slot, image_digests[slot]) for slot, _ in FILE_SLOTS if image_digests.get(slot)]
    if not pairs:
        return text_hash
    if len(pairs) == 1 and pairs[0][0] == "main":
        return hashlib.sha256((text_hash + "\0image:" + pairs[0][1]).encode("ascii")).hexdigest()
    joined = ",".join("%s=%s" % (slot, digest) for slot, digest in pairs)
    return hashlib.sha256((text_hash + "\0images:" + joined).encode("ascii")).hexdigest()


def _slot_digests(folder, image_raws):
    digests = {}
    for slot, raw in image_raws.items():
        image = raw and _resolve_slot(folder, slot, raw)
        if image:
            digests[slot] = image[3]
    return digests


def _read_open_task(collection_dir, item_id, *, entry_id=None, fyi=False):
    if (not isinstance(item_id, str) or not SLUG.fullmatch(item_id)
            or not fyi and _is_ack_entry({"id": entry_id or "", "collection": str(collection_dir)})):
        return None
    try:
        folder = Path(os.path.abspath(collection_dir))
        folder = folder.parent.resolve(strict=True) / folder.name
        if not stat.S_ISDIR(folder.lstat().st_mode):
            return None
        record = folder / (item_id + ".md")
        with _open_regular(record) as handle:
            if os.fstat(handle.fileno()).st_size > _MAX_RECORD_BYTES:
                return None
            raw = handle.read(_MAX_RECORD_BYTES + 1)
        if len(raw) > _MAX_RECORD_BYTES:
            return None
        text = raw.decode("utf-8")
        _, _, fields, _, _, _ = _parse_record(text)
        if parse_state(fields.get("state", ""))[0] == "done":
            return None
        return folder, text, {slot: fields.get(field, "").strip() for slot, field in FILE_SLOTS}
    except (OSError, ValueError, RuntimeError):
        return None


def record_link(collection_dir, item_id):
    """The lane-link that one record names itself, open or done; empty where it names none or cannot be read."""
    try:
        if not SLUG.fullmatch(item_id):
            return ""
        folder = Path(os.path.abspath(collection_dir))
        with _open_regular(folder.parent.resolve(strict=True) / folder.name / (item_id + ".md")) as handle:
            text = handle.read(_MAX_RECORD_BYTES).decode("utf-8", "replace")
        fields = _parse_record(text.replace("\r\n", "\n").replace("\r", "\n"))[2]
    except (OSError, ValueError, RuntimeError):
        return ""
    return fields.get("lane-link", "").strip()


def _folder_id(folder):
    st = folder.lstat()
    return [st.st_dev, st.st_ino]   # registry IDs can be repointed; do not store a host path


def _disk_hash(text, slots=None):
    return _task_content_hash(text.replace("\r\n", "\n"), slots)


def task_version(collection_dir, item_id, *, entry_id=None, edit=None):
    """The checked disk text and the version the user saw. A change to any referenced file ends the match too."""
    record = _read_open_task(collection_dir, item_id, entry_id=entry_id)
    if record is None:
        return None
    folder, text, image_raws = record
    slots = _slot_digests(folder, image_raws) if entry_id is None or SLUG.fullmatch(entry_id) else {}
    digest = _disk_hash(text, slots)
    question = text
    try:
        # abspath collapses ".." before resolving links. Never substitute a different collection.
        if not os.path.samefile(collection_dir, folder):
            return None
        if edit and digest == edit["after"] and _exact(text) == edit["exact"] and _folder_id(folder) == edit["folder"]:
            question = original_task(text, edit)
            if _disk_hash(question, slots) != edit["hash"]:
                return None
        else:
            edit = None
    except (OSError, ValueError, KeyError, TypeError):
        return None
    # The reader canonicalizes parents for asset matching. The writer must check the registered chain itself.
    return {"folder": Path(os.path.abspath(collection_dir)), "text": text, "slots": slots, "disk": digest,
            "question": question, "hash": edit["hash"] if edit else digest, "edit": edit}


def current_task_hash(collection_dir, item_id, *, entry_id=None):
    version = task_version(collection_dir, item_id, entry_id=entry_id)
    return version and version["hash"]


# ---------------------------------------------------------------- replies on open tasks

def _reply_headers(text):
    """Take only the lines Map owns out of a well-formed header. Positions count original lines, including the title."""
    title, headers, fields, _, _, errors = _parse_record(text)
    if not title or errors or "state" not in fields:
        raise ValueError("ambiguous task header")
    lines, start = _record_lines(text)
    removed = [[i, lines[i]] for i, (key, _) in enumerate(headers, start) if key in ("state", "now", USER_REPLY)]
    for i, _ in reversed(removed):
        del lines[i]
    return lines, removed, fields


def _insert_headers(lines, removed):
    for i, line in removed:
        lines.insert(i, line)
    return "".join(lines)


def _exact(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def original_task(text, edit, *, refusal=False):
    """Undo only our exact edit. A failed second send goes back one step, Reopen goes back to the question."""
    if _exact(text) != edit["exact"]:
        raise ValueError("task changed")
    lines, _, _ = _reply_headers(text)
    return _insert_headers(lines, edit.get("previous", edit["original"]) if refusal else edit["original"])


def reply_edit(text, slots, message, at, previous=None):
    """The new text and the small, reversible change kept with a send. Never copy his words into Git."""
    lines, removed, fields = _reply_headers(text)
    state = parse_state(fields["state"])[0]
    if state != ("in-progress" if previous else "awaiting-user"):
        raise ValueError("not a question")
    kind = message["kind"]
    if kind == "choice" and message.get("choice") in {"A", "B", "C", "D"}:
        action = "choice " + message["choice"]
    elif kind == "action" and message.get("action") in _parse_actions(fields.get("actions", "")):
        action = message["action"]
    else:
        action = {"discussion": "message", "answer": "answer", "none-of-these": "none of these"}[kind]
    stamp = datetime.datetime.fromtimestamp(at, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%MZ")
    reply = f"- {USER_REPLY}: {stamp} @ {action}, via minibrain Map"
    for offset, (i, line) in enumerate(removed):
        if FIELD.fullmatch(line.rstrip("\r\n"))[1].lower() == "state":
            ending = line[len(line.rstrip("\r\n")):]
            newline = ending or re.search(r"\r\n|\r|\n", lines[0])[0]
            # A removed header can put a bare CR right next to the LF separating the body.
            if ending == "\r" and lines[i - offset:i - offset + 1] == ["\n"]:
                ending = "\n"
            changed = "- state: in-progress" + newline + reply + ending
            lines.insert(i - offset, changed)
            break
    after = "".join(lines)
    edit = {"hash": message["hash"], "after": _disk_hash(after, slots),
            "exact": _exact(after), "original": removed}
    if previous:
        edit.update(original=previous["original"], previous=removed)
    if len(after.encode("utf-8")) > _MAX_RECORD_BYTES or original_task(after, edit, refusal=True) != text:
        raise ValueError("cannot undo task edit exactly")
    return after, edit


def _writer_busy(folder):
    """Whether a writer of this brain holds its lock. The map only looks and never takes it: minibrain's helper keeps a
    folder at that path and refuses every save while anything else is there."""
    for parent in folder.parents:
        git = parent / ".git"
        if os.path.lexists(git):   # the nearest repository; a link to one elsewhere, as in a worktree, counts as busy
            return git.is_symlink() or not git.is_dir() or os.path.lexists(git / "kb-writer.lock")
    return False


def _exchange(fd, a, b):
    """Atomic replace that keeps the displaced file available for a final comparison. No blind rename fallback."""
    libc = ctypes.CDLL(None, use_errno=True)
    swap = libc.renameatx_np if sys.platform == "darwin" else libc.renameat2
    if swap(fd, os.fsencode(a), fd, os.fsencode(b), 2):   # RENAME_SWAP on macOS, RENAME_EXCHANGE on Linux
        raise OSError(ctypes.get_errno(), "cannot exchange task files")


def _replace_task(folder, item_id, before, after, digest):
    """Exchange in the same directory, checking the old inode and bytes on both sides of the swap."""
    name, tmp = item_id + ".md", ".map-" + uuid.uuid4().hex
    if _writer_busy(folder):
        return False
    with _directory(folder) as fd:
        def info(file):
            return os.stat(file, dir_fd=fd, follow_symlinks=False)

        def unchanged(file, expected, text):
            if not os.path.samestat(info(file), expected):
                return False
            with _open_regular_at(fd, file) as handle:
                return (os.path.samestat(os.fstat(handle.fileno()), expected)
                        and handle.read(_MAX_RECORD_BYTES + 1) == text.encode("utf-8"))

        old = info(name)
        if (not stat.S_ISREG(old.st_mode) or old.st_nlink != 1 or not old.st_mode & 0o222
                or not os.access(name, os.W_OK, dir_fd=fd, follow_symlinks=False)):
            return False
        handle = os.open(tmp, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600, dir_fd=fd)
        cleanup = os.fstat(handle)
        try:
            with os.fdopen(handle, "wb") as out:
                out.write(after.encode("utf-8"))
                out.flush()
                os.fchmod(handle, stat.S_IMODE(old.st_mode))
                if sys.platform == "darwin":
                    # Copy metadata only. The staged data and mode already belong to the new version.
                    with _open_regular_at(fd, name) as source:
                        if not os.path.samestat(os.fstat(source.fileno()), old):
                            return False
                        copyfile_acl, copyfile_xattr = 1, 4
                        ctypes.CDLL(None).fcopyfile(source.fileno(), handle, None, copyfile_acl | copyfile_xattr)
                staged = os.fstat(handle)
            # Re-read after staging, including the images and preview that contributed to the version he saw.
            current = task_version(folder, item_id)
            if not current or current["text"] != before or current["disk"] != digest:
                return False
            if _writer_busy(folder) or _file_sig(info(name)) != _file_sig(old) or _file_sig(info(tmp)) != _file_sig(staged):
                return False
            _exchange(fd, tmp, name)
            cleanup = None
            if unchanged(tmp, old, before):
                cleanup = old
                return True
            # A writer landed between the read and the exchange. Give its version back only over our own.
            racing = info(tmp)
            if unchanged(name, staged, after):
                _exchange(fd, tmp, name)
                if unchanged(tmp, staged, after):
                    cleanup = staged
                elif _file_sig(info(name))[:-1] == _file_sig(racing)[:-1]:
                    # Another save during rollback. Put the newest one back. Neither copy is ours to delete.
                    _exchange(fd, tmp, name)
            return False
        finally:
            # Never unlink an unverified file, including on a second racing exchange.
            with contextlib.suppress(OSError):
                if cleanup and os.path.samestat(info(tmp), cleanup):
                    os.unlink(tmp, dir_fd=fd)


def replace_task(folder, item_id, before, after, digest):
    """Best effort only. A card that cannot be edited never holds up the message."""
    if not SLUG.fullmatch(item_id) or _is_ack_entry({"id": "", "collection": str(folder)}):
        return False
    try:
        return _replace_task(folder, item_id, before, after, digest)
    except (OSError, ValueError, RuntimeError, AttributeError):
        return False


def task_image_result(collection_dir, item_id, slot="main"):
    """Return the verified bytes, MIME type and digest of an open task's or FYI's image slot."""
    if slot not in _IMAGE_SLOT_FIELDS:
        return None
    record = _read_open_task(collection_dir, item_id, fyi=True)
    if record is None:
        return None
    folder, _, image_raws = record
    resolved = _resolve_task_image(folder, image_raws.get(slot, ""), need_payload=True)
    if resolved:
        image, payload = resolved
        return payload, image[1], image[3]
    return None


def task_image_payload(collection_dir, item_id, slot="main"):
    result = task_image_result(collection_dir, item_id, slot=slot)
    return result[:2] if result else None


def task_preview_result(collection_dir, item_id):
    """(verified bytes of the page that an open task names, the task's title), or None."""
    record = _read_open_task(collection_dir, item_id)
    if record is None:
        return None
    folder, normalized, raws = record
    try:
        payload = _brain_file(folder, raws["preview"], _PREVIEW_TYPES, need_payload=True)[1]
    except ValueError:
        return None
    return payload, _redact_host_paths(_parse_record(normalized)[0] or item_id)


def preview_problems(entries):
    """Why a preview that an open record names is not on its card, one line each for the agent that wrote it."""
    problems = []
    for entry in entries:
        for item in _load_all(entry["collection"])[0].values():
            raw = item["_file_raws"]["preview"]
            if not raw or not is_open(item):
                continue
            try:
                if _is_ack_entry(entry):
                    raise ValueError("only a task can have one, not an FYI")
                if not all(SLUG.fullmatch(part) for part in (entry["id"], item["id"])):
                    raise ValueError("the record's file name is not a valid ID")
                _brain_file(entry["collection"], raw, _PREVIEW_TYPES)
            except ValueError as error:
                problems.append("%s/%s: preview not shown: %s" % (entry["id"], item["id"], error))
    return problems


def _parse_archive(text, archive_name):
    archived, block, problems, incomplete = {}, None, [], False
    for line in re.findall(r"[^\n]*\n|[^\n]+\Z", text):
        start = ARCHIVED.fullmatch(line)
        if block is None and start:
            rid = start.group(1)
            if rid in archived:
                problems.append("%s: %s archived twice" % (archive_name, rid))
            block = (rid, [])
        elif block and line in ("<!-- end archived: %s -->%s" % (block[0], end) for end in ("\n", "\r\n")):
            rid, block_lines = block
            if rid not in archived:
                title, headers, fields, body, _, _ = _parse_record("".join(block_lines))
                archived[rid] = (rid, title, tuple(headers), fields, body)
            block = None
        elif block is not None:
            block[1].append(line)
        elif ARCHIVE_MARKER.search(line) or (archived and line.strip()):
            problems.append("%s: malformed archive marker" % archive_name)
            incomplete = True
            break
    if block:
        problems.append("%s: archive block %s has no end marker" % (archive_name, block[0]))
        incomplete = True
    return tuple(archived.values()), tuple(problems), incomplete


def _load_archived(folder, cname):
    """(archived_items_by_id, problems, incomplete) from optional collection.<name>.archive.md."""
    archive_path = folder.parent / (folder.name + ".archive.md")
    try:
        st = archive_path.lstat()
    except FileNotFoundError:
        return {}, [], False
    except OSError:
        return {}, ["%s: archive file is unreadable" % archive_path.name], True
    if not stat.S_ISREG(st.st_mode) or stat.S_ISLNK(st.st_mode):
        return {}, ["%s: archive is not a regular file" % archive_path.name], True
    sig = (st.st_ino, st.st_mtime_ns, st.st_size)
    hit = _cache_get(_ARCHIVE_CACHE, str(archive_path), sig)
    if hit is None:
        try:
            text = archive_path.read_text(encoding="utf-8")
        except (OSError, UnicodeError) as error:
            return {}, ["%s: unreadable (%s)" % (archive_path.name, type(error).__name__)], True
        hit = _parse_archive(text, archive_path.name)
        _cache_put(_ARCHIVE_CACHE, str(archive_path), (sig,) + hit)
    templates, problems, incomplete = hit
    archived = {rid: _build_item(rid, title, headers, fields, body, cname, archived=True)
                for rid, title, headers, fields, body in templates}
    return archived, list(problems), incomplete


def _closure(start, edges):
    seen, stack = set(), list(edges.get(start, ()))
    while stack:
        node = stack.pop()
        if node not in seen and node != start:
            seen.add(node)
            stack.extend(edges.get(node, ()))
    return seen


def _cycle(edges):
    """One cycle in an adjacency mapping {id: [dep_id, ...]} as a list of IDs, or None."""
    done, active = set(), []

    def visit(node):
        if node in done:
            return None
        if node in active:
            return active[active.index(node):] + [node]
        active.append(node)
        for other in edges.get(node, ()):
            if other in edges:
                found = visit(other)
                if found:
                    return found
        active.pop()
        done.add(node)
        return None

    for node in edges:
        found = visit(node)
        if found:
            return found
    return None


def _graph_edges(items, archived=None):
    """Build directed dependency edges (needs + non-redundant reversed serves) for layout and cycles."""
    all_items = dict(archived or {})
    all_items.update(items)
    deps = {}
    for key, item in all_items.items():
        row = [ref for ref in item["needs"] if ref in all_items]
        for ref_info in item.get("archived_needs", ()):
            ref = ref_info["id"] if isinstance(ref_info, dict) else ref_info
            if ref in all_items and ref not in row:
                row.append(ref)
        deps[key] = row
    # Reverse serves: if child serves parent, parent sits left of child in the dependency graph.
    for child_id, item in all_items.items():
        for target_id in item["serves"]:
            if target_id not in all_items:
                continue
            if target_id == child_id:
                if child_id not in deps[target_id]:
                    deps[target_id].append(child_id)
                continue
            if child_id not in _closure(target_id, deps):
                deps[target_id].append(child_id)
    return deps


def _load_all(collection_dir, warn_external=True):
    """(active_items, archived_items, problems, warnings, incomplete) for one collection."""
    folder = Path(collection_dir)
    cname = _collection_name(folder)
    items, problems, warnings = {}, [], []
    try:
        st = folder.lstat()
        if not stat.S_ISDIR(st.st_mode) or stat.S_ISLNK(st.st_mode):
            return {}, {}, ["collection folder is not a regular directory: %s" % cname], [], True
        entries = sorted(folder.iterdir(), key=lambda p: p.name)
    except OSError:
        return {}, {}, ["collection folder is unreadable: %s" % cname], [], True

    archived, archive_problems, incomplete = _load_archived(folder, cname)
    problems.extend(archive_problems)

    seen_keys_by_id = {}
    for path in entries:
        if path.suffix != ".md":
            continue
        try:
            pst = path.lstat()
            if not stat.S_ISREG(pst.st_mode):
                problems.append("%s: skipped non-regular file" % path.name)
                incomplete = True
                continue
            sig = (pst.st_ino, pst.st_mtime_ns, pst.st_size)
            hit = _cache_get(_FILE_CACHE, str(path), sig)
            if hit is None:
                normalized = path.read_bytes().decode("utf-8").replace("\r\n", "\n")
                title, headers, fields, body, seen_keys, parse_errors = _parse_record(normalized.replace("\r", "\n"))
                hit = (title, tuple(headers), fields, body, frozenset(seen_keys), tuple(parse_errors),
                       _task_content_hash(normalized))
                _cache_put(_FILE_CACHE, str(path), (sig, hit))
            else:
                hit = hit[0]
            title, headers, fields, body, seen_keys, parse_errors, content_hash = hit
        except (OSError, UnicodeError) as error:
            problems.append("%s: unreadable (%s)" % (path.name, type(error).__name__))
            incomplete = True
            continue
        label = path.stem
        for err in parse_errors:
            problems.append("%s: %s" % (label, err))
        if label in archived:
            problems.append("%s: archived ID reused by an active record" % label)
        items[label] = _build_item(label, title, headers, fields, body, cname, archived=False)
        items[label]["content_hash"] = content_hash
        journey = fields.get("journey", "")
        if ("duplicate header field journey" not in parse_errors and journey.count("/") == 1
                and all(SLUG.fullmatch(part) for part in journey.split("/"))):
            items[label]["_journey_ref"] = journey
        seen_keys_by_id[label] = seen_keys

    # Resolve archived internal needs/serves so multi-hop archived chains work cleanly.
    for item in archived.values():
        item["needs"] = [r for r in item["_needs_local"] if r in items]
        item["archived_needs"] = [
            {"id": r, "done": archived[r]["state"] == "done"}
            for r in item["_needs_local"] if r in archived
        ]
        item["serves"] = [r for r in item["_serves_local"] if r in items or r in archived]

    for item in items.values():
        label = item["id"]
        seen_keys = seen_keys_by_id[label]
        if not item["title"]:
            problems.append("%s: missing '# Title' line" % label)
        if not SLUG.match(label):
            warnings.append("%s: id is not a valid slug" % label)
        near = near_miss_state(item["state_raw"])
        if near:
            warnings.append("%s: state '%s' looks like reserved '%s'" % (label, item["state_raw"], near))
        if "lead" in seen_keys and item["_lead_days"] is None:
            warnings.append("%s: lead must be an integer from 1 to 3650 days" % label)
        if "priority" in seen_keys and item["_priority"] is None:
            warnings.append("%s: priority must be high, medium, or low" % label)
        if item["due"] and _parse_record_date(item["due"])[0] is None:
            problems.append("%s: due must be YYYY-MM-DD or YYYY-MM-DDTHH:MMZ" % label)
        if item["tags"]:
            bad_tags = [t for t in item["tags"].split() if not t.startswith("#") or len(t) == 1]
            if bad_tags:
                problems.append("%s: tags must start with # and have a name" % label)
        if "source" in seen_keys:
            src = item["source"]
            loc, sep, obs = src.rpartition(" @ ")
            if src != "unknown" and not (sep and loc.strip() and obs.strip()):
                problems.append("%s: source needs '<location> @ <observation>' or unknown" % label)

        # Resolve local needs and serves; external 'col/id' refs are resolved across the registry
        # when registered collections are loaded, or reported unresolved standalone.
        for ref in item["_needs_local"]:
            if ref in items:
                item["needs"].append(ref)
            elif ref in archived:
                item["archived_needs"].append({"id": ref, "done": archived[ref]["state"] == "done"})
            else:
                item["unresolved_needs"].append(ref)
        for ref in item["_serves_local"]:
            if ref in items:
                item["serves"].append(ref)
            elif ref in archived:
                continue
            else:
                item["unresolved_serves"].append(ref)
        if warn_external:
            # Warn on broken local refs; standalone check cannot see collections.json, so cross-collection
            # refs are shown as unresolved in standalone documents without warning during `check`.
            if item["unresolved_needs"]:
                warnings.append("%s: unresolved needs: %s" % (label, ", ".join(item["unresolved_needs"])))
            if item["unresolved_serves"]:
                warnings.append("%s: unresolved serves: %s" % (label, ", ".join(item["unresolved_serves"])))
            item["unresolved_needs"].extend(item["_needs_ext"])
            item["unresolved_serves"].extend(item["_serves_ext"])

    deps = _graph_edges(items, archived)
    cycle = _cycle(deps)
    if cycle:
        problems.append("needs cycle: " + " -> ".join(cycle))
    return items, archived, problems, warnings, incomplete


def load(collection_dir):
    """(items_by_id, problems, warnings) for one collection.<name>/ folder.

    Read-only. Messages never contain host filesystem paths beyond the collection folder name.
    """
    items, _, problems, warnings, _ = _load_all(collection_dir)
    return items, problems, warnings


# ---------------------------------------------------------------- derivation & graph

def _now_parts(now=None):
    """(today, tz, epoch) for derive(): tz converts timed values, epoch is None for date-only `now`.

    With `now=None` the tz is None so naive and aware times follow the machine's local zone,
    including daylight saving changes between today and the deadline.
    """
    if now is None:
        now_dt = datetime.datetime.now().astimezone()
        return now_dt.date(), None, int(now_dt.timestamp())
    if isinstance(now, datetime.datetime):
        return now.date(), now.tzinfo, int(now.timestamp())
    return now, None, None


def _timed_due(raw, now_tz):
    """(local due day, due_at epoch or None) for a `due:` value; (None, None) when invalid."""
    due_day, due_dt = _parse_record_date(raw)
    if due_dt is None:
        return due_day, None
    if due_dt.tzinfo is not None:
        return due_dt.astimezone(now_tz).date(), int(due_dt.timestamp())
    return due_dt.date(), int(due_dt.replace(tzinfo=now_tz).timestamp())


# Same pattern as DELIVERY_DATE in web/util.js. Fractional seconds stay in the token, so a time this app
# does not read leaves the whole value as free text instead of losing its offset.
_DELIVERY_DATE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}(?:[Tt][^\s.,;()\[\]}]+(?:[.,][0-9][^\s.,;()\[\]}]*)?)?(?=$|[\s;(\[]|[.,](?![0-9]))")


def _timed_delivery(raw, now_tz):
    """(local day, epoch or None) for a `delivery:` value that opens with a date; (None, None) for free text."""
    match = _DELIVERY_DATE.match(raw)
    if not match:
        return None, None
    try:
        return _timed_due(match.group(), now_tz)
    except (OverflowError, ValueError):   # any text is valid here, even a time no zone can express
        return None, None


def _now_band(overdue, days, due_at, now_epoch, flagged, priority):
    """Return the sort bucket and display kind for an item already in Now."""
    if overdue:
        return 0, "overdue"
    if days == 0 or (due_at is not None and now_epoch is not None
                     and 0 < due_at - now_epoch <= IMMINENT_WINDOW_SECONDS):
        return 1, "soon"
    if flagged and priority == "high":
        return 2, "flag"
    if days is not None and 0 <= days <= SOON_WINDOW_DAYS:
        return 3, "soon"
    if flagged:
        return (6 if priority == "low" else 4), "flag"
    return 5, "due"


def derive(items, archived=None, now=None, external_items=None, *, is_ack=False):
    """Compute task tiers and Roadmap flags on every active record in place."""
    today, now_tz, now_epoch = _now_parts(now)
    ext, archive = external_items or {}, archived or {}
    for item in items.values():
        opened = is_open(item)
        state = item["state"]
        due, due_at = _timed_due(item["due"], now_tz)
        days = (due - today).days if due is not None else None
        record_day = item.get("_record_day")
        record_dt = item.get("_record_dt")
        record_at = None
        if record_dt is not None:
            tz = now.tzinfo if isinstance(now, datetime.datetime) else None
            if record_dt.tzinfo is not None:
                record_day = record_dt.astimezone(tz).date()
                record_at = int(record_dt.timestamp())
            else:
                record_day = record_dt.date()
                record_at = int(record_dt.replace(tzinfo=tz).timestamp())
        age = (today - record_day).days if record_day is not None else None
        lead = item.get("_lead_days") or DEFAULT_LEAD_DAYS
        if due_at is not None and now_epoch is not None:
            overdue = opened and now_epoch >= due_at
        else:
            overdue = opened and days is not None and days < 0
        # Display only: a delivery date never affects the tier, overdue, attention or sort order.
        if is_ack:
            item["delivery"] = ""   # news has nothing left to deliver
        delivery_day, delivery_at = _timed_delivery(item["delivery"], now_tz)
        if delivery_at is not None and now_epoch is not None:
            past_delivery = opened and now_epoch >= delivery_at
        else:
            past_delivery = opened and delivery_day is not None and delivery_day < today
        blockers, all_needs = [], []
        if opened and not is_ack:
            for ref in item["needs"]:
                target = items.get(ref, ext.get(ref)) or {}
                label = target.get("title") or ref
                all_needs.append(label)
                if target.get("state") != "done":
                    blockers.append(label)
            for ref in item["archived_needs"]:
                label = archive.get(ref["id"], {}).get("title") or ref["id"]
                all_needs.append(label)
                if not ref["done"]:
                    blockers.append(label)
            blockers.extend(item["unresolved_needs"])
            all_needs.extend(item["unresolved_needs"])
        blocked = bool(opened and not is_ack and (state == "blocked" or blockers))
        tier, bucket, kind, enters, stale, waiting = "", None, "", "", False, []
        flagged = bool(item.get("now_flag") or item.get("now_reason"))
        if opened and is_ack:
            tier = "ack"
        elif opened:
            if (state == "blocked" and all_needs) or (state == "awaiting-user" and blockers):
                waiting = [_clean_text(_redact_host_paths(name), 240)
                           for name in (blockers or all_needs)]
                waiting = list(dict.fromkeys(filter(None, waiting)))
            if state != "awaiting-user":
                tier = "team"
            elif blockers:
                tier = "coming"
            elif overdue or (days is not None and 0 <= days <= lead) or flagged:
                tier = "now"
                bucket, kind = _now_band(overdue, days, due_at, now_epoch, flagged, item.get("priority"))
            else:
                tier = "later"
                if due is not None and lead < due.toordinal():
                    enters = (due - datetime.timedelta(days=lead)).isoformat()
                stale = due is None and age is not None and age >= STALE_LATER_DAYS
        item.update(open=opened, overdue=overdue, attention=tier == "now", blocked=blocked,
                    due_epoch=due_at if due_at is not None else _due_epoch(due), due_at=due_at,
                    due_date=due.isoformat() if due else "", days_until_due=days, tier=tier, now_bucket=bucket,
                    now_kind=kind, lead=lead, enters_now=enters, stale=stale, waiting_on=waiting,
                    record_date=record_day.isoformat() if record_day else "", record_at=record_at, record_age_days=age,
                    delivery_date=delivery_day.isoformat() if delivery_day else "", delivery_at=delivery_at,
                    past_delivery=past_delivery)


def collection_hints(blocks, *, text_hints=False, today=None):
    """Advisory checks on the primary CLI snapshot only. Group by collection, never quote record text."""
    today = today or datetime.date.today()
    if text_hints:
        login = os.environ.get("USER", "").strip()
        person = r"you|your|(?:the\s+)?(?:user|founder)" + ("|" + re.escape(login) if login else "")
        waiting = re.compile(r"\b(?:wait(?:s|ing)?\s+(?:for|on)|await(?:s|ing)?|blocked(?:\s+(?:by|on))?|"
                             r"pending|needs?(?:\s+from)?|ready\s+for)\s+(?:" + person + r")\b", re.I)
    for block in blocks:
        if not SLUG.fullmatch(block["id"]):
            continue
        missing = high = aging = 0
        entries, possible = [], []
        for item in block["items"]:
            state = item["state"]
            if state == "awaiting-user" and block.get("role") != "acknowledgment" and item["tier"] != "ack":
                flagged = item.get("now_flag") or item.get("now_reason")
                if not item.get("priority"):
                    missing += 1
                elif (item["priority"] == "high" and not flagged and not item.get("due")
                      and not item.get("blocked") and item["tier"] != "coming"):
                    high += 1
                days = item.get("days_until_due")
                if (item["tier"] == "later" and not flagged and not item.get("blocked")
                        and days is not None and item["lead"] < days <= SOON_WINDOW_DAYS):
                    entries.append(item["enters_now"])
            if state == "in-progress" and item.get("record_date"):
                if (today - datetime.date.fromisoformat(item["record_date"])).days > 14:
                    aging += 1
            if text_hints and state in ("in-progress", "blocked") and SLUG.fullmatch(item["id"]):
                fields = [item.get(k) for k in ("state_raw", "title", "summary", "next", "now_reason")]
                if any(waiting.search(text) for text in fields + item.get("waiting_on", []) if text):
                    possible.append(item["id"])
        parts = []
        if missing:
            parts.append(f"{missing} awaiting-user without priority")
        if high:
            parts.append(f"advisory: {high} high without now or due (is work blocked?)")
        if entries:
            dates = ", ".join(sorted(set(entries)))
            parts.append(f"advisory: {len(entries)} due within 7 days with short lead (enters Now: {dates})")
        if aging:
            parts.append(f"aging review: {aging} in-progress older than 14 days")
        if possible:
            parts.append(f"possible waits for user: {len(possible)} ({', '.join(possible)})")
        if parts:
            yield "hint: %s: %s" % (block["id"], " | ".join(parts))


def has_graph_links(items, has_incoming=False):
    """True when at least one active item declares needs/serves or receives cross-collection links."""
    if has_incoming:
        return True
    return any(
        item["needs"] or item["serves"] or item["archived_needs"]
        or item["unresolved_needs"] or item["unresolved_serves"]
        for item in items.values()
    )


def graph(items, archived=None):
    """(active_deps, roots, loose, waiting_counts) for layout and graph rendering."""
    all_items = dict(archived or {})
    all_items.update(items)
    deps = _graph_edges(items, archived)
    active_deps = {k: [ref for ref in deps.get(k, ()) if ref in items] for k in items}

    in_deg = {k: 0 for k in items}
    for k, targets in active_deps.items():
        for t in targets:
            if t in in_deg and t != k:
                in_deg[t] += 1

    sort_key = lambda k: ((items[k]["title"] or k).lower(), k)
    roots = sorted((k for k in items if in_deg[k] == 0 and active_deps[k]), key=sort_key)
    loose = sorted((k for k in items if in_deg[k] == 0 and not active_deps[k]), key=sort_key)

    # Any node trapped in a cycle with no in-degree-0 ancestor still gets a root so nothing vanishes.
    reached = set(roots) | set(loose)
    for r in roots:
        reached |= _closure(r, active_deps)
    for k in sorted(items, key=sort_key):
        if k not in reached:
            roots.append(k)
            reached.add(k)
            reached |= _closure(k, active_deps)

    waiting = {k: 0 for k in all_items}
    for k, item in all_items.items():
        if is_open(item):
            for prereq in _closure(k, deps):
                if prereq in waiting:
                    waiting[prereq] += 1
    return active_deps, roots, loose, waiting


# ---------------------------------------------------------------- lane-links that lead nowhere

def stale_lane_links(entries, item_links, saved, agents, allowed_schemes=ALLOWED_LINK_SCHEMES):
    """Explicit lane-links that name no saved tab of their own app, one group per owner.

    entries: registry entries (watched-folder `scope` entries ignore lane-links and are skipped);
    item_links: open record overrides from load_collections(link_refs=...); saved: every saved
    tab and window as {id, ws, tab} (ws alone for a window), and every T3 Code thread with its open_url;
    agents: a Roster, or the agents for one. A group's `suggested_id` is the one agent that its records go to now or
    may still belong to (Route.offer). Returns path-free dicts for the page.
    A link is also alive when the app that stands in for its own (see Roster) has that session.
    """
    roster = agents if isinstance(agents, Roster) else Roster(agents, entries, {"sessions": saved})
    saved = [address(s) for s in saved]
    ids = {(app, sid) for app, sid, _, _ in saved}
    pairs = {(app, sid, ws) for app, sid, ws, _ in saved}
    tabs = {(app, ws, tab) for app, _, ws, tab in saved}
    spaces = {(app, ws) for app, _, ws, _ in saved}

    def dead(app, sid, ws, tab):   # of a link with an identity: a session, a workspace tab or a workspace
        if app == T3_SCHEME and ws and (app, ws) not in spaces:
            return False   # a thread of another environment than the one on the map
        if sid:
            alias = roster.aliases.get(app)
            return ((app, sid, ws) not in pairs if ws else (app, sid) not in ids) and (not alias or dead(alias, sid, ws, tab))
        return (app, ws, tab) not in tabs if tab else (app, ws) not in spaces

    groups, by_id = {}, {entry["id"]: entry for entry in entries}

    def add(raw_link, lane, kind, value, entry, explicit_lane=None):
        parts = link_parts(raw_link, allowed_schemes)
        identity = link_identity(parts)
        if not identity or not dead(parts[0], *parts[2:]):
            return
        lane = (lane or "").strip()
        key = hashlib.sha256("\0".join((*identity, lane.lower())).encode("utf-8")).hexdigest()[:12]
        if key not in groups:
            _, _, sid, ws, tab = parts
            groups[key] = {"key": key, "lane": _redact_host_paths(lane), "old_target": _redact_host_paths(sid or tab or ws)[:8].upper(),
                           "old_link_digest": lane_link_digest(raw_link, allowed_schemes),
                           "collections": [], "items": [], "_lane": lane.lower(), "_agents": set()}
        if kind == "items":
            routed = roster.confirmed_override(entry, explicit_lane, raw_link)
            if routed:
                value["routed_to"] = routed
        groups[key][kind].append(value)
        route = roster.route(entry or {"lane": "", "lane_link": ""}, lane, raw_link)
        groups[key]["_agents"].add(route.agent or route.offer)

    for entry in entries:
        if entry.get("scope") or not entry.get("lane_link"):
            continue
        add(entry["lane_link"], entry.get("lane"), "collections", {
            "id": entry["id"], "title": _redact_host_paths(entry["title"]),
            "role": "acknowledgment" if _is_ack_entry(entry) else "tasks"}, entry)
    for ref in item_links:
        add(ref["lane_link"], ref["lane"], "items", {
            "source": ref["source"], "source_title": _redact_host_paths(ref["source_title"]),
            "id": ref["id"], "title": _redact_host_paths(ref["title"])}, by_id.get(ref["source"]),
            ref.get("explicit_lane", ref["lane"]))

    out = []
    for group in sorted(groups.values(), key=lambda g: (g["_lane"], g["key"])):
        del group["_lane"]
        found = group.pop("_agents")
        if len(found) == 1 and None not in found:
            group["suggested_id"] = found.pop()
        out.append(group)
    return out


def _later_band(item, scheduled):
    """Use derived calendar days so the browser and CLI rank the same snapshot."""
    if not scheduled and item["stale"]:
        return 5
    high = item.get("priority") == "high"
    days = item.get("days_until_due")
    if high and (not scheduled or days is not None and days - item["lead"] <= SOON_WINDOW_DAYS):
        return 1
    if days is not None and days <= 10:
        return 2
    return 3 if high else 4


def _item_sort_key(item):
    tier, rid = item["tier"], item["id"]
    due_date = item.get("due_date", item["due"])   # serialized nodes carry the normalized day as "due"
    date_rank = (-int(item["record_date"].replace("-", "") or 0),
                 -(item["record_at"] if item.get("record_at") is not None else -1))
    prio = _PRIORITY_RANK.get(item.get("priority", ""), 1)
    if tier == "now":
        bucket = item["now_bucket"]
        if bucket in (2, 4, 6):
            return (0, bucket, date_rank, rid)
        due_at = item.get("due_at")
        return (0, bucket, due_date, due_at if due_at is not None else float("inf"), prio, rid)
    if tier == "ack":
        return (1, date_rank, rid)
    if tier == "later":
        schedule = (0, item["enters_now"] or due_date) if due_date else (1, date_rank)
        return (2, _later_band(item, bool(due_date)), prio, schedule, rid, item.get("source", ""))
    return (3, 0 if item["state"] == "in-progress" else 1 if item["blocked"] else 2,
            due_date or "9999", rid)


def _closed_routes(rec, ids, roster):
    """{id: agent id} for those of `ids` that are closed tasks in this collection, active or archived."""
    if not ids or _is_ack_entry(rec["entry"]):
        return {}
    found = [rec["items"].get(rid) or rec["archived"].get(rid) for rid in ids]
    agents = {it["id"]: roster.route(rec["entry"], it["lane"], it["lane_link"]).agent for it in found if it and not is_open(it)}
    return {rid: agent for rid, agent in agents.items() if agent}


def _watched_statuses(by_id, watched_keys):
    """{card_key: 'open'|'done'|'missing'|'removed'|'unconfirmed'} for watched '<col>/<id>' card keys.

    Never conflates disappearance or a read error with explicit 'done'.
    """
    out = {}
    for card_key in watched_keys:
        if not isinstance(card_key, str) or "/" not in card_key:
            continue
        col, _, rid = card_key.partition("/")
        if not col or not rid:
            continue
        rec = by_id.get(col)
        if rec is None:
            out[card_key] = "removed"
            continue
        if rec["items"] is None:
            out[card_key] = "unconfirmed"
            continue
        item = rec["items"].get(rid)
        if item is not None:
            out[card_key] = "open" if is_open(item) else "done"
            continue
        arch = (rec["archived"] or {}).get(rid)
        if arch is not None:
            out[card_key] = "done" if arch.get("state") == "done" else "missing"
            continue
        out[card_key] = "unconfirmed" if rec["incomplete"] else "missing"
    return out


def question_blocks(entry, it, keep=None):
    """The public decision fields, with either live links or copies of these exact bytes."""
    out = {field: it[field] for field in ("impact", "layout", "effort", "gate", "stakes", "actions",
                                         "metrics", "checks", "continuing") if it[field]}
    if it["choices"]:
        out["choices"] = [dict(c) for c in it["choices"]]
    if it["delivery"]:
        out.update({field: it[field] for field in _DELIVERY_FIELDS if field in it})
    table = _parse_markdown_table(it["body"])
    if table:
        out["table"] = table
    source, item = entry["id"], it["id"]
    if not all(SLUG.fullmatch(part) for part in (source, item)):
        return out
    digests = {}
    choices = {c["key"]: c for c in out.get("choices", ())}
    for slot, _ in FILE_SLOTS:
        raw = it["_file_raws"].get(slot)
        if not raw:
            continue
        preview = slot == "preview"
        try:
            (path, _, name, digest), payload = _brain_file(
                entry["collection"], raw, _PREVIEW_TYPES if preview else _IMAGE_TYPES, need_payload=keep is not None)
        except ValueError:
            continue
        digests[slot] = digest
        if keep:
            saved = keep(path.suffix, payload)
            if not saved:
                continue
            route = "kept/" + saved
        else:
            route = source + "/" + item
            if not preview:
                route += ("" if slot == "main" else "/" + slot) + "?v=" + digest
        if preview:
            out.update(preview="/api/task-preview/" + route, preview_name=name)
            continue
        image = {"url": "/api/task-image/" + route, "name": name, "hash": digest}
        if slot in ("main", "prev"):
            out["image" if slot == "main" else "prev_image"] = image
        elif slot.upper() in choices:
            choices[slot.upper()]["image"] = image
    if digests:
        out["content_hash"] = _task_content_hash(None, digests, text_hash=it["content_hash"])
    return out


def fyi_blocks(entry, it):
    """What an FYI shows besides its words. Its content hash stays that of the record, so a new picture never undoes an Ack."""
    blocks = question_blocks(entry, it)
    return {field: blocks[field] for field in ("image", "prev_image", "metrics", "impact", "checks", "table")
            if field in blocks}


def _summarize_loaded(entry, items, archived, incomplete, roster, now=None, external_items=None, has_incoming=False,
                      include_journey=False):
    """Build one unified Agents Map collection block from already-loaded items. `agent_why` and `owner_why`: why nobody
    has an item or the collection (see routing)."""
    is_ack = _is_ack_entry(entry)
    derive(items, archived=archived, now=now, external_items=external_items, is_ack=is_ack)
    is_graph = False if is_ack else has_graph_links(items, has_incoming=has_incoming)
    open_items = sorted((it for it in items.values() if it["open"]), key=_item_sort_key)
    owner = roster.owner(entry)
    out, lane_counts = [], {}
    for it in open_items:
        agent_id, why = roster.route(entry, it["lane"], it["lane_link"])[:2]
        eff_lane = it["lane"] or entry["lane"]
        if agent_id:
            slot = lane_counts.setdefault(agent_id, {"lane": _redact_host_paths(eff_lane), "open": 0, "attention": 0,
                                                     "now": 0, "later": 0, "coming": 0})
            slot["open"] += 1
            if it["attention"]:
                slot["attention"] += 1
            if it["tier"] in ("now", "later", "coming"):
                slot[it["tier"]] += 1
        out.append({
            **{key: it[key] for key in ("tier", "now_bucket", "now_kind", "now_flag", "now_reason", "lead", "priority",
                                        "days_until_due", "enters_now", "record_date", "record_at", "stale", "waiting_on")},
            "serves": [ref if "/" in ref else entry["id"] + "/" + ref for ref in it["serves"]
                       if all(SLUG.fullmatch(part) for part in ref.split("/"))],
            "summary": _card_text(it["summary"], 8000),
            "next": _card_text(it["next"], 2000),
            "id": it["id"],
            "source": entry["id"],
            "source_title": _redact_host_paths(entry["title"]),
            "has_graph": is_graph,
            "title": _redact_host_paths(it["title"] or it["id"]),
            "state": _redact_host_paths(it["state"]),
            "state_detail": _redact_host_paths(it["state_detail"]),
            "state_raw": _redact_host_paths(it["state_raw"]),
            "due": it["due_date"],
            "due_epoch": it["due_epoch"],
            "due_at": it["due_at"],
            "attention": it["attention"],
            "blocked": it["blocked"],
            "overdue": it["overdue"],
            "lane": _redact_host_paths(eff_lane),
            "kind": _redact_host_paths(it["kind"]),
            "agent": agent_id,
            "content_hash": it["content_hash"],
            **({"map_updated": True} if not is_ack and it.get("_map_updated") else {}),
        })
        if why:
            out[-1]["agent_why"] = why
        if include_journey and "_journey_ref" in it:
            out[-1]["journey"] = it["_journey_ref"]
        if is_ack:
            out[-1].update({
                "record_source": _clean_text(_redact_host_paths(it["source"]), 500),
                "source_url": _https_url(it["source"]),
                **fyi_blocks(entry, it),
            })
        else:
            out[-1].update(question_blocks(entry, it))
    block = {
        "id": entry["id"],
        "title": _redact_host_paths(entry["title"]),
        "lane": _redact_host_paths(entry["lane"]),
        "owner_id": owner.agent,
        **({"owner_why": owner.why} if owner.why else {}),
        **{tier: sum(it["tier"] == tier for it in out) for tier in ("now", "later", "coming")},
        "has_graph": is_graph,
        "open": len(out),
        "attention": sum(1 for it in out if it["attention"]),
        "lanes": lane_counts,
        "items": out,
    }
    if is_ack:
        block["role"] = "acknowledgment"
    warnings = []
    if incomplete:
        block["incomplete"] = True
        warnings.append("Collection '%s' is partly unreadable." % block["title"])
    return block, warnings


def collection_summary(
    collection_dir,
    agents,
    source_id,
    title="",
    lane="",
    lane_link="",
    now=None,
    *,
    include_journey=False,
):
    """Build one unified Agents Map collection block (open items + graph flag) without writing files.

    Returns (block_or_none, warnings). Never leaks host paths.
    """
    label = title or _collection_name(collection_dir).replace("-", " ").title()
    items, archived, _, _, incomplete = _load_all(collection_dir)
    if not items and incomplete:
        return None, ["Collection '%s' is unreadable." % _redact_host_paths(label)]
    entry = {"id": source_id, "collection": str(collection_dir), "title": label, "lane": lane, "lane_link": lane_link}
    return _summarize_loaded(entry, items, archived, incomplete, Roster(agents, [entry]), now=now, include_journey=include_journey)


# ---------------------------------------------------------------- validation, document & registry

def validate(collection_dir, now=None):
    """(record_count, problems, warnings) without depending on full document rendering."""
    items, archived, problems, warnings, _ = _load_all(collection_dir)
    if items:
        derive(items, archived=archived, now=now)
    return len(items), problems, warnings


def _build_document(items, archived, problems, warnings, cname, title="", lane="", collection_id="", now=None, is_graph=None):
    """Serialize one already-derived item graph into a schema-2 Roadmap document."""
    active_deps, roots, loose, waiting = graph(items, archived=archived)
    if is_graph is None:
        is_graph = has_graph_links(items)
    cid = collection_id or cname
    doc_title = title or cname.replace("-", " ").title()

    ordered = list(roots) + [k for k in sorted(items) if k not in set(roots)]
    nodes = []
    for key in ordered:
        it = items[key]
        nodes.append({
            "id": it["id"],
            "title": _redact_host_paths(it["title"] or it["id"]),
            "external": bool(it.get("external")),
            "source": (it.get("source") or cid) if it.get("source_id") else cid,
            "source_id": it.get("source_id") or it["id"],
            "source_title": _redact_host_paths(it.get("source_title") or doc_title),
            "state": _redact_host_paths(it["state"]),
            "state_detail": _redact_host_paths(it["state_detail"]),
            "state_raw": _redact_host_paths(it["state_raw"]),
            "due": it["due_date"],
            "due_epoch": it["due_epoch"],
            "due_at": it["due_at"],
            "lane": _redact_host_paths(it["lane"]),
            "open": it["open"],
            "attention": it["attention"],
            "blocked": it["blocked"],
            "overdue": it["overdue"],
            "needs": [_redact_host_paths(ref) for ref in it["needs"]],
            "serves": [_redact_host_paths(ref) for ref in it["serves"]],
            "graph_deps": [_redact_host_paths(ref) for ref in active_deps[key]],
            "archived_needs": [{**ref, "id": _redact_host_paths(ref["id"])} for ref in it["archived_needs"]],
            "unresolved_needs": [_redact_host_paths(ref) for ref in it["unresolved_needs"]],
            "unresolved_serves": [_redact_host_paths(ref) for ref in it["unresolved_serves"]],
            **{field: it[field] for field in ("tier", "record_date", "record_at", "days_until_due", "now_bucket", "enters_now",
                                              "stale", "now_flag", "now_reason", "lead", "priority", *_DELIVERY_FIELDS)},
            "behind": waiting[key],
            "headers": [[key, _redact_host_paths(value)] for key, value in it["headers"]],
            "body": _redact_host_paths(it["body"]),
        })
    stamp = (now or datetime.datetime.now()).astimezone()
    return {
        "schema": 2,
        "id": cid,
        "title": _redact_host_paths(doc_title),
        "collection": "collection." + cname,
        "generated": stamp.isoformat(timespec="seconds"),
        "lane": _redact_host_paths(lane or ""),
        "has_graph": is_graph,
        "nodes": nodes,
        "roots": roots,
        "loose": loose,
        "problems": [_redact_host_paths(problem) for problem in problems[:20]],
        "warnings": [_redact_host_paths(warning) for warning in warnings[:20]],
    }


def document(collection_dir, title="", lane="", collection_id="", now=None):
    """Build the Roadmap graph document from a single collection folder (standalone mode).

    Never exposes host filesystem paths outside the user's configured record text.
    """
    items, archived, problems, warnings, _ = _load_all(collection_dir)
    is_ack = _is_ack_entry({"id": collection_id, "collection": str(collection_dir)})
    derive(items, archived=archived, now=now, is_ack=is_ack)
    cname = _collection_name(collection_dir)
    return _build_document(items, archived, problems, warnings, cname,
                           title=title, lane=lane, collection_id=collection_id, now=now)


def _canonical_path(path_str):
    try:
        return os.path.realpath(path_str)
    except OSError:
        return os.path.normpath(os.path.abspath(path_str))


def read_registry(path):
    """Read and validate the collections registry JSON file.

    Returns (entries, warnings). Warnings never expose host filesystem paths.
    Format:
      {"version": 1,
       "collections": [
         {"id": "studio-roadmap", "collection": "/path/to/collection.roadmap",
          "title": "Studio roadmap", "lane": "Studio lead", "lane-link": "repoprompt-ce://..."}
       ]}
    Also accepts a bare JSON array of entry objects.
    """
    entries, warnings = read_registry_result(path)
    return entries or [], warnings


_REGISTRY_UNREAD = object()


def read_registry_result(path, *, missing_ok=True, raw=_REGISTRY_UNREAD):
    """Return (entries, warnings); None entries means the registry itself is unusable."""
    if not path:
        return [], []
    reg_path = Path(os.path.expanduser(path))
    if raw is _REGISTRY_UNREAD:
        try:
            if reg_path.stat().st_size > MAX_REGISTRY_BYTES:
                return None, ["Collections registry is too large."]
            raw = json.loads(reg_path.read_bytes()[:MAX_REGISTRY_BYTES + 1].decode("utf-8"))
        except FileNotFoundError:
            return ([], []) if missing_ok else (None, ["Collections registry not found."])
        except (OSError, ValueError, RecursionError):
            return None, ["Collections registry is unreadable."]

    if isinstance(raw, list):
        raw_list = raw
    elif (isinstance(raw, dict) and raw.get("version") == 1
          and not isinstance(raw.get("version"), bool)
          and isinstance(raw.get("collections"), list)):
        raw_list = raw["collections"]
    else:
        return None, ["Collections registry ignored: bad header."]

    base = reg_path.parent
    entries, seen_ids, seen_paths, dropped = [], set(), set(), []
    for index, item in enumerate(raw_list, 1):
        try:
            if index > MAX_COLLECTIONS:
                raise ValueError("beyond %d" % MAX_COLLECTIONS)
            if not isinstance(item, dict):
                raise ValueError("entry")
            cid = item.get("id")
            if not isinstance(cid, str) or not SLUG.match(cid):
                raise ValueError("id")
            if cid in RESERVED_IDS:
                raise ValueError("id reserved")
            if cid in seen_ids:
                raise ValueError("id repeated")
            col = item.get("collection")
            if not isinstance(col, str) or not col.strip():
                raise ValueError("collection")
            col_str = os.path.expanduser(col.strip())
            if not os.path.isabs(col_str):
                # Lexical normalization only (no symlink dereference) so relative and absolute
                # collection symlinks follow the same lstat() policy in load().
                col_str = os.path.normpath(os.path.join(str(base), col_str))
            col_path = str(Path(col_str))
            canon = _canonical_path(col_path)
            if canon in seen_paths:
                raise ValueError("collection repeated")
            if "title" in item and item["title"] is not None and not isinstance(item["title"], str):
                raise ValueError("title")
            title = _clean_text(item.get("title"), 80) or _collection_name(col_path).replace("-", " ").title()
            if "lane" in item and item["lane"] is not None and not isinstance(item["lane"], str):
                raise ValueError("lane")
            lane = _clean_text(item.get("lane"), 80)
            if "lane-link" in item and item["lane-link"] is not None and not isinstance(item["lane-link"], str):
                raise ValueError("lane-link")
            lane_link = _clean_text(item.get("lane-link"), 512)
            seen_ids.add(cid)
            seen_paths.add(canon)
            entries.append({
                "id": cid,
                "collection": col_path,
                "title": title,
                "lane": lane,
                "lane_link": lane_link,
            })
        except ValueError as error:
            dropped.append("%d: %s" % (index, error))
        except (OSError, RuntimeError):
            dropped.append("%d: collection path invalid" % index)

    warnings = []
    if dropped:
        warnings.append("Collections registry: skipped %d entries (%s)." % (len(dropped), ", ".join(dropped[:5])))
    return entries, warnings


def _load_registry_graph(entries, now=None):
    """Load all registered collections once and resolve cross-collection needs/serves edges.

    Returns (records, by_id, external_items, incoming).
    """
    records, by_id = [], {}
    for entry in entries:
        label = _redact_host_paths(entry["title"])
        try:
            items, archived, problems, warnings, incomplete = _load_all(entry["collection"], warn_external=False)
        except Exception as error:
            print("collection load failed (%s): %r" % (entry["id"], error), file=sys.stderr)
            rec = {"entry": entry, "items": None, "archived": None, "problems": [], "warnings": [],
                   "incomplete": True, "load_errors": ["Collection '%s' is unreadable." % label]}
            records.append(rec)
            by_id[entry["id"]] = rec
            continue
        if not items and incomplete:
            rec = {"entry": entry, "items": None, "archived": None, "problems": problems, "warnings": warnings,
                   "incomplete": True, "load_errors": ["Collection '%s' is unreadable." % label]}
            records.append(rec)
            by_id[entry["id"]] = rec
            continue
        rec = {"entry": entry, "items": items, "archived": archived, "problems": problems, "warnings": warnings,
               "incomplete": incomplete, "load_errors": [], "cname": _collection_name(entry["collection"])}
        records.append(rec)
        by_id[entry["id"]] = rec

    incoming = {rec["entry"]["id"]: set() for rec in records}
    external_items = {}
    for rec in records:
        if rec["items"] is None or _is_ack_entry(rec["entry"]):
            continue
        cid = rec["entry"]["id"]
        for rid, item in rec["items"].items():
            external_items["%s/%s" % (cid, rid)] = item

    # Resolve cross-collection needs and serves strictly by unique registry id (<registry-id>/<id>).
    for rec in records:
        if rec["items"] is None or _is_ack_entry(rec["entry"]):
            continue
        cid = rec["entry"]["id"]
        items, archived = rec["items"], rec["archived"]
        for item in items.values():
            label = item["id"]
            for raw_ref in item["_needs_ext"]:
                col, _, rid = raw_ref.partition("/")
                target = by_id.get(col)
                if target is rec:
                    if rid in items:
                        if rid not in item["needs"]:
                            item["needs"].append(rid)
                    elif rid in archived:
                        if not any(e["id"] == rid for e in item["archived_needs"]):
                            item["archived_needs"].append({"id": rid, "done": archived[rid]["state"] == "done"})
                    elif raw_ref not in item["unresolved_needs"]:
                        item["unresolved_needs"].append(raw_ref)
                elif target is not None and target["items"] is not None:
                    tid = target["entry"]["id"]
                    qid = "%s/%s" % (tid, rid)
                    if rid in target["items"]:
                        if qid not in item["needs"]:
                            item["needs"].append(qid)
                        incoming[tid].add((cid, label))
                    elif rid in target["archived"]:
                        if not any(e["id"] == qid for e in item["archived_needs"]):
                            item["archived_needs"].append({"id": qid, "done": target["archived"][rid]["state"] == "done"})
                    elif raw_ref not in item["unresolved_needs"]:
                        item["unresolved_needs"].append(raw_ref)
                elif raw_ref not in item["unresolved_needs"]:
                    item["unresolved_needs"].append(raw_ref)

            for raw_ref in item["_serves_ext"]:
                col, _, rid = raw_ref.partition("/")
                target = by_id.get(col)
                if target is rec:
                    if rid in items:
                        if rid not in item["serves"]:
                            item["serves"].append(rid)
                    elif rid in archived:
                        continue
                    elif raw_ref not in item["unresolved_serves"]:
                        item["unresolved_serves"].append(raw_ref)
                elif target is not None and target["items"] is not None:
                    tid = target["entry"]["id"]
                    qid = "%s/%s" % (tid, rid)
                    if rid in target["items"]:
                        if qid not in item["serves"]:
                            item["serves"].append(qid)
                        incoming[tid].add((cid, label))
                    elif rid in target["archived"]:
                        continue
                    elif raw_ref not in item["unresolved_serves"]:
                        item["unresolved_serves"].append(raw_ref)
                elif raw_ref not in item["unresolved_serves"]:
                    item["unresolved_serves"].append(raw_ref)

            if item["unresolved_needs"]:
                rec["warnings"].append("%s: unresolved needs: %s" % (label, ", ".join(item["unresolved_needs"])))
            if item["unresolved_serves"]:
                rec["warnings"].append("%s: unresolved serves: %s" % (label, ", ".join(item["unresolved_serves"])))

    for rec in records:
        if rec["items"] is None:
            continue
        is_ack = _is_ack_entry(rec["entry"])
        derive(rec["items"], archived=rec["archived"], now=now, external_items=external_items, is_ack=is_ack)
        rec["has_graph"] = False if is_ack else has_graph_links(
            rec["items"], has_incoming=bool(incoming.get(rec["entry"]["id"]))
        )
    return records, by_id, external_items, incoming


def _md_names(folder):
    """Sorted *.md names in a collection folder, listed again only when the folder changes."""
    key = str(folder)
    dir_sig = _stat_sig(folder)
    if dir_sig is None:
        return None, ()
    dir_sig = dir_sig[:2]
    with _CACHE_LOCK:
        hit = _DIR_CACHE.get(key)
    if hit and hit[0] == dir_sig:
        return dir_sig, hit[1]
    try:
        with os.scandir(folder) as children:
            names = tuple(sorted(c.name for c in children if Path(c.name).suffix == ".md"))
    except OSError:
        return dir_sig, None
    _cache_put(_DIR_CACHE, key, (dir_sig, names))
    return dir_sig, names


def _collection_sigs(collection_dir, *, include_images=False):
    """Everything on disk one collection's load depends on: folder, archive and record files."""
    folder = Path(collection_dir)
    archive_sig = _stat_sig(folder.parent / (folder.name + ".archive.md"))
    for attempt in range(2):
        dir_sig, names = _md_names(folder)
        files = tuple((name, _stat_sig(folder / name)) for name in names or ())
        if attempt or all(sig is not None for _, sig in files):
            break
        with _CACHE_LOCK:   # a listed file is gone without the folder looking changed: list it again
            _DIR_CACHE.pop(str(folder), None)
    images, cold = [], False
    if include_images:
        for name, sig in files:
            cached = _cache_get(_FILE_CACHE, str(folder / name), sig)
            if cached is None:
                cold = True
                continue
            fields = cached[0][2]
            if parse_state(fields.get("state", ""))[0] != "done":
                for slot, field in FILE_SLOTS:
                    raw = fields.get(field, "").strip()
                    if raw:
                        images.append((name, slot, _resolve_slot(folder, slot, raw)))
    return (str(collection_dir), dir_sig, names is None, archive_sig, files, tuple(images), cold)


def load_collections(entries, agents, now=None, *, include_journey=False, warning_ids=None, link_refs=None,
                     closed_ids=(), watched_keys=(), watched_status_out=None, edits=None):
    """Load all registered collections in a single pass, resolving cross-collection needs and serves.

    `agents`: a Roster of these entries, or the agents for one. Returns (blocks, warnings). Zero host paths returned.
    While no input changes (registry entries, what the Roster knows, the local day, record files), the last result is
    reused; callers get fresh top-level block dicts and must not change anything nested inside them.
    A `link_refs` list receives each open record's own lane-link outside watched folders.
    A block says as `closed`, {id: agent id}, which of `closed_ids` are closed tasks of its own, and nothing else
    about them.
    When `watched_status_out` is a dict, it receives `{card_key: 'open'|'done'|'missing'|'removed'|'unconfirmed'}`
    for each `<col>/<id>` in `watched_keys`.
    """
    roster = agents if isinstance(agents, Roster) else Roster(agents, entries)
    include_journey = bool(include_journey)
    closed_ids = tuple(sorted(set(closed_ids)))
    watched_keys = tuple(sorted({k for k in watched_keys if isinstance(k, str) and "/" in k}))
    today, now_tz, now_epoch = _now_parts(now)

    def collection_sigs():
        return tuple(_collection_sigs(e["collection"], include_images=True) for e in entries)

    sigs = collection_sigs()
    cold = any(sig[-1] for sig in sigs)
    key = (
        today,
        now_tz,
        now_epoch is None,  # Date-only calls ignore clock time, even in the same local zone.
        tuple(tuple(e.get(k) for k in ("id", "collection", "title", "lane", "lane_link", "scope")) for e in entries),
        roster.key,
        include_journey,
        closed_ids,
        watched_keys,
        tuple((k, edit["hash"], edit["exact"]) for k, edit in (edits or {}).items()),
        sigs,
    )
    with _CACHE_LOCK:
        hit = None if cold else _SNAPSHOT_CACHE.get(key)
    # Timed deadlines can become imminent or overdue, and timed deliveries pass, without a change of day.
    if hit is not None and hit[3] is not None and now_epoch is not None and now_epoch >= hit[3]:
        hit = None
    if hit is None:
        hit = _load_collections(entries, roster, now, include_journey=include_journey,
                                closed_ids=closed_ids, watched_keys=watched_keys, edits=edits)
        cacheable = hit[2]
        if cacheable and cold:
            warm_sigs = collection_sigs()
            # The warm key must describe the records and images used by this snapshot.
            cacheable = all(not warm[-1] and warm[:5] == original[:5]
                            for original, warm in zip(sigs, warm_sigs))
            if cacheable:
                warm_digests = {}
                text_hashes = {}
                for entry, warm in zip(entries, warm_sigs):
                    folder = Path(entry["collection"])
                    for name, sig in warm[4]:
                        cached = _cache_get(_FILE_CACHE, str(folder / name), sig)
                        if cached is not None:
                            text_hashes[(entry["id"], Path(name).stem)] = cached[0][6]
                    if SLUG.fullmatch(entry["id"]):
                        for name, slot, resolved in warm[-2]:
                            if resolved:
                                warm_digests.setdefault((entry["id"], Path(name).stem), {})[slot] = resolved[3]
                for block in hit[0]:
                    is_ack = block.get("role") == "acknowledgment"
                    for item in block["items"]:
                        pair = (block["id"], item["id"])
                        base_hash = text_hashes.get(pair)
                        expected_slots = warm_digests.get(pair, {}) if SLUG.fullmatch(item["id"]) else {}
                        if is_ack:   # its hash leaves the pictures out
                            if any(item.get(field, {}).get("hash") != expected_slots.get(slot)
                                   for slot, field in (("main", "image"), ("prev", "prev_image"))):
                                cacheable = False
                                break
                            continue
                        expected_hash = (_task_content_hash(None, expected_slots, text_hash=base_hash)
                                         if base_hash is not None else None)
                        edit = edits and edits.get("/".join(pair))
                        if edit and expected_hash == edit["after"]:
                            expected_hash = edit["hash"]
                        if item.get("content_hash") != expected_hash:
                            cacheable = False
                            break
            key = (*key[:-1], warm_sigs)
        if cacheable:
            with _CACHE_LOCK:
                while key not in _SNAPSHOT_CACHE and len(_SNAPSHOT_CACHE) >= _SNAPSHOT_MAX:
                    _SNAPSHOT_CACHE.pop(next(iter(_SNAPSHOT_CACHE)))
                _SNAPSHOT_CACHE[key] = hit
    blocks, warnings = hit[0], hit[1]
    if link_refs is not None:
        link_refs.extend(dict(ref) for ref in hit[4])
    if watched_status_out is not None:
        watched_status_out.update(hit[5])
    notes = [note for cid, note in warnings if warning_ids is None or cid in warning_ids]
    return [dict(b) for b in blocks], notes


def _load_collections(entries, roster, now, *, include_journey=False, closed_ids=(), watched_keys=(), edits=None):
    """(blocks, warnings as (collection ID, note) pairs, cacheable, next_flip, link_refs, watched_status).

    Not cacheable when any collection was partly unreadable. next_flip is the next time
    an open deadline becomes imminent or overdue, or a timed delivery passes (epoch seconds), or None. link_refs are
    the open records' own lane-links outside watched folders (raw links stay server-side).
    """
    now_epoch = _now_parts(now)[2]
    records, by_id, external_items, incoming = _load_registry_graph(entries, now=now)
    blocks, warnings = [], []
    cacheable = not any(rec["incomplete"] or rec["load_errors"] for rec in records)
    for rec in records:
        if rec["items"] is None:
            warnings.extend((rec["entry"]["id"], note) for note in rec["load_errors"])
            continue
        # Reconstruct the question before deriving tiers, resolving images and sorting. Leave the disk cache alone.
        entry = rec["entry"]
        if edits and not _is_ack_entry(entry):
            for rid, item in rec["items"].items():
                edit = edits.get(entry["id"] + "/" + rid)
                if edit and item["state"] == "in-progress":
                    version = task_version(entry["collection"], rid, entry_id=entry["id"], edit=edit)
                    if version and version["edit"] and item["content_hash"] == _disk_hash(version["text"]):
                        question = version["question"]
                        fields = _parse_record(question)[2]
                        item["state_raw"] = fields["state"]
                        item["state"], item["state_detail"] = parse_state(fields["state"])
                        item["now_flag"], item["now_reason"] = _parse_now(fields.get("now", ""))
                        item["content_hash"] = _disk_hash(question)
        block, notes = _summarize_loaded(
            rec["entry"], rec["items"], rec["archived"], rec["incomplete"], roster,
            now=now, external_items=external_items, has_incoming=bool(incoming.get(rec["entry"]["id"])),
            include_journey=include_journey,
        )
        closed = _closed_routes(rec, closed_ids, roster)
        if closed:
            block["closed"] = closed
        blocks.append(block)
        warnings.extend((rec["entry"]["id"], note) for note in notes)
    moments = []
    for block in blocks:
        for it in block["items"]:
            if it.get("due_at") is not None and not it["overdue"]:
                moments += (it["due_at"] - IMMINENT_WINDOW_SECONDS, it["due_at"])
            if it.get("delivery_at") is not None and not it["past_delivery"]:
                moments.append(it["delivery_at"])
    flips = [moment for moment in moments if now_epoch is not None and moment > now_epoch]
    link_refs = tuple(
        {"source": rec["entry"]["id"], "source_title": rec["entry"]["title"], "id": rid,
         "title": item["title"] or rid, "lane": item["lane"] or rec["entry"]["lane"],
         "explicit_lane": item["lane"], "lane_link": item["lane_link"]}
        for rec in records if rec["items"] is not None and not rec["entry"].get("scope")
        for rid, item in sorted(rec["items"].items()) if item.get("open") and item["lane_link"])
    watched_status = _watched_statuses(by_id, watched_keys) if watched_keys else {}
    return blocks, warnings, cacheable, min(flips, default=None), link_refs, watched_status


def document_from_registry(entries, collection_id, now=None):
    """Build a schema-2 Roadmap document for one registered collection with cross-collection nodes and edges.

    Returns (doc, node_routing) where node_routing maps node_id -> (registry entry, lane, lane_link) for
    Roster.route, so no raw lane-link enters the document.
    """
    _, by_id, _, incoming = _load_registry_graph(entries, now=now)
    rec = by_id.get(collection_id)
    if not rec or rec["items"] is None or not rec.get("has_graph"):
        raise KeyError(collection_id)

    entry = rec["entry"]
    cid = entry["id"]
    local_prefix = cid + "/"
    doc_items = {}
    node_routing = {}
    for rid, item in rec["items"].items():
        copy = dict(item)
        copy["external"] = False
        copy["source"] = cid
        copy["source_id"] = rid
        copy["source_title"] = entry["title"]
        doc_items[rid] = copy
        node_routing[rid] = (entry, item["lane"], item["lane_link"])

    neighbour_pairs = set(incoming.get(cid, ()))
    for item in rec["items"].values():
        for ref in item["needs"] + item["serves"]:
            if "/" in ref:
                oid, _, orid = ref.partition("/")
                if oid != cid:
                    neighbour_pairs.add((oid, orid))

    for oid, orid in sorted(neighbour_pairs):
        other = by_id.get(oid)
        if not other or other["items"] is None or orid not in other["items"]:
            continue
        o_entry = other["entry"]
        o_item = other["items"][orid]
        qid = "%s/%s" % (oid, orid)
        ext_needs = [
            ref[len(local_prefix):]
            for ref in o_item["needs"]
            if ref.startswith(local_prefix) and ref[len(local_prefix):] in rec["items"]
        ]
        ext_serves = [
            ref[len(local_prefix):]
            for ref in o_item["serves"]
            if ref.startswith(local_prefix) and ref[len(local_prefix):] in rec["items"]
        ]
        eff_lane = o_item["lane"] or o_entry["lane"]
        copy = dict(o_item)
        copy["id"] = qid
        copy["external"] = True
        copy["source"] = oid
        copy["source_id"] = orid
        copy["source_title"] = o_entry["title"]
        copy["lane"] = eff_lane
        copy["needs"] = ext_needs
        copy["serves"] = ext_serves
        copy["archived_needs"] = []
        copy["unresolved_needs"] = []
        copy["unresolved_serves"] = []
        doc_items[qid] = copy
        node_routing[qid] = (o_entry, o_item["lane"], o_item["lane_link"])

    problems = list(rec["problems"])
    cycle = _cycle(_graph_edges(doc_items, rec["archived"]))
    if cycle:
        msg = "needs cycle: " + " -> ".join(cycle)
        if msg not in problems:
            problems.append(msg)

    doc = _build_document(
        doc_items, rec["archived"], problems, rec["warnings"], rec["cname"],
        title=entry["title"], lane=entry["lane"], collection_id=cid, now=now, is_graph=True,
    )
    return doc, node_routing


def summary(collection_dir, title="", lane="", now=None):
    """Human-readable summary of open items and attention items."""
    doc = document(collection_dir, title=title, lane=lane, now=now)
    nodes = doc["nodes"]
    open_nodes = [n for n in nodes if n["open"]]
    att_nodes = [n for n in open_nodes if n["attention"]]
    other_nodes = [n for n in open_nodes if not n["attention"]]
    lines = ["%s: %d tasks, %d open, %d attention" % (doc["title"], len(nodes), len(open_nodes), len(att_nodes))]

    def fmt(node):
        extra = []
        if node["state_raw"]:
            extra.append(node["state_raw"])
        if node["overdue"]:
            extra.append("overdue")
        if node["due"]:
            extra.append("due " + node["due"])
        if node.get("priority") in ("high", "low"):
            extra.append(node["priority"] + " priority")
        if node["blocked"] and node["state"] != "blocked":
            extra.append("blocked")
        if node["behind"]:
            extra.append("unlocks %d" % node["behind"])
        if node["lane"]:
            extra.append(node["lane"])
        suffix = " [%s]" % ", ".join(extra) if extra else ""
        return "  %s: %s%s" % (node["id"], node["title"], suffix)

    if att_nodes:
        lines += ["", "Attention:"] + [fmt(n) for n in sorted(att_nodes, key=_item_sort_key)]
    if other_nodes:
        lines += ["", "Open:"] + [fmt(n) for n in sorted(other_nodes, key=_item_sort_key)]
    for label, entries in (("Problems", doc["problems"]), ("Warnings", doc["warnings"])):
        if entries:
            lines += ["", label + ":"] + ["  " + entry for entry in entries]
    return "\n".join(lines)


# ---------------------------------------------------------------- standalone HTTP server

class RoadmapServer(ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = 64

    def __init__(self, port, collection_dir, title="", lane="", web_dir=WEB_DIR):
        self.collection_dir = str(collection_dir)
        self.roadmap_title = title
        self.default_lane = lane
        self.static = {
            name: os.path.join(web_dir, name)
            for name in os.listdir(web_dir)
            if STATIC_NAME_RE.match(name)
        }
        if "roadmap.html" not in self.static:
            raise SystemExit("roadmap page files not found in " + str(web_dir))
        super().__init__(("127.0.0.1", port), StandaloneHandler)


class StandaloneHandler(BaseHTTPRequestHandler):
    server_version = "minibrain-roadmap/2"
    protocol_version = "HTTP/1.1"
    timeout = 30

    def log_message(self, format, *args):
        pass

    def reply(self, code, body=b"", content_type="application/json; charset=utf-8"):
        self.send_response(code)
        for name, value in RESPONSE_HEADERS:
            self.send_header(name, value)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        if code >= 400:
            self.close_connection = True
            self.send_header("Connection", "close")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def reply_json(self, code, data):
        self.reply(code, json.dumps(data, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8"))

    def refused(self, api):
        port = self.server.server_address[1]
        hosts = ("127.0.0.1:%d" % port, "localhost:%d" % port)
        if self.headers.get("Host") not in hosts:
            return 403
        origin = self.headers.get("Origin")
        if origin is not None and origin not in tuple("http://" + host for host in hosts):
            return 403
        if api and self.headers.get("Sec-Fetch-Site") not in (None, "same-origin", "none"):
            return 403
        return 0

    def route(self):
        url = urllib.parse.urlsplit(self.path)
        path, method = url.path, "GET" if self.command == "HEAD" else self.command
        status = self.refused(path.startswith("/api/"))
        if status:
            return self.reply_json(status, {"error": "refused"})
        if method != "GET":
            return self.reply_json(405, {"error": "roadmap is read-only"})
        try:
            if path in ("/api/roadmap", "/api/roadmap/default"):
                doc = document(self.server.collection_dir, title=self.server.roadmap_title,
                               lane=self.server.default_lane, collection_id="default")
                return self.reply_json(200, doc)
            if path in ("/", "/roadmap", "/roadmap/"):
                name = "roadmap.html"
            elif path.startswith("/static/"):
                name = path[len("/static/"):]
            else:
                return self.reply_json(404, {"error": "not found"})
            found = self.server.static.get(name)
            if not found:
                return self.reply_json(404, {"error": "not found"})
            with open(found, "rb") as handle:
                return self.reply(200, handle.read(), CONTENT_TYPES[os.path.splitext(name)[1]])
        except ConnectionError:
            return None
        except Exception as error:
            print("roadmap request failed: %r" % error, file=sys.stderr)
            return self.reply_json(500, {"error": "roadmap unavailable"})

    do_GET = do_HEAD = do_PUT = do_POST = do_DELETE = route


def _default_collection():
    for candidate in (Path.cwd() / "collection.roadmap", HERE / "sample" / "collection.roadmap"):
        if candidate.is_dir():
            return str(candidate)
    return str(Path.cwd() / "collection.roadmap")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--collection", default=None, help="path to a collection.<name>/ folder")
    parser.add_argument("--title", default="", help="display title for the roadmap")
    parser.add_argument("--lane", default="", help="default lane name")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT, help="port on 127.0.0.1 (default: %(default)s)")
    parser.add_argument("--no-open", action="store_true", help="do not open a browser")
    parser.add_argument("command", nargs="?", default="serve", choices=("serve", "check", "summary", "json"))
    args = parser.parse_args(argv)
    collection_dir = os.path.expanduser(args.collection) if args.collection else _default_collection()

    if args.command == "check":
        count, problems, warnings = validate(collection_dir)
        for entry in problems:
            print("PROBLEM:", entry)
        for entry in warnings:
            print("warning:", entry)
        if not problems and not warnings:
            print("clean: %d tasks" % count)
        return 1 if problems else 0
    if args.command == "summary":
        print(summary(collection_dir, title=args.title, lane=args.lane))
        return 0
    if args.command == "json":
        json.dump(document(collection_dir, title=args.title, lane=args.lane),
                  sys.stdout, ensure_ascii=False, indent=1, allow_nan=False)
        print()
        return 0

    try:
        server = RoadmapServer(args.port, collection_dir, title=args.title, lane=args.lane)
    except OSError:
        raise SystemExit("port %d is in use; pass --port" % args.port)
    url = "http://127.0.0.1:%d/" % server.server_address[1]
    print("Roadmap at %s  (Ctrl-C stops it)" % url, flush=True)
    if not args.no_open:
        webbrowser.open(url)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
