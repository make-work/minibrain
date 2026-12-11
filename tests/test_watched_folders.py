"""Watched folders: brains found under folders the user added, without RepoPrompt CE.

Structural checks on temporary trees of sample brains. The system folder chooser and
Reveal are exercised with the system command replaced, never run.
"""

import http.client
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest import mock


ROOT = Path(__file__).resolve().parents[1]
APP = ROOT / "plugins" / "app"

agents_map = folders = tasks = None


def setUpModule():
    """Import the app's modules from their folder without leaving bytecode in the bundle."""
    global agents_map, folders, tasks
    previous = sys.dont_write_bytecode
    sys.dont_write_bytecode = True
    sys.path.insert(0, str(APP))
    try:
        import agents_map as app_module
        import tasks as tasks_module
        from sources import folders as folders_module
    finally:
        sys.dont_write_bytecode = previous
    agents_map, folders, tasks = app_module, folders_module, tasks_module


def tearDownModule():
    sys.path.remove(str(APP))


def brain(path, version="0.10.7", records=None, control=False):
    """A sample brain: a version marker (or the three control files) and collection records."""
    path.mkdir(parents=True, exist_ok=True)
    if version:
        (path / ".minibrain-version").write_text(version + "\n")
    if control:
        for name in ("AGENTS.md", "MEMORY.md", "MAP.md"):
            (path / name).write_text("# " + name + "\n")
    for relative, text in (records or {}).items():
        target = path / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text)
    return path


TASK = "# Approve the cover\n- state: awaiting-user\n- now: Printing is on hold\n"


class Tree(unittest.TestCase):
    """A temporary state folder, an empty RepoPrompt data folder and one watched folder."""

    def setUp(self):
        folders.forget()
        tmp = tempfile.TemporaryDirectory(prefix="minibrain-watch-")
        self.addCleanup(tmp.cleanup)
        self.addCleanup(folders.forget)
        self.root = Path(os.path.realpath(tmp.name))
        self.state = self.root / "state"
        self.rp = self.root / "rp"
        self.watch = self.root / "watch"
        for folder in (self.state, self.rp, self.watch):
            folder.mkdir()
        self.file = str(self.state / "folders.json")

    def found(self, *watched):
        return folders.scan([str(path) for path in (watched or (self.watch,))])

    def names(self, *watched):
        return [item.name for item in self.found(*watched).brains]

    def sources(self):
        return agents_map.Sources(str(self.rp), self.file)

    def graph(self, registry=None):
        return agents_map.graph_document(self.sources(), True, registry=registry)

    def cli(self, *args, **kwargs):
        return subprocess.run(
            [sys.executable, "-B", str(APP / "agents_map.py"), "--state-dir", str(self.state),
             "--app-support", str(self.rp), *args],
            text=True, capture_output=True, timeout=30, **kwargs)


