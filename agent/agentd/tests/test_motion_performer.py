"""The generated motion backend: settings, the performer with a fake service and retarget, its routes and turns."""
import http.client
import json
from pathlib import Path
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import c1  # noqa: E402
from infra.secrets import MemorySecrets
from daemon.agentd_server import AgentdServer  # noqa: E402
from motion import stage as stages  # noqa: E402
from motion.performer import Performer, ServiceError  # noqa: E402
from motion.settings import MotionSettings  # noqa: E402
import support  # noqa: E402
from support import wait_for, dev_character  # noqa: E402
import test_server  # noqa: E402


def bound_prompt(server):
    """The persona prompt a turn renders for the current character under its effective binding."""
    from brain.persona import render_persona
    from character.binding import bound, effective
    mouth = server.mouth
    return render_persona(*bound(mouth.card, effective(server)), mouth.motion_phrases)


UI, EVENTS = support.UI, "events-token"
SERVICE_URL = "http://127.0.0.1:48830"  # --motion-url
SERVICE = {"backend": "generated", "token": "service-secret"}
PACKAGES = Path(__file__).resolve().parent / "fixtures" / "motion-catalog"  # <id>/animation, a package root each


def fixture_package(root, version="1.0.0"):
    """A stand-in for the library Package of the directory root: what the performer reads of one."""
    root = Path(root)
    return SimpleNamespace(root=root, id=root.name, version=version, key=(root.name, version, root.name, None))



class Clock:
    def __init__(self):
        self.t = 100.0

    def __call__(self):
        return self.t


class FakeClient:
    """The motion service: generate takes `delay` seconds of the fake clock, or raises `error`."""

    def __init__(self, clock, delay=0.4, error=None, gate=None):
        self.clock, self.delay, self.error, self.gate, self.calls, self.warms = clock, delay, error, gate, [], []

    def warm(self, url, token, timeout):
        self.warms.append(("warm", url, token, timeout))
        if self.error is not None:
            raise self.error

    def capabilities(self, url):
        return {}

    def parameters(self, url):
        return {"steps": {"min": 1, "max": 10, "default": 8}}

    def generate(self, url, token, parts, seed=None, constraints=None, timeout=None, **parameters):
        self.calls.append((url, token, parts))
        self.timeout, self.parameters = timeout, parameters
        if self.gate is not None:
            self.gate.wait(5)
        if self.error is not None:
            raise self.error
        self.clock.t += self.delay
        return b"NPZ " + parts[0][0].encode()

    def health(self, url, token):
        return {"ok": True, "format": "endfield-soma30-npz/v1", "busy": False, "model": "ARDY-test"}

    def skeleton(self, url, token):
        return {"joints": ["Hips", "Spine"]}


class FakeEnsurer:
    """A ServiceEnsurer whose ensure takes `delay` seconds of the fake clock and answers `ready`."""

    def __init__(self, clock, ready=True, delay=0.5):
        self.clock, self.ready, self.delay, self.calls = clock, ready, delay, []

    def request(self, owner=None):
        self.calls.append("request")

    def cancel(self, owner):
        self.calls.append("cancel")

    def wait_ready(self, timeout):
        self.calls.append(("wait_ready", timeout))
        self.clock.t += self.delay
        return self.ready


class FakeRetarget:
    quality = {"removed_travel_m": 0.02, "toe_min_cm": 1.3, "target_toe_min_cm": 1.3, "hips_excursion_m": 0.05,
               "pelvis_min_m": 0.9, "pelvis_end": 1.0,
               "skin_offset_ratio": 0.4, "skin_step_deg": 12.0, "skin_node": "Bip001 Ponytail1"}
    path = None  # a perform's, when it goes somewhere
    SKIN = {"skin_offset_ratio": 0.4, "skin_step_deg": 12.0, "skin_node": "Bip001 Ponytail1"}

    def __init__(self, package, cache_dir):
        self.package, self.cache_dir, self.doc = package, cache_dir, None
        self.rig_package = f"{package.id}@{package.version}"

    def skeleton(self, doc):
        self.doc = doc

    def clip(self, npz_bytes, motion_id, kind="perform", geometry=None, *, model):
        self.geometry = geometry
        keys = b"EFKEY001" + npz_bytes
        tracks = {"schema": "endfield-generated-tracks/v1", "id": motion_id, "kind": kind, "rate_hz": 30, "loop": False}
        if kind == "perform":
            tracks = None if self.path is None else {**tracks, "path": self.path, "yaw": [0.0] * len(self.path)}
        return ({"schema": "metal-actor-clip-v1", "name": motion_id, "length": 3.0, "frame_rate": 30, "loop": False,
                 "curves": [], "curve_provenance": {"model": model, "quality": dict(self.quality)},
                 "keys": {"file": f"{motion_id}.keys"}}, keys, tracks)


