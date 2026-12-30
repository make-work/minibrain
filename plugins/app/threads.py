"""What the user sends from the map, in his exact words, for agents to check, and which card or chat a reply belongs to.

Every message from a card or a Chat is written into <state>/threads.json as "sending" before it goes out, and gets
its outcome afterwards. Neither step looks at the card, so an entry stays when the agent edits or closes it. A refused
message is taken out again: the agent never got it. Whether a card counts as answered is read from here as well.

This module sends nothing itself: agents_map.py does, between begin() and settle(). Agents read the record with
`agents_map.py --answers`, never from the file.

Replies are never written down. They are read from the agent's app, and place() says which thread each one belongs to.
"""
import hashlib
import json
import os
import re
import stat
import threading
import time
import unicodedata
import uuid
from datetime import datetime, timezone

import inbox_state
from sources import send_screenshots
from sources.state_io import locked_path, replace_json

FILE_NAME = "threads.json"
LIMIT = 8 << 20         # over this the oldest entries go: about 8,000 answers with their cards
MAX_FILE = 4 * LIMIT    # what is kept for open cards may go over LIMIT, but not without end

ANSWERS = frozenset({"choice", "none-of-these", "action", "answer", "acknowledgment"})
ON_CARD = ANSWERS | {"discussion", "follow-up", "withdrawal", "dismissal"}
DISMISSAL_NOTE = "Dismissed by user in Agents Map without answering (grants no approval)."
TO_AGENT = frozenset({"chat", "thread"})      # not about a card; "thread" is in a chat of its own, with the id of a task made of it
ARRIVED = frozenset({"delivered", "queued"})  # the outcomes, as in sources/bridge.py, that make a card count as answered
OPEN = frozenset({"sending", "uncertain"})
UNRESOLVED_DELIVERIES = frozenset({"sending", "queued", "failed", "uncertain", "saved_not_started"})
_DELIVERY_PRIORITY = {"sending": 4, "queued": 3, "uncertain": 2, "failed": 1, "saved_not_started": 1}
SLUG = r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}"     # as in tasks.py
TAG_NAME = "agents_map"
TAG_CLOSE = "</" + TAG_NAME + ">"
TAG_OPEN = re.compile(r'^<' + TAG_NAME + r'((?: +[a-z_]+="[^"]*")*) *>$')
TAG_ATTR = re.compile(r' +([a-z_]+)="([^"]*)"')
HEAD_OPEN = "[Agents Map: from "
HEAD_VALUE = r'(?:"(?:[^"\\]|\\.)*"|[A-Za-z0-9._/-]+)'
HEAD_LINE = re.compile(re.escape(HEAD_OPEN) + r'([^,\]]{1,40})((?:, [a-z_]+(?: ' + HEAD_VALUE + r')?)*)\]')
HEAD_ATTR = re.compile(r', ([a-z_]+)(?: (' + HEAD_VALUE + r'))?')
TAG_FILE = re.compile(r'^<file path="([^"]*)" />$')
STORED_FILE = re.compile(
    r'[/\\](?:%s[/\\]%s|%s[/\\]%s)\Z' % (
        re.escape(send_screenshots.DIRECTORY), send_screenshots.NAME.pattern,
        re.escape(send_screenshots.ATTACH_DIRECTORY), send_screenshots.ATTACH_NAME.pattern))


def valid_sender(name):
    return (isinstance(name, str) and 1 <= len(name) <= 40 and name == name.strip() and "  " not in name
            and all(c.isalpha() or c.isdecimal() or c in " .'-" or (i > 0 and unicodedata.category(c).startswith("M"))
                    for i, c in enumerate(name)))


def escape_attr(value):
    return str(value).replace("&", "&amp;").replace('"', "&quot;").replace("<", "&lt;").replace(">", "&gt;").replace("\n", "&#10;")


def unescape_attr(value):
    return value.replace("&#10;", "\n").replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", '"').replace("&amp;", "&")


def tag_message(attrs, body=""):
    """The map's one metadata tag. Attribute values are escaped; his words are not."""
    parts = []
    for key, value in attrs.items():
        if value is None or value is False or value == "":
            continue
        parts.append(' %s="%s"' % (key, escape_attr(value)))
    opening = "<%s%s>" % (TAG_NAME, "".join(parts))
    return opening + "\n" + (body + "\n" if body else "") + TAG_CLOSE


def head_line(text):
    """The same message with one plain first line in place of the tag, for T3 Code, which shows messages as they are."""
    parsed = wrapped(text)
    if not parsed:
        return text
    said = ""
    for key, value in parsed["attrs"].items():
        if key != "from":
            said += ", " + key + ("" if value == "true" else " " + (
                value if re.fullmatch(r"[A-Za-z0-9._/-]+", value) else json.dumps(value, ensure_ascii=False)))
    return (HEAD_OPEN + parsed["attrs"]["from"] + said + "]\n" + parsed["body"]).rstrip()


def _headed(text):
    first, _, body = text.partition("\n")
    line = HEAD_LINE.fullmatch(first)
    if not line or not valid_sender(line[1]):
        return None
    try:
        attrs = {key: "true" if not value else json.loads(value) if value[0] == '"' else value
                 for key, value in HEAD_ATTR.findall(line[2])}
        return {"attrs": {**attrs, "from": line[1]}, "body": body}
    except ValueError:
        return None


def parse_tag(text):
    """{attrs, body} for a message from the map in either form, else None."""
    return wrapped(text) or (_headed(text) if isinstance(text, str) else None)


def wrapped(text):
    """{attrs, body} for a message wrapped on its first line and closed on its last line, else None."""
    if not isinstance(text, str):
        return None
    lines = text.rstrip("\n").split("\n")
    if len(lines) < 2 or lines[-1] != TAG_CLOSE:
        return None
    opening = TAG_OPEN.match(lines[0])
    if not opening:
        return None
    attrs = {key: unescape_attr(value) for key, value in TAG_ATTR.findall(opening.group(1))}
    if not valid_sender(attrs.get("from")):
        return None
    return {"attrs": attrs, "body": "\n".join(lines[1:-1])}


def split_files(body):
    """(body without trailing map-stored <file> lines, list of their paths). Other lines are his words."""
    lines = body.split("\n") if body else []
    files = []
    while lines:
        found = TAG_FILE.match(lines[-1])
        if not found:
            break
        path = unescape_attr(found.group(1))
        if not STORED_FILE.search(path):
            break
        files.insert(0, path)
        lines.pop()
    return "\n".join(lines), files


def file_line(path):
    return '<file path="%s" />' % escape_attr(path)


def add_tag_files(text, lines):
    """Put <file> lines after his words, inside the tag; outside a tag append them after the words."""
    if not lines:
        return text
    parsed = wrapped(text)
    if parsed:
        base = text.rstrip("\n")
        before = base[:-len(TAG_CLOSE)]
        return before + "\n".join(lines) + "\n" + TAG_CLOSE
    return text + (("\n" if text else "") + "\n".join(lines))


def add_attribute(text, name, value):
    """Add or replace one attribute on a tag's opening line."""
    parsed = wrapped(text)
    if not parsed:
        return text
    attrs = {**parsed["attrs"], name: value}
    return tag_message(attrs, parsed["body"])


def file_names(files):
    """The attachment names shown by the map, None for a pasted picture, guessed from the stored file name."""
    out = []
    for path in files:
        name = os.path.basename(path)
        if re.fullmatch(r'[0-9a-f]{32}(?:\.[234])?\.png', name):
            out.append(None)
        else:
            found = re.fullmatch(r'[0-9a-f]{32}(?:\.[234])?-(.+)', name)
            out.append(found.group(1) if found else name)
    return out


def attachment_marks(names):
    """Preserve single marks for older pages. In an ordered batch None denotes a screenshot."""
    marks = {}
    if None in names:
        marks["screenshot"] = True
    first_file = next((name for name in names if name), None)
    if first_file:
        marks["attachment"] = first_file
    if len(names) > 1:
        marks["attachments"] = names
    return marks


def file_marks(files):
    """Preserve original references for the server only, before display_tag strips them."""
    marks = attachment_marks(file_names(files))
    if 0 < len(files) <= send_screenshots.MAX_ITEMS:
        marks["_sent_files"] = files
    return marks


