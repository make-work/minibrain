"""One stop per follow. Persist observations and the exact batch before contacting a follower's app."""
import json
import os
import re
import stat
import sys
import threading
import time
import uuid
from contextlib import contextmanager
from copy import deepcopy

from threads import NOTICE_MARK
from . import bridge, repoprompt, t3code
from .state_io import locked_path, replace_json

POLL = 10                 # seconds between checks while open
GAP = 10 * 60             # one notice per follower
RETRY = 60                # a failed host lookup or rejection shouldn't start the CLI on every poll
LOST_AFTER = 10 * 60      # failed checks only; sleeping time doesn't count
LOST_READS = LOST_AFTER // POLL
DAY = 24 * 3600
RECEIPT_TTL = 15 * 60
MAX_FILE = 8 << 20
FOLLOW_ID = re.compile(r"f[0-9a-f]{12}")
MBA = repoprompt.MINIBRAIN_AGENT.host
WOKEN = ("delivered", "queued")
UNKNOWN = {"state": "unknown", "since": None}


def state(agent, t3):
    """One answer for --bridge-peers and --follow. Only T3 Code gives a reportable stop identity."""
    current = agent.get("state")
    if agent.get("stale") or agent.get("turn") == "app_unavailable":
        return UNKNOWN
    if agent["host"] == t3code.HOST:
        return (t3 and t3.observation(agent["id"], agent["env_id"])) or UNKNOWN
    if not current or current == "unknown":
        return UNKNOWN
    waiting = current.startswith("waitingFor") or agent.get("pending_interaction_id")
    working = agent.get("active_turn_id") or current in ("running", "working")
    return {"state": "waiting" if waiting else "working" if working else "stopped",
            "since": agent.get("state_at") or agent.get("last")}


def _key(*agents):
    # IDs can contain punctuation. A thread with the same id in another environment isn't this one.
    return json.dumps([(a.get("env_id"), a["id"]) for a in agents], separators=(",", ":"))


def _same_stop(a, b):
    # A background wait and the finish that follows it can share both the run and a missing request id.
    return a and a["key"] == b["key"] and a["state"] == b["state"]


def _last_attempt(batch):
    # Both waits restart on replay. Receipt searches still need the first attempt's time.
    return batch.get("replayed_at", batch["at"])


def _line(row):
    peer, event = row["peer"], row["event"]
    who = '"%s" (T3 Code, %s)' % (bridge.clean_name(peer["name"]), t3code.strip_agent_prefix(peer["id"]))
    at = time.strftime("%H:%M UTC", time.gmtime(event["since"]))
    if event.get("lost"):
        return "%s: out of sight since %s: closed, or Map can't read its app." % (who, at)
    if event.get("expired"):
        what = "waiting for the user" if event["state"] == "waiting" else event["state"]
        return "%s: no new stop in 24 hours, %s since %s." % (who, what, at)
    return "%s stopped %s: %s." % (who, at, event["reason"])


def notice(rows):
    last = "Follow ended."
    if any(not row["event"].get("lost") for row in rows):
        last += " Still need the next stop? Repeat --follow."
    return bridge.escape_tags("\n".join([NOTICE_MARK, *map(_line, rows), last]))


