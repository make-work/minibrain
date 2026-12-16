"""Optional brand profile: another name and icon for the app, read from the state folder.

A profile is three files in <state-dir>/branding/:

  brand.json     exactly {"schema": 1, "name": "...", "short_name": "..."}
  icon-192.png   a 192 x 192 PNG
  icon-512.png   a 512 x 512 PNG

The app reads them once when it starts. A valid profile renames the installable app and
adds its icon to the toolbar, favicon, page titles and first-run offer; functional labels
(Agents Map, Roadmap, Journeys) stay. Anything missing or invalid falls back to the stock
look as a whole, with a fixed reason that never contains a path or the rejected content.
Nothing here writes to disk.
"""
import errno
import hashlib
import html
import json
import os
import stat
import struct
import unicodedata
import zlib

SCHEMA = 1
DIR_NAME = "branding"
PROFILE_NAME = "brand.json"
ICONS = (("icon-192.png", 192), ("icon-512.png", 512))
PROFILE_LIMIT = 4096
ICON_LIMIT = 1 << 20
NAME_LIMIT = 45         # the longest app name browsers show in full
SHORT_NAME_LIMIT = 15   # launchers truncate beyond about a dozen characters
ICON_ROUTE = "/static/brand/"
LOAD_ATTEMPTS = 3

# The first-run offer without the stock product wording, which a branded app does not show.
FIRST_RUN_STOCK = b"<p>Add a folder that holds your minibrain brains to see their tasks, FYIs and roadmap here.</p>"
FIRST_RUN_BRANDED = b"<p>Choose the folder where your agents work to see their tasks, FYIs and roadmap here.</p>"

ABSENT = "no brand profile"
VALID = "valid brand profile"


class Rejected(ValueError):
    """A profile that must not be applied; the message is a fixed, path-free reason."""


class _Changed(Exception):
    """A profile file changed while it was being read."""


class Brand:
    """One consistent snapshot of the brand profile, or the stock look and why."""

    def __init__(self, status, reason, name=None, short_name=None, icons=None, fingerprint=None):
        self.status = status            # "absent", "active" or "invalid"
        self.reason = reason
        self.name = name
        self.short_name = short_name
        self.icons = icons or {}        # file name -> PNG bytes
        self.fingerprint = fingerprint  # 12 hex digits over the profile bytes, for versioned URLs

    @property
    def active(self):
        return self.status == "active"

    def describe(self, stock_name, stock_short_name):
        """The JSON-ready status: the names the app shows, stock ones when no profile applies."""
        return {
            "active": self.active,
            "status": self.status,
            "name": self.name if self.active else stock_name,
            "short_name": self.short_name if self.active else stock_short_name,
            "reason": self.reason,
            "fingerprint": self.fingerprint,
        }

    def icon_url(self, file_name):
        return "%s%s?v=%s" % (ICON_ROUTE, file_name, self.fingerprint)

    # ------------------------------------------------------------ page rendering

    def render(self, page, body):
        """The page's bytes with this brand applied; unchanged when no profile is active."""
        if not self.active:
            return body
        if page == "index.html":
            return self._index(body)
        if page == "roadmap.html":
            return self._append_brand_head(body)
        if page == "journeys.html":
            return self._journeys(body)
        if page == "app.webmanifest":
            return self._manifest(body)
        return body

    def _text(self, value):
        return html.escape(value, quote=True)

    def _head_icons(self):
        small = self._text(self.icon_url("icon-192.png"))
        return ('<link rel="icon" href="%s" type="image/png" sizes="192x192">'
                '<link rel="apple-touch-icon" href="%s">' % (small, small))

    def _brand_meta(self):
        return '<meta name="agents-map-brand" content="%s">' % self._text(self.name)

    def _toolbar_mark(self):
        small = self._text(self.icon_url("icon-192.png"))
        return ('<span id="bar-brand" hidden><img src="%s" alt="" width="20" height="20">'
                '<span id="bar-brand-name">%s</span></span>' % (small, self._text(self.short_name))).encode("utf-8")

    def _index(self, body):
        large = self._text(self.icon_url("icon-512.png"))
        body = body.replace(b'<link rel="icon" href="/static/icon.svg" type="image/svg+xml">',
                            (self._head_icons() + self._brand_meta()).encode("utf-8"), 1)
        bar = b'<div id="bar-left">'
        body = body.replace(bar, bar + self._toolbar_mark(), 1)
        offer = ('<div id="first-run" hidden><div id="first-run-brand" hidden><img src="%s" alt="" width="72" height="72">'
                 '<span>%s</span></div>' % (large, self._text(self.name)))
        body = body.replace(b'<div id="first-run" hidden>', offer.encode("utf-8"), 1)
        return body.replace(FIRST_RUN_STOCK, FIRST_RUN_BRANDED, 1)

    def _append_brand_head(self, body):
        return body.replace(b"</head>", (self._head_icons() + self._brand_meta()).encode("utf-8") + b"</head>", 1)

    def _journeys(self, body):
        body = self._append_brand_head(body)
        bar = b'<header class="j-app-bar">'
        return body.replace(bar, bar + self._toolbar_mark(), 1)

    def _manifest(self, body):
        manifest = json.loads(body.decode("utf-8"))
        manifest["name"] = self.name
        manifest["short_name"] = self.short_name
        manifest["icons"] = [{"src": self.icon_url(file_name), "sizes": "%dx%d" % (size, size), "type": "image/png"}
                             for file_name, size in ICONS]
        return (json.dumps(manifest, ensure_ascii=False, indent=2) + "\n").encode("utf-8")


