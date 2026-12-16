"""Where she stands in the room scene: the situation table, the choice among stations, its pacing, named requests and
the shell's receipts, and the /scene routes that answer only while scene_studio is on."""
import random
import unittest
from unittest.mock import patch

import support
from character.stations import (AUTO_GAP, DEFAULT_TURN, NAMED_HOLD, LEVEL_SITUATIONS, Stations, situation)
from daemon.agentd_server import AgentdServer
from infra import plugins
from test_plugin_routes import request


def station(ident, *when, cameras=("wide",), side=None):
    return {"id": ident, "cameras": list(cameras), "when": list(when), "side": side}


ROOM = {"scene": "inn", "default": "counter",
        "stations": [station("counter", "default", "greet", side="right"), station("window", "default"),
                     station("desk", "talk", "play", cameras=("desk_close", "desk_wide")), station("sofa", "rest"),
                     station("shelf")]}


class Clock:
    def __init__(self):
        self.now = 1000.0

    def __call__(self):
        return self.now


class Harness:
    def __init__(self, case, on=True):
        self.sent, self.traces, self.clock = [], [], Clock()
        self.on = on
        # numbered as the feed numbers its events
        self.stations = Stations(lambda data: self.sent.append({"seq": len(self.sent) + 1, **data}), self.traces.append,
                                 clock=self.clock, rng=random.Random(3), enabled=lambda: self.on)

    def receipt(self, ok=True, reason=None, which=-1):
        sent = self.sent[which]
        body = {"request_id": sent["request_id"], "seq": sent["seq"], "ok": ok,
                **({} if reason is None else {"reason": reason})}
        return self.stations.receipt(body)

    def tick(self, level="routine", playing=False, after=0.0):
        self.clock.now += after
        self.stations.tick(level, playing)


class SituationTableTest(unittest.TestCase):
    def test_each_row_of_the_table(self):
        rows = {"held": None, "give_way": None, "offstage": None, "returned": "greet", "speech": "talk",
                "attend": "talk", "quiet": "rest", "hard": "rest", "routine": "default", "idle": "default"}
        self.assertEqual(LEVEL_SITUATIONS, rows)
        for level, expected in rows.items():
            with self.subTest(level=level):
                self.assertEqual(situation(level, False), expected)
        self.assertEqual(situation(None, False), "default")

    def test_a_game_in_progress_is_play_unless_she_is_offstage(self):
        for level in ("returned", "speech", "attend", "quiet", "hard", "routine", "idle", None):
            with self.subTest(level=level):
                self.assertEqual(situation(level, True), "play")
        self.assertIsNone(situation("offstage", True))