class Follows:
    def __init__(self, server, clock=time.time):
        self.server, self.clock = server, clock
        self.path = os.path.join(server.store.dir, "follows.json")
        self.lock, self.cache = threading.Lock(), None
        self.worker, self.next_poll, self.closed = None, 0, False
        self.retry_after = {}
        self.ids = ()       # open follows, for Settings and the graph
        self.pending = ()   # also includes expired follows whose final notice is still waiting
        if os.path.exists(self.path):
            with self._change() as doc:
                if doc["version"] == 1:   # one unsettled batch per follower in the original format
                    doc["version"] = 2
                    doc["sending"] = {b["id"]: b for b in doc["sending"].values()}
                    for bid, batch in doc["sending"].items():
                        for fid in batch["rows"].keys() & doc["open"].keys():
                            doc["open"][fid]["copies"] = [bid]

    def _read(self):
        try:
            fd = os.open(self.path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
        except FileNotFoundError:
            return {"version": 2, "open": {}, "reported": {}, "last": {}, "sending": {}}
        with os.fdopen(fd, "rb") as handle:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_FILE:
                raise OSError("invalid follows file")
            stamp = info.st_ino, info.st_mtime_ns, info.st_size
            cache = self.cache
            if cache and cache[0] == stamp:
                return cache[1]
            try:
                doc = json.load(handle)
                if doc.get("version") not in (1, 2) or not all(isinstance(doc[k], dict) for k in ("open", "reported", "last", "sending")):
                    raise ValueError()
                for fid, row in doc["open"].items():
                    if (not FOLLOW_ID.fullmatch(fid) or not all(bridge._valid_end(row[k]) for k in ("follower", "peer"))
                            or row["follower"]["host"] not in (t3code.HOST, MBA) or row["peer"]["host"] != t3code.HOST
                            or not t3code.is_session_id(row["peer"]["id"]) or type(row["since"]) is not int):
                        raise ValueError()
                    copies = row.get("copies", [])
                    if (not isinstance(copies, list) or len(copies) > 2 or len(copies) != len(set(copies))
                            or any(fid not in doc["sending"][bid]["rows"] for bid in copies)):
                        raise ValueError()
                if any(not bridge.is_message_id(batch["id"]) or not isinstance(batch["rows"], dict)
                       or (doc["version"] == 2 and key != batch["id"]) for key, batch in doc["sending"].items()):
                    raise ValueError()
            except (AttributeError, ValueError, KeyError, TypeError, RecursionError):
                raise OSError("unreadable follows") from None
        self.cache = stamp, doc
        return doc

    @contextmanager
    def _change(self):
        # Never hold this lock across a host call, including resolve and receipt.
        if os.path.islink(self.path):
            raise OSError("invalid follows path")
        with self.lock, locked_path(self.path):
            before = self._read()
            # Only open rows change in place. Past stops and submitted batches are immutable.
            doc = {**before, "open": deepcopy(before["open"]), "reported": before["reported"].copy(),
                   "sending": before["sending"].copy(), "last": before["last"].copy()}
            yield doc
            # A changed batch must not reset the copy count, or lose the original IDs and text for lookups.
            kept = {bid for row in doc["open"].values() for bid in row.get("copies", ())}
            doc["sending"] = {bid: b for bid, b in doc["sending"].items() if bid in kept}
            if doc != before:
                try:
                    replace_json(self.path, doc, MAX_FILE, prefix=".follows-", too_large="too many follows", indent=None)
                except ValueError:
                    raise OSError("could not save follows") from None
            self.pending = tuple(doc["open"])
            self.ids = tuple(fid for fid, row in doc["open"].items() if not self._expired(row))
            if self.server.t3 is not None:
                self.server.t3.on_shell = self._on_shell if self.pending and not self.closed else None

    def _expired(self, row):
        event = row.get("event", {})
        return event.get("expired") or self.clock() >= event.get("since", row["since"]) + DAY

    def _on_shell(self, threads, env):
        try:
            self.observe(threads, env)
        except OSError:
            pass   # a failed write must not break the map or an unrelated send; the next poll tries again

    def summary(self):
        if not self.ids:
            return []
        return [{"id": fid, **{k: row[k] for k in ("follower", "peer", "since")}}
                for fid, row in self._read()["open"].items() if not self._expired(row)]

    def remove(self, fid):
        with self._change() as doc:
            doc["open"].pop(fid, None)

    def _received(self, target, batch):
        if target["host"] == MBA:
            receipt = self.server.deliver_message("receipt", {"request_id": batch["id"], "app_epoch": batch["epoch"]})
            # A lookup error says nothing about the submit. Only a definite refusal frees a copy.
            status = bridge.outcome(receipt)[0]
            if status == "refused" and receipt.get("status") in ("refused", "blocked", "failed"):
                return "absent"
            return status if status in WOKEN else "checking"
        found = self.server.t3.notice_received(target, notice(batch["rows"].values()), batch["id"], batch["at"])
        return {True: "delivered", False: "absent", None: "checking"}[found]

    def follow(self, follower, peer, seen):
        if follower["id"] == peer["id"]:
            raise bridge.Refused("same_agent")
        if (peer["host"] != t3code.HOST or follower["host"] not in (t3code.HOST, MBA)
                or seen["state"] == "unknown" or seen.get("followable") is False):
            return bridge.receipt("unknown")
        pair, key = _key(follower, peer), _key(follower)
        # The notice itself may have woken the caller before its acknowledgement reached us.
        # Only a confirmed delivery ends the old follow. A repeat while still open changes nothing.
        if self.ids and follower.get("observation", UNKNOWN)["state"] == "working":
            doc = self._read()
            for row in doc["open"].values():
                if _key(row["follower"], row["peer"]) == pair:
                    for bid in reversed(row.get("copies", ())):
                        batch = doc["sending"][bid]
                        if self._received(follower, batch) in WOKEN:
                            self._settle(key, follower, batch, "delivered")
                            break
        with self._change() as doc:
            for row in doc["open"].values():
                if self._expired(row):
                    continue
                ends = _key(row["follower"], row["peer"])
                if ends == _key(peer, follower):
                    return bridge.receipt("mutual")
                if ends == pair:
                    return bridge.receipt("following", state=seen["state"], since=seen["since"])
            # An earlier notice may settle after a newer immediate answer, even at the same timestamp.
            doc["order"] = order = doc.get("order", 0) + 1
            earlier = doc["reported"].get(pair)
            if seen["reason"] or (seen["state"] == "stopped" and seen["key"][0]):
                if not _same_stop(earlier, seen):
                    doc["reported"][pair] = {**seen, "order": order}
                    return bridge.receipt("already_stopped", state=seen["state"], since=seen["since"], reason=seen["reason"])
                seen = {**seen, "since": earlier["since"]}   # the saved time includes the last busy read
            fid = "f" + uuid.uuid4().hex[:12]
            doc["open"][fid] = {"follower": bridge._end(follower), "peer": bridge._end(peer),
                                "since": int(self.clock()), "seen": seen, "order": order}
        return bridge.receipt("following", state=seen["state"], since=seen["since"])

    def observe(self, threads, env, *, poll=False):
        """Latch the first qualifying stop, even on an ordinary map refresh between scheduled polls."""
        if not self.pending or self.closed:
            return
        now = int(self.clock())
        with self._change() as doc:
            for fid, row in list(doc["open"].items()):
                follower, peer = row["follower"], row["peer"]
                if env and follower.get("env_id") == env:
                    ours = threads.get(t3code.strip_agent_prefix(follower["id"]))
                    if ours and not ours["archived"]:
                        row.pop("absent", None)
                    elif poll:
                        row["absent"] = row.get("absent", 0) + POLL
                        if row["absent"] >= LOST_AFTER:
                            del doc["open"][fid]
                            continue
                # Even a refused submit (copies=[]) starts the deadline. A held first attempt can wait.
                # Only the scheduled worker knows a submit is not currently reading the shell.
                if poll and "copies" in row and "event" in row:
                    event = row["event"]
                    stop = row["since"] + DAY if event.get("expired") else event["since"]
                    if now >= stop + DAY:
                        del doc["open"][fid]   # unconfirmed: never mark it as reported
                        continue
                if row.get("copies"):
                    continue
                if "event" in row and not row["event"].get("lost"):
                    continue
                facts = threads.get(t3code.strip_agent_prefix(peer["id"])) if peer["env_id"] == env else None
                if not facts or facts["archived"] or facts["observation"]["state"] == "unknown":
                    if poll:
                        row.setdefault("missing", now)
                        row["misses"] = min(LOST_READS, row.get("misses", 0) + 1)
                        if row["misses"] >= LOST_READS:
                            row["event"] = {"lost": True, "since": row["missing"]}
                    continue
                # If T3 Code came back before we could tell the follower, report what we see now.
                for key in ("missing", "misses", "event", "copies"):
                    row.pop(key, None)
                seen, old = facts["observation"], row["seen"]
                if seen["state"] in ("working", "waiting"):
                    if poll:   # not on every map refresh, each of which would write the file
                        row["busy_at"] = now
                elif old["state"] in ("working", "waiting"):
                    # Across a restart the last busy read may be registration itself.
                    seen = {**seen, "since": max(seen["since"], row.pop("busy_at", row["since"]))}
                if _same_stop(old, seen):
                    seen = {**seen, "since": old["since"]}
                row["seen"] = seen
                peer["name"] = bridge.clean_name(facts["title"])
                reported = doc["reported"].get(_key(follower, peer), {})
                if seen["reason"] and not _same_stop(reported, seen) and seen["since"] < row["since"] + DAY:
                    row["event"] = seen
                elif self._expired(row):
                    row["event"] = {**seen, "expired": True}

    def service(self, now):
        """Only an open follow can start a worker. No polling thread is left behind."""
        if now >= self.next_poll and not self.closed and not (self.worker and self.worker.is_alive()):
            self.next_poll = now + POLL
            self.worker = threading.Thread(target=self._run, daemon=True)
            self.worker.start()

    def _run(self):
        try:
            self.tick()
        except Exception as error:
            print("follow check failed: %s" % type(error).__name__, file=sys.stderr)

    def tick(self):
        if not self.pending or self.closed or not self.server.t3_source_enabled():
            return
        threads, env = self.server.t3.follow_view()
        self.observe(threads, env, poll=True)
        doc = self._read()
        followers = {_key(r["follower"]): r["follower"] for r in doc["open"].values()}
        due = {_key(r["follower"]) for r in doc["open"].values() if "event" in r}
        for key, target in followers.items():
            if self.closed or not self.pending:
                return
            if self.clock() < self.retry_after.get(key, 0):
                continue
            self.retry_after.pop(key, None)
            ready = key in due
            if target["host"] == t3code.HOST:
                facts = threads.get(t3code.strip_agent_prefix(target["id"])) if env == target["env_id"] else None
                if not ready or not facts or facts["archived"]:
                    continue
                ready = not facts["notice_held"] and facts["observation"]["state"] == "stopped"
                target = {**target, "ws": t3code.WINDOW_PREFIX + facts["project"]}
            else:
                if not self.server.source_enabled(repoprompt.MINIBRAIN_AGENT):
                    continue
                live = self.server.minibrain_follow_state(target["id"])
                if live in (None, "unknown"):
                    self.retry_after[key] = self.clock() + RETRY
                    continue   # even a live state check may need to look for the app's process
                if live in ("cancelled", "waitingForApproval", "waitingForQuestion"):
                    continue   # do not start a CLI while the user needs to act
                if live == "missing":
                    ready = False   # resolve only to confirm whether this session really closed
                elif not ready:
                    if any(r.get("absent") and _key(r["follower"]) == key for r in doc["open"].values()):
                        self._desktop_lookup(key, False)
                    continue
            if self.server.host_can_send(target["host"]):
                self._deliver(key, target, ready)

    def _desktop_lookup(self, key, missing):
        # One closed_or_missing during app startup does not mean the follower is gone.
        with self._change() as doc:
            for fid, row in list(doc["open"].items()):
                if _key(row["follower"]) != key:
                    continue
                if not missing:
                    row.pop("absent", None)
                else:
                    row["absent"] = row.get("absent", 0) + RETRY
                    if row["absent"] >= LOST_AFTER:
                        del doc["open"][fid]

    def _claim(self, key, address, candidates, replay):
        """Reserve a possible copy on every stop before sending. A same-id replay consumes no new slot."""
        with self._change() as doc:
            now = self.clock()
            if self.closed:
                return None
            if replay:
                bid = replay["id"]
                if doc["sending"].get(bid) != replay or replay["rows"].keys() - doc["open"].keys():
                    return None   # settled or shortened while resolving
                doc["sending"][bid] = {**replay, "replayed_at": now, "check_after": now + RETRY}
                return doc["sending"][bid]
            if now < doc["last"].get(key, -GAP) + GAP:
                return None
            rows = {}
            for fid, copies in candidates.items():
                row = doc["open"].get(fid)
                if (not row or "event" not in row or row.get("copies", []) != copies or len(copies) >= 2
                        or (copies and now < _last_attempt(doc["sending"][copies[0]]) + RECEIPT_TTL)):
                    continue
                rows[fid] = {"peer": row["peer"], "event": row["event"]}
                if len(notice(rows.values()).encode("utf-8")) > bridge.MAX_FRAMED:
                    del rows[fid]
                    break
            if not rows:
                return None
            bid = str(uuid.uuid4())
            batch = {"id": bid, "at": now, "epoch": address["app_epoch"], "rows": rows}
            for fid in rows:
                copies = doc["open"][fid].setdefault("copies", [])
                if copies:
                    batch["check_after"] = now + RETRY   # after copy two only look for evidence
                copies.append(bid)
            doc["sending"][bid] = batch
            return batch

    def _settle(self, key, target, batch, status):
        with self._change() as doc:
            bid = batch["id"]
            if bid not in doc["sending"]:
                return   # settled by a simultaneous follow, or removed in Settings
            if status == "checking":
                doc["sending"][bid] = {**batch, "check_after": self.clock() + RETRY}
                return
            if status in WOKEN:
                doc["last"][key] = self.clock()   # an idempotent replay can be the first actual wake
            for fid in batch["rows"].keys() & doc["open"].keys():
                row = doc["open"][fid]
                if status in ("refused", "absent"):
                    row["copies"].remove(bid)
                elif status in WOKEN:
                    del doc["open"][fid]
                    event, pair, order = row["event"], _key(target, row["peer"]), row.get("order", 0)
                    if not (event.get("lost") or event.get("expired")) and order > doc["reported"].get(pair, {}).get("order", -1):
                        doc["reported"][pair] = {**event, "order": order}

    def _deliver(self, key, target, ready):
        server, desktop, now = self.server, target["host"] == MBA, self.clock()
        doc = self._read()
        due = {fid: r.get("copies", []) for fid, r in doc["open"].items() if "event" in r and _key(r["follower"]) == key}
        attempts = {bid: doc["sending"][bid] for copies in due.values() for bid in copies}
        last = max([doc["last"].get(key, -GAP), *map(_last_attempt, attempts.values())])
        replay, checked = None, set()
        for bid, prior in attempts.items():
            if now < prior.get("check_after", 0) or not prior["rows"].keys() & self.pending:
                continue
            # One idempotent replay of the first T3 request, only with its original membership and sign-in.
            if (ready and not desktop and "check_after" not in prior and not prior["rows"].keys() - due.keys()
                    and all(due[fid] == [bid] for fid in prior["rows"])):
                replay = prior
                continue
            status = self._received(target, prior)
            self._settle(key, target, prior, status)
            if status == "checking":
                checked.add(bid)
        if not desktop and not ready:
            return
        candidates = {fid: ids for fid, ids in due.items() if not ids or (
            len(ids) == 1 and ids[0] in checked and now - _last_attempt(attempts[ids[0]]) >= RECEIPT_TTL)}
        if ready and not replay and (not candidates or now - last < GAP):
            return   # receipt checks do not require a resolve, even when the follower is throttled
        address, code = server.bridge_address(target, notice=True)
        if desktop:
            self._desktop_lookup(key, code == "closed_or_missing")
        if code or not ready:
            self.retry_after[key] = now + RETRY
            return
        if replay and replay["epoch"] != address["app_epoch"]:
            return self._settle(key, target, replay, self._received(target, replay))
        if not server.t3_source_enabled() or not server.host_can_send(target["host"]):
            return
        batch = self._claim(key, address, candidates, replay)
        if not batch or self.closed:
            return
        payload = {"request_id": batch["id"], "target": address, "text": notice(batch["rows"].values())}
        if desktop:
            payload["when"] = "after_turn"
        result = server.deliver_message("submit", payload)
        status = bridge.outcome(result)[0]
        if replay and status not in WOKEN:
            # A refusal after an uncertain first attempt is itself reported as uncertain.
            status = self._received(target, batch)
        if status in ("refused", "absent") or (desktop and status not in WOKEN):
            self.retry_after[key] = self.clock() + RETRY
        if status in WOKEN or status in ("refused", "absent", "checking"):
            self._settle(key, target, batch, status)
