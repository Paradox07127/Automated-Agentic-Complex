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
from brain import persona  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from motion import catalog as motion_catalog  # noqa: E402
from motion.performer import Performer, ServiceError  # noqa: E402
from motion.settings import MotionSettings  # noqa: E402
import support  # noqa: E402
from support import wait_for  # noqa: E402
import test_server  # noqa: E402


def bound_prompt(server):
    """The persona prompt a turn renders for the current character under its effective binding."""
    from brain.provider import chat_system
    from character.binding import effective
    mouth = server.mouth
    return chat_system(mouth.card, effective(server), mouth.motion_phrases)[0]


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

    def generate(self, url, token, prompt, seconds, seed=None, constraints=None, timeout=None):
        self.calls.append((url, token, prompt, seconds))
        self.timeout = timeout
        if self.gate is not None:
            self.gate.wait(5)
        if self.error is not None:
            raise self.error
        self.clock.t += self.delay
        return b"NPZ " + prompt.encode()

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
    quality = {"removed_travel_m": 0.02, "toe_min_cm": 1.3, "hips_excursion_m": 0.05,
               "skin_offset_ratio": 0.4, "skin_step_deg": 12.0, "skin_node": "Bip001 Ponytail1"}
    SKIN = {"skin_offset_ratio": 0.4, "skin_step_deg": 12.0, "skin_node": "Bip001 Ponytail1"}

    def __init__(self, package, cache_dir):
        self.package, self.cache_dir, self.doc = package, cache_dir, None
        self.rig_package = f"{package.id}@{package.version}"

    def skeleton(self, doc):
        self.doc = doc

    def stand_keyframe(self, t_sec):
        return None

    def clip(self, npz_bytes, motion_id, kind="perform", geometry=None, *, model):
        self.geometry = geometry
        keys = b"EFKEY001" + npz_bytes
        tracks = None if kind == "perform" else {"schema": "endfield-generated-tracks/v1", "id": motion_id,
                                                 "kind": kind, "rate_hz": 30, "loop": False}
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
                                       service_url=service_url, ensurer=ensurer)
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
        self.performer().start("waves her right hand happily", 3.0, 4, "trace-1")
        self.assertTrue(wait_for(lambda: self.traced))
        kind, trace_id, attrs = self.traced[0]
        self.assertEqual((kind, trace_id), ("motion.published", "trace-1"))
        self.assertEqual(attrs["generate_ms"], 400)
        self.assertLessEqual({"generate_ms", "retarget_ms", "total_ms"}, set(attrs))
        self.assertEqual(self.client.calls, [(SERVICE_URL, "service-secret", "waves her right hand happily", 3.0)])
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

    def test_a_motion_names_the_model_the_services_health_reports(self):
        self.performer().start("waves her right hand happily", 3.0, 4, "trace-1")
        self.assertTrue(wait_for(lambda: self.traced))
        [behavior] = self.behaviors()
        meta = json.loads(self.fetch(f"/motions/{behavior['motion']['id']}/meta")[2])
        self.assertEqual(meta["curve_provenance"]["model"], "ARDY-test")

    def test_a_failure_and_a_replaced_motion_carry_their_prompt(self):
        gate = threading.Event()
        performer = self.performer(gate=gate, error=ServiceError("http_500"))
        performer.start("motion number 0", 2.0, 4, "trace-0")
        performer.start("motion number 1", 2.0, 4, "trace-1")
        performer.start("motion number 2", 2.0, 4, "trace-2")
        gate.set()
        self.assertTrue(wait_for(lambda: len(self.traced) == 3))
        self.assertEqual(sorted((t[1], text["prompt"]) for t, text in zip(self.traced, self.texts)),
                         [("trace-0", "motion number 0"), ("trace-1", "motion number 1"), ("trace-2", "motion number 2")])

    def test_a_failure_and_a_replaced_motion_not_remembered_carry_no_prompt(self):
        gate = threading.Event()
        performer = self.performer(gate=gate, error=ServiceError("http_500"))
        for i in range(3):
            performer.start(f"motion number {i}", 2.0, 4, f"trace-{i}", False)
        gate.set()
        self.assertTrue(wait_for(lambda: len(self.traced) == 3))
        self.assertEqual(self.texts, [{}, {}, {}])

    def test_a_kept_motion_a_turn_not_remembered_plays_counts_no_play(self):
        from test_motion_library import PACKAGE, seed
        performer = self.performer()
        [motion_id] = seed(performer.tried, "a person waves happily")
        performer.start("She waves, happily!", 3.0, 4, "trace-1", False)
        [behavior] = self.behaviors()
        self.assertEqual(behavior["motion"]["id"], motion_id)
        self.receipt(behavior, "running")
        [row] = performer.tried.rows(PACKAGE)
        self.assertEqual((row["plays"], row["played"]), (0, None))

    def test_a_service_slower_than_the_request_budget_still_publishes_within_the_perform_budget(self):
        self.performer(delay=3.0).start("waves her right hand happily", 3.0, 4, "trace-1")
        self.assertTrue(wait_for(lambda: self.traced))
        self.assertEqual(self.traced[0][:2], ("motion.published", "trace-1"))
        self.assertAlmostEqual(self.client.timeout, 4.0 - 0.3)

    def test_a_slow_service_publishes_nothing_and_logs_a_timeout(self):
        self.performer(delay=4.5).start("waves her right hand happily", 3.0, 4, "trace-1")
        self.assertTrue(wait_for(lambda: self.traced))
        self.assertEqual(self.traced[0][:2], ("motion.fallback", "trace-1"))
        self.assertEqual(self.traced[0][2]["reason"], "timeout")
        self.assertEqual(self.behaviors(), [])

    def test_a_service_error_publishes_nothing(self):
        self.performer(error=ServiceError("http_500")).start("waves her right hand happily", 3.0, 4, "trace-1")
        self.assertTrue(wait_for(lambda: self.traced))
        self.assertEqual(self.traced, [("motion.fallback", "trace-1", {"reason": "http_500", "total_ms": 0})])
        self.assertEqual(self.behaviors(), [])

    def test_the_ensurer_starts_the_service_before_a_generate(self):
        ensurer = FakeEnsurer(self.clock)
        self.performer(ensurer=ensurer).start("waves her right hand happily", 3.0, 4, "trace-1")
        self.assertTrue(wait_for(lambda: self.traced))
        self.assertEqual(self.traced[0][:2], ("motion.published", "trace-1"))
        self.assertEqual(ensurer.calls, ["request", ("wait_ready", 4.0 - 0.3)])
        self.assertAlmostEqual(self.client.timeout, 4.0 - 0.3 - 0.5)

    def test_a_failed_ensure_generates_nothing_and_falls_back(self):
        self.performer(ensurer=FakeEnsurer(self.clock, ready=False)).start("waves her right hand happily", 3.0, 4, "trace-1")
        self.assertTrue(wait_for(lambda: self.traced))
        self.assertEqual(self.traced, [("motion.fallback", "trace-1", {"reason": "ensure_failed", "total_ms": 500})])
        self.assertEqual((self.client.calls, self.behaviors()), ([], []))

    def test_a_newer_motion_replaces_the_waiting_one(self):
        gate = threading.Event()
        performer = self.performer(gate=gate)
        for n in range(3):
            performer.start(f"motion number {n}", 2.0, 4, f"trace-{n}")
        gate.set()
        self.assertTrue(wait_for(lambda: len(self.traced) == 3))
        self.assertEqual([prompt for _, _, prompt, _ in self.client.calls], ["motion number 0", "motion number 2"])
        self.assertIn(("motion.fallback", "trace-1", {"reason": "replaced"}), self.traced)
        self.assertEqual(len(self.behaviors()), 2)

    def test_a_motion_whose_turn_moved_while_it_generated_is_not_published(self):
        gate = threading.Event()
        self.performer(gate=gate).start("waves her right hand happily", 3.0, 4, "trace-1")
        self.assertTrue(wait_for(lambda: self.client.calls))
        self.server.turn_generation = 5
        gate.set()
        self.assertTrue(wait_for(lambda: self.traced))
        self.assertEqual(self.behaviors(), [])
        self.assertEqual(self.traced[0][:2], ("motion.fallback", "trace-1"))
        self.assertEqual(self.traced[0][2]["reason"], "stale")

    def test_an_offer_that_fails_after_it_published_keeps_the_files_the_renderer_fetches(self):
        performer = self.performer()

        def offer(spec):
            self.server.spatial.offer(spec)
            raise OSError("state store write failed")  # as Spatial._send's steps after its publish may
        performer.offer = offer
        performer.start("waves her right hand happily", 3.0, 4, "trace-1")
        self.assertTrue(wait_for(lambda: self.traced))
        [behavior] = self.behaviors()
        self.assertEqual(self.fetch(f"/motions/{behavior['motion']['id']}/keys")[0], 200)

    def test_an_offer_from_the_motion_thread_waits_out_the_snapshot_locks(self):
        spatial, registry = self.server.spatial, self.server.registry
        with spatial._lock, registry.cv:  # as GET /events takes them for its snapshot
            self.performer().start("waves her right hand happily", 3.0, 4, "trace-1")
            self.assertTrue(wait_for(lambda: self.client.calls))
            time.sleep(0.1)
            self.assertEqual(self.traced, [])
        self.assertTrue(wait_for(lambda: self.traced))
        self.assertEqual(self.traced[0][:2], ("motion.published", "trace-1"))
        self.assertEqual(len(self.behaviors()), 1)

    def quality_case(self, **quality):
        performer = self.performer()
        performer._retarget = type("Retarget", (FakeRetarget,), {"quality": {**FakeRetarget.quality, **quality}})
        performer.start("waves her right hand happily", 3.0, 4, "trace-1")
        self.assertTrue(wait_for(lambda: self.traced))
        return self.traced

    def test_a_motion_that_travels_publishes_nothing_and_logs_quality(self):
        self.assertEqual(self.quality_case(removed_travel_m=0.8),
                         [("motion.fallback", "trace-1", {"reason": "quality", "checks": ["travel"],
                                                          "removed_travel_m": 0.8, "toe_min_cm": 1.3,
                                                          **FakeRetarget.SKIN, "total_ms": 800})])
        self.assertEqual(self.behaviors(), [])
        self.assertEqual(len(self.server.motion.store._motions), 0)

    def test_a_motion_whose_toes_sink_below_the_ground_publishes_nothing(self):
        self.assertEqual(self.quality_case(toe_min_cm=-7.0),
                         [("motion.fallback", "trace-1", {"reason": "quality", "checks": ["floor"],
                                                          "removed_travel_m": 0.02, "toe_min_cm": -7.0,
                                                          **FakeRetarget.SKIN, "total_ms": 800})])
        self.assertEqual(self.behaviors(), [])

    def test_both_checks_are_listed_and_a_clean_motion_publishes(self):
        self.assertEqual(self.quality_case(removed_travel_m=0.8, toe_min_cm=-7.0)[0][2]["checks"], ["travel", "floor"])
        self.traced.clear()
        self.assertEqual(self.quality_case(removed_travel_m=0.02, toe_min_cm=1.3)[0][:2], ("motion.published", "trace-1"))
        self.assertEqual(len(self.behaviors()), 1)

    def test_a_published_motion_traces_its_skin_figures(self):
        attrs = self.quality_case()[0][2]
        self.assertEqual((attrs["skin_offset_ratio"], attrs["skin_step_deg"]), (0.4, 12.0))

    def test_a_motion_whose_secondary_bones_fly_off_is_tried_again_then_falls_back(self):
        traced = self.quality_case(skin_offset_ratio=3.5, skin_node="Bip001 Hair2")
        self.assertEqual(traced, [("motion.fallback", "trace-1", {
            "reason": "quality", "checks": ["skin"], "removed_travel_m": 0.02, "toe_min_cm": 1.3,
            "skin_offset_ratio": 3.5, "skin_step_deg": 12.0, "skin_node": "Bip001 Hair2", "total_ms": 800})])
        self.assertEqual(len(self.client.calls), 2)
        self.assertEqual(self.behaviors(), [])
        self.assertEqual(len(self.server.motion.store._motions), 0)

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
        self.server.motion.start("waves her hand", 3.0, 4, "trace-1")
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

    def test_an_action_runs_in_spatial_and_a_lower_priority_proposal_cannot_cancel_it(self):
        self.server.motion.start("waves her hand", 3.0, 4, "trace-1")
        self.assertTrue(wait_for(lambda: self.traced))
        [behavior] = self.behaviors()
        self.assertIn(behavior["behavior_id"], self.server.spatial.active)
        tick = {"type": "idle", "target": None, "trigger": {"source": "tick", "event": None}, "display_session": None,
                "turn_id": None, "priority": 0, "channels": ["full_body"], "exit": [], "intensity": 0.5,
                "lifetime": 60.0}
        self.assertEqual(self.server.spatial.offer(tick), (False, "busy"))
        self.assertEqual([e for e in self.server.registry.intents if e.get("event") == "behavior_cancel"], [])
        self.assertEqual(self.behaviors(), [behavior])

    def test_a_gesture_that_waits_for_her_body_and_is_refused_then_writes_its_fallback(self):
        taken = []
        self.server.motion.offer = lambda spec: (taken.append(spec), (True, None))[1]  # it waits, answered admitted
        self.server.motion.start("waves her hand", 3.0, 4, "trace-1")
        self.assertTrue(wait_for(lambda: self.traced))
        [spec] = taken
        spec["receipt"]("rejected", "stale")  # the turn moved on while it waited
        self.assertEqual([t for t in self.traced if t[0] == "motion.fallback"],
                         [("motion.fallback", "trace-1", {"reason": "stale"})])

    def test_a_turn_not_remembered_leaves_the_prompt_out_of_its_traces(self):
        self.server.motion.start("waves her hand", 3.0, 4, "trace-1", False)
        self.assertTrue(wait_for(lambda: self.traced))
        self.assertEqual(self.texts, [{}])

    def test_the_member_closest_to_the_marker_seconds_plays(self):
        self.server.motion.start("thinks with her hand on her chin", 6.0, 4, "trace-1")
        self.assertTrue(wait_for(lambda: self.traced))
        found = motion_catalog.load(self.root); lengths = {aid: row["length_s"] for aid, row in found.items()}
        think = [aid for aid, row in found.items() if "think" in row["gestures"]]
        self.assertEqual(self.behaviors()[0]["action"]["id"], min(think, key=lambda aid: abs(lengths[aid] - 6.0)))

    def test_an_unnamed_motion_is_generated_as_before(self):
        self.server.motion.start("does a cartwheel", 3.0, 4, "trace-1")
        self.assertTrue(wait_for(lambda: self.traced))
        self.assertEqual(self.traced[0][:2], ("motion.published", "trace-1"))
        self.assertEqual([prompt for _, _, prompt, _ in self.client.calls], ["does a cartwheel"])
        self.assertIn("motion", self.behaviors()[0])

    def test_near_misses_never_play_the_wrong_gesture(self):
        for prompt, wrong in (("points her toes and does a ballet spin", "point_forward_a"),
                              ("touches her earpiece and listens", "touch_ear_a")):
            for root in (PACKAGES / "aster", PACKAGES / "birch"):
                with self.subTest(prompt=prompt, root=root.name):
                    self.root = root
                    self.server.registry.intents.clear()
                    self.traced.clear()
                    self.server.motion.start(prompt, 3.0, 4, "trace-1")
                    self.assertTrue(wait_for(lambda: self.traced))
                    self.assertNotEqual((self.behaviors()[0].get("action") or {}).get("id"), wrong)

    def test_a_description_that_is_not_a_known_phrase_never_plays_a_game_gesture(self):
        self.server.motion.start("raises both arms in celebration", 3.0, 4, "trace-1")
        self.assertTrue(wait_for(lambda: self.traced))
        self.assertEqual(self.traced[0][:2], ("motion.published", "trace-1"))
        self.assertEqual([prompt for _, _, prompt, _ in self.client.calls], ["raises both arms in celebration"])

    def test_the_catalog_follows_the_current_character(self):
        self.server.motion.start("bows slightly", 2.0, 4, "trace-1")
        self.assertTrue(wait_for(lambda: self.traced))
        self.assertEqual(self.traced[0][2]["action_id"], "bow_a")
        self.root = PACKAGES / "birch"  # she has no bow
        self.server.motion.start("bows slightly", 2.0, 4, "trace-2")
        self.assertTrue(wait_for(lambda: len(self.traced) == 2))
        self.assertEqual(self.traced[1][:2], ("motion.published", "trace-2"))

    def test_the_catalog_is_read_once_per_package(self):
        reads = []
        real = motion_catalog.load
        self.addCleanup(setattr, motion_catalog, "load", real)
        motion_catalog.load = lambda root: reads.append(root) or real(root)
        for n in range(3):
            self.server.motion.start("nods slowly", 2.0, 4, f"trace-{n}")
        self.root = PACKAGES / "birch"
        self.server.motion.start("nods slowly", 2.0, 4, "trace-3")
        self.assertEqual(reads, [PACKAGES / "aster", PACKAGES / "birch"])


