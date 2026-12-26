"""Shared inbox watch/settlement disposition and read-cursor metadata (<state>/inbox.json).

Stores ONLY non-content metadata (disposition, cursors, timestamps, safe titles/ids/routing metadata).
Zero message bodies, question content, file bytes, or auth secrets are ever persisted here.
Atomic, locked updates via sources/state_io.py; unreadable/corrupt files degrade gracefully on read
and fail closed on write (never replacing a corrupt file with an empty one).
"""
import copy
import json
import os
import re
import stat
import threading
import time
from collections import OrderedDict
from datetime import datetime, timezone

from sources.state_io import locked_path, replace_json

FILE_NAME = "inbox.json"
SCHEMA_VERSION = 1
MAX_FILE = 4 << 20        # 4 MiB: thousands of non-content topic records
MAX_OP_CACHE = 512        # bounded in-memory idempotency cache
MAX_TOPICS_GRAPH = 500    # keep /api/graph lightweight for settled history; /api/inbox/topics has no cap

DISPOSITIONS = frozenset({"following", "settled"})
KINDS = frozenset({"task", "fyi", "chat", "question", "launch"})
WOKE_REASONS = frozenset({"reply", "obligation", "delivery"})
ALLOWED_TARGET_KEYS = frozenset({
    "agent", "session_id", "env", "env_id", "host", "workspace_id", "ws",
    "thread_id", "asking_thread_id", "asking_env", "project_id", "source", "item",
})

_ABS_PATH_RE = re.compile(
    r"(?:(?<=\s)|(?<=^)|(?<=[(\"'`]))(?:/(?:Users|home|var|tmp|private|etc|opt|Volumes|Library|Applications|System)/[^\s\"'`)>]+|[A-Za-z]:\\[^\s\"'`)>]+)"
)
_CTRL_RE = re.compile(r"[\x00-\x1f\x7f-\x9f]")
_NUMERIC_RE = re.compile(r"^-?\d+(?:\.\d+)?$")
_PREFIX_TS_RE = re.compile(r"^(-?\d+(?:\.\d+)?):(.*)$")
_ISO_Z_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$")