class DiscoveryTests(Tree):
    def test_depth_limit_and_skipped_folders(self):
        brain(self.watch / "one")
        brain(self.watch / "a" / "b" / "c" / "four")
        brain(self.watch / "a" / "b" / "c" / "d" / "five")              # one level too deep
        brain(self.watch / ".hidden" / "dot")
        brain(self.watch / "node_modules" / "package")
        brain(self.watch / "one" / "nested")                            # a brain is searched no further
        (self.watch / "link").symlink_to(brain(self.root / "elsewhere" / "linked"), target_is_directory=True)
        worktree = brain(self.watch / "trees" / "copy")
        (worktree / ".git").write_text("gitdir: /somewhere/repo/.git/worktrees/copy\n")
        submodule = brain(self.watch / "module")
        (submodule / ".git").write_text("gitdir: ../.git/modules/module\n")
        self.assertEqual(self.names(), ["four", "module", "one"])

    def test_a_watched_folder_that_is_a_brain_is_found(self):
        brain(self.watch, records={"collection.tasks/approve.md": TASK})
        result = self.found()
        self.assertEqual([item.path for item in result.brains], [str(self.watch)])
        self.assertEqual(result.folders, ((str(self.watch), None, (str(self.watch),)),))
        self.assertEqual([entry["id"] for entry in folders.entries([(result.brains[0], True)])], ["watch-tasks"])

    def test_brain_rule_is_the_marker_or_the_three_control_files(self):
        brain(self.watch / "marked")
        brain(self.watch / "classic", version=None, control=True)
        partial = brain(self.watch / "partial", version=None)
        (partial / "AGENTS.md").write_text("# Agents\n")
        (partial / "MEMORY.md").write_text("# Memory\n")
        invalid = brain(self.watch / "invalid", version=None)
        (invalid / ".minibrain-version").write_text("not a version\n")
        found = {item.name: item.version for item in self.found().brains}
        self.assertEqual(found, {"classic": None, "marked": "0.10.7"})
        # The RepoPrompt source decides by the same shared rule.
        from sources import brain_version, repoprompt
        self.assertEqual([brain_version(str(self.watch / name))[0] for name in ("marked", "classic", "partial", "invalid")],
                         [True, True, False, False])
        roots = [str(self.watch / name) for name in ("marked", "classic", "partial", "invalid")]
        self.assertEqual([entry["name"] for entry in repoprompt.minibrain_roots(roots)], ["marked", "classic"])

    def test_collections_one_level_down_are_found_for_a_marked_brain(self):
        # Control files and collections in memory/, AGENTS.md and the marker at the root.
        root = brain(self.watch / "portfolio", records={
            "AGENTS.md": "# Agents\n", "memory/MEMORY.md": "# Memory\n",
            "memory/collection.work/task.md": TASK,
            "memory/collection.awaiting-acknowledgment/note.md": "# Note\n- state: awaiting-user\n",
            "collection.tasks/top.md": TASK,
            "memory/deeper/collection.hidden/too-deep.md": TASK,
        })
        item, = self.found().brains
        self.assertEqual(item.collections, (
            ("tasks", str(root / "collection.tasks")),
            ("awaiting-acknowledgment", str(root / "memory" / "collection.awaiting-acknowledgment")),
            ("work", str(root / "memory" / "collection.work")),
        ))

    def test_brains_appear_and_disappear_without_a_restart(self):
        self.assertEqual(self.names(), [])
        new = self.watch / "Agents" / "keeper"
        new.mkdir(parents=True)
        self.assertEqual(self.names(), [])               # a folder alone is not a brain
        (new / ".minibrain-version").write_text("0.10.7\n")
        self.assertEqual(self.names(), ["keeper"])       # the marker written last is seen at the next search
        brain(self.watch / "Agents" / "second")
        self.assertEqual(self.names(), ["keeper", "second"])
        (new / ".minibrain-version").unlink()
        self.assertEqual(self.names(), ["second"])
        # A card appears for a lane first used in an existing brain, and goes with its record.
        record = self.watch / "Agents" / "second" / "collection.tasks" / "task.md"
        record.parent.mkdir()
        record.write_text(TASK + "- lane: Scout\n")
        self.assertEqual(self.found().brains[0].lanes, ("Scout",))
        record.unlink()
        self.assertEqual(self.found().brains[0].lanes, ())

    def test_listings_are_reused_until_their_folder_changes(self):
        brain(self.watch / "Agents" / "keeper", records={"collection.tasks/approve.md": TASK})
        brain(self.watch / "Agents" / "keeper" / "memory", version=None, records={"collection.work/task.md": TASK})
        for path in (self.watch, *(found for found in self.watch.rglob("*") if found.is_dir())):
            os.utime(path, (1_600_000_000, 1_600_000_000))   # settled: not changed in the last moments
        self.assertEqual(self.names(), ["keeper"])
        with mock.patch.object(folders.os, "scandir", side_effect=AssertionError("listed again")):
            self.assertEqual(self.names(), ["keeper"])
            # The time-based safety net lists again even when nothing looks changed.
            with mock.patch.object(folders, "LIST_TTL", 0.0):
                with self.assertRaises(AssertionError):
                    self.names()

    def test_ids_are_stable_and_come_from_the_real_path(self):
        brain(self.watch / "keeper", records={"collection.tasks/a.md": TASK, "collection.tasks/b.md": TASK + "- lane: Scout\n"})
        brain(self.watch / "other" / "keeper")
        script = ("import json, sys\nfrom sources import folders\n"
                  "print(json.dumps([folders.cards(b) for b in folders.scan([sys.argv[1]]).brains]))\n")
        runs = [json.loads(subprocess.run([sys.executable, "-B", "-c", script, str(self.watch)], cwd=APP, text=True,
                                          capture_output=True, timeout=30, check=True).stdout) for _ in range(2)]
        self.assertEqual(runs[0], runs[1])                # a fresh process gives the same ids
        (first, cards), (second, _) = runs[0]
        self.assertNotEqual(first["id"], second["id"])    # same folder name, different path
        ids = [first["id"], second["id"], *(card["id"] for card in cards)]
        self.assertEqual(len(set(ids)), 4)
        for value in ids:
            self.assertRegex(value, agents_map.ID_RE)
        self.assertEqual([(card["name"], card["model"], card["ws"]) for card in cards],
                         [("keeper", "brain", first["id"]), ("Scout", "lane", first["id"])])
        # Reached through a symlinked parent, the brain is the same brain.
        (self.root / "alias").symlink_to(self.watch, target_is_directory=True)
        self.assertEqual(folders.check_folder(str(self.root / "alias" / "keeper")), str(self.watch / "keeper"))

    def test_cards_carry_no_session_state(self):
        brain(self.watch / "keeper", records={"collection.tasks/a.md": TASK})
        window, (card,) = folders.cards(self.found().brains[0])
        self.assertEqual((window["name"], window["brain"], window["minibrain"]),
                         ("keeper", True, [{"name": "keeper", "version": "0.10.7"}]))
        self.assertTrue(card["brain"])
        for key in ("tab", "used", "window", "state_at", "wake", "lane_of", "effort"):
            self.assertIsNone(card[key], key)
        self.assertEqual((card["state"], card["linked"], card["pinned"], card["stale"]), ("none", False, False, False))
        self.assertAlmostEqual(card["last"], (self.watch / "keeper" / "collection.tasks" / "a.md").stat().st_mtime, delta=2)


