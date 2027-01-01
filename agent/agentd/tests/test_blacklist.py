import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from brain.egress import EgressPolicy  # noqa: E402
from daemon.error_record import ErrorLog  # noqa: E402
from infra.platform import make_private_dir  # noqa: E402
from observation.blacklist import DEFAULTS, HIDDEN, Blacklist, entry_deletes, entry_hides  # noqa: E402
from support import assert_private  # noqa: E402


class BlacklistTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / "blacklist.json"

    def test_defaults_hide_password_managers_and_chats_on_both_platforms(self):
        blacklist = Blacklist(self.path)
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
        self.path.write_text(json.dumps({"schema": 1, "bundle_ids": [], "app_names": [], "domains": [],
                                         "defaults_offered": offered}), encoding="utf-8")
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
        bl = Blacklist(self.path)
        safari = {"app": "Safari", "bundle_id": "com.apple.Safari"}
        self.assertEqual(bl.scrub({**safari, "url_host": "my.1password.com."}), HIDDEN)
        self.assertEqual(bl.scrub({**safari, "url_host": "GitHub.com."})["url_host"], "github.com")
        self.assertFalse(bl.hides_domain("not1password.com"))

    def test_a_title_rule_and_reload_on_change(self):
        bl = Blacklist(self.path)
        window = {"app": "Notes", "bundle_id": "com.apple.Notes", "title": "工资条 2026"}
        self.assertFalse(bl.hides(window))
        self.path.write_text(json.dumps({**DEFAULTS, "titles": ["工资"]}), encoding="utf-8")
        stat = self.path.stat()
        os.utime(self.path, ns=(stat.st_atime_ns, stat.st_mtime_ns + 10**9))
        self.assertTrue(bl.hides(window))

    def test_a_deleted_mailbox_rule_takes_the_titles_kept_with_a_masked_address(self):
        bl, mask = Blacklist(self.path), EgressPolicy().kept
        address = "orchid@example.org"
        for rule, other in ((address, "Inbox - other@example.org"), ("Inbox - " + address, mask("Sent - " + address))):
            bl.add("titles", rule)
            for title, hidden in ((mask("Inbox - " + address), True), (other, False), (mask("Inbox - 13812345678"), False)):
                window = {"title": title, "url_host": "mail.example.org"}
                self.assertEqual((bl.hides(window), entry_deletes("titles", rule, window)), (False, hidden), title)
            bl.remove("titles", rule)

    def recording(self):
        """A Blacklist on self.path; self.codes: the errors it tells the user of."""
        self.codes = []
        return Blacklist(self.path, ErrorLog(lambda line: self.codes.append(json.loads(line)["code"])))

    def test_a_title_pattern_of_an_earlier_version_hides_every_window_until_it_is_removed(self):
        self.path.write_text(json.dumps({**DEFAULTS, "title_patterns": ["工资", "^bank$", "C++"]}), encoding="utf-8")
        bl = Blacklist(self.path)
        data = json.loads(self.path.read_text(encoding="utf-8"))
        self.assertEqual((data["titles"], data["title_patterns"]), (["工资"], ["^bank$", "C++"]), "one without pattern characters is plain text")
        notes = {"app": "Notes", "bundle_id": "com.apple.Notes"}
        self.assertTrue(bl.hides({**notes, "title": "notes"}))
        self.assertTrue(bl.hides({**notes, "title": ""}))
        for rule in ("^bank$", "C++"):
            bl.remove("title_patterns", rule)
        self.assertFalse(bl.hides({**notes, "title": "notes"}))
        self.assertTrue(bl.hides({**notes, "title": "工资条"}))

    def test_a_list_of_the_only_windows_to_read_hides_every_window_until_it_is_forgotten_and_the_exclusions_can_be_written_before(self):
        self.path.write_text(json.dumps({**DEFAULTS, "mode": "allow", "allow": {"app_names": ["Notes"]}, "title_patterns": ["工资"]}),
                             encoding="utf-8")
        bl = self.recording()
        notes, slack = {"app": "Notes", "bundle_id": "com.apple.Notes", "title": "notes"}, {"app": "Slack"}
        self.assertTrue(bl.add("app_names", "Slack"))
        self.assertTrue(bl.hides(notes))
        self.assertTrue(bl.hides_domain("example.com"))
        self.assertTrue(bl.forget_only_listed())
        self.assertEqual([bl.hides(window) for window in (notes, slack, {**notes, "title": "工资条"})], [False, True, True])
        self.assertEqual(json.loads(self.path.read_text(encoding="utf-8"))["allow"], {"app_names": ["Notes"]})
        self.assertEqual(self.codes, [])

    def test_an_unreadable_file_hides_every_window_and_is_recorded(self):
        # A list written as one string would otherwise be read as its characters.
        malformed = ({**DEFAULTS, "domains": "bank.com"}, {**DEFAULTS, "bundle_ids": ["com.bank.app", 5]}, {**DEFAULTS, "titles": "工资"})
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
        self.path.write_text(json.dumps(DEFAULTS), encoding="utf-8")
        os.utime(self.path, ns=(self.path.stat().st_atime_ns, self.path.stat().st_mtime_ns + 10**9))
        self.assertFalse(bl.hides({"app": "TextEdit", "bundle_id": "com.apple.TextEdit", "title": "notes"}))

    def test_a_file_gone_or_held_by_another_process_hides_every_window_until_it_is_back(self):
        bl = self.recording()
        notes = {"app": "Notes", "bundle_id": "com.apple.Notes"}
        self.assertFalse(bl.hides(notes))
        aside = self.path.with_name("aside.json")
        self.path.rename(aside)
        self.assertTrue(bl.hides(notes))
        self.assertEqual(self.codes, ["blacklist_unreadable"])
        aside.rename(self.path)
        with mock.patch.object(Path, "read_text", side_effect=PermissionError(13, "held")):
            self.assertTrue(bl.hides(notes))
        self.assertFalse(bl.hides(notes), "the same file, readable again")

    def test_a_rewrite_of_the_same_size_within_one_clock_tick_is_seen(self):
        text = json.dumps({**DEFAULTS, "app_names": ["Notes"]})
        self.path.write_text(text, encoding="utf-8")
        bl = Blacklist(self.path)
        stat, text = self.path.stat(), self.path.read_text(encoding="utf-8")
        rules = bl.rules()
        self.assertIs(bl.rules(), rules, "an unchanged file keeps its rules object: the caches of its readers hang on it")
        self.path.write_text(text.replace('"Notes"', '"Slack"'), encoding="utf-8")
        os.utime(self.path, ns=(stat.st_atime_ns, stat.st_mtime_ns))
        self.assertTrue(bl.hides({"app": "Slack"}))

    def test_an_unreadable_file_is_not_overwritten_by_an_edit(self):
        self.path.write_text("{not json", encoding="utf-8")
        bl = Blacklist(self.path)
        for edit in (lambda: bl.add("app_names", "Notes"), bl.restore_defaults):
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
                ("no record", {**DEFAULTS, **old, "bundle_ids": old["bundle_ids"] + ["com.bank.app"]}, ()),
                ("removed by the user", {**DEFAULTS, **old, "defaults_offered": {**offered}},
                 (("bundle_ids", "dashlane.exe"), ("bundle_ids", "consent.exe"), ("app_names", "Dashlane"))),
                ("new in this version", {**DEFAULTS, **old, "defaults_offered": old}, ())):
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

    def test_the_file_says_which_built_in_entries_the_user_added_themself(self):
        bl = Blacklist(self.path)
        bl.remove("app_names", "WeChat")
        bl.remove("domains", "paypal.com")
        bl.restore_defaults()
        added = lambda: {field: values for field, values in json.loads(self.path.read_text(encoding="utf-8")).get("user_added", {}).items() if values}  # noqa: E731
        self.assertEqual(added(), {}, "a restored entry is built in")
        bl.remove("app_names", "WeChat")
        self.assertTrue(bl.add("app_names", "WeChat"))
        self.assertFalse(bl.add("domains", "paypal.com"), "it was there")
        self.assertEqual(added(), {"app_names": ["WeChat"], "domains": ["paypal.com"]})
        self.assertEqual(json.loads(self.path.read_text(encoding="utf-8"))["domains"].count("paypal.com"), 1)
        Blacklist(self.path).remove("app_names", "WeChat")
        self.assertEqual(added(), {"domains": ["paypal.com"]})

    def test_an_app_id_with_capitals_hides_its_windows_program(self):
        bl = Blacklist(self.path)
        rule = "org.app.exe"  # as the settings keep an id the user picked
        bl.add("bundle_ids", rule)
        window = {"app": "App", "bundle_id": "org.App.EXE", "url_host": None, "title": "a"}
        self.assertEqual((bl.hides(window), entry_hides("bundle_ids", rule, window)), (True, True))

    def test_a_rule_that_names_a_folder_hides_a_windows_path_however_its_slashes_are_written(self):
        bl = Blacklist(self.path)
        for rule in ("work/secret-garden", "work\\secret-garden"):
            with self.subTest(rule):
                bl.add("titles", rule)
                self.assertTrue(bl.hides_text("C:\\work\\secret-garden"))
                self.assertFalse(bl.hides_text("C:\\work\\orchard"))
                for folder, hidden in (("secret-garden", True), ("orchard", False)):
                    window = {"app": "Editor", "bundle_id": "editor.exe", "url_host": None, "title": f"plan.txt - C:\\work\\{folder}"}
                    self.assertEqual((bl.hides(window), entry_hides("titles", rule, window)), (hidden, hidden))
                bl.remove("titles", rule)
