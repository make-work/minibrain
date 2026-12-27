"""Optional brand profile: validation, fallback, rendering and the --brand-status check."""

import http.client
import json
import os
from pathlib import Path
import shutil
import stat
import struct
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest import mock
import zlib


ROOT = Path(__file__).resolve().parents[1]
APP = ROOT / "plugins" / "app"
WEB = APP / "web"
sys.path.insert(0, str(APP))

import agents_map  # noqa: E402
import branding  # noqa: E402
from sources import demo  # noqa: E402


PROFILE = {"schema": 1, "name": "Example", "short_name": "Example"}
STOCK = json.loads((WEB / "app.webmanifest").read_text(encoding="utf-8"))
REASONS = {  # every reason a profile can produce: fixed texts, never a path or the rejected content
    branding.ABSENT, branding.VALID,
    "branding is not a folder", "brand profile unreadable",
    "brand profile changed while loading; restart the app",
    "brand.json is a link", "brand.json is not a regular file", "brand.json is too large", "brand.json unreadable",
    "brand.json is not UTF-8", "brand.json is not valid JSON", "brand.json is not a JSON object",
    "brand.json repeats a field", "brand.json fields must be exactly schema, name and short_name",
    "unsupported brand schema",
    "name must be plain text of 1 to 45 characters", "short_name must be plain text of 1 to 15 characters",
    *("%s %s" % (icon, problem) for icon, _ in branding.ICONS
      for problem in ("missing", "is a link", "is not a regular file", "is too large", "unreadable")),
    "icon-192.png is not a valid 192x192 PNG", "icon-512.png is not a valid 512x512 PNG",
}


def chunk(kind, body=b""):
    return struct.pack(">I", len(body)) + kind + body + struct.pack(">I", zlib.crc32(kind + body) & 0xFFFFFFFF)


