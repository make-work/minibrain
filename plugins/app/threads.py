"""What the user sends from the map, in his exact words, for agents to check, and which card or chat a reply belongs to.

Every message from a card or a Chat is written into <state>/threads.json as "sending" before it goes out, and gets
its outcome afterwards. Neither step looks at the card, so an entry stays when the agent edits or closes it. A refused
message is taken out again: the agent never got it. Whether a card counts as answered is read from here as well.

This module sends nothing itself: agents_map.py does, between begin() and settle(). Agents read the record with
`agents_map.py --answers`, never from the file.

Replies are never written down. They are read from the agent's app, and place() says which thread each one belongs to.
"""
import json
import os
import re
import stat
import threading
import time
import uuid
from datetime import datetime, timezone

from sources.state_io import locked_path, replace_json

FILE_NAME = "threads.json"
LIMIT = 8 << 20         # over this the oldest entries go: about 8,000 answers with their cards
MAX_FILE = 4 * LIMIT    # what is kept for open cards may go over LIMIT, but not without end

ANSWERS = frozenset({"choice", "none-of-these", "action", "answer", "acknowledgment"})
ON_CARD = ANSWERS | {"discussion", "follow-up", "withdrawal"}
TO_AGENT = frozenset({"chat", "thread"})      # not about a card; "thread" is in a chat of its own, with the id of a task made of it
ARRIVED = frozenset({"delivered", "queued"})  # the outcomes, as in sources/bridge.py, that make a card count as answered
OPEN = frozenset({"sending", "uncertain"})
SLUG = r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}"     # as in tasks.py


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
    if not isinstance(kind, str) or kind not in ON_CARD | TO_AGENT:
        raise ValueError("kind")
    if not isinstance(words, str) or not isinstance(message, str) or words not in message:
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
        if kind == "acknowledgment" or message.startswith("Re: FYI "):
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


def _marks(entries):
    """{"<collection>/<id>": the mark on its card} from the last answer or question about each card."""
    marks = {}
    for entry in entries:
        if "source" not in entry:
            continue
        key = entry["source"] + "/" + entry["item"]
        if "withdrawn" in entry:
            marks.pop(key, None)
        elif "mark" in entry and entry["delivery"] in ARRIVED:
            last = marks.get(key)
            if entry["mark"]["kind"] == "ask" and last and last["hash"] == entry["hash"] and last["kind"] != "ask":
                continue   # a question does not take back an answer
            marks[key] = {"hash": entry["hash"], "replied_at": _stamp(entry["at"]), **entry["mark"]}
    return marks


