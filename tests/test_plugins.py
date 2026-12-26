"""Distribution checks for the optional plugins."""

from html import unescape
from html.parser import HTMLParser
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[1]
PLUGINS = ROOT / "plugins"
APP = PLUGINS / "app"
SAMPLE = APP / "sample/collection.roadmap"


class ResourceReferences(HTMLParser):
    def __init__(self):
        super().__init__()
        self.references = []

    def handle_starttag(self, tag, attrs):
        for name, value in attrs:
            if name in {"src", "srcset", "href", "xlink:href", "poster"}:
                if not (name == "href" and value and value.startswith("#")):
                    self.references.append((tag, name, value))


class PluginTests(unittest.TestCase):
    def test_plugin_entrypoints_exist(self):
        for path in ("README.md", "app/SETUP.md", "app/TASKS.md",
                     "app/agents_map.py", "app/tasks.py", "app/web/roadmap.html"):
            with self.subTest(path=path):
                self.assertTrue((PLUGINS / path).is_file())

    def test_plugin_setup_has_no_unresolved_placeholders(self):
        for path in PLUGINS.rglob("SETUP.md"):
            with self.subTest(path=path.relative_to(ROOT)):
                self.assertNotIn("TODO", path.read_text(encoding="utf-8"))

    def test_packaged_app_matches_distribution_and_starter_versions(self):
        starter = json.loads((ROOT / 'RELEASE.json').read_text(encoding='utf-8'))['starter']['version']
        self.assertEqual((APP / 'STARTER_VERSION').read_bytes(), f'{starter}\n'.encode())
        self.assertEqual((APP / 'VERSION').read_bytes(), (ROOT / 'VERSION').read_bytes())
        result = subprocess.run([sys.executable, '-B', str(ROOT / 'tools/package_app.py'), '--check'],
                                capture_output=True, text=True, timeout=15)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_package_check_rejects_stale_starter_version(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / 'tools').mkdir()
            for name in ('tools/package_app.py', 'VERSION', 'RELEASE.json'):
                shutil.copyfile(ROOT / name, root / name)
            app = shutil.copytree(APP, root / 'plugins/app')
            (app / 'STARTER_VERSION').write_bytes(b'0.0.0\n')
            result = subprocess.run([sys.executable, '-B', 'tools/package_app.py', '--check'], cwd=root,
                                    capture_output=True, text=True, timeout=15)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('plugins/app/STARTER_VERSION is stale', result.stderr)

    def test_plugin_folders_match_their_manifests(self):
        for folder in (APP,):
            listed = {}
            for line in (folder / "MANIFEST.sha256").read_text(encoding="utf-8").splitlines():
                digest, name = line.split(None, 1)
                listed[name.lstrip("*").removeprefix("./")] = digest
            present = {path.relative_to(folder).as_posix() for path in folder.rglob("*")
                       if path.is_file() and path.name != "MANIFEST.sha256"}
            with self.subTest(folder=folder.name):
                self.assertEqual(set(listed), present)
                for name, digest in listed.items():
                    self.assertEqual(hashlib.sha256((folder / name).read_bytes()).hexdigest(), digest, name)

    def test_roadmap_pages_have_no_external_loads(self):
        for folder in (APP,):
            for path in sorted((folder / "web").glob("*.html")) + sorted((folder / "web").glob("*.css")):
                with self.subTest(path=path.relative_to(ROOT)):
                    text = path.read_text(encoding="utf-8")
                    if path.suffix == ".html":
                        parser = ResourceReferences()
                        parser.feed(text)
                        self.assertFalse([ref for ref in parser.references if re.match(r"(?i)[a-z]+:|//", ref[2] or "")])
                    self.assertNotRegex(text, r"(?i)https?://|@import\b")

    def roadmap(self, *args, collection=SAMPLE):
        return subprocess.run([sys.executable, "-B", str(APP / "tasks.py"), "--collection", str(collection), *args],
                              text=True, capture_output=True, timeout=30)

    def test_check_collections_exit_status(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            registry = root / "registry.json"

            def check(*args):
                return subprocess.run(
                    [sys.executable, "-B", str(APP / "agents_map.py"), "--check-collections", *args],
                    text=True, capture_output=True, timeout=30, env={**os.environ, "HOME": tmp})

            def with_registry():
                return check("--demo", "--collections", str(registry))

            # Explicit missing path is a setup error; the not-yet-configured default is not.
            self.assertNotEqual(with_registry().returncode, 0)
            (root / "windowSessions.json").write_text('{"windows":[]}')
            empty = check("--app-support", tmp, "--state-dir", tmp)
            self.assertEqual(empty.returncode, 0, empty.stderr)
            self.assertIn("No collections registered", empty.stdout)

            # A directory simulates a read error even when the suite runs as root.
            registry.mkdir()
            self.assertNotEqual(with_registry().returncode, 0)
            registry.rmdir()
            for invalid in ("{", "null", '{"version":1,"collections":{}}'):
                with self.subTest(registry=invalid):
                    registry.write_text(invalid)
                    result = with_registry()
                    self.assertNotEqual(result.returncode, 0)
                    self.assertTrue(result.stderr.strip())
            registry.write_text('{"version":1,"collections":[]}')
            self.assertEqual(with_registry().returncode, 0)

            # A recoverable skipped entry and an unassigned notice both keep the check usable.
            inbox = root / "collection.awaiting-acknowledgment"
            inbox.mkdir()
            (inbox / "notice.md").write_text("# Notice\n- state: awaiting-user\n")
            registry.write_text(json.dumps([{}, {"id": "notices", "collection": str(inbox)}]))
            routed = with_registry()
            self.assertEqual(routed.returncode, 0, routed.stderr)
            self.assertIn("1 -> top-bar Attention", routed.stdout)
            self.assertIn("warning:", routed.stdout)

    def scoped_fixture(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        state = root / 'state'
        state.mkdir()
        (root / 'support').mkdir()
        (root / 'support/windowSessions.json').write_text('{"windows":[]}')
        for name in ('Good', 'Bad'):
            brain = root / name
            brain.mkdir()
            (brain / '.minibrain-version').write_text('0.10.11\n')
        (state / 'folders.json').write_text(json.dumps({
            'version': 1, 'folders': [str(root / name) for name in ('Good', 'Bad')]}))

        def check(entries, brain=None, status=0):
            registry = state / 'collections.json'
            registry.write_text(json.dumps(entries))
            args = ['--brain', str(root / brain)] if brain else []
            result = subprocess.run(
                [sys.executable, '-B', str(APP / 'agents_map.py'), '--check-collections',
                 '--state-dir', str(state), '--app-support', str(root / 'support'),
                 '--collections', str(registry), *args],
                env={**os.environ, 'HOME': tmp.name}, text=True, capture_output=True, timeout=30)
            self.assertEqual(result.returncode, status, result.stdout + result.stderr)
            return result.stdout

        return root, check

    def map_cli(self, root, *args, status=0):
        result = subprocess.run(
            [sys.executable, '-B', str(APP / 'agents_map.py'), '--state-dir', str(root / 'state'),
             '--app-support', str(root / 'support'), *map(str, args)],
            env={**os.environ, 'HOME': str(root), 'T3CODE_HOME': str(root / '.t3')},
            text=True, capture_output=True, timeout=30)
        self.assertEqual(result.returncode, status, result.stdout + result.stderr)
        return result.stdout + result.stderr if status else result.stdout

    def test_watched_fyi_and_legacy_inboxes_are_acknowledgments(self):
        root, _ = self.scoped_fixture()
        for brain, name in (('Good', 'collection.fyi'), ('Bad', 'collection.awaiting-acknowledgment')):
            inbox = root / brain / name
            inbox.mkdir()
            (inbox / 'news.md').write_text('# News\n- state: awaiting-user\n')
        blocks = json.loads(self.map_cli(root, '--json'))['collections']
        self.assertEqual(len(blocks), 2)
        for block in blocks:
            with self.subTest(collection=block['id']):
                self.assertEqual(block['role'], 'acknowledgment')
                self.assertEqual([(it['id'], it['tier']) for it in block['items']], [('news', 'ack')])

    def test_both_fyi_folders_refuse_check_and_registration(self):
        root, _ = self.scoped_fixture()
        brain = root / 'Good'
        inbox = brain / 'collection.fyi'
        inbox.mkdir()
        (brain / 'collection.awaiting-acknowledgment').mkdir()
        out = self.map_cli(root, '--check-collections', '--brain', brain, status=1)
        self.assertIn('CONFLICT:', out)
        out = self.map_cli(root, '--register', inbox, '--brain', brain, status=1)
        self.assertIn('collection.fyi', out)
        self.assertIn('collection.awaiting-acknowledgment', out)
        self.assertFalse((root / 'state/collections.json').exists())

    def test_repoint_renamed_fyi_keeps_registration_and_receipt_offline(self):
        root, _ = self.scoped_fixture()
        root = root.resolve()
        brain = root / 'Good'
        old = brain / 'collection.awaiting-acknowledgment'
        new = brain / 'collection.fyi'
        old.mkdir()
        body = '# News\n- state: awaiting-user\n'
        (old / 'news.md').write_text(body)
        entry = {'id': 'original', 'collection': str(old), 'title': 'Release updates', 'lane': 'Owner',
                 'lane-link': 'repoprompt-ce://agent/session?workspace_id=W1&session_id=A1'}
        registry = root / 'state/collections.json'
        registry.write_text(json.dumps({'version': 1, 'collections': [entry]}))
        receipt = {'acked_at': '2026-12-01T12:00:00Z', 'hash': hashlib.sha256(body.strip().encode()).hexdigest()}
        (root / 'state/acks.json').write_text(json.dumps({'version': 1, 'acks': {'original/news': receipt}}))
        old.rename(new)
        before = registry.read_bytes()
        out = self.map_cli(root, '--check-collections', '--brain', brain, status=1)
        self.assertIn(f'--register {shlex.quote(str(new))} --brain {shlex.quote(str(brain))}', out)
        self.assertEqual(registry.read_bytes(), before)
        self.assertIn('repointed: original', self.map_cli(root, '--register', new, '--brain', brain))
        self.assertEqual(json.loads(registry.read_text()),
                         {'version': 1, 'collections': [dict(entry, collection=str(new))]})
        out = self.map_cli(root, '--check-collections', '--brain', brain)
        self.assertIn('notice: app acknowledgment for original/news', out)
        self.assertNotIn('--register', out)

    def test_fyi_offline_host_repoint_requires_the_missing_sibling(self):
        root, _ = self.scoped_fixture()
        root = root.resolve()
        (root / 'state/folders.json').unlink()  # No folder card or open host session.
        brain = root / 'Good'
        inbox = brain / 'sub/collection.fyi'
        inbox.mkdir(parents=True)
        registry = root / 'state/collections.json'
        legacy = 'collection.awaiting-acknowledgment'
        entry = {'id': 'news', 'collection': str(brain / legacy), 'lane': 'Offline owner'}
        registry.write_text(json.dumps([entry]))
        self.map_cli(root, '--register', inbox, '--brain', brain, status=1)
        self.assertEqual(json.loads(registry.read_text()), [entry])
        entry['collection'] = str(inbox.with_name(legacy))
        registry.write_text(json.dumps([entry]))
        self.assertIn('repointed: news', self.map_cli(root, '--register', inbox, '--brain', brain))
        self.assertEqual(json.loads(registry.read_text()), [dict(entry, collection=str(inbox))])

    def test_fyi_registration_defaults_for_new_and_legacy_names(self):
        for name, expected in (('collection.fyi', 'good-fyi'),
                               ('collection.awaiting-acknowledgment', 'good-acknowledgments')):
            with self.subTest(folder=name):
                root, _ = self.scoped_fixture()
                brain = root / 'Good'
                inbox = brain / name
                inbox.mkdir()
                # One pinned host session, so this is a new registration, outside watched folders.
                (root / 'state/folders.json').unlink()
                support = root / 'support'
                workspace = support / 'Workspaces/W1'
                sessions = workspace / 'AgentSessions'
                sessions.mkdir(parents=True)
                window = {'workspaceID': 'W1', 'primaryRepoPath': str(brain)}
                (support / 'windowSessions.json').write_text(json.dumps({'windows': [window]}))
                tab = {'id': 'T1', 'activeAgentSessionID': 'A1', 'isPinned': True}
                (workspace / 'workspace.json').write_text(json.dumps({'composeTabs': [tab]}))
                (sessions / 'AgentSessionIndex.json').write_text(json.dumps({'entries': [{'id': 'A1', 'name': 'Owner'}]}))
                (sessions / 'AgentSession-A1.json').write_text('{}')
                out = self.map_cli(root, '--register', inbox, '--brain', brain, '--lane', 'Owner')
                self.assertIn('registered: ' + expected, out)
                entry, = json.loads((root / 'state/collections.json').read_text())['collections']
                self.assertEqual((entry['id'], entry['title']), (expected, 'Good FYIs'))

    def test_scoped_fyi_receipts_use_current_watched_and_registered_items(self):
        root, check = self.scoped_fixture()
        state = root / 'state'
        store = state / 'acks.json'
        inbox = 'collection.awaiting-acknowledgment'
        watched = root / 'Good/sub' / inbox
        registered = root / 'Good' / inbox
        foreign = root / 'Bad' / inbox
        tasks = root / 'Good/collection.tasks'
        text = '# Private title\n- state: awaiting-user\n- summary: Private details\n\nPrivate body\n'
        for folder in (watched, registered, foreign, tasks):
            folder.mkdir(parents=True)
            (folder / 'news.md').write_text(text)
        for name in ('blank', 'number', 'broken', 'unsafe id'):
            (watched / (name + '.md')).write_text(text)
        entries = [{'id': 'local', 'collection': str(registered)},
                   {'id': 'other', 'collection': str(foreign)},
                   {'id': 'awaiting-acknowledgment', 'collection': str(tasks)}]
        baseline = check(entries, 'Good')
        unscoped = check(entries)
        self.assertFalse(store.exists())

        def snapshot():
            result = subprocess.run([sys.executable, '-B', str(APP / 'agents_map.py'), '--json',
                                     '--state-dir', str(state), '--app-support', str(root / 'support')],
                                    env={**os.environ, 'HOME': str(root)}, text=True,
                                    capture_output=True, check=True, timeout=30)
            return json.loads(result.stdout)['collections']

        blocks = snapshot()
        discovered, = [b for b in blocks if b['id'] not in {e['id'] for e in entries}]
        source = discovered['id']
        ref = source + '/news'
        receipt = {'acked_at': '2026-12-01T12:00:00Z', 'hash': hashlib.sha256(text.strip().encode()).hexdigest()}
        receipts = {b['id'] + '/news': receipt for b in blocks}
        receipts.update({source + '/blank': dict(receipt, acked_at='  '),
                         source + '/number': dict(receipt, acked_at=1),
                         source + '/broken': [], source + '/unsafe id': receipt})
        store.write_text(json.dumps({'version': 1, 'acks': receipts}))
        saved = store.read_bytes()
        out = check(entries, 'Good')
        self.assertTrue(out.startswith(baseline))
        self.assertCountEqual(out[len(baseline):].splitlines(), [
            'notice: app acknowledgment for ' + key + '; review the open record for closure'
            for key in (ref, 'local/news')])
        self.assertEqual(check(entries), unscoped)
        self.assertEqual(snapshot(), blocks)
        self.assertEqual(store.read_bytes(), saved)
        missing = {'id': 'missing', 'collection': str(root / 'Good/collection.missing')}
        self.assertIn(ref, check(entries + [missing], 'Good', status=1))
        check(entries, 'Good')  # Restore the fixture registry.
        demo = subprocess.run([sys.executable, '-B', str(APP / 'agents_map.py'), '--demo',
                               '--state-dir', str(state), '--collections', str(state / 'collections.json'),
                               '--check-collections', '--brain', str(root / 'Good')],
                              env={**os.environ, 'HOME': str(root)}, text=True, capture_output=True, timeout=30)
        self.assertIn('local (acknowledgment', demo.stdout)
        self.assertNotIn('notice:', demo.stdout)
        store.write_text(json.dumps({'version': True, 'acks': receipts}))
        invalid = check(entries, 'Good')
        self.assertIn('warning: could not read app acknowledgments', invalid)
        self.assertNotIn('notice:', invalid)
        store.write_bytes(saved)

        (watched / 'news.md').write_text(text + 'Changed\n')
        self.assertNotIn(ref, check(entries, 'Good'))
        (watched / 'news.md').write_text(text)
        self.assertIn(ref, check(entries, 'Good'))
        del receipts[ref]  # Undo, without editing the record.
        store.write_text(json.dumps({'version': 1, 'acks': receipts}))
        undone = check(entries, 'Good')
        self.assertTrue(undone.startswith(baseline))
        self.assertNotIn(ref, undone)
        closed = text.replace('awaiting-user', 'done')
        (registered / 'news.md').write_text(closed)
        receipts['local/news'] = dict(receipt, hash=hashlib.sha256(closed.strip().encode()).hexdigest())
        store.write_text(json.dumps({'version': 1, 'acks': receipts}))
        self.assertNotIn('notice:', check(entries, 'Good'))
        store.write_text('{broken')
        result = check(entries, 'Good')
        self.assertIn('warning: could not read app acknowledgments', result)
        self.assertNotIn('notice:', result)
        self.assertNotIn('could not read app acknowledgments', check(entries))

    def test_scoped_missing_registered_collection(self):
        root, check = self.scoped_fixture()
        (root / 'Bad/sub').mkdir()
        for prefix in ('', 'sub/'):
            with self.subTest(prefix=prefix):
                entry = {'id': 'missing', 'collection': '../Bad/' + prefix + 'collection.missing'}
                self.assertIn("Collection 'Missing' is unreadable", check([entry], 'Bad', 1))

    def test_scoped_excluded_holders(self):
        root, check = self.scoped_fixture()
        brain = root / 'Bad'
        holders = ('nested', 'linked', 'alias', 'sub/deep', '.hidden')
        for name in holders:
            if name != 'alias':
                (brain / name).mkdir(parents=True)
        (brain / 'nested/.minibrain-version').write_text('0.10.11\n')
        (brain / 'linked/.git').write_text('gitdir: ../repo/.git/worktrees/example\n')
        (brain / 'alias').symlink_to(root / 'Good', target_is_directory=True)
        entries = [{'id': 'excluded-%d' % i, 'collection': '../Bad/%s/collection.missing' % name}
                   for i, name in enumerate(holders)]
        self.assertIn('No collections found in brain.', check(entries, 'Bad'))

    def test_scoped_warnings_before_cap(self):
        root, check = self.scoped_fixture()
        (root / 'Good/collection.tasks').mkdir()
        entries = [{'id': 'bad-%d' % i, 'title': 'Shared',
                    'collection': '../Bad/collection.bad-%d' % i} for i in range(20)]
        entries.append({'id': 'good', 'title': 'Shared', 'collection': '../Good/collection.tasks'})
        self.assertEqual(check(entries).count("Collection 'Shared' is unreadable"), 20)
        with self.subTest(healthy=True):
            self.assertNotIn('warning:', check(entries, 'Good'))
        folders = root / 'state/folders.json'
        watched = json.loads(folders.read_text())
        watched['folders'].append(str(root / 'Absent'))
        folders.write_text(json.dumps(watched))
        entries.append({'id': 'local', 'collection': '../Good/collection.local'})
        out = check(entries + [{}], 'Good', 1)
        self.assertIn("Watched folder 'Absent' was skipped", out)
        self.assertIn('Collections registry: skipped', out)
        self.assertIn("Collection 'Local' is unreadable", out)
        self.assertNotIn("Collection 'Shared' is unreadable", out)

    def test_route_checks_need_expected_local_records_and_destinations(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            own = root / 'own' / 'collection.tasks'
            proxy = root / 'proxy' / 'collection.tasks'
            inbox = root / 'own' / 'collection.awaiting-acknowledgment'
            own.mkdir(parents=True)
            proxy.mkdir(parents=True)
            registry = root / 'collections.json'
            record = '# Approve budget\n- state: awaiting-user\n- now: Purchase is on hold\n'
            entries = [{'id': 'own-tasks', 'collection': str(own), 'lane': 'Budget keeper'},
                       {'id': 'proxy-tasks', 'collection': str(proxy), 'lane': 'Studio lead'}]

            def run(*args):
                result = subprocess.run([sys.executable, '-B', str(APP / 'agents_map.py'),
                                         '--demo', '--collections', str(registry), *args],
                                        env={**os.environ, 'HOME': tmp}, text=True,
                                        capture_output=True, timeout=30)
                self.assertEqual(result.returncode, 0, result.stderr)
                return result.stdout

            def blocks():
                return {c['id']: c for c in json.loads(run('--json')).get('collections', [])}

            # Quiet brain: empty approved collection, no FYI destination by choice.
            registry.write_text(json.dumps(entries[:1]))
            quiet = run('--check-collections')
            self.assertIn('own-tasks (tasks, 0 open): empty; default target -> Budget keeper', quiet)
            self.assertNotIn('warning:', quiet)
            self.assertEqual(blocks()['own-tasks']['items'], [])
            # A real wait recorded only in prose has the same structural result.
            (own.parent / 'MEMORY.md').write_text('## Open threads\n\n- Approve budget\n')
            self.assertEqual(run('--check-collections'), quiet)
            # A proxy record even routed to the intended card does not establish origin.
            (proxy / 'approve.md').write_text(record + '- lane: Budget keeper\n')
            registry.write_text(json.dumps(entries))
            data = blocks()
            self.assertEqual(data['own-tasks']['items'], [])
            self.assertEqual(data['proxy-tasks']['items'][0]['agent'], 'DEMO-A13')
            self.assertNotIn('own-fyis', data)
            # Local record exists but is missing from the registry.
            (own / 'approve.md').write_text(record)
            registry.write_text(json.dumps(entries[1:]))
            self.assertNotIn('own-tasks', blocks())
            # Correct origin alone cannot establish correct routing either.
            registry.write_text(json.dumps([{**entries[0], 'lane': 'Studio lead'}]))
            self.assertEqual(blocks()['own-tasks']['items'][0]['agent'], 'DEMO-A0')
            # Simulate approved registration and removal of the duplicate proxy record.
            (proxy / 'approve.md').unlink()
            inbox.mkdir()
            entries.append({'id': 'own-fyis', 'collection': str(inbox), 'lane': 'Budget keeper'})
            registry.write_text(json.dumps(entries))
            data = blocks()
            item = data['own-tasks']['items'][0]
            self.assertEqual((item['id'], item['agent'], item['tier']), ('approve', 'DEMO-A13', 'now'))
            self.assertEqual(data['own-fyis']['items'], [])
            self.assertIn('own-fyis (acknowledgment, 0 pending): empty; default target -> Budget keeper',
                          run('--check-collections'))

    def test_fyi_is_one_newest_first_list_without_age_cutoff(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            inbox = root / 'collection.awaiting-acknowledgment'
            inbox.mkdir()
            for key, date in [('old', '2026-01-01'), ('new', '2026-11-30'), ('unknown', None),
                              ('early', '2026-11-30T15:00Z'), ('late', '2026-11-30T23:00Z'),
                              ('rollover', '2026-11-30T00:15Z')]:
                (inbox / f'{key}.md').write_text(f'# {key}\n- state: awaiting-user\n' +
                                                (f'- date: {date}\n' if date else ''))
            registry = root / 'collections.json'
            registry.write_text(json.dumps([{'id': 'notices', 'collection': str(inbox)}]))
            result = subprocess.run([sys.executable, '-B', str(APP / 'agents_map.py'), '--demo', '--json',
                                     '--collections', str(registry)], env={**os.environ, 'HOME': tmp, 'TZ': 'America/New_York'},
                                    text=True, capture_output=True, timeout=30)
            self.assertEqual(result.returncode, 0, result.stderr)
            block = json.loads(result.stdout)['collections'][0]
            self.assertEqual([item['id'] for item in block['items']], ['late', 'early', 'new', 'rollover', 'old', 'unknown'])
            items = {item['id']: item for item in block['items']}
            self.assertEqual(items['rollover']['record_date'], '2026-11-29')
            self.assertEqual(items['new']['record_date'], '2026-11-30')
            self.assertIsNone(items['new']['record_at'])
            self.assertGreater(items['late']['record_at'], items['early']['record_at'])
            self.assertTrue(all(item['tier'] == 'ack' and 'ack_old' not in item for item in block['items']))

    def test_delivery_header_preserved_without_changing_tier(self):
        script = '''
import datetime, json, sys, tasks
now = datetime.datetime(2026, 6, 1, 12, tzinfo=datetime.timezone.utc)
block, warnings = tasks.collection_summary(sys.argv[1], [], 'work', now=now)
assert not warnings, warnings
doc = tasks.document(sys.argv[1], now=now)
print(json.dumps({'map': block['items'], 'roadmap': doc['nodes']}))
'''
        past = '2026-05-01 (by the weekend)'
        future = '2026-06-15 (after legal signs off)'
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / 'collection.work'
            root.mkdir()
            prep = '# Prepare proof\n- state: in-progress\n'
            (root / 'plain.md').write_text(prep)
            (root / 'promised.md').write_text(prep + f'- delivery: {past}\n')
            (root / 'decision.md').write_text(
                f'# Approve proof\n- state: awaiting-user\n- due: 2026-06-02\n- delivery: {future}\n')
            check = subprocess.run([sys.executable, '-B', 'tasks.py', '--collection', str(root), 'check'],
                                   cwd=APP, text=True, capture_output=True, timeout=30)
            self.assertEqual((check.returncode, check.stdout.strip(), check.stderr), (0, 'clean: 3 tasks', ''))
            result = subprocess.run([sys.executable, '-B', '-c', script, str(root)], cwd=APP,
                                    text=True, capture_output=True, timeout=30)
            self.assertEqual(result.returncode, 0, result.stderr)

        for view, rows in json.loads(result.stdout).items():
            with self.subTest(view=view):
                items = {row['id']: row for row in rows}
                for name in ('plain', 'promised'):
                    self.assertEqual(items[name]['tier'], 'team')
                    self.assertIsNone(items[name]['now_bucket'])
                    self.assertIs(items[name]['overdue'], False)
                self.assertEqual(items['decision']['tier'], 'now')
                self.assertEqual(items['decision']['now_bucket'], 3)
                self.assertFalse(items['plain'].get('past_delivery', False))
                self.assertEqual(items['promised']['delivery'], past)
                self.assertIs(items['promised']['past_delivery'], True)
                self.assertEqual(items['decision']['delivery'], future)
                self.assertIs(items['decision']['past_delivery'], False)

    def test_blocked_chase_due_sets_overdue_without_entering_now(self):
        script = '''
import datetime, json, sys, tasks
now = datetime.datetime(2026, 6, 1, 12, tzinfo=datetime.timezone.utc)
block, warnings = tasks.collection_summary(sys.argv[1], [], 'work', now=now)
assert not warnings, warnings
doc = tasks.document(sys.argv[1], now=now)
print(json.dumps({'map': block['items'], 'roadmap': doc['nodes']}))
'''
        delivery = '2026-06-15 (by Friday)'
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / 'collection.work'
            root.mkdir()
            (root / 'proof.md').write_text(
                f'# Wait for proof\n- state: blocked\n- due: 2026-05-20\n- delivery: {delivery}\n')
            check = subprocess.run([sys.executable, '-B', 'tasks.py', '--collection', str(root), 'check'],
                                   cwd=APP, text=True, capture_output=True, timeout=30)
            self.assertEqual((check.returncode, check.stdout.strip(), check.stderr), (0, 'clean: 1 tasks', ''))
            result = subprocess.run([sys.executable, '-B', '-c', script, str(root)], cwd=APP,
                                    text=True, capture_output=True, timeout=30)
            self.assertEqual(result.returncode, 0, result.stderr)

        for view, rows in json.loads(result.stdout).items():
            with self.subTest(view=view):
                item, = rows
                self.assertEqual(item['tier'], 'team')
                self.assertIsNone(item['now_bucket'])
                self.assertIs(item['overdue'], True)
                self.assertIs(item['past_delivery'], False)
                self.assertEqual(item['delivery'], delivery)
                self.assertIs(item['attention'], False)

    def test_now_switches_and_precedence_in_map_and_roadmap(self):
        script = '''
import datetime, json, sys, tasks
now = datetime.datetime(2026, 6, 1, 12, tzinfo=datetime.timezone.utc)
block, warnings = tasks.collection_summary(sys.argv[1], [], 'work', now=now)
assert not warnings, warnings
doc = tasks.document(sys.argv[1], now=now)
print(json.dumps({'map': block['items'], 'roadmap': doc['nodes']}))
'''
        switches = {'on': ('  TrUe  ', True), 'yes': (' YeS ', True),
                    'off': (' FaLsE ', False), 'no': (' nO ', False), 'blank': ('   ', False)}
        reasons = {'legacy': 'Printing is on hold', 'prefix': 'No more delays', 'suffix': 'Not true'}
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / 'collection.work'
            root.mkdir()

            def record(name, value, state='awaiting-user', **fields):
                text = f'# {name}\n- state: {state}\n- now: {value}\n'
                (root / f'{name}.md').write_text(text + ''.join(f'- {k}: {v}\n' for k, v in fields.items()))

            for name, (value, _) in switches.items():
                record(name, value)
            for name, reason in reasons.items():
                record(name, reason)
            record('late', 'true', due='2026-05-31')
            record('soon', 'yes', due='2026-06-02', lead=2)
            record('lead', 'false', due='2026-06-11', lead=10)
            record('future', 'no', due='2026-06-11', lead=9)
            record('supplier', 'true', state='in-progress')
            record('waiting', 'true', needs='supplier')
            result = subprocess.run([sys.executable, '-B', '-c', script, str(root)], cwd=APP,
                                    text=True, capture_output=True, timeout=30)
            self.assertEqual(result.returncode, 0, result.stderr)

        for view, rows in json.loads(result.stdout).items():
            items = {row['id']: row for row in rows}
            for name, (_, enabled) in switches.items():
                with self.subTest(view=view, switch=name):
                    item = items[name]
                    self.assertEqual(item['tier'], 'now' if enabled else 'later')
                    self.assertEqual(item['now_reason'], '')
                    self.assertIs(item.get('now_flag'), enabled)
                    self.assertEqual(item['now_bucket'], 4 if enabled else None)
                    if view == 'map' and enabled:
                        self.assertEqual(item['now_kind'], 'flag')
            for name, reason in reasons.items():
                with self.subTest(view=view, prose=name):
                    self.assertEqual(items[name]['now_reason'], reason)
                    self.assertEqual(items[name]['tier'], 'now')
                    self.assertIs(items[name].get('now_flag'), True)
            for name, tier, bucket in [('late', 'now', 0), ('soon', 'now', 3), ('lead', 'now', 5),
                                       ('future', 'later', None), ('supplier', 'team', None),
                                       ('waiting', 'coming', None)]:
                with self.subTest(view=view, precedence=name):
                    self.assertEqual((items[name]['tier'], items[name]['now_bucket']), (tier, bucket))

    def test_timed_due_rollover_cutoff_cache_and_undated_priority(self):
        script = '''
import datetime, pathlib, tempfile
import tasks
with tempfile.TemporaryDirectory() as d:
    root = pathlib.Path(d) / 'collection.work'
    root.mkdir()
    def record(name, fields):
        (root / (name + '.md')).write_text('# ' + name + '\\n- state: awaiting-user\\n' +
                                            ''.join('- ' + k + ': ' + v + '\\n' for k, v in fields.items()))
    record('cutoff', {'due': '2026-07-01T00:15Z'})
    record('date-only', {'due': '2026-06-30'})
    record('low', {'now': 'Review', 'priority': 'low'})
    record('high', {'now': 'Review', 'priority': 'high'})
    record('medium', {'now': 'Review', 'priority': 'med'})
    record('next-day', {'due': '2026-07-01T08:00Z'})
    entry = {'id': 'work', 'collection': str(root), 'title': 'Work', 'lane': '', 'lane_link': ''}
    zone = datetime.timezone(datetime.timedelta(hours=-4))
    before = datetime.datetime(2026, 6, 30, 20, 14, tzinfo=zone)
    after = before + datetime.timedelta(minutes=1)
    def snapshot(now):
        blocks, warnings = tasks.load_collections([entry], [], now=now)
        assert not warnings, warnings
        return blocks[0]['items']
    items = snapshot(before)
    by_id = {i['id']: i for i in items}
    assert by_id['cutoff']['due'] == '2026-06-30' and not by_id['cutoff']['overdue']
    assert by_id['cutoff']['due_at'] == int(after.timestamp())
    assert by_id['date-only']['due_at'] is None and not by_id['date-only']['overdue']
    assert by_id['next-day']['due'] == '2026-07-01'
    assert [(i['id'], i['now_bucket']) for i in items if i['now_kind'] == 'flag'] == [('high', 2), ('medium', 4), ('low', 6)]
    later = {i['id']: i for i in snapshot(after)}
    assert later['cutoff']['overdue'] and not later['date-only']['overdue']
'''
        result = subprocess.run([sys.executable, '-B', '-c', script], cwd=APP,
                                text=True, capture_output=True, timeout=30)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_direct_send_capability_fallback_uses_no_live_cli(self):
        script = '''
import json, pathlib, subprocess, tempfile, uuid
from unittest.mock import patch
from sources import repoprompt as source
with tempfile.TemporaryDirectory() as d:
    cli = pathlib.Path(d) / 'fake-cli'
    cli.touch()
    unsupported = subprocess.CompletedProcess([], 2, b'', b'unknown command')
    supported = subprocess.CompletedProcess([], 0, json.dumps({
        'version': 1, 'status': 'error', 'reason': {'code': 'invalid_request'}
    }).encode(), b'')
    with patch.object(source.subprocess, 'run', return_value=unsupported) as run:
        assert not source.supports_direct_send(str(cli))
        assert not source.supports_direct_send(str(cli)) and run.call_count == 1
    cli.write_text('new version')
    with patch.object(source.subprocess, 'run', return_value=supported) as run:
        assert source.supports_direct_send(str(cli)) and run.call_count == 1
        assert run.call_args.kwargs['input'] == b'{}'
    request = {'version': 1, 'op': 'resolve', 'target': {'session_id': str(uuid.uuid4())}}
    with patch.object(source, 'find_direct_send_cli', return_value=None), patch.object(source.subprocess, 'run') as run:
        response = source.direct_send(request)
        assert response['reason']['code'] == 'app_unavailable'
        assert not response['reason']['acceptance_unknown']
        run.assert_not_called()
'''
        result = subprocess.run([sys.executable, '-B', '-c', script], cwd=APP,
                                text=True, capture_output=True, timeout=30)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_sample_roadmap_passes_both_checks(self):
        result = self.roadmap("check")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
        with tempfile.TemporaryDirectory() as tmp:
            brain = Path(tmp)
            shutil.copytree(ROOT / "starter", brain, dirs_exist_ok=True)
            shutil.copytree(SAMPLE, brain / "collection.roadmap")
            for command in (["init", "-q"], ["add", "-A"],
                            ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-qm", "init"]):
                subprocess.run(["git", *command], cwd=brain, env=env, check=True, capture_output=True)
            result = subprocess.run([sys.executable, "-B", "tools/minibrain.py", "check"],
                                    cwd=brain, env=env, text=True, capture_output=True, timeout=60)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertNotIn("PROBLEM", result.stdout)

    def test_roadmap_check_reports_a_dependency_cycle(self):
        with tempfile.TemporaryDirectory() as tmp:
            copy = Path(tmp) / "collection.roadmap"
            shutil.copytree(SAMPLE, copy)
            record = copy / "pick-cover.md"
            lines = record.read_text(encoding="utf-8").splitlines()
            last = max(index for index, line in enumerate(lines) if line.startswith("- "))
            lines.insert(last + 1, "- needs: layout-pages")
            record.write_text("\n".join(lines) + "\n", encoding="utf-8")
            result = self.roadmap("check", collection=copy)
        self.assertEqual(result.returncode, 1)
        self.assertIn("cycle", result.stdout + result.stderr)

    def edited_sample(self, tmp, record, change):
        copy = Path(tmp) / "collection.roadmap"
        shutil.copytree(SAMPLE, copy)
        path = copy / record
        path.write_text(change(path.read_text(encoding="utf-8")), encoding="utf-8")
        return copy

    def test_roadmap_check_reports_a_bad_due_date(self):
        with tempfile.TemporaryDirectory() as tmp:
            copy = self.edited_sample(tmp, "gallery-preview.md", lambda text: text.replace("- due: 2026-12-30", "- due: next week"))
            result = self.roadmap("check", collection=copy)
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertNotIn("Traceback", result.stderr)
        self.assertIn("gallery-preview", result.stdout + result.stderr)

    def test_roadmap_check_reports_a_cycle_through_serves(self):
        def needs_its_priority(text):
            lines = text.splitlines()
            last = max(index for index, line in enumerate(lines) if line.startswith("- "))
            lines.insert(last + 1, "- needs: accounts")
            return "\n".join(lines) + "\n"
        with tempfile.TemporaryDirectory() as tmp:
            copy = self.edited_sample(tmp, "approve-estimate.md", needs_its_priority)
            result = self.roadmap("check", collection=copy)
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("cycle", result.stdout + result.stderr)

    def test_plugin_copy_has_no_local_paths_or_banned_wording(self):
        sources = {
            path.relative_to(ROOT): path.read_text(encoding="utf-8")
            for path in PLUGINS.rglob("*") if path.is_file() and path.suffix != ".png"  # icons are binary
        }
        sources["README.md"] = (ROOT / "README.md").read_text(encoding="utf-8")
        match = re.search(
            r"^## Optional plugins \(beta\)\n(.*?)(?=^## |\Z)",
            (ROOT / "SETUP.md").read_text(encoding="utf-8"), re.MULTILINE | re.DOTALL,
        )
        self.assertIsNotNone(match)
        sources["SETUP.md"] = match[0]
        for path, source in sources.items():
            with self.subTest(path=path):
                source = unescape(source)
                self.assertNotIn("/" + "Users/", source)
                self.assertNotIn("LE" + "GO", source)
                self.assertNotIn("\u2014", source)


if __name__ == "__main__":
    unittest.main()