def _split_pins(text):
    at = text.find("\n\nPinned screenshot notes (")
    return (text[:at], text[at:]) if at >= 0 else (text, "")


def display_tag(attrs, body):
    """How the map shows a new-form message: his words plus what it means, as the old form displayed them."""
    words, _ = split_files(body)
    if "withdrawn" in attrs:
        said = attrs["withdrawn"]
        return "I take back my answer%s. Don't act on it. This task is open again." % (
            ': "' + said + '"' if said and said != "true" else "")
    if "answer" in attrs:
        text, pins = _split_pins(words)
        ans = (("Answer: " + text).strip() if text else "Answer:") + pins
        if attrs.get("choice"):
            ans += "\n\nOption selected on the card: %s. %s" % (
                attrs["choice"], "The words above are the answer." if text else "The screenshot is the answer.")
        return ans
    if "action" in attrs or "choice" in attrs:
        text, pins = _split_pins(words)
        parts = []
        if "action" in attrs:
            parts.append("Action: " + attrs["action"])
        if "choice" in attrs:
            parts.append("Choice: " + attrs["choice"])
        out = "\n".join(parts)
        if text:
            out += "\nNote: " + text
        return out + pins
    return words


class ActiveSend(Exception):
    """A message about this card is still in flight."""


def _text(value, limit):
    if not isinstance(value, str):
        raise ValueError("text")
    return value if len(value) <= limit else value[:limit - 1] + "\u2026"


def record(raw, message):
    """What the page says about a `message`, as it is kept. ValueError when it is malformed or when the message does not
    hold its words: the record must never differ from what the agent got."""
    if not isinstance(raw, dict) or raw.keys() - {"kind", "name", "words", "card", "thread", "choice", "action"}:
        raise ValueError("fields")
    kind, words = raw.get("kind"), raw.get("words")
    if not isinstance(kind, str) or kind not in (ON_CARD - {"dismissal"}) | TO_AGENT:
        raise ValueError("kind")
    if not isinstance(words, str) or not isinstance(message, str) or words not in message or other_text(message):
        raise ValueError("words")
    out = {"kind": kind, "name": _text(raw.get("name"), 200), "words": words}
    if kind == "thread":
        if not isinstance(raw.get("thread"), str) or not re.fullmatch(SLUG, raw["thread"]):
            raise ValueError("thread")
        out["item"] = raw["thread"]
    elif kind in ON_CARD:
        card = raw.get("card")
        if not isinstance(card, dict) or not isinstance(card.get("options"), list):
            raise ValueError("card")
        out.update({key: _text(card.get(field), 200) for key, field in (("source", "source"), ("item", "id"), ("hash", "hash"))})
        asked = {"title": _text(card.get("title"), 1000), "summary": _text(card.get("summary"), 13000),
                 "details": _text(card.get("details", ""), 5000)}
        if card["options"]:
            asked["options"] = {_text(option.get("key"), 1): _text(option.get("label"), 200) for option in card["options"][:4]}
        if card.get("recommended"):
            asked["recommended"] = _text(card["recommended"], 1)
        out["asked"] = {key: value for key, value in asked.items() if value}
        if kind == "acknowledgment" or message.startswith("Re: FYI ") or (isinstance(card, dict) and card.get("fyi")):
            out["fyi"] = True
    for key in ("choice", "action"):
        if raw.get(key):
            out[key] = _text(raw[key], 200)
    if "item" in out:   # what stands between the map's lines and his words, such as "Choice: A - Blue"
        out["lead"] = _text(own(message)[1].partition(words)[0] if words else own(message)[1], 500)
    return out


def _valid(entry):
    return (isinstance(entry, dict) and all(isinstance(entry.get(key), str) for key in ("id", "kind", "delivery"))
            and type(entry.get("at")) is int)


