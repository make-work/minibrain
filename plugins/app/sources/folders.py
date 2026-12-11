"""Watched folders source: finds the minibrain brains under folders the user chose.

The list of watched folders lives in folders.json in the app's state folder. Each folder
is searched a fixed number of levels deep for brains (the rule in sources/__init__.py).
A brain becomes one window with one card per agent name: the distinct `lane` values in
its collection records, plus a card named after the brain for records without a lane.
Its `collection.<name>/` folders, at the brain root and one level down, are offered to
the app without registration.

Read-only on every brain. Only directories are listed, and a listing is reused while its
directory's modification time is unchanged, so a refresh costs one stat per known folder.
Symlinks are never followed. Nothing here calls the network; the folder chooser and
Reveal run a system command only on the user's click.
"""
import hashlib
import json
import os
import re
import stat
import subprocess
import sys
import tempfile
import threading
import time
from collections import namedtuple

import tasks

from . import CONTROL_FILES, VERSION_MARKER, brain_version

FILE_NAME = "folders.json"
MAX_FILE_BYTES = 256 * 1024
MAX_FOLDERS = 50
MAX_DEPTH = 4          # levels below a watched folder searched for brains
MAX_DIRS = 20000       # folders listed under one watched folder before the search stops
MAX_BRAINS = 200
MAX_COLLECTIONS = 24   # per brain
MAX_LANES = 24         # cards per brain, besides its own
LIST_TTL = 30.0        # safety net: a listing is redone at least this often
SETTLE = 2.0           # a folder changed this recently is listed again: a coarse clock can hide a second change
SKIP_NAMES = frozenset({"node_modules"})
COLLECTION_PREFIX = "collection."
OSASCRIPT = "/usr/bin/osascript"
OPEN = "/usr/bin/open"

Brain = namedtuple("Brain", "path name version collections lanes own changed")
Scan = namedtuple("Scan", "brains folders notes")   # folders: ((path, note or None, (brain path, ...)), ...)


# ---------------------------------------------------------------- the list file

def check_folder(raw):
    """The real path of a folder that may be watched. ValueError says why not, without the path."""
    if not isinstance(raw, str) or not raw.strip() or "\0" in raw or len(raw) > 1024:
        raise ValueError("enter a folder path")
    path = os.path.expanduser(raw.strip())
    if not os.path.isabs(path):
        raise ValueError("the path must be absolute")
    path = os.path.normpath(path)
    try:
        info = os.lstat(path)
    except OSError:
        raise ValueError("folder not found") from None
    if stat.S_ISLNK(info.st_mode):
        raise ValueError("the folder is a symbolic link")
    if not stat.S_ISDIR(info.st_mode):
        raise ValueError("not a folder")
    real = os.path.realpath(path)
    home = os.path.realpath(os.path.expanduser("~"))
    # The home folder and everything above it would put the whole account under the search.
    if real == home or home.startswith(real.rstrip(os.sep) + os.sep):
        raise ValueError("choose a folder inside your home folder, not the home folder itself or one above it")
    if os.path.dirname(real) == real or os.path.ismount(real):
        raise ValueError("a disk's top folder cannot be watched")
    return real


def read_folders(path):
    """(watched folder paths, warnings). A missing file is an empty list."""
    try:
        with open(path, "rb") as handle:
            raw = handle.read(MAX_FILE_BYTES + 1)
    except FileNotFoundError:
        return [], []
    except OSError:
        return [], ["Watched folders list is unreadable."]
    try:
        doc = json.loads(raw.decode("utf-8")) if len(raw) <= MAX_FILE_BYTES else None
    except (ValueError, RecursionError):
        doc = None
    if (not isinstance(doc, dict) or doc.get("version") != 1 or isinstance(doc.get("version"), bool)
            or not isinstance(doc.get("folders"), list)):
        return [], ["Watched folders list is unreadable."]
    folders = [item for item in doc["folders"] if isinstance(item, str) and os.path.isabs(item)]
    return list(dict.fromkeys(folders))[:MAX_FOLDERS], []