class MotionCase(unittest.TestCase):
    def setUp(self):
        support.enable_plugins(self, "motion_generation")
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.state = Path(tmp.name)
        self.server = AgentdServer(("127.0.0.1", 0), test_server.HOOK, UI, events_token=EVENTS)
        self.server.character_agent = test_server.KernelLines(self.server)
        self.thread = support.serve_in_thread(self.server)
        self.addCleanup(self.thread.join, 2)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.clock, self.traced, self.texts = Clock(), [], []
        self.settings = MotionSettings(self.state, MemorySecrets())
        self.server.turn_generation = 4  # the turn the tests' motions belong to
        # A motion a test started may still write her library under state after its last assertion.
        self.addCleanup(lambda: self.assertTrue(not isinstance(self.server.motion, Performer)
                                                or wait_for(lambda: not self.server.motion.generating())))

    request = support.request

    def performer(self, package=None, service_url=SERVICE_URL, ensurer=None, **client):
        self.client = FakeClient(self.clock, **client)
        self.server.motion = Performer(self.settings, self.server.registry.publish_event,
                                       package or (lambda: fixture_package(self.state / "pkg")), self.state / "cache",
                                       offer=self.server.spatial.offer, trace=self.trace, client=self.client, retarget=FakeRetarget, clock=self.clock,
                                       service_url=service_url, ensurer=ensurer, generation=lambda: self.server.turn_generation)
        return self.server.motion

    def trace(self, kind, trace_id, **fields):
        self.traced.append((kind, trace_id, fields["attrs"]))
        self.texts.append(fields.get("texts"))

    def behaviors(self):
        return [e for e in self.server.registry.intents if e.get("event") == "behavior"]

    def receipt(self, behavior, phase, reason=None):
        """The renderer's receipt of behavior, as POST /behavior/receipts hands it to Spatial."""
        return self.server.spatial.receipt({"behavior_id": behavior["behavior_id"], "phase": phase, "reason": reason,
                                            "at_ms": int(time.time() * 1000),
                                            "turn_generation": behavior["turn_generation"]})

    def fetch(self, path, token=EVENTS):
        conn = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=5)
        conn.request("GET", path, headers={"Authorization": f"Bearer {token}"})
        response = conn.getresponse()
        data = response.read()
        conn.close()
        return response.status, response.getheader("Content-Type"), data