class MergeTests(Tree):
    def test_starts_and_works_with_no_repoprompt_data(self):
        for args in (("--json",), ("--check-collections",)):
            result = subprocess.run([sys.executable, "-B", str(APP / "agents_map.py"), "--state-dir", str(self.state), *args],
                                    text=True, capture_output=True, timeout=30, env={**os.environ, "HOME": str(self.root)})
            self.assertEqual((result.returncode, result.stderr), (0, ""), result.stdout)
        data = self.graph()
        self.assertEqual((data["windows"], data["agents"], data["links"], data["warnings"]), ([], [], [], []))
        self.assertEqual(data["watch"]["folders"], 0)
        self.assertNotIn("app_running", data)             # no note about an app that is not installed
        # A folder the user named must still exist.
        missing = self.cli("--json", "--app-support", str(self.root / "nowhere"))
        self.assertNotEqual(missing.returncode, 0)

    def test_routes_by_lane_within_the_brain_and_to_its_own_card(self):
        brain(self.watch / "team", records={
            "memory/collection.work/vendor.md": TASK + "- lane: Scout\n",
            "memory/collection.work/plan.md": "# Plan\n- state: in-progress\n- lane: scout\n- needs: vendor\n",
            "memory/collection.work/linked.md": TASK + "- lane: Bridge\n- lane-link: repoprompt-ce://agent/session?session_id=X\n",
            "memory/collection.work/loose.md": TASK,
            "collection.awaiting-acknowledgment/news.md": "# News\n- state: awaiting-user\n- lane: Bridge\n",
            "collection.awaiting-acknowledgment/linked.md":
                "# Linked\n- state: awaiting-user\n- lane-link: repoprompt-ce://agent/session?session_id=X\n",
        })
        brain(self.watch / "solo", records={"collection.tasks/approve.md": TASK + "- lane: Scout\n"})
        folders.add_folder(self.file, str(self.watch))
        data = self.graph()
        cards = {(agent["name"], next(w["name"] for w in data["windows"] if w["id"] == agent["ws"])): agent["id"]
                 for agent in data["agents"]}
        self.assertEqual(sorted(cards), [("Bridge", "team"), ("Scout", "solo"), ("Scout", "team"), ("team", "team")])
        blocks = {block["id"]: block for block in data["collections"]}
        self.assertEqual(sorted(blocks), ["solo-tasks", "team-awaiting-acknowledgment", "team-work"])
        routes = {item["id"]: item["agent"] for item in blocks["team-work"]["items"]}
        self.assertEqual(routes, {"vendor": cards["Scout", "team"], "plan": cards["Scout", "team"],
                                  "linked": cards["Bridge", "team"], "loose": cards["team", "team"]})
        self.assertEqual(blocks["team-work"]["owner_id"], cards["team", "team"])
        self.assertTrue(blocks["team-work"]["has_graph"])
        fyis = blocks["team-awaiting-acknowledgment"]
        self.assertEqual((fyis["role"], fyis["title"]), ("acknowledgment", "team FYIs"))
        self.assertEqual({item["id"]: item["agent"] for item in fyis["items"]},
                         {"news": cards["Bridge", "team"], "linked": cards["team", "team"]})
        # The same lane name in another brain is another card.
        self.assertEqual(blocks["solo-tasks"]["items"][0]["agent"], cards["Scout", "solo"])
        self.assertIsNone(blocks["solo-tasks"]["owner_id"])   # every record names a lane: no card for the brain itself
        self.assertNotIn(str(self.root), json.dumps(data))    # the graph carries no paths
        # Roadmap of a discovered collection, with lanes resolved inside its brain.
        roadmap = agents_map.roadmap_document(str(self.state / "collections.json"), "team-work", self.sources())
        self.assertEqual(roadmap["node_agents"]["plan"], cards["Scout", "team"])
        self.assertEqual((roadmap["open"], roadmap["node_open"]), ({}, {}))   # no chat link for a folder card
        report = agents_map.format_collection_routes(data)
        self.assertIn("solo-tasks (tasks, 1 open: 1 Now): 1 -> Scout (brain solo)", report)
        self.assertIn("1 -> team (brain team)", report)
        self.assertNotIn("B-", report)

    def test_registry_entry_wins_and_ids_stay_unique(self):
        first = brain(self.watch / "keeper", records={"collection.tasks/approve.md": TASK,
                                                       "collection.roadmap/step.md": TASK})
        second = brain(self.watch / "more" / "Keeper", records={"collection.tasks/other.md": TASK})
        outside = self.root / "collection.elsewhere"
        outside.mkdir()
        (outside / "record.md").write_text(TASK)
        registry = self.state / "collections.json"
        registry.write_text(json.dumps({"version": 1, "collections": [
            {"id": "studio-tasks", "collection": str(first / "collection.tasks"), "title": "Studio tasks"},
            {"id": "keeper-roadmap", "collection": str(outside)},
        ]}))
        folders.add_folder(self.file, str(self.watch))
        data = agents_map.graph_document(self.sources(), True, collections_file=str(registry))
        ids = [block["id"] for block in data["collections"]]
        self.assertEqual(ids[:2], ["studio-tasks", "keeper-roadmap"])   # the registry is unchanged and first
        self.assertEqual(len(ids), len(set(ids)))
        self.assertEqual(len(ids), 4)                                   # the registered folder is shown once
        self.assertEqual(sum(block["open"] for block in data["collections"]), 4)
        discovered = ids[2:]
        self.assertTrue(discovered[0].startswith("keeper-roadmap-") and discovered[0] != "keeper-roadmap")
        self.assertEqual(discovered[1], "keeper-tasks")                 # the second brain, lower-cased
        del second

    def test_brain_shown_by_repoprompt_is_not_drawn_twice(self):
        shared = brain(self.watch / "shared", records={"collection.tasks/approve.md": TASK + "- lane: Nobody\n"})
        brain(self.watch / "alone", records={"collection.tasks/approve.md": TASK})
        workspace = "11111111-2222-3333-4444-555555555555"
        (self.rp / "windowSessions.json").write_text(json.dumps({"windows": [
            {"workspaceID": workspace, "workspaceName": "Shared workspace", "primaryRepoPath": str(shared)}]}))
        folders.add_folder(self.file, str(self.watch))
        data = self.graph()
        windows = {window["name"]: window for window in data["windows"]}
        self.assertEqual(sorted(windows), ["Shared workspace", "alone"])
        self.assertEqual(windows["Shared workspace"]["minibrain"][0]["name"], "shared")
        self.assertNotIn("brain", windows["Shared workspace"])
        self.assertEqual([agent["name"] for agent in data["agents"]], ["alone"])
        # Its collections still show, routed by the existing rules: no card of that name, so no agent.
        blocks = {block["id"]: block for block in data["collections"]}
        self.assertEqual(sorted(blocks), ["alone-tasks", "shared-tasks"])
        self.assertIsNone(blocks["shared-tasks"]["items"][0]["agent"])
        self.assertNotIn(str(self.root), json.dumps(data))


