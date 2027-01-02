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
from unittest.mock import MagicMock, Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import c1_files  # noqa: E402
from infra.secrets import MemorySecrets
from daemon.agentd_server import AgentdServer  # noqa: E402
from daemon.start_motion import HandedOff  # noqa: E402
from motion import stage  # noqa: E402
from motion.performer import TRY_BUDGET, Performer, ServiceError  # noqa: E402
from motion.provider import HttpMotionProvider  # noqa: E402
from motion.settings import MotionSettings  # noqa: E402
import support  # noqa: E402
from support import wait_for  # noqa: E402
from test_spatial import BODY  # noqa: E402
from voice.providers.breeze_cpp_proc import Device  # noqa: E402

UI, EVENTS = support.UI, "events-token"
SERVICE_URL = "http://127.0.0.1:48830"
SERVICE = {"token": "service-secret"}


def fixture_package(root, version="1.0.0", nodes=("Hips", "Spine")):
    """A stand-in for the library Package of the directory root: what the performer reads of one."""
    root = Path(root)
    rig = json.dumps({"rig": {}, "nodes": [{"path": path} for path in nodes]}).encode()  # its actor archive too
    return SimpleNamespace(root=root, id=root.name, version=version, key=(root.name, version, root.name, None), build_key=(root.name, version, root.name),
                           native_entry={"actor_archive": {}}, resolve=lambda ref: SimpleNamespace(read_bytes=lambda: rig))


class Clock:
    def __init__(self):
        self.t = 100.0

    def __call__(self):
        return self.t


class FakeClient:
    def __init__(self, clock, error=None, gate=None):
        self.clock, self.error, self.gate, self.calls = clock, error, gate, []

    def capabilities(self, url):
        return {}

    def answered(self, url):
        return True

    def parameters(self, url):
        return {"steps": {"min": 1, "max": 10, "default": 8}}

    def generate(self, url, token, parts, seed=None, constraints=None, timeout=None, **parameters):
        self.calls.append((url, token, parts))
        if self.gate is not None:
            self.gate.wait(5)
        if self.error is not None:
            raise self.error
        self.clock.t += 0.4
        return b"NPZ " + parts[0][0].encode()

    def health(self, url, token):
        return {"model": "ARDY-test"}

    def skeleton(self, url, token):
        return {"joints": ["Hips", "Spine"]}


class FakeRetarget:
    quality = {"removed_travel_m": 0.02, "toe_min_cm": 1.3, "target_toe_min_cm": 1.3, "hips_excursion_m": 0.05,
               "pelvis_min_m": 0.9, "pelvis_end": 1.0,
               "skin_offset_ratio": 0.4, "skin_step_deg": 12.0, "skin_node": "Bip001 Ponytail1"}

    def __init__(self, package, cache_dir):
        self.rig_package = f"{package.id}@{package.version}"

    def skeleton(self, doc):
        pass

    def clip(self, npz_bytes, motion_id, kind="perform", *, model):
        keys = b"EFKEY001" + npz_bytes
        tracks = {"schema": "endfield-generated-tracks/v1", "id": motion_id, "kind": kind, "rate_hz": 30}
        if kind == "perform":
            tracks = None
        return ({"schema": "metal-actor-clip-v1", "name": motion_id, "length": 3.0, "frame_rate": 30, "loop": False,
                 "curves": [], "curve_provenance": {"model": model, "quality": dict(self.quality)},
                 "keys": {"file": f"{motion_id}.keys"}}, keys, tracks)


class StageTest(unittest.TestCase):
    def test_a_walk_can_be_shortened_but_never_turned_away_from_a_named_direction(self):
        room = {"x": 0, "depth": 0, "near": -0.3, "far": 3, "width": 1.4, "z0": 5}
        for prompt, end in (("向左走", [2, 0]), ("左に歩く", [2, 0]), ("walk forward", [0, 2])):
            with self.subTest(prompt=prompt):
                self.assertIsNone(stage.way_for(room, [[0, 0], end], prompt))
        x, z = stage.way_for(room, [[0, 0], [1, 0]], "向左走")[-1]
        self.assertTrue(0 < x < 1 and z == 0)
        self.assertIsNotNone(stage.way_for(room, [[0, 0], [2, 0]], "walk"))

    def test_a_flat_stage_keeps_motions_and_moves_on_the_front_line(self):
        from motion.performer import move_spec
        flat = {"x": 0, "depth": 0, "near": 0, "far": 0, "width": 3.0, "z0": 5, "least": 0.2}
        self.assertIsNone(stage.way_for(flat, [[0, 0], [0, 1]], "walk forward"))
        x, z = stage.way_for(flat, [[0, 0], [1, 0]], "向左走")[-1]
        self.assertTrue(0 < x <= 1 and z == 0)
        turned = stage.way_for(flat, [[0, 0], [0, 1]], "walk")
        self.assertIsNotNone(turned)
        self.assertTrue(all(abs(point[1]) < 1e-6 for point in turned))
        for where in ("closer", "farther", "back"):
            self.assertIsNone(move_spec(where, flat, 1, "t", {}, True))
        walk = move_spec("left", flat, 1, "t", {}, True)
        self.assertIsNotNone(walk)
        self.assertEqual(walk["type"], "short_walk")


