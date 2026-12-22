import json
import os
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from daemon.error_record import ErrorLog  # noqa: E402
from daemon.lifecycle import LifecycleMixin  # noqa: E402
from infra.platform import make_private_dir  # noqa: E402
from observation.blacklist import DEFAULTS, HIDDEN, Blacklist, entry_hides  # noqa: E402
from support import assert_private, needs_modes  # noqa: E402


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

    def test_defaults_hide_the_same_apps_on_windows_by_the_helpers_app_id(self):
        blacklist = self.denying()
        for app_id, name in (("1password.exe", "1Password"), ("bitwarden.exe", "Bitwarden"), ("keepassxc.exe", "KeePassXC"),
                             ("keepass.exe", "KeePass"), ("dashlane.exe", "Dashlane"), ("lastpass.exe", "LastPass"),
                             ("protonpass.exe", "Proton Pass"), ("enpass.exe", "Enpass"), ("nordpass.exe", "NordPass"),
                             ("credentialuibroker.exe", "Windows Security"), ("consent.exe", "UAC"),
                             ("wechat.exe", "WeChat"), ("weixin.exe", "Weixin"), ("qq.exe", "QQ"),
                             ("telegram.exe", "Telegram Desktop"), ("whatsapp.exe", "WhatsApp"),
                             ("5319275A.WhatsAppDesktop_cv1g1gvanyjgm!App", "WhatsApp"),
                             ("line.exe", "LINE"), ("phoneexperiencehost.exe", "Phone Link"),
                             ("Microsoft.YourPhone_8wekyb3d8bbwe!App", "手机连接")):
            with self.subTest(app_id=app_id):
                self.assertTrue(blacklist.hides({"app": name, "bundle_id": app_id, "title": "chat"}))
                self.assertEqual(blacklist.scrub({"app": name, "bundle_id": app_id, "pid": 4}), HIDDEN)
        for name in ("1Password", "Bitwarden", "KeePass", "KeePassXC", "Dashlane", "LastPass", "Proton Pass", "Enpass",
                     "NordPass", "WeChat", "Weixin", "微信", "QQ", "Telegram Desktop", "WhatsApp", "LINE"):
            with self.subTest(packaged=name):
                self.assertTrue(blacklist.hides({"app": name, "bundle_id": "Vendor.Package_0123456789abc!App"}))
        for bundle_id in ("org.keepassxc.keepassxc", "com.keepassium.macos", "com.hicknhacksoftware.MacPass",
                          "com.strongboxsafe.Strongbox", "com.dashlane.Dashlane", "com.lastpass.LastPass",
                          "me.proton.pass.electron", "in.sinew.Enpass-Desktop", "com.nordpass.macos.NordPass",
                          "com.apple.SecurityAgent", "com.apple.LocalAuthentication.UIAgent", "com.apple.CoreAuthUI"):
            with self.subTest(bundle_id=bundle_id):
                self.assertTrue(blacklist.hides({"app": "Auth", "bundle_id": bundle_id, "title": "prompt"}))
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

    @needs_modes
    def test_an_open_existing_file_is_tightened_at_load(self):
        self.path.write_text(json.dumps(DEFAULTS), encoding="utf-8")
        self.path.chmod(0o644)
        Blacklist(self.path)
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o600)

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

    def test_domain_matches_host_or_subdomain_only(self):
        bl = self.denying()
        self.assertTrue(bl.hides_domain("icbc.com.cn"))
        self.assertTrue(bl.hides_domain("mybank.icbc.com.cn"))
        self.assertFalse(bl.hides_domain("noticbc.com.cn"))
        self.assertFalse(bl.hides_domain("github.com"))

    def test_a_host_in_another_case_or_with_its_root_dot_is_the_same_host(self):
        bl = self.denying()
        safari = {"app": "Safari", "bundle_id": "com.apple.Safari"}
        for host in ("1password.com.", "1Password.COM", "my.1password.com."):
            with self.subTest(host=host):
                self.assertTrue(bl.hides({**safari, "url_host": host}))
                self.assertEqual(bl.scrub({**safari, "url_host": host}), HIDDEN)
                self.assertTrue(entry_hides("domains", "1password.com", {"url_host": host}))
        self.assertEqual(bl.scrub({**safari, "url_host": "GitHub.com."})["url_host"], "github.com")

    def test_title_pattern_and_reload_on_change(self):
        bl = self.denying()
        window = {"app": "Notes", "bundle_id": "com.apple.Notes", "title": "工资条 2026"}
        self.assertFalse(bl.hides(window))
        self.path.write_text(json.dumps({**self.deny, "title_patterns": ["工资"]}), encoding="utf-8")
        stat = self.path.stat()
        os.utime(self.path, ns=(stat.st_atime_ns, stat.st_mtime_ns + 10**9))
        self.assertTrue(bl.hides(window))

    def test_an_empty_allow_list_hides_everything(self):
        self.path.write_text(json.dumps({**DEFAULTS, "mode": "allow"}), encoding="utf-8")
        bl = Blacklist(self.path)
        for window in ({"app": "Code", "bundle_id": "com.microsoft.VSCode"}, {"app": "Safari", "url_host": "github.com"},
                       {"app": None, "bundle_id": None}, {}):
            with self.subTest(window=window):
                self.assertTrue(bl.hides(window))
        self.assertTrue(bl.hides_domain("github.com"))
        self.assertEqual(bl.scrub({"app": "Code", "bundle_id": "com.microsoft.VSCode"}), HIDDEN)

    def test_allow_mode_shows_only_listed_apps_and_browser_hosts(self):
        allow = {"bundle_ids": ["com.microsoft.VSCode", "local.agenticcomplex.companion"], "app_names": ["Terminal"],
                 "domains": ["GitHub.com", "icbc.com.cn"]}
        self.path.write_text(json.dumps({**DEFAULTS, "mode": "allow", "title_patterns": ["工资"], "allow": allow}), encoding="utf-8")
        bl = Blacklist(self.path)
        for window, hidden in (
                ({"app": "Code", "bundle_id": "com.microsoft.VSCode", "title": "日志"}, False),
                ({"app": "Code", "bundle_id": "com.microsoft.VSCode", "title": "工资"}, True),
                ({"app": "terminal", "bundle_id": "com.apple.Terminal"}, False),
                ({"app": "Notes", "bundle_id": "com.apple.Notes"}, True),
                ({"app": "Safari", "bundle_id": "com.apple.Safari"}, True),
                ({"app": "Safari", "bundle_id": "com.apple.Safari", "url_host": "gist.GITHUB.com"}, False),
                ({"app": "Safari", "bundle_id": "com.apple.Safari", "url_host": "mybank.icbc.com.cn"}, True),
                ({"app": "Safari", "bundle_id": "com.apple.Safari", "url_host": "notgithub.com"}, True),
                ({"app": "Code", "bundle_id": "com.microsoft.VSCode", "url_host": "example.com"}, True),
                ({"app": "Code", "bundle_id": "com.microsoft.VSCode", "url_host": ""}, False),
                ({"app": "Endfield", "bundle_id": "local.agenticcomplex.companion"}, True)):
            with self.subTest(window=window):
                self.assertEqual(bl.hides(window), hidden)
        for host, hidden in (("github.com", False), ("API.github.com", False), ("example.com", True),
                             ("hubgithub.com", True)):
            with self.subTest(host=host):
                self.assertEqual(bl.hides_domain(host), hidden)

    def test_a_deny_entry_hides_an_allowed_app_in_allow_mode(self):
        bl = Blacklist(self.path)
        window = {"app": "Code", "bundle_id": "com.microsoft.VSCode"}
        bl.add("app_names", "Code", allow=True)
        self.assertFalse(bl.hides(window))
        self.assertTrue(bl.add("app_names", "Code"))
        self.assertTrue(bl.hides(window))

    def errors(self):
        """The records the Blacklists made by recording() wrote."""
        return getattr(self, "records", [])

    def recording(self):
        """A Blacklist on self.path that records into self.records."""
        self.records = getattr(self, "records", [])
        return Blacklist(self.path, ErrorLog(lambda line: self.records.append(json.loads(line))))

    def test_a_title_rule_that_does_not_compile_hides_every_window_with_a_title_and_is_recorded(self):
        self.path.write_text(json.dumps({**self.deny, "title_patterns": ["[unclosed", "工资"]}), encoding="utf-8")
        bl = self.recording()
        self.assertTrue(bl.hides({"app": "Notes", "bundle_id": "com.apple.Notes", "title": "工资条"}))
        self.assertTrue(bl.hides({"app": "Notes", "bundle_id": "com.apple.Notes", "title": "notes"}))
        self.assertFalse(bl.hides({"app": "Notes", "bundle_id": "com.apple.Notes", "title": ""}))
        [record] = self.errors()
        self.assertEqual((record["component"], record["code"]), ("agentd", "blacklist_pattern_invalid"))
        self.assertIn("[unclosed", record["detail"])
        self.assertIn(str(self.path), record["detail"])

    def test_a_title_rule_python_cannot_hold_hides_every_window_with_a_title_and_is_recorded(self):
        # A repeat count past what re can hold, and groups nested past the recursion limit; a long rule compiles.
        for rule in ("a{4294967296}", "a{1,4294967295}", "(" * 1000 + "a" + ")" * 1000, "(?:" * 600 + "a" + ")" * 600):
            with self.subTest(rule=rule[:20]):
                self.records = []
                self.path.write_text(json.dumps({**self.deny, "title_patterns": [rule]}), encoding="utf-8")
                bl = self.recording()
                self.assertTrue(bl.hides({"app": "Notes", "bundle_id": "com.apple.Notes", "title": "notes"}))
                self.assertFalse(bl.hides({"app": "Notes", "bundle_id": "com.apple.Notes", "title": ""}))
                [record] = self.errors()
                self.assertEqual(record["code"], "blacklist_pattern_invalid")
        self.records = []
        self.path.write_text(json.dumps({**self.deny, "title_patterns": ["a" * 100000]}), encoding="utf-8")
        self.assertFalse(self.recording().hides({"app": "Notes", "bundle_id": "com.apple.Notes", "title": "notes"}))
        self.assertEqual(self.errors(), [])

    def test_an_unreadable_file_hides_every_window_and_is_recorded(self):
        # A list written as one string would otherwise be read as its characters.
        malformed = [{**self.deny, field: "bank.com"} for field in ("bundle_ids", "app_names", "domains", "title_patterns")]
        malformed += [{**self.deny, "allow": {**DEFAULTS["allow"], field: "bank.com"}}
                      for field in ("bundle_ids", "app_names", "domains")]
        malformed += [{**self.deny, "bundle_ids": ["com.bank.app", 5]}, {**self.deny, "bundle_ids": {"com.bank.app": True}}]
        for text in ("{not json", "[]", json.dumps({**self.deny, "bundle_ids": 5}), *map(json.dumps, malformed)):
            with self.subTest(text=text):
                self.path.write_text(text, encoding="utf-8")
                bl = self.recording()
                for window in ({}, {"app": "TextEdit", "bundle_id": "com.apple.TextEdit", "title": "notes"},
                               {"app": "Safari", "bundle_id": "com.apple.Safari", "url_host": "example.com"}):
                    self.assertTrue(bl.hides(window))
                self.assertTrue(bl.hides_domain("example.com"))
                self.assertEqual(bl.scrub({"app": "TextEdit", "title": "notes"}), HIDDEN)
                record = self.errors()[-1]
                self.assertEqual((record["component"], record["code"]), ("agentd", "blacklist_unreadable"))
                self.assertIn(str(self.path), record["detail"])
        # Once the file is whole again its lists apply.
        self.path.write_text(json.dumps(self.deny), encoding="utf-8")
        os.utime(self.path, ns=(self.path.stat().st_atime_ns, self.path.stat().st_mtime_ns + 10**9))
        self.assertFalse(bl.hides({"app": "TextEdit", "bundle_id": "com.apple.TextEdit", "title": "notes"}))

    def test_an_unreadable_file_is_not_overwritten_by_an_edit(self):
        self.path.write_text("{not json", encoding="utf-8")
        bl = self.recording()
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

    def test_an_unreadable_file_gets_no_new_defaults(self):
        self.path.write_text("{not json", encoding="utf-8")
        self.recording()
        self.assertEqual(self.path.read_text(encoding="utf-8"), "{not json")

    def test_the_lists_stored_records_are_read_by_without_observation_are_one_and_write_nothing(self):
        server = SimpleNamespace(attention=None, state_dir=Path(self.tmp.name), errors=None)
        lists = LifecycleMixin.stored_blacklist(server)
        self.assertIs(LifecycleMixin.stored_blacklist(server), lists)
        self.assertFalse(self.path.exists())
        self.assertTrue(lists.hides({"app": "1Password", "bundle_id": "com.1password.1password", "title": "vault"}))
        self.assertFalse(lists.hides({"app": "Code", "bundle_id": "com.microsoft.VSCode", "title": "server.py"}))
        self.path.write_text(json.dumps({**self.deny, "app_names": ["Code"]}), encoding="utf-8")
        self.assertTrue(lists.hides({"app": "Code", "bundle_id": "com.microsoft.VSCode", "title": "server.py"}))
        self.assertEqual(json.loads(self.path.read_text(encoding="utf-8")), {**self.deny, "app_names": ["Code"]})


if __name__ == "__main__":
    unittest.main()
