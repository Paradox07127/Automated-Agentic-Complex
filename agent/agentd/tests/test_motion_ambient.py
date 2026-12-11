"""Ambient motions: while the user is there and idle, the generated backend pre-generates one library motion now and
then; a restless fidget plays one of them in place of the pack's fidget; a turn she starts asks for a motion marker."""
import json
from pathlib import Path
import random
import sys
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import c1  # noqa: E402
from infra import plugins  # noqa: E402
from infra.secrets import MemorySecrets  # noqa: E402
from motion.ambient import AMBIENT_EVERY, AMBIENT_MAX, AMBIENT_PROMPTS, Ambient  # noqa: E402
from motion.performer import Performer  # noqa: E402
from motion.settings import MotionSettings  # noqa: E402
from observation.spatial import Spatial  # noqa: E402
from sessions.registry import Registry  # noqa: E402
import support  # noqa: E402
from support import wait_for  # noqa: E402
import test_motion_performer as base  # noqa: E402
from test_motion_library import PACKAGE, seed  # noqa: E402
from test_routine import facts, local, situation  # noqa: E402
from test_spatial import Quiet  # noqa: E402
from test_character_agent_integration import IntegrationFixture  # noqa: E402


def observed(**over):
    """Spatial's observe() as the tick reads it: the user idle at a window, no turn, no fullscreen."""
    return situation(activity=None, **over)


def known(**over):
    """The server's situation() as the tick reads it: the user there, at an ordinary app."""
    return facts(**{"category": "other", **over})