def _sent(entries):
    """{(agent, its T3 Code environment or None): his messages to it about a card or in a chat, oldest first}."""
    sent = {}
    for entry in entries:
        if "item" in entry and "agent" in entry:
            sent.setdefault((entry["agent"], entry.get("env")), []).append(entry)
    return sent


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
        self._cache = None   # (identity of the file, document, marks, messages by agent)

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
                marks, sent = _marks(doc["entries"]), _sent(doc["entries"])
            except (ValueError, KeyError, TypeError, AttributeError, RecursionError) as error:
                raise OSError("invalid record") from error
            self._cache = identity, doc, marks, sent
            return doc

    def marks(self):
        with self._lock:
            doc = self.read()
            return {} if doc is None else _marks(doc["entries"]) if self.path is None else self._cache[2]

    def sent(self):
        with self._lock:
            doc = self.read()
            return {} if doc is None else _sent(doc["entries"]) if self.path is None else self._cache[3]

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
                    replace_json(self.path, {**doc, **flags, "entries": entries}, MAX_FILE, prefix=".threads-",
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

    def settle(self, message_id, outcome):
        """What came of it: an outcome of sources/bridge.py. A refused message is taken out; one that is settled stays."""
        def write(entries):
            for index, entry in enumerate(entries):
                if entry["id"] == message_id and entry["delivery"] in OPEN and entry["delivery"] != outcome:
                    entries[index:index + 1] = [] if outcome == "refused" else [{**entry, "delivery": outcome}]
                    return entries
        self._change(write)

    def promote(self, message_id):
        """Mark a queued message as delivered once promoted into an active turn."""
        def write(entries):
            for index, entry in enumerate(entries):
                if entry["id"].lower() == message_id.lower() and entry["delivery"] == "queued":
                    entries[index] = {**entry, "delivery": "delivered"}
                    return entries
        return self._change(write)

    def withdraw(self, source, item, digest, asks_only=False):
        """He reopens the card: his answers to this version of it are withdrawn. Its Asked mark goes in either case."""
        def write(entries):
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
        self._change(write)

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
    if entry["kind"] in ANSWERS and "asked" in entry:
        out["asked"] = entry["asked"]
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
    if "cut" in entry:
        out.update({"summary": entry["mark"]["summary"]} if "mark" in entry else {}, cut=True)
    out["delivery"] = entry["delivery"]
    if "withdrawn" in entry:
        out["withdrawn"] = _stamp(entry["withdrawn"])
    return out


def answers(entries, item, sources, sessions=()):
    """Everything he sent about one card, oldest first. After the first answer that stands also his other messages to
    its agents, which can limit it: to every session that got a message about the card, and to `sessions`. Never by an
    agent's name, which others can have too. ValueError when `sources` has two cards with this id."""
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
#   messages  each with "id", "role" ("user" or "assistant"), "text" and "at", and with True under
#             "unread" (the agent does not have it yet), "other" (another agent wrote it), "quiet" (the app hides it
#             as well) or "partial" (it is still being written)

BRIDGE_MARK = "[Agents Map bridge: "   # how sources/bridge.py begins a message from another agent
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


def bare(message):
    """The text of a message without what it says: only lines that can name a thread are left."""
    ref = own(message["text"])[0] if message["role"] == "user" else None
    if ref or message.get("other"):
        return "Re: chat %s" % ref if ref else ""
    lines = []
    for line, outside in _lines(message["text"]):
        found = REPLY.match(line.rstrip()) if outside else None
        if found:
            lines += ["Re: " + found["ids"]] + ["x"] * bool(found["rest"])
        elif line.strip() and lines[-1:] != ["x"]:
            lines.append("x")
    return "\n".join(lines)


def outline(turns):
    """The same turns with times, but without what they say. From the first one that he wrote about a card or in a chat;
    empty when there is none."""
    out, before = [], {}
    for turn in turns:
        if not out and not any(message["role"] == "user" and bare(message) not in ("", "x") for message in turn["messages"]):
            before = turn
            continue
        if not out and before.get("cut"):   # that there was other work matters to place()
            out.append({**before, "messages": []})
        messages = []
        for message in turn["messages"]:
            if message.get("partial"):
                continue
            small = {key: value for key, value in message.items() if key != "id"}
            small["text"] = bare(message)
            if (messages and small["text"] == messages[-1]["text"] == "x" and small["role"] == messages[-1]["role"]
                    and not (small.get("quiet") or messages[-1].get("quiet"))):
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
        return message["role"] == "user" and not message.get("other")

    find = finder(names)
    gone = {own(message["text"])[0] for turn in turns for message in turn["messages"] if wrote(message)} - {None}
    find = finder({*names, *(ref for ref in gone if not find(ref))})   # a card that is gone still takes its part of a reply
    said, waiting, end = {}, {}, 0   # waiting: thread -> [his last message there, the end of the first turn without a reply to it]
    before = ()   # the threads that a turn which was cut off can still be about; None among them stands for other work
    still = set()   # those with a reply that the next message may have cut off

    def split(message):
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
        end = turn["ended"]
        if end is None and not working:
            end = max((message["at"] or 0 for message in turn["messages"]), default=0)
        rows = [(message, split(message)) for message in turn["messages"]]
        first = rows[0][1][0][0][0] if rows and rows[0][0]["role"] == "user" and rows[0][1] else None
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
        out[thread] = {"said": pieces, "news": max(news, default=None), "awaited": end is None and thread in waiting, "asked": his and his["at"],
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


def _same(entry, row):
    """Whether a message in the conversation is the one of this entry."""
    if row["at"] is not None and row["at"] + 5 < entry["at"]:
        return False
    text, words = "".join(row["text"].split()), "".join((entry.get("lead", "") + entry["words"]).split())
    if "lead" in entry:
        return text.startswith(words) if (entry.get("screenshot") or entry.get("attachment")) else text == words
    return words in text and ("choice" not in entry or "Choice:" + entry["choice"] in text)   # from an earlier version


STATUS = {"sending": "sending", "uncertain": "uncertain", "saved_not_started": "not_started", "queued": "queued", "delivered": "unread"}
LOST = frozenset({"uncertain", "saved_not_started"})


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
    rows = [{"id": piece["message"]["id"], "role": piece["message"]["role"], "text": piece["text"], "at": piece["message"]["at"],
             **({"placed": piece["placed"]} if piece["placed"] else {}), **({"part": True} if piece["count"] < piece["total"] else {}),
             **({"writing": True} if piece["message"].get("partial") else {})}
            for piece in found["said"] if piece["message"]]
    his = [row for row in rows if row["role"] == "user"]
    if found["state"]:
        his[-1]["status"] = found["state"]
    first, late = len(his), []   # the messages before his[first] are still to be found on record, the newest first
    for entry in reversed(entries):
        hit = next((n for n in range(first - 1, -1, -1) if _same(entry, his[n])), None)
        if hit is not None:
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
                             **({"screenshot": True} if entry.get("screenshot") else {}),
                             **({"attachment": entry["attachment"]} if entry.get("attachment") else {})})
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

    def graph(self, blocks, talk):
        """For the graph: every thread he wrote in, latest first, without a word of it. `blocks`: its collections. `talk(agent,
        env)`: (outline() of its conversation, whether it can be at work)."""
        cards, shown, rows, now = {}, set(), [], self.clock()
        for block in blocks:
            items = [(item["id"], item.get("agent")) for item in block["items"]]
            shown.update(block["id"] + "/" + item for item, _ in items)
            for item, agent in (*items, *block.get("closed", {}).items()):
                if agent:
                    cards.setdefault(agent, set()).add(block["id"] + "/" + item)
        self.cards = cards
        for (agent, env), entries in {**{(agent, None): () for agent in cards}, **self.log.sent()}.items():
            turns, working = talk(agent, env)
            if not turns and not entries:
                continue
            last, fyi, placed = self._placed(agent, env, entries, turns, working)
            for thread in {*last, *(name for name in placed if name in shown)}:   # also his words that are never on record
                entry, found = last.get(thread), placed.get(thread, {"asked": None, "news": None})
                asked, sent_at = found["asked"] or 0, entry["at"] if entry else 0   # the apps' clock is ours
                if asked + 1 >= sent_at:
                    awaited = found["awaited"]
                elif next((message["at"] or 0 for turn in turns for message in turn["messages"]), 0) > sent_at + 1:   # further back than was read
                    awaited = False
                else:   # not in the conversation yet
                    awaited = (entry["delivery"] not in LOST
                               and now - sent_at < (LATER if working or entry["delivery"] == "queued" else SOON))
                rows.append({"agent": agent, **({"env": env} if env else {}), "thread": thread,
                             "asked": max(asked, sent_at), "replied": found["news"], "awaited": awaited,
                             **({"fyi": True} if thread in fyi else {}),
                             **({"closed": True} if (thread not in shown if "/" in thread else "closed" in entry) else {})})
        return sorted(rows, key=lambda row: (-row["asked"], row["agent"], row["thread"]))[:MAX_THREADS]

    def _placed(self, agent, env, entries, turns, working):
        """({thread: his last entry in it}, {fyi threads}, place()). Kept, as most conversations do not change from one graph to the next."""
        names, hit = self.cards.get(agent, frozenset()), self._seen.get((agent, env))
        if not hit or hit[0] is not turns or hit[1] is not entries or hit[2] != (names, working):
            renamed = _renamed(entries, names)
            last = {_thread(entry, renamed): entry for entry in entries}
            fyi = {_thread(entry, renamed) for entry in entries if entry["kind"] == "acknowledgment" or entry.get("fyi")}
            find = finder({*names, *last})
            for turn in turns:
                for message in turn["messages"]:
                    if message["role"] == "user" and message["text"].startswith("Re: FYI "):
                        ref = own(message["text"])[0]
                        thread = ref and find(ref)
                        if thread:
                            fyi.add(thread)
            hit = self._seen[agent, env] = turns, entries, (names, working), last, fyi, place(turns, {*names, *last}, working)
        return hit[3:]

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
        since = result.get("since")   # what he sends meanwhile is on record before it is in the conversation, so that comes last
        return {"ok": True, "host": result["host"], "messages": page(result["turns"], cards, name, entries(), result["working"], since),
                **({"cut": True} if since and since > begun else {}),
                **({"progress": result["progress"]} if result.get("progress") is not None else {})}

    def titles(self):
        """What to call the threads he wrote in, the latest first: a card's title when he last wrote about it, a chat's first line."""
        found = []
        for (agent, env), entries in self.log.sent().items():
            renamed, named = _renamed(entries, self.cards.get(agent, frozenset())), {}
            for entry in entries:
                thread = _thread(entry, renamed)
                title = entry.get("asked", {}).get("title") or named.get(thread, ("",))[0] or entry["words"].strip().partition("\n")[0]
                named[thread] = title, entry["at"]
            found += [(at, {"agent": agent, **({"env": env} if env else {}), "thread": thread, "title": title})
                      for thread, (title, at) in named.items()]
        return [row for _, row in sorted(found, key=lambda one: -one[0])[:MAX_THREADS]]
