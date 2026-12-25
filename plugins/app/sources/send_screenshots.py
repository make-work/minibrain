"""Validate browser canvas PNGs and hold private, short-lived direct-send attachments."""
import base64
import os
import re
import stat
import struct
import time
import zlib
from contextlib import contextmanager

DIRECTORY = 'send-screenshots'
ATTACH_DIRECTORY = 'send-attachments'
NAME = re.compile(r'[0-9a-f]{32}\.png')
SAFE_FILENAME = re.compile(r'[A-Za-z0-9][A-Za-z0-9._-]{0,63}')
ATTACH_NAME = re.compile(r'[0-9a-f]{32}-[A-Za-z0-9][A-Za-z0-9._-]{0,63}')
LIMIT = 8 << 20
BASE64_LIMIT = 4 * ((LIMIT + 2) // 3)
MAX_AGE = 7 * 24 * 60 * 60
SIGNATURE = b'\x89PNG\r\n\x1a\n'


class InvalidScreenshot(ValueError):
    pass


def sanitize_filename(name):
    """Return a safe ASCII basename with safe extension, no path traversal, max 64 chars."""
    if not isinstance(name, str) or not name or '\0' in name or len(name) > 256:
        raise InvalidScreenshot('Attachment filename is invalid.')
    base = re.split(r'[/\\]+', name.strip())[-1].strip()
    if not base or base in ('.', '..'):
        raise InvalidScreenshot('Attachment filename is invalid.')
    stem, ext = os.path.splitext(base)
    if ext and re.fullmatch(r'\.[A-Za-z0-9]{1,12}', ext):
        safe_ext = ext
    else:
        safe_ext = ''
    safe_stem = re.sub(r'[^A-Za-z0-9_-]+', '-', stem).strip('.-_')
    if not safe_stem:
        safe_stem = 'file'
    max_stem = 64 - len(safe_ext)
    safe_stem = safe_stem[:max_stem].rstrip('.-_') or 'file'
    cleaned = safe_stem + safe_ext
    if not SAFE_FILENAME.fullmatch(cleaned) or '..' in cleaned:
        raise InvalidScreenshot('Attachment filename is invalid.')
    return cleaned


def decode_attachment(value):
    """Validate and decode a regular file attachment payload: {name, data} (up to 8 MiB)."""
    if not isinstance(value, dict) or set(value.keys()) != {'name', 'data'}:
        raise InvalidScreenshot('Attachment must include a filename and base64 data.')
    safe_name = sanitize_filename(value['name'])
    encoded = value['data']
    if not isinstance(encoded, str):
        raise InvalidScreenshot('Attachment data must be base64.')
    if len(encoded) > BASE64_LIMIT:
        raise InvalidScreenshot('Attached file must be at most 8 MiB.')
    try:
        raw = base64.b64decode(encoded, validate=True) if encoded else b''
    except ValueError:
        raise InvalidScreenshot('Attachment data must be valid base64.') from None
    if len(raw) > LIMIT:
        raise InvalidScreenshot('Attached file must be at most 8 MiB.')
    return safe_name, raw


def decode(value):
    if not isinstance(value, str) or not value:
        raise InvalidScreenshot('Screenshot must be a base64 PNG.')
    if len(value) > BASE64_LIMIT:
        raise InvalidScreenshot('Screenshot must be at most 8 MiB.')
    try:
        raw = base64.b64decode(value, validate=True)
    except ValueError:
        raise InvalidScreenshot('Screenshot must be a base64 PNG.') from None
    if len(raw) > LIMIT:
        raise InvalidScreenshot('Screenshot must be at most 8 MiB.')
    try:
        return _png(raw)
    except InvalidScreenshot:
        raise
    except (ValueError, zlib.error):
        raise InvalidScreenshot('Screenshot must be a valid browser PNG.') from None


def _png(raw):
    # Canvas produces noninterlaced 8-bit RGB/RGBA. Keep only the chunks needed
    # to decode those pixels; do not retain arbitrary metadata or compressed profiles.
    if not raw.startswith(SIGNATURE):
        raise ValueError()
    clean = [SIGNATURE]
    buf = memoryview(raw)
    pos, remaining, stride, output = 8, 0, 0, 0
    stream = None
    ended_data = False
    for i in range(4096):
        if pos + 12 > len(raw):
            break
        size, kind = struct.unpack_from('>I4s', buf, pos)
        end = pos + size + 12
        if end > len(raw) or not re.fullmatch(rb'[A-Za-z]{2}[A-Z][A-Za-z]', kind):
            raise ValueError()
        data = buf[pos + 8:end - 4]
        if zlib.crc32(buf[pos + 4:end - 4]) != struct.unpack_from('>I', buf, end - 4)[0]:
            raise ValueError()
        if i == 0:
            if kind != b'IHDR' or size != 13:
                raise ValueError()
            width, height, depth, color, compression, filtering, interlace = struct.unpack('>IIBBBBB', data)
            if not (1 <= width <= 8192 and 1 <= height <= 8192 and width * height <= 24_000_000):
                raise InvalidScreenshot('Screenshot exceeds 8192 pixels per side or 24 million pixels.')
            if depth != 8 or color not in (2, 6) or compression or filtering or interlace:
                raise ValueError()
            stride = 1 + width * (4 if color == 6 else 3)
            remaining = height * stride
        elif kind == b'IDAT':
            if ended_data:
                raise ValueError()
            if stream is None:
                stream = zlib.decompressobj()
            # Bound both input copies (unconsumed_tail) and output per call.
            for start in range(0, size, 16384):
                pending = data[start:start + 16384]
                while pending:
                    block = stream.decompress(pending, min(65536, remaining + 1))
                    if (stream.unused_data or len(block) > remaining
                            or any(f > 4 for f in block[-output % stride::stride])):
                        raise ValueError()
                    remaining -= len(block)
                    output += len(block)
                    pending = stream.unconsumed_tail
        elif kind == b'IEND':
            if size or end != len(raw) or stream is None or not stream.eof or remaining:
                raise ValueError()
            return b''.join([*clean, buf[pos:end]])
        elif not kind[0] & 32:
            raise ValueError()  # Unknown or unsupported required chunk.
        elif stream is not None:
            ended_data = True
        if kind in (b'IHDR', b'IDAT'):
            clean.append(buf[pos:end])
        pos = end
    raise ValueError()


@contextmanager
def directory(state, *, create=False, folder=DIRECTORY):
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    root = os.open(state, flags)
    try:
        if create:
            try:
                os.mkdir(folder, mode=0o700, dir_fd=root)
            except FileExistsError:
                pass
        fd = os.open(folder, flags, dir_fd=root)
        try:
            info = os.fstat(fd)
            if info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o700:
                raise PermissionError('unsafe attachment directory')
            yield fd
        finally:
            os.close(fd)
    finally:
        os.close(root)


def attach_directory(state, *, create=False):
    return directory(state, create=create, folder=ATTACH_DIRECTORY)


def save(fd, name, raw, *, kind='screenshot'):
    """Return whether this attempt created the file (not an idempotent replay)."""
    try:
        handle = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=fd)
    except FileExistsError:
        handle = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
        with os.fdopen(handle, 'rb') as file:
            info = os.fstat(file.fileno())
            if (not _artifact(info) or info.st_size != len(raw) or file.read(len(raw) + 1) != raw):
                raise InvalidScreenshot('This send request already has a different %s.' % kind)
        return False
    try:
        with os.fdopen(handle, 'wb') as file:
            file.write(raw)
    except OSError:
        os.unlink(name, dir_fd=fd)
        raise
    return True