class TickTest(base.MotionCase):
    def setUp(self):
        super().setUp()
        self.settings.update(base.SERVICE)
        self.performer()
        self.driver, self.power, self.stage = "generated", True, "normal"
        self.ambient = self.made()
        # A test may end once the service was called; the variant thread then still writes into the state directory.
        self.addCleanup(lambda: self.assertTrue(wait_for(lambda: not self.server.motion.generating())))

    def tearDown(self):
        # A generation still writing its clip, tried row or end trace holds files in the temp dir and the trace store.
        self.assertTrue(wait_for(lambda: not self.server.motion.generating() and sum("started" in a for a in self.ambient_traces())
                                 == sum("motion_id" in a or "failed" in a for a in self.ambient_traces())))
        super().tearDown()

    def made(self):
        return Ambient(self.server.motion, lambda: self.driver, lambda: 4, lambda: self.stage, power=lambda: self.power,
                       clock=self.clock, rng=random.Random(0))

    def tick(self, level="routine", s=None, f=None):
        self.ambient.tick(observed(**(s or {})), known(**(f or {})), level)

    def ambient_traces(self):
        return [attrs for kind, _, attrs in self.traced if kind == "motion.ambient"]

    def rows(self):
        return [row for row in self.server.motion.tried.rows(PACKAGE) if row["source"] == "ambient"]

    def test_one_motion_is_generated_and_kept_unplayed_when_every_condition_holds(self):
        self.tick()
        self.assertTrue(wait_for(lambda: len(self.ambient_traces()) == 2))
        [row] = self.rows()
        self.assertEqual((row["prompt"], row["plays"], row["played"]), (AMBIENT_PROMPTS[0], 0, None))
        [(_, _, prompt, seconds)] = self.client.calls
        self.assertEqual(prompt, AMBIENT_PROMPTS[0])
        self.assertTrue(3.0 <= seconds <= 4.0)
        started, done = self.ambient_traces()
        self.assertEqual(started, {"started": True})
        self.assertEqual(done["motion_id"], row["id"])
        self.assertIn("ms", done)
        self.assertEqual(self.behaviors(), [])
        self.assertFalse(self.server.motion.generating())

    def test_the_least_represented_prompt_goes_next(self):
        seed(self.server.motion.tried, AMBIENT_PROMPTS[0], source="ambient")
        seed(self.server.motion.tried, AMBIENT_PROMPTS[1], source="ambient")
        self.tick()
        self.assertTrue(wait_for(lambda: self.client.calls))
        self.assertEqual(self.client.calls[0][2], AMBIENT_PROMPTS[2])

    def test_a_failed_generation_is_traced_and_counts_as_an_attempt(self):
        self.client.error = base.ServiceError("http_503")
        self.tick()
        self.assertTrue(wait_for(lambda: len(self.ambient_traces()) == 2))
        self.assertEqual(self.ambient_traces()[1]["failed"], "http_503")
        self.assertEqual(self.rows(), [])
        self.assertTrue(wait_for(lambda: not self.server.motion.generating()))
        self.tick()
        self.assertEqual(len(self.client.calls), 1)

    def test_nothing_is_generated_until_the_gap_since_the_last_attempt_is_over(self):
        self.tick()
        self.assertTrue(wait_for(lambda: len(self.ambient_traces()) == 2))
        self.clock.t += AMBIENT_EVERY - 10
        self.tick()
        self.assertEqual(len(self.client.calls), 1)
        self.assertEqual(len(self.ambient_traces()), 2, "too soon writes no trace")
        self.clock.t += 10
        self.tick()
        self.assertTrue(wait_for(lambda: len(self.client.calls) == 2))

    def test_each_unmet_condition_skips_with_its_reason(self):
        def full():
            seed(self.server.motion.tried, AMBIENT_PROMPTS[0], AMBIENT_MAX, source="ambient")

        cases = {
            "backend": lambda: setattr(self, "driver", "game"),
            "setting_off": lambda: self.settings.update({"backend": "generated", "ambient": False}) and None,
            "no_service": lambda: setattr(self.server.motion, "service_url", None),
            "away": lambda: {"f": {"presence": "afk"}},
            "typing": lambda: {"s": {"typing": True}},
            "meeting": lambda: {"f": {"meeting": True}},
            "game": lambda: {"f": {"category": "game"}},
            "fullscreen": lambda: {"s": {"fullscreen": True}},
            "turn": lambda: {"s": {"speaking": True}},
            "generating": lambda: setattr(self.server.motion, "_busy", True),
            "power": lambda: setattr(self, "power", False),
            "library_full": full,
        }
        for reason, arrange in cases.items():
            with self.subTest(reason):
                self.setUp()
                fields = arrange() or {}
                self.tick(**fields)
                threading.Event().wait(0.05)
                self.assertEqual(self.client.calls, [])
                self.assertEqual(self.ambient_traces(), [{"skipped": reason}])

    def test_unknown_power_counts_as_not_on_ac(self):
        self.power = None
        self.tick()
        self.assertEqual(self.ambient_traces(), [{"skipped": "power"}])

    def test_a_skip_is_traced_once_while_its_reason_holds(self):
        for _ in range(3):
            self.tick(s={"typing": True})
        self.tick(s={"speaking": True})
        self.assertEqual(self.ambient_traces(), [{"skipped": "typing"}, {"skipped": "turn"}])

    def test_with_the_plugin_off_or_offstage_nothing_happens_at_all(self):
        with patch.dict(plugins.resolved, {"motion_generation": False}):
            self.tick()
        self.tick(level="offstage")
        threading.Event().wait(0.05)
        self.assertEqual((self.client.calls, self.traced), ([], []))

    def test_a_service_not_ready_is_started_through_the_ensurer_first(self):
        ensurer = base.FakeEnsurer(self.clock)
        self.server.motion.ensurer = ensurer
        self.tick()
        self.assertTrue(wait_for(lambda: self.client.calls))
        self.assertEqual(ensurer.calls[0], "request")
        # The job still writes its tried row; Windows cannot remove the temp dir under an open file.
        self.assertTrue(wait_for(lambda: len(self.ambient_traces()) == 2))

    def test_a_condition_lost_while_the_service_starts_drops_the_motion_silently(self):
        class Starting:
            """An ensurer whose service is ready once the test lets it."""
            def __init__(self): self.entered, self.go = threading.Event(), threading.Event()
            def request(self, owner=None): pass
            def cancel(self, owner): pass
            def wait_ready(self, timeout): self.entered.set(); return self.go.wait(5)
        changes = {"setting_off": lambda: self.settings.update({"backend": "generated", "ambient": False}),
                   "offstage": lambda: self.tick(level="offstage"),
                   "backend": lambda: setattr(self, "driver", "game")}
        for name, change in changes.items():
            with self.subTest(change=name):
                self.settings.update({"backend": "generated", "ambient": True}); self.driver = "generated"
                self.ambient, starting = self.made(), Starting()
                self.server.motion.ensurer = starting
                self.traced.clear(); self.client.calls.clear()
                self.tick()
                self.assertTrue(starting.entered.wait(5))
                change()
                starting.go.set()
                self.assertTrue(wait_for(lambda: len(self.ambient_traces()) == 2))
                self.assertEqual((self.client.calls, self.rows()), ([], []))
                started, dropped = self.ambient_traces()
                self.assertEqual((started, dropped["failed"]), ({"started": True}, "dropped"))
                self.assertFalse(self.server.motion.generating())

    def test_hiding_her_while_the_service_starts_drops_the_motion_with_no_poll_after(self):
        class Starting:
            def __init__(self): self.entered, self.go = threading.Event(), threading.Event()
            def request(self, owner=None): pass
            def cancel(self, owner): pass
            def wait_ready(self, timeout): self.entered.set(); return self.go.wait(5)
        starting = self.server.motion.ensurer = Starting()
        self.tick()
        self.assertTrue(starting.entered.wait(5))
        self.stage = "offstage"  # Spatial's polls stop while she is hidden: no tick says so
        starting.go.set()
        self.assertTrue(wait_for(lambda: not self.server.motion.generating()))
        self.assertEqual((self.client.calls, self.rows()), ([], []))

    def test_hiding_her_while_the_service_starts_ends_the_wait_at_once(self):
        class Cold:
            """An ensurer whose service takes the whole ensure timeout to start."""
            def __init__(self): self.entered, self.go, self.owners, self.cancelled = threading.Event(), threading.Event(), [], []
            def request(self, owner=None): self.owners.append(owner)
            def cancel(self, owner): self.cancelled.append(owner)
            def wait_ready(self, timeout): self.entered.set(); return self.go.wait(timeout)
        cold = self.server.motion.ensurer = Cold()
        self.addCleanup(cold.go.set)
        self.tick()
        self.assertTrue(cold.entered.wait(5))
        self.stage = "offstage"
        self.assertTrue(wait_for(lambda: len(self.ambient_traces()) == 2))
        started, dropped = self.ambient_traces()
        self.assertEqual((started, dropped["failed"]), ({"started": True}, "dropped"))
        self.assertFalse(self.server.motion.generating())
        self.assertEqual((self.client.calls, self.rows()), ([], []))
        self.assertEqual(cold.cancelled, cold.owners, "the start this generation asked for is withdrawn")


