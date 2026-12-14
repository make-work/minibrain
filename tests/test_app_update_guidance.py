"""Static checks for the app upgrade instructions."""
from pathlib import Path
import unittest

SETUP = Path(__file__).resolve().parents[1] / "plugins/app/SETUP.md"


class AppUpdateGuidanceTests(unittest.TestCase):
    def setUp(self):
        section = SETUP.read_text(encoding="utf-8").split("## Update, stop, remove\n", 1)[1]
        update = section.split("### Stop and remove", 1)[0]
        self.before, _, self.after = update.partition("Stop the app")

    def test_confirm_startup_before_stopping(self):
        self.assertRegex(self.before, r"stale.*--login-item off.*never authorizes")
        self.assertRegex(self.before, r"Unclear or conflicting.*Ask")
        self.assertRegex(self.before, r"Login enabled, app stopped.*immediately.*Ask.*defer")
        self.assertNotIn("--login-item on", self.before)
        self.assertNotIn("rerun the start command from `INSTALL.md`", self.after)

    def test_restore_only_the_chosen_mode(self):
        self.assertRegex(self.after, r"--login-item off.*temporary.*Replace")
        self.assertRegex(self.after, r"Login enabled\..*--login-item on.*only if.*running.*approved")
        self.assertRegex(self.after, r"Running manually\..*Replay.*without `--login-item on`.*only if.*manually")
        self.assertRegex(self.after, r"Intentionally stopped\..*Leave.*stopped")

    def test_capture_custom_settings_before_stopping(self):
        self.assertIn("interpreter", self.before)
        for option in ("--port", "--state-dir", "--collections", "--app-support"):
            self.assertIn(option, self.before)
        self.assertRegex(self.after, r"Reuse.*interpreter.*all options")