class ChoiceTest(unittest.TestCase):
    def setUp(self):
        self.h = Harness(self)
        self.assertTrue(self.h.stations.report(ROOM))

    def test_she_stays_at_the_default_station_while_it_fits(self):
        self.h.tick()
        self.assertEqual(self.h.sent, [])
        self.assertEqual(self.h.stations.view()["situation"], "default")

    def test_entering_a_situation_sends_one_station_and_traces_it(self):
        self.h.tick("speech")
        self.assertEqual([(d["station"], d.get("camera")) for d in self.h.sent], [("desk", None)])
        self.assertEqual(self.h.traces, [{"situation": "talk", "from": "counter", "to": "desk", "camera": None,
                                          "reason": "auto"}])
        self.h.tick("speech", after=AUTO_GAP * 3)
        self.assertEqual(len(self.h.sent), 1)

    def test_a_receipt_makes_the_station_current(self):
        self.h.tick("quiet")
        self.assertTrue(self.h.receipt())
        self.assertEqual(self.h.stations.view()["current"], {"station": "sofa", "camera": None})
        self.assertFalse(self.h.receipt())

    def test_rotation_never_picks_the_current_station(self):
        h = self.h
        h.tick()
        for _ in range(6):
            h.tick(after=DEFAULT_TURN)
            h.receipt()
        stations = [d["station"] for d in h.sent]
        self.assertEqual(len(stations), 6)
        self.assertEqual(stations[0], "window")
        for before, after in zip(stations, stations[1:]):
            self.assertNotEqual(before, after)

    def test_default_turns_every_four_minutes(self):
        h = self.h
        h.tick()
        h.tick(after=DEFAULT_TURN - 1)
        self.assertEqual(h.sent, [])
        h.tick(after=1)
        self.assertEqual([d["station"] for d in h.sent], ["window"])
        h.receipt()
        h.tick(after=DEFAULT_TURN - 1)
        self.assertEqual(len(h.sent), 1)
        h.tick(after=1)
        self.assertEqual([d["station"] for d in h.sent], ["window", "counter"])

    def test_no_station_for_the_situation_leaves_her_in_place(self):
        h = Harness(self)
        h.stations.report({"scene": "inn", "default": "counter", "stations": [station("counter", "default"), station("shelf")]})
        for level in ("speech", "quiet", "returned"):
            h.tick(level, after=AUTO_GAP)
        h.tick("routine", playing=True, after=AUTO_GAP)
        self.assertEqual(h.sent, [])

    def test_auto_switches_are_twenty_seconds_apart(self):
        h = self.h
        h.tick("speech")
        h.receipt()
        h.tick("quiet", after=AUTO_GAP - 1)
        self.assertEqual(len(h.sent), 1)
        h.tick("quiet", after=1)
        self.assertEqual([d["station"] for d in h.sent], ["desk", "sofa"])

    def test_talk_and_play_go_to_their_station_within_the_gap_and_leaving_them_waits_for_it(self):
        for level, playing in (("speech", False), ("routine", True)):
            with self.subTest(level=level, playing=playing):
                h = Harness(self)
                h.stations.report(ROOM)
                h.tick("quiet")
                h.receipt()
                h.tick(level, playing=playing, after=5)
                self.assertEqual([d["station"] for d in h.sent], ["sofa", "desk"])
                h.receipt()
                # The move to her talk or play station was hers: going back waits the gap from it.
                h.tick("routine", after=AUTO_GAP - 1)
                self.assertEqual(len(h.sent), 2)
                h.tick("routine", after=1)
                self.assertEqual(len(h.sent), 3)
                self.assertIn(h.sent[-1]["station"], ("counter", "window"))

    def test_a_named_station_still_holds_talk_back(self):
        h = self.h
        self.assertEqual(h.stations.name("shelf")[0], 200)
        h.tick("speech", after=5)
        self.assertEqual([d["station"] for d in h.sent], ["shelf"])
        h.tick("speech", after=NAMED_HOLD)
        self.assertEqual([d["station"] for d in h.sent], ["shelf", "desk"])

    def test_greet_holds_while_the_return_plays_and_play_goes_to_the_table(self):
        h = self.h
        h.tick("quiet")
        h.receipt()
        h.tick("returned", after=AUTO_GAP)
        h.receipt()
        h.tick("returned", after=AUTO_GAP)
        h.tick("routine", playing=True, after=AUTO_GAP)
        self.assertEqual([d["station"] for d in h.sent], ["sofa", "counter", "desk"])

    def test_held_or_give_way_or_offstage_keeps_her_where_she_is(self):
        h = self.h
        for level in ("held", "give_way", "offstage"):
            h.tick(level, playing=True, after=DEFAULT_TURN)
        self.assertEqual(h.sent, [])

    def test_a_busy_receipt_tries_again_after_the_gap(self):
        h = self.h
        h.tick("speech")
        h.receipt(ok=False, reason="busy")
        h.tick("speech", after=AUTO_GAP - 1)
        self.assertEqual(len(h.sent), 1)
        h.tick("speech", after=1)
        self.assertEqual([d["station"] for d in h.sent], ["desk", "desk"])

    def test_unsupported_stops_auto_requests_for_this_scene(self):
        for reason in ("unsupported", "no_capability"):
            with self.subTest(reason=reason):
                h = Harness(self)
                h.stations.report(ROOM)
                h.tick("speech")
                h.receipt(ok=False, reason=reason)
                for level in ("quiet", "returned", "routine", "speech"):
                    h.tick(level, after=DEFAULT_TURN)
                self.assertEqual(len(h.sent), 1)
                h.stations.report(ROOM)
                h.tick("speech", after=AUTO_GAP)
                self.assertEqual(len(h.sent), 2)


