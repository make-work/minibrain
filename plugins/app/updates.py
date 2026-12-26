"""Opt-in release checks for the server and offline, once-only notices for a brain."""
import hashlib
import http.client
import json
import os
import re
import threading
import time

from sources import VERSION_MARKER, parse_version, read_version_file, valid_version
from sources.state_io import locked_path, replace_json


LIMIT = 16 * 1024
DAY = 24 * 60 * 60
VERSION = re.compile(r"[0-9]{1,9}\.[0-9]{1,9}\.[0-9]{1,9}")


def _unique(pairs):
    fields = dict(pairs)
    if len(fields) != len(pairs):
        raise ValueError("duplicate field")
    return fields


def _document(raw):
    if len(raw) > LIMIT:
        raise ValueError("size")
    doc = json.loads(raw.decode("utf-8"), object_pairs_hook=_unique)
    if not isinstance(doc, dict) or type(doc.get("schema")) is not int or doc["schema"] != 1:
        raise ValueError("schema")
    return doc


def _version(value):
    if not isinstance(value, str) or not VERSION.fullmatch(value):
        raise ValueError("version")
    return value


def read_release(raw):
    doc = _document(raw)
    if set(doc) != {"schema", "starter", "app"}:
        raise ValueError("release")
    versions = {}
    for key in ("starter", "app"):
        item = doc[key]
        if not isinstance(item, dict) or set(item) != {"version", "summary"}:
            raise ValueError("item")
        summary = item["summary"]
        if not isinstance(summary, str) or not summary.strip() or len(summary) > 200 or not summary.isprintable():
            raise ValueError("summary")
        versions[key] = _version(item["version"])
    return versions  # no external prose in the cache, page or command output


def fetch():
    # A fixed request with default certificate verification, no proxies, cookies or redirect handling.
    conn = http.client.HTTPSConnection("raw.githubusercontent.com", timeout=5)
    try:
        conn.request("GET", "/make-work/minibrain/main/RELEASE.json", headers={"User-Agent": "minibrain-check-update"})
        with conn.getresponse() as response:
            if response.status != 200 or (response.length is not None and response.length > LIMIT):
                raise ValueError("response")
            return read_release(response.read(LIMIT + 1))
    finally:
        conn.close()


def _path(state_dir):
    return os.path.join(os.path.realpath(os.path.expanduser(state_dir)), "updates.json")


def _load(path):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as handle:
            doc = _document(handle.read(LIMIT + 1))
        if type(doc.get("enabled")) is not bool or not all(
                type(doc.get(key)) is int and 0 <= doc[key] < 10**11 for key in ("attempt", "checked")):
            raise ValueError("state")
        if doc["checked"]:
            return dict(schema=1, enabled=doc["enabled"], attempt=doc["attempt"], checked=doc["checked"],
                        app=_version(doc.get("app")), starter=_version(doc.get("starter")))
        return dict(schema=1, enabled=doc["enabled"], attempt=doc["attempt"], checked=0)
    except (FileNotFoundError, ValueError, RecursionError):
        return dict(schema=1, enabled=False, attempt=0, checked=0)


def _save(path, doc):
    replace_json(path, doc, LIMIT, prefix=".updates-", too_large="updates")