def png(size, *, color=6, depth=8, interlace=0, palette=None, extra=(), height=None, rows=None, idat=None):
    """A minimal valid PNG (all pixels zero, filter type 0) with optional extra chunks."""
    height = size if height is None else height
    bits = depth * {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}[color]
    passes = branding.ADAM7 if interlace else ((0, 0, 1, 1),)
    if rows is None:
        rows = b""
        for x0, y0, dx, dy in passes:
            columns = (size - x0 + dx - 1) // dx if size > x0 else 0
            lines = (height - y0 + dy - 1) // dy if height > y0 else 0
            if columns and lines:
                rows += (b"\x00" * (1 + (columns * bits + 7) // 8)) * lines
    data = branding.PNG_SIGNATURE + chunk(b"IHDR", struct.pack(">IIBBBBB", size, height, depth, color, 0, 0, interlace))
    if palette:
        data += chunk(b"PLTE", b"\x00\x00\x00" * palette)
    for kind, body in extra:
        data += chunk(kind, body)
    return data + chunk(b"IDAT", zlib.compress(rows) if idat is None else idat) + chunk(b"IEND")


def write_profile(state, profile=PROFILE, *, raw=None, icons=None):
    folder = Path(state) / "branding"
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "brand.json").write_bytes(raw if raw is not None else json.dumps(profile).encode("utf-8"))
    icons = {"icon-192.png": png(192), "icon-512.png": png(512)} if icons is None else icons
    for name, data in icons.items():
        (folder / name).write_bytes(data)
    return folder


def tree(path):
    """Every entry under path with its bytes and modification time, to prove nothing was written."""
    found = {}
    for entry in sorted(Path(path).rglob("*")):
        info = entry.lstat()
        found[entry.relative_to(path).as_posix()] = (
            info.st_mode, info.st_mtime_ns, entry.read_bytes() if entry.is_file() and not entry.is_symlink() else None)
    return found


class LoadTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="brand-load-")
        self.state = Path(self.tmp.name) / "state"
        self.state.mkdir()

    def tearDown(self):
        self.tmp.cleanup()

    def assertStock(self, brand, reason=None, status="invalid"):
        self.assertEqual(brand.status, status)
        self.assertFalse(brand.active)
        self.assertEqual(brand.icons, {})
        self.assertIsNone(brand.fingerprint)
        self.assertIn(brand.reason, REASONS)
        self.assertNotIn(self.tmp.name, brand.reason)
        if reason is not None:
            self.assertEqual(brand.reason, reason)
        info = brand.describe(STOCK["name"], STOCK["short_name"])
        self.assertEqual((info["name"], info["short_name"], info["active"]), (STOCK["name"], STOCK["short_name"], False))
        body = (WEB / "index.html").read_bytes()
        self.assertEqual(brand.render("index.html", body), body)

    def test_no_profile_is_the_stock_look(self):
        self.assertStock(branding.load(self.state), branding.ABSENT, "absent")
        self.assertStock(branding.load(self.state / "missing"), branding.ABSENT, "absent")
        (self.state / "branding").mkdir()
        (self.state / "branding" / "icon-192.png").write_bytes(png(192))
        self.assertStock(branding.load(self.state), branding.ABSENT, "absent")

    def test_valid_profile_is_one_snapshot(self):
        write_profile(self.state)
        brand = branding.load(self.state)
        self.assertTrue(brand.active)
        self.assertEqual((brand.status, brand.reason, brand.name, brand.short_name),
                         ("active", branding.VALID, "Example", "Example"))
        self.assertEqual(brand.icons, {"icon-192.png": png(192), "icon-512.png": png(512)})
        self.assertRegex(brand.fingerprint, r"^[0-9a-f]{12}$")
        self.assertEqual(brand.describe("stock", "stock"), {
            "active": True, "status": "active", "name": "Example", "short_name": "Example",
            "reason": branding.VALID, "fingerprint": brand.fingerprint})
        # Changing any byte of the profile changes the versioned icon URLs.
        write_profile(self.state, icons={"icon-512.png": png(512, color=2)})
        self.assertNotEqual(branding.load(self.state).fingerprint, brand.fingerprint)

    def test_accepted_names_and_png_variants(self):
        names = ("A", "Ünïcødé Teäm", "Tom & \"Jerry's\"", "x" * 45, "Office 365 · Ops")
        for name in names:
            with self.subTest(name=name):
                write_profile(self.state, {"schema": 1, "name": name, "short_name": name[:15]})
                self.assertEqual(branding.load(self.state).name, name)
        variants = {
            "interlaced": dict(interlace=1), "palette": dict(color=3, depth=8, palette=4),
            "1-bit palette": dict(color=3, depth=1, palette=2), "grey 16": dict(color=0, depth=16),
            "grey alpha": dict(color=4), "rgb 16": dict(color=2, depth=16),
            "ancillary": dict(extra=[(b"tEXt", b"Comment\x00neutral"), (b"pHYs", b"\x00" * 9)]),
        }
        for label, options in variants.items():
            with self.subTest(png=label):
                write_profile(self.state, icons={"icon-192.png": png(192, **options), "icon-512.png": png(512, **options)})
                self.assertTrue(branding.load(self.state).active, branding.load(self.state).reason)

    def test_invalid_profiles_fall_back_as_a_unit(self):
        cases = {
            "not json": (b"{", "brand.json is not valid JSON"),
            "byte order mark": (b"\xef\xbb\xbf" + json.dumps(PROFILE).encode(), "brand.json is not valid JSON"),
            "latin-1": ('{"schema":1,"name":"Caf\xe9","short_name":"x"}'.encode("latin-1"), "brand.json is not UTF-8"),
            "array": (b"[]", "brand.json is not a JSON object"),
            "extra field": ({**PROFILE, "theme": "#000"}, "brand.json fields must be exactly schema, name and short_name"),
            "missing field": ({"schema": 1, "name": "Example"}, "brand.json fields must be exactly schema, name and short_name"),
            "repeated field": (b'{"schema":1,"name":"A","name":"B","short_name":"C"}', "brand.json repeats a field"),
            "schema 2": ({**PROFILE, "schema": 2}, "unsupported brand schema"),
            "schema text": ({**PROFILE, "schema": "1"}, "unsupported brand schema"),
            "schema true": ({**PROFILE, "schema": True}, "unsupported brand schema"),
            "schema float": (b'{"schema":1.0,"name":"A","short_name":"B"}', "unsupported brand schema"),
            "NaN": (b'{"schema":NaN,"name":"A","short_name":"B"}', "brand.json is not valid JSON"),
            "deep nesting": (b'{"schema":' + b"[" * 100000 + b"]" * 100000 + b',"name":"A","short_name":"B"}', None),
            "too large": (json.dumps({**PROFILE, "name": "x" * 5000}).encode(), "brand.json is too large"),
        }
        name_reason = "name must be plain text of 1 to 45 characters"
        for label, value in {
            "empty": "", "too long": "x" * 46, "number": 7, "null": None, "leading space": " Example",
            "trailing space": "Example ", "double space": "Ex  ample", "newline": "Ex\nample", "tab": "Ex\tample",
            "markup": "<b>Example</b>", "script": "<script>x</script>", "bidi override": "Ex‮elpmaxe",
            "zero width": "Ex​ample", "no-break space": "Ex ample", "line separator": "Ex\u2028ample",
            "private use": "Ex", "not NFC": "Café", "control": "Ex\x07ample",
        }.items():
            cases["name " + label] = ({**PROFILE, "name": value}, name_reason)
        cases["short name too long"] = ({**PROFILE, "short_name": "x" * 16},
                                        "short_name must be plain text of 1 to 15 characters")
        for label, (profile, reason) in cases.items():
            with self.subTest(case=label):
                raw = profile if isinstance(profile, bytes) else json.dumps(profile).encode("utf-8")
                write_profile(self.state, raw=raw)
                self.assertStock(branding.load(self.state), reason)

    def test_invalid_icons_fall_back_as_a_unit(self):
        good = png(192)
        iend = good.rindex(b"IEND") - 4
        bad_crc = bytearray(good)
        bad_crc[20] ^= 1
        cases = {
            "wrong size": png(512),
            "not square": png(192, height=191),
            "svg": b'<svg xmlns="http://www.w3.org/2000/svg"></svg>',
            "html": b"<!doctype html><script>alert(1)</script>",
            "jpeg": b"\xff\xd8\xff\xe0" + b"\x00" * 64,
            "empty": b"",
            "signature only": branding.PNG_SIGNATURE,
            "truncated": good[:-5],
            "bad crc": bytes(bad_crc),
            "trailing bytes": good + b"<script>",
            "no IEND": good[:iend],
            "animated": png(192, extra=[(b"acTL", b"\x00\x00\x00\x01\x00\x00\x00\x00")]),
            "unknown critical": png(192, extra=[(b"ABCD", b"")]),
            "palette without PLTE": png(192, color=3),
            "PLTE in grey": png(192, color=0, palette=1),
            "palette too large": png(192, color=3, depth=1, palette=3),
            "bad depth": png(192, color=2, depth=4),
            "short pixels": png(192, rows=b"\x00" * 10),
            "extra pixels": png(192, rows=b"\x00" * (193 * 769)),
            "bad filter": png(192, rows=b"\x05" + b"\x00" * (192 * 769 - 1)),
            "not zlib": png(192, idat=b"not compressed"),
            "zlib trailer missing": png(192, idat=zlib.compress(b"\x00" * (192 * 769))[:-4]),
            "too large": png(192, extra=[(b"tEXt", b"x" * branding.ICON_LIMIT)]),
        }
        for label, data in cases.items():
            with self.subTest(case=label):
                write_profile(self.state, icons={"icon-192.png": data, "icon-512.png": png(512)})
                expected = "icon-192.png is too large" if label == "too large" else "icon-192.png is not a valid 192x192 PNG"
                self.assertStock(branding.load(self.state), expected)
        folder = write_profile(self.state)
        (folder / "icon-512.png").unlink()
        self.assertStock(branding.load(self.state), "icon-512.png missing")

    def test_links_and_special_files_are_refused(self):
        outside = Path(self.tmp.name) / "outside"
        write_profile(outside)
        for name in ("brand.json", "icon-192.png", "icon-512.png"):
            with self.subTest(link=name):
                shutil.rmtree(self.state / "branding", ignore_errors=True)
                folder = write_profile(self.state)
                (folder / name).unlink()
                (folder / name).symlink_to(outside / "branding" / name)
                self.assertStock(branding.load(self.state), "%s is a link" % name)
        shutil.rmtree(folder)
        (self.state / "branding").symlink_to(outside / "branding")
        self.assertStock(branding.load(self.state), "branding is not a folder")
        (self.state / "branding").unlink()
        (self.state / "branding").write_text("not a folder")
        self.assertStock(branding.load(self.state), "branding is not a folder")
        (self.state / "branding").unlink()
        folder = write_profile(self.state)
        (folder / "brand.json").unlink()
        (folder / "brand.json").mkdir()
        self.assertStock(branding.load(self.state), "brand.json is not a regular file")
        (folder / "brand.json").rmdir()
        os.mkfifo(folder / "brand.json")   # never opened, so loading cannot block
        self.assertStock(branding.load(self.state), "brand.json is not a regular file")

    @unittest.skipIf(os.geteuid() == 0, "root reads any file")
    def test_unreadable_file_is_refused(self):
        folder = write_profile(self.state)
        (folder / "icon-512.png").chmod(0)
        try:
            self.assertStock(branding.load(self.state), "icon-512.png unreadable")
        finally:
            (folder / "icon-512.png").chmod(stat.S_IRUSR | stat.S_IWUSR)

    @unittest.skipIf(os.geteuid() == 0, "root reads any folder")
    def test_unreadable_folder_is_invalid(self):
        folder = write_profile(self.state)
        folder.chmod(0o000)
        try:
            self.assertStock(branding.load(self.state), "brand profile unreadable")
        finally:
            folder.chmod(0o700)

    def test_replacement_during_load_retries_then_falls_back(self):
        folder = write_profile(self.state)
        real_read = branding._read
        calls = []

        def replace_once(dir_fd, label, limit):
            result = real_read(dir_fd, label, limit)
            if label == "icon-512.png" and not calls:
                calls.append(label)   # an installer swaps the profile while we read it
                new = folder / "brand.json.new"
                new.write_text(json.dumps({**PROFILE, "name": "Replaced"}))
                os.replace(new, folder / "brand.json")
            return result

        with mock.patch.object(branding, "_read", replace_once):
            brand = branding.load(self.state)
        self.assertTrue(brand.active)
        self.assertEqual(brand.name, "Replaced")   # the second, consistent read

        def always_replace(dir_fd, label, limit):
            result = real_read(dir_fd, label, limit)
            if label == "icon-512.png":   # every attempt sees a different icon-192.png
                calls.append(label)
                (folder / "icon-192.png").write_bytes(png(192, color=2 if len(calls) % 2 else 6))
            return result

        with mock.patch.object(branding, "_read", always_replace):
            self.assertStock(branding.load(self.state), "brand profile changed while loading; restart the app")

    def test_unexpected_errors_still_leave_a_usable_app(self):
        write_profile(self.state)
        with mock.patch.object(branding.os, "lstat", side_effect=RuntimeError("boom /private/path")):
            self.assertStock(branding.load(self.state), "brand profile unreadable")

    def test_loading_writes_nothing(self):
        write_profile(self.state)
        (self.state / "state.v2.json").write_text("{}")
        before = tree(self.state)
        branding.load(self.state)
        branding.load(self.state / "missing")
        self.assertEqual(tree(self.state), before)
        self.assertFalse((self.state / "missing").exists())


class ServerTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="brand-server-")
        self.state = Path(self.tmp.name) / "state"
        self.servers = []

    def tearDown(self):
        for server in self.servers:
            server.shutdown()
            server.server_close()
        self.tmp.cleanup()

    def start(self):
        store = agents_map.Store(str(self.state))
        server = agents_map.MapServer(0, demo.collect, store, demo_mode=True)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.servers.append(server)
        return server

    def get(self, server, path, method="GET", headers=None):
        connection = http.client.HTTPConnection("127.0.0.1", server.server_address[1], timeout=10)
        try:
            connection.request(method, path, headers=headers or {})
            response = connection.getresponse()
            return response.status, dict(response.getheaders()), response.read()
        finally:
            connection.close()

    def stock_page(self, server, name):
        body = (WEB / name).read_bytes()
        if name == "index.html":
            meta = '<meta name="agents-map-token" content="%s">' % server.send_token
            meta += '<meta name="agents-map-page" content="%s">' % server.page_mark
            body = body.replace(b"</head>", meta.encode("ascii") + b"</head>", 1)
        return body

    def assertStockServer(self, server, status="absent"):
        for path, name in (("/", "index.html"), ("/roadmap", "roadmap.html"), ("/static/app.webmanifest", "app.webmanifest")):
            with self.subTest(path=path):
                self.assertEqual(self.get(server, path)[2], self.stock_page(server, name))
        for path in ("/static/brand/icon-192.png", "/static/brand/icon-512.png"):
            self.assertEqual(self.get(server, path)[0], 404)
        info = json.loads(self.get(server, "/api/brand")[2])
        self.assertEqual((info["active"], info["status"], info["name"], info["short_name"]),
                         (False, status, STOCK["name"], STOCK["short_name"]))

    def test_without_a_profile_every_page_is_unchanged(self):
        server = self.start()
        self.assertStockServer(server)
        self.assertIn(branding.FIRST_RUN_STOCK.decode(), self.get(server, "/")[2].decode("utf-8"))

    def test_branded_copy_replaces_only_product_wording(self):
        # The replaced first-run text must exist as shipped, or the branded page would keep it.
        self.assertEqual((WEB / "index.html").read_bytes().count(branding.FIRST_RUN_STOCK), 1)
        # The Folders panel picks its empty text by the brand mark, which only a branded page has.
        panels = (WEB / "panels.js").read_text(encoding="utf-8")
        self.assertIn("document.getElementById('bar-brand')", panels)
        self.assertIn("'No folders yet. Add the folder where your agents work.'", panels)
        self.assertIn("'No folders yet. Add one that holds your minibrains.'", panels)
        self.assertNotIn('id="bar-brand"', (WEB / "index.html").read_text(encoding="utf-8"))

    def test_invalid_profile_serves_the_stock_pages(self):
        write_profile(self.state, {**PROFILE, "name": "<img src=x onerror=alert(1)>"})
        server = self.start()
        self.assertStockServer(server, "invalid")
        self.assertEqual(json.loads(self.get(server, "/api/brand")[2])["reason"],
                         "name must be plain text of 1 to 45 characters")

    def test_profile_brands_pages_manifest_and_icons(self):
        write_profile(self.state)
        server = self.start()
        version = server.brand.fingerprint
        small, large = "/static/brand/icon-192.png?v=" + version, "/static/brand/icon-512.png?v=" + version
        page = self.get(server, "/")[2].decode("utf-8")
        self.assertIn("<title>minibrain Map</title>", page)
        self.assertIn('<link rel="icon" href="%s" type="image/png" sizes="192x192">' % small, page)
        self.assertIn('<link rel="apple-touch-icon" href="%s">' % small, page)
        self.assertNotIn("/static/icon.svg", page)
        self.assertIn('<div id="bar-left"><span id="bar-brand" hidden><img src="%s" alt="" width="20" height="20">'
                      '<span id="bar-brand-name">Example</span></span>' % small, page)
        self.assertIn('<div id="first-run" hidden><div id="first-run-brand" hidden><img src="%s" alt="" width="72" height="72">'
                      '<span>Example</span></div>' % large, page)
        self.assertIn(branding.FIRST_RUN_BRANDED.decode(), page)
        self.assertNotIn("minibrain", page.split('id="first-run"')[1].split("</div>", 2)[1])
        self.assertIn('<meta name="agents-map-token" content="%s">' % server.send_token, page)
        self.assertIn('<link rel="manifest" href="/static/app.webmanifest">', page)
        # Functional labels and the rest of the page stay as shipped.
        stock = self.stock_page(server, "index.html").decode("utf-8")
        self.assertEqual(page.count("minibrain Map"), stock.count("minibrain Map"))
        self.assertEqual(page.count("Roadmap"), stock.count("Roadmap"))
        roadmap = self.get(server, "/roadmap/anything")[2].decode("utf-8")
        self.assertIn("<title>Roadmap</title>", roadmap)
        self.assertIn('<link rel="icon" href="%s"' % small, roadmap)
        status, headers, body = self.get(server, "/static/app.webmanifest")
        self.assertEqual((status, headers["Content-Type"]), (200, "application/manifest+json"))
        manifest = json.loads(body)
        self.assertEqual({key: value for key, value in manifest.items() if key not in ("name", "short_name", "icons")},
                         {key: value for key, value in STOCK.items() if key not in ("name", "short_name", "icons")})
        self.assertEqual((manifest["name"], manifest["short_name"]), ("Example", "Example"))
        self.assertEqual(manifest["icons"], [{"src": small, "sizes": "192x192", "type": "image/png"},
                                             {"src": large, "sizes": "512x512", "type": "image/png"}])
        for path, data in ((small, png(192)), (large, png(512)), ("/static/brand/icon-512.png", png(512))):
            status, headers, body = self.get(server, path)
            self.assertEqual((status, headers["Content-Type"], body), (200, "image/png", data))
            self.assertEqual(headers["X-Content-Type-Options"], "nosniff")
            self.assertIn("default-src 'none'", headers["Content-Security-Policy"])
        self.assertEqual(self.get(server, small, "HEAD")[0], 200)
        for path in ("/static/brand/brand.json", "/static/brand/../brand.json", "/static/brand/icon-192.png/x",
                     "/static/brand/", "/static/brand/icon.svg"):
            self.assertEqual(self.get(server, path)[0], 404, path)
        self.assertEqual(json.loads(self.get(server, "/api/brand")[2]), {
            "active": True, "status": "active", "name": "Example", "short_name": "Example",
            "reason": branding.VALID, "fingerprint": version})
        # Other page files are served byte for byte.
        for name in ("map.css", "main.js", "icon.svg", "icon-192.png"):
            self.assertEqual(self.get(server, "/static/" + name)[2], (WEB / name).read_bytes())

    def test_names_are_escaped_in_pages_and_exact_in_the_manifest(self):
        name = "Tom & \"Jerry's\""
        write_profile(self.state, {"schema": 1, "name": name, "short_name": "T&J"})
        server = self.start()
        page = self.get(server, "/")[2].decode("utf-8")
        for path in ("/", "/roadmap"):
            html = self.get(server, path)[2].decode("utf-8")
            self.assertIn('<meta name="agents-map-brand" content="Tom &amp; &quot;Jerry&#x27;s&quot;">',
                          html.split("</head>")[0])
        self.assertIn('<span id="bar-brand-name">T&amp;J</span>', page)
        self.assertNotIn(name, page)
        manifest = json.loads(self.get(server, "/static/app.webmanifest")[2])
        self.assertEqual((manifest["name"], manifest["short_name"]), (name, "T&J"))

    def test_a_running_app_keeps_its_snapshot_until_restarted(self):
        folder = write_profile(self.state)
        server = self.start()
        write_profile(self.state, {**PROFILE, "name": "Changed"}, icons={"icon-192.png": png(192, color=2)})
        self.assertIn('<meta name="agents-map-brand" content="Example">', self.get(server, "/")[2].decode("utf-8"))
        self.assertEqual(self.get(server, "/static/brand/icon-192.png")[2], png(192))
        shutil.rmtree(folder)
        self.assertEqual(self.get(server, "/static/brand/icon-192.png")[2], png(192))
        restarted = self.start()
        self.assertStockServer(restarted)

    def test_stock_branded_stock_keeps_every_saved_setting(self):
        server = self.start()
        arrangement = json.loads(self.get(server, "/api/arrangement")[2])
        before = {name: data for name, (_, _, data) in tree(self.state).items()}
        server.shutdown()
        server.server_close()
        self.servers.remove(server)
        folder = write_profile(self.state)
        branded = self.start()
        self.assertTrue(branded.brand.active)
        self.assertEqual(json.loads(self.get(branded, "/api/arrangement")[2]), arrangement)
        shutil.rmtree(folder)
        after = {name: data for name, (_, _, data) in tree(self.state).items()}
        self.assertEqual(after, before)
        self.assertStockServer(self.start())

    def test_journeys_shell_carries_the_brand(self):
        self.state.mkdir(parents=True)
        (self.state / "journeys.json").write_text(json.dumps({"version": 1, "maps": []}))
        write_profile(self.state)
        server = self.start()
        self.assertIsNotNone(server.journeys)
        page = self.get(server, "/journeys")[2].decode("utf-8")
        self.assertIn("<title>minibrain Map</title>", page)
        self.assertIn('<span id="bar-brand" hidden>', page)
        self.assertIn('src="/journeys/switcher.js"', page)

        embedded = self.get(server, "/journeys/embedded")[2].decode("utf-8")
        self.assertIn("<title>Journeys</title>", embedded)
        self.assertIn('<meta name="agents-map-brand" content="Example">', embedded.split("</head>")[0])
        self.assertIn('<header class="j-app-bar"><span id="bar-brand" hidden>', embedded)
        self.assertIn('<link rel="icon" href="/static/brand/icon-192.png?v=', embedded)

    def test_brand_icons_are_same_origin(self):
        write_profile(self.state)
        server = self.start()
        path = "/static/brand/icon-192.png"
        self.assertEqual(self.get(server, path, headers={"Sec-Fetch-Site": "cross-site"})[0], 403)
        for request in ({}, {"Sec-Fetch-Site": "same-origin"}):
            with self.subTest(request=request):
                status, headers, _ = self.get(server, path, headers=request)
                self.assertEqual(status, 200)
                self.assertEqual(headers["Cross-Origin-Resource-Policy"], "same-origin")
                self.assertEqual(headers["Content-Security-Policy"],
                                 "default-src 'none'; frame-ancestors 'none'; sandbox")

    def test_page_refusals_still_apply(self):
        write_profile(self.state)
        server = self.start()
        connection = http.client.HTTPConnection("127.0.0.1", server.server_address[1], timeout=10)
        try:
            connection.request("GET", "/static/brand/icon-192.png", headers={"Host": "attacker.example:80"})
            self.assertEqual(connection.getresponse().status, 403)
        finally:
            connection.close()


