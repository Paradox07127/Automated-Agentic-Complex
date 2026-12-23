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
from motion.performer import Performer, ServiceError  # noqa: E402
from motion.settings import MotionSettings  # noqa: E402
import support  # noqa: E402
from support import wait_for  # noqa: E402
import test_server  # noqa: E402

UI, EVENTS = support.UI, "events-token"
SERVICE_URL = "http://127.0.0.1:48830"  # --motion-url
SERVICE = {"backend": "generated", "token": "service-secret"}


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
        self.clock, self.delay, self.error, self.gate, self.calls = clock, delay, error, gate, []

    def capabilities(self, url):
        return {}

    def parameters(self, url):
        return {"steps": {"min": 1, "max": 10, "default": 8}}

    def generate(self, url, token, parts, seed=None, constraints=None, timeout=None, **parameters):
        self.calls.append((url, token, parts))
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


class FakeRetarget:
    quality = {"removed_travel_m": 0.02, "toe_min_cm": 1.3, "target_toe_min_cm": 1.3, "hips_excursion_m": 0.05,
               "pelvis_min_m": 0.9, "pelvis_end": 1.0,
               "skin_offset_ratio": 0.4, "skin_step_deg": 12.0, "skin_node": "Bip001 Ponytail1"}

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
            tracks = None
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

    def performer(self, package=None, **client):
        self.client = FakeClient(self.clock, **client)
        self.server.motion = Performer(self.settings, self.server.registry.publish_event,
                                       package or (lambda: fixture_package(self.state / "pkg")), self.state / "cache",
                                       offer=self.server.spatial.offer, trace=self.trace, client=self.client, retarget=FakeRetarget, clock=self.clock,
                                       service_url=SERVICE_URL, generation=lambda: self.server.turn_generation)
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

    def test_a_motion_whose_secondary_bones_fly_off_is_tried_again_then_falls_back(self):
        traced = self.quality_case(skin_offset_ratio=3.5, skin_node="Bip001 Hair2")
        self.assertEqual(traced, [("motion.fallback", "trace-1", {
            "reason": "quality", "checks": ["skin"], "toe_min_cm": 1.3, "target_toe_min_cm": 1.3, "pelvis_end": 1.0,
            "skin_offset_ratio": 3.5, "skin_step_deg": 12.0, "skin_node": "Bip001 Hair2", "total_ms": 1200})])
        self.assertEqual(len(self.client.calls), 3)
        self.assertEqual(self.behaviors(), [])
        self.assertEqual(len(self.server.motion.store._motions), 0)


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


if __name__ == "__main__":
    unittest.main()
