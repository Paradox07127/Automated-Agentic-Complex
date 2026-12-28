"""POST /settings/changed: what config.json says takes effect without a restart, a missing key as its table default."""
import itertools
import json
from pathlib import Path
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from brain.egress import EgressPolicy  # noqa: E402
from character.gate import Gate  # noqa: E402
from character.thoughts import Thoughts  # noqa: E402
from character_agent.services.semantic import SemanticVision  # noqa: E402
from daemon import start_sessions, switches  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from daemon.start_observation import build_capture  # noqa: E402
from infra import plugins  # noqa: E402
from motion.settings import MotionSettings  # noqa: E402
import support  # noqa: E402

SWITCHES = {"share_screen_text": "window_text", "share_typed_text": "typed_text",
            "share_agent_sessions": "agent_sessions", "share_screenshots": "screenshots",
            "share_background_screenshots": "background_screenshots"}
PLUGINS = {"share_screen_text": "screen_awareness", "share_typed_text": "screen_awareness",
           "share_agent_sessions": "coding_sessions", "share_background_screenshots": "screen_awareness"}


class LiveSettingsTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        with patch.object(AgentdServer, "server_bind"), patch.object(AgentdServer, "server_activate"):
            self.server = server = AgentdServer(("127.0.0.1", 48810), "hook-token", support.UI,
                                                events_token="events-token", gate=Gate(enabled=True))
        server.server_port = 48810
        support.give_stores(self, server, self.tmp)
        self.addCleanup(server.server_close)
        self.addCleanup(server._stopped.set)
        server.egress = EgressPolicy()
        server.thoughts = Thoughts(server.gate, lambda *_: None, None, egress=server.egress, log=support.NO_LOG)
        server.character_agent = SimpleNamespace(semantic=object(), jobs=None, runtime=None, cancel=lambda reason: None, busy=lambda: False, close=lambda: None,
                                                 follow_choices=lambda choices: None, retention=lambda: None,
                                                 refresh_presentation=lambda: None,  # the ticker's
                                                 interactions=SimpleNamespace(held=lambda resuming=False: []))
        server.capture = build_capture(server.feed, None, self.tmp, False, support.budget_store(self))
        self.plugins(True)

    def plugins(self, on):
        for state in (plugins.switches, plugins.resolved):
            enabled = patch.dict(state, {"screen_awareness": on, "coding_sessions": on})
            enabled.start()
            self.addCleanup(enabled.stop)

    def notice(self, body):
        return support.fetch(self.server, "POST", "/settings/changed", body)

    def saved(self, text):
        path = self.tmp / "config.json"
        path.write_text(text, encoding="utf-8")
        self.server.privacy_config = str(path)

    def put(self, **changes):
        """The shell saves config.json with these changes, the other keys left to their defaults, then sends its change
        notice."""
        self.saved(json.dumps(changes))
        self.assertEqual(self.notice({"ui_language": "zh-Hans"}), (200, {"ok": True}))

    def test_the_gate_refuses_by_what_the_user_does_now_until_it_ends_or_beats_stop(self):
        now, gate = self.server.user_now, self.server.gate
        start = time.time()
        at = itertools.count(start)
        coarse = lambda **beat: now.coarse({"ts": next(at), "idle_s": 0, **beat})  # noqa: E731
        speaking = {"user_speaking": True}
        for beat, reason in (({}, None), ({"mic_active": True}, "meeting"), ({}, None),
                             ({"screen_captured": True}, "meeting"), ({}, None), ({"fullscreen": True}, "fullscreen"),
                             ({}, None), (speaking, "user_speaking"), ({}, None)):
            with self.subTest(beat=beat):
                coarse(**beat)
                self.assertEqual(gate.check("comment"), reason)
        now.set_overrides(hidden=True)
        self.assertEqual(gate.check("comment"), "offstage")
        now.set_overrides(hidden=False)
        for end in (lambda: coarse(), lambda: now.tick(next(at) + 6)):
            with self.subTest(end=end):
                coarse(**speaking)
                self.assertEqual(gate.admit("comment"), (False, "user_speaking"))
                end()
                self.assertIsNone(gate.check("comment"))

    def test_do_not_disturb_holds_her_lines_and_leaves_her_where_she_is(self):
        gate, now = self.server.gate, self.server.user_now
        self.server.set_quiet_until(self.server.clock() + 600)
        self.assertEqual((gate.check("comment"), gate.check("comment", "P1"), gate.moment().still),
                         ("dnd", "dnd", None))
        self.assertTrue(self.server.observation_paused())
        self.assertEqual(now.snapshot()["stage"], "normal")
        self.server.set_quiet_until(None)
        self.assertEqual((now.snapshot()["stage"], gate.check("comment")), ("normal", None))

    def test_each_sharing_switch_with_its_plugin(self):
        for key, kind in SWITCHES.items():
            with self.subTest(key):
                self.assertFalse(self.server.consent.snapshot()[0][kind])
                self.put(**{key: True})
                self.assertEqual({k for k, on in self.server.consent.snapshot()[0].items() if on}, {kind})
                self.put(**{key: False})
                self.assertFalse(any(self.server.consent.snapshot()[0].values()))
        self.put(share_screenshots=True)
        vision = self.server.capture.vision
        self.assertIsInstance(vision, SemanticVision)
        self.assertIs(vision.service, self.server.character_agent.semantic)
        self.put(share_screenshots=True)
        self.assertIs(self.server.capture.vision, vision)
        self.put()
        self.assertIsNone(self.server.capture.vision)

    def test_switching_coding_sessions_off_refuses_open_requests_and_leaves_new_ones_to_the_terminal(self):
        support.enable_plugins(self, "personal_agent")
        s = self.server
        answers = []

        def hook(session, event="PermissionRequest"):
            body = {"hook_event_name": event, "session_id": session, "cwd": "/w",
                    "tool_name": "Bash", "tool_input": {"command": "npm test"}}
            return support.fetch(s, "POST", "/hook/claude", body, support.HOOK)

        with patch("api.hooks.HooksMixin._peer_closed", return_value=False), patch.object(start_sessions, "remove_approval_hook"):
            for session in ("ended", "open"):
                worker = threading.Thread(target=lambda name=session: answers.append(hook(name)))
                worker.start()
                support.until(self, s.broker.pending)
                s.broker.granted.add(("claude", session, ("command", "npm test")))
                if session == "ended":
                    hook(session, "SessionEnd")
                else:
                    plugins.resolved["coding_sessions"] = False
                    start_sessions.stop_following(s)
                worker.join(5)
                self.assertEqual(s.broker.granted, set())
            self.assertEqual(hook("later"), (200, {}))
        self.assertEqual((s.broker.pending(), s.registry.snapshot()["sessions"]), ([], []))
        self.assertEqual(answers, [(200, {}), (200, {"hookSpecificOutput": {
            "hookEventName": "PermissionRequest", "decision": {"behavior": "deny"}}})])

    def test_a_switch_whose_plugin_is_off_stays_off(self):
        self.plugins(False)
        self.put(**dict.fromkeys(PLUGINS, True))
        self.assertFalse(any(self.server.consent.snapshot()[0].values()))
        shared = {"share_screen_text": True, "share_screenshots": True}
        self.put(**shared)
        self.assertFalse(any(self.server.consent.snapshot()[0].values()))
        self.put(**shared, plugins={"screen_reading": True})
        self.assertEqual({kind for kind, on in self.server.consent.snapshot()[0].items() if on}, {"window_text", "screenshots"})
        self.put(**shared, plugins={"screen_reading": False})
        self.assertFalse(any(self.server.consent.snapshot()[0].values()))

    def test_a_plugin_that_needs_no_restart_follows_its_switch_and_takes_along_what_requires_it(self):
        seen = []
        self.server.on_switch.update({plugin: lambda on, plugin=plugin: seen.append((plugin, on))
                                      for plugin in ("dance", "screen_live", "computer_use", "voice")})
        with patch.dict(plugins.switches), patch.dict(plugins.resolved):
            plugins.resolve({"screen_live", "computer_use"}, {"light_ai"})
            self.put(plugins={"dance": False, "voice": False, "screen_live": False, "computer_use": True})
            self.assertEqual([plugins.on(i) for i in ("dance", "voice", "screen_live", "computer_use")], [False, True, False, False])
            self.assertEqual(sorted(seen), [("computer_use", False), ("dance", False), ("screen_live", False)])
            self.put(plugins={"screen_live": True})
            self.assertEqual([plugins.on(i) for i in ("dance", "screen_live", "computer_use")], [False, True, True])
            self.put(plugins={"screen_live": True})
        self.assertEqual(sorted(seen[3:]), [("computer_use", True), ("screen_live", True)])

    def test_a_switch_that_failed_is_handled_at_the_next_save_and_keeps_no_other_from_being_handled(self):
        seen, broken = [], [OSError("disk full")]

        def dance(on):
            if broken:
                raise broken.pop()
            seen.append(("dance", on))
        self.server.on_switch.update(dance=dance, screen_live=lambda on: seen.append(("screen_live", on)))
        with patch.dict(plugins.switches), patch.dict(plugins.resolved):
            plugins.resolve({"screen_live"}, {"light_ai"})
            self.saved(json.dumps({"plugins": {"dance": False, "screen_live": False}}))
            with patch.object(self.server, "apply_live_settings", side_effect=OSError("disk full")):
                self.assertEqual(self.notice({"ui_language": "zh-Hans"}), (409, {"error": "settings_unreadable"}))
            self.assertEqual(seen, [("screen_live", False)])
            for _ in range(2):
                self.assertEqual(self.notice({"ui_language": "zh-Hans"}), (200, {"ok": True}))
        self.assertEqual(seen, [("screen_live", False), ("dance", False)])

    def test_of_two_notices_at_once_the_later_save_holds(self):
        reading, go = threading.Event(), threading.Event()
        read = switches.saved_table

        def slow(*args):
            saved = read(*args)
            if threading.current_thread() is older:
                reading.set()
                go.wait(5)
            return saved
        with patch.dict(plugins.switches), patch.dict(plugins.resolved), patch.object(switches, "saved_table", slow):
            self.saved(json.dumps({"plugins": {"screen_live": True}}))
            older = threading.Thread(target=self.server.apply_saved_settings, args=("zh-Hans",))
            older.start()
            reading.wait(5)
            self.saved(json.dumps({"plugins": {"screen_live": False}}))
            newer = threading.Thread(target=self.server.apply_saved_settings, args=("zh-Hans",))
            newer.start()
            newer.join(0.3)
            go.set()
            older.join(5), newer.join(5)
            self.assertFalse(plugins.on("screen_live"))

    def test_where_she_may_go_follows_the_file_and_not_what_the_shell_told_of_her_buttons(self):
        on = lambda: {k for k, on in self.server.spatial.switches.items() if on}  # noqa: E731
        self.server.spatial.set_switches({"hold_free_walks": True})
        for saved, expected in (({}, {"sit_window_top", "lean_on_edges"}),
                                ({"stay_mode": "stay"}, {"stay_in_place", "sit_window_top", "lean_on_edges"}),
                                ({"framing": "bust", "sit_on_windows": False}, {"stay_in_place", "bust_framing", "lean_on_edges"}),
                                ({"allow_window_push": True, "lean_on_edges": False}, {"sit_window_top", "window_push"})):
            with self.subTest(saved):
                self.put(**saved)
                self.assertEqual(on(), expected | {"hold_free_walks"})

    def test_the_mood_switch_takes_hold_at_once_and_her_mood_starts_from_usual(self):
        self.server.character = "aster"
        self.server.mood.felt("gift")
        self.assertEqual(self.server.mood.word(), "pleased")
        self.put(mood_changes=False)
        self.server.mood.felt("gift")
        self.assertEqual(self.server.mood.word(), "normal")
        self.put(mood_changes=True)
        self.assertEqual(self.server.mood.word(), "normal")
        self.server.mood.felt("gift")
        self.assertEqual(self.server.mood.word(), "pleased")

    def test_the_choice_and_numbers_of_motion_generation_reach_what_sends_them(self):
        settings = MotionSettings(self.tmp, None)
        prewarmed, renewed = [], []
        self.server.character = "laevatain"
        self.server.motion = SimpleNamespace(settings=settings, installed=SimpleNamespace(close=lambda: None), prewarm=prewarmed.append, renew=lambda: renewed.append(settings.model))
        for saved, expected in (({}, ("generated", {})), ({"motion_realtime": False, "motion_steps": 6}, ("game", {"steps": 6})),
                                ({"motion_steps": "", "motion_path_weight": 1.5}, ("generated", {"path_weight": 1.5}))):
            with self.subTest(saved):
                self.put(**saved)
                self.assertEqual((settings.backend, settings.parameters), expected)
        self.assertEqual((prewarmed, renewed), (["game", "generated"], []))
        self.put(motion_model="hymotion")
        self.assertEqual((prewarmed[2:], renewed), (["generated"], ["hymotion"]))

    def test_an_unreadable_config_or_a_wrong_body_changes_nothing(self):
        self.put(mute=True)
        self.saved("{not json")
        self.assertEqual(self.notice({"ui_language": "en"}), (409, {"error": "settings_unreadable"}))
        self.saved("{}")
        for body in ({}, {"ui_language": "fr"}, {"ui_language": "en", "mute": False}, []):
            with self.subTest(body=body):
                status, reply = self.notice(body)
                self.assertEqual((status, reply["error"]), (400, "invalid_payload"))
        self.assertTrue(self.server.muted)