class PerformerTest(MotionCase):
    def setUp(self):
        super().setUp()
        self.settings.update(SERVICE)

    def test_success_publishes_one_perform_and_serves_its_files(self):
        performer, offered = self.performer(), []
        offer = performer.offer
        performer.offer = lambda spec: offered.append(spec) or offer(spec)
        performer.start([("waves her right hand happily", 3.0)], 4, "trace-1", True, True)
        self.assertTrue(wait_for(lambda: self.traced))
        kind, trace_id, attrs = self.traced[0]
        self.assertEqual((kind, trace_id), ("motion.published", "trace-1"))
        self.assertEqual((attrs["made_ms"], attrs["tries"]), (400, 1))
        self.assertIn("total_ms", attrs)
        self.assertEqual(self.client.calls, [(SERVICE_URL, "service-secret", [("A person waves her right hand happily.", 3.0)])])
        [behavior] = self.behaviors()
        self.assertEqual(c1.check_message(behavior), [])
        self.assertEqual((behavior["type"], behavior["trigger"]["source"], behavior["turn_generation"],
                          behavior["trace_id"]), ("perform", "agent", 4, "trace-1"))
        motion = behavior["motion"]
        self.assertEqual(motion, {"id": motion["id"], "package": "pkg@1.0.0", "length_s": 3.0})
        status, kind, meta = self.fetch(f"/motions/{motion['id']}/meta")
        self.assertEqual((status, kind), (200, "application/json"))
        self.assertEqual(json.loads(meta)["name"], motion["id"])
        status, kind, keys = self.fetch(f"/motions/{motion['id']}/keys", token=UI)
        self.assertEqual((status, kind), (200, "application/octet-stream"))
        self.assertEqual((json.loads(meta)["keys"], keys[:8]), ({"file": f"{motion['id']}.keys"}, b"EFKEY001"))
        self.assertEqual(self.fetch("/motions/gm-0000000000000000/keys")[::2], (404, b'{"error": "unknown_motion"}'))
        self.assertEqual(self.fetch(f"/motions/{motion['id']}/meta", token="hook-token")[0], 401)
        self.assertEqual(self.texts[0], {"prompt": "waves her right hand happily"})
        self.assertTrue(offered[0]["asked"])
        self.assertNotIn("asked", behavior)
        performer.start([("waves her right hand happily", 3.0)], 4, "trace-2", True, True)  # the library's
        performer.start([("waves her right hand happily", 3.0)], 4, "trace-3")
        self.assertEqual([spec.get("asked") for spec in offered], [True, True, None])

    def test_a_failure_and_a_replaced_motion_not_remembered_carry_no_prompt(self):
        gate = threading.Event()
        performer = self.performer(gate=gate, error=ServiceError("http_500"))
        for i in range(3):
            performer.start([(f"motion number {i}", 2.0)], 4, f"trace-{i}", False)
        gate.set()
        self.assertTrue(wait_for(lambda: len(self.traced) == 3))
        self.assertEqual(self.texts, [{}, {}, {}])

    def test_a_slow_service_publishes_nothing_and_logs_a_timeout(self):
        self.performer(delay=4.5).start([("waves her right hand happily", 3.0)], 4, "trace-1")
        self.assertTrue(wait_for(lambda: self.traced))
        self.assertEqual(self.traced[0][:2], ("motion.fallback", "trace-1"))
        self.assertEqual(self.traced[0][2]["reason"], "timeout")
        self.assertEqual(self.behaviors(), [])

    def test_a_motion_whose_turn_moved_while_it_generated_is_not_published(self):
        gate = threading.Event()
        self.performer(gate=gate).start([("waves her right hand happily", 3.0)], 4, "trace-1")
        self.assertTrue(wait_for(lambda: self.client.calls))
        self.server.turn_generation = 5
        gate.set()
        self.assertTrue(wait_for(lambda: self.traced))
        self.assertEqual(self.behaviors(), [])
        self.assertEqual(self.traced[0][:2], ("motion.fallback", "trace-1"))
        self.assertEqual(self.traced[0][2]["reason"], "stale")

    def test_a_motion_whose_turn_moved_before_it_was_made_is_never_generated(self):
        for moved in (True, False):
            with self.subTest(moved=moved):
                self.traced.clear()
                self.server.turn_generation = 5 if moved else 4
                performer = self.performer()
                performer.start([(f"waves her hand {moved}", 3.0)], 4, "trace-1")
                self.assertTrue(wait_for(lambda: self.traced and not performer.generating()))
                self.assertEqual((len(self.client.calls), self.traced[0][0], self.traced[0][2].get("reason")),
                                 (0, "motion.fallback", "stale") if moved else (1, "motion.published", None))

    def test_a_travelling_motion_asks_again_whether_its_path_fits_where_she_stands_when_it_goes_out(self):
        """Spatial calls a deferred perform's fits() once it may go out: a walk meanwhile may have moved her."""
        middle, edge, path = {**MadeTest.STAGE, "x": 0.0}, {**MadeTest.STAGE, "x": -1.6}, [[0.0, 0.0], [1.0, 0.0]]
        self.assertEqual((stages.fits(middle, path), stages.fits(edge, path)), (True, False))
        where, offered = [middle], []

        class Travelling(FakeRetarget):
            def clip(self, *args, **kwargs):
                self.path = path
                return super().clip(*args, **kwargs)
        performer = self.performer()
        performer._retarget, performer.stage = Travelling, lambda: where[0]
        offer = performer.offer
        performer.offer = lambda spec: offered.append(spec) or offer(spec)
        for made in ("generated", "library"):
            with self.subTest(made=made):
                where[0] = middle
                performer.start([("walks to her right", 3.0)], 4, f"trace-{made}")
                self.assertTrue(wait_for(lambda: len(self.traced) == len(offered) and not performer.generating()))
                self.assertEqual(self.traced[-1][2].get("cached", False), made == "library")
                self.assertTrue(offered[-1]["fits"]())
                where[0] = edge
                self.assertFalse(offered[-1]["fits"]())

    def test_a_reset_while_a_motion_generates_publishes_it_not_and_drops_the_one_waiting(self):
        gate = threading.Event()
        performer = self.performer(gate=gate)
        performer.start([("waves her right hand happily", 3.0)], 4, "trace-1")
        self.assertTrue(wait_for(lambda: self.client.calls))
        performer.start([("bows deeply", 3.0)], 4, "trace-2")
        performer.clear_library()
        gate.set()
        self.assertTrue(wait_for(lambda: self.traced and not performer.generating()))
        self.assertEqual([(kind, trace_id, attrs["reason"]) for kind, trace_id, attrs in self.traced],
                         [("motion.fallback", "trace-1", "reset")])
        self.assertEqual((len(self.client.calls), self.behaviors(), len(performer.store._motions)), (1, [], 0))

    def test_an_offer_that_fails_after_it_published_keeps_the_files_the_renderer_fetches(self):
        performer = self.performer()

        def offer(spec):
            self.server.spatial.offer(spec)
            raise OSError("state store write failed")  # as Spatial._send's steps after its publish may
        performer.offer = offer
        performer.start([("waves her right hand happily", 3.0)], 4, "trace-1")
        self.assertTrue(wait_for(lambda: self.traced))
        [behavior] = self.behaviors()
        self.assertEqual(self.fetch(f"/motions/{behavior['motion']['id']}/keys")[0], 200)

    def test_an_offer_from_the_motion_thread_waits_out_the_snapshot_locks(self):
        spatial, registry = self.server.spatial, self.server.registry
        with spatial._lock, registry.cv:  # as GET /events takes them for its snapshot
            self.performer().start([("waves her right hand happily", 3.0)], 4, "trace-1")
            self.assertTrue(wait_for(lambda: self.client.calls))
            time.sleep(0.1)
            self.assertEqual(self.traced, [])
        self.assertTrue(wait_for(lambda: self.traced))
        self.assertEqual(self.traced[0][:2], ("motion.published", "trace-1"))
        self.assertEqual(len(self.behaviors()), 1)

    def quality_case(self, **quality):
        performer = self.performer()
        performer._retarget = type("Retarget", (FakeRetarget,), {"quality": {**FakeRetarget.quality, **quality}})
        performer.start([("waves her right hand happily", 3.0)], 4, "trace-1")
        self.assertTrue(wait_for(lambda: self.traced))
        return self.traced

    def test_a_motion_whose_toes_sink_below_the_ground_publishes_nothing(self):
        self.assertEqual(self.quality_case(toe_min_cm=-7.0),
                         [("motion.fallback", "trace-1", {"reason": "quality", "checks": ["floor"],
                                                          "toe_min_cm": -7.0, "target_toe_min_cm": 1.3, "pelvis_end": 1.0,
                                                          **FakeRetarget.SKIN, "total_ms": 1200})])
        self.assertEqual(self.behaviors(), [])

    def test_a_motion_whose_secondary_bones_fly_off_is_tried_again_then_falls_back(self):
        traced = self.quality_case(skin_offset_ratio=3.5, skin_node="Bip001 Hair2")
        self.assertEqual(traced, [("motion.fallback", "trace-1", {
            "reason": "quality", "checks": ["skin"], "toe_min_cm": 1.3, "target_toe_min_cm": 1.3, "pelvis_end": 1.0,
            "skin_offset_ratio": 3.5, "skin_step_deg": 12.0, "skin_node": "Bip001 Hair2", "total_ms": 1200})])
        self.assertEqual(len(self.client.calls), 3)
        self.assertEqual(self.behaviors(), [])
        self.assertEqual(len(self.server.motion.store._motions), 0)

    def test_a_background_motion_turned_off_while_it_generates_asks_for_no_more(self):
        from unittest.mock import patch
        from infra import plugins
        kept, ended = [True], []

        def turn_off():
            plugins.resolved["motion_generation"] = False  # the user turns background generation off
            kept[0] = False  # or hides her, which ends an ambient generation
        starts = {"chat": lambda performer: performer._vary([("waves her hand", 3.0)]),
                  "ambient": lambda performer: performer.generate_variant(
                      "A person waves.", 3.0, "ambient", lambda *done: ended.append(done[1]), lambda: kept[0])}
        for source, start in starts.items():
            with self.subTest(source=source), patch.dict(plugins.resolved):
                kept[0] = True
                performer = self.performer()
                performer._retarget = type("Retarget", (FakeRetarget,), {"quality": {**FakeRetarget.quality,
                                                                                     "skin_step_deg": 90.0}})
                generate = self.client.generate
                self.client.generate = lambda *args, **kwargs: (turn_off(), generate(*args, **kwargs))[1]
                start(performer)
                self.assertTrue(wait_for(lambda: self.client.calls and not performer.generating()))
                self.assertEqual(len(self.client.calls), 1)
        self.assertEqual(ended, ["dropped"])

    def test_a_motion_with_a_one_frame_flip_publishes_nothing(self):
        self.assertEqual(self.quality_case(skin_step_deg=170.0)[0][2]["checks"], ["skin"])
        self.assertEqual(self.behaviors(), [])
        self.traced.clear()
        self.assertEqual(self.quality_case(skin_step_deg=60.0, skin_offset_ratio=1.0)[0][:2],
                         ("motion.published", "trace-1"))


