"""Host-requested generated motion: the Kimodo request per kind, POST /motions/generate, its slot and event: motion."""
import json
from pathlib import Path
import sys
import threading
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import c1  # noqa: E402
from motion import performer as motion_performer  # noqa: E402
import test_motion_performer as base  # noqa: E402
from support import wait_for  # noqa: E402

S = 0.9247  # birch's SomaToRig scale


def to_soma(value):
    """The contract's mapping with C = I: p_K = (−x, y, z)/s, yaw_K = −yaw (degrees)."""
    if isinstance(value, (int, float)):
        return -value
    x, y, z = value
    return [-x / S, y / S, z / S]


def request(kind="walk", geometry=None, behavior_id="b-walk-1", request_id="mr-0123456789abcdef", seconds=3.0):
    return {"request_id": request_id, "behavior_id": behavior_id, "kind": kind, "seconds": seconds,
            "geometry": {"to": [-1.2, 0.0], "end_yaw": 0} if geometry is None else geometry}


from motion.performer import request_trace  # noqa: E402
from traces.trace_format import UUID  # noqa: E402


class GeometryClient(base.FakeClient):
    def generate(self, url, token, prompt, seconds, seed=None, constraints=None, timeout=None):
        self.constraints = constraints
        return super().generate(url, token, prompt, seconds, timeout=timeout)


class GeometryRetarget(base.FakeRetarget):
    to_soma = staticmethod(to_soma)
    headings = ([0.0] * 121,)  # heading() answers these in turn, the last one again and again

    def __init__(self, package, cache_dir):
        super().__init__(package, cache_dir)
        self.headed = []

    def heading(self, npz_bytes):
        self.headed.append(npz_bytes)
        return self.headings[min(len(self.headed), len(self.headings)) - 1]


def by_time(keys):
    return sorted(keys, key=lambda k: k["t"])


def heading(seconds, *points, fps=30):
    """A per-frame heading in degrees through (t, degrees) points, straight between them."""
    out = []
    for i in range(round(seconds * fps) + 1):
        t = i / fps
        (t0, d0), (t1, d1) = next((a, b) for a, b in zip(points, points[1:]) if t <= b[0] + 1e-9)
        out.append(d0 + (d1 - d0) * (t - t0) / (t1 - t0))
    return out


WALK_3M = ("walk", {"to": [3.0, 0.0], "end_yaw": 0}, 4.0)  # to her right: mid yaw -90°
LONG_WAY = heading(4.0, (0, 0), (2.0, -92), (2.8, -170), (4.0, -317))  # turns back the long way round


class RequestsTest(unittest.TestCase):
    def build(self, kind, geometry, seconds=3.0):
        return motion_performer.build(kind, seconds, geometry, to_soma)

    def test_a_short_walk_to_her_right_hand_mirrors(self):
        prompt, constraints = self.build("walk", {"to": [1.0, 0.0], "end_yaw": 0})
        self.assertIn("side-steps to the right", prompt)
        self.assertAlmostEqual(by_time(constraints["root"])[-1]["x"], -1.0 / S, places=6)

    def test_heading_problems_pass_a_walk_or_turn_facing_its_plan_and_catch_one_that_turns_the_long_way(self):
        sidestep = ("walk", {"to": [-1.2, 0.0], "end_yaw": 0}, 3.0)
        turn_30 = ("turn", {"yaw": 30}, 2.0)  # her right: -30°
        cases = (("3 m walk", WALK_3M, heading(4.0, (0, 0), (1.0, -60), (2.0, -92), (2.8, -170), (4.0, -10)), True),
                 ("3 m walk ending at -317°", WALK_3M, LONG_WAY, False),
                 ("3 m walk ending at -137°", WALK_3M, heading(4.0, (0, 0), (2.0, -92), (2.8, -170), (4.0, -137)), False),
                 ("3 m walk facing front at T/2", WALK_3M, heading(4.0, (0, 0), (2.0, -20), (4.0, 0)), False),
                 ("3 m walk off at the quarter keys", WALK_3M,
                  heading(4.0, (0, 0), (1.0, -5), (2.0, -92), (3.0, -175), (4.0, 0)), True),
                 ("3 m walk peaking at -210°", WALK_3M, heading(4.0, (0, 0), (2.0, -92), (2.8, -210), (4.0, -10)), False),
                 ("1.2 m side-step peaking at 37°", sidestep, heading(3.0, (0, 0), (1.5, 37), (3.0, 3)), True),
                 ("turn 30", turn_30, heading(2.0, (0, 0), (1.6, -29.5), (2.0, -29)), True),
                 ("turn 30 ending 20° short", turn_30, heading(2.0, (0, 0), (2.0, -10)), False),
                 ("turn 30 swinging to -80°", turn_30, heading(2.0, (0, 0), (1.0, -80), (2.0, -30)), False),
                 ("sit_loop", ("sit_loop", {"seat": [0.0, 0.5, -0.2]}, 3.0), heading(3.0, (0, 0), (3.0, -300)), True))
        for name, (kind, geometry, seconds), turned, passes in cases:
            with self.subTest(name):
                _, constraints = self.build(kind, geometry, seconds)
                problems = motion_performer.heading_problems(kind, seconds, constraints, turned)
                self.assertEqual(problems == [], passes, problems)
                self.assertTrue(all(isinstance(p, str) for p in problems))

    def test_sit_loop_and_exit_are_asked_with_the_seat_as_origin_and_exit_ends_at_the_actor_root(self):
        """Kimodo moves frame 0's root to x=z=0, so a t=0 Hips xz off the origin is ignored."""
        seat = [-0.043, 0.637, -0.465]
        seat_k = to_soma(seat)
        for kind in ("sit_loop", "sit_exit"):
            _, constraints = self.build(kind, {"seat": seat})
            [first] = [e for e in constraints["effectors"] if e["t"] == 0]
            self.assertEqual((first["pos"][0], first["pos"][2]), (0, 0), kind)
            self.assertAlmostEqual(first["pos"][1], seat_k[1], msg=kind)
        _, exit_ = self.build("sit_exit", {"seat": seat})
        [end] = exit_["root"]
        self.assertEqual((end["t"], end["yaw"]), (3.0, 0))
        self.assertAlmostEqual(end["x"], -seat_k[0])
        self.assertAlmostEqual(end["z"], -seat_k[2])