class MotionCase(unittest.TestCase):
    def setUp(self):
        support.enable_plugins(self, "motion_generation")
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.state = Path(tmp.name)
        self.server = AgentdServer(("127.0.0.1", 0), support.HOOK, UI, events_token=EVENTS)
        support.give_bindings(self.server, self.state)
        self.server.character_agent = support.KernelLines(self.server)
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

    def performer(self, package=None, **client):
        self.client = FakeClient(self.clock, **client)
        self.server.spatial.body_report(BODY)
        self.server.motion = Performer(self.settings, self.server.registry.publish_event,
                                       package or (lambda: fixture_package(self.state / "pkg")), self.state / "cache",
                                       offer=self.server.spatial.offer, trace=self.trace, client=self.client, retarget=FakeRetarget, clock=self.clock,
                                       service_url=SERVICE_URL, generation=lambda: self.server.turn_generation)
        self.server.motion.show(True)
        return self.server.motion

    def trace(self, kind, trace_id, **fields):
        self.traced.append((kind, trace_id, fields["attrs"]))
        self.texts.append(fields.get("texts"))

    def behaviors(self):
        return [e for e in self.server.registry.intents if e.get("event") == "behavior"]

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
        self.server.spatial.body_report(dict(BODY, rev=2, holder="pose", blocks=["user_plays"]))
        offer = performer.offer
        performer.offer = lambda spec: offered.append(spec) or offer(spec)
        performer.start([("waves her right hand happily", 3.0)], 4, "trace-1", True, True)
        self.assertTrue(wait_for(lambda: self.traced))
        self.assertEqual(self.traced[0][:2], ("motion.published", "trace-1"))
        self.assertEqual(self.client.calls, [(SERVICE_URL, "service-secret", [("A person waves her right hand happily.", 3.0)])])
        self.assertEqual(self.behaviors(), [])
        self.server.spatial.body_report(dict(BODY, rev=3))
        self.server.spatial.poll()
        [behavior] = [b for b in self.behaviors() if "motion" in b]
        self.assertEqual(c1_files.check_message(behavior), [])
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
        self.assertEqual(self.texts[0], {"prompt": "waves her right hand happily"})
        self.assertTrue(offered[0]["asked"])
        self.assertNotIn("asked", behavior)
        performer.start([("waves her right hand happily", 3.0)], 4, "trace-2", True, True)  # the library's
        performer.start([("waves her right hand happily", 3.0)], 4, "trace-3")
        self.assertEqual([spec.get("asked") for spec in offered], [True, True, None])
        for spec in offered:  # each was told published, and may still be refused once what it waited for is over
            spec["receipt"]("rejected", "stage")
        self.assertEqual([(kind, trace_id, attrs["reason"]) for kind, trace_id, attrs in self.traced[-3:]],
                         [("motion.fallback", trace_id, "stage") for trace_id in ("trace-1", "trace-2", "trace-3")])

    def test_a_warm_up_she_hides_from_reads_no_body(self):
        performer, read = self.performer(), []
        performer._retarget = lambda package, cache_dir: read.append(package) or FakeRetarget(package, cache_dir)
        with performer._fit_lock:
            performer.prewarm("generated")
            performer.show(False)
        self.assertTrue(wait_for(lambda: not any(t.name == "motion-prewarm" for t in threading.enumerate())))
        self.assertEqual(read, [])

    def handed_off(self):
        """(a performer whose service shares a small graphics card with her voice, the set that is not empty while she
        speaks)."""
        performer, speaking = self.performer(), {"a line"}
        server = SimpleNamespace(voice=SimpleNamespace(processes=MagicMock()), voice_kind="breeze_cpp",
                                 motion_holds=0, speaking=lambda: bool(speaking))
        performer.client = HandedOff(self.client, server, lambda: [Device("GPU", "Vulkan0", "RTX 3070", 8.0)])
        self.enterContext(patch("motion.performer.OWED_POLL", 0.01, create=True))
        return performer, speaking

    def test_a_motion_refused_while_she_speaks_is_made_afterwards_and_used_the_next_time(self):
        performer, speaking = self.handed_off()
        for _ in range(2):
            performer.start([("慢慢转一圈", 3.0)], 4, "turn-1")
            self.assertTrue(wait_for(lambda: self.traced))
            self.assertEqual([(kind, attrs["reason"]) for kind, _, attrs in self.traced], [("motion.fallback", "busy")])
            self.traced.clear()
        time.sleep(0.1)
        self.assertEqual((self.client.calls, performer.library()), ([], []))
        speaking.clear()
        self.assertTrue(wait_for(performer.library))
        self.assertTrue(wait_for(lambda: not performer.generating()))
        speaking.add("the next line")
        performer.start([("慢慢转一圈", 3.0)], 4, "turn-2")
        self.assertEqual([(kind, attrs.get("cached")) for kind, _, attrs in self.traced], [("motion.published", True)])
        self.assertEqual((len(self.client.calls), len(performer.library())), (1, 1))

    def test_a_motion_refused_while_she_speaks_is_not_made_after_a_stop_or_when_the_turn_is_not_remembered(self):
        performer, speaking = self.handed_off()
        performer.start([("慢慢转一圈", 3.0)], 4, "turn-1", remember=False)
        self.assertTrue(wait_for(lambda: len(self.traced) == 1))
        for cut in ("stop", "switch", "hide"):
            count = len(self.traced)
            performer.start([("bows deeply", 3.0)], self.server.turn_generation, "turn-2")
            self.assertTrue(wait_for(lambda: len(self.traced) > count))
            if cut == "hide":
                performer.show(False)
                performer.show(True)
            else:
                self.server._cut(cut)
        speaking.clear()
        time.sleep(0.2)
        self.assertEqual((self.client.calls, performer.library()), ([], []))

    def slow(self):
        """A performer whose service needs longer than a line leaves it."""
        performer, generate = self.performer(), self.client.generate

        def late(*args, timeout, **options):
            made = generate(*args, timeout=timeout, **options)
            if timeout < TRY_BUDGET:
                raise ServiceError("timeout")
            return made
        self.client.generate = late
        self.enterContext(patch("motion.performer.OWED_POLL", 0.01))
        return performer

    def test_a_motion_that_came_too_late_is_made_once_afterwards_and_offered_to_her_for_the_next_time(self):
        performer, texts = self.slow(), [("spins around once", 3.0)]
        with patch("motion.performer.OWED_POLL", 0.2):
            for _ in range(2):
                performer.start(texts, 4, "turn-1")
                self.assertTrue(wait_for(lambda: self.traced))
                self.assertEqual([(kind, attrs["reason"]) for kind, _, attrs in self.traced], [("motion.fallback", "timeout")])
                self.assertEqual(performer.recent_prompts(), [])  # the user did not see it: she may do it now
                self.traced.clear()
            self.assertTrue(wait_for(performer.library))
        self.assertTrue(wait_for(lambda: not performer.generating()))
        self.assertEqual((len(self.client.calls), performer.library_prompts()), (3, ["spins around once"]))
        performer.start(texts, 4, "turn-2")
        self.assertEqual([(kind, attrs.get("cached")) for kind, _, attrs in self.traced], [("motion.published", True)])
        self.assertEqual(performer.recent_prompts(), ["spins around once"])

    def test_a_motion_that_came_too_late_is_not_made_once_she_hides_or_the_feature_goes_off(self):
        performer = self.slow()
        for end, again in ((lambda: performer.show(False), lambda: performer.show(True)),
                           (lambda: performer.serve(None), lambda: performer.serve(SERVICE_URL)),
                           (lambda: setattr(self.settings, "backend", "game"), lambda: None)):  # motion_realtime off
            self.traced.clear(), self.client.calls.clear()
            with patch("motion.performer.OWED_POLL", 0.1):
                performer.start([("spins around once", 3.0)], 4, "turn-1")
                self.assertTrue(wait_for(lambda: self.traced))
                self.assertEqual(len(performer._owed), 1)
                end(), again()
                time.sleep(0.3)
            self.assertEqual((len(self.client.calls), performer.library()), (1, []))

    def test_a_motion_she_does_is_recorded_as_done_when_the_library_cannot_be_trimmed(self):
        performer = self.performer()
        performer.tried.trim = Mock(side_effect=OSError("disk full"))
        performer.start([("waves her right hand happily", 3.0)], 4, "trace-1", True, True)
        self.assertTrue(wait_for(lambda: self.traced))
        performer.tried.trim.assert_called_once()
        self.assertEqual(([kind for kind, _, _ in self.traced], len(self.behaviors())), (["motion.published"], 1))

    def test_a_failure_and_a_replaced_motion_not_remembered_carry_no_prompt(self):
        gate = threading.Event()
        performer = self.performer(gate=gate, error=ServiceError("http_500"))
        for i in range(3):
            performer.start([(f"motion number {i}", 2.0)], 4, f"trace-{i}", False)
        gate.set()
        self.assertTrue(wait_for(lambda: len(self.traced) == 3))
        self.assertEqual(self.texts, [{}, {}, {}])

    def test_switched_off_while_a_motion_generates_she_does_neither_it_nor_the_one_waiting(self):
        gate = threading.Event()
        performer = self.performer(gate=gate)
        for remember in (True, False):
            with self.subTest(remember=remember):
                gate.clear(), self.traced.clear(), self.client.calls.clear()
                performer.start([("waves her right hand happily", 3.0)], 4, "trace-1", remember)
                self.assertTrue(wait_for(lambda: self.client.calls))
                performer.start([("bows deeply", 3.0)], 4, "trace-2", remember)
                performer.serve(None)
                performer.serve(SERVICE_URL)  # on again: what was asked before stays dropped
                gate.set()
                self.assertTrue(wait_for(lambda: self.traced and not performer.generating()))
                self.assertEqual(([kind for kind, *_ in self.traced], len(self.client.calls), self.behaviors()),
                                 (["motion.fallback"], 1, []))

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

    def test_a_motion_whose_secondary_bones_fly_off_is_tried_again_then_falls_back(self):
        performer = self.performer()
        performer._retarget = type("Retarget", (FakeRetarget,), {"quality": {
            **FakeRetarget.quality, "skin_offset_ratio": 3.5, "skin_node": "Bip001 Hair2"}})
        performer.start([("waves her right hand happily", 3.0)], 4, "trace-1")
        self.assertTrue(wait_for(lambda: self.traced))
        [(kind, trace_id, attrs)] = self.traced
        self.assertEqual((kind, trace_id, attrs["reason"], attrs["checks"]), ("motion.fallback", "trace-1", "quality", ["skin"]))
        self.assertEqual(len(self.client.calls), 3)
        self.assertEqual(self.behaviors(), [])
        self.assertEqual(performer.recent_prompts(), ["waves her right hand happily"])  # she is to pick another one next

    def test_an_act_that_ends_low_is_played_as_it_is_when_standing_up_after_it_does_not_come_out(self):
        performer = self.performer()
        performer._retarget = type("Retarget", (FakeRetarget,), {"quality": {**FakeRetarget.quality, "pelvis_end": 0.5}})
        performer.start([("kneels down", 3.0)], 4, "trace-1")
        self.assertTrue(wait_for(lambda: self.traced))
        self.assertEqual([kind for kind, *_ in self.traced], ["motion.published"])