class PrewarmTest(MotionCase):
    def test_prewarm_builds_the_retarget_once_in_generated_mode_only(self):
        self.performer(service_url=None).prewarm("generated")
        time.sleep(0.2)
        self.assertEqual(self.server.motion._retargets, {})
        performer = self.performer()
        self.settings.update(SERVICE)
        performer.prewarm("game")
        time.sleep(0.2)
        self.assertEqual(performer._retargets, {})
        performer.prewarm("generated")
        self.assertTrue(wait_for(lambda: performer._retargets))
        performer.start("waves her right hand happily", 3.0, 4, "trace-1")
        self.assertTrue(wait_for(lambda: self.traced))
        self.assertEqual(len(performer._retargets), 1)

    def test_only_the_current_packages_retarget_is_kept(self):
        # Each overlay change makes another key of the same character.
        packages = [fixture_package(self.state / "pkg", version) for version in ("1.0.0", "1.0.1")]
        current = [packages[0]]
        performer = self.performer(package=lambda: current[0])
        self.settings.update(SERVICE)
        performer.prewarm("generated")
        self.assertTrue(wait_for(lambda: performer._retargets))
        current[0] = packages[1]
        performer.prewarm("generated")
        self.assertTrue(wait_for(lambda: (packages[1].key, SERVICE_URL) in performer._retargets))
        self.assertEqual(list(performer._retargets), [(packages[1].key, SERVICE_URL)])

    def test_without_a_service_to_call_the_secret_store_is_not_opened(self):
        self.settings.update(SERVICE)

        class Locked:
            def get(self, name):
                raise OSError("keychain locked")
        self.settings.secrets = Locked()
        self.performer().prewarm("game")
        self.performer(service_url=None).prewarm("generated")
        self.assertEqual(self.request("POST", "/motions/try", {"prompt": "jump"}), (409, {"error": "no_service"}))

    def test_prewarm_starts_the_service_first(self):
        ensurer = FakeEnsurer(self.clock)
        performer = self.performer(ensurer=ensurer)
        performer.prewarm("generated")
        self.assertTrue(wait_for(lambda: performer._retargets))
        self.assertEqual(ensurer.calls, ["request", ("wait_ready", 200.0)])

    def test_prewarm_after_a_failed_ensure_builds_nothing(self):
        ensurer = FakeEnsurer(self.clock, ready=False)
        performer = self.performer(ensurer=ensurer)
        performer.prewarm("generated")
        self.assertTrue(wait_for(lambda: len(ensurer.calls) == 2))
        time.sleep(0.1)
        self.assertEqual(performer._retargets, {})