class GenerateRouteTest(base.MotionCase):
    def setUp(self):
        super().setUp()
        self.settings.update(base.SERVICE)

    def performer(self, service_url=base.SERVICE_URL, ensurer=None, **client):
        self.client = GeometryClient(self.clock, **client)
        self.server.motion = base.Performer(self.settings, self.server.registry.publish_event,
                                            lambda: base.fixture_package(self.state / "pkg"), self.state / "cache",
                                            offer=self.server.spatial.offer, trace=self.trace,
                                            client=self.client, retarget=GeometryRetarget, clock=self.clock,
                                            service_url=service_url, ensurer=ensurer)
        return self.server.motion

    def motions(self):
        return [e for e in self.server.registry.intents if e.get("event") == "motion"]

    def test_a_request_publishes_one_motion_whose_files_match(self):
        self.performer()
        self.assertEqual(self.request("POST", "/motions/generate", request()),
                         (202, {"request_id": "mr-0123456789abcdef"}))
        self.assertTrue(wait_for(lambda: self.traced))
        self.assertEqual(self.traced[0][:2], ("motion.published", request_trace("mr-0123456789abcdef")))
        self.assertTrue(UUID.fullmatch(self.traced[0][1]), "trace events need a UUID trace_id")
        [event] = self.motions()
        self.assertEqual(c1.check_message(event), [])
        self.assertEqual((event["request_id"], event["behavior_id"], event["ok"]),
                         ("mr-0123456789abcdef", "b-walk-1", True))
        motion = event["motion"]
        self.assertAlmostEqual(by_time(self.client.constraints["root"])[-1]["x"], 1.2 / S, places=6)
        for name in ("meta", "keys", "tracks"):
            self.assertEqual(self.fetch(f"/motions/{motion['id']}/{name}")[0], 200, name)
        status, kind, tracks = self.fetch(f"/motions/{motion['id']}/tracks")
        self.assertEqual(kind, "application/json")
        self.assertEqual(json.loads(tracks)["kind"], "walk")
        self.assertEqual(motion, {"id": motion["id"], "package": "pkg@1.0.0", "length_s": 3.0})
        self.assertEqual(self.behaviors(), [])

    def quality_case(self, body, **quality):
        """body's request answered from a retarget whose quality is FakeRetarget's with quality over it."""
        performer = self.performer()
        performer._retarget = type("Retarget", (GeometryRetarget,), {"quality": {**base.FakeRetarget.quality, **quality}})
        self.assertEqual(self.request("POST", "/motions/generate", body)[0], 202)
        self.assertTrue(wait_for(lambda: self.motions() and self.traced))
        [event] = self.motions()
        self.assertEqual(c1.check_message(event), [])
        return event, self.traced[0]

    def test_a_walk_whose_toes_sink_or_whose_secondary_bones_fly_off_is_failed(self):
        for quality, checks in (({"toe_min_cm": -7.0}, ["floor"]), ({"skin_offset_ratio": 2.0}, ["skin"]),
                                ({"skin_step_deg": 120.0, "skin_node": "Bip001 Skirt3"}, ["skin"])):
            self.traced.clear()
            self.server.registry.intents.clear()
            event, (trace, _, attrs) = self.quality_case(request(), **quality)
            self.assertEqual((event["ok"], event["reason"]), (False, "failed"), quality)
            self.assertEqual((trace, attrs["reason"], attrs["checks"]), ("motion.fallback", "quality", checks), quality)
            skin = {**base.FakeRetarget.SKIN, **{k: v for k, v in quality.items() if k.startswith("skin_")}}
            self.assertEqual({k: attrs[k] for k in skin}, skin)
            self.assertEqual(len(self.client.calls), 1)
            self.assertEqual(len(self.server.motion.store._motions), 0)

    def test_a_newer_request_for_the_same_behavior_replaces_the_waiting_one(self):
        gate = threading.Event()
        self.performer(gate=gate)
        for n, behavior in enumerate(("b-other", "b-walk-1", "b-walk-1")):
            body = request(behavior_id=behavior, request_id=f"mr-{n:016x}")
            self.assertEqual(self.request("POST", "/motions/generate", body)[0], 202)
        gate.set()
        self.assertTrue(wait_for(lambda: len(self.motions()) == 3))
        outcome = {e["request_id"]: (e["ok"], e.get("reason")) for e in self.motions()}
        self.assertEqual(outcome, {"mr-0000000000000000": (True, None), "mr-0000000000000001": (False, "busy"),
                                   "mr-0000000000000002": (True, None)})
        self.assertIn(("motion.fallback", request_trace("mr-0000000000000001"), {"reason": "replaced"}), self.traced)

    def test_the_game_backend_or_no_service_refuses_with_a_failed_motion_at_once(self):
        """The host falls back on the event instead of waiting out its 2.5 s."""
        self.performer(service_url=None)
        self.settings.update({"backend": "game"})
        self.assertEqual(self.request("POST", "/motions/generate", request()), (409, {"error": "motion_backend_game"}))
        self.settings.update({"backend": "generated"})
        self.assertEqual(self.request("POST", "/motions/generate", request(request_id="mr-00000000000000ff")),
                         (409, {"error": "no_service"}))
        self.assertEqual(self.client.calls, [])
        self.assertEqual([{k: e[k] for k in ("request_id", "behavior_id", "ok", "reason")} for e in self.motions()],
                         [{"request_id": "mr-0123456789abcdef", "behavior_id": "b-walk-1", "ok": False, "reason": "game_backend"},
                          {"request_id": "mr-00000000000000ff", "behavior_id": "b-walk-1", "ok": False, "reason": "no_service"}])
        self.assertTrue(all("motion" not in e for e in self.motions()))

    def test_the_current_characters_binding_decides_the_backend(self):
        from character.binding import Bindings
        self.performer()
        self.server.character = "aster"
        (self.state / "character-bindings.json").write_text(
            json.dumps({"revision": 1, "characters": {"aster": {"motion": {"driver": "game"}}}}),
            encoding="utf-8")
        self.server.bindings = Bindings(self.state, self.server.characters, lambda: self.settings.backend)
        self.assertEqual(self.request("POST", "/motions/generate", request()), (409, {"error": "motion_backend_game"}))
        self.server.character = "birch"
        self.assertEqual(self.request("POST", "/motions/generate", request(request_id="mr-00000000000000ff"))[0], 202)
        self.assertTrue(wait_for(lambda: len(self.motions()) == 2))
        self.assertEqual(len(self.client.calls), 1)

    def test_tokens_and_bad_bodies(self):
        self.performer()
        self.assertEqual(self.request("POST", "/motions/generate", request(), token=base.EVENTS)[0], 401)
        self.assertEqual(self.request("POST", "/motions/generate", {**request(), "kind": "fly"}),
                         (400, {"error": "invalid_motion_request"}))
        self.assertEqual(self.client.calls, [])
        self.assertEqual(self.motions(), [])


