"""Locked, atomic updates of small app-state documents."""
import fcntl
import json
import os
import tempfile
from contextlib import contextmanager


@contextmanager
def locked_path(path):
    """A stable sidecar lock shared by threads and CLI processes, even through aliases."""
    path = os.path.realpath(os.path.abspath(os.path.expanduser(path)))
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path + ".lock", "a", encoding="utf-8") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield path


def json_text(raw, max_bytes, too_large, indent=2):
    """The text replace_json writes; ValueError when it cannot be stored."""
    payload = json.dumps(raw, ensure_ascii=False, indent=indent, allow_nan=False) + "\n"
    if len(payload.encode("utf-8")) > max_bytes:
        raise ValueError(too_large)
    return payload


def replace_json(path, raw, max_bytes, *, prefix, too_large, indent=2):
    payload = json_text(raw, max_bytes, too_large, indent)
    fd, tmp = tempfile.mkstemp(prefix=prefix, dir=os.path.dirname(path))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, path)
        try:
            parent_fd = os.open(os.path.dirname(path), os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(parent_fd)
            finally:
                os.close(parent_fd)
        except OSError:
            pass  # some filesystems do not support directory fsync
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)