class WarmTest(MotionCase):
    def setUp(self):
        super().setUp()
        self.settings.update(SERVICE)

    def test_warm_starts_the_service_then_asks_it_at_most_once_a_minute(self):
        ensurer = FakeEnsurer(self.clock, delay=0)
        performer = self.performer(ensurer=ensurer)
        self.client.warms = ensurer.calls  # one log, to see the order
        performer.warm("generated")
        self.assertTrue(wait_for(lambda: len(ensurer.calls) == 3))
        self.assertEqual(ensurer.calls, ["request", ("wait_ready", 30.0), ("warm", SERVICE_URL, "service-secret", 5.0)])
        self.clock.t += 59
        performer.warm("generated")
        time.sleep(0.2)
        self.assertEqual(len(ensurer.calls), 3)
        self.clock.t += 2
        performer.warm("generated")
        self.assertTrue(wait_for(lambda: len(ensurer.calls) == 6))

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

    def test_a_failed_warm_is_logged_and_the_next_minute_tries_again(self):
        performer = self.performer(ensurer=FakeEnsurer(self.clock, ready=False, delay=0))
        with self.assertLogs("motion.performer", "INFO") as logs:
            performer.warm("generated")
            self.assertTrue(wait_for(lambda: logs.output))
        self.assertEqual(logs.output, ["INFO:motion.performer:motion warm failed: ensure_failed"])
        self.assertEqual(self.client.warms, [])
        performer.ensurer.ready = True
        self.clock.t += 61
        performer.warm("generated")
        self.assertTrue(wait_for(lambda: self.client.warms))