def _write_folders(path, folders):
    parent = os.path.dirname(path)
    os.makedirs(parent, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".folders-", dir=parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump({"version": 1, "folders": folders}, handle, ensure_ascii=False, indent=1)
            handle.write("\n")
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


_file_lock = threading.Lock()


def _editable(path):
    folders, warnings = read_folders(path)
    if warnings:   # never replace a list this code cannot read
        raise ValueError("the watched folders list is unreadable; repair or delete folders.json")
    return folders


def add_folder(path, raw):
    """Watch a folder: (its real path, whether the list changed). ValueError when it may not be watched."""
    real = check_folder(raw)
    with _file_lock:
        folders = _editable(path)
        if real in folders:
            return real, False
        if len(folders) >= MAX_FOLDERS:
            raise ValueError("too many watched folders")
        _write_folders(path, folders + [real])
    return real, True


def remove_folder(path, raw):
    """Stop watching a folder, named as listed or as it resolves now. True when the list changed."""
    if not isinstance(raw, str) or not raw.strip() or "\0" in raw:
        raise ValueError("enter a folder path")
    given = os.path.expanduser(raw.strip())
    names = {given, os.path.normpath(given), os.path.realpath(given)}
    with _file_lock:
        folders = _editable(path)
        kept = [folder for folder in folders if folder not in names]
        if len(kept) == len(folders):
            return False
        _write_folders(path, kept)
    return True


# ---------------------------------------------------------------- discovery

Listing = namedtuple("Listing", "dirs marks worktree")   # child folder names, control file names, linked Git worktree

_scan_lock = threading.Lock()   # guards the two caches; one search at a time
_listings = {}   # folder -> ((ino, mtime_ns), mono, wall, settled, Listing)
_records = {}    # collection folder -> (signature of its files, lane names, any record without a lane)
_MARKS = frozenset(name.lower() for name in (*CONTROL_FILES, VERSION_MARKER))


def forget():
    """Drop every cached listing, for an explicit rescan."""
    with _scan_lock:
        _listings.clear()
        _records.clear()


def _linked_worktree(git_file):
    """Whether a `.git` file points into another checkout's worktrees (a submodule's does not)."""
    try:
        fd = os.open(git_file, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
        with os.fdopen(fd, "rb") as handle:
            text = handle.read(4096).decode("utf-8", "replace")
    except OSError:
        return False
    return text.startswith("gitdir:") and "/worktrees/" in text.replace("\\", "/")


def _listing(path, visited):
    """One folder's child folders and control files, read again only when the folder changed."""
    visited.add(path)
    try:
        info = os.lstat(path)
    except OSError:
        return None
    if not stat.S_ISDIR(info.st_mode):
        return None
    sig = (info.st_ino, info.st_mtime_ns)
    hit = _listings.get(path)
    if (hit and hit[0] == sig and hit[3]
            and max(time.monotonic() - hit[1], abs(time.time() - hit[2])) < LIST_TTL):
        return hit[4]
    mono, wall = time.monotonic(), time.time()
    dirs, marks, worktree = [], [], False
    try:
        with os.scandir(path) as children:
            for child in children:
                try:
                    if child.is_symlink():
                        continue
                    if child.is_dir(follow_symlinks=False):
                        dirs.append(child.name)
                    elif child.is_file(follow_symlinks=False):
                        if child.name.lower() in _MARKS:
                            marks.append(child.name)
                        elif child.name == ".git":
                            worktree = _linked_worktree(child.path)
                except OSError:
                    continue
    except OSError:
        return None
    listing = Listing(tuple(sorted(dirs)), tuple(sorted(marks)), worktree)
    _listings[path] = (sig, mono, wall, wall - info.st_mtime >= SETTLE, listing)
    return listing


def _searchable(name):
    return not name.startswith(".") and name not in SKIP_NAMES


def _find(root, visited):
    """((brain path, version), ...) under one watched folder, and whether the search was cut short.
    The watched folder itself is checked first, so it may be a brain."""
    found, stack, listed = [], [(root, 0)], 0
    while stack:
        path, depth = stack.pop()
        if listed >= MAX_DIRS:
            return sorted(found), True
        listing = _listing(path, visited)
        listed += 1
        if listing is None or listing.worktree:
            continue
        marks = {name.lower() for name in listing.marks}
        if VERSION_MARKER in marks or all(name.lower() in marks for name in CONTROL_FILES):
            is_brain, version = brain_version(path)
            if is_brain:   # a brain is searched no further
                found.append((path, version))
                continue
        if depth < MAX_DEPTH:
            stack.extend((os.path.join(path, name), depth + 1) for name in listing.dirs if _searchable(name))
    return sorted(found), False


def _mtime(path):
    try:
        return os.lstat(path).st_mtime
    except OSError:
        return 0.0


def _lane_name(value):
    value = (value or "").strip()
    return value if 0 < len(value) <= 80 and value.isprintable() else ""


def _collection_facts(path):
    """(lane names, any record without a usable lane, newest change) for one collection folder."""
    sigs = tasks._collection_sigs(path)
    stamps = [sig[1] for sig in (sigs[1], *(file_sig for _, file_sig in sigs[4])) if sig]
    newest = max(stamps) / 1e9 if stamps else 0.0
    hit = _records.get(path)
    if hit and hit[0] == sigs:
        return hit[1], hit[2], newest
    lanes, unnamed = set(), False
    try:
        items = tasks._load_all(path, warn_external=False)[0]
    except Exception:   # an unreadable collection still shows; its records route to the brain's card
        items, unnamed = {}, True
    for item in items.values():
        lane = _lane_name(item["lane"])
        if lane:
            lanes.add(lane)
        else:
            unnamed = True
    _records[path] = (sigs, tuple(sorted(lanes)), unnamed)
    return _records[path][1], unnamed, newest


def _brain(path, version, visited):
    root = _listing(path, visited)
    if root is None:
        return None
    name = os.path.basename(path)[:80]
    collections, changed = [], [_mtime(path)]
    holders = [child for child in root.dirs if _searchable(child) and not child.startswith(COLLECTION_PREFIX)]
    for holder in (path, *(os.path.join(path, child) for child in holders)):
        listing = root if holder == path else _listing(holder, visited)
        if listing is None:
            continue
        changed.extend(_mtime(os.path.join(holder, mark)) for mark in listing.marks)
        for child in listing.dirs:
            if child.startswith(COLLECTION_PREFIX) and len(child) > len(COLLECTION_PREFIX):
                collections.append((child[len(COLLECTION_PREFIX):], os.path.join(holder, child)))
    collections = tuple(collections[:MAX_COLLECTIONS])
    seen, own = {}, not collections
    for _, folder in collections:
        lanes, unnamed, newest = _collection_facts(folder)
        own = own or unnamed
        changed.append(newest)
        for lane in lanes:   # one card per name, however it is capitalised
            if lane.lower() != name.lower():
                seen.setdefault(lane.lower(), lane)
            else:
                own = True
    lanes = tuple(seen[key] for key in sorted(seen))
    if len(lanes) > MAX_LANES:
        lanes, own = lanes[:MAX_LANES], True
    return Brain(path, name, version, collections, lanes, own or not lanes, int(max(changed)))


def scan(folders):
    """Search the watched folders. Returns Scan(brains, folders, notes); notes name folders, never paths."""
    brains, listed, notes, visited = {}, [], [], set()
    with _scan_lock:
        for folder in folders:
            label = os.path.basename(folder.rstrip(os.sep)) or "folder"
            try:
                root = check_folder(folder)
            except ValueError as error:
                note = "Watched folder '%s' was skipped: %s." % (label, error)
                listed.append((folder, note, ()))
                notes.append(note)
                continue
            found, cut = _find(root, visited)
            note = "Watched folder '%s' is too large to search fully." % label if cut else None
            if note:
                notes.append(note)
            inside = []
            for path, version in found:
                if path not in brains and len(brains) < MAX_BRAINS:
                    brain = _brain(path, version, visited)
                    if brain is None:
                        continue
                    brains[path] = brain
                if path in brains:
                    inside.append(path)
            listed.append((folder, note, tuple(inside)))
        for cache, keep in ((_listings, visited),
                            (_records, {folder for brain in brains.values() for _, folder in brain.collections})):
            for key in [key for key in cache if key not in keep]:
                del cache[key]
    return Scan(tuple(brains[path] for path in sorted(brains)), tuple(listed), notes)


# ---------------------------------------------------------------- cards and collections

def _id(*parts):
    """A stable id from the real path, so layouts and saves survive restarts."""
    digest = hashlib.sha256("\0".join(parts).encode("utf-8", "surrogatepass")).hexdigest()
    return "B-" + digest[:24].upper()


def window_id(brain):
    return _id(brain.path)


def cards(brain):
    """(window, agents) for one brain, in the shape the page draws for any source.
    A card has no session behind it: the session fields are present and empty."""
    wid = window_id(brain)
    window = {"id": wid, "name": brain.name, "count": 1, "tab": None, "session": None, "brain": True,
              "minibrain": [{"name": brain.name, "version": brain.version}]}
    names = ([(brain.name, "brain", _id(brain.path, ""))] if brain.own else []) + [
        (lane, "lane", _id(brain.path, lane.lower())) for lane in brain.lanes]
    agents = [{"id": aid, "ws": wid, "tab": None, "name": name, "cli": "minibrain", "model": role,
               "effort": None, "used": None, "window": None, "state": "none", "stale": False,
               "state_at": None, "last": brain.changed or None, "lane_of": None, "wake": None,
               "out_hidden": 0, "in_hidden": 0, "linked": False, "pinned": False, "brain": True}
              for name, role, aid in names]
    return window, agents


def _slug(text, lower=False):
    text = re.sub(r"[^A-Za-z0-9._-]+", "-", text.lower() if lower else text).strip("-._")
    return text[:28].rstrip("-._")


def entries(found, taken_ids=(), taken_paths=()):
    """Registry-style entries for the collections of discovered brains.

    `found` is [(brain, has its own cards), ...]. A brain with its own cards routes each record
    to the card named by its `lane`, or to the brain's card (`scope` keeps the match inside the
    brain). A brain another source shows routes like a registered collection. Ids are
    <brain>-<collection>; a clash, with the registry or another brain, adds a path digest.
    Folders in `taken_paths` are registered already and are left to the registry."""
    out, used, registered = [], set(taken_ids), set(taken_paths)
    for brain, own_cards in found:
        for cname, folder in brain.collections:
            if tasks._canonical_path(folder) in registered:
                continue
            cid = "%s-%s" % (_slug(brain.name, lower=True) or "brain", _slug(cname) or "collection")
            if cid in used or not tasks.SLUG.match(cid):
                cid = "%s-%s" % (cid[:56], hashlib.sha256(folder.encode("utf-8", "surrogatepass")).hexdigest()[:6])
            used.add(cid)
            is_ack = COLLECTION_PREFIX + cname == tasks.ACK_COLLECTION_FOLDER
            entry = {"id": cid, "collection": folder, "lane": "", "lane_link": "",
                     "title": ("%s %s" % (brain.name, "FYIs" if is_ack else cname))[:80]}
            if own_cards:
                entry.update(lane=brain.name if brain.own else "", scope=window_id(brain))
            out.append(entry)
    return out


# ---------------------------------------------------------------- system helpers (macOS)

_chooser = threading.Lock()


def can_choose():
    return sys.platform == "darwin" and os.access(OSASCRIPT, os.X_OK)


def can_reveal():
    return sys.platform == "darwin" and os.access(OPEN, os.X_OK)


def choose_folder(timeout=300):
    """The folder picked in the system's chooser, or None when the user cancels."""
    if not can_choose():
        raise ValueError("the folder chooser is not available here; paste a path instead")
    if not _chooser.acquire(blocking=False):
        raise ValueError("the folder chooser is already open")
    try:
        result = subprocess.run(
            [OSASCRIPT, "-e", "activate",
             "-e", 'POSIX path of (choose folder with prompt "Choose a folder to watch for minibrain brains")'],
            capture_output=True, text=True, timeout=timeout, check=False)
    except subprocess.TimeoutExpired:
        return None
    except (OSError, subprocess.SubprocessError):
        raise ValueError("the folder chooser could not open; paste a path instead") from None
    finally:
        _chooser.release()
    picked = result.stdout.strip() if result.returncode == 0 else ""
    return picked or None


def reveal(path):
    """Show a brain's folder in the system's file browser."""
    if not can_reveal():
        raise ValueError("Reveal is not available here; copy the path instead")
    try:
        result = subprocess.run([OPEN, "-R", path], capture_output=True, timeout=15, check=False)
    except (OSError, subprocess.SubprocessError):
        raise ValueError("the folder could not be shown") from None
    if result.returncode != 0:
        raise ValueError("the folder could not be shown")