def save_attachment(fd, prefix, name, raw):
    """Save an attachment, rejecting a replay with the same request id and a different filename."""
    with os.scandir(fd) as entries:
        for entry in entries:
            if entry.name.startswith(prefix) and entry.name != name and ATTACH_NAME.fullmatch(entry.name):
                raise InvalidScreenshot('This send request already has a different attachment.')
    return save(fd, name, raw, kind='attachment')


def _artifact(info):
    return (stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid()
            and stat.S_IMODE(info.st_mode) == 0o600 and info.st_nlink == 1)


def remove(fd, name):
    try:
        if _artifact(os.stat(name, dir_fd=fd, follow_symlinks=False)):
            os.unlink(name, dir_fd=fd)
    except FileNotFoundError:
        pass


def remove_prefix(fd, prefix):
    """Remove any attachment artifact matching `<32-hex>-...` for a refused send receipt."""
    try:
        with os.scandir(fd) as entries:
            for entry in entries:
                if entry.name.startswith(prefix) and ATTACH_NAME.fullmatch(entry.name):
                    remove(fd, entry.name)
    except OSError:
        pass


def lock_key(name):
    """Canonical lock key shared across screenshot/attachment submit, receipt, and expiry."""
    return name[:32] + '.png'


def _expire_folder(state, lock_for, folder, pattern, cutoff):
    try:
        with directory(state, folder=folder) as fd, os.scandir(fd) as entries:
            for entry in entries:
                if not pattern.fullmatch(entry.name):
                    continue
                lock = lock_for(lock_key(entry.name))
                if not lock.acquire(blocking=False):
                    continue
                try:
                    info = entry.stat(follow_symlinks=False)
                    if _artifact(info) and info.st_mtime <= cutoff:
                        os.unlink(entry.name, dir_fd=fd)
                except OSError:
                    pass  # one broken entry must not block the rest of the sweep
                finally:
                    lock.release()
    except FileNotFoundError:
        pass


def expire(state, lock_for):
    cutoff = time.time() - MAX_AGE
    _expire_folder(state, lock_for, DIRECTORY, NAME, cutoff)
    _expire_folder(state, lock_for, ATTACH_DIRECTORY, ATTACH_NAME, cutoff)