# ---------------------------------------------------------------- loading


def load(state_dir):
    """Read <state-dir>/branding once. Never raises: any problem keeps the stock look and a reason."""
    try:
        base = os.path.join(os.path.realpath(os.path.expanduser(state_dir)), DIR_NAME)
        for _ in range(LOAD_ATTEMPTS):
            try:
                return _load_once(base)
            except _Changed:
                continue
        return Brand("invalid", "brand profile changed while loading; restart the app")
    except Rejected as error:
        return Brand("invalid", str(error))
    except Exception:  # unreadable for any other reason: still a usable app
        return Brand("invalid", "brand profile unreadable")


def _folder_signature(info):
    return (info.st_dev, info.st_ino, info.st_mode)


def _check_folder(base, signature):
    try:
        if _folder_signature(os.lstat(base)) != signature:
            raise _Changed()
    except FileNotFoundError:
        raise _Changed() from None


def _load_once(base):
    try:
        dir_fd = os.open(base, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    except FileNotFoundError:
        return Brand("absent", ABSENT)
    except OSError as error:
        if error.errno in (errno.ENOTDIR, errno.ELOOP):
            raise Rejected("branding is not a folder") from None
        raise Rejected("brand profile unreadable") from None

    try:
        folder = _folder_signature(os.fstat(dir_fd))
        _check_folder(base, folder)

        try:
            profile, signature = _read(dir_fd, PROFILE_NAME, PROFILE_LIMIT)
        except FileNotFoundError:
            _check_folder(base, folder)
            return Brand("absent", ABSENT)
        signatures = [(PROFILE_NAME, signature)]
        name, short_name = parse_profile(profile)
        icons = {}
        for file_name, size in ICONS:
            try:
                data, signature = _read(dir_fd, file_name, ICON_LIMIT)
            except FileNotFoundError:
                _check_folder(base, folder)
                raise Rejected("%s missing" % file_name) from None
            check_png(data, size, file_name)
            icons[file_name] = data
            signatures.append((file_name, signature))

        try:
            for file_name, signature in signatures:
                if _signature(os.lstat(file_name, dir_fd=dir_fd)) != signature:
                    raise _Changed()
        except FileNotFoundError:
            raise _Changed() from None
        _check_folder(base, folder)
    finally:
        os.close(dir_fd)

    digest = hashlib.sha256()
    for part in [profile] + [icons[file_name] for file_name, _ in ICONS]:
        digest.update(struct.pack(">Q", len(part)))
        digest.update(part)
    return Brand("active", VALID, name, short_name, icons, digest.hexdigest()[:12])


def _signature(info):
    return (info.st_dev, info.st_ino, info.st_mode, info.st_size, info.st_mtime_ns, info.st_ctime_ns)


def _read(dir_fd, label, limit):
    """A regular file's bytes, refusing links, devices, pipes and oversized files."""
    try:
        info = os.lstat(label, dir_fd=dir_fd)
    except FileNotFoundError:
        raise
    except OSError:
        raise Rejected("%s unreadable" % label) from None
    if stat.S_ISLNK(info.st_mode):
        raise Rejected("%s is a link" % label)
    if not stat.S_ISREG(info.st_mode):
        raise Rejected("%s is not a regular file" % label)
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_CLOEXEC", 0)
    try:
        fd = os.open(label, flags, dir_fd=dir_fd)
    except FileNotFoundError:
        raise _Changed() from None
    except OSError as error:
        if error.errno == errno.ELOOP:  # a link swapped in after the check above
            raise _Changed() from None
        raise Rejected("%s unreadable" % label) from None
    try:
        opened = os.fstat(fd)
        if _signature(opened) != _signature(info):
            raise _Changed()
        if opened.st_size > limit:
            raise Rejected("%s is too large" % label)
        chunks, total = [], 0
        while total <= limit:
            chunk = os.read(fd, min(65536, limit + 1 - total))
            if not chunk:
                break
            chunks.append(chunk)
            total += len(chunk)
        if _signature(os.fstat(fd)) != _signature(opened):
            raise _Changed()
        if total > limit:
            raise Rejected("%s is too large" % label)
        return b"".join(chunks), _signature(opened)
    except OSError:
        raise Rejected("%s unreadable" % label) from None
    finally:
        os.close(fd)


def parse_profile(data):
    """(name, short_name) from brand.json bytes, or Rejected."""
    def unique(pairs):
        keys = [key for key, _ in pairs]
        if len(set(keys)) != len(keys):
            raise Rejected("brand.json repeats a field")
        return dict(pairs)

    def no_constants(_):
        raise Rejected("brand.json is not valid JSON")

    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        raise Rejected("brand.json is not UTF-8") from None
    try:
        profile = json.loads(text, object_pairs_hook=unique, parse_constant=no_constants)
    except (ValueError, RecursionError) as error:
        if isinstance(error, Rejected):
            raise
        raise Rejected("brand.json is not valid JSON") from None
    if not isinstance(profile, dict):
        raise Rejected("brand.json is not a JSON object")
    if set(profile) != {"schema", "name", "short_name"}:
        raise Rejected("brand.json fields must be exactly schema, name and short_name")
    if type(profile["schema"]) is not int or profile["schema"] != SCHEMA:
        raise Rejected("unsupported brand schema")
    return (plain_text(profile["name"], "name", NAME_LIMIT),
            plain_text(profile["short_name"], "short_name", SHORT_NAME_LIMIT))


def plain_text(value, field, limit):
    """One line of visible text: no markup, controls, invisible or bidirectional marks."""
    reason = "%s must be plain text of 1 to %d characters" % (field, limit)
    if not isinstance(value, str) or not value or len(value) > limit:
        raise Rejected(reason)
    if value != value.strip() or "  " in value or unicodedata.normalize("NFC", value) != value:
        raise Rejected(reason)
    for char in value:
        category = unicodedata.category(char)
        if category[0] == "C" or category in ("Zl", "Zp") or (category == "Zs" and char != " ") or char in "<>":
            raise Rejected(reason)
    return value


# ---------------------------------------------------------------- PNG check

PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
CHANNELS = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}
DEPTHS = {0: (1, 2, 4, 8, 16), 2: (8, 16), 3: (1, 2, 4, 8), 4: (8, 16), 6: (8, 16)}
ADAM7 = ((0, 0, 8, 8), (4, 0, 8, 8), (0, 4, 4, 8), (2, 0, 4, 4), (0, 2, 2, 4), (1, 0, 2, 2), (0, 1, 1, 2))
ANIMATION = (b"acTL", b"fcTL", b"fdAT")