class Checker:
    """The page alone sets consent. Reserve before I/O so failed tries and restarts count too."""
    def __init__(self, state_dir, demo=False):
        self.path = _path(state_dir)
        self.demo = dict(enabled=True, attempt=0, checked=int(time.time()),
                         app="0.10.7", starter="0.10.6") if demo else None
        self.busy = False
        self.next_tick = 0

    def status(self):
        try:
            doc = self.demo or _load(self.path)
        except OSError:
            return {"enabled": False}
        return dict(enabled=doc["enabled"], busy=self.busy, checked=doc["checked"], offline=doc["attempt"] > doc["checked"],
                    attempted=doc["attempt"], app=doc.get("app"), starter=doc.get("starter"))

    def enable(self, on):
        if self.demo is not None:
            self.demo["enabled"] = on
            return
        with locked_path(self.path) as path:
            _save(path, dict(_load(path), enabled=on))

    def tick(self):
        if self.demo is not None or self.busy or time.monotonic() < self.next_tick:
            return
        self.next_tick = time.monotonic() + 60
        status = self.status()
        if status["enabled"] and status["attempted"] + DAY <= time.time():
            threading.Thread(target=self._automatic, daemon=True).start()

    def _automatic(self):
        try:
            self.check()
        except OSError:
            pass  # no request if the reservation could not be saved

    def check(self, *, manual=False):
        if self.demo is not None:
            now = int(time.time())
            if manual and now >= self.demo["attempt"] + 60:
                self.demo.update(attempt=now, checked=now)
            return
        with locked_path(self.path) as path:
            doc = _load(path)
            now = int(time.time())
            if self.busy or (not manual and not doc["enabled"]) or now < doc["attempt"] + (60 if manual else DAY):
                return
            _save(path, dict(doc, attempt=now))
            self.busy = True
        try:
            try:
                versions = fetch()
            except (OSError, http.client.HTTPException, ValueError, RecursionError):
                return
            with locked_path(self.path) as path:
                doc = _load(path)
                if doc["attempt"] == now:
                    _save(path, dict(doc, checked=now, **versions))
        finally:
            self.busy = False


def comparison(version, target):
    if not version:
        return "unknown"
    if not target:
        return "known"
    return "outdated" if parse_version(version) < parse_version(target) else "current"


def overview(status, app, target, windows, roots, discovered):
    # A brain can occur in several windows. Count its real root once, without publishing paths.
    visible = {w["id"] for w in windows}
    brains = [dict(name=os.path.basename(path)[:80], version=read_version_file(os.path.join(path, VERSION_MARKER)))
              for path, ids in roots.items() if visible.intersection(ids)]
    brains.extend(dict(name=b.name, version=b.version) for b, own in discovered if own)
    if not brains:  # demo and plain collectors without a root index
        brains = [dict(b) for w in windows for b in w.get("minibrain", ())]
    for brain in brains:
        brain["status"] = comparison(brain["version"], target)
    return dict(status, brains=brains, appStatus=comparison(app, status.get("app")))


def _identity(path):
    return hashlib.sha256(os.fsencode(os.path.realpath(os.path.expanduser(path)))).hexdigest()


def claim(state_dir, state, brain, installed):
    """Return the cached version to just one caller. Never take a filesystem path from an agent."""
    if (state != _identity(state_dir) or not isinstance(brain, str) or not re.fullmatch("[0-9a-f]{64}", brain)
            or not valid_version(installed)):
        return None
    path = _path(state_dir)
    latest = _load(path).get("starter")
    if comparison(installed, latest) != "outdated":
        return None
    directory = os.path.join(os.path.dirname(path), "update-notices")
    os.makedirs(directory, mode=0o700, exist_ok=True)
    if os.path.islink(directory):
        return None
    try:
        with open(os.path.join(directory, brain + "-" + latest), "xb"):
            return latest
    except FileExistsError:
        return None


def _ask_app(port, data):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=2)
    try:
        conn.request("POST", "/api/bridge/offer-update", json.dumps(data), {"Content-Type": "application/json"})
        with conn.getresponse() as response:
            if response.status == 200:
                answer = json.loads(response.read(512))
                if isinstance(answer, dict) and answer.get("starter"):
                    return _version(answer["starter"])
    finally:
        conn.close()


def offer(state_dir, brain, port):
    try:
        installed = read_version_file(os.path.join(brain, VERSION_MARKER))
        if installed is None:
            return
        data = dict(state=_identity(state_dir), brain=_identity(brain), installed=installed)
        try:
            latest = claim(state_dir, **data)
        except OSError:
            latest = _ask_app(port, data)
        if comparison(installed, latest) == "outdated":
            print("notice: minibrain %s is available; this brain has %s. Ask the user before upgrading: "
                  "https://github.com/make-work/minibrain/blob/main/SETUP.md#upgrading" % (latest, installed))
    except (OSError, ValueError, OverflowError, RecursionError, http.client.HTTPException):
        pass  # this optional notice never changes a collection check's outcome
