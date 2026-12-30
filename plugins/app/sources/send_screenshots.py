"""Validate browser canvas PNGs and hold private, short-lived direct-send attachments."""
import base64
import hashlib
import os
import re
import stat
import struct
import time
import zlib
from contextlib import contextmanager

DIRECTORY = 'send-screenshots'
QUESTION_DIRECTORY = 'question-files'
QUESTION_NAME = re.compile(r'[0-9a-f]{32}\.(?:png|jpg|jpeg|gif|webp|html)')
ATTACH_DIRECTORY = 'send-attachments'
MAX_ITEMS = 4
# Keep the original name for slot one and the same lock key for all slots.
SLOT = r'[0-9a-f]{32}(?:\.[234])?'
NAME = re.compile(SLOT + r'\.png')
SAFE_FILENAME = re.compile(r'[A-Za-z0-9][A-Za-z0-9._-]{0,63}')
ATTACH_NAME = re.compile(SLOT + '-' + SAFE_FILENAME.pattern)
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
        raise InvalidScreenshot('Attachments may be up to 8 MiB each.')
    try:
        raw = base64.b64decode(encoded, validate=True) if encoded else b''
    except ValueError:
        raise InvalidScreenshot('Attachment data must be valid base64.') from None
    if len(raw) > LIMIT:
        raise InvalidScreenshot('Attachments may be up to 8 MiB each.')
    return safe_name, raw


def decode(value):
    if not isinstance(value, str) or not value:
        raise InvalidScreenshot('Screenshot must be a base64 PNG.')
    if len(value) > BASE64_LIMIT:
        raise InvalidScreenshot('Screenshots may be up to 8 MiB each.')
    try:
        raw = base64.b64decode(value, validate=True)
    except ValueError:
        raise InvalidScreenshot('Screenshot must be a base64 PNG.') from None
    if len(raw) > LIMIT:
        raise InvalidScreenshot('Screenshots may be up to 8 MiB each.')
    try:
        return _png(raw)
    except InvalidScreenshot:
        raise
    except (ValueError, zlib.error):
        raise InvalidScreenshot('Screenshot must be a valid browser PNG.') from None


def read_batch(data):
    """Take ordered (filename or None for a screenshot, bytes) pairs out of a request."""
    keys = data.keys() & {'attachments', 'attachment', 'screenshot'}
    if not keys:
        return []
    if len(keys) != 1:
        raise InvalidScreenshot('Use one attachment format.')
    key = keys.pop()
    items = data.pop(key) if key == 'attachments' else [{key: data.pop(key)}]
    if not isinstance(items, list) or not 1 <= len(items) <= MAX_ITEMS:
        raise InvalidScreenshot('Up to 4 attachments.')
    batch = []
    for item in items:
        if isinstance(item, dict) and set(item) == {'screenshot'}:
            batch.append((None, decode(item['screenshot'])))
        elif isinstance(item, dict) and set(item) == {'attachment'}:
            batch.append(decode_attachment(item['attachment']))
        else:
            raise InvalidScreenshot('Invalid attachment.')
    return batch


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


def artifacts(prefix, batch):
    for index, (name, raw) in enumerate(batch, 1):
        slot = prefix if index == 1 else '%s.%d' % (prefix, index)
        if name is None:
            yield DIRECTORY, slot + '.png', raw
        else:
            yield ATTACH_DIRECTORY, slot + '-' + name, raw


def request_files(state, prefix):
    files = set()
    for folder, pattern in ((DIRECTORY, NAME), (ATTACH_DIRECTORY, ATTACH_NAME)):
        try:
            with directory(state, folder=folder) as fd, os.scandir(fd) as entries:
                files.update((folder, e.name) for e in entries if e.name.startswith(prefix) and pattern.fullmatch(e.name))
        except FileNotFoundError:
            pass
    return files