SWITCHER_HARNESS = r"""
import {readFileSync} from 'node:fs';
const [switcher, brand, start, obscured] = process.argv.slice(-4);
let stored = obscured;
globalThis.localStorage = {getItem: () => stored};
const attributes = new Set();
const listeners = {};
const frameMasks = [];
const node = () => ({children: [], dataset: {}, style: {}, classList: {toggle() {}}, setAttribute() {}, append() {},
                     prepend() {}, addEventListener() {}, dispatchEvent(event) {
                       if (event.type === 'journeys-obfuscate-change') frameMasks.push(event.detail.obfuscate);
                     }, focus() {}});
const elements = {};
globalThis.document = {title: 'minibrain Map', querySelector: () => brand ? {content: brand} : null,
                       createElement: node, getElementById: id => (elements[id] ??= node()),
                       body: {children: [], append() {}}, documentElement: {classList: {toggle() {}},
                         hasAttribute: name => attributes.has(name),
                         setAttribute: name => attributes.add(name)}, addEventListener() {}};
globalThis.location = {pathname: start, search: '', hash: ''};
globalThis.history = {pushState(state, unused, url) { location.pathname = url; }};
globalThis.window = {addEventListener(type, fn) { listeners[type] = fn; }, dispatchEvent() {}};
console.error = () => {};   // the stubbed page cannot load main.js
globalThis.holdsReload = globalThis.holdsWritten = globalThis.keepsPlace = globalThis.placeOf = globalThis.watchPage = () => null;
const source = readFileSync(switcher, 'utf8').replace(/^import .*;$/m, '');
await import('data:text/javascript,' + encodeURIComponent(source));
const titles = [], masks = [];
function record() {
  titles.push(document.title);
  masks.push(attributes.has('data-obfuscate'));
}
record();
for (const path of start === '/' ? ['/journeys', '/'] : ['/', '/journeys']) {
  location.pathname = path;
  listeners.popstate();
  record();
}
if (obscured === 'true') {
  const key = 'agents-map.obfuscate.v1';
  for (const [value, eventKey] of [['false', key], [null, null]]) {
    stored = value;
    listeners.storage({key: eventKey});
    record();
  }
  attributes.delete('data-obfuscate');
  listeners['agents-obfuscate-change']();
  record();
  stored = 'true';
  listeners.storage({key});
  record();
}
console.log(JSON.stringify({titles, masks, frameMasks}));
"""