class FolderListTests(Tree):
    def test_add_remove_and_invalid_paths(self):
        self.assertEqual(folders.read_folders(self.file), ([], []))
        self.assertEqual(folders.add_folder(self.file, str(self.watch)), (str(self.watch), True))
        before = Path(self.file).read_bytes()
        self.assertEqual(json.loads(before), {"version": 1, "folders": [str(self.watch)]})
        self.assertEqual(folders.add_folder(self.file, str(self.watch) + "/"), (str(self.watch), False))
        self.assertEqual(Path(self.file).read_bytes(), before)
        self.assertEqual(os.listdir(self.state), ["folders.json"])        # no temporary file left behind

        (self.root / "link").symlink_to(self.watch, target_is_directory=True)
        (self.root / "file").write_text("x")
        home = os.path.realpath(os.path.expanduser("~"))
        for bad in ("relative/path", "", str(self.root / "missing"), str(self.root / "link"), str(self.root / "file"),
                    home, os.path.dirname(home), os.sep, "~", None, "bad\0path"):
            with self.subTest(path=bad), self.assertRaises(ValueError) as refused:
                folders.add_folder(self.file, bad)
            self.assertNotIn(str(self.root), str(refused.exception))      # reasons never repeat the path
        self.assertEqual(Path(self.file).read_bytes(), before)

        self.assertFalse(folders.remove_folder(self.file, str(self.root / "missing")))
        self.assertEqual(Path(self.file).read_bytes(), before)
        self.assertTrue(folders.remove_folder(self.file, str(self.watch)))
        self.assertEqual(folders.read_folders(self.file), ([], []))

    def test_unreadable_list_is_reported_and_never_replaced(self):
        for text in ("{", "[]", '{"version": 2, "folders": []}', '{"version": true, "folders": []}'):
            with self.subTest(text=text):
                Path(self.file).write_text(text)
                self.assertEqual(folders.read_folders(self.file), ([], ["Watched folders list is unreadable."]))
                with self.assertRaises(ValueError):
                    folders.add_folder(self.file, str(self.watch))
                self.assertEqual(Path(self.file).read_text(), text)
                self.assertEqual(self.graph()["warnings"], ["Watched folders list is unreadable."])

    def test_a_listed_folder_that_went_away_is_noted_by_name_only(self):
        gone = self.root / "Gone"
        Path(self.file).write_text(json.dumps({"version": 1, "folders": [str(gone), str(self.watch), "relative"]}))
        brain(self.watch / "keeper")
        data = self.graph()
        self.assertEqual(data["warnings"], ["Watched folder 'Gone' was skipped: folder not found."])
        self.assertEqual([window["name"] for window in data["windows"]], ["keeper"])
        self.assertTrue(folders.remove_folder(self.file, str(gone)))       # a missing folder can still be removed


