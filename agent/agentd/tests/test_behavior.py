from pathlib import Path
import sys
import tempfile
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from character import behavior  # noqa: E402
from character.behavior import Behavior, category  # noqa: E402
from character.character_state import CharacterState  # noqa: E402
from sessions.registry import Registry  # noqa: E402
from infra.store import open_store  # noqa: E402

T0 = 1792300000.0
NOON = time.mktime((2026, 10, 19, 12, 0, 0, 0, 0, -1))


class BehaviorTest(unittest.TestCase):
    def setUp(self):
        self.now, self.emitted = T0, []

    def make(self):
        return Behavior(lambda a, m: self.emitted.append((a, m)), clock=lambda: self.now)

    def test_a_fresh_result_calls_for_one_react(self):
        b = self.make()
        self.assertIsNone(b.reaction(self.now))
        b.event("dispatch_failed")
        self.assertEqual(b.reaction(self.now + 5), "sad")
        self.assertIsNone(b.reaction(self.now + 6))  # taken
        b.event("dispatch_done")
        self.assertEqual(b.reaction(self.now + 1), "happy")
        b.event("dispatch_done")
        self.assertIsNone(b.reaction(self.now + behavior.EVENT_FRESH + 1))  # too old to react to

    def test_each_session_end_reacts_once(self):
        b = self.make()
        b.event("session_done")  # one session's turn ends
        self.assertEqual(b.reaction(self.now), "happy")
        self.assertIsNone(b.reaction(self.now))
        self.now += 5
        b.event("session_done")  # two other sessions end, one right after the other
        b.event("session_error")
        self.assertEqual((b.reaction(self.now), b.reaction(self.now + 1)), ("happy", "sad"))
        self.assertIsNone(b.reaction(self.now + 2))

    def test_each_of_her_job_ends_reacts_once(self):
        b = self.make()
        b.event("job_done")
        self.now += 5
        b.event("job_failed")
        self.assertEqual((b.reaction(self.now), b.reaction(self.now), b.reaction(self.now)), ("happy", "sad", None))

    def test_each_shown_activity_is_published_and_recorded_with_its_reason(self):
        seen = []
        b = self.make()
        b.on_decision = lambda kind, attrs, key: seen.append((kind, attrs, key))
        b.show("relax", "normal", "rules", "default", None)
        b.show("wait", "normal", "hard_rule", "pending", "relax")
        self.assertEqual(self.emitted, [("relax", "normal"), ("wait", "normal")])
        [(kind, first, key), (_, hard, _)] = seen
        self.assertEqual((kind, first["chosen"], first["reason"]), ("behavior.ticked", "relax", "rules"))
        self.assertNotIn("options", first)
        self.assertEqual((hard["chosen"], hard["reason"], hard["cause"], hard["previous"]),
                         ("wait", "hard_rule", "pending", "relax"))
        self.assertRegex(key, r"^[0-9a-f]{16}$")

    def test_an_unchanged_activity_is_recorded_once_per_record_again(self):
        seen = []
        b = self.make()
        b.on_decision = lambda kind, attrs, key: seen.append(attrs["chosen"])
        for _ in range(3):
            b.show("wait", "normal", "hard_rule", "pending", "relax")
        self.assertEqual(seen, ["wait"])
        self.now += behavior.RECORD_AGAIN
        b.show("wait", "normal", "hard_rule", "pending", "relax")
        self.assertEqual(seen, ["wait", "wait"])
        self.assertEqual(len(self.emitted), 4)  # each still goes out

    def test_a_failing_decision_callback_changes_nothing(self):
        b = self.make()
        b.on_decision = lambda *_: 1 / 0
        b.show("relax", "normal", "rules", "default", None)
        self.assertEqual(self.emitted, [("relax", "normal")])

    def test_the_category_comes_from_the_bundle(self):
        self.assertEqual(category({"app": "Code", "bundle_id": "com.microsoft.VSCode", "title": "SECRET-TITLE"}),
                         "coding")
        self.assertEqual(category(None), "other")

    def test_category_falls_back_to_lsapplicationcategory(self):
        app = lambda kind: {"bundle_id": "com.example.app", "category": f"public.app-category.{kind}"}
        self.assertEqual([category(app(k)) for k in ("developer-tools", "games", "action-games", "video",
                                                    "entertainment", "music", "finance")],
                         ["coding", "game", "game", "media", "media", "media", "other"])
        # The bundle table wins over what the app declares.
        self.assertEqual(category({"bundle_id": "com.microsoft.VSCode", "category": "public.app-category.games"}),
                         "coding")
        self.assertEqual(category({"bundle_id": "com.example.app"}), "other")

    def test_windows_app_ids_have_the_same_categories(self):
        # The Windows helper's app_id (a lower-case exe name or a packaged app's AUMID) arrives as bundle_id, with no category.
        cases = {"code.exe": "coding", "chrome.exe": "browsing", "windowsterminal.exe": "terminal",
                 "Microsoft.WindowsTerminal_8wekyb3d8bbwe!App": "terminal", "MSTeams_8wekyb3d8bbwe!MSTeams": "meeting",
                 "WINWORD.EXE": "writing", "explorer.exe": "files", "someapp.exe": "other"}
        for app_id, expected in cases.items():
            with self.subTest(app_id=app_id):
                self.assertEqual(category({"bundle_id": app_id, "category": None}), expected)
        self.assertTrue(set(behavior.WINDOWS_CATEGORIES.values()) <= set(behavior.CATEGORY_NAMES))

    def test_common_apps_have_a_category_on_both_platforms(self):
        # (macOS bundle id, Windows app id, category): each pair of the same app lands in the same category.
        apps = [("com.tencent.xinWeChat", "WeChat.exe", "chat"), ("com.tencent.qq", "QQ.exe", "chat"),
                ("com.alibaba.DingTalkMac", "DingTalk.exe", "chat"), ("com.bytedance.macos.feishu", "Feishu.exe", "chat"),
                ("com.tinyspeck.slackmacgap", "slack.exe", "chat"), ("com.hnc.Discord", "Discord.exe", "chat"),
                ("ru.keepcoder.Telegram", "Telegram.exe", "chat"), ("com.apple.mail", "outlook.exe", "chat"),
                ("com.microsoft.Excel", "EXCEL.EXE", "spreadsheet"), ("com.microsoft.Powerpoint", "POWERPNT.EXE", "spreadsheet"),
                ("com.apple.iWork.Numbers", "et.exe", "spreadsheet"), ("com.apple.iWork.Keynote", "wpp.exe", "spreadsheet"),
                ("com.kingsoft.wpsoffice.mac", "wps.exe", "writing"), ("md.obsidian", "Obsidian.exe", "writing"),
                ("com.apple.Notes", "notepad.exe", "writing"), ("com.evernote.Evernote", "Evernote.exe", "writing"),
                ("com.tencent.meeting", "wemeetapp.exe", "meeting"), ("com.adobe.Photoshop", "Photoshop.exe", "canvas"),
                ("org.blenderfoundation.blender", "blender.exe", "canvas"), ("com.lemon.lvpro", "JianyingPro.exe", "canvas"),
                ("com.adobe.PremierePro.25", "Adobe Premiere Pro.exe", "canvas"),
                ("com.apple.systempreferences", "SystemSettings.exe", "system"),
                ("com.apple.ActivityMonitor", "Taskmgr.exe", "system"), ("org.videolan.vlc", "vlc.exe", "video"),
                ("io.mpv", "PotPlayerMini64.exe", "video"), ("com.spotify.client", "Spotify.exe", "media"),
                ("com.openai.chat", "ChatGPT.exe", "assistant"), ("com.openai.codex", "codex.exe", "assistant"),
                ("com.mitchellh.ghostty", "alacritty.exe", "terminal")]
        for mac, windows, expected in apps:
            with self.subTest(mac=mac, windows=windows):
                self.assertEqual((category({"bundle_id": mac}), category({"bundle_id": windows})), (expected, expected))
        self.assertTrue(set(behavior.CATEGORIES.values()) <= set(behavior.CATEGORY_NAMES))
        app = lambda kind: {"bundle_id": "com.example.app", "category": f"public.app-category.{kind}"}  # noqa: E731
        self.assertEqual([category(app(k)) for k in ("social-networking", "utilities", "photography", "reference")],
                         ["chat", "system", "canvas", "reading"])

    def test_system_overlays_are_named_on_both_platforms(self):
        for bundle in ("com.apple.notificationcenterui", "com.apple.UserNotificationCenter", "com.apple.universalcontrol",
                       "ShellExperienceHost.exe", "Microsoft.Windows.ShellExperienceHost_cw5n1h2txyewy!App"):
            with self.subTest(bundle=bundle):
                self.assertTrue(behavior.overlay({"bundle_id": bundle}))
        self.assertFalse(behavior.overlay({"bundle_id": "com.apple.finder"}))
        self.assertFalse(behavior.overlay(None))


