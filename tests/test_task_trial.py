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

            registry = fixture / 'collections.json'
            registry.write_text(json.dumps([{'id': key, 'collection': str(brain / folder)} for key, folder in (
                ('tasks', 'collection.tasks'), ('fyi', 'collection.awaiting-acknowledgment'))]))

            def map_items():
                data = json.loads(run(sys.executable, '-B', str(APP), '--demo', '--json', '--collections', str(registry)))
                return {item['id']: item for block in data['collections'] for item in block['items']}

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
            example = textwrap.dedent(rule.split('```markdown\n', 1)[1].split('  ```', 1)[0])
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
            fyi = record(ack, 'unexpected-proof', 'awaiting-user', now='true')
            git('add', '--', hold, deferred, teammate, supplier, fyi)
            self.assertEqual(set(git('diff', '--cached', '--name-only').splitlines()),
                             {hold, deferred, teammate, supplier, fyi})
            before = map_items()  # Before the simulated question and handoff.
            self.assertEqual({key: item['tier'] for key, item in before.items()}, {
                'approve-cover': 'now', 'deferred': 'later', 'teammate': 'team',
                'supplier': 'team', 'unexpected-proof': 'ack',
            })
            approval = before['approve-cover']
            self.assertEqual(approval['title'], title)
            self.assertEqual(approval['summary'], fields['summary'])
            self.assertEqual((approval['now_kind'], approval['now_bucket']), ('flag', 2))
            with self.subTest('Map treats now as a switch, not prose'):
                self.assertEqual(approval['now_reason'], '')
                self.assertIs(approval['now_flag'], True)
            self.assertEqual(before['teammate']['waiting_on'], ['supplier'])
            self.assertIn('top-bar Attention', run(sys.executable, '-B', str(APP), '--demo',
                                                    '--check-collections', '--collections', str(registry)))
            helper('commit', '-m', 'Record pending work before asking')
            self.assertIn(hold, git('show', '--format=', '--name-only', 'HEAD'))

            record(task, 'approve-cover', 'done')  # Simulated reply resolves the hold.
            git('add', '--', hold)
            helper('commit', '-m', 'Close cover approval after the reply')
            after = map_items()
            self.assertEqual(set(after), set(before) - {'approve-cover'})
            self.assertEqual(git('status', '--porcelain'), '')  # No record or save for routine work.
            self.assertFalse(marker.exists())
            marker.write_bytes((ROOT / 'VERSION').read_bytes())  # Last step after successful checks.
            self.assertEqual(marker.read_bytes(), (ROOT / 'VERSION').read_bytes())