class CommandLineTests(Tree):
    def test_add_and_remove_are_safe_to_repeat(self):
        brain(self.watch / "Agents" / "keeper", records={"collection.tasks/approve.md": TASK})
        self.assertFalse(Path(self.file).exists())
        added = self.cli("--add-folder", str(self.watch))
        self.assertEqual((added.returncode, added.stdout, added.stderr), (0, "Watching %s\n" % self.watch, ""))
        before = Path(self.file).read_bytes()
        again = self.cli("--add-folder", str(self.watch))
        self.assertEqual((again.returncode, again.stdout, again.stderr), (0, "Already watching %s\n" % self.watch, ""))
        self.assertEqual(Path(self.file).read_bytes(), before)
        absent = self.cli("--remove-folder", str(self.root / "never"))
        self.assertEqual((absent.returncode, absent.stdout, absent.stderr),
                         (0, "Not watched: %s\n" % (self.root / "never"), ""))
        self.assertEqual(Path(self.file).read_bytes(), before)

        listed = self.cli("--list-folders")
        self.assertEqual(listed.stdout, "%s\n  keeper (minibrain 0.10.7): Agents/keeper\n" % self.watch)
        routes = self.cli("--check-collections")
        self.assertEqual(routes.returncode, 0, routes.stderr)
        self.assertIn("keeper-tasks (tasks, 1 open: 1 Now): 1 -> keeper (brain keeper)", routes.stdout)
        snapshot = json.loads(self.cli("--json").stdout)
        self.assertEqual([block["id"] for block in snapshot["collections"]], ["keeper-tasks"])

        removed = self.cli("--remove-folder", str(self.watch))
        self.assertEqual((removed.returncode, removed.stdout), (0, "No longer watching %s\n" % self.watch))
        self.assertEqual(self.cli("--list-folders").stdout, "No watched folders.\n")
        refused = self.cli("--add-folder", str(self.root / "missing"))
        self.assertNotEqual(refused.returncode, 0)
        self.assertIn("folder not found", refused.stderr)
        self.assertNotEqual(self.cli("--add-folder", str(self.watch), "--json").returncode, 0)

    def test_state_folder_is_created_for_a_first_add(self):
        fresh = self.root / "new" / "state"
        result = subprocess.run([sys.executable, "-B", str(APP / "agents_map.py"), "--state-dir", str(fresh),
                                 "--add-folder", str(self.watch)], text=True, capture_output=True, timeout=30,
                                env={**os.environ, "HOME": str(self.root / "home")})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads((fresh / "folders.json").read_text())["folders"], [str(self.watch)])

    def test_version_option_prints_the_bundle_version(self):
        result = self.cli("--version")
        self.assertEqual((result.returncode, result.stdout), (0, (APP / "VERSION").read_text()))

    def test_running_app_sees_a_folder_added_from_the_command_line(self):
        brain(self.watch / "keeper", records={"collection.tasks/approve.md": TASK})
        server = subprocess.Popen(
            [sys.executable, "-B", str(APP / "agents_map.py"), "--state-dir", str(self.state), "--app-support", str(self.rp),
             "--no-open", "--port", "0"], text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        try:
            port = int(server.stdout.readline().split("127.0.0.1:")[1].split("/")[0])

            def windows():
                connection = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
                try:
                    connection.request("GET", "/api/graph")
                    return [window["name"] for window in json.loads(connection.getresponse().read())["windows"]]
                finally:
                    connection.close()

            self.assertEqual(windows(), [])
            self.assertEqual(self.cli("--add-folder", str(self.watch)).returncode, 0)
            self.assertEqual(windows(), ["keeper"])
            brain(self.watch / "second")
            self.assertEqual(windows(), ["keeper", "second"])
            self.assertEqual(self.cli("--remove-folder", str(self.watch)).returncode, 0)
            self.assertEqual(windows(), [])
        finally:
            server.terminate()
            server.communicate(timeout=10)


class RouteTests(Tree):
    def setUp(self):
        super().setUp()
        self.keeper = brain(self.watch / "keeper", records={"collection.tasks/approve.md": TASK})
        store = agents_map.Store(str(self.state), forbidden=(str(self.rp), str(APP)))
        self.server = agents_map.MapServer(0, self.sources(), store)
        self.addCleanup(self.server.server_close)
        thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join, 10)
        self.addCleanup(self.server.shutdown)
        self.port = self.server.server_address[1]
        self.origin = "http://127.0.0.1:%d" % self.port

    def request(self, method, path, body=None, token=True, **headers):
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        sent = {"Origin": self.origin, "Content-Type": "application/json"} if method != "GET" else {}
        if token and method != "GET":
            sent["X-Agents-Map-Token"] = self.server.send_token
        sent.update(headers)
        sent = {name: value for name, value in sent.items() if value is not None}
        try:
            connection.request(method, path, None if body is None else json.dumps(body), sent)
            response = connection.getresponse()
            return response.status, json.loads(response.read() or b"null")
        finally:
            connection.close()

    def test_changes_need_the_page_token_and_origin(self):
        body = {"path": str(self.watch)}
        for status, kwargs in (
            (403, {"token": False}),
            (403, {"X-Agents-Map-Token": "0" * 48}),
            (403, {"Origin": None}),
            (403, {"Origin": "http://example.invalid"}),
            (403, {"Host": "example.invalid"}),
            (415, {"Content-Type": "text/plain"}),
        ):
            with self.subTest(kwargs=kwargs):
                for op in ("add", "remove", "rescan", "choose", "reveal"):
                    self.assertEqual(self.request("POST", "/api/folders/" + op, body, **kwargs)[0], status)
        self.assertFalse(Path(self.file).exists())
        self.assertEqual(self.request("POST", "/api/folders/unknown", {})[0], 404)
        self.assertEqual(self.request("POST", "/api/folders/add", {"path": str(self.watch), "extra": 1})[0], 400)
        self.assertEqual(self.request("GET", "/api/folders", Host="example.invalid")[0], 403)

    def test_add_list_rescan_and_remove(self):
        for bad, reason in (("relative", "the path must be absolute"), (str(self.root / "missing"), "folder not found"),
                            (os.path.expanduser("~"), None), (os.sep, None)):
            status, reply = self.request("POST", "/api/folders/add", {"path": bad})
            self.assertEqual(status, 400, bad)
            self.assertNotIn(str(self.root), reply["error"])
            if reason:
                self.assertEqual(reply["error"], reason)
        status, reply = self.request("POST", "/api/folders/add", {"path": str(self.watch)})
        self.assertEqual(status, 200)
        (listed,) = reply["folders"]
        self.assertEqual((listed["path"], listed["note"]), (str(self.watch), None))
        self.assertEqual([(item["name"], item["path"], item["version"]) for item in listed["brains"]],
                         [("keeper", str(self.keeper), "0.10.7")])
        self.assertEqual(self.request("GET", "/api/folders")[1], reply)
        status, graph = self.request("GET", "/api/graph")
        self.assertEqual([window["id"] for window in graph["windows"]], [listed["brains"][0]["id"]])
        self.assertEqual(graph["watch"]["folders"], 1)
        self.assertNotIn(str(self.root), json.dumps(graph))               # paths stay in the folders route
        self.assertEqual([item["id"] for item in self.request("GET", "/api/roadmaps")[1]["roadmaps"]], [])
        brain(self.watch / "second")
        status, reply = self.request("POST", "/api/folders/rescan", {})
        self.assertEqual([item["name"] for item in reply["folders"][0]["brains"]], ["keeper", "second"])
        status, reply = self.request("POST", "/api/folders/remove", {"path": str(self.watch)})
        self.assertEqual((status, reply["folders"]), (200, []))
        self.assertEqual(self.request("GET", "/api/graph")[1]["windows"], [])

    def test_fyi_in_a_discovered_inbox_can_be_acknowledged(self):
        (self.keeper / "collection.awaiting-acknowledgment").mkdir()
        (self.keeper / "collection.awaiting-acknowledgment" / "news.md").write_text("# News\n- state: awaiting-user\n")
        folders.add_folder(self.file, str(self.watch))

        def pending():
            blocks = {block["id"]: block for block in self.request("GET", "/api/graph")[1]["collections"]}
            return blocks["keeper-awaiting-acknowledgment"]["items"]

        (item,) = pending()
        ack = {"items": [{"source": "keeper-awaiting-acknowledgment", "id": "news", "hash": item["content_hash"]}]}
        self.assertEqual(self.request("POST", "/api/ack", ack, token=False)[0], 200)
        self.assertEqual(pending(), [])
        # Once its record is closed, the saved acknowledgment is dropped with the next change.
        (self.keeper / "collection.awaiting-acknowledgment" / "news.md").write_text("# News\n- state: done\n")
        (self.keeper / "collection.awaiting-acknowledgment" / "more.md").write_text("# More\n- state: awaiting-user\n")
        (item,) = pending()
        ack = {"items": [{"source": "keeper-awaiting-acknowledgment", "id": "more", "hash": item["content_hash"]}]}
        self.assertEqual(self.request("POST", "/api/ack", ack, token=False)[0], 200)
        saved = json.loads((self.state / "acks.json").read_text())["acks"]
        self.assertEqual(list(saved), ["keeper-awaiting-acknowledgment/more"])

    def test_reveal_is_limited_to_discovered_brains(self):
        folders.add_folder(self.file, str(self.watch))
        outside = brain(self.root / "outside")
        known = folders.window_id(folders.scan([str(self.watch)]).brains[0])
        unknown = folders.window_id(folders.scan([str(self.root / "outside")]).brains[0])
        done = subprocess.CompletedProcess([], 0, b"", b"")
        with mock.patch.object(folders.subprocess, "run", return_value=done) as run, \
                mock.patch.object(folders, "can_reveal", return_value=True):
            self.assertEqual(self.request("POST", "/api/folders/reveal", {"id": unknown})[0], 404)
            self.assertEqual(self.request("POST", "/api/folders/reveal", {"id": "../../etc"})[0], 400)
            self.assertEqual(self.request("POST", "/api/folders/reveal", {"path": str(outside)})[0], 400)
            run.assert_not_called()
            self.assertEqual(self.request("POST", "/api/folders/reveal", {"id": known}), (200, {"ok": True}))
            self.assertEqual(run.call_args.args[0], [folders.OPEN, "-R", str(self.keeper)])
        # Where the system command is missing, the route answers and nothing is run.
        with mock.patch.object(folders.subprocess, "run") as run, mock.patch.object(folders.sys, "platform", "linux"):
            status, reply = self.request("POST", "/api/folders/reveal", {"id": known})
            self.assertEqual(status, 400)
            self.assertEqual(self.request("POST", "/api/folders/choose", {})[0], 400)
            self.assertEqual(self.request("GET", "/api/graph")[1]["watch"],
                             {"folders": 1, "choose": False, "reveal": False})
            self.assertEqual(self.request("POST", "/api/folders/add", {"path": str(self.watch)})[0], 200)   # paste works everywhere
            run.assert_not_called()

    def test_chooser_adds_the_picked_folder_only_on_request(self):
        picked = subprocess.CompletedProcess([], 0, str(self.watch) + "/\n", "")
        cancelled = subprocess.CompletedProcess([], 1, "", "execution error: User canceled. (-128)\n")
        with mock.patch.object(folders, "can_choose", return_value=True):
            with mock.patch.object(folders.subprocess, "run", return_value=cancelled) as run:
                self.assertEqual(self.request("POST", "/api/folders/choose", {}), (200, {"cancelled": True}))
                self.assertEqual(run.call_args.args[0][0], folders.OSASCRIPT)
                self.assertFalse(Path(self.file).exists())
            with mock.patch.object(folders.subprocess, "run", return_value=picked):
                status, reply = self.request("POST", "/api/folders/choose", {})
            self.assertEqual((status, [item["path"] for item in reply["folders"]]), (200, [str(self.watch)]))
            with mock.patch.object(folders.subprocess, "run", side_effect=OSError("missing")):
                self.assertEqual(self.request("POST", "/api/folders/choose", {})[0], 400)

    def test_demo_has_no_watched_folders(self):
        from sources import demo
        with tempfile.TemporaryDirectory() as state:
            server = agents_map.MapServer(0, demo.collect, agents_map.Store(state))
            try:
                self.assertIsNone(server.sources)
                self.assertNotIn("watch", agents_map.graph_document(demo.collect, True))
            finally:
                server.server_close()


if __name__ == "__main__":
    unittest.main()