class StateTest(unittest.TestCase):
    """Her mood under her own state; the clock is noon."""

    def setUp(self):
        self.now, self.emitted = NOON, []

    def stated(self, profile=None):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        db = open_store(Path(tmp.name) / "agentd.sqlite")
        self.addCleanup(db.close)
        state = CharacterState(db, {"aster": profile}.get, clock=lambda: self.now)
        state.use("aster")
        return state, Behavior(lambda a, m: self.emitted.append((a, m)), clock=lambda: self.now, state=state)

    def test_state_affects_off_keeps_her_mood_normal(self):
        from types import SimpleNamespace
        from daemon.agentd_server import StateView
        state, b = self.stated()
        b.state = StateView(SimpleNamespace(state=state, state_affects=False))
        self.assertEqual(b.mood(), "normal")

    def test_sustained_mood_is_happy_after_a_done_and_never_sad_without_a_failure(self):
        state, b = self.stated()
        self.assertEqual(b.mood(), "normal")
        for kind in ("dispatch_done", "session_done", "dispatch_done"):
            state.on_event(kind)  # 0.2 -> 0.6, past the baseline + MOOD_OFF
        self.assertEqual(b.mood(), "happy")
        moods = []
        for _ in range(40):  # an hour: the mood goes back to the baseline
            self.now += 90
            moods.append(b.mood())
        self.assertEqual(moods[-1], "normal")
        self.assertNotIn("sad", moods)

    def test_behavior_ticked_carries_her_state_labels(self):
        state, b = self.stated({"energy_offset": -0.5})
        seen = []
        b.on_decision = lambda kind, attrs, key: seen.append(attrs)
        b.show("relax", b.mood(), "rules", "default", None)
        labels = state.labels()
        self.assertEqual(seen[-1]["state"], labels)
        self.assertEqual((labels["energy"], labels["mood"]), ("sleepy", "steady"))
        self.assertEqual(state.snapshot()["activity"], "relax")  # her state hears what she shows


class RegistryActivityTest(unittest.TestCase):
    def test_activity_and_mood_ride_on_every_intent(self):
        reg = Registry(epoch=1)
        reg.set_activity("relax", "normal")
        reg.set_activity("relax", "normal")  # unchanged: no new event
        [first] = reg.intents_since(0)
        self.assertEqual((first["activity"], first["mood"], first["intent"]), ("relax", "normal", "idle"))
        reg.set_activity("think", "happy")
        self.assertEqual([(i["activity"], i["mood"]) for i in reg.intents_since(0)],
                         [("relax", "normal"), ("think", "happy")])
        self.assertIsNone(Registry(epoch=1).snapshot()["focus"].get("activity"))


if __name__ == "__main__":
    unittest.main()
