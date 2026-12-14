"""Watched folders source: finds the minibrain brains under folders the user chose.

The list of watched folders lives in folders.json in the app's state folder. Each folder
is searched a fixed number of levels deep for brains (the rule in sources/__init__.py).
A brain becomes one window with one card per agent name: the distinct `lane` values in
its collection records, plus a card named after the brain for records without a lane.
Its task and FYI collections, at the brain root and one level down, are offered without
registration. Other collections are included only when registered.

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
import threading
from collections import namedtuple

import tasks

from . import CONTROL_FILES, VERSION_MARKER, brain_version
from .state_io import locked_path, replace_json

FILE_NAME = "folders.json"
MAX_FILE_BYTES = 256 * 1024
MAX_FOLDERS = 50
MAX_DEPTH = 4          # levels below a watched folder searched for brains
MAX_DIRS = 20000       # directory visits across all watched roots and collection holders per scan
MAX_BRAINS = 200
SCAN_LIMIT_WARNING = "Watched-folder discovery reached a scan limit; some brains or collections may have been omitted."
MAX_COLLECTIONS = 24   # per brain
MAX_LANES = 24         # cards per brain, besides its own
SKIP_NAMES = frozenset({"node_modules"})
COLLECTION_PREFIX = "collection."
AUTO_COLLECTIONS = frozenset({tasks.TASK_COLLECTION_FOLDER, tasks.ACK_COLLECTION_FOLDER})
OSASCRIPT = "/usr/bin/osascript"
OPEN = "/usr/bin/open"

Brain = namedtuple("Brain", "path name version collections lanes own changed notes")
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
        raise ValueError("choose a folder other than the home folder itself or one above it")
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
    if (not isinstance(doc, dict) or doc.get("version") != 1 or type(doc.get("version")) is not int
            or not isinstance(doc.get("folders"), list)
            or len(doc["folders"]) > MAX_FOLDERS
            or any(not isinstance(item, str) or not os.path.isabs(item) or "\0" in item
                   for item in doc["folders"])):
        return [], ["Watched folders list is unreadable."]
    return list(dict.fromkeys(doc["folders"])), []


def _write_folders(path, folders):
    replace_json(path, {"version": 1, "folders": folders}, MAX_FILE_BYTES,
                 prefix=".folders-", too_large="the watched folders list would be too large")


def _editable(path):
    folders, warnings = read_folders(path)
    if warnings:   # never replace a list this code cannot read
        raise ValueError("the watched folders list is unreadable; repair or delete folders.json")
    return folders


def add_folder(path, raw):
    """Watch a folder: (its real path, whether the list changed). ValueError when it may not be watched."""
    real = check_folder(raw)
    with locked_path(path) as path:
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
    with locked_path(path) as path:
        folders = _editable(path)
        kept = [folder for folder in folders if folder not in names]
        if len(kept) == len(folders):
            return False
        _write_folders(path, kept)
    return True


# ---------------------------------------------------------------- discovery

Listing = namedtuple("Listing", "dirs marks worktree links")   # names only; links are never followed

_scan_lock = threading.Lock()   # guards the two caches; one search at a time
_listings = {}   # folder -> ((device, ino, mtime_ns, ctime_ns), Listing)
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


class _Budget:
    """One work budget for discovery and collection holders, including cached visits."""

    def __init__(self, registered_paths=()):
        self.registered_paths = frozenset(registered_paths)
        self.remaining = MAX_DIRS
        self.visited = set()
        self.limited = False

    def listing(self, path):
        if self.remaining <= 0:
            self.limited = True
            return None
        self.remaining -= 1
        self.visited.add(path)
        return _listing(path)


def _listing(path):
    """One folder's child folders and control files, read again only when the folder changed."""
    try:
        info = os.lstat(path)
    except OSError:
        return None
    if not stat.S_ISDIR(info.st_mode):
        return None
    sig = (info.st_dev, info.st_ino, info.st_mtime_ns, info.st_ctime_ns)
    hit = _listings.get(path)
    if hit and hit[0] == sig:
        return hit[1]
    dirs, marks, links, worktree, complete = [], [], [], False, True
    try:
        with os.scandir(path) as children:
            for child in children:
                try:
                    if child.is_symlink():
                        links.append(child.name)
                        continue
                    if child.is_dir(follow_symlinks=False):
                        dirs.append(child.name)
                    elif child.is_file(follow_symlinks=False):
                        if child.name.lower() in _MARKS:
                            marks.append(child.name)
                        elif child.name == ".git":
                            worktree = _linked_worktree(child.path)
                except OSError:
                    complete = False
    except OSError:
        return None
    listing = Listing(tuple(sorted(dirs)), tuple(sorted(marks)), worktree, tuple(sorted(links)))
    if complete:
        _listings[path] = (sig, listing)
    else:
        _listings.pop(path, None)
    return listing


