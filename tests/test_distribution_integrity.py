"""Distribution packaging checks, not host-loading or fresh-agent evidence."""

import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import textwrap
import unittest
from urllib.parse import unquote, urlsplit


ROOT = Path(__file__).resolve().parents[1]


def outside_fences(text):
    """Only the prose syntax used here; illustrative code is not a live link."""
    fence = None
    lines = []
    for line in text.splitlines():
        marker = re.match(r"^\s{0,3}(`{3,}|~{3,})(.*)$", line)
        if fence:
            if marker and marker[1][0] == fence[0] and len(marker[1]) >= len(fence) and not marker[2].strip():
                fence = None
        elif marker:
            fence = marker[1]
        else:
            lines.append(line)
    return "\n".join(lines)


def heading_anchors(text):
    """GitHub-style anchors for this distribution's simple ATX headings."""
    anchors = set()
    for heading in re.findall(r"^#{1,6} (.+?)\s*#*\s*$", outside_fences(text), re.MULTILINE):
        base = re.sub(r"[^\w\- ]", "", heading.lower()).replace(" ", "-")
        anchor = base
        suffix = 0
        while anchor in anchors:
            suffix += 1
            anchor = f"{base}-{suffix}"
        anchors.add(anchor)
    return anchors


class DistributionLinkTests(unittest.TestCase):
    def test_starter_carries_the_distribution_license(self):
        notice = (ROOT / "LICENSE").read_bytes()
        self.assertTrue(notice.startswith(b"MIT License\n"))
        self.assertIn(b"Copyright (c) ", notice)
        self.assertEqual((ROOT / "starter/licenses/minibrain.txt").read_bytes(), notice)

    def test_current_version_has_a_changelog_section_and_upgrade_row(self):
        version = (ROOT / "VERSION").read_text(encoding="utf-8").strip()
        changelog = (ROOT / "CHANGELOG.md").read_text(encoding="utf-8")
        self.assertIn(f"\n## {version}\n", changelog)
        self.assertIn(f"| [{version}](", changelog)

    def test_release_file_names_the_release_each_component_last_changed_in(self):
        # Invariant: a component's version is the repository release (tag v<version>) in which it last changed.
        def numbers(text):
            self.assertRegex(text, r"\A[0-9]+\.[0-9]+\.[0-9]+\Z")
            return tuple(map(int, text.split(".")))

        version = (ROOT / "VERSION").read_text(encoding="utf-8").strip()
        release = json.loads((ROOT / "RELEASE.json").read_text(encoding="utf-8"))
        self.assertIs(type(release["schema"]), int)
        self.assertEqual(release["schema"], 1)
        for component in ("starter", "app"):
            with self.subTest(component=component):
                self.assertLessEqual(numbers(release[component]["version"]), numbers(version))
                summary = release[component]["summary"]
                self.assertTrue(summary.strip())
                self.assertLessEqual(len(summary), 200)
                self.assertTrue(summary.isprintable(), "One line, no control characters")

        def git(*args):
            return subprocess.run(["git", "-C", str(ROOT), *args], capture_output=True, text=True)

        # An archive has no .git, and a shallow clone may have no tags.
        if not shutil.which("git") or not (ROOT / ".git").exists():
            self.skipTest("Not a Git checkout")
        tags = [tag[1:] for tag in git("tag", "--list", "v*", "--merged", "HEAD").stdout.split()
                if re.fullmatch(r"v[0-9]+\.[0-9]+\.[0-9]+", tag)]
        earlier = [tag for tag in tags if numbers(tag) < numbers(version)]
        if not earlier:
            self.skipTest("No previous release tag")
        previous = "v" + max(earlier, key=numbers)
        # Refreshing version stamps and the manifest alone doesn't count as an app change.
        stamps = [f":(exclude)plugins/app/{name}" for name in ("VERSION", "STARTER_VERSION", "MANIFEST.sha256")]
        for component, paths in (("starter", ["starter"]), ("app", ["plugins/app", *stamps])):
            with self.subTest(component=component, previous=previous):
                changed = git("diff", "--quiet", previous, "--", *paths).returncode
                self.assertIn(changed, (0, 1))
                if changed:
                    self.assertEqual(release[component]["version"], version)
                    continue
                # Unchanged: keep the earlier version, because a bump would announce an update that changes nothing.
                shown = git("show", f"{previous}:RELEASE.json")
                if shown.returncode == 0:
                    self.assertEqual(release[component]["version"], json.loads(shown.stdout)[component]["version"])
                else:  # That release predates RELEASE.json.
                    self.assertNotEqual(release[component]["version"], version)

    def test_relative_markdown_links_and_section_anchors_resolve(self):
        # Historical source accounts are prose; template snippets inside fences
        # and intentionally synthetic [[wikilinks]] are not installed targets.
        sources = [ROOT / "README.md", ROOT / "CONTRIBUTING.md", ROOT / "SETUP.md"]
        sources.extend(sorted((ROOT / "starter").rglob("*.md")))
        sources.extend(sorted((ROOT / "plugins").rglob("*.md")))
        checked = 0
        for source in sources:
            text = outside_fences(source.read_text(encoding="utf-8"))
            for destination in re.findall(r"\[[^\]\n]+\]\(([^)\n]+)\)", text):
                link = urlsplit(destination)
                if link.scheme or link.netloc:
                    continue
                with self.subTest(source=source.relative_to(ROOT), destination=destination):
                    target = (source.parent / unquote(link.path)).resolve() if link.path else source
                    self.assertTrue(ROOT in target.parents, "Distribution link escapes its root")
                    self.assertTrue(target.is_file(), "Relative link target is missing")
                    if link.fragment:
                        self.assertIn(unquote(link.fragment), heading_anchors(target.read_text(encoding="utf-8")))
                    checked += 1
        self.assertGreater(checked, 0)