class Restless(Quiet):
    """Quiet, whose next urges are scripted."""

    def __init__(self, *urges):
        super().__init__()
        self.urges = list(urges)

    def urge(self, relaxing):
        return self.urges.pop(0) if self.urges and relaxing else None


class FidgetTest(unittest.TestCase):
    """The Director's restless fidget on a Spatial without a chooser, with a library and a fake service off."""

    def setUp(self):
        support.enable_plugins(self, "motion_generation")
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        state = Path(tmp.name)
        self.registry, self.now, self.s, self.facts = Registry(epoch=7), local(15), observed(), known()
        self.sp = Spatial(lambda: dict(self.s), self.registry.publish_event, lambda: 1, 7, clock=lambda: self.now,
                          rng=random.Random(3), routine=Restless("fidget"))
        self.sp.begin()
        from character.behavior import Behavior
        self.sp.director.behavior = Behavior(self.registry.set_activity, clock=lambda: self.now)
        self.sp.director.facts = lambda: dict(self.facts)
        settings = MotionSettings(state, MemorySecrets())
        settings.update({"backend": "generated"})
        self.performer = Performer(settings, self.registry.publish_event,
                                   lambda: base.fixture_package(state / "pkg"), state / "cache",
                                   offer=self.sp.offer, retarget=base.FakeRetarget)
        self.share = 0.2
        self.generation = 1
        self.sp.director.ambient = Ambient(self.performer, lambda: "generated", lambda: self.generation, lambda: "normal",
                                           power=lambda: True, rng=SimpleNamespace(random=lambda: self.share,
                                                                                   uniform=lambda a, b: a))

    def poll(self):
        self.now += 1.0
        self.sp.poll()
        return self.registry.activity

    def performs(self):
        return [e for e in self.registry.intents if e.get("event") == "behavior" and e["type"] == "perform"]

    def test_a_restless_fidget_plays_her_least_recently_played_ambient_motion_as_her_own(self):
        older, newer = seed(self.performer.tried, AMBIENT_PROMPTS[0], 2, source="ambient")
        self.performer.tried.played(PACKAGE, older)
        self.assertEqual(self.poll(), "relax")
        [behavior] = self.performs()
        self.assertEqual(c1.check_message(behavior), [])
        self.assertEqual((behavior["trigger"]["source"], behavior["motion"]["id"]), ("tick", newer))
        self.assertEqual(next(r for r in self.performer.tried.rows(PACKAGE) if r["id"] == newer)["plays"], 0)
        self.receipt(behavior, "running")
        self.assertEqual(next(r for r in self.performer.tried.rows(PACKAGE) if r["id"] == newer)["plays"], 1)

    def receipt(self, behavior, phase, reason=None):
        self.sp.receipt({"behavior_id": behavior["behavior_id"], "phase": phase, "reason": reason,
                         "at_ms": int(self.now * 1000), "turn_generation": behavior["turn_generation"]})

    def test_a_library_motion_the_renderer_rejects_gives_way_to_the_pack_fidget(self):
        [motion_id] = seed(self.performer.tried, AMBIENT_PROMPTS[0], source="ambient")
        self.assertEqual(self.poll(), "relax")
        [behavior] = self.performs()
        self.receipt(behavior, "rejected", "busy")
        self.assertEqual(self.poll(), "fidget")
        self.assertEqual(len(self.performs()), 1)
        self.assertEqual(self.performer.tried.rows(PACKAGE)[0]["plays"], 0)

    def test_a_kept_motion_plays_too(self):
        [kept] = seed(self.performer.tried, "A person bows.", source="try")
        self.performer.tried.keep(PACKAGE, kept, True)
        self.poll()
        self.assertEqual([b["motion"]["id"] for b in self.performs()], [kept])

    def test_a_kept_motion_that_fails_the_checks_is_not_played(self):
        folder = self.performer.tried.root / "pkg" / "1.0.0"
        (folder / "gm-00000000000000aa").mkdir(parents=True)
        (folder / "gm-00000000000000aa" / "meta.json").write_text(json.dumps({"length": 2.5}), encoding="utf-8")
        (folder / "gm-00000000000000aa" / "keys.bin").write_bytes(b"EFKEY001")
        (folder / "index.json").write_text(json.dumps([
            {"id": "gm-00000000000000aa", "prompt": "A person waves.", "key": "waves", "source": "try",
             "length_s": 2.5, "checks": ["travel"], "created": 12.0, "played": None, "plays": 0, "kept": True}]),
            encoding="utf-8")
        self.assertEqual(self.poll(), "fidget")
        self.assertEqual(self.performs(), [])

    def test_the_pack_fidget_plays_without_a_library_motion_past_the_share_or_on_a_refusal(self):
        def empty():
            pass

        def past_share():
            seed(self.performer.tried, AMBIENT_PROMPTS[0], source="ambient")
            self.share = 0.7

        def refused():
            seed(self.performer.tried, AMBIENT_PROMPTS[0], source="ambient")
            self.generation = 2  # stale

        for name, arrange in (("empty", empty), ("share", past_share), ("refused", refused)):
            with self.subTest(name):
                self.setUp()
                arrange()
                self.assertEqual(self.poll(), "fidget")
                self.assertEqual(self.performs(), [])

    def test_a_yawn_stays_the_packs(self):
        self.sp.director.routine.urges = ["yawn"]
        seed(self.performer.tried, AMBIENT_PROMPTS[0], source="ambient")
        self.assertEqual(self.poll(), "yawn")
        self.assertEqual(self.performs(), [])