def _searchable(name):
    return not name.startswith(".") and name not in SKIP_NAMES


def _brain_marker(path, listing):
    marks = {name.lower() for name in listing.marks}
    if VERSION_MARKER in marks or all(name.lower() in marks for name in CONTROL_FILES):
        return brain_version(path)
    return False, None


def _find(root, budget, brains, notes):
    """Discover brains first, so their holder walks share the same budget."""
    inside, stack = [], [(root, 0)]
    while stack:
        if budget.remaining <= 0 or len(brains) >= MAX_BRAINS:
            budget.limited = True
            return sorted(inside), True
        path, depth = stack.pop()
        if path in brains:
            budget.remaining -= 1  # overlapping roots still consume traversal work
            inside.append(path)
            continue
        listing = budget.listing(path)
        if listing is None or listing.worktree:
            continue
        is_brain, version = _brain_marker(path, listing)
        if is_brain:   # a brain is searched no further
            brain = _brain(path, version, budget, listing)
            brains[path] = brain
            inside.append(path)
            notes.extend(brain.notes)
            continue
        if depth < MAX_DEPTH:
            stack.extend((os.path.join(path, name), depth + 1) for name in reversed(listing.dirs) if _searchable(name))
    return sorted(inside), False


def _mtime(path):
    try:
        return os.lstat(path).st_mtime
    except OSError:
        return 0.0


def _lane_name(value):
    value = (value or "").strip()
    return value if 0 < len(value) <= 80 and value.isprintable() and tasks._redact_host_paths(value) == value else ""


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
        items, _, _, _, incomplete = tasks._load_all(path, warn_external=False)
    except Exception:   # an unreadable collection still shows; retry on the next scan
        items, unnamed, incomplete = {}, True, True
    for item in items.values():
        lane = _lane_name(item["lane"])
        if lane:
            lanes.add(lane)
        else:
            unnamed = True
    lanes = tuple(sorted(lanes))
    if not incomplete:
        _records[path] = (sigs, lanes, unnamed)
    else:
        _records.pop(path, None)
    return lanes, unnamed, newest


def _collection_locations(path, budget, root, *, all_collections=False, holders_out=None):
    """The brain's root and the non-brain folders directly inside it; never descend into another brain."""
    collections, invalid, changed = [], [], [_mtime(path)]
    if root is None:
        return collections, invalid, changed, True
    holders = [child for child in root.dirs if _searchable(child) and not child.startswith(COLLECTION_PREFIX)]
    cut = False
    for holder in (path, *(os.path.join(path, child) for child in holders)):
        if holder != path and budget.remaining <= 0:
            budget.limited = True
            cut = True
            break
        listing = root if holder == path else budget.listing(holder)
        if listing is None:
            cut = True
            continue
        if holder != path and (listing.worktree or _brain_marker(holder, listing)[0]):
            continue
        if holders_out is not None:
            holders_out.add(holder)
        changed.extend(_mtime(os.path.join(holder, mark)) for mark in listing.marks)
        for child in listing.dirs:
            if child.startswith(COLLECTION_PREFIX) and len(child) > len(COLLECTION_PREFIX):
                folder = os.path.join(holder, child)
                if all_collections or child in AUTO_COLLECTIONS or folder in budget.registered_paths:
                    collections.append((child[len(COLLECTION_PREFIX):], folder))
        for child in listing.links:
            if child.startswith(COLLECTION_PREFIX) and len(child) > len(COLLECTION_PREFIX):
                if all_collections or child in AUTO_COLLECTIONS:
                    invalid.append(os.path.join(holder, child))
    return collections, invalid, changed, cut


def inspect_collections(path, registered_paths=(), *, all_collections=False):
    """Owned collection paths, invalid symlinks, and whether the search was cut short."""
    with _scan_lock:
        budget = _Budget(registered_paths)
        holders = set()
        collections, invalid, _, cut = _collection_locations(
            path, budget, budget.listing(path), all_collections=all_collections, holders_out=holders)
        paths = [folder for _, folder in collections]
        # A missing registered folder still belongs to a holder we actually inspected.
        missing = {p for p in budget.registered_paths if os.path.dirname(p) in holders} - set(paths)
        return paths + sorted(missing), invalid, cut