def save_batch(state, prefix, files):
    """Under the request lock, reject changed replays and roll back partial writes."""
    created = []
    try:
        existing = request_files(state, prefix)
        if existing and existing != {(folder, name) for folder, name, _ in files}:
            raise InvalidScreenshot('This send request already has different attachments.')
        for folder, name, raw in files:
            with directory(state, create=True, folder=folder) as fd:
                if save(fd, name, raw, kind='attachment'):
                    created.append((folder, name))
    except (OSError, InvalidScreenshot) as error:
        remove_batch(state, created)
        if isinstance(error, InvalidScreenshot):
            raise
        raise InvalidScreenshot('Could not save attachments.') from None
    return created


def _artifact(info):
    return (stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid()
            and stat.S_IMODE(info.st_mode) == 0o600 and info.st_nlink == 1)


def sent_image(state, path, *, probe=False):
    """Check an exact Map wire path. Probe only the start and end markers when listing chat."""
    name = os.path.basename(path)
    if NAME.fullmatch(name):
        folder = DIRECTORY
    elif ATTACH_NAME.fullmatch(name):
        folder = ATTACH_DIRECTORY
    else:
        return None
    if path != os.path.join(state, folder, name):
        return None
    ext = os.path.splitext(name)[1].lower()
    if ext not in ('.png', '.jpg', '.jpeg'):
        return None
    try:
        with directory(state, folder=folder) as fd:
            handle = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
            try:
                info = os.fstat(handle)
                if (not _artifact(info) or not 50 <= info.st_size <= LIMIT
                        or info.st_mtime <= time.time() - MAX_AGE):
                    return None
                if ext == '.png':
                    mime, start, end = 'image/png', SIGNATURE + b'\x00\x00\x00\rIHDR', b'\x00\x00\x00\x00IEND\xaeB\x60\x82'
                else:
                    mime, start, end = 'image/jpeg', b'\xff\xd8\xff', b'\xff\xd9'
                if probe:
                    if (os.pread(handle, len(start), 0) == start
                            and os.pread(handle, len(end), info.st_size - len(end)) == end):
                        return mime, None
                else:
                    raw = os.read(handle, info.st_size + 1)
                    if len(raw) == info.st_size and raw.startswith(start) and raw.endswith(end):
                        return mime, raw
            finally:
                os.close(handle)
    except OSError:
        pass
    return None


def remove(fd, name):
    try:
        if _artifact(os.stat(name, dir_fd=fd, follow_symlinks=False)):
            os.unlink(name, dir_fd=fd)
    except FileNotFoundError:
        pass


def remove_batch(state, files):
    for folder, name in files:
        try:
            with directory(state, folder=folder) as fd:
                remove(fd, name)
        except OSError:
            pass  # Periodic expiry remains a fallback.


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


def keep_question_file(state, lock_for, suffix, raw):
    """Share identical files, renewing the seven days on each new answer."""
    name = hashlib.sha256(raw).hexdigest()[:32] + suffix
    if not QUESTION_NAME.fullmatch(name) or not 0 < len(raw) <= LIMIT:
        return None
    with lock_for(lock_key(name)), directory(state, create=True, folder=QUESTION_DIRECTORY) as fd:
        if not save(fd, name, raw):
            os.utime(name, dir_fd=fd, follow_symlinks=False)
    return name


def question_file(state, name):
    if not QUESTION_NAME.fullmatch(name):
        return None
    try:
        with directory(state, folder=QUESTION_DIRECTORY) as fd:
            handle = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
            with os.fdopen(handle, 'rb') as file:
                info = os.fstat(handle)
                if _artifact(info) and 0 < info.st_size <= LIMIT:
                    raw = file.read(LIMIT + 1)
                    if len(raw) == info.st_size and hashlib.sha256(raw).hexdigest()[:32] == name[:32]:
                        return raw
    except OSError:
        pass
    return None


def expire(state, lock_for):
    cutoff = time.time() - MAX_AGE
    _expire_folder(state, lock_for, DIRECTORY, NAME, cutoff)
    _expire_folder(state, lock_for, ATTACH_DIRECTORY, ATTACH_NAME, cutoff)
    _expire_folder(state, lock_for, QUESTION_DIRECTORY, QUESTION_NAME, cutoff)