@unittest.skipUnless(shutil.which("git"), "Git is required for the copied-template smoke test")
class CopiedTemplateSmokeTests(unittest.TestCase):
    def test_adapted_starter_forms_a_valid_disposable_brain(self):
        source = ROOT / "starter"
        files = [path.relative_to(source).as_posix() for path in source.rglob("*")
                 if path.is_file() and not any(part == "__pycache__" for part in path.parts)
                 and path.name != ".DS_Store" and path.suffix != ".pyc"]
        self.assertIn(".agents/skills/reflect/SKILL.md", files)
        self.assertIn("MAP.md", files)
        self.assertIn("licenses/minibrain.txt", files)
        self.assertNotIn("LICENSE", files)
        self.assertIn("tools/minibrain.py", files)
        self.assertNotIn("tools/kb.py", files)
        self.assertFalse(any(path.endswith(".example") for path in files))

        # Inherited Git overrides must not redirect commands outside this fixture.
        env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
        env.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull,
                   GIT_CONFIG_COUNT="2", GIT_CONFIG_KEY_0="maintenance.auto", GIT_CONFIG_VALUE_0="false",
                   GIT_CONFIG_KEY_1="gc.auto", GIT_CONFIG_VALUE_1="0")
        with tempfile.TemporaryDirectory(prefix="minibrain-copied-templates-") as directory:
            brain = Path(directory)
            for name in files:
                target = brain / name
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(source / name, target)

            # Synthetic adoption values belong in this fixture, not the starter.
            # Operating instructions and [[wikilinks]] are not adoption fields.
            fields = {
                "user's intended outcomes and scope": "Maintain a synthetic project memory",
                "delegated actions and conditions": "maintain this synthetic memory",
                "decisions requiring approval": "scope changes, spending and publication",
                "approved storage, backup, remote and search-index policy": "private local Git only; no remote, backup or search index",
                "evidence date": "2026-01-01",
                "current goal": "Choose the next synthetic task",
                "area": "Synthetic memory",
                "user-assigned agent name": "TestWriter",
                "assignment date": "2026-01-01",
                "scope and overlap constraints": "One writer; helpers read-only",
                "subject": "Next task",
                "state": "WAITING on user",
                "owner": "TestWriter",
                "next action": "obtain the task choice",
                "hold and reopening condition, or none": "await user choice; reopen on response",
                "current state, decisions and constraints": "The synthetic user has not chosen a task; no implementation is authorised",
                "owner, next action, decision-maker and reopening condition where applicable": "TestWriter requests the user's task choice; reopen on response",
                "ref or commit; note uncommitted source changes": "disposable test fixture; no published source revision claimed",
                "adoption date": "2026-01-01",
                "changes and reasons, or none": "synthetic values for packaging verification only",
                "checks, results and limitations": "checks pending; no host-loading claim",
                "durable decision or change; superseded state and effects on pending work, if any": "Synthetic user reserved the task choice; no previous decision superseded",
            }
            placeholder = re.compile(r"(?<!\[)\[([^\[\]\n]+)\](?![\](])")
            seen = set()

            def fill(match):
                key = match[1]
                self.assertIn(key, fields, "New adoption field needs an explicit fixture value")
                seen.add(key)
                return fields[key]

            for path in brain.rglob("*.md"):
                text = path.read_text(encoding="utf-8")
                if path == brain / "AGENTS.md":
                    opening, body = text.split("# Agent instructions", 1)
                    text = opening + "# Agent instructions" + placeholder.sub(fill, body)
                    self.assertFalse(placeholder.search(text.split("# Agent instructions", 1)[1]))
                elif path != brain / "CLAUDE.md":
                    text = placeholder.sub(fill, text)
                    self.assertFalse(placeholder.search(text))
                path.write_text(text, encoding="utf-8")
            self.assertEqual(seen, set(fields), "Fixture values must match the actual starter fields")

            def run(*args, expected=0):
                result = subprocess.run(args, cwd=brain, env=env, text=True,
                                        capture_output=True, timeout=15)
                self.assertEqual(result.returncode, expected, result.stdout + result.stderr)
                return result.stdout

            self.assertEqual((brain / "CLAUDE.md").read_text(), "@AGENTS.md\n")
            self.assertEqual(
                (brain / "AGENTS.md").read_text().split("# Agent instructions", 1)[0],
                (source / "AGENTS.md").read_text().split("# Agent instructions", 1)[0],
                "Adoption must preserve the starter's operating instructions",
            )

            # Exercise the installed FYI example as a real record in the copied brain.
            instructions = (brain / "AGENTS.md").read_text(encoding="utf-8")
            example = re.search(r"^- \*\*FYIs\*\* \(`collection\.fyi/`\).*?^  ```markdown\n(.*?)^  ```",
                                instructions, re.MULTILINE | re.DOTALL)
            self.assertIsNotNone(example)
            notice = Path("collection.fyi/rollback.md")
            (brain / notice.parent).mkdir(exist_ok=True)
            (brain / notice).write_text(textwrap.dedent(example[1]), encoding="utf-8")
            files.append(notice.as_posix())

            run("git", "init", "-q")
            run("git", "config", "user.name", "Synthetic Test")
            run("git", "config", "user.email", "test@example.invalid")
            run("git", "config", "commit.gpgsign", "false")
            run("git", "add", "--", *files)
            initial = run(sys.executable, "tools/minibrain.py", "check", "--staged", expected=1)
            problems = [line for line in initial.splitlines() if line.startswith("PROBLEM:")]
            self.assertEqual(len(problems), 1, initial)
            self.assertIn("no commits yet", problems[0])
            run("git", "commit", "-qm", "Create synthetic copied-template brain")
            self.assertEqual(run("git", "show", "HEAD:licenses/minibrain.txt"), (ROOT / "LICENSE").read_text())
            for name in ("reflect", "resume", "checkpoint", "writers"):
                skill = f".agents/skills/{name}/SKILL.md"
                run("git", "cat-file", "-e", "HEAD:" + skill)
                run("git", "check-ignore", "--no-index", "--", skill, expected=1)
            for args in (("check",), ("check", "--staged")):
                self.assertNotIn("PROBLEM:", run(sys.executable, "tools/minibrain.py", *args))
            self.assertEqual(run("git", "status", "--porcelain"), "")


if __name__ == "__main__":
    unittest.main()
