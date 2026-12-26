"""Shared helpers for source metadata."""
import os
import re
import stat
from functools import lru_cache


_VERSION = re.compile(r"(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?", re.ASCII)


def valid_version(value):
    """Whether a value is a version that fits in a local marker file."""
    return isinstance(value, str) and len(value) <= 64 and _VERSION.fullmatch(value) is not None


def parse_version(s):
    """Return a semantic ordering key for a validated version."""
    major, minor, patch, pre = _VERSION.fullmatch(s).groups()
    identifiers = tuple((0, int(part)) if part.isdigit() else (1, part)
                        for part in pre.split(".")) if pre else ()
    return int(major), int(minor), int(patch or 0), pre is None, identifiers


def read_version_file(path):
    """Read a small version marker without following symlinks."""
    try:
        info = os.lstat(path)
        if not stat.S_ISREG(info.st_mode) or info.st_size > 64:
            return None
        return _read_version(path, info.st_mtime_ns, info.st_size)
    except (OSError, ValueError):
        return None


@lru_cache(maxsize=256)
def _read_version(path, mtime, size):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as handle:
        info = os.fstat(handle.fileno())
        if not stat.S_ISREG(info.st_mode) or (info.st_mtime_ns, info.st_size) != (mtime, size):
            return None
        raw = handle.read(65)
    if len(raw) > 64:
        return None
    lines = raw.decode("ascii").splitlines()
    if len(lines) == 1:
        value = lines[0].strip()
        if valid_version(value):
            return value
    return None

VERSION_MARKER = ".minibrain-version"
CONTROL_FILES = ("AGENTS.md", "MEMORY.md", "MAP.md")


def _regular(path):
    try:
        return stat.S_ISREG(os.lstat(path).st_mode)
    except OSError:
        return False


def brain_version(root):
    """(is a brain, version or None) for one folder. The one rule every source shares:
    a valid version marker, or the three control files together."""
    # The distributed starter template has all three control files too, but is
    # not an adopted brain when it is still inside the minibrain source checkout.
    parent = os.path.dirname(root)
    if (os.path.basename(root) == "starter"
            and read_version_file(os.path.join(parent, "VERSION")) is not None
            and _regular(os.path.join(parent, "plugins", "app", "agents_map.py"))):
        return False, None
    version = read_version_file(os.path.join(root, VERSION_MARKER))
    if version is not None:
        return True, version
    return all(_regular(os.path.join(root, name)) for name in CONTROL_FILES), None