@unittest.skipUnless(shutil.which("node"), "Node.js runs the Journeys switcher")
class JourneysTitleTests(unittest.TestCase):
    """The Journeys view switcher retitles the page on load and on every switch."""

    def run_switcher(self, brand, start, obscured="false"):
        result = subprocess.run(["node", "--input-type=module", "-e", SWITCHER_HARNESS, "--",
                                 str(APP / "journeys/web/switcher.js"), brand, start, obscured],
                                capture_output=True, text=True, timeout=30)
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def titles(self, brand, start):
        return self.run_switcher(brand, start)["titles"]

    def test_stock_titles_are_unchanged(self):
        self.assertEqual(self.titles("", "/"), ["minibrain Map", "Journeys", "minibrain Map"])
        self.assertEqual(self.titles("", "/journeys"), ["Journeys", "minibrain Map", "Journeys"])

    def test_obfuscation_stays_on_until_explicit_local_opt_out(self):
        for brand in ("", "Example"):
            with self.subTest(brand=brand):
                restored = "Journeys · Example" if brand else "Journeys"
                self.assertEqual(self.run_switcher(brand, "/journeys", "true"), {
                    "titles": ["Journeys", "minibrain Map", "Journeys", "Journeys", "Journeys", restored, "Journeys"],
                    "masks": [True, True, True, True, True, False, True],
                    "frameMasks": [False],
                })

    def test_brand_suffix_survives_load_and_every_switch(self):
        brand = 'Tom & "Jerry\'s"'
        agents, journeys = "minibrain Map · " + brand, "Journeys · " + brand
        self.assertEqual(self.titles(brand, "/"), [agents, journeys, agents])
        self.assertEqual(self.titles(brand, "/journeys"), [journeys, agents, journeys])