class MatchTest(MotionCase):
    """A [motion:] text that is one of the character's game gesture phrases plays that clip instead of a generated one."""

    def setUp(self):
        super().setUp()
        self.settings.update(SERVICE)
        self.root = PACKAGES / "aster"
        self.performer(package=lambda: fixture_package(self.root))

    def test_a_named_game_gesture_is_published_as_an_action_without_the_service(self):
        before = time.time()
        self.server.motion.start([("waves her hand", 3.0)], 4, "trace-1")
        self.assertTrue(wait_for(lambda: self.traced))
        self.assertEqual(self.client.calls, [])
        [behavior] = self.behaviors()
        self.assertEqual(c1.check_message(behavior), [])
        self.assertNotIn("motion", behavior)
        self.assertRegex(behavior["behavior_id"], r"^b-ga-[0-9a-f]{16}$")
        action = behavior["action"]
        self.assertIn(action["id"], ("wave_a", "wave_b"))
        self.assertEqual((behavior["type"], behavior["target"], behavior["channels"], behavior["trigger"],
                          behavior["turn_generation"], behavior["priority"], behavior["trace_id"]),
                         ("perform", None, ["full_body"], {"source": "agent", "event": None}, 4, 1, "trace-1"))
        expires = (behavior["expires_at_ms"] / 1000) - action["length_s"] - 6.0
        self.assertTrue(before - 0.01 <= expires <= time.time() + 0.01)
        self.assertEqual(self.traced, [("motion.matched", "trace-1", {"action_id": action["id"], "group": "wave",
                                                                      "length_s": action["length_s"], "seconds": 3.0})])
        self.assertEqual(self.texts, [{"prompt": "waves her hand"}])

    def test_a_listed_act_is_asked_for_in_its_tested_wording_and_any_other_act_as_written_in_a_whole_sentence(self):
        self.root = PACKAGES / "birch"  # has no such gesture
        own = "swings both arms out like flippers and steps from side to side"
        for written, asked in (("Points at herself.", "A person touches her own chest with her right hand."),
                               (own, f"A person {own}."), ("The person walks like a duck.", "The person walks like a duck.")):
            with self.subTest(written=written):
                self.client.calls.clear()
                self.traced.clear()
                self.texts.clear()
                self.server.motion.start([(written, 3.0)], 4, "trace-1")
                self.assertTrue(wait_for(lambda: self.traced and not self.server.motion.generating()))
                self.assertEqual([call[2] for call in self.client.calls], [[(asked, 3.0)]])
                self.assertEqual(self.texts, [{"prompt": written}])
                self.assertEqual(self.server.motion.library()[0]["prompt"], written)

    def test_the_parts_of_one_marker_are_one_motion_made_with_the_users_parameters(self):
        self.root = PACKAGES / "birch"
        self.settings.update({"backend": "generated", "parameters": {"steps": 6, "text_weight": 2.5}})
        self.server.motion.start([("waves her hand", 2.0), ("walks to the right", 3.0)], 4, "trace-1")
        self.assertTrue(wait_for(lambda: self.traced and not self.server.motion.generating()))
        self.assertEqual([call[2] for call in self.client.calls],
                         [[("A person waves her hand.", 2.0), ("A person walks to the right.", 3.0)]])
        self.assertEqual(self.client.parameters, {"steps": 6, "text_weight": 2.5})
        self.assertEqual(self.server.motion.library()[0]["prompt"], "waves her hand > walks to the right")

    def test_near_misses_never_play_the_wrong_gesture(self):
        for prompt, wrong in (("points her toes and does a ballet spin", "point_forward_a"),
                              ("touches her earpiece and listens", "touch_ear_a")):
            for root in (PACKAGES / "aster", PACKAGES / "birch"):
                with self.subTest(prompt=prompt, root=root.name):
                    self.root = root
                    self.server.registry.intents.clear()
                    self.traced.clear()
                    self.server.motion.start([(prompt, 3.0)], 4, "trace-1")
                    self.assertTrue(wait_for(lambda: self.traced))
                    self.assertNotEqual((self.behaviors()[0].get("action") or {}).get("id"), wrong)