class SettingsRouteTest(MotionCase):
    def setUp(self):
        super().setUp()
        self.performer()

    @unittest.skipIf(sys.platform == "win32", "POSIX mode bits, uid or FIFO; on Windows the state directory's DACL protects these files")
    def test_put_never_echoes_the_token_rejects_a_service_url_and_persists(self):
        self.assertEqual(self.request("GET", "/motion/settings"),
                         (200, {"backend": "game", "token_set": False, "ambient": True}))
        status, saved = self.request("PUT", "/motion/settings", SERVICE)
        self.assertEqual(status, 200)
        self.assertNotIn("service-secret", json.dumps(saved))
        self.assertEqual(saved, {"backend": "generated", "token_set": True, "ambient": True})
        self.assertNotIn("service-secret", json.dumps(self.request("GET", "/motion/settings")))
        # the URL is agentd's --motion-url
        self.assertEqual(self.request("PUT", "/motion/settings", {**SERVICE, "service_url": SERVICE_URL}),
                         (400, {"error": "invalid_payload"}))
        self.assertEqual(self.request("PUT", "/motion/settings", {**SERVICE, "backend": "kimodo"})[0], 400)
        self.assertEqual(self.request("PUT", "/motion/settings", {"token": "x"})[0], 400)
        self.assertEqual(self.request("PUT", "/motion/settings", SERVICE, token=EVENTS)[0], 401)
        # an update without a token keeps the saved one
        self.assertEqual(self.request("PUT", "/motion/settings", {"backend": "generated"}),
                         (200, {"backend": "generated", "token_set": True, "ambient": True}))
        reloaded = MotionSettings(self.state, self.settings.secrets)
        self.assertEqual((reloaded.backend, reloaded.token()), ("generated", "service-secret"))
        self.assertNotIn("service-secret", (self.state / "motion-settings.json").read_text(encoding="utf-8"))
        status, saved = self.request("PUT", "/motion/settings", {"backend": "game", "token": ""})
        self.assertEqual((status, saved["token_set"]), (200, False))
        self.assertEqual(MotionSettings(self.state, MemorySecrets()).backend, "game")

    def test_an_unreadable_settings_file_starts_on_the_defaults_with_a_warning(self):
        (self.state / "motion-settings.json").mkdir()
        with self.assertLogs("motion.settings", "WARNING"):
            settings = MotionSettings(self.state, MemorySecrets())
        self.assertEqual(settings.public(), {"backend": "game", "token_set": False, "ambient": True})

    def test_a_bad_backend_in_the_file_keeps_its_token_reference(self):
        self.settings.update(SERVICE)
        ref = self.settings.token_ref
        path = self.state / "motion-settings.json"
        path.write_text(json.dumps({"backend": "kimodo", "token_ref": ref}), encoding="utf-8")
        reloaded = MotionSettings(self.state, self.settings.secrets)
        self.assertEqual((reloaded.backend, reloaded.token()), ("game", "service-secret"))
        reloaded.clear_token()
        self.assertIsNone(self.settings.secrets.get(ref))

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

    def test_a_backend_change_rerenders_the_mouth_prompt_once(self):
        self.server.mouth = test_server.FakeMouth([])
        self.request("PUT", "/motion/settings", SERVICE)
        self.request("PUT", "/motion/settings", SERVICE)
        self.assertEqual(self.server.mouth.refreshed, 1)
        self.request("PUT", "/motion/settings", {"backend": "game"})
        self.assertEqual(self.server.mouth.refreshed, 2)

    def mouth(self):
        from brain.provider import Mouth
        self.server.character = "aster"
        self.server.mouth = Mouth(character="aster")
        return lambda: bound_prompt(self.server)

    def test_the_mouth_lists_its_characters_game_gestures_under_either_driver(self):
        from brain.provider import Mouth
        phrases = motion_catalog.phrases(motion_catalog.load(PACKAGES / "aster"))
        self.server.character = "aster"
        self.server.mouth = Mouth(character="aster", motion_phrases=phrases)
        text = lambda: bound_prompt(self.server)  # noqa: E731
        self.request("PUT", "/motion/settings", SERVICE)
        self.assertIn(persona.MOTION_RULE + persona.MOTION_PHRASES.format("; ".join(phrases)), text())
        self.request("PUT", "/motion/settings", {"backend": "game"})
        self.assertIn(persona.GAME_MOTION_RULE.format(phrases[0], "; ".join(phrases)), text())
        self.assertNotIn(persona.MOTION_RULE, text())

    def test_the_real_mouth_prompt_follows_the_backend(self):
        text = self.mouth()
        self.assertNotIn("[motion:", text())
        self.request("PUT", "/motion/settings", SERVICE)
        self.assertIn("[motion:", text())
        self.request("PUT", "/motion/settings", {"backend": "game"})
        self.assertNotIn("[motion:", text())

    def test_a_bound_driver_outranks_the_global_backend(self):
        from character.binding import Bindings
        text = self.mouth()
        path = self.state / "character-bindings.json"
        path.write_text(json.dumps({"revision": 1, "characters": {"aster": {"motion": {"driver": "game"}}}}),
                        encoding="utf-8")
        self.server.bindings = Bindings(self.state, self.server.characters, lambda: self.settings.backend)
        self.request("PUT", "/motion/settings", SERVICE)
        self.assertNotIn("[motion:", text())
        time.sleep(0.2)
        self.assertEqual(self.server.motion._retargets, {})  # no prewarm for a character bound to game
        path.write_text(json.dumps({"revision": 2, "characters": {}}), encoding="utf-8")
        self.server.bindings = Bindings(self.state, self.server.characters, lambda: self.settings.backend)
        self.request("PUT", "/motion/settings", {"backend": "game"})
        self.request("PUT", "/motion/settings", SERVICE)
        self.assertIn(persona.MOTION_RULE, text())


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

    def test_game_mode_strips_the_marker_and_starts_nothing(self):
        _, text = self.say()
        self.assertEqual(text, "你好。")
        self.assertEqual(self.starts, [])
        self.assertEqual([prompt for prompt, *_ in self.gestures], ["waves her right hand happily", "bows deeply"])

    def test_a_generated_binding_starts_its_characters_motion_and_not_anothers(self):
        from character.binding import Bindings
        (self.state / "character-bindings.json").write_text(
            json.dumps({"revision": 1, "characters": {"aster": {"motion": {"driver": "generated"}}}}),
            encoding="utf-8")
        self.server.bindings = Bindings(self.state, self.server.characters, lambda: self.settings.backend)
        self.assertEqual(self.say()[1], "你好。")
        self.assertEqual([prompt for prompt, *_ in self.starts], ["waves her right hand happily", "bows deeply"])
        self.assertTrue(self.server.set_character("birch"))
        self.say()
        self.assertEqual(len(self.starts), 2)

    def test_a_generated_binding_plays_game_motions_while_motion_generation_is_off(self):
        from unittest.mock import patch
        from character.binding import Bindings
        from infra import plugins
        (self.state / "character-bindings.json").write_text(
            json.dumps({"revision": 1, "characters": {"aster": {"motion": {"driver": "generated"}}}}),
            encoding="utf-8")
        self.server.bindings = Bindings(self.state, self.server.characters, lambda: self.settings.backend)
        with patch.dict(plugins.resolved, motion_generation=False):
            self.say()
        self.assertEqual(self.starts, [])
        self.assertEqual([prompt for prompt, *_ in self.gestures], ["waves her right hand happily", "bows deeply"])

    def test_a_game_binding_outranks_a_generated_global(self):
        from character.binding import Bindings
        self.settings.update(SERVICE)
        (self.state / "character-bindings.json").write_text(
            json.dumps({"revision": 1, "characters": {"aster": {"motion": {"driver": "game"}}}}),
            encoding="utf-8")
        self.server.bindings = Bindings(self.state, self.server.characters, lambda: self.settings.backend)
        self.say()
        self.assertEqual(self.starts, [])

    def test_generated_mode_starts_each_motion_marker_in_order(self):
        self.settings.update(SERVICE)
        line_id, text = self.say()
        self.assertEqual(text, "你好。")
        self.assertEqual(self.gestures, [])
        first, second = self.starts
        self.assertEqual((first[0], first[1], first[2], first[4]), ("waves her right hand happily", 3.0, self.server.turn_generation, True))
        self.assertEqual((second[0], second[1], second[2], second[4]), ("bows deeply", 2.0, self.server.turn_generation, True))
        self.assertIsInstance(first[3], str)
        self.assertIsInstance(second[3], str)

    def test_the_users_turn_and_her_own_warm_the_service_before_the_model_writes(self):
        self.settings.update(SERVICE)
        self.say()
        self.assertEqual(self.warms, [("generated", 0)])
        self.server.mouth = test_server.FakeMouth(self.REPLY)
        self.server.start_line("opening-1", "轻声问候", source="proactive")
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.assertEqual(self.warms, [("generated", 0), ("generated", 0)])

    def test_no_warm_while_motion_generation_is_off(self):
        from unittest.mock import patch
        from infra import plugins
        self.settings.update(SERVICE)
        with patch.dict(plugins.resolved, motion_generation=False):
            self.say()
        self.assertEqual(self.warms, [])

    def test_a_turn_not_remembered_tells_the_performer(self):
        self.settings.update(SERVICE)
        self.server.mouth = test_server.FakeMouth(self.REPLY)
        status, _ = self.server.say("你好", source="text", remember=False)
        self.assertEqual(status, 202)
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        [(*_, remember)] = self.starts
        self.assertFalse(remember)