class TestClient(base.FakeClient):
    """The motion service with a health document; health raises `health_error` when given."""

    def __init__(self, clock, health_error=None, **kwargs):
        super().__init__(clock, **kwargs)
        self.health_error = health_error

    def health(self, url, token):
        self.calls.append(("health", url, token))
        if self.health_error is not None:
            raise self.health_error
        return {"ok": True, "format": "endfield-soma30-npz/v1", "busy": False, "model": "Kimodo", "device": "cuda"}

    def generate(self, url, token, prompt, seconds, seed=None, constraints=None, timeout=None):
        self.seed = seed
        return super().generate(url, token, prompt, seconds, timeout=timeout)


class MotionTestRouteTest(base.MotionCase):
    def setUp(self):
        super().setUp()
        self.settings.update(base.SERVICE)

    def performer(self, service_url=base.SERVICE_URL, ensurer=None, **client):
        self.client = TestClient(self.clock, **client)
        self.server.motion = base.Performer(self.settings, self.server.registry.publish_event,
                                            lambda: base.fixture_package(self.state / "pkg"), self.state / "cache",
                                            offer=self.server.spatial.offer, trace=self.trace,
                                            client=self.client, retarget=base.FakeRetarget, clock=self.clock,
                                            service_url=service_url, ensurer=ensurer)
        return self.server.motion

    def test_the_pages_unsaved_token_is_used_and_not_saved(self):
        self.performer()
        self.assertTrue(self.request("POST", "/motion/test", {"token": "draft"})[1]["ok"])
        health, retarget_health, generate = self.client.calls
        self.assertEqual((health[2], retarget_health[2], generate[1]), ("draft", "draft", "draft"))
        self.assertEqual(self.settings.token(), "service-secret")


if __name__ == "__main__":
    unittest.main()