def _stamp(at):
    return datetime.fromtimestamp(at, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _marks(entries, *, questions=False):
    """{"<collection>/<id>": the mark on its card} from the last answer, dismissal, or question about each card."""
    marks = {}
    for entry in entries:
        if "source" not in entry:
            continue
        key = entry["source"] + "/" + entry["item"]
        if "withdrawn" in entry:
            if not questions:
                marks.pop(key, None)
            continue
        if "mark" not in entry:
            continue
        if entry.get("kind") == "dismissal":
            if "retracted" in entry or entry["delivery"] != "local":
                continue
        elif entry["delivery"] not in ARRIVED:
            continue
        if entry["mark"]["kind"] == "ask":
            last = marks.get(key)
            if (questions and not entry["mark"].get("waiting")) or (last and last["hash"] == entry["hash"] and last["kind"] != "ask"):
                continue
        mark = {"hash": entry["hash"], "replied_at": _stamp(entry["at"]), **entry["mark"]}
        if questions:
            if entry.get("fyi"):
                continue
            mark.update({k: entry[k] for k in ("agent", "env", "question", "choice") if k in entry})
            if "question" not in mark and entry.get("asked"):
                mark["asked"] = entry["asked"]
        marks[key] = mark
        if entry.get("edit"):
            mark["after"] = entry["edit"]["after"]
        if entry["mark"].get("waiting"):
            mark["request"] = entry["id"]
    return marks


def _sent(entries):
    """{(agent, its T3 Code environment or None): his messages to it about a card or in a chat, oldest first}."""
    sent, reached = {}, set()
    for entry in reversed(entries):
        if "item" in entry and "agent" in entry:
            target = entry["agent"], entry.get("env")
            card = target, entry.get("source"), entry["item"]
            if entry["delivery"] == "failed" and card in reached:
                continue   # the next successful send clears the delivery warning
            if entry["delivery"] in ARRIVED:
                reached.add(card)
            sent.setdefault(target, []).append(entry)
    for messages in sent.values():
        messages.reverse()
    return sent


def _question_copies(entries, *, reading=False):
    """Store a revision once across discussion and answer. Rebuild references after pruning or refusal."""
    seen = {}
    for entry in entries:
        if "question" in entry:
            key = entry["source"], entry["item"], entry["hash"]
            if key in seen:
                entry = {**entry, "question": seen[key] if reading else None}
            else:
                seen[key] = entry["question"]
        yield entry


class ThreadLog:
    """The record of one state folder. A file that cannot be read or is not one of ours stops every send that would be
    written into it: it is never replaced by an empty one. `open_items` gives {collection: ids of its open cards} for
    those of the named collections that can be read; it is asked only when the file is full."""

    def __init__(self, state_dir, memory_only=False, open_items=lambda sources: {}, clock=time.time):
        self.path = None if memory_only else os.path.join(state_dir, FILE_NAME)
        self.open_items = open_items
        self.clock = clock
        self._lock = threading.RLock()
        self._memory = {"version": 1, "entries": []}
        self._cache = None   # (identity of the file, document, marks, messages by agent, decisions)

    def read(self):
        """The document, shared: do not change it. None when there is no file."""
        if self.path is None:
            return self._memory
        with self._lock:
            try:
                fd = os.open(self.path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
            except FileNotFoundError:
                return None
            with os.fdopen(fd, "rb") as handle:
                info = os.fstat(handle.fileno())
                if not stat.S_ISREG(info.st_mode):
                    raise OSError("not a regular file")
                identity = info.st_ino, info.st_mtime_ns, info.st_size
                if self._cache and self._cache[0] == identity:
                    return self._cache[1]
                raw = handle.read(MAX_FILE + 1)
            if len(raw) > MAX_FILE:
                raise OSError("record too large")
            try:
                doc = json.loads(raw.decode("utf-8"))
                if (not isinstance(doc, dict) or doc.get("version") != 1 or not isinstance(doc.get("entries"), list)
                        or not all(map(_valid, doc["entries"]))):
                    raise ValueError
                doc["entries"] = list(_question_copies(doc["entries"], reading=True))
                marks, sent = _marks(doc["entries"]), _sent(doc["entries"])
            except (ValueError, KeyError, TypeError, AttributeError, RecursionError) as error:
                raise OSError("invalid record") from error
            self._cache = identity, doc, marks, sent, _marks(doc["entries"], questions=True)
            return doc

    def marks(self):
        with self._lock:
            doc = self.read()
            return {} if doc is None else _marks(doc["entries"]) if self.path is None else self._cache[2]

    def decisions(self):
        with self._lock:
            doc = self.read()
            return {} if doc is None or self.path is None else self._cache[4]

    def sent(self):
        with self._lock:
            doc = self.read()
            return {} if doc is None else _sent(doc["entries"]) if self.path is None else self._cache[3]

    def edits(self):
        """Last reversible task edit per card. Independent of delivery, withdrawal and whose turn it is."""
        entries = (self.read() or {}).get("entries", ())
        return {e["source"] + "/" + e["item"]: e["edit"] for e in entries if e.get("edit")}

    def request(self, message_id):
        entries = (self.read() or {}).get("entries", ())
        return next((e for e in reversed(entries) if e["id"] == message_id), None)

    def _change(self, change, **flags):
        """Save what `change` returns for the list of entries; None leaves the file as it was. True when it was saved."""
        with self._lock:
            if self.path is None:
                entries = change(list(self._memory["entries"]))
                if entries is not None:
                    self._memory = {**self._memory, "entries": entries}
                return entries is not None
            if os.path.islink(self.path):
                raise OSError("the record is a link")
            with locked_path(self.path):
                doc = self.read() or {"version": 1, "entries": []}
                entries = change(list(doc["entries"]))
                if entries is None:
                    return False
                if self._cache and self._cache[0][2] > LIMIT:
                    entries = self._pruned(entries)
                try:
                    replace_json(self.path, {**doc, **flags, "entries": list(_question_copies(entries))}, MAX_FILE, prefix=".threads-",
                                 too_large="record too large", indent=None)
                except ValueError as error:
                    raise OSError(str(error)) from None
                return True

    def _pruned(self, entries):
        """Without the oldest entries, down to three quarters of LIMIT. Never without one about a card that is open.
        Those that may still matter go last: a message that came after an answer to an open card can limit it, and a
        collection that cannot be read may have the card open."""
        known = self.open_items({entry["source"] for entry in entries if "source" in entry})
        ranks, answered = [], False
        for entry in entries:
            ids = known.get(entry["source"]) if "source" in entry else ()
            is_open = ids is not None and entry.get("item") in ids
            ranks.append(2 if is_open or entry["delivery"] == "sending" else 1 if ids is None or ("source" not in entry and answered) else 0)
            answered = answered or is_open
        sizes = [len(json.dumps(entry, ensure_ascii=False).encode("utf-8")) for entry in entries]
        excess, dropped = sum(sizes) - LIMIT * 3 // 4, set()
        for index in sorted((i for i, rank in enumerate(ranks) if rank < 2), key=lambda i: (ranks[i], i)):
            if excess <= 0:
                break
            dropped.add(index)
            excess -= sizes[index]
        return [entry for index, entry in enumerate(entries) if index not in dropped]

    def start(self, old_answers):
        """For the one server of this state folder, before its first send. A message that was on its way when the last
        server stopped is uncertain from now on. `old_answers()` gives the marks an earlier version kept, taken over once."""
        old = [] if (self.read() or {}).get("imported") else [
            self._saved(key, mark, int(datetime.strptime(mark["replied_at"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc).timestamp()))
            for key, mark in old_answers().items() if mark["kind"] != "ask"]

        def write(entries):
            cut_off = [entry["delivery"] == "sending" for entry in entries]
            if not old and not any(cut_off) and (self.read() or {}).get("imported"):
                return None
            return old + [{**entry, "delivery": "uncertain"} if cut else entry for entry, cut in zip(entries, cut_off)]
        self._change(write, imported=True)

    @staticmethod
    def _saved(key, mark, at):
        """An answer known only by its mark, which has at most 160 characters of it."""
        source, _, item = key.partition("/")
        mark = {field: mark[field] for field in ("hash", "kind", "choice", "summary")}
        digest = mark.pop("hash")
        return {"id": str(uuid.uuid4()), "at": at, "source": source, "item": item, "hash": digest, "delivery": "delivered",
                "kind": {"choice": "choice", "none": "none-of-these", "ask": "discussion"}.get(mark["kind"], "answer"),
                **({"choice": mark["choice"]} if mark["choice"] else {}), "mark": mark, "cut": True}

    def save_mark(self, key, mark):
        """What a page from before this record saves after a send."""
        self._change(lambda entries: entries + [self._saved(key, mark, int(self.clock()))])

    # ---- a message

    def begin(self, message_id, entry):
        """Write a message down before it goes out. False when it was already: a repeat of the same send."""
        def add(entries):
            if any(known["id"] == message_id for known in entries):
                return None
            return entries + [{"id": message_id, "at": int(self.clock()), **entry, "delivery": "sending"}]
        return self._change(add)

    def settle(self, message_id, outcome, *, written=None):
        """What came of it: an outcome of sources/bridge.py. A refused message is taken out; one that is settled stays."""
        def write(entries):
            for index, entry in enumerate(entries):
                if entry["id"] == message_id and entry["delivery"] in OPEN and entry["delivery"] != outcome:
                    if written is False and "edit" in entry:
                        entry = {k: v for k, v in entry.items() if k != "edit"}
                    entries[index:index + 1] = [] if outcome == "refused" else [{**entry, "delivery": outcome}]
                    return entries
        self._change(write)

    def settle_seen(self, request_ids, agent, env=None):
        """Reconcile delivery and completed discussions. Once a turn ends, losing sight of it cannot hide the card again."""
        seen = {rid.lower() for rid in request_ids if isinstance(rid, str) and rid}
        if not seen or not agent:
            return False

        def matches(entry):
            return (entry.get("agent") == agent and entry.get("env") == env
                    and entry["delivery"] in ("uncertain", "queued") and entry["id"].lower() in seen)

        with self._lock:
            doc = self.read()
            if not doc or not any(matches(entry) for entry in doc["entries"]):
                return False

        def write(entries):
            changed = False
            for index, entry in enumerate(entries):
                if matches(entry):
                    entries[index] = {**entry, "delivery": "delivered"}
                    changed = True
            return entries if changed else None
        return self._change(write)

    def finish_discussions(self, finished):
        """One update for all the turns observed in this graph, leaving delivery alone."""
        def write(entries):
            changed = False
            for i, entry in enumerate(entries):
                if entry["id"] in finished and entry["delivery"] in ARRIVED and entry.get("mark", {}).get("waiting"):
                    entries[i] = {**entry, "mark": {k: v for k, v in entry["mark"].items() if k != "waiting"}}
                    changed = True
            return entries if changed else None
        if finished:
            self._change(write)

    def settle_queue(self, changes, agent, env):
        """An idle agent suggests delivery. Only that guess can be undone by a later read."""
        def write(entries):
            changed = False
            for index, entry in enumerate(entries):
                state = changes.get(entry["id"])
                if not state or entry.get("agent") != agent or entry.get("env") != env:
                    continue
                if entry["delivery"] != "queued" and not entry.get("assumed"):
                    continue
                entry = entries[index] = {**entry, "delivery": "queued" if state == "queued" else "delivered"}
                if state == "idle":
                    entry["assumed"] = True
                else:
                    entry.pop("assumed", None)
                changed = True
            return entries if changed else None
        return self._change(write)

    def promote(self, message_id):
        """Mark a queued message as delivered once promoted into an active turn."""
        def write(entries):
            for index, entry in enumerate(entries):
                if entry["id"].lower() == message_id.lower() and entry["delivery"] == "queued":
                    entries[index] = {**entry, "delivery": "delivered"}
                    return entries
        return self._change(write)

    def withdraw(self, source, item, digest, asks_only=False, request=None):
        """He reopens the card: his answers to this version of it are withdrawn. Its Asked mark goes in either case."""
        def write(entries):
            if request and _marks(entries).get(source + "/" + item, {}).get("request") != request:
                return None   # the discussion ended or another tab already answered it
            changed = False
            for index, entry in enumerate(entries):
                if (entry.get("source"), entry.get("item"), entry.get("hash")) != (source, item, digest):
                    continue
                if entry.get("mark", {}).get("kind") == "ask":
                    entries[index] = {key: value for key, value in entry.items() if key != "mark"}
                elif not asks_only and entry["kind"] in ANSWERS and "withdrawn" not in entry:
                    entries[index] = {**entry, "withdrawn": int(self.clock())}
                else:
                    continue
                changed = True
            return entries if changed else None
        return self._change(write)

    def dismiss(self, source, item, digest, *, name=None, asked=None, question=None):
        """Record a local hash-scoped dismissal without sending any agent message. Idempotent when effective mark matches."""
        def write(entries):
            if any(entry.get("source") == source and entry.get("item") == item
                   and entry.get("delivery") in ("sending", "queued")
                   for entry in entries):
                raise ActiveSend("send in progress")
            current = _marks(entries).get(source + "/" + item)
            if current and current.get("kind") == "dismissal" and current.get("hash") == digest:
                return None
            row = {
                "id": str(uuid.uuid4()),
                "at": int(self.clock()),
                "kind": "dismissal",
                "source": source,
                "item": item,
                "hash": digest,
                "delivery": "local",
                **({"name": name} if name else {}),
                **({"asked": asked} if asked else {}),
                **({"question": question} if question else {}),
                "mark": {"kind": "dismissal", "summary": "Dismissed without answering"},
            }
            return entries + [row]
        return self._change(write)

    def undismiss(self, source, item, digest):
        """Retract active dismissal entries matching (source, item, digest). Never withdraws real answers."""
        def write(entries):
            changed = False
            now = int(self.clock())
            for index, entry in enumerate(entries):
                if (entry.get("kind") == "dismissal"
                        and (entry.get("source"), entry.get("item"), entry.get("hash")) == (source, item, digest)
                        and "retracted" not in entry):
                    entries[index] = {
                        **{key: value for key, value in entry.items() if key != "mark"},
                        "retracted": now,
                    }
                    changed = True
            return entries if changed else None
        return self._change(write)

    def close_chat(self, agent, env, item):
        """He is done with a chat. His next message in it opens it again. KeyError when there is none."""
        def write(entries):
            for index in range(len(entries) - 1, -1, -1):
                entry = entries[index]
                if (entry["kind"], entry.get("item"), entry.get("agent"), entry.get("env")) == ("thread", item, agent, env):
                    entries[index] = {**entry, "closed": int(self.clock())}
                    return None if "closed" in entry else entries
            raise KeyError(item)
        self._change(write)


# ---------------------------------------------------------------- for agents

def _raw(agent_id):
    """An agent's id in its own app: the one in its deep link."""
    return agent_id.split(":", 1)[-1].casefold()


def _shown(entry):
    out = {"at": _stamp(entry["at"]), "kind": entry["kind"]}
    if "source" in entry:
        out["collection"] = entry["source"]
    if entry.get("name"):
        out["to"] = entry["name"]
    if (entry["kind"] in ANSWERS or entry["kind"] == "dismissal") and "asked" in entry:
        out["asked"] = entry["asked"]
    if entry["kind"] == "dismissal":
        out["note"] = DISMISSAL_NOTE
    out.update({key: entry[key] for key in ("action", "choice") if key in entry})
    label = entry.get("asked", {}).get("options", {}).get(entry.get("choice"))
    if label:
        out["label"] = label
    if entry.get("words"):
        out["words"] = entry["words"]
    if entry.get("screenshot"):
        out["screenshot"] = True
    if entry.get("attachment"):
        out["attachment"] = entry["attachment"]
    if entry.get("attachments"):
        out["attachments"] = entry["attachments"]
    if "cut" in entry:
        out.update({"summary": entry["mark"]["summary"]} if "mark" in entry else {}, cut=True)
    out["delivery"] = entry["delivery"]
    if "withdrawn" in entry:
        out["withdrawn"] = _stamp(entry["withdrawn"])
    if "retracted" in entry:
        out["retracted"] = _stamp(entry["retracted"])
    return out


def answers(entries, item, sources, sessions=()):
    """Everything he sent about one card, oldest first. After the first answer that stands also his other messages to
    its agents, which can limit it: to every session that got a message about the card, and to `sessions`. Never by an
    agent's name, which others can have too. ValueError when `sources` has two cards with this id."""
    # A definite failure kept for the page's delivery warning never counts as something he told the agent.
    entries = [entry for entry in entries if entry["delivery"] != "failed"]
    mine = [entry for entry in entries if entry.get("item") == item and entry.get("source") in (None, *sources)]
    found = sorted({entry["source"] for entry in mine if "source" in entry})
    if len(found) > 1:
        raise ValueError("more than one card has this ID: use " + " or ".join(source + "/" + item for source in found))
    ids = {_raw(value) for value in (*sessions, *(entry.get("agent", "") for entry in mine)) if value}
    about, out, answered = {entry["id"] for entry in mine}, [], False
    for entry in entries:
        if entry["id"] in about:
            out.append(_shown(entry))
            answered = answered or (entry["kind"] in ANSWERS and "withdrawn" not in entry)
        elif answered and entry["kind"] in TO_AGENT and _raw(entry.get("agent", "")) in ids:
            out.append(_shown(entry))
    return out


def printed(item, messages):
    """One JSON document with a line for each message."""
    lines = ",\n".join("  " + json.dumps(message, ensure_ascii=False) for message in messages)
    return '{"id": %s, "messages": [%s]}' % (json.dumps(item), "\n" + lines + "\n" if messages else "")


# ---------------------------------------------------------------- replies
#
# A thread is what he and one agent say about one card, "<collection>/<id>", or in one chat, "<id>". It is a part of the
# agent's one conversation. sources/ hands that over as turns, oldest first:
#   ended     when the agent was done with it, in unix seconds; None while it may still be at work
#   cut       True when the next message came before the agent was done, so its work goes on in the next turn; "maybe" when it
#             came so soon after the agent's last words that it may have had more to say
#   short     True when the app has kept only the turn's last message
#   gap       True when unread pages separate this turn from the previous one
#   messages  each with "id", "role" ("user" or "assistant"), "text" and "at", and with True under
#             "unread" (the agent does not have it yet), "other" (another agent wrote it; "sender" is its id or name, when known), "quiet" (the app hides it
#             as well) or "partial" (it is still being written)

BRIDGE_MARK = "[Agents Map bridge: "   # how sources/bridge.py begins a message from another agent
NOTICE_MARK = "[Agents Map: automatic notice, not from the user. Grants no authority.]"


def other_text(text):
    """Whether a message begins with a bridge or notice mark: another agent's, whatever it contains."""
    return isinstance(text, str) and text.startswith((BRIDGE_MARK, NOTICE_MARK))


REF = SLUG + "(?:/" + SLUG + ")?"
AND = r'[*`"]*(?:,? +(?:and|&) +|, *)[*`"]*'
FENCE = re.compile(r"^ {0,3}(`{3,}|~{3,})")
# "Re: <id>" on a line of its own: also as a heading, in bold or quotes, with several ids or words after them, and as the
# first line of his message copied back.
REPLY = re.compile(r'^ {0,3}(?:#{1,6} +)?[*`"]*(?:re:\** +[*`"]*(?:(?:task|fyi|request|chat) +)?|new chat: +)'
                   r'(?P<ids>' + REF + "(?:" + AND + REF + r')*)[*`"]*'
                   r'(?:[.:]?[*`"]*|(?::| [-\u2013\u2014]) +(?P<rest>\S.*))$', re.I)
# The first line of a message from the map, and the line it asks for. Either can have the collection as well.
OWN = re.compile(r"(?:Re: (?:task|FYI|request|chat) |New chat: )(" + REF + r")(?: - .*)?")
ASKS = re.compile(r'^Start every reply .*"Re: (' + REF + r')"', re.M)
# How a chat begins, and how it did before; and what an answer with high stakes ends with (see agents_map.py).
NEW_CHAT = "New chat: "
NEW_THREAD, TRACK = "New thread: ", re.compile(r"\n\nTrack this as its own task: (" + SLUG + r")\.md in the collection [^\n]*(?=\n\n|\Z)")
CHECK = re.compile(r"\n\nCheck this answer before you act on it: `[^\n]*`(?=\n\n|\Z)")


def own(text):
    """(id, his words) of a message the map sent about a card or in a chat, else (None, text)."""
    if other_text(text):
        return None, text
    parsed = parse_tag(text)
    if parsed:
        attrs, body = parsed["attrs"], parsed["body"]
        return attrs.get("reply_to") or None, display_tag(attrs, body)
    head, _, words = text.partition("\n\n")
    found = OWN.fullmatch(head.partition("\n")[0])
    if found:
        return max([found[1], *ASKS.findall(head)], key=len), CHECK.sub("", "\n\n" + words)[2:]
    found = text.startswith(NEW_THREAD) and TRACK.search(text)
    return (found[1], text[len(NEW_THREAD):found.start()] + text[found.end():]) if found else (None, text)


def finder(names):
    """Looks up an id as an agent writes it among the names of its threads, in any case and with or without ".md". None
    for an unknown one, and for a short one that two of them share."""
    table = {}
    for name in names:
        for key in {name.lower(), name.rpartition("/")[2].lower()}:
            table[key] = name if table.get(key, name) == name else None

    def find(ref):
        ref = ref.rstrip(".").lower()
        return table.get(ref) or (table.get(ref[:-3]) if ref.endswith(".md") else None)
    return find


def _lines(text):
    """(line, whether it is outside a code block) for each line."""
    fence = None
    for line in text.split("\n"):
        mark = FENCE.match(line)
        if mark and (fence is None or line.strip().startswith(fence)):
            fence = mark[1] if fence is None else None
        yield line, not (fence or mark)


def _named(line, find):
    """(the threads, the words after them) when the line names threads of this agent. With one unknown id it is ordinary text."""
    found = REPLY.match(line.rstrip())
    threads = [find(ref) for ref in re.split(AND, found["ids"])] if found else [None]
    return None if None in threads else (threads, found["rest"] or "")


def parts(text, find):
    """[(threads, words)] in order: what one message says to which thread. Words above the first line that names one have none."""
    out, to, lines, fresh = [], [], [], False

    def close():
        words = "\n".join(lines).strip("\n").rstrip()   # an indented first line stays indented
        if words:
            out.append((tuple(dict.fromkeys(to)), words))

    for line, outside in _lines(text):
        hit = _named(line, find) if outside else None
        if not hit:
            lines.append(line)
            fresh = fresh and not line.strip()
            continue
        if not fresh:   # two such lines in a row share what follows
            close()
            to = []
        to += hit[0]
        lines, fresh = [hit[1]] if hit[1] else [], not hit[1]
    close()
    return out


def bare(message, find=None):
    """The text of a message without what it says: only lines that can name a thread are left."""
    if other_text(message.get("text")):
        return ""
    ref = own(message["text"])[0] if message["role"] == "user" else None
    if ref or message.get("other"):
        if ref and find:
            ref = find(ref)
            if not ref:
                return "x"
        return "Re: chat %s" % ref if ref else ""
    lines = []
    for line, outside in _lines(message["text"]):
        found = REPLY.match(line.rstrip()) if outside else None
        ids = found["ids"] if found else None
        if ids and find:
            named = _named(line, find)
            ids = ", ".join(named[0]) if named else None
        if ids:
            lines += ["Re: " + ids] + ["x"] * bool(found["rest"])
        elif line.strip() and lines[-1:] != ["x"]:
            lines.append("x")
    return "\n".join(lines)


def _words_hash(words):
    return hashlib.sha256(words.strip().encode("utf-8", "replace")).hexdigest()


def strip_words(message):
    """Keep enough to distinguish same-second sends in apps without request IDs, without retaining their text."""
    if message["role"] == "user" and not message.get("request") and not message.get("other"):
        parsed = parse_tag(message["text"])
        if parsed and parsed["attrs"].get("reply_to"):
            message["words_hash"] = _words_hash(split_files(parsed["body"])[0])
    message["text"] = bare(message)


def outline(turns, *, named_replies=False):
    """Keep times from his first question, or an explicit reply when the question may be on an earlier page."""
    out, before = [], {}
    for turn in turns:
        if not out and not any(
            (message["role"] == "user" or named_replies) and (message.get("request") or bare(message) not in ("", "x"))
            for message in turn["messages"]
        ):
            before = turn
            continue
        if not out and before.get("cut"):   # that there was other work matters to place()
            out.append({**before, "messages": []})
        messages = []
        for message in turn["messages"]:
            if message.get("partial"):
                continue
            small = {key: value for key, value in message.items() if key != "id"}
            strip_words(small)
            if (messages and small["text"] == messages[-1]["text"] == "x" and small["role"] == messages[-1]["role"]
                    and not (small.get("quiet") or messages[-1].get("quiet"))
                    and not (small.get("request") or messages[-1].get("request"))):
                messages.pop()   # nothing between them can matter
            messages.append(small)
        out.append({**turn, "messages": messages})
    return out


def place(turns, names, working=True):
    """{thread: {"said": pieces, "asked", "state", "awaited", "news"}} for one agent. `names`: its threads that are known
    otherwise. `working`: whether it can still be at work on a turn that has not ended.

    A part goes where its line says. Text without a line goes to the thread whose message started the turn, while no other
    thread waits for a reply ("turn"). If one does, or if that message cut off other work, each thread that waits shows the
    text once the turn is over ("unplaced"), until a placed reply follows there. If the message may have cut off a reply, the
    thread of that reply shows the text as well. `asked` is the time of his last message, `state` what became of it while no
    reply follows, and `news` when something new came for him."""
    def wrote(message):
        return message["role"] == "user" and not message.get("other") and not other_text(message.get("text"))

    find = finder(names)
    gone = {own(message["text"])[0] for turn in turns for message in turn["messages"] if wrote(message)} - {None}
    find = finder({*names, *(ref for ref in gone if not find(ref))})   # a card that is gone still takes its part of a reply
    said, waiting, end = {}, {}, 0   # waiting: thread -> [his last message there, the end of the first turn without a reply to it]
    before = ()   # the threads that a turn which was cut off can still be about; None among them stands for other work
    still = set()   # those with a reply that the next message may have cut off
    in_turn = []   # his messages that the agent has taken, including across an interrupted turn

    def split(message):
        if other_text(message.get("text")):
            return []
        if message["role"] != "user":
            return parts(message["text"], find)
        ref, words = own(message["text"]) if wrote(message) else (None, "")
        if ref:
            return [((find(ref),), words)] if find(ref) else []
        return [part for part in parts(message["text"], find) if part[0]] if wrote(message) else []   # typed in the app

    def add(thread, message, words, total, placed=None, new=None):
        pieces = said.setdefault(thread, [])
        while placed in ("line", "turn") and pieces and pieces[-1]["placed"] == "unplaced":
            pieces.pop()
        if not pieces or pieces[-1]["message"] is not message:
            pieces.append({"message": message, "text": words, "count": 1, "total": total, "placed": placed, "new": new})
        else:   # the parts for one thread stay one message
            piece = pieces[-1]
            piece.update(text=piece["text"] + "\n\n" + words, count=piece["count"] + 1, new=new or piece["new"],
                         placed="line" if "line" in (placed, piece["placed"]) else placed)

    for turn in turns:
        if turn.get("gap"):   # only a named reply can be placed across missing pages
            waiting.clear()
            in_turn.clear()
            still.clear()
            before = ()
        end = turn["ended"]
        if end is None and not working:
            end = max((message["at"] or 0 for message in turn["messages"]), default=0)
        rows = [(message, split(message)) for message in turn["messages"]]
        first = rows[0][1][0][0][0] if rows and rows[0][0]["role"] == "user" and rows[0][1] and not turn.get("no_opener") else None
        about, cut = {first, *before}, turn.get("cut")
        named = {thread for message, found in rows if message["role"] != "user" for to, _ in found for thread in to}
        # What came before a turn that may have been cut off stays in doubt until a line names the thread of this one.
        before = () if not cut else {first} if cut is not True and first in named else about
        began = first if len(about) == 1 else None
        ready = {thread for thread, (message, _) in waiting.items() if not message.get("unread")}
        for message, found in rows:
            for thread in {thread for to, _ in found for thread in to}:
                waiting.pop(thread, None)
                still.discard(thread)
                if message["role"] == "user":
                    waiting[thread] = message, None
        ready &= waiting.keys()
        if first:
            ready |= still
        got = set()
        for message, found in rows:
            for to, words in found:
                placed, new = None, None
                if message["role"] == "user":
                    ready |= {thread for thread in to if waiting.get(thread, (None,))[0] is message and not message.get("unread")}
                elif to:
                    placed, new = "line", None if message.get("partial") else message["at"]
                elif message.get("quiet"):
                    continue
                elif began and not ready - {began}:
                    to, placed, new = (began,), "turn", None if end is None else message["at"]
                    got.add(began)
                elif end is not None:
                    to, placed, new = tuple(ready | {first} - {None}), "unplaced", end   # also where a line has replied in this turn
                    got |= ready
                for thread in to:
                    add(thread, message, words, len(found), placed, new)
                    if not placed and not message.get("unread"):
                        in_turn.append(said[thread][-1])
        # A named reply may already be visible while the turn that took his message is still running.
        if turn["ended"] is not None and cut is not True and not (working and turn is turns[-1]):
            for piece in in_turn:
                piece["finished"] = True
            in_turn.clear()
        if end is not None and cut is not True:
            still = got & waiting.keys() if cut else set()
            for thread, (message, since) in list(waiting.items()):
                if thread in got and not message.get("unread"):
                    del waiting[thread]
                elif turn.get("short") and not message.get("unread"):   # the reply can be one of those the app has dropped
                    del waiting[thread]
                    said[thread].append({"message": None, "placed": "gone", "new": end})
                else:
                    waiting[thread] = message, since or end
    out = {}
    for thread, pieces in said.items():
        his, unanswered = next((piece["message"] for piece in reversed(pieces) if not piece["placed"]), None), not pieces[-1]["placed"]
        news = [piece["new"] for piece in pieces if piece["new"]] + [wait[1] for wait in (waiting.get(thread),) if wait and wait[1]]
        attributable = [piece["new"] for piece in pieces if piece["new"] and piece["placed"] in ("line", "turn")]
        out[thread] = {"said": pieces, "news": max(news, default=None),
                       "attributable_reply": max(attributable, default=None),
                       "awaited": end is None and thread in waiting, "asked": his and his["at"],
                       "state": "unread" if his and his.get("unread") else None if not unanswered else "read" if end is None else "no_reply"}
    return out


def _thread(entry, renamed):
    """The thread an entry of the record belongs to."""
    return entry["source"] + "/" + entry["item"] if "source" in entry else renamed.get(entry["item"], entry["item"])


def _renamed(entries, names):
    """{chat: the card that its agent made of it, under the same id}."""
    chats = {entry["item"] for entry in entries if "source" not in entry}
    cards = {*names, *(_thread(entry, {}) for entry in entries if "source" in entry)}
    return {name.rpartition("/")[2]: name for name in cards if "/" in name and name.rpartition("/")[2] in chats}


def _taken_up(entries, placed, renamed, idle_since=0, *, by_id=False, finished=None, missing=None):
    """Queue changes by send id. Match by time only where the conversation carries no request ids.
    A missing old send on an idle T3 agent is provisionally delivered until the conversation says otherwise."""
    his = {thread: [piece for piece in found["said"] if piece["message"] and piece["message"]["role"] == "user"]
           for thread, found in placed.items()}
    by_id = by_id or any(p["message"].get("request") for pieces in his.values() for p in pieces)
    def matches(entry, message):
        if by_id:
            return (message.get("request") or "").lower() == entry["id"].lower()
        if (message["at"] or 0) + 1 < entry["at"]:
            return False
        if message.get("words_hash") and entry.get("mark", {}).get("waiting"):
            return message["words_hash"] == _words_hash(entry["words"])
        return True

    taken = {}
    for entry in reversed(entries):
        left = his.get(_thread(entry, renamed), [])
        hit = next((n for n in range(len(left) - 1, -1, -1) if matches(entry, left[n]["message"])), None)
        if (finished is not None and hit is not None and left[hit].get("finished")
                and entry.get("mark", {}).get("waiting")):
            finished.add(entry["id"])
        if hit is None:
            if missing is not None and entry.get("mark", {}).get("waiting"):
                missing.add(entry["id"])
            if entry["delivery"] == "queued" and not by_id and entry["at"] < idle_since:
                taken[entry["id"]] = "idle"
        elif left[hit]["message"].get("unread"):
            if entry.get("assumed"):
                taken[entry["id"]] = "queued"
        elif entry["delivery"] == "queued" or entry.get("assumed"):
            taken[entry["id"]] = "delivered"
        if hit is not None:
            del left[hit:]
    return taken


def _same(entry, row):
    """Whether a message in the conversation is the one of this entry."""
    if row.get("request") and entry.get("id"):
        return row["request"].lower() == entry["id"].lower()
    if row["at"] is not None and row["at"] + 5 < entry["at"]:
        return False
    text, words = "".join(row["text"].split()), "".join((entry.get("lead", "") + entry["words"]).split())
    if "lead" in entry:
        return text.startswith(words) if (entry.get("screenshot") or entry.get("attachment")) else text == words
    return words in text and ("choice" not in entry or "Choice:" + entry["choice"] in text)   # from an earlier version


STATUS = {"sending": "sending", "uncertain": "uncertain", "failed": "failed",
          "saved_not_started": "not_started", "queued": "queued", "delivered": "unread"}
LOST = frozenset({"uncertain", "failed", "saved_not_started"})


def _on_record(entry):
    """What the page gets of a message on record beside its words: which send it was, and about which state of the card."""
    return {"request": entry["id"], "kind": entry["kind"], **({"hash": entry["hash"]} if "hash" in entry else {})}


def page(turns, names, thread, entries, working=True, since=None):
    """One thread as the page shows it, oldest first: what the agent's conversation has of it, and what he sent that is not
    there yet. `entries`: everything on record for this agent. `since`: how far back `turns` go, None for the beginning."""
    renamed = _renamed(entries, names)
    thread = renamed.get(thread, thread)
    names = {*names, thread, *(_thread(entry, renamed) for entry in entries)}
    entries = [entry for entry in entries if _thread(entry, renamed) == thread]
    found = place(turns, names, working).get(thread, {"said": [], "state": None})
    rows = []
    for piece in found["said"]:
        if not piece["message"]:
            continue
        message = piece["message"]
        row = {"id": message["id"], "role": message["role"], "text": piece["text"], "at": message["at"],
               **({"placed": piece["placed"]} if piece["placed"] else {}), **({"part": True} if piece["count"] < piece["total"] else {}),
               **({"writing": True} if message.get("partial") else {}),
               **({"request": message["request"]} if message.get("request") else {})}
        if message["role"] == "user" and not message.get("other") and not other_text(message.get("text")):
            if message.get("_map_verified"):
                row["_map_verified"] = True
            parsed = parse_tag(message["text"])
            if parsed:
                row.update(file_marks(split_files(parsed["body"])[1]))
            else:
                words, files = split_files(row["text"])
                if files:
                    row["text"] = words
                    row.update(file_marks(files))
        rows.append(row)
    his = [row for row in rows if row["role"] == "user"]
    if found["state"]:
        his[-1]["status"] = found["state"]
    first, late = len(his), []   # the messages before his[first] are still to be found on record, the newest first
    for entry in reversed(entries):
        hit = next((n for n in range(first - 1, -1, -1) if _same(entry, his[n])), None)
        if hit is not None:
            if his[hit].get("screenshot") or his[hit].get("attachment") or entry.get("image_batch"):
                his[hit]["_source_request"] = his[hit].get("request")
            his[hit].update(_on_record(entry))
            first = hit
            if entry["delivery"] == "queued" and his[hit].get("status") == "unread":
                his[hit]["status"] = "queued"
        elif entry["delivery"] in LOST or first == len(his):   # one that arrived before those is there, perhaps in other words
            late.append(entry)
    for entry in reversed(late):
        if since is None or entry["at"] >= since:
            at = next((n for n, row in enumerate(rows) if (row["at"] or 0) > entry["at"]), len(rows))
            rows.insert(at, {"id": entry["id"], "role": "user", "text": entry.get("lead", "") + entry["words"], "at": entry["at"],
                             **_on_record(entry), "status": STATUS[entry["delivery"]],
                             **({"_image_batch": entry["image_batch"]} if entry.get("image_batch") else {}),
                             **({"screenshot": True} if entry.get("screenshot") else {}),
                             **({"attachment": entry["attachment"]} if entry.get("attachment") else {}),
                             **({"attachments": entry["attachments"]} if entry.get("attachments") else {})})
    for row in [row for row in rows if row["role"] == "user"][:-1]:
        if row.get("status") not in ("uncertain", "not_started"):   # only his last one has a status, and any that may never have arrived
            row.pop("status", None)
    return rows


SOON, LATER = 600, 24 * 3600   # how long a message that is not in the conversation counts as one the agent will still answer
MAX_THREADS = 200


class Replies:
    """The replies on one server's map. `log`: its ThreadLog."""

    def __init__(self, log, clock=time.time):
        self.log, self.clock = log, clock
        self.cards = {}   # as of the last graph: {agent: names of its cards, open or closed}
        self._seen = {}

    def chat_ids(self):
        """The ids under which an agent can have made a card of one of his chats."""
        try:
            return {entry["item"] for entries in self.log.sent().values() for entry in entries if "source" not in entry}
        except OSError:   # graph() says so
            return set()

    def graph_all(self, blocks, talk, *, extra_sessions=(), update_cards=True, agents=None):
        """Every thread he wrote in (uncapped), with internal reply attribution & delivery state for auto-wake
        and B13 filtering. `blocks`: collections. `talk(agent, env)`: (outline(), working)."""
        cards, shown, rows, now = {}, set(), [], self.clock()
        for block in blocks:
            items = [(item["id"], item.get("agent")) for item in block["items"]]
            shown.update(block["id"] + "/" + item for item, _ in items)
            for item, agent in (*items, *block.get("closed", {}).items()):
                if agent:
                    cards.setdefault(agent, set()).add(block["id"] + "/" + item)
        if update_cards:
            self.cards = cards
        else:
            cards = self.cards
        sessions = {(agent, None): () for agent in cards}
        for agent, env in extra_sessions:
            if agent:
                sessions.setdefault((agent, env), ())
        doc = self.log.read()
        for entry in (doc.get("entries") or ()) if isinstance(doc, dict) else ():
            if entry.get("delivery") == "uncertain" and "agent" in entry:
                sessions.setdefault((entry["agent"], entry.get("env")), ())
        sessions.update(self.log.sent())
        finished = set()
        for (agent, env), entries in sessions.items():
            turns, working = talk(agent, env)
            owner = (agents or {}).get(agent)   # None also while its app cannot be read
            if not turns and not entries:
                continue
            seen_reqs = [
                message["request"] for turn in turns for message in turn["messages"]
                if message.get("role") == "user" and not message.get("other") and not message.get("unread")
                and not other_text(message.get("text")) and message.get("request")
            ]
            if seen_reqs and self.log.settle_seen(seen_reqs, agent, env):
                entries = self.log.sent().get((agent, env), ())
            if not entries and agent not in cards:
                continue
            last, fyi, unresolved, placed = self._placed(agent, env, entries, turns, working)
            pending = [e for e in entries if e.get("mark", {}).get("waiting") and e["delivery"] in ARRIVED]
            back = {}
            if pending or "queued" in unresolved.values() or any(entry.get("assumed") for entry in entries):
                missing = set()
                idle = env and turns and not working and not turns[0].get("reading_back")
                renamed = _renamed(entries, self.cards.get(agent, frozenset()))
                taken = _taken_up(entries, placed, renamed,
                                  now - SOON if idle else 0, by_id=bool(seen_reqs), finished=finished, missing=missing)
                for entry in pending:
                    thread = _thread(entry, renamed)
                    at = last[thread]["at"]
                    # Without an end in sight, an agent that has been quiet for a while is done with it. A message that is
                    # not in the conversation, or an agent that is not in this graph, gets longer: both may only be out of view.
                    if (owner and not working and now - max(at, owner.get("last") or 0) >= SOON
                            or (not owner or entry["id"] in missing) and now - at >= LATER):
                        finished.add(entry["id"])
                    if entry["id"] not in finished:
                        back.setdefault(thread, entry["at"])
                if taken and self.log.settle_queue(taken, agent, env):
                    entries = self.log.sent().get((agent, env), ())
                    last, fyi, unresolved, placed = self._placed(agent, env, entries, turns, working)
            for thread in {*last, *(name for name in placed if name in shown)}:   # also his words that are never on record
                entry, found = last.get(thread), placed.get(thread, {"asked": None, "news": None, "attributable_reply": None})
                asked, sent_at = found["asked"] or 0, entry["at"] if entry else 0   # the apps' clock is ours
                if asked + 1 >= sent_at:
                    awaited = found["awaited"]
                elif next((message["at"] or 0 for turn in turns for message in turn["messages"]), 0) > sent_at + 1:   # further back than was read
                    awaited = False
                else:   # not in the conversation yet
                    awaited = (entry["delivery"] not in LOST
                               and now - sent_at < (LATER if working or entry["delivery"] == "queued" else SOON))
                delivery = unresolved.get(thread)
                reply_at = found.get("attributable_reply")
                is_closed = (thread not in shown) if "/" in thread else bool(entry and "closed" in entry)
                legacy_closed_at = entry["closed"] if (entry and "/" not in thread and "closed" in entry) else None
                rows.append({"agent": agent, **({"env": env} if env else {}), "thread": thread,
                             "topic_id": inbox_state.canonical_topic_id(thread),
                             **({"_waiting_since": back[thread]} if thread in back else {}),
                             "asked": max(asked, sent_at), "replied": found["news"], "awaited": awaited,
                             **({"reply_at": reply_at} if reply_at is not None else {}),
                             **({"delivery": delivery} if delivery else {}),
                             **({"fyi": True} if thread in fyi else {}),
                             **({"closed": True} if is_closed else {}),
                             **({"_legacy_closed_at": legacy_closed_at} if legacy_closed_at is not None else {})})
        self.log.finish_discussions(finished)
        return rows

    @staticmethod
    def filter_graph_rows(rows, inbox=None):
        """Apply B13 protection: always retain ALL unread, unresolved delivery, awaited, and active following
        topics beyond MAX_THREADS; cap only quiet settled/closed history to remaining slots up to MAX_THREADS."""
        protected, rest = [], []
        for row in rows:
            topic_id = row.get("topic_id") or inbox_state.canonical_topic_id(row["thread"])
            topic_meta = inbox.get(topic_id) if inbox else None
            delivery = row.get("delivery")
            is_unresolved = delivery in UNRESOLVED_DELIVERIES
            replied = row.get("replied")
            seen_cursor = topic_meta.get("seen_cursor") if topic_meta else None
            if replied is None:
                is_unread = False
            elif seen_cursor is not None:
                is_unread = inbox_state.compare_cursors(str(replied), seen_cursor) > 0
            else:
                is_unread = replied >= row["asked"]
            is_awaited = bool(row.get("awaited"))
            if topic_meta is not None:
                is_following = topic_meta.get("disposition") == "following"
            else:
                is_following = not row.get("closed")
            clean = {k: v for k, v in row.items() if not k.startswith("_")}
            if is_unresolved or is_unread or is_awaited or is_following:
                protected.append(clean)
            else:
                rest.append(clean)
        key = lambda r: (-max(r["asked"], r.get("replied") or 0), -r["asked"], r["agent"], r["thread"])
        rest.sort(key=key)
        kept = protected + rest[:max(0, MAX_THREADS - len(protected))]
        kept.sort(key=key)
        return kept

    def graph(self, blocks, talk, *, inbox=None, extra_sessions=()):
        """For the graph: every thread he wrote in, latest first, without a word of it.
        Always includes unread, unresolved, awaited, and active following topics beyond MAX_THREADS (B13)."""
        return self.filter_graph_rows(self.graph_all(blocks, talk, extra_sessions=extra_sessions), inbox=inbox)

    def _placed(self, agent, env, entries, turns, working):
        """({thread: his last entry in it}, {fyi threads}, {thread: highest-priority unresolved delivery}, place()).
        Kept, as most conversations do not change from one graph to the next."""
        names, hit = self.cards.get(agent, frozenset()), self._seen.get((agent, env))
        if not hit or hit[0] is not turns or hit[1] is not entries or hit[2] != (names, working):
            renamed = _renamed(entries, names)
            last, unresolved = {}, {}
            for entry in entries:
                th = _thread(entry, renamed)
                last[th] = entry
                delivery = entry.get("delivery")
                if delivery in UNRESOLVED_DELIVERIES:
                    prev = unresolved.get(th)
                    if prev is None or _DELIVERY_PRIORITY[delivery] > _DELIVERY_PRIORITY[prev]:
                        unresolved[th] = delivery
            fyi = {_thread(entry, renamed) for entry in entries if entry["kind"] == "acknowledgment" or entry.get("fyi")}
            find = finder({*names, *last})
            for turn in turns:
                for message in turn["messages"]:
                    if message["role"] != "user" or message.get("other") or other_text(message.get("text")):
                        continue
                    parsed = parse_tag(message["text"])
                    if parsed:
                        if parsed["attrs"].get("acknowledged") != "true":
                            continue
                        ref = parsed["attrs"].get("reply_to")
                    elif message["text"].startswith("Re: FYI "):
                        ref = own(message["text"])[0]
                    else:
                        continue
                    thread = ref and find(ref)
                    if thread:
                        fyi.add(thread)
            hit = self._seen[agent, env] = (turns, entries, (names, working), last, fyi, unresolved,
                                            place(turns, {*names, *last}, working))
        return hit[3:]

    def topic_safety_facts(self, topic_id, talk, *, card_key=None, agent=None, env=None):
        """Inspect ThreadLog + outlines for one topic to verify Settle safety facts under lock.

        Raises OSError if ThreadLog cannot be read so callers fail closed.
        """
        sent_by_agent = self.log.sent()
        want_card = card_key or (topic_id[5:] if topic_id.startswith("card:") else None)
        want_chat = topic_id[5:] if topic_id.startswith("chat:") else None
        delivery, latest_reply, latest_asked = None, None, None
        fallback_title, fallback_agent, fallback_env, fallback_fyi = "", "", None, False

        for (ag, ev), entries in sent_by_agent.items():
            if agent and ag != agent:
                continue
            if env is not None and ev != env:
                continue
            renamed = _renamed(entries, self.cards.get(ag, frozenset()))
            matched_threads = set()
            for entry in entries:
                th = _thread(entry, renamed)
                matches = False
                if want_card and th == want_card:
                    matches = True
                elif want_chat and ("source" not in entry and entry.get("item") == want_chat):
                    matches = True
                elif inbox_state.canonical_topic_id(th) == topic_id:
                    matches = True
                if not matches:
                    continue
                matched_threads.add(th)
                d = entry.get("delivery")
                if d in UNRESOLVED_DELIVERIES:
                    if delivery is None or _DELIVERY_PRIORITY[d] > _DELIVERY_PRIORITY[delivery]:
                        delivery = d
                if latest_asked is None or entry["at"] > latest_asked:
                    latest_asked = entry["at"]
                fallback_agent = ag
                fallback_env = ev
                if entry.get("kind") == "acknowledgment" or entry.get("fyi"):
                    fallback_fyi = True
                title = entry.get("asked", {}).get("title") or entry["words"].strip().partition("\n")[0]
                if title:
                    fallback_title = title
            if matched_threads and talk is not None:
                turns, working = talk(ag, ev)
                if turns:
                    _, _, _, placed = self._placed(ag, ev, entries, turns, working)
                    for th in matched_threads:
                        found = placed.get(th)
                        if not found:
                            continue
                        rep = found.get("attributable_reply")
                        if rep is not None and (latest_reply is None or rep > latest_reply):
                            latest_reply = rep
                        if found.get("asked") and (latest_asked is None or found["asked"] > latest_asked):
                            latest_asked = found["asked"]

        fallback_meta = {}
        if fallback_title:
            fallback_meta["title"] = fallback_title
        if fallback_agent:
            fallback_meta["agent"] = fallback_agent
            fallback_meta["target"] = {"agent": fallback_agent, **({"env": fallback_env} if fallback_env else {})}
        if fallback_fyi:
            fallback_meta["kind"] = "fyi"
        return {
            "delivery": delivery,
            "reply_at": latest_reply,
            "asked_at": latest_asked,
            "fallback_meta": fallback_meta,
        }

    def thread(self, agent, env, name, read):
        """One thread for the page. `read(since=…)`: the agent's conversation as "turns", back to that time or, when that is too
        far, to the "since" it says; "working"; or what went wrong."""
        def entries():
            return self.log.sent().get((agent, env), ())
        cards = self.cards.get(agent, frozenset())
        renamed = _renamed(entries(), cards)
        begun = next((entry["at"] for entry in entries() if _thread(entry, renamed) == renamed.get(name, name)), 0)
        result = read(since=begun)
        if not result["ok"]:
            return result
        seen_reqs = [
            message["request"] for turn in result["turns"] for message in turn["messages"]
            if message.get("role") == "user" and not message.get("other") and not other_text(message.get("text")) and message.get("request")
        ]
        if seen_reqs:
            self.log.settle_seen(seen_reqs, agent, env)
        since = result.get("since")   # what he sends meanwhile is on record before it is in the conversation, so that comes last
        return {"ok": True, "host": result["host"], "messages": page(result["turns"], cards, name, entries(), result["working"], since),
                **({"cut": True} if since and since > begun else {}),
                **({"progress": result["progress"]} if result.get("progress") is not None else {})}

    def titles(self, *, inbox=None, graph_rows=None, all_rows=False):
        """What to call the threads he wrote in, the latest first: a card's title when he last wrote about it, a chat's first line.

        With `all_rows=True`, returns all indexed threads with no 200-item cap (for /api/inbox/topics).
        Otherwise preserves all unread, unresolved, awaited, and active following topics beyond MAX_THREADS (B13).
        """
        by_key = {}
        if graph_rows:
            for row in graph_rows:
                by_key[(row["agent"], row.get("env"), row["thread"])] = row
        found = []
        for (agent, env), entries in self.log.sent().items():
            renamed, named, unresolved, closed_map, fyi_set = _renamed(entries, self.cards.get(agent, frozenset())), {}, {}, {}, set()
            for entry in entries:
                thread = _thread(entry, renamed)
                title = entry.get("asked", {}).get("title") or named.get(thread, ("",))[0] or entry["words"].strip().partition("\n")[0]
                named[thread] = title, entry["at"]
                d = entry.get("delivery")
                if d in UNRESOLVED_DELIVERIES:
                    prev = unresolved.get(thread)
                    if prev is None or _DELIVERY_PRIORITY[d] > _DELIVERY_PRIORITY[prev]:
                        unresolved[thread] = d
                if entry.get("kind") == "acknowledgment" or entry.get("fyi"):
                    fyi_set.add(thread)
                if "/" not in thread:
                    closed_map[thread] = entry.get("closed")
            for thread, (title, at) in named.items():
                grow = by_key.get((agent, env, thread))
                replied = grow.get("replied") if grow else None
                awaited = bool(grow.get("awaited")) if grow else False
                is_closed = bool(grow.get("closed")) if grow is not None else bool(closed_map.get(thread))
                topic_id = inbox_state.canonical_topic_id(thread)
                row = {"agent": agent, **({"env": env} if env else {}), "thread": thread, "title": title}
                if all_rows:
                    row.update({
                        "topic_id": topic_id,
                        "asked": max(at, grow["asked"] if grow else 0),
                        "replied": replied,
                        "awaited": awaited,
                        "fyi": thread in fyi_set or bool(grow and grow.get("fyi")),
                        "delivery": unresolved.get(thread),
                        "closed": is_closed,
                        "legacy_closed_at": closed_map.get(thread),
                    })
                found.append((max(at, replied or 0), at, row, topic_id, thread in unresolved, replied, awaited, is_closed))
        if all_rows:
            found.sort(key=lambda one: (-one[0], -one[1], one[2]["agent"], one[2]["thread"]))
            return [one[2] for one in found]
        protected, rest = [], []
        for item in found:
            eff_at, at, row, topic_id, is_unresolved, replied, awaited, is_closed = item
            topic_meta = inbox.get(topic_id) if inbox else None
            seen_cursor = topic_meta.get("seen_cursor") if topic_meta else None
            if replied is None:
                is_unread = False
            elif seen_cursor is not None:
                is_unread = inbox_state.compare_cursors(str(replied), seen_cursor) > 0
            else:
                is_unread = replied >= at
            if topic_meta is not None:
                is_following = topic_meta.get("disposition") == "following"
            else:
                is_following = not is_closed
            if is_unresolved or is_unread or awaited or is_following:
                protected.append(item)
            else:
                rest.append(item)
        key = lambda one: (-one[0], -one[1], one[2]["agent"], one[2]["thread"])
        rest.sort(key=key)
        kept = protected + rest[:max(0, MAX_THREADS - len(protected))]
        kept.sort(key=key)
        return [one[2] for one in kept]