class NamedTest(unittest.TestCase):
    def setUp(self):
        self.h = Harness(self)
        self.h.stations.report(ROOM)

    def test_a_named_station_goes_out_at_once_and_holds_auto_back_a_minute(self):
        h = self.h
        h.tick("speech")
        self.assertEqual(h.stations.name("shelf")[0], 200)
        self.assertEqual(h.stations.name("desk", "desk_wide")[0], 200)
        self.assertEqual([(d["station"], d.get("camera")) for d in h.sent],
                         [("desk", None), ("shelf", None), ("desk", "desk_wide")])
        self.assertEqual(h.traces[-1]["reason"], "named")
        h.receipt()
        self.assertEqual(h.stations.view()["current"], {"station": "desk", "camera": "desk_wide"})
        h.tick("quiet", after=NAMED_HOLD - 1)
        self.assertEqual(len(h.sent), 3)
        h.tick("quiet", after=1)
        self.assertEqual(h.sent[-1]["station"], "sofa")

    def test_a_named_station_that_does_not_fit_her_situation_gives_way_to_one_that_does_after_its_hold(self):
        h = self.h
        h.tick("speech")
        h.receipt()
        self.assertEqual(h.stations.name("shelf")[0], 200)  # no talk station
        h.receipt()
        h.tick("speech", after=NAMED_HOLD)
        self.assertEqual([d["station"] for d in h.sent], ["desk", "shelf", "desk"])

    def test_a_late_receipt_of_an_older_move_does_not_undo_a_newer_one(self):
        h = self.h
        for name in ("shelf", "sofa", "window"):
            h.stations.name(name)
        self.assertTrue(h.receipt(which=-1))
        self.assertTrue(h.receipt(which=-2))
        self.assertTrue(h.receipt(ok=False, reason="unsupported", which=-3))
        self.assertEqual(h.stations.view()["current"], {"station": "window", "camera": None})
        h.tick("speech", after=NAMED_HOLD)
        self.assertEqual([d["station"] for d in h.sent], ["shelf", "sofa", "window", "desk"])

    def test_a_new_scene_takes_receipts_from_its_own_moves_on(self):
        h = self.h
        h.stations.name("shelf")
        h.stations.name("sofa")
        self.assertTrue(h.receipt(which=-1))
        h.stations.report(ROOM)
        h.stations.name("window")
        self.assertTrue(h.receipt(which=-3))
        self.assertIsNone(h.stations.view()["current"], "the old scene's receipt is not this scene's")
        self.assertTrue(h.receipt())
        self.assertEqual(h.stations.view()["current"], {"station": "window", "camera": None})

    def test_unknown_ids_and_no_scene_are_refused(self):
        h = self.h
        self.assertEqual(h.stations.name("attic"), (404, {"error": "unknown_station"}))
        self.assertEqual(h.stations.name("desk", "ceiling"), (404, {"error": "unknown_camera"}))
        h.stations.report({"scene": None})
        self.assertEqual(h.stations.name("desk"), (409, {"error": "no_scene"}))
        self.assertEqual(h.sent, [])