def check_png(data, size, label):
    """Accept only a complete, still, square PNG of the given size whose pixels decode."""
    bad = Rejected("%s is not a valid %dx%d PNG" % (label, size, size))
    if not data.startswith(PNG_SIGNATURE):
        raise bad
    pos, seen, idat, header, palette = len(PNG_SIGNATURE), [], [], None, None
    while True:
        if pos + 12 > len(data):
            raise bad
        length, kind = struct.unpack(">I4s", data[pos:pos + 8])
        end = pos + 12 + length
        if length > 0x7FFFFFFF or end > len(data) or not all(65 <= c <= 90 or 97 <= c <= 122 for c in kind):
            raise bad
        body = data[pos + 8:pos + 8 + length]
        if struct.unpack(">I", data[end - 4:end])[0] != zlib.crc32(kind + body) & 0xFFFFFFFF:
            raise bad
        if kind[2] & 0x20:      # reserved bit: uppercase in every valid chunk name
            raise bad
        if not seen and kind != b"IHDR":
            raise bad
        if kind == b"IHDR":
            if seen or length != 13:
                raise bad
            header = struct.unpack(">IIBBBBB", body)
        elif kind == b"PLTE":
            if palette is not None or idat or length % 3 or not 3 <= length <= 768:
                raise bad
            palette = length // 3
        elif kind == b"IDAT":
            if idat and seen[-1] != b"IDAT":
                raise bad
            idat.append(body)
        elif kind == b"IEND":
            if length or end != len(data):
                raise bad
            break
        elif kind in ANIMATION or not kind[0] & 0x20:   # animated, or an unknown required chunk
            raise bad
        seen.append(kind)
        pos = end
    width, height, depth, color, compression, filtering, interlace = header
    if (width, height) != (size, size) or color not in CHANNELS or depth not in DEPTHS[color]:
        raise bad
    if compression or filtering or interlace not in (0, 1) or not idat:
        raise bad
    if color == 3 and (palette is None or palette > 1 << depth):
        raise bad
    if color in (0, 4) and palette is not None:
        raise bad
    bits = depth * CHANNELS[color]
    passes = ADAM7 if interlace else ((0, 0, 1, 1),)
    rows = []
    for x0, y0, dx, dy in passes:
        columns = (width - x0 + dx - 1) // dx if width > x0 else 0
        lines = (height - y0 + dy - 1) // dy if height > y0 else 0
        if columns and lines:
            rows.extend([1 + (columns * bits + 7) // 8] * lines)
    expected = sum(rows)
    stream = zlib.decompressobj()
    try:
        pixels = stream.decompress(b"".join(idat), expected + 1)
    except zlib.error:
        raise bad from None
    if len(pixels) != expected or not stream.eof or stream.unused_data or stream.unconsumed_tail:
        raise bad
    offset = 0
    for row in rows:
        if pixels[offset] > 4:  # each scanline starts with a filter type 0 to 4
            raise bad
        offset += row
