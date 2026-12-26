"""Host-requested generated motion: the Kimodo request per kind, POST /motions/generate, its slot and event: motion."""
import json
from pathlib import Path
import sys
import threading

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import c1_files  # noqa: E402
import test_motion_performer as base  # noqa: E402
from support import wait_for  # noqa: E402

S = 0.9247  # birch's SomaToRig scale


def to_soma(value):
    """The contract's mapping with C = I: p_K = (−x, y, z)/s, yaw_K = −yaw (degrees)."""
    if isinstance(value, (int, float)):
        return -value
    x, y, z = value
    return [-x / S, y / S, z / S]


def request():
    return {"request_id": "mr-0123456789abcdef", "behavior_id": "b-walk-1", "kind": "walk", "seconds": 3.0,
            "geometry": {"to": [-1.2, 0.0], "end_yaw": 0}}


class GeometryClient(base.FakeClient):
    def generate(self, url, token, parts, seed=None, constraints=None, timeout=None, **parameters):
        self.constraints = constraints
        return super().generate(url, token, parts, timeout=timeout, **parameters)


class GeometryRetarget(base.FakeRetarget):
    to_soma = staticmethod(to_soma)

    def heading(self, npz_bytes):
        return [0.0] * 121


class GenerateRouteTest(base.MotionCase):
    def setUp(self):
        super().setUp()
        self.settings.update(base.SERVICE)

    def performer(self):
        self.client = GeometryClient(self.clock)
        self.server.motion = base.Performer(self.settings, self.server.registry.publish_event,
                                            lambda: base.fixture_package(self.state / "pkg"), self.state / "cache",
                                            offer=self.server.spatial.offer, trace=self.trace,
                                            client=self.client, retarget=GeometryRetarget, clock=self.clock,
                                            service_url=base.SERVICE_URL)
        self.server.motion.show(True)

    def test_a_request_publishes_one_motion_whose_files_match(self):
        self.performer()
        self.assertEqual(self.request("POST", "/motions/generate", request()),
                         (202, {"request_id": "mr-0123456789abcdef"}))
        self.assertTrue(wait_for(lambda: self.traced))
        self.assertEqual(self.traced[0][0], "motion.published")
        [event] = [e for e in self.server.registry.intents if e.get("event") == "motion"]
        self.assertEqual(c1_files.check_message(event), [])
        self.assertEqual((event["request_id"], event["behavior_id"], event["ok"]),
                         ("mr-0123456789abcdef", "b-walk-1", True))
        motion = event["motion"]
        self.assertEqual(motion, {"id": motion["id"], "package": "pkg@1.0.0", "length_s": 3.0})
        self.assertAlmostEqual(max(self.client.constraints["root"], key=lambda k: k["t"])["x"], 1.2 / S, places=6)
        for name in ("meta", "keys"):
            self.assertEqual(self.fetch(f"/motions/{motion['id']}/{name}")[0], 200, name)
        self.assertEqual(json.loads(self.fetch(f"/motions/{motion['id']}/tracks")[2])["kind"], "walk")
        self.assertEqual(self.behaviors(), [])

    def test_switching_off_drops_running_and_waiting_walks_but_answers_the_host(self):
        self.performer()
        motion = self.server.motion
        gate = self.client.gate = threading.Event()
        self.addCleanup(gate.set)
        first = request()
        queued = {**first, "request_id": "mr-1111111111111111", "behavior_id": "queued"}
        fresh = {**first, "request_id": "mr-2222222222222222", "behavior_id": "fresh"}
        motion.request(first)
        self.assertTrue(wait_for(lambda: self.client.calls))
        motion.request(queued)
        motion.serve(None)
        motion.serve(base.SERVICE_URL)
        motion.request(fresh)
        gate.set()
        events = lambda: [e for e in self.server.registry.intents if e.get("event") == "motion"]  # noqa: E731
        self.assertTrue(wait_for(lambda: len(events()) == 3))
        self.assertCountEqual([(e["request_id"], e["ok"]) for e in events()],
                              [(first["request_id"], False), (queued["request_id"], False), (fresh["request_id"], True)])