class OffTest(unittest.TestCase):
    def test_off_keeps_no_scene_and_sends_nothing(self):
        h = Harness(self, on=False)
        self.assertFalse(h.stations.report(ROOM))
        h.tick("speech", after=DEFAULT_TURN)
        self.assertEqual((h.sent, h.traces), ([], []))
        self.assertIsNone(h.stations.view()["scene"])
        h.on = True
        h.stations.report(ROOM)
        h.on = False
        h.tick("speech", after=DEFAULT_TURN)
        self.assertEqual(h.sent, [])
        self.assertIsNone(h.stations.view()["scene"])


class SceneRoutesTest(unittest.TestCase):
    def setUp(self):
        with patch.object(AgentdServer, "server_bind"), patch.object(AgentdServer, "server_activate"):
            server = AgentdServer(("127.0.0.1", 48810), "hook", support.UI)
        server.server_port = 48810
        self.server = server
        self.addCleanup(server.server_close)

    def call(self, method, path, body=None):
        return request(self.server, method, path, body)

    def test_report_name_and_receipt(self):
        support.enable_plugins(self, "scene_studio")
        self.assertEqual(self.call("GET", "/scene"), (200, {"scene": None, "stations": [], "current": None,
                                                            "situation": None}))
        self.assertEqual(self.call("POST", "/scene/station", {"station": "desk"}), (409, {"error": "no_scene"}))
        self.assertEqual(self.call("POST", "/scene/active", ROOM), (200, {"scene": "inn"}))
        status, body = self.call("GET", "/scene")
        self.assertEqual((status, body["scene"], [s["id"] for s in body["stations"]]),
                         (200, "inn", ["counter", "window", "desk", "sofa", "shelf"]))
        self.assertEqual(self.call("POST", "/scene/station", {"station": "attic"}), (404, {"error": "unknown_station"}))
        self.assertEqual(self.call("POST", "/scene/station", {"station": 3})[0], 400)
        seq = self.server.feed.seq
        status, body = self.call("POST", "/scene/station", {"station": "desk", "camera": "desk_close"})
        self.assertEqual(status, 200)
        event = self.server.feed.since(seq)[-1]
        self.assertEqual((event["event"], event["data"]["station"], event["data"]["camera"]),
                         ("station", "desk", "desk_close"))
        self.assertEqual(self.call("POST", "/scene/receipts", {"request_id": body["request_id"], "ok": True}),
                         (400, {"error": "invalid_receipt"}), "a receipt without its event's seq")
        self.assertEqual(self.call("POST", "/scene/receipts", {"request_id": body["request_id"],
                                                               "seq": event["data"]["seq"], "ok": True}),
                         (200, {"applied": True}))
        self.assertEqual(self.call("GET", "/scene")[1]["current"], {"station": "desk", "camera": "desk_close"})
        self.assertEqual(self.call("POST", "/scene/receipts", {"request_id": "x"})[0], 400)
        self.assertEqual(self.call("POST", "/scene/active", {"scene": None}), (200, {"scene": None}))
        self.assertEqual(self.call("POST", "/scene/active", {"scene": "inn", "stations": "no"})[0], 400)

    def test_every_route_answers_plugin_off_and_keeps_nothing(self):
        with patch.dict(plugins.resolved, scene_studio=False):
            for method, path, body in (("GET", "/scene", None), ("POST", "/scene/active", ROOM),
                                       ("POST", "/scene/station", {"station": "desk"}),
                                       ("POST", "/scene/receipts", {"request_id": "0" * 16, "ok": True})):
                with self.subTest(path=path):
                    self.assertEqual(self.call(method, path, body),
                                     (409, {"error": "plugin_off", "plugin": "scene_studio"}))
        self.assertIsNone(self.server.stations.view()["scene"])

    def test_the_spatial_poll_ticks_the_stations(self):
        support.enable_plugins(self, "scene_studio")
        self.server.stations.report(ROOM)
        with patch.object(self.server.stations, "tick") as tick:
            self.server.spatial.polled()
        tick.assert_called_once_with(self.server.spatial.director.level, False)


if __name__ == "__main__":
    unittest.main()