class WarmTest(MotionCase):
    def setUp(self):
        super().setUp()
        self.settings.update(SERVICE)

    def test_warm_does_nothing_without_the_generated_driver_the_plug_in_or_a_service(self):
        from unittest.mock import patch
        from infra import plugins
        ensurer = FakeEnsurer(self.clock, delay=0)
        self.performer(ensurer=ensurer).warm("game")
        with patch.dict(plugins.resolved, motion_generation=False):
            self.performer(ensurer=ensurer).warm("generated")
        self.performer(ensurer=ensurer, service_url=None).warm("generated")
        time.sleep(0.2)
        self.assertEqual((ensurer.calls, self.client.warms), ([], []))


class SettingsRouteTest(MotionCase):
    def setUp(self):
        super().setUp()
        self.performer()

    def test_put_never_echoes_the_token_rejects_a_service_url_and_persists(self):
        rest = {"parameters": {}, "ranges": {"steps": {"min": 1, "max": 10, "default": 8}}}
        self.assertEqual(self.request("GET", "/motion/settings"),
                         (200, {"backend": "game", "token_set": False, "ambient": True, **rest}))
        status, saved = self.request("PUT", "/motion/settings", SERVICE)
        self.assertEqual(status, 200)
        self.assertNotIn("service-secret", json.dumps(saved))
        self.assertEqual(saved, {"backend": "generated", "token_set": True, "ambient": True, **rest})
        for bad in ({"steps": 8.5}, {"steps": True}, {"speed": 1}, [8]):
            self.assertEqual(self.request("PUT", "/motion/settings", {"backend": "generated", "parameters": bad})[0], 400)
        over = {"backend": "generated", "parameters": {"steps": 11}}
        self.assertEqual(self.request("PUT", "/motion/settings", over), (400, {"error": "invalid_parameters"}))
        self.server.motion.service_url = None  # no service, no ranges
        self.assertEqual(self.request("PUT", "/motion/settings", over)[0], 200)
        self.server.motion.service_url = SERVICE_URL
        self.assertEqual(self.request("GET", "/motion/settings")[1]["parameters"], {"steps": 11})
        chosen = {"steps": 6, "text_weight": 3}
        self.assertEqual(self.request("PUT", "/motion/settings", {"backend": "generated", "parameters": chosen})[1]["parameters"], chosen)
        self.assertEqual(MotionSettings(self.state, self.settings.secrets).parameters, chosen)
        rest["parameters"] = chosen  # an update without parameters keeps them
        self.assertNotIn("service-secret", json.dumps(self.request("GET", "/motion/settings")))
        # the URL is agentd's --motion-url
        self.assertEqual(self.request("PUT", "/motion/settings", {**SERVICE, "service_url": SERVICE_URL}),
                         (400, {"error": "invalid_payload", "path": "service_url"}))
        self.assertEqual(self.request("PUT", "/motion/settings", {**SERVICE, "backend": "kimodo"})[0], 400)
        self.assertEqual(self.request("PUT", "/motion/settings", {"token": "x"})[0], 400)
        self.assertEqual(self.request("PUT", "/motion/settings", SERVICE, token=EVENTS)[0], 401)
        # an update without a token keeps the saved one
        self.assertEqual(self.request("PUT", "/motion/settings", {"backend": "generated"}),
                         (200, {"backend": "generated", "token_set": True, "ambient": True, **rest}))
        reloaded = MotionSettings(self.state, self.settings.secrets)
        self.assertEqual((reloaded.backend, reloaded.token()), ("generated", "service-secret"))
        self.assertNotIn("service-secret", (self.state / "motion-settings.json").read_text(encoding="utf-8"))
        status, saved = self.request("PUT", "/motion/settings", {"backend": "game", "token": ""})
        self.assertEqual((status, saved["token_set"]), (200, False))
        self.assertEqual(MotionSettings(self.state, MemorySecrets()).backend, "game")

    def test_a_moved_endpoint_clears_the_saved_token(self):
        from daemon.main import clear_moved_credentials
        tunnel = {"url": "http://127.0.0.1:48830", "ssh_host": "ws"}
        other_host = {**tunnel, "ssh_host": "ws2"}
        direct = {"url": "http://10.0.0.3:48830", "ssh_host": ""}
        off = {"url": "", "ssh_host": ""}
        # (endpoint at the last start or None for a first start, endpoint now, whether the token stays)
        for last, now, kept in ((None, tunnel, True), (tunnel, tunnel, True), (tunnel, other_host, False),
                                (tunnel, direct, False), (tunnel, off, False)):
            with self.subTest(last=last, now=now):
                (self.state / "service-endpoints.json").unlink(missing_ok=True)
                self.settings.update(SERVICE)
                ref = self.settings.token_ref
                if last is not None:
                    clear_moved_credentials(self.state, {"motion": (last, self.settings.clear_token)})
                with self.assertNoLogs("daemon.main") if kept else self.assertLogs("daemon.main") as logs:
                    clear_moved_credentials(self.state, {"motion": (now, self.settings.clear_token)})
                self.assertEqual(MotionSettings(self.state, self.settings.secrets).token(), "service-secret" if kept else None)
                self.assertEqual(self.settings.secrets.get(ref) is not None, kept)
                if not kept:
                    self.assertEqual(logs.output, ["WARNING:daemon.main:motion endpoint changed; credential cleared"])
                recorded = json.loads((self.state / "service-endpoints.json").read_text(encoding="utf-8"))
                self.assertEqual(recorded["motion"], now)

    def mouth(self):
        from brain.provider import Mouth
        self.server.character = "aster"
        self.server.mouth = Mouth(**dev_character("aster"))
        return lambda: bound_prompt(self.server)