class SettingTest(base.MotionCase):
    def setUp(self):
        super().setUp()
        self.performer()

    def test_ambient_defaults_on_is_shown_saved_and_checked(self):
        self.assertEqual(self.request("GET", "/motion/settings"),
                         (200, {"backend": "game", "token_set": False, "ambient": True}))
        status, saved = self.request("PUT", "/motion/settings", {"backend": "generated", "ambient": False})
        self.assertEqual((status, saved["ambient"]), (200, False))
        self.assertFalse(MotionSettings(self.state, self.settings.secrets).ambient)
        self.assertEqual(self.request("PUT", "/motion/settings", {"backend": "generated"})[1]["ambient"], False)
        self.assertEqual(self.request("PUT", "/motion/settings", {"backend": "generated", "ambient": "on"}),
                         (400, {"error": "invalid_ambient"}))
        self.assertEqual(self.request("PUT", "/motion/settings", {"backend": "generated", "idle": True})[0], 400)
        (self.state / "motion-settings.json").write_text(json.dumps({"backend": "generated"}), encoding="utf-8")
        self.assertTrue(MotionSettings(self.state, MemorySecrets()).ambient)


class OpeningTest(IntegrationFixture):
    """A turn she starts asks for a motion marker in its tail when her motions are generated."""

    def tail(self, driver):
        from character.binding import Bindings
        (self.root / 'character-bindings.json').write_text(json.dumps({
            'revision': 1, 'characters': {self.server.character: {'motion': {'driver': driver}}}}), encoding='utf-8')
        self.server.bindings = Bindings(self.root, self.server.characters, lambda: 'game')
        self.server.motion = SimpleNamespace(service_url='http://127.0.0.1:48830', library_prompts=lambda: [], recent_prompts=lambda: [],
                                             warm=lambda driver: None)
        conn, response = self.open_feed()
        self.server.start_line(f'opening-{driver}', '轻声问候', source='proactive')
        events = self.lines_until_final(response); conn.close()
        self.assertFalse(events[-1].get('error'), events)
        call = self.sessions[-1].calls[-1]
        return call['prompt'].split('\n<reply_style>', 1)[0], call['system_prompt']

    def test_the_opening_note_goes_only_with_the_generated_driver(self):
        from character_agent.turn_context import MOTION_OPENING, MOTION_REMINDER
        tail, system = self.tail('generated')
        self.assertIn(MOTION_OPENING, tail)
        self.assertNotIn(MOTION_REMINDER, tail)
        self.assertNotIn(MOTION_OPENING, system)
        tail, _ = self.tail('game')
        self.assertNotIn(MOTION_OPENING, tail)

    def test_a_users_turn_keeps_the_plain_reminder(self):
        from character.binding import Bindings
        from character_agent.turn_context import MOTION_OPENING, MOTION_REMINDER
        (self.root / 'character-bindings.json').write_text(json.dumps({
            'revision': 1, 'characters': {self.server.character: {'motion': {'driver': 'generated'}}}}), encoding='utf-8')
        self.server.bindings = Bindings(self.root, self.server.characters, lambda: 'game')
        self.server.motion = SimpleNamespace(service_url='http://127.0.0.1:48830', library_prompts=lambda: [], recent_prompts=lambda: [],
                                             warm=lambda driver: None)
        self.line()
        tail = self.sessions[-1].calls[-1]['prompt'].split('\n<reply_style>', 1)[0]
        self.assertIn(MOTION_REMINDER, tail)
        self.assertNotIn(MOTION_OPENING, tail)


if __name__ == "__main__":
    unittest.main()
