import json
import os
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from daemon.error_record import ErrorLog  # noqa: E402
from infra.platform import make_private_dir  # noqa: E402
from observation.blacklist import DEFAULTS, HIDDEN, Blacklist, entry_hides  # noqa: E402
from support import assert_private  # noqa: E402


class BlacklistTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / "blacklist.json"
        self.deny = {**DEFAULTS, "mode": "deny"}

    def denying(self):
        """A Blacklist on the default lists in deny mode."""
        self.path.write_text(json.dumps(self.deny), encoding="utf-8")
        return Blacklist(self.path)

    def test_defaults_hide_password_managers_and_chats_on_both_platforms(self):
        blacklist = self.denying()
        for app_id, name in (("keepassxc.exe", "KeePassXC"), ("consent.exe", "UAC"), ("weixin.exe", "Weixin"),
                             ("5319275A.WhatsAppDesktop_cv1g1gvanyjgm!App", "WhatsApp"),
                             ("Vendor.Package_0123456789abc!App", "Bitwarden"), ("com.apple.SecurityAgent", "Auth")):
            with self.subTest(app_id=app_id):
                self.assertTrue(blacklist.hides({"app": name, "bundle_id": app_id, "title": "chat"}))
                self.assertEqual(blacklist.scrub({"app": name, "bundle_id": app_id, "pid": 4}), HIDDEN)
        for app_id, name in (("slack.exe", "Slack"), ("discord.exe", "Discord"),
                             ("endfield.exe", "Arknights: Endfield Game"), ("notepad.exe", "记事本")):
            with self.subTest(allowed=app_id):
                self.assertFalse(blacklist.hides({"app": name, "bundle_id": app_id, "title": "x"}))

    def test_defaults_file_is_private_whatever_the_umask(self):
        make_private_dir(self.tmp.name)  # as agentd makes its state directory
        old = os.umask(0o022)
        try:
            Blacklist(self.path)
        finally:
            os.umask(old)
        assert_private(self, self.path)

    def test_control_panel_is_always_excluded_even_when_the_file_lists_nothing(self):
        # Every default was offered and the user removed them all.
        offered = {field: DEFAULTS[field] for field in ("bundle_ids", "app_names", "domains")}
        self.path.write_text(json.dumps({"schema": 1, "bundle_ids": [], "app_names": [], "domains": [], "incognito": False,
                                         "mode": "deny", "defaults_offered": offered}), encoding="utf-8")
        before = self.path.read_bytes()
        blacklist = Blacklist(self.path)
        bundle = "local.agenticcomplex.companion"
        self.assertTrue(blacklist.hides({"app": "Endfield", "bundle_id": bundle}))
        self.assertEqual(blacklist.scrub({"app": "Endfield", "bundle_id": bundle, "title": "private"}), HIDDEN)
        self.assertFalse(blacklist.hides({"app": "Fixture", "bundle_id": "local.agenticcomplex.controlfixture"}))
        # On Windows the helper's app_id of the packaged exe: its lower-case name.
        windows = {"app": "Agentic Complex", "bundle_id": "agentic complex.exe", "title": "private"}
        self.assertTrue(blacklist.hides(windows))
        self.assertEqual(blacklist.scrub(windows), HIDDEN)
        self.assertEqual(self.path.read_bytes(), before, "existing user blacklist is not rewritten")

    def test_a_domain_hides_its_window_and_a_shown_host_is_sent_normalized(self):
        bl = self.denying()
        safari = {"app": "Safari", "bundle_id": "com.apple.Safari"}
        self.assertEqual(bl.scrub({**safari, "url_host": "my.1password.com."}), HIDDEN)
        self.assertEqual(bl.scrub({**safari, "url_host": "GitHub.com."})["url_host"], "github.com")
        self.assertFalse(bl.hides_domain("not1password.com"))

    def test_title_pattern_and_reload_on_change(self):
        bl = self.denying()
        window = {"app": "Notes", "bundle_id": "com.apple.Notes", "title": "工资条 2026"}
        self.assertFalse(bl.hides(window))
        self.path.write_text(json.dumps({**self.deny, "title_patterns": ["工资"]}), encoding="utf-8")
        stat = self.path.stat()
        os.utime(self.path, ns=(stat.st_atime_ns, stat.st_mtime_ns + 10**9))
        self.assertTrue(bl.hides(window))

    def recording(self):
        """A Blacklist on self.path; self.codes: the errors it tells the user of."""
        self.codes = []
        return Blacklist(self.path, ErrorLog(lambda line: self.codes.append(json.loads(line)["code"])))

    def test_a_title_rule_that_does_not_compile_hides_every_window_with_a_title_and_is_recorded(self):
        self.path.write_text(json.dumps({**self.deny, "title_patterns": ["[unclosed", "工资"]}), encoding="utf-8")
        bl = self.recording()
        self.assertTrue(bl.hides({"app": "Notes", "bundle_id": "com.apple.Notes", "title": "工资条"}))
        self.assertTrue(bl.hides({"app": "Notes", "bundle_id": "com.apple.Notes", "title": "notes"}))
        self.assertFalse(bl.hides({"app": "Notes", "bundle_id": "com.apple.Notes", "title": ""}))
        self.assertEqual(self.codes, ["blacklist_pattern_invalid"])

    def test_an_unreadable_file_hides_every_window_and_is_recorded(self):
        # A list written as one string would otherwise be read as its characters.
        malformed = ({**self.deny, "domains": "bank.com"}, {**self.deny, "bundle_ids": ["com.bank.app", 5]},
                     {**self.deny, "allow": {**DEFAULTS["allow"], "app_names": "bank.com"}})
        for text in ("{not json", "[]", *map(json.dumps, malformed)):
            with self.subTest(text=text):
                self.path.write_text(text, encoding="utf-8")
                bl = self.recording()
                for window in ({}, {"app": "TextEdit", "bundle_id": "com.apple.TextEdit", "title": "notes"},
                               {"app": "Safari", "bundle_id": "com.apple.Safari", "url_host": "example.com"}):
                    self.assertTrue(bl.hides(window))
                self.assertTrue(bl.hides_domain("example.com"))
                self.assertEqual(bl.scrub({"app": "TextEdit", "title": "notes"}), HIDDEN)
                self.assertIn("blacklist_unreadable", self.codes)
        # Once the file is whole again its lists apply.
        self.path.write_text(json.dumps(self.deny), encoding="utf-8")
        os.utime(self.path, ns=(self.path.stat().st_atime_ns, self.path.stat().st_mtime_ns + 10**9))
        self.assertFalse(bl.hides({"app": "TextEdit", "bundle_id": "com.apple.TextEdit", "title": "notes"}))

    def test_an_unreadable_file_is_not_overwritten_by_an_edit(self):
        self.path.write_text("{not json", encoding="utf-8")
        bl = Blacklist(self.path)
        for edit in (lambda: bl.add("app_names", "Notes"), lambda: bl.add("app_names", "Notes", allow=True),
                     lambda: bl.set_mode("deny"), bl.restore_defaults):
            with self.assertRaises(RuntimeError):
                edit()
        self.assertEqual(self.path.read_text(encoding="utf-8"), "{not json")

    def test_defaults_new_to_this_version_join_an_existing_file_and_removed_ones_stay_out(self):
        fields = ("bundle_ids", "app_names", "domains")
        offered = {field: list(DEFAULTS[field]) for field in fields}
        old = {field: [v for v in DEFAULTS[field] if v not in ("dashlane.exe", "consent.exe", "Dashlane")]
               for field in fields}
        for name, stored, kept_out in (
                # No record of what was offered: what the file lacks may be new or removed; it is hidden to be safe.
                ("no record", {**self.deny, **old, "bundle_ids": old["bundle_ids"] + ["com.bank.app"]}, ()),
                ("removed by the user", {**self.deny, **old, "defaults_offered": {**offered}},
                 (("bundle_ids", "dashlane.exe"), ("bundle_ids", "consent.exe"), ("app_names", "Dashlane"))),
                ("new in this version", {**self.deny, **old, "defaults_offered": old}, ())):
            with self.subTest(name):
                self.path.write_text(json.dumps(stored), encoding="utf-8")
                bl = Blacklist(self.path)
                data = json.loads(self.path.read_text(encoding="utf-8"))
                for field in fields:
                    expected = [v for v in DEFAULTS[field] if (field, v) not in kept_out]
                    self.assertEqual(sorted(set(data[field]) & set(DEFAULTS[field])), sorted(expected), field)
                    self.assertEqual(data["defaults_offered"][field], DEFAULTS[field])
                self.assertEqual(bl.hides({"app": "Dashlane", "bundle_id": "dashlane.exe"}), not kept_out)
                if name == "no record":
                    self.assertIn("com.bank.app", data["bundle_ids"])
                # A second start adds nothing back.
                bl.remove("bundle_ids", "lastpass.exe")
                Blacklist(self.path)
                self.assertNotIn("lastpass.exe", json.loads(self.path.read_text(encoding="utf-8"))["bundle_ids"])

    def test_a_rule_that_names_a_folder_hides_a_windows_path_however_its_slashes_are_written(self):
        bl = Blacklist(self.path)
        for rule in ("work/secret-garden", "work\\secret-garden", "work\\\\secret-garden"):
            with self.subTest(rule):
                bl.add("title_patterns", rule)
                self.assertTrue(bl.hides_text("C:\\work\\secret-garden"))
                self.assertFalse(bl.hides_text("C:\\work\\orchard"))
                for folder, hidden in (("secret-garden", True), ("orchard", False)):
                    window = {"app": "Editor", "bundle_id": "editor.exe", "url_host": None, "title": f"plan.txt - C:\\work\\{folder}"}
                    self.assertEqual((bl.hides(window), entry_hides("title_patterns", rule, window)), (hidden, hidden))
                bl.remove("title_patterns", rule)


if __name__ == "__main__":
    unittest.main()
