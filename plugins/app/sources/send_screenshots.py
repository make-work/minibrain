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
NAME = re.compile(r'[0-9a-f]{32}\.png')
LIMIT = 8 << 20
BASE64_LIMIT = 4 * ((LIMIT + 2) // 3)
MAX_AGE = 7 * 24 * 60 * 60
SIGNATURE = b'\x89PNG\r\n\x1a\n'


class InvalidScreenshot(ValueError):
    pass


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
def directory(state, *, create=False):
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    root = os.open(state, flags)
    try:
        if create:
            try:
                os.mkdir(DIRECTORY, mode=0o700, dir_fd=root)
            except FileExistsError:
                pass
        fd = os.open(DIRECTORY, flags, dir_fd=root)
        try:
            info = os.fstat(fd)
            if info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o700:
                raise PermissionError('unsafe screenshot directory')
            yield fd
        finally:
            os.close(fd)
    finally:
        os.close(root)


def save(fd, name, png):
    """Return whether this attempt created the file (not an idempotent replay)."""
    try:
        handle = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=fd)
    except FileExistsError:
        handle = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
        with os.fdopen(handle, 'rb') as file:
            info = os.fstat(file.fileno())
            if (not _artifact(info) or info.st_size != len(png) or file.read(len(png) + 1) != png):
                raise InvalidScreenshot('This send request already has a different screenshot.')
        return False
    try:
        with os.fdopen(handle, 'wb') as file:
            file.write(png)
    except OSError:
        os.unlink(name, dir_fd=fd)
        raise
    return True


def _artifact(info):
    return (stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid()
            and stat.S_IMODE(info.st_mode) == 0o600 and info.st_nlink == 1)


def remove(fd, name):
    try:
        if _artifact(os.stat(name, dir_fd=fd, follow_symlinks=False)):
            os.unlink(name, dir_fd=fd)
    except FileNotFoundError:
        pass


def expire(state, lock_for):
    cutoff = time.time() - MAX_AGE
    try:
        with directory(state) as fd, os.scandir(fd) as entries:
            for entry in entries:
                if not NAME.fullmatch(entry.name):
                    continue
                lock = lock_for(entry.name)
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