def _brain(path, version, budget, root):
    name = os.path.basename(path)[:80]
    collections, _, changed, cut = _collection_locations(path, budget, root)
    notes = []
    if cut:
        notes.append("Brain %s could not be searched fully." % name)
    automatic, custom = [], []
    for collection in collections:
        group = automatic if os.path.basename(collection[1]) in AUTO_COLLECTIONS else custom
        group.append(collection)
    custom_slots = max(0, MAX_COLLECTIONS - len(automatic))
    if len(custom) > custom_slots:
        notes.append("Brain %s has too many collections; some were omitted from local routing." % name)
    collections = tuple(automatic + custom[:custom_slots])
    seen, own = {}, not collections
    for _, folder in collections:
        lanes, unnamed, newest = _collection_facts(folder)
        own = own or unnamed
        changed.append(newest)
        for lane in lanes:   # one card per name, whatever its letter case
            if lane.lower() != name.lower():
                seen.setdefault(lane.lower(), lane)
            else:
                own = True
    lanes = tuple(seen[key] for key in sorted(seen))
    if len(lanes) > MAX_LANES:
        notes.append("Brain %s has too many lanes; some were omitted." % name)
        lanes = lanes[:MAX_LANES]
    return Brain(path, name, version, collections, lanes, own or not lanes, int(max(changed)), tuple(notes))


def scan(folders, registered_paths=()):
    """Search the watched folders. Returns Scan(brains, folders, notes); notes name folders, never paths."""
    brains, listed, notes = {}, [], []
    with _scan_lock:
        budget = _Budget(registered_paths)
        for folder in folders:
            label = os.path.basename(folder.rstrip(os.sep)) or "folder"
            try:
                root = check_folder(folder)
            except ValueError as error:
                note = "Watched folder '%s' was skipped: %s." % (label, error)
                listed.append((folder, note, ()))
                notes.append(note)
                continue
            inside, cut = _find(root, budget, brains, notes)
            note = "Watched folder '%s' could not be searched fully (scan limit)." % label if cut else None
            if note:
                notes.append(note)
            listed.append((folder, note, tuple(inside)))
        if budget.limited:
            notes.append(SCAN_LIMIT_WARNING)
        for cache, keep in ((_listings, budget.visited),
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


def _slug(text):
    return re.sub(r"[^a-z0-9._-]+", "-", text.lower()).strip("-._")[:24].rstrip("-._")


def collection_id(brain_name, collection_name, folder):
    """Stable identity independent of what else is watched or scan order."""
    digest = hashlib.sha256(tasks._canonical_path(folder).encode("utf-8", "surrogatepass")).hexdigest()[:12]
    return "%s-%s-%s" % (_slug(brain_name) or "brain", _slug(collection_name) or "collection", digest)


def collection_owners(found):
    """Canonical collection path -> (nearest owning brain, whether it has its own cards)."""
    owners = {}
    for brain, own in sorted(found, key=lambda pair: (-len(pair[0].path), pair[0].path)):
        for _, folder in brain.collections:
            owners.setdefault(tasks._canonical_path(folder), (brain, own))
    return owners


def entries(found, taken_ids=(), taken_paths=()):
    """Registry-style entries for the collections of discovered brains.

    `found` is [(brain, has its own cards), ...]. A brain with its own cards routes each record
    to the card named by its `lane`, or to the brain's card (`scope` keeps the match inside the
    brain). A brain another source shows routes like a registered collection. Ids are
    <brain>-<collection>-<path digest>, stable as other folders come and go.
    Folders in `taken_paths` are registered already and are left to the registry."""
    out, used, seen = [], set(taken_ids), set(taken_paths)
    owners = collection_owners(found)
    for brain, own_cards in found:
        for cname, folder in brain.collections:
            canonical = tasks._canonical_path(folder)
            if (os.path.basename(folder) not in AUTO_COLLECTIONS or canonical in seen
                    or owners[canonical][0].path != brain.path):
                continue
            seen.add(canonical)
            base = cid = collection_id(brain.name, cname, folder)
            serial = 0
            while cid in used:
                serial += 1
                cid = "%s-%d" % (base[:59], serial)
            used.add(cid)
            is_ack = COLLECTION_PREFIX + cname == tasks.ACK_COLLECTION_FOLDER
            entry = {"id": cid, "collection": folder, "brain_path": brain.path, "auto_discovered": True,
                     "lane": "", "lane_link": "",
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
    if result.returncode != 0:
        if "(-128)" in result.stderr:
            return None
        raise ValueError("the folder chooser could not open; paste a path instead")
    return result.stdout.strip() or None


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