VIEW_PRIVACY_HARNESS = r"""
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const [file, title, brand, initial, inheritance, sentFile] = process.argv.slice(-6);
const key = 'agents-map.obfuscate.v1';
const attribute = 'data-obfuscate';
let stored = JSON.parse(initial);
const inherited = inheritance === 'true';
const noop = () => {};
const localStorage = {getItem: name => name === key ? stored : null};
const node = () => ({
  listeners: {}, hidden: true, children: [], dataset: {}, classList: {toggle: noop}, style: {setProperty: noop},
  setAttribute: noop, getAttribute: noop, append: noop, replaceChildren: noop, querySelectorAll: () => [],
  addEventListener(type, fn) { this.listeners[type] = fn; },
});
const nodes = new Map();
const $ = id => {
  if (!brand && ['bar-brand', 'first-run-brand'].includes(id)) return null;
  if (!nodes.has(id)) nodes.set(id, node());
  return nodes.get(id);
};
const attributes = new Set();
if (inherited && title === 'minibrain Map') attributes.add(attribute);
const root = Object.assign(node(), {
  hasAttribute: name => attributes.has(name),
  toggleAttribute: (name, enabled) => enabled ? attributes.add(name) : attributes.delete(name),
});
const document = Object.assign(node(), {
  title, documentElement: root, getElementById: $, createElement: node, body: node(),
  querySelector: selector => selector.includes('agents-map-brand') ? brand && {content: brand} :
    selector.includes('agents-map-token') ? {content: ''} : null,
});
const listeners = [];
const addEventListener = (type, fn) => { if (type === 'storage') listeners.push(fn); };
const frameListeners = {};
const frameElement = title === 'Journeys' ? {
  ownerDocument: {documentElement: {hasAttribute: name => name === attribute && inherited}},
  dataset: {}, addEventListener: (type, fn) => { frameListeners[type] = fn; },
} : undefined;
const changes = [];
const window = {
  addEventListener, setInterval: noop, matchMedia: node, frameElement,
  dispatchEvent(event) {
    if (event.type === 'agents-obfuscate-change') changes.push(root.hasAttribute(attribute));
  },
};
const location = new URL('http://localhost/');
const app = {ui: {}};
let roadmapMasked, sentAvailable, attachSent;
const deps = {
  $, app, textSize: () => '100',
  store: (_, name, value) => {
    if (name === key && value !== undefined) stored = JSON.stringify(value);
    return JSON.parse(localStorage.getItem(name));
  },
  boot: async () => {},
  attachSent(button, available) {
    sentAvailable = available;
    return attachSent(button, available);
  },
  mountRoadmap: (_, opts) => {
    roadmapMasked = opts.obfuscate;
    return {setObfuscate: value => { roadmapMasked = value; }};
  },
};
const load = path => {
  const code = readFileSync(path, 'utf8')
    .replace(/^import \{([^}]+)\} from .*;$/gm, (_, names) => 'const {' + names + '} = deps;')
    .replace(/^export /gm, '');
  for (const match of code.matchAll(/^const \{([^}]+)\} = deps;$/gm)) {
    for (const name of match[1].split(',').map(name => name.trim())) deps[name] ??= noop;
  }
  return code;
};
({attachSent} = eval(load(sentFile) + '\n({attachSent})'));
const source = load(file);
const ResizeObserver = class { observe() {} };
const MutationObserver = class { observe() {} };
const workProbe = title === 'Journeys' ? '\ndoc = {id: "fixture"}; updateWork(); return privateWork;' : '';
const privateWork = await eval('(async () => {\n' + source + workProbe + '\n})()');
function assertMasked(masked) {
  assert.equal(root.hasAttribute(attribute), masked);
  assert.equal(document.title, !masked && brand ? title + ' · ' + brand : title);
  if (title === 'Roadmap') assert.equal(roadmapMasked, masked);
  else {
    if (title !== 'minibrain Map') assert.equal($('btn-sent').hidden, masked);
    if (brand) assert.equal($('bar-brand').hidden, masked);
  }
  if (title === 'minibrain Map') {
    assert.equal(app.ui.obfuscate, masked);
    if (brand) assert.equal($('first-run-brand').hidden, masked);
  }
  if (privateWork) {
    assert.equal(privateWork(), !masked);
    assert.equal(sentAvailable(), !masked);
  }
}
const initiallyMasked = stored === 'true' || inherited;
assertMasked(initiallyMasked);
for (const [value, eventKey] of [['true', key], ['false', key], [null, null]]) {
  stored = value;
  for (const listener of listeners) listener({key: eventKey});
  assertMasked(true);
}
if (title === 'minibrain Map') {
  const option = $('opt-obfuscate');
  option.checked = false;
  option.listeners.change();
  assert.equal(changes.at(-1), false);
  assert.equal(stored, 'false');
  assertMasked(false);
}
if (frameElement) {
  frameListeners['journeys-obfuscate-change']({detail: {obfuscate: false}});
  assertMasked(false);
}
"""