class SettingsRouteTest(MotionCase):
    def setUp(self):
        super().setUp()
        self.performer()

    def test_put_never_echoes_the_token_and_persists(self):
        rest = {"token_elsewhere": False, "ranges": {"steps": {"min": 1, "max": 10, "default": 8}}}
        self.assertEqual(self.request("GET", "/motion/settings"), (200, {"token_set": False, **rest}))
        self.assertEqual(self.request("PUT", "/motion/settings", SERVICE), (200, {"token_set": True, **rest}))
        self.assertEqual(self.request("GET", "/motion/settings"), (200, {"token_set": True, **rest}))
        self.assertEqual(MotionSettings(self.state, self.settings.secrets).token(), "service-secret")
        self.assertNotIn("service-secret", (self.state / "motion-settings.json").read_text(encoding="utf-8"))
        self.assertEqual(self.request("PUT", "/motion/settings", {})[0], 400)
        self.assertEqual(self.request("PUT", "/motion/settings", {"token": ""}), (200, {"token_set": False, **rest}))

    def test_opening_the_settings_reads_the_ranges_of_a_service_that_came_up_later(self):
        client = HttpMotionProvider()
        self.server.motion.client = client
        health = {"ok": True, "format": "endfield-soma30-npz/v1", "parameters": {"steps": {"min": 1, "max": 10, "default": 8}}}
        with patch.object(HttpMotionProvider, "_call", side_effect=ServiceError("unreachable")):
            self.assertEqual(self.request("GET", "/motion/settings")[1]["ranges"], {})
        with patch.object(HttpMotionProvider, "_call", return_value=json.dumps(health).encode()):
            self.assertEqual(self.request("GET", "/motion/settings")[1]["ranges"], health["parameters"])

    def test_a_save_never_waits_for_the_service_and_one_without_numbers_is_asked_once(self):
        self.server.motion.client = HttpMotionProvider()
        plain = json.dumps({"ok": True, "format": "endfield-soma30-npz/v1"}).encode()
        self.settings.backend = "game"
        with patch.object(HttpMotionProvider, "_call", return_value=plain) as called:
            self.assertEqual(self.request("PUT", "/motion/settings", SERVICE)[0], 200)
            self.assertEqual(called.call_count, 0)
            for _ in range(2):
                self.assertEqual(self.request("GET", "/motion/settings")[1]["ranges"], {})
            self.assertEqual(called.call_count, 1)