def iso_utc(epoch):
    """Format unix seconds as ISO-8601 UTC string."""
    return datetime.fromtimestamp(int(epoch), timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def canonical_topic_id(thread):
    """Canonical topic ID: 'card:<col>/<id>' for card threads or 'chat:<thread_id>' for standalone chats."""
    if not isinstance(thread, str) or not thread:
        raise ValueError("topic_id")
    if thread.startswith(("card:", "chat:", "question:", "launch:")):
        return thread
    return ("card:" + thread) if "/" in thread else ("chat:" + thread)


def infer_kind(topic_id, fyi=False):
    if topic_id.startswith("card:"):
        return "fyi" if fyi else "task"
    if topic_id.startswith("chat:"):
        return "chat"
    if topic_id.startswith("question:"):
        return "question"
    if topic_id.startswith("launch:"):
        return "launch"
    return "fyi" if fyi else "chat"


def infer_card_key(topic_id):
    if isinstance(topic_id, str) and topic_id.startswith("card:"):
        rest = topic_id[5:]
        return rest if "/" in rest else None
    return None


def _clean_text(value, limit=200):
    if not isinstance(value, str):
        return ""
    cleaned = _ABS_PATH_RE.sub("[path]", value)
    cleaned = _CTRL_RE.sub(" ", cleaned)
    cleaned = " ".join(cleaned.split()).strip()
    if len(cleaned) > limit:
        cleaned = cleaned[:limit - 1].rstrip() + "\u2026"
    return cleaned


def valid_topic_id(value):
    if not isinstance(value, str) or not 1 <= len(value) <= 320:
        return False
    if ".." in value:
        return False
    return not any(ch.isspace() or ord(ch) < 32 or 0x7f <= ord(ch) <= 0x9f or 0xd800 <= ord(ch) <= 0xdfff for ch in value)


def valid_op_id(value):
    if not isinstance(value, str) or not 1 <= len(value) <= 128:
        return False
    return not any(ch.isspace() or ord(ch) < 32 or 0x7f <= ord(ch) <= 0x9f or 0xd800 <= ord(ch) <= 0xdfff for ch in value)


def normalize_cursor(value):
    """Normalize an optional cursor (str or int/float) to str or None; ValueError if invalid."""
    if value is None:
        return None
    if type(value) in (int, float):
        return str(int(value)) if type(value) is int else str(value)
    if not isinstance(value, str):
        raise ValueError("cursor")
    value = value.strip()
    if not value:
        return None
    if len(value) > 128 or _CTRL_RE.search(value):
        raise ValueError("cursor")
    return value


def cursor_key(cursor):
    """Return a comparable tuple (has_ts, ts_float, tie_str) for Python 3.9+ cursor ordering."""
    if cursor is None:
        return None
    if type(cursor) in (int, float):
        return (1, float(cursor), "")
    if not isinstance(cursor, str):
        return None
    text = cursor.strip()
    if not text:
        return None
    if _NUMERIC_RE.match(text):
        return (1, float(text), "")
    prefixed = _PREFIX_TS_RE.match(text)
    if prefixed:
        return (1, float(prefixed.group(1)), prefixed.group(2))
    if _ISO_Z_RE.match(text):
        # Python 3.9 fromisoformat() does not accept trailing 'Z'.
        iso = text[:-1] + "+00:00" if text.endswith("Z") else text
        try:
            dt = datetime.fromisoformat(iso)
            return (1, dt.timestamp(), "")
        except ValueError:
            pass
    return (0, 0.0, text)


def cursor_epoch(cursor):
    """Unix seconds float if cursor carries a timestamp, else None."""
    key = cursor_key(cursor)
    return key[1] if key and key[0] == 1 else None


def compare_cursors(a, b):
    """Compare two cursors: -1 if a < b, 0 if a == b, 1 if a > b. None is less than any non-None."""
    ka, kb = cursor_key(a), cursor_key(b)
    if ka is None and kb is None:
        return 0
    if ka is None:
        return -1
    if kb is None:
        return 1
    if ka[0] == 1 and kb[0] == 1:
        if ka[1] != kb[1]:
            return 1 if ka[1] > kb[1] else -1
        if ka[2] != kb[2]:
            return 1 if ka[2] > kb[2] else -1
        return 0
    if ka[0] != kb[0]:
        return 1 if ka[0] > kb[0] else -1
    if ka[2] != kb[2]:
        return 1 if ka[2] > kb[2] else -1
    return 0


def max_cursor(*cursors):
    best = None
    for cursor in cursors:
        norm = None
        if cursor is not None:
            try:
                norm = normalize_cursor(cursor)
            except ValueError:
                continue
        if norm is not None and (best is None or compare_cursors(norm, best) > 0):
            best = norm
    return best


def sanitize_target(raw):
    """Allow only small non-content routing metadata fields in target."""
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise ValueError("target")
    out = {}
    for key, value in raw.items():
        if key not in ALLOWED_TARGET_KEYS or value is None:
            continue
        if isinstance(value, str):
            clean = _clean_text(value, 300)
            if clean:
                out[key] = clean
    return out or None


def _sanitize_meta(topic_id, raw, existing=None):
    base = existing if isinstance(existing, dict) else {}
    title = _clean_text(raw["title"], 200) if isinstance(raw.get("title"), str) else base.get("title", "")
    agent = _clean_text(raw["agent"], 300) if isinstance(raw.get("agent"), str) else base.get("agent", "")
    project = _clean_text(raw["project"], 200) if isinstance(raw.get("project"), str) else base.get("project", "")
    kind = raw.get("kind")
    if kind is None:
        kind = base.get("kind") or infer_kind(topic_id)
    elif not isinstance(kind, str) or kind not in KINDS:
        raise ValueError("kind")
    if raw.get("card_key") is not None:
        card_key = raw["card_key"]
        if not isinstance(card_key, str) or not 1 <= len(card_key) <= 200 or "/" not in card_key:
            raise ValueError("card_key")
        card_key = _clean_text(card_key, 200)
    else:
        card_key = base.get("card_key") or infer_card_key(topic_id)
    existing_target = copy.deepcopy(base.get("target")) if isinstance(base.get("target"), dict) else None
    if raw.get("target") is not None:
        new_target = sanitize_target(raw["target"])
        if existing_target and new_target:
            target = {**existing_target, **new_target}
        else:
            target = new_target or existing_target
    else:
        target = existing_target
    return {
        "title": title,
        "agent": agent,
        "project": project,
        "kind": kind,
        "card_key": card_key,
        "target": target,
    }


def _empty_doc():
    return {"version": SCHEMA_VERSION, "revision": 0, "topics": {}}


def _valid_topic(topic_id, item):
    if not valid_topic_id(topic_id) or not isinstance(item, dict):
        return False
    if item.get("topic_id") != topic_id:
        return False
    if item.get("disposition") not in DISPOSITIONS:
        return False
    if item.get("kind") not in KINDS:
        return False
    if item.get("woke_reason") is not None and item.get("woke_reason") not in WOKE_REASONS:
        return False
    for key in ("settled_at", "settled_cursor", "seen_cursor", "card_key", "last_op_id"):
        val = item.get(key)
        if val is not None and not isinstance(val, str):
            return False
    for key in ("updated_at", "title", "agent", "project"):
        if not isinstance(item.get(key), str):
            return False
    target = item.get("target")
    if target is not None:
        if not isinstance(target, dict):
            return False
        if any(k not in ALLOWED_TARGET_KEYS or not isinstance(v, str) for k, v in target.items()):
            return False
    return True


def _validate_doc(doc):
    if not isinstance(doc, dict) or doc.get("version") != SCHEMA_VERSION:
        raise ValueError("invalid inbox version")
    rev = doc.get("revision")
    if type(rev) is not int or rev < 0:
        raise ValueError("invalid inbox revision")
    topics = doc.get("topics")
    if not isinstance(topics, dict):
        raise ValueError("invalid inbox topics")
    for tid, item in topics.items():
        if not _valid_topic(tid, item):
            raise ValueError("invalid inbox topic")
    return doc


def redact_topics(topics):
    """Return a privacy-redacted copy of topics suitable for obfuscated mode."""
    out = {}
    for tid, item in topics.items():
        out[tid] = {
            "topic_id": item["topic_id"],
            "disposition": item["disposition"],
            "settled_at": item["settled_at"],
            "settled_cursor": item["settled_cursor"],
            "seen_cursor": item["seen_cursor"],
            "woke_reason": item["woke_reason"],
            "updated_at": item["updated_at"],
            "title": "",
            "agent": item["agent"],
            "project": "",
            "kind": item["kind"],
            "card_key": item["card_key"],
            "target": None,
            "last_op_id": item["last_op_id"],
        }
    return out


def graph_topics_view(topics, *, active_topic_ids=(), obfuscate=False, max_settled=MAX_TOPICS_GRAPH):
    """Lightweight view of topics for /api/graph: all following/active/woken topics plus newest settled."""
    active_set = set(active_topic_ids)
    kept, settled = {}, []
    for tid, item in topics.items():
        if (item["disposition"] == "following" or item.get("woke_reason")
                or tid in active_set):
            kept[tid] = item
        else:
            settled.append((cursor_epoch(item.get("updated_at")) or 0.0, tid, item))
    settled.sort(key=lambda row: (-row[0], row[1]))
    for _, tid, item in settled[:max_settled]:
        kept[tid] = item
    return redact_topics(kept) if obfuscate else copy.deepcopy(kept)


def undo_id_for(op_id):
    return "undo:" + op_id


class InboxStore:
    """Locked, atomic store for <state-dir>/inbox.json."""

    def __init__(self, state_dir, memory_only=False, clock=time.time):
        self.path = None if memory_only else os.path.join(state_dir, FILE_NAME)
        self.clock = clock
        self._lock = threading.RLock()
        self._memory = _empty_doc()
        self._cache = None         # (identity, doc)
        self._ops = OrderedDict()  # (op_kind, op_id) -> (topic_id, status_code, response_dict)

    def _now_iso(self):
        return iso_utc(self.clock())

    def _remember_op(self, op_kind, op_id, topic_id, status, response):
        key = (op_kind, op_id)
        self._ops[key] = (topic_id, status, copy.deepcopy(response))
        self._ops.move_to_end(key)
        while len(self._ops) > MAX_OP_CACHE:
            self._ops.popitem(last=False)

    def _recall_op(self, op_kind, op_id):
        return self._ops.get((op_kind, op_id))

    def _read_locked(self):
        """Read document while holding self._lock (and locked_path on writes). Raises OSError on corrupt file."""
        if self.path is None:
            return self._memory
        try:
            fd = os.open(self.path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
        except FileNotFoundError:
            self._cache = None
            return _empty_doc()
        with os.fdopen(fd, "rb") as handle:
            info = os.fstat(handle.fileno())
            if not stat.S_ISREG(info.st_mode):
                raise OSError("inbox state is not a regular file")
            identity = (info.st_ino, info.st_mtime_ns, info.st_size)
            if self._cache and self._cache[0] == identity:
                return self._cache[1]
            raw = handle.read(MAX_FILE + 1)
        if len(raw) > MAX_FILE:
            raise OSError("inbox state too large")
        try:
            doc = _validate_doc(json.loads(raw.decode("utf-8")))
        except (ValueError, KeyError, TypeError, AttributeError, RecursionError, UnicodeError) as error:
            raise OSError("invalid inbox state") from error
        self._cache = (identity, doc)
        return doc

    def read(self):
        """Return a deep copy of the inbox document. Raises OSError if corrupt/unreadable."""
        with self._lock:
            return copy.deepcopy(self._read_locked())

    def snapshot_safe(self):
        """Return (doc_copy, ok). Never raises on corrupt/unreadable inbox.json."""
        try:
            return self.read(), True
        except OSError:
            return _empty_doc(), False

    def _mutate(self, fn):
        """Run `fn(doc)` under lock. If `fn` returns (should_save, result), persists atomically when should_save."""
        with self._lock:
            if self.path is None:
                doc = copy.deepcopy(self._memory)
                should_save, result = fn(doc)
                if should_save:
                    self._memory = doc
                return result
            if os.path.islink(self.path):
                raise OSError("inbox state is a link")
            with locked_path(self.path):
                doc = copy.deepcopy(self._read_locked())
                should_save, result = fn(doc)
                if should_save:
                    try:
                        replace_json(self.path, doc, MAX_FILE, prefix=".inbox-", too_large="inbox state too large")
                    except ValueError as error:
                        raise OSError(str(error)) from None
                    self._cache = None
                return result

    def _build_topic(self, topic_id, *, existing, disposition, settled_at, settled_cursor, seen_cursor,
                     woke_reason, updated_at, meta, last_op_id):
        return {
            "topic_id": topic_id,
            "disposition": disposition,
            "settled_at": settled_at,
            "settled_cursor": settled_cursor,
            "seen_cursor": seen_cursor,
            "woke_reason": woke_reason,
            "updated_at": updated_at,
            "title": meta["title"],
            "agent": meta["agent"],
            "project": meta["project"],
            "kind": meta["kind"],
            "card_key": meta["card_key"],
            "target": meta["target"],
            "last_op_id": last_op_id,
        }

    # ---- mutations

    def settle(self, topic_id, op_id, *, expected_cursor=None, expected_revision=None,
               meta=None, safety_check=None):
        """Verify safety facts under lock and settle topic_id.

        `safety_check(topic_id, existing, card_key)` runs under lock and returns a dict:
          {
            "delivery": None | "sending" | "queued" | "failed" | "uncertain" | "saved_not_started",
            "open_obligation": bool,
            "reply_at": int | None,        # latest attributable final reply unix timestamp
            "asked_at": int | None,        # latest user send unix timestamp
            "source_status": str | None,
            "fallback_meta": dict | None,  # optional inferred title/agent/project/kind/card_key/target
            "unreadable": str | None,      # non-None when safety cannot be verified (fail closed)
          }
        Returns (http_status, response_dict).
        """
        if not valid_topic_id(topic_id):
            raise ValueError("topic_id")
        if not valid_op_id(op_id):
            raise ValueError("op_id")
        exp_cursor = normalize_cursor(expected_cursor)
        if expected_revision is not None and (type(expected_revision) is not int or expected_revision < 0):
            raise ValueError("expected_revision")
        raw_meta = meta if isinstance(meta, dict) else {}

        def step(doc):
            cached = self._recall_op("settle", op_id)
            if cached is not None:
                c_tid, c_status, c_resp = cached
                if c_tid == topic_id:
                    return False, (c_status, copy.deepcopy(c_resp))
                return False, (409, {
                    "ok": False,
                    "reason": "op_id_conflict",
                    "current": {"topic_id": topic_id, "revision": doc["revision"]},
                })

            existing = doc["topics"].get(topic_id)
            if existing and existing.get("last_op_id") == op_id and existing.get("disposition") == "settled":
                resp = {
                    "ok": True,
                    "topic_id": topic_id,
                    "disposition": "settled",
                    "revision": doc["revision"],
                    "undo_op_id": undo_id_for(op_id),
                    "settled_at": existing["settled_at"],
                }
                self._remember_op("settle", op_id, topic_id, 200, resp)
                return False, (200, resp)

            if expected_revision is not None and doc["revision"] != expected_revision:
                return False, (409, {
                    "ok": False,
                    "reason": "revision_mismatch",
                    "current": {
                        "topic_id": topic_id,
                        "revision": doc["revision"],
                        "disposition": existing["disposition"] if existing else "following",
                        "settled_cursor": existing["settled_cursor"] if existing else None,
                        "seen_cursor": existing["seen_cursor"] if existing else None,
                    },
                })

            provisional_card_key = (raw_meta.get("card_key") if "card_key" in raw_meta
                                    else (existing.get("card_key") if existing else infer_card_key(topic_id)))
            facts = safety_check(topic_id, existing, provisional_card_key) if safety_check else {}
            delivery = facts.get("delivery")
            open_obligation = bool(facts.get("open_obligation"))
            reply_at = facts.get("reply_at")
            asked_at = facts.get("asked_at")
            source_status = facts.get("source_status")
            unreadable = facts.get("unreadable")

            current = {
                "topic_id": topic_id,
                "revision": doc["revision"],
                "disposition": existing["disposition"] if existing else "following",
                "settled_cursor": existing["settled_cursor"] if existing else None,
                "seen_cursor": existing["seen_cursor"] if existing else None,
                "reply_at": str(reply_at) if reply_at is not None else None,
                "delivery": delivery,
                "open_obligation": open_obligation,
                "source_status": source_status,
            }

            if unreadable:
                return False, (409, {"ok": False, "reason": unreadable, "current": current})

            if delivery in ("sending", "queued", "failed", "uncertain", "saved_not_started"):
                reason_map = {
                    "sending": "delivery_sending",
                    "queued": "delivery_queued",
                    "uncertain": "delivery_uncertain",
                    "failed": "delivery_failed",
                    "saved_not_started": "delivery_failed",
                }
                return False, (409, {"ok": False, "reason": reason_map[delivery], "current": current})

            if open_obligation:
                return False, (409, {"ok": False, "reason": "open_obligation", "current": current})

            if reply_at is not None and exp_cursor is not None:
                if compare_cursors(str(reply_at), exp_cursor) > 0:
                    return False, (409, {"ok": False, "reason": "newer_reply", "current": current})

            fallback_meta = facts.get("fallback_meta") or {}
            merged_raw = {**fallback_meta, **{k: v for k, v in raw_meta.items() if v is not None or k in ("card_key", "target")}}
            sanitized = _sanitize_meta(topic_id, merged_raw, existing=existing)

            now_iso = self._now_iso()
            settled_cursor = max_cursor(
                str(reply_at) if reply_at is not None else None,
                str(asked_at) if asked_at is not None else None,
                exp_cursor,
            )
            doc["revision"] += 1
            doc["topics"][topic_id] = self._build_topic(
                topic_id,
                existing=existing,
                disposition="settled",
                settled_at=now_iso,
                settled_cursor=settled_cursor,
                seen_cursor=existing["seen_cursor"] if existing else None,
                woke_reason=None,
                updated_at=now_iso,
                meta=sanitized,
                last_op_id=op_id,
            )
            resp = {
                "ok": True,
                "topic_id": topic_id,
                "disposition": "settled",
                "revision": doc["revision"],
                "undo_op_id": undo_id_for(op_id),
                "settled_at": now_iso,
            }
            self._remember_op("settle", op_id, topic_id, 200, resp)
            return True, (200, resp)

        return self._mutate(step)

    def restore(self, topic_id, op_id, *, undo_op_id=None, fallback_meta=None):
        """Restore a topic to 'following', clearing settled_at/settled_cursor and bumping revision."""
        if not valid_topic_id(topic_id):
            raise ValueError("topic_id")
        if not valid_op_id(op_id):
            raise ValueError("op_id")
        if undo_op_id is not None and not valid_op_id(undo_op_id):
            raise ValueError("undo_op_id")

        def step(doc):
            cached = self._recall_op("restore", op_id)
            if cached is not None:
                c_tid, c_status, c_resp = cached
                if c_tid == topic_id:
                    return False, (c_status, copy.deepcopy(c_resp))
                return False, (409, {
                    "ok": False,
                    "reason": "op_id_conflict",
                    "current": {"topic_id": topic_id, "revision": doc["revision"]},
                })

            existing = doc["topics"].get(topic_id)
            if existing and existing.get("last_op_id") == op_id and existing.get("disposition") == "following":
                resp = {
                    "ok": True,
                    "topic_id": topic_id,
                    "disposition": "following",
                    "revision": doc["revision"],
                }
                self._remember_op("restore", op_id, topic_id, 200, resp)
                return False, (200, resp)

            sanitized = _sanitize_meta(topic_id, fallback_meta or {}, existing=existing)
            now_iso = self._now_iso()
            doc["revision"] += 1
            doc["topics"][topic_id] = self._build_topic(
                topic_id,
                existing=existing,
                disposition="following",
                settled_at=None,
                settled_cursor=None,
                seen_cursor=existing["seen_cursor"] if existing else None,
                woke_reason=None,
                updated_at=now_iso,
                meta=sanitized,
                last_op_id=op_id,
            )
            resp = {
                "ok": True,
                "topic_id": topic_id,
                "disposition": "following",
                "revision": doc["revision"],
            }
            self._remember_op("restore", op_id, topic_id, 200, resp)
            return True, (200, resp)

        return self._mutate(step)

    def seen(self, topic_id, seen_cursor, *, fallback_meta=None):
        """Monotonic advance of seen_cursor."""
        if not valid_topic_id(topic_id):
            raise ValueError("topic_id")
        cursor = normalize_cursor(seen_cursor)
        if cursor is None:
            raise ValueError("seen_cursor")

        def step(doc):
            existing = doc["topics"].get(topic_id)
            old_cursor = existing["seen_cursor"] if existing else None
            if old_cursor is not None and compare_cursors(cursor, old_cursor) <= 0:
                return False, {
                    "ok": True,
                    "topic_id": topic_id,
                    "seen_cursor": old_cursor,
                    "revision": doc["revision"],
                }
            sanitized = _sanitize_meta(topic_id, fallback_meta or {}, existing=existing)
            now_iso = self._now_iso()
            doc["revision"] += 1
            doc["topics"][topic_id] = self._build_topic(
                topic_id,
                existing=existing,
                disposition=existing["disposition"] if existing else "following",
                settled_at=existing["settled_at"] if existing else None,
                settled_cursor=existing["settled_cursor"] if existing else None,
                seen_cursor=cursor,
                woke_reason=existing["woke_reason"] if existing else None,
                updated_at=now_iso,
                meta=sanitized,
                last_op_id=existing["last_op_id"] if existing else None,
            )
            return True, {
                "ok": True,
                "topic_id": topic_id,
                "seen_cursor": cursor,
                "revision": doc["revision"],
            }

        return self._mutate(step)

    def follow(self, topic_id, *, meta=None):
        """Record disposition='following' and metadata for a topic."""
        if not valid_topic_id(topic_id):
            raise ValueError("topic_id")
        raw_meta = meta if isinstance(meta, dict) else {}

        def step(doc):
            existing = doc["topics"].get(topic_id)
            sanitized = _sanitize_meta(topic_id, raw_meta, existing=existing)
            now_iso = self._now_iso()
            doc["revision"] += 1
            doc["topics"][topic_id] = self._build_topic(
                topic_id,
                existing=existing,
                disposition="following",
                settled_at=None,
                settled_cursor=None,
                seen_cursor=existing["seen_cursor"] if existing else None,
                woke_reason=None,
                updated_at=now_iso,
                meta=sanitized,
                last_op_id=existing["last_op_id"] if existing else None,
            )
            return True, {
                "ok": True,
                "topic_id": topic_id,
                "disposition": "following",
                "revision": doc["revision"],
            }

        return self._mutate(step)

    def follow_if_settled(self, topic_id, *, woke_reason=None, meta=None):
        """If topic_id is currently settled, switch it back to following (e.g. on user follow-up send)."""
        if not valid_topic_id(topic_id):
            return False
        if woke_reason is not None and woke_reason not in WOKE_REASONS:
            raise ValueError("woke_reason")

        def step(doc):
            existing = doc["topics"].get(topic_id)
            if not existing or existing["disposition"] != "settled":
                return False, False
            sanitized = _sanitize_meta(topic_id, meta or {}, existing=existing)
            now_iso = self._now_iso()
            doc["revision"] += 1
            doc["topics"][topic_id] = self._build_topic(
                topic_id,
                existing=existing,
                disposition="following",
                settled_at=None,
                settled_cursor=None,
                seen_cursor=existing["seen_cursor"],
                woke_reason=woke_reason,
                updated_at=now_iso,
                meta=sanitized,
                last_op_id=existing["last_op_id"],
            )
            return True, True

        return self._mutate(step)

    def apply_wakes(self, wakes):
        """Atomically wake settled topics. `wakes`: {topic_id: (woke_reason, optional_meta_dict)}.

        Only wakes topics that are still 'settled' under lock. Returns list of woken topic_ids.
        """
        if not wakes:
            return []

        def step(doc):
            woken = []
            now_iso = self._now_iso()
            for topic_id, spec in wakes.items():
                reason, extra_meta = spec if isinstance(spec, tuple) else (spec, None)
                if reason not in WOKE_REASONS:
                    continue
                existing = doc["topics"].get(topic_id)
                if not existing or existing["disposition"] != "settled":
                    continue
                sanitized = _sanitize_meta(topic_id, extra_meta or {}, existing=existing)
                doc["topics"][topic_id] = self._build_topic(
                    topic_id,
                    existing=existing,
                    disposition="following",
                    settled_at=None,
                    settled_cursor=None,
                    seen_cursor=existing["seen_cursor"],
                    woke_reason=reason,
                    updated_at=now_iso,
                    meta=sanitized,
                    last_op_id=existing["last_op_id"],
                )
                woken.append(topic_id)
            if not woken:
                return False, []
            doc["revision"] += 1
            return True, woken

        return self._mutate(step)

    def migrate_legacy_chats(self, candidates):
        """Safely migrate legacy closed standalone chats into inbox.json as settled.

        `candidates`: iterable of dicts {topic_id, settled_at, settled_cursor, title, agent, project, target}.
        Only migrates topics not already present in inbox.json (never re-settles an explicitly restored chat,
        never writes to any brain Git repository).
        """
        candidates = list(candidates)
        if not candidates:
            return []

        def step(doc):
            migrated = []
            now_iso = self._now_iso()
            for cand in candidates:
                topic_id = cand.get("topic_id")
                if not valid_topic_id(topic_id) or not topic_id.startswith("chat:"):
                    continue
                if topic_id in doc["topics"]:
                    continue
                sanitized = _sanitize_meta(topic_id, {
                    "title": cand.get("title") or "",
                    "agent": cand.get("agent") or "",
                    "project": cand.get("project") or "",
                    "kind": "chat",
                    "card_key": None,
                    "target": cand.get("target"),
                })
                settled_at = cand.get("settled_at") or now_iso
                settled_cursor = normalize_cursor(cand.get("settled_cursor"))
                doc["topics"][topic_id] = self._build_topic(
                    topic_id,
                    existing=None,
                    disposition="settled",
                    settled_at=settled_at,
                    settled_cursor=settled_cursor,
                    seen_cursor=None,
                    woke_reason=None,
                    updated_at=settled_at,
                    meta=sanitized,
                    last_op_id=None,
                )
                migrated.append(topic_id)
            if not migrated:
                return False, []
            doc["revision"] += 1
            return True, migrated

        return self._mutate(step)