class MotionTurnTest(MotionCase):
    REPLY = ["[intent:greet][motion:waves her right ", "hand happily|3]你好", "。"]

    def setUp(self):
        super().setUp()
        self.server.character = "aster"
        self.starts, self.gestures, self.warms = [], [], []
        self.server.motion = type("Motion", (), {"settings": self.settings, "service_url": SERVICE_URL,
                                                 "start": lambda _, *args: self.starts.append(args),
                                                 "gesture": lambda _, *args: self.gestures.append(args),
                                                 "prewarm": lambda _, driver: None,
                                                 # (driver, model calls made by then)
                                                 "warm": lambda _, driver: self.warms.append(
                                                     (driver, len(self.server.mouth.calls)))})()

    def say(self):
        self.server.mouth = test_server.FakeMouth(self.REPLY + ["[motion:bows deeply|2]"])
        status, said = self.request("POST", "/say", {"text": "你好", "source": "text"})
        self.assertEqual(status, 202)
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        lines = [e["data"] for e in self.server.feed.since(0) if e["event"] == "line"]
        return said["line_id"], "".join(line["text_delta"] for line in lines)

    def test_a_generated_binding_starts_its_characters_motion_and_not_anothers(self):
        from character.binding import Bindings
        (self.state / "character-bindings.json").write_text(
            json.dumps({"revision": 1, "characters": {"aster": {"motion": {"driver": "generated"}}}}),
            encoding="utf-8")
        self.server.bindings = Bindings(self.state, self.server.characters, lambda: self.settings.backend)
        self.assertEqual(self.say()[1], "你好。")
        self.assertEqual([parts for parts, *_ in self.starts], [[("waves her right hand happily", 3.0)], [("bows deeply", 2.0)]])
        self.assertEqual([asked for *_, asked in self.starts], [True, True])
        self.starts.clear()
        self.server.start_line("line-own", "she speaks up", source="proactive")
        self.assertTrue(wait_for(lambda: len(self.starts) == 2 and not self.server._live_lines))
        self.assertEqual([asked for *_, asked in self.starts], [False, False])
        self.assertTrue(self.server.set_character("birch"))
        self.say()
        self.assertEqual(len(self.starts), 2)

    def test_no_warm_while_motion_generation_is_off(self):
        from unittest.mock import patch
        from infra import plugins
        self.settings.update(SERVICE)
        with patch.dict(plugins.resolved, motion_generation=False):
            self.say()
        self.assertEqual(self.warms, [])