class GameGestureTurnTest(MotionCase):
    """Under the game driver a reply's [motion:] marker that is one of her gesture phrases plays that game gesture."""

    def setUp(self):
        super().setUp()
        self.server.character = "aster"
        self.performer(package=lambda: fixture_package(PACKAGES / "aster"))

    def say(self, reply):
        self.server.mouth = test_server.FakeMouth(reply)
        status, _ = self.request("POST", "/say", {"text": "你好", "source": "text"})
        self.assertEqual(status, 202)
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        return [e for e in self.server.registry.intents if e.get("event") == "clause_intent"]

    def test_a_listed_phrase_plays_its_gesture_once_beside_the_clause_intent(self):
        intents = self.say(["[intent:greet][motion:Bows ", "slightly.|2]你好", "。[motion:nods her head|1]"])
        first, second = self.behaviors()
        for behavior in (first, second):
            self.assertEqual(c1.check_message(behavior), [])
        self.assertEqual((first["type"], first["action"]["id"], first["turn_generation"]),
                         ("perform", "bow_a", self.server.turn_generation))
        self.assertEqual((second["type"], second["action"]["id"], second["turn_generation"]),
                         ("perform", "nod_a", self.server.turn_generation))
        self.assertEqual([intent["intent"] for intent in intents], ["greet"])
        self.assertEqual([kind for kind, *_ in self.traced], ["motion.matched", "motion.matched"])
        self.assertEqual(self.client.calls, [])

    def test_an_unlisted_motion_is_dropped(self):
        intents = self.say(["[intent:greet][motion:waves her right hand happily|3]你好。"])
        self.assertEqual(self.behaviors(), [])
        self.assertEqual([intent["intent"] for intent in intents], ["greet"])
        self.assertEqual((self.traced, self.client.calls), ([], []))