@unittest.skipUnless(shutil.which("node"), "Node.js runs the view scripts")
class ViewPrivacyTests(unittest.TestCase):
    def test_storage_can_mask_each_view_but_cannot_unmask_it(self):
        for script, title in (("web/main.js", "minibrain Map"), ("web/roadmap_page.js", "Roadmap"),
                              ("journeys/web/journeys.js", "Journeys")):
            starts = [("false", False), ("true", False)]
            if title != "Roadmap":
                starts.extend([("false", True), (None, True)])
            for brand in ("", "Example"):
                for initial, inherited in starts:
                    with self.subTest(script=script, brand=brand, initial=initial, inherited=inherited):
                        result = subprocess.run(
                            ["node", "--input-type=module", "-e", VIEW_PRIVACY_HARNESS, "--",
                             str(APP / script), title, brand, json.dumps(initial), json.dumps(inherited),
                             str(WEB / "sent.js")],
                            capture_output=True, text=True, timeout=30)
                        self.assertEqual(result.returncode, 0, result.stderr)


class StatusCommandTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="brand-cli-")
        self.home = Path(self.tmp.name) / "home"
        self.home.mkdir()
        self.state = Path(self.tmp.name) / "state"

    def tearDown(self):
        self.tmp.cleanup()

    def run_app(self, *args):
        return subprocess.run([sys.executable, "-B", str(APP / "agents_map.py"), *args], capture_output=True, text=True,
                              timeout=30, env={**os.environ, "HOME": str(self.home)})

    def status(self, *args):
        result = self.run_app("--brand-status", *args)
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def test_reports_absent_active_and_invalid_profiles(self):
        absent = self.status("--state-dir", str(self.state))
        self.assertEqual(absent, {"active": False, "status": "absent", "name": STOCK["name"],
                                  "short_name": STOCK["short_name"], "reason": branding.ABSENT, "fingerprint": None})
        self.assertFalse(self.state.exists())   # a check creates nothing
        write_profile(self.state)
        active = self.status("--state-dir", str(self.state))
        self.assertEqual({key: active[key] for key in ("active", "status", "name", "short_name", "reason")},
                         {"active": True, "status": "active", "name": "Example", "short_name": "Example",
                          "reason": branding.VALID})
        self.assertEqual(active["fingerprint"], branding.load(self.state).fingerprint)
        write_profile(self.state, icons={"icon-512.png": b"<svg/>"})
        invalid = self.status("--state-dir", str(self.state))
        self.assertEqual((invalid["active"], invalid["status"], invalid["reason"], invalid["name"]),
                         (False, "invalid", "icon-512.png is not a valid 512x512 PNG", STOCK["name"]))
        self.assertNotIn(self.tmp.name, json.dumps(invalid))

    def test_default_state_folder_follows_home(self):
        self.assertEqual(self.status()["status"], "absent")
        write_profile(self.home / "Library" / "Application Support" / "minibrain")
        self.assertEqual(self.status()["name"], "Example")

    def test_refuses_other_modes_and_app_folder_state(self):
        for extra in (["--demo"], ["--json"], ["--check-collections"], ["--version"], ["--list-folders"],
                      ["--login-item", "off"], ["--register", str(self.state), "--brain", str(self.state)]):
            with self.subTest(extra=extra):
                result = self.run_app("--brand-status", *extra)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, "")
        result = self.run_app("--brand-status", "--state-dir", str(APP / "web"))
        self.assertNotEqual(result.returncode, 0)


if __name__ == "__main__":
    unittest.main()