class MadeTest(MotionCase):
    """What a motion that cannot be played as it came is asked for again with."""
    STAGE = {"x": 0.0, "depth": 1.0, "near": 0.0, "far": 4.9, "width": 3.8, "z0": 3.07}

    def made(self, *takes, segments=3):
        """(what was traced, each generate's (parts, constraints, seed)) of one marker whose takes come out as the retarget's
        {path, quality fields}."""
        asked, takes = [], list(takes)

        class Client(FakeClient):
            def capabilities(self, url):
                return {"segments": segments}

            def generate(self, url, token, parts, seed=None, constraints=None, timeout=None, **parameters):
                asked.append((parts, constraints, seed))
                return super().generate(url, token, parts, timeout=timeout)

        class Retarget(FakeRetarget):
            def to_soma(self, value):
                return [value[0] * -2, value[1] * 2, value[2] * 2]

            def clip(self, npz_bytes, motion_id, kind="perform", geometry=None, *, model):
                take = takes.pop(0)
                self.path, self.quality = take.pop("path", None), {**FakeRetarget.quality, **take}
                return super().clip(npz_bytes, motion_id, kind=kind, geometry=geometry, model=model)

        self.client = Client(self.clock)
        self.server.motion = Performer(self.settings, self.server.registry.publish_event,
                                       lambda: fixture_package(self.state / "pkg"), self.state / "cache",
                                       offer=self.server.spatial.offer, trace=self.trace,
                                       client=self.client, retarget=Retarget, clock=self.clock,
                                       service_url=SERVICE_URL, stage=lambda: self.STAGE)
        self.server.motion.start([("walks forward", 3.0)], 4, "trace-1")
        self.assertTrue(wait_for(lambda: self.traced))
        return self.traced[0], asked

    def test_one_that_leaves_the_stage_gets_its_own_way_laid_on_it(self):
        """Fails when only the end is asked for: the way there then still leaves the stage."""
        out = [[0.0, 4.0 * k / 90] for k in range(91)]
        (kind, _, attrs), asked = self.made({"path": out}, {"path": [[0.0, 0.0], [1.6, 0.0]]})
        self.assertEqual((kind, attrs["tries"], [a[0] for a in asked]),
                         ("motion.published", 2, [[("A person walks forward.", 3.0)]] * 2))
        self.assertIsNone(asked[0][1])
        root = asked[1][1]["root"]
        self.assertEqual([p["t"] for p in root], [0, 1, 2, 3.0])
        self.assertTrue(stages.fits(self.STAGE, [[p["x"] / -2, p["z"] / 2] for p in root]))
        self.assertGreater(abs(root[-1]["x"]) + abs(root[-1]["z"]), abs(root[1]["x"]) + abs(root[1]["z"]))
        self.assertEqual(asked[0][2], asked[1][2])
        motion_id = attrs["motion_id"]
        self.assertEqual(json.loads(self.server.motion.clip(motion_id)[2])["path"], [[0.0, 0.0], [1.6, 0.0]])
        self.assertTrue(self.behaviors()[0]["motion"]["travels"])

    def test_one_that_still_leaves_it_is_tried_once_more_the_same_way(self):
        out = [[0.0, 4.0 * k / 90] for k in range(91)]
        (kind, _, attrs), asked = self.made({"path": out}, {"path": out}, {"path": [[0.0, 0.0], [0.5, 0.0]]})
        self.assertEqual((kind, attrs["tries"], asked[1][1] == asked[2][1], asked[1][2] == asked[2][2]),
                         ("motion.published", 3, True, False))

    def test_an_asked_act_is_under_way_until_it_is_made(self):
        seen = []

        class Client(FakeClient):
            def generate(client, *args, **kwargs):
                seen.append(self.server.motion.acting())
                return super().generate(*args, **kwargs)

        for asked in (True, False):
            self.client = Client(self.clock)
            self.traced.clear()
            self.server.motion = Performer(self.settings, self.server.registry.publish_event,
                                           lambda: fixture_package(self.state / "pkg"), self.state / "cache",
                                           offer=self.server.spatial.offer, trace=self.trace, client=self.client,
                                           retarget=FakeRetarget, clock=self.clock, service_url=SERVICE_URL)
            self.server.motion.start([(f"walks {asked}", 3.0)], 4, "trace-1", asked=asked)
            self.assertTrue(wait_for(lambda: self.traced and not self.server.motion.acting()))
        self.assertEqual(seen, [True, False])

    def test_an_asked_act_the_worker_takes_meanwhile_is_still_under_way(self):
        taken = iter([([("waves", 3.0)], 4, "trace-1", 0.0, {}, True), None])  # the worker takes it between two reads

        class Taking(Performer):
            _pending = property(lambda performer: next(taken, None), lambda performer, job: None)
        performer = Taking(self.settings, lambda event, data: None, lambda: None, self.state / "cache",
                           offer=lambda spec: (False, "test"))
        self.assertTrue(performer.acting())

    def test_one_that_ends_low_is_followed_by_getting_up(self):
        (kind, _, _), asked = self.made({"pelvis_end": 0.5, "pelvis_min_m": 0.4}, {"pelvis_min_m": 0.4})
        self.assertEqual((kind, asked[1][0]), ("motion.published", [("A person walks forward.", 3.0),
                                                                    ("A person stands up straight.", 2.0)]))

    def test_a_service_of_one_motion_at_a_time_gets_a_new_seed_instead(self):
        _, asked = self.made({"pelvis_end": 0.5, "pelvis_min_m": 0.4}, {"pelvis_min_m": 0.4}, segments=1)
        self.assertEqual([len(a[0]) for a in asked], [1, 1])
        self.assertNotEqual(asked[0][2], asked[1][2])

    def test_one_that_never_passes_is_not_played(self):
        (kind, _, attrs), asked = self.made(*[{"skin_step_deg": 90.0} for _ in range(3)])
        self.assertEqual((kind, attrs["checks"], len({seed for *_, seed in asked})), ("motion.fallback", ["skin"], 3))


if __name__ == "__main__":
    unittest.main()