class QualityAndConstraintTest(MotionCase):
    """Keyframes, target-rig pelvis/floor quality gates and retry once."""

    def _setup_capable(self, qualities):
        class CapableClient(FakeClient):
            def __init__(self, clock):
                super().__init__(clock, delay=0.2)
                self.kwargs = []

            def capabilities(self, url):
                return {"keyframes": True, "max_seconds": 10.0, "fps": 30}

            def generate(self, url, token, prompt, seconds, seed=None, constraints=None, timeout=None):
                self.kwargs.append({"seed": seed, "constraints": constraints})
                return super().generate(url, token, prompt, seconds, timeout=timeout)

        class CapableRetarget(FakeRetarget):
            stand_t = []

            def stand_keyframe(self, t_sec):
                self.stand_t.append(t_sec)
                return {"t": t_sec, "joints": [[0.0, 0.9, 0.0]] * 30, "rotations": [[[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]]] * 30}

            def clip(self, npz_bytes, motion_id, kind="perform", geometry=None, *, model):
                self.quality = dict(FakeRetarget.quality, **qualities.pop(0))
                return super().clip(npz_bytes, motion_id, kind=kind, geometry=geometry, model=model)

        self.client = CapableClient(self.clock)
        self.server.motion = Performer(self.settings, self.server.registry.publish_event,
                                       lambda: fixture_package(self.state / "pkg"), self.state / "cache",
                                       offer=self.server.spatial.offer, trace=self.trace,
                                       client=self.client, retarget=CapableRetarget, clock=self.clock,
                                       service_url=SERVICE_URL)
        return self.server.motion

    def test_keyframes_sent_and_retry_recovers_collapsed_pelvis(self):
        performer = self._setup_capable([
            {"pelvis_min_m": 0.2},
            {"pelvis_min_m": 0.85, "target_toe_min_cm": 0.5},
        ])
        performer.start("waves her right hand", 2.0, 4, "trace-1")
        self.assertTrue(wait_for(lambda: self.traced))
        self.assertEqual(self.traced[0][:2], ("motion.published", "trace-1"))
        self.assertTrue(self.traced[0][2]["retried"])
        self.assertEqual(len(self.client.kwargs), 2)
        self.assertIsNone(self.client.kwargs[0]["seed"])
        self.assertIsNotNone(self.client.kwargs[1]["seed"])
        self.assertEqual([kf["t"] for kf in self.client.kwargs[0]["constraints"]["keyframes"]], [0.0, 2.0])

    def test_a_try_asks_for_the_standing_keyframes_as_a_chat_motion_does(self):
        performer = self._setup_capable([{}])
        performer.try_motion("waves her right hand", 2.0)
        [kwargs] = self.client.kwargs
        self.assertEqual([kf["t"] for kf in (kwargs["constraints"] or {}).get("keyframes", [])], [0.0, 2.0])

    def test_low_pose_prompt_allows_low_pelvis_and_target_toe_gate_triggers(self):
        performer = self._setup_capable([{"pelvis_min_m": 0.3, "target_toe_min_cm": 0.0}])
        performer.start("squats down slowly", 2.0, 4, "trace-squat")
        self.assertTrue(wait_for(lambda: self.traced))
        self.assertEqual(self.traced[0][:2], ("motion.published", "trace-squat"))
        self.traced.clear()
        performer = self._setup_capable([{"target_toe_min_cm": -5.0}, {"target_toe_min_cm": -5.0}])
        performer.start("waves", 2.0, 4, "trace-floor")
        self.assertTrue(wait_for(lambda: self.traced))
        self.assertEqual(self.traced[0][2]["reason"], "quality")
        self.assertEqual(self.traced[0][2]["checks"], ["floor"])


if __name__ == "__main__":
    unittest.main()
