"""Scripted trial acceptance against actual starter helpers and Agents Map output."""

import datetime
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import textwrap
import unittest

ROOT = Path(__file__).resolve().parents[1]
APP = ROOT / 'plugins/app/agents_map.py'


class TaskTrialTest(unittest.TestCase):
    def test_fresh_brain_updates_holds_before_handoff_and_after_reply(self):
        with tempfile.TemporaryDirectory(dir=ROOT, prefix='.task-trial-') as folder:
            fixture = Path(folder)
            brain = fixture / 'brain'
            shutil.copytree(ROOT / 'starter', brain)
            env = {k: v for k, v in os.environ.items() if not k.startswith('GIT_')}
            env.update(HOME=str(fixture), GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL=os.devnull)

            def run(*args, expect=0):
                result = subprocess.run(args, cwd=brain, env=env, text=True, capture_output=True, timeout=30)
                self.assertEqual(result.returncode, expect, result.stdout + result.stderr)
                return result.stdout

            def git(*args):
                return run('git', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', *args)

            def helper(*args, expect=0):
                return run(sys.executable, '-B', 'tools/minibrain.py', *args, expect=expect)

            state = fixture / 'Library/Application Support/minibrain'
            state.mkdir(parents=True)
            registry = state / 'collections.json'
            registry.write_text(json.dumps([
                {'id': 'tasks', 'collection': str(brain / 'collection.tasks'), 'lane': 'Studio lead',
                 'lane-link': 'repoprompt-ce://agent/session?workspace_id=DEMO-W0&session_id=DEMO-A0'},
                {'id': 'fyi', 'collection': str(brain / 'collection.awaiting-acknowledgment'), 'lane': 'Schedule keeper',
                 'lane-link': 'repoprompt-ce://agent/session?workspace_id=DEMO-W0&session_id=DEMO-A1'},
            ]))

            def map_items():
                data = json.loads(run(sys.executable, '-B', str(APP), '--demo', '--json', '--collections', str(registry)))
                rows = [item for block in data['collections'] for item in block['items']]
                items = {item['id']: item for item in rows}
                self.assertEqual(len(rows), len(items), 'Trial records must not appear in both collections')
                return items

            def record(folder, name, state, **fields):
                path = brain / folder / (name + '.md')
                path.parent.mkdir(exist_ok=True)
                text = f'# {name}\n\n- state: {state}\n'
                path.write_text(text + ''.join(f'- {key}: {value}\n' for key, value in fields.items()))
                return path.relative_to(brain).as_posix()

            git('init', '-q')
            git('add', '--', 'AGENTS.md', 'CLAUDE.md', 'MEMORY.md', 'MAP.md', '.agents', '.gitignore', 'licenses', 'spaces', 'tools')
            git('commit', '-qm', 'Adopt synthetic starter')
            marker = brain / '.minibrain-version'
            self.assertFalse(marker.exists())
            task, ack = 'collection.tasks', 'collection.awaiting-acknowledgment'
            rule = (brain / 'AGENTS.md').read_text().split('**Track work as it changes:**', 1)[1]
            example, news = [textwrap.dedent(block.split('  ```', 1)[0])
                             for block in rule.split('## Resume', 1)[0].split('```markdown\n')[1:]]
            for sample in (example, news):
                self.assertRegex(sample, r'(?m)^- source: .+ @ .+$')
                self.assertRegex(sample, r'(?m)^- summary: .+$')
            self.assertIn('- state: awaiting-user', news.splitlines())
            self.assertNotIn('- now:', news)
            title = next(line[2:].strip() for line in example.splitlines() if line.startswith('# '))
            fields = dict(line[2:].split(': ', 1) for line in example.splitlines() if line.startswith('- '))
            self.assertTrue(title)
            self.assertTrue(fields['summary'].strip())
            self.assertEqual(fields['state'], 'awaiting-user')
            self.assertEqual(fields['now'], 'true')
            hold = f'{task}/approve-cover.md'
            (brain / task).mkdir()
            (brain / hold).write_text(example)
            due = (datetime.date.today() + datetime.timedelta(days=30)).isoformat()
            deferred = record(task, 'deferred', 'awaiting-user', due=due, lead=7)
            teammate = record(task, 'teammate', 'blocked', needs='supplier')
            supplier = record(task, 'supplier', 'in-progress')
            later = record(task, 'optional', 'awaiting-user')
            today = record(task, 'cutoff', 'awaiting-user', due=datetime.date.today().isoformat())
            urgent = record(task, 'blocked-print', 'awaiting-user', due=due, lead=7, now='true')
            external = record(task, 'external', 'blocked', summary='Waiting for the supplier to send proofs.')
            fyi = f'{ack}/rollback.md'
            (brain / ack).mkdir()
            (brain / fyi).write_text(news)
            memory = brain / 'MEMORY.md'
            original = memory.read_text()
            self.assertIn('## Open threads', original)
            memory.write_text(original.replace('## Open threads', f'## Open threads\n\n- [Cover]({hold})'))
            files = {hold, deferred, teammate, supplier, fyi, later, today, urgent, external, 'MEMORY.md'}
            git('add', '--', *sorted(files))
            self.assertEqual(set(git('diff', '--cached', '--name-only').splitlines()), files)

            # A plain Markdown pointer must work even without the optional extension or Map.
            minimal = fixture / 'minimal'
            shutil.copytree(brain, minimal, ignore=shutil.ignore_patterns('.git', 'collection.py'))
            run('git', '-C', str(minimal), 'init', '-q')
            tracked = git('ls-files').splitlines()
            run('git', '-C', str(minimal), 'add', '--', *(p for p in tracked if p != 'tools/collection.py'))
            run('git', '-C', str(minimal), '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
                'commit', '-qm', 'Adopt without extension')
            run(sys.executable, '-B', str(minimal / 'tools/minibrain.py'), 'check')
            before = map_items()  # Before the simulated question and handoff.
            self.assertEqual({key: item['tier'] for key, item in before.items()}, {
                'approve-cover': 'now', 'deferred': 'later', 'teammate': 'team',
                'supplier': 'team', 'rollback': 'ack', 'optional': 'later', 'cutoff': 'now',
                'blocked-print': 'now', 'external': 'team',
            })
            approval = before['approve-cover']
            self.assertEqual(approval['title'], title)
            self.assertEqual(approval['summary'], fields['summary'])
            self.assertEqual((approval['now_kind'], approval['now_bucket']), ('flag', 4))
            with self.subTest('Map treats now as a switch, not prose'):
                self.assertEqual(approval['now_reason'], '')
                self.assertIs(approval['now_flag'], True)
            self.assertEqual(before['teammate']['waiting_on'], ['supplier'])
            self.assertEqual(approval['agent'], 'DEMO-A0')
            notice = before['rollback']
            self.assertEqual(notice['agent'], 'DEMO-A1')
            self.assertIn('- summary: ' + notice['summary'], news.splitlines())
            run(sys.executable, '-B', str(APP), '--demo', '--check-collections', '--brain', str(brain),
                '--collections', str(registry))
            helper('commit', '-m', 'Record pending work before asking')
            self.assertIn(hold, git('show', '--format=', '--name-only', 'HEAD'))

            # Acknowledging news does not authorize the print job or edit either record.
            acks = state / 'acks.json'
            ref = 'fyi/rollback'
            entry = {'acked_at': '2026-12-02T12:00:00Z', 'hash': notice['content_hash']}

            def acknowledge(entries):
                acks.write_text(json.dumps({'version': 1, 'acks': entries}))
                return helper('acknowledgments')

            if (os.open in os.supports_dir_fd and os.listdir in os.supports_fd
                    and all(hasattr(os, flag) for flag in ('O_NOFOLLOW', 'O_NONBLOCK', 'O_DIRECTORY'))):
                self.assertIn(ref, acknowledge({ref: entry}))
                self.assertEqual(git('status', '--porcelain'), '')
                self.assertNotIn(ref, acknowledge({}))  # Undo.
                self.assertIn(ref, acknowledge({ref: entry}))
                (brain / fyi).write_text(news + '\nNew evidence.\n')
                self.assertNotIn(ref, helper('acknowledgments'))
                entry['hash'] = map_items()['rollback']['content_hash']
                self.assertIn(ref, acknowledge({ref: entry}))
            # Confirmed awareness closes only the FYI. A partial answer keeps the same task open.
            (brain / fyi).write_text((brain / fyi).read_text().replace('state: awaiting-user', 'state: done'))
            partial = example.replace(title, 'Approve the blue cover for printing').replace(
                fields['summary'], 'Red ruled out. Confirm blue so printing can start.')
            (brain / hold).write_text(partial)
            git('add', '--', hold, fyi)
            helper('commit', '-m', 'Record partial answer and confirmed FYI awareness')
            pending = map_items()
            self.assertEqual(set(pending), set(before) - {'rollback'})
            self.assertEqual(pending['approve-cover']['tier'], 'now')
            self.assertNotEqual(pending['approve-cover']['content_hash'], approval['content_hash'])
            (brain / hold).write_text(partial.replace('state: awaiting-user', 'state: done').replace('- now: true\n', ''))
            memory.write_text(original)
            git('add', '--', hold, 'MEMORY.md')
            helper('commit', '-m', 'Close cover approval after the reply')
            after = map_items()
            self.assertEqual(set(after), set(pending) - {'approve-cover'})
            self.assertEqual(git('status', '--porcelain'), '')  # No record or save for routine work.
            self.assertFalse(marker.exists())
            marker.write_bytes((ROOT / 'VERSION').read_bytes())  # Last step after successful checks.
            self.assertEqual(marker.read_bytes(), (ROOT / 'VERSION').read_bytes())
