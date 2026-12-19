"""Spatial behavior on the agentd side: behavior events, behavior switches and execution receipts."""
import http.client
import json
from pathlib import Path
import random
import shutil
import tempfile
import threading
import time
import types
import unittest
import unittest.mock

import support

import c1  # noqa: E402
import c1_files  # noqa: E402
from character import routine  # noqa: E402
from character.behavior import Behavior  # noqa: E402
from character.character_state import CharacterState  # noqa: E402
from character.routine import ACTS, FILLER_ACT, Routine  # noqa: E402
from sessions.registry import Registry  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from daemon.error_record import ErrorLog  # noqa: E402
from motion.chooser import MotionChooser, blend_seconds, f32  # noqa: E402
from character import director  # noqa: E402
from observation import spatial  # noqa: E402
from observation.facing_decisions import FacingDecisions  # noqa: E402
from observation.spatial import Spatial  # noqa: E402
from infra.store import open_store  # noqa: E402
from observation.user_now import UserNow  # noqa: E402
from traces.motion_lane import MotionLane  # noqa: E402
from test_server import EVENTS, HOOK, UI  # noqa: E402
from test_motion_chooser import families_pack, prefs_pack, transitions_pack  # noqa: E402

T0 = 1760900000.0
STEP = {"kind": "step", "side": "left", "strides": 2, "returns": False}  # a short walk's target
COMPLETED_BY = ("speech_end", "session_state", "focus_change")  # these exits complete; the rest cancel
SWITCHES = {"stay_in_place": False, "sit_window_top": True, "hold_window_edge": True}


def situation(**over):
    return {"fullscreen": False, "user_speaking": False, "speaking": False, "voicing": False, "line_id": None,
            "typing": False, "session": None, "state": "idle", "needs_user": False, "related": [], "window_id": 101,
            **over}


class Prefer:
    """A scripted RNG: choice() takes the first of `order` among the options (a "window" entry matches any
    window target), else the first option; uniform() returns the point `fraction` of the way from a to b and
    random() returns `fraction`."""

    def __init__(self, *order, fraction=0.5):
        self.order, self.fraction = list(order), fraction

    def choice(self, options):
        for wanted in self.order:
            for option in options:
                if option == wanted or wanted == "window" and isinstance(option, dict) \
                        and option.get("kind") == "window":
                    return option
        return options[0]

    def uniform(self, a, b):
        return a + (b - a) * self.fraction

    def random(self):
        return self.fraction


ROUND = 120.0  # seconds between the polls of a long run: most of her routine activities are over by the next


class Quiet(Routine):
    """Her Routine, which starts nothing until a test names her next activity in `wanted`, or several to try in order:
    the first whose type is free starts, for the longest it may last."""

    def __init__(self):
        super().__init__(rng=random.Random(0))
        self.wanted = None

    def choose(self, now, kinds, context):
        names = (self.wanted,) if isinstance(self.wanted, str) else self.wanted or ()
        name = next((n for n in names if ACTS.get(n, FILLER_ACT).kind in kinds), None)
        if name is None:
            return None
        act = ACTS.get(name, FILLER_ACT)
        with self._lock:
            self.wanted = None
            self._start(name, act._replace(duration=(act.duration[1],) * 2), now)
        return name, act, act.duration[1]


class SpatialCase(unittest.TestCase):
    """Drives a Spatial with an injected clock and RNG; a fake renderer answers each behavior with prepared and
    running, cancels what a newer one replaces or a behavior_cancel names, and expires what runs out."""

    def setUp(self):
        self.now, self.s, self.generation = T0, situation(), 3
        self.registry = Registry(epoch=7)
        self.rng = random.Random(1)
        self.routine = Quiet()
        self.spatial = Spatial(lambda: dict(self.s), self.registry.publish_event, lambda: self.generation, 7,
                               clock=lambda: self.now, rng=self.rng, 
                               routine=self.routine)
        self.log, self.seen, self.unity, self.sent = [], 0, {}, []
        # types (or "type@target kind") or perform clips the fake renderer answers with rejected / unsupported
        self.unsupported = set()
        self.busy = set()  # perform clips or types the fake renderer answers with rejected / busy
        self.busy_detail = None  # the body_state block its busy rejections name

    def use(self, rng):
        self.spatial.director.rng = self.rng = rng

    def flush(self):
        while True:
            items = self.registry.intents_since(self.seen)
            if not items:
                return
            message = items[0]
            self.seen = message["seq"]
            if "event" not in message:  # an intent: the fake renderer runs behaviors only
                continue
            self.log.append(message)
            if message["event"] == "behavior":
                self.sent.append(message)
                old = self.unity.get(message["replaces"])
                if old is not None and old["priority"] > message["priority"] \
                        or (message.get("clip") or {}).get("id") in self.busy \
                        or message["type"] in self.busy:  # outranked, or a held body
                    self.receipt(message["behavior_id"], "rejected", "busy", detail=self.busy_detail)
                    continue
                on = message["target"] and f"{message['type']}@{message['target']['kind']}"
                if message["type"] in self.unsupported or on in self.unsupported \
                        or (message.get("clip") or {}).get("id") in self.unsupported:
                    self.receipt(message["behavior_id"], "rejected", "unsupported")
                    continue
                renewal = old is not None and (old["type"], old["target"]) == (message["type"], message["target"])
                if old is not None:
                    self.receipt(message["replaces"], "cancelled")
                self.unity[message["behavior_id"]] = message
                if not renewal:  # a renewal has no entry motion
                    self.receipt(message["behavior_id"], "prepared")
                if (message["target"] or {}).get("kind") == "session" and message["target"]["window_id"] is None:
                    self.receipt(message["behavior_id"], "blocked", "target_gone")  # nowhere to look
                else:
                    self.receipt(message["behavior_id"], "running")
            elif message["event"] == "behavior_cancel" and message["behavior_id"] in self.unity \
                    and message.get("condition") != "request_end":  # a released chain plays on to its end
                done = message["reason"] == "exit" and message["condition"] in COMPLETED_BY
                self.receipt(message["behavior_id"], "completed" if done else "cancelled")

    def receipt(self, behavior_id, phase, reason=None, generation=None, detail=None):
        own = next((m["turn_generation"] for m in self.sent if m["behavior_id"] == behavior_id), self.generation)
        body = {"behavior_id": behavior_id, "phase": phase, "reason": reason, "at_ms": int(self.now * 1000),
                "turn_generation": own if generation is None else generation,
                **({"detail": detail} if detail is not None else {})}
        self.log.append({"event": "receipt", **body})
        if phase in c1.ENDED:
            self.unity.pop(behavior_id, None)
        answer = self.spatial.receipt(body)
        self.flush()  # a blocked receipt retargets at once
        return answer

    def step(self, seconds=1.0, **over):
        self.now += seconds
        self.s.update(over)
        for behavior_id, message in list(self.unity.items()):
            if message["expires_at_ms"] <= self.now * 1000:
                self.receipt(behavior_id, "expired")
        self.spatial.poll()
        self.flush()

    def do(self, wanted, seconds=1.0, **over):
        """A poll `seconds` from now at which her routine starts `wanted` (Quiet.wanted) once its type is free."""
        self.routine.wanted = wanted
        self.spatial.director._waiting = None
        self.step(seconds, **over)

    def live(self, seed, state=None):
        """Her real routine from now on, drawing from seed."""
        self.spatial.director.routine = Routine(state=state, rng=random.Random(seed))

    def user_now(self, **over):
        """The Director's activity layer on, its facts the server's situation() over s: user_now has the user away
        while s has an absence, the focus state is s's state; over (self.user_over) on top."""
        self.user_over = over

        def facts():
            absence = self.s.get("absence")
            away = {"presence": "afk", "presence_s": self.now - absence["since"]} if absence else {}
            return {"focus_state": self.s["state"], "busy_since": None, "tool_since": None, "pending": 0,
                    "presence": "active", "presence_s": 30.0, "focus": False, "own_job": False, "scene": None,
                    "meeting": False, "fullscreen": False, "typing": False, **away, **self.user_over}
        self.spatial.director.facts = facts
        self.spatial.director.behavior = Behavior(self.registry.set_activity, clock=lambda: self.now)

    def shape(self, messages=None):
        """Each message's type, target ("step" for a short walk's step, whose strides are drawn), trigger and replaces."""
        return [(m["type"], "step" if m["target"] is not None and m["target"]["kind"] == "step" else m["target"],
                 (m["trigger"]["source"], m["trigger"]["event"]), m["replaces"])
                for m in (self.sent if messages is None else messages)]

    def ids(self):
        return [m["behavior_id"] for m in self.sent]

    def cancels(self):
        return [(m["behavior_id"], m["reason"], m.get("condition")) for m in self.log
                if m["event"] == "behavior_cancel"]

    def receipts(self, behavior_id):
        return [(m["phase"], m["reason"]) for m in self.log if m["event"] == "receipt"
                and m["behavior_id"] == behavior_id]

    def assertValid(self):
        self.flush()
        self.assertEqual(c1_files.check_file({"description": self.id(), "messages": self.log}), [])


def traced(sp):
    """The motion lane's events spatial writes from now on, in a list."""
    written = []

    def emit(kind, trace_id, causation_id=None, attrs=None):
        written.append({"event_id": f"e-{len(written) + 1}", "kind": kind, "trace_id": trace_id,
                        "causation_id": causation_id, "attrs": attrs})
        return written[-1]["event_id"]
    sp.lane = MotionLane(emit)
    return written


def window(window_id, side=None):
    return {"kind": "window", "window_id": window_id, "side": side}


class StableInteractionTest(SpatialCase):
    """Direct input stays immediate."""

    def test_user_listen_typing_and_fullscreen_are_not_debounced(self):
        self.step(.1, session="codex:A", state="thinking", user_speaking=True)
        self.assertEqual(self.sent[-1]["type"], "listen")
        self.step(.1, user_speaking=False, typing=True)
        self.assertEqual(self.sent[-1]["trigger"]["event"], "typing")
        self.step(.1, fullscreen=True)
        self.assertEqual(self.sent[-1]["trigger"]["event"], "fullscreen")
        self.spatial.cancel_all("character_switch")
        self.assertEqual(self.spatial.running(), [])

    def test_a_blocked_body_may_look_and_her_routine_goes_on_at_the_next_poll(self):
        self.use(Prefer("idle"))
        self.do("idle", .1)
        first = self.ids()[0]
        self.receipt(first, "blocked", "no_room")
        self.assertEqual([b["type"] for b in self.sent], ["idle", "observe"],
                         "a blocked body may look, but must not chain another body action")
        before = len(self.sent)
        self.assertEqual(self.spatial.receipt({"behavior_id": first, "phase": "blocked", "reason": "no_room",
                                               "at_ms": int(self.now * 1000), "turn_generation": self.generation}),
                         (False, "after_terminal"))
        self.assertEqual(len(self.sent), before)
        self.do(("idle", "walk"), .1)  # the blocked idle's spot is held, a walk is not
        self.assertEqual(self.sent[-1]["type"], "short_walk")
        self.step(0, user_speaking=True)
        self.assertEqual(self.sent[-1]["type"], "listen")
        self.assertValid()


class ScenarioTest(SpatialCase):
    def test_01_idle_tick_then_observe_then_short_walk(self):
        self.do("idle")
        self.do("observe", 150)  # idle ran out; her next activity
        self.receipt(self.ids()[-1], "completed")
        self.do("walk")
        self.assertEqual(self.shape(), [("idle", None, ("tick", "routine:idle"), None),
                                        ("observe", window(101), ("tick", "routine:observe"), None),
                                        ("short_walk", "step", ("tick", "routine:walk"), None)])
        self.assertEqual(self.ids(), ["b-7-1", "b-7-2", "b-7-3"])
        self.assertTrue(all(0 <= m["priority"] == 0 and 0.4 <= m["intensity"] <= 0.7 for m in self.sent))
        self.assertTrue(all(m["turn_generation"] == 3 for m in self.sent))
        self.assertEqual(len({m["trace_id"] for m in self.sent}), 3)
        self.assertValid()

    def test_a_window_she_walked_too_far_behind_ends_her_short_walk_once(self):
        self.do("walk")
        walk = self.sent[-1]
        self.assertEqual(walk["type"], "short_walk")
        self.spatial.end_walk_for_cover()
        self.spatial.end_walk_for_cover()
        self.flush()
        self.assertEqual(self.cancels(), [(walk["behavior_id"], "covered", None)])
        self.assertNotIn("short_walk", [b["type"] for b in self.spatial.running()])
        self.assertValid()

    def test_02_user_speaks_listen(self):
        self.do("idle")
        self.step(user_speaking=True)
        self.step()  # still speaking: not sent again
        # listen takes eyes and head only, so it does not replace the idle's full body (C1 fixture 06);
        # the idle ends on its own exit, speech_start
        self.assertEqual(self.shape(), [("idle", None, ("tick", "routine:idle"), None),
                                        ("listen", {"kind": "user"}, ("user", "speech_start"), None)])
        idle, listen = self.sent
        self.assertEqual(self.cancels(), [(idle["behavior_id"], "exit", "speech_start")])
        self.assertEqual([b["behavior_id"] for b in self.spatial.running()], [listen["behavior_id"]])
        self.assertEqual((listen["priority"], listen["channels"], listen["exit"], listen["intensity"]),
                         (2, ["eyes", "head"], ["speech_end"], 0.4))
        self.assertEqual(listen["expires_at_ms"], int((self.now - 1 + 120) * 1000))
        self.assertValid()

    def test_03_session_thinking_accompany_renewed_before_it_expires(self):
        self.use(Prefer("idle", fraction=1.0))
        self.s.update(window_id=None, session="claude:A", state="thinking")
        self.step()
        first = self.sent[0]
        self.step()
        self.step(state="thinking")  # the same session event again: merged
        self.assertEqual(len(self.sent), 1)
        self.step(first["expires_at_ms"] / 1000 - self.now - director.RENEW - 1)
        self.assertEqual(len(self.sent), 1)
        self.step(2)
        self.assertEqual(self.shape(), [("accompany", None, ("session", "session_state:thinking"), None),
                                        ("accompany", None, ("session", "session_state:thinking"), first["behavior_id"])])
        renewed = self.sent[1]
        self.assertEqual((renewed["display_session"], renewed["priority"], renewed["intensity"], renewed["exit"]),
                         ("claude:A", 1, 0.2, ["session_state"]))
        self.assertEqual(renewed["expires_at_ms"], int((self.now + 600) * 1000))
        self.step(director.RENEW + 5)  # the old one's expiry passes: nothing more
        self.assertEqual(len(self.sent), 2)

    def test_a_renewal_s_dispatch_names_what_it_renews(self):
        written = traced(self.spatial)
        self.s.update(window_id=None, session="claude:A", state="thinking")
        self.step()
        first = self.sent[0]
        self.step(first["expires_at_ms"] / 1000 - self.now - director.RENEW + 1)
        nowhere = {"target_kind": None, "variant": None, "window_id": None}
        self.assertEqual([e["attrs"] for e in written if e["kind"] == "behavior.dispatched"],
                         [{"behavior_id": first["behavior_id"], "behavior_type": "accompany", **nowhere},
                          {"behavior_id": self.sent[1]["behavior_id"], "behavior_type": "accompany", **nowhere,
                           "renews": first["behavior_id"]}])
        self.assertValid()

    def test_a_dispatch_names_where_it_sends_her_and_her_stance_follows(self):
        written = traced(self.spatial)
        self.assertEqual(self.spatial.stance(), "stand")
        self.use(Prefer("sit", "window"))
        self.do("quiet_sit")
        [sit] = self.sent
        [dispatched] = [e["attrs"] for e in written if e["kind"] == "behavior.dispatched"]
        self.assertEqual(dispatched, {"behavior_id": sit["behavior_id"], "behavior_type": "sit", "target_kind": "window",
                                      "variant": sit.get("variant"), "window_id": 101})
        self.assertEqual(self.spatial.stance(), "sit_window")

    def test_her_climb_onto_a_window_top_counts_as_her_seat_there_and_a_sit_only_once_it_runs(self):
        climb = spatial._spec("climb_window_top", window(101), "tick", None, 0, director.POSTURE, (), 0.5, 60.0)
        self.assertEqual(self.spatial.offer(climb), (True, None))
        self.flush()
        self.spatial.body_report({**BODY, "rev": 1, "holder": "window_seat"})
        self.assertEqual(self.spatial.stance(), "sit_window")
        self.setUp()
        sit = spatial._spec("sit", None, "tick", "routine:test", 0, director.POSTURE, ("user_drag",), 0.3, 600.0)
        self.assertEqual(self.spatial.offer(sit), (True, None))  # the renderer has not answered yet
        self.assertEqual(self.spatial.stance(), "stand")

    def test_her_own_background_run_gets_the_thinking_accompany(self):
        self.step(window_id=None, session="role:run-1", state="background")
        [background] = self.sent
        self.assertEqual((background["type"], background["channels"], background["priority"], background["exit"]),
                         ("accompany", ["eyes", "head"], 1, ["session_state"]))
        self.assertEqual((background["trigger"]["event"], background["display_session"]),
                         ("session_state:background", "role:run-1"))
        self.assertValid()

    def test_04_session_states_attend_the_right_session(self):
        self.step(session="codex:B", state="awaiting_approval", needs_user=True, related=["codex:B"], window_id=3101)
        self.step(session="claude:A", state="error", needs_user=True, related=["claude:A"], window_id=3202)
        self.step(state="error", needs_user=True)
        b1, b2 = self.ids()
        self.assertEqual(self.shape(), [
            ("attend_session", {"kind": "session", "display_session": "codex:B", "window_id": 3101},
             ("session", "session_state:awaiting_approval"), None),
            ("attend_session", {"kind": "session", "display_session": "claude:A", "window_id": 3202},
             ("session", "session_state:error"), b1)])
        self.assertEqual(self.ids(), [b1, b2], "the same state keeps the same attend pose")
        self.assertEqual([(m["display_session"], m["priority"], m["intensity"]) for m in self.sent],
                         [("codex:B", 1, 0.5), ("claude:A", 1, 0.5)])
        self.assertValid()

    def test_04_a_session_without_a_window_is_blocked_and_left(self):
        self.step(session="codex:C", state="done", related=[], window_id=None)
        attend = self.sent[0]
        self.assertEqual(attend["target"], {"kind": "session", "display_session": "codex:C", "window_id": None})
        retarget = self.sent[1]  # blocked, so agentd switches type at once
        self.assertEqual((retarget["trigger"], retarget["replaces"]),
                         ({"source": "receipt", "event": "blocked:target_gone"}, None))
        self.assertNotEqual(retarget["type"], "attend_session")
        self.assertValid()

    def test_07_typing_lowers_and_replaces_the_walk(self):
        self.do("walk")
        walk = self.sent[0]
        self.step(typing=True)
        self.assertEqual(self.shape(), [("short_walk", "step", ("tick", "routine:walk"), None),
                                        ("accompany", None, ("user", "typing"), walk["behavior_id"])])
        accompany = self.sent[1]
        self.assertEqual((accompany["priority"], accompany["intensity"], accompany["channels"]),
                         (2, 0.2, ["eyes", "head"]))
        self.assertIn("user_typing", walk["exit"])
        self.assertValid()

    def test_a_behavior_that_ends_two_running_ones_ends_both(self):
        self.spatial.set_capabilities("birch", {"observe": None})
        self.do("walk", activity="editing_code")
        self.assertTrue(self.spatial.offer(spatial._spec("observe", window(101), "user", "test", 1, director.EYES,
                                                         ("focus_change", "target_gone"), 0.3, 20.0))[0])
        self.flush()
        walk, observe = self.sent
        self.assertEqual([b["behavior_id"] for b in self.spatial.running()],
                         [walk["behavior_id"], observe["behavior_id"]])
        # the typing accompany takes the observe's eyes and head, and the walk gives way on user_typing
        self.step(typing=True)
        accompany = self.sent[-1]
        self.assertEqual(accompany["type"], "accompany")
        ended = {accompany["replaces"]} | {b for b, reason, _ in self.cancels() if reason == "replaced"}
        self.assertEqual(ended, {observe["behavior_id"], walk["behavior_id"]})
        self.assertEqual([b["behavior_id"] for b in self.spatial.running()], [accompany["behavior_id"]])
        self.assertEqual(list(self.unity), [accompany["behavior_id"]])
        self.assertValid()

    def test_a_lower_priority_row_ends_the_higher_one_it_follows(self):
        self.s.update(session="claude:A", state="thinking")
        self.step(typing=True)
        typing = self.sent[-1]
        self.step(typing=False)  # typing stops; the session still thinks
        session = self.sent[-1]
        self.assertEqual((typing["priority"], session["priority"]), (2, 1))
        # The renderer would answer a priority-1 behavior that names the priority-2 one rejected / busy
        self.assertIsNone(session["replaces"])
        self.assertIn((typing["behavior_id"], "replaced", None), self.cancels())
        self.assertEqual(self.spatial.diag()["refused"], {})  # a row that no longer holds owns nothing
        self.assertEqual(self.receipts(session["behavior_id"]), [("prepared", None), ("running", None)])
        self.assertEqual(list(self.unity), [session["behavior_id"]])
        self.assertValid()

    def test_08_switch_off_cancels_and_fullscreen_gives_way(self):
        self.use(Prefer("sit", "window"))
        self.do("quiet_sit")
        sit = self.sent[0]
        self.assertEqual(sit["target"], window(101))
        self.assertEqual(sit["expires_at_ms"], int((self.now + 240 + director.LOOP_WAIT) * 1000))
        self.spatial.set_switches({**SWITCHES, "sit_window_top": False})
        self.flush()
        cancel = [m for m in self.log if m["event"] == "behavior_cancel"]
        self.assertEqual([(m["behavior_id"], m["reason"], m["turn_generation"]) for m in cancel],
                         [(sit["behavior_id"], "switch_off", 3)])
        self.step(fullscreen=True)
        self.do("idle", ROUND)  # no routine activity while giving way
        self.assertEqual(self.shape()[1:], [("idle", None, ("session", "fullscreen"), None)])
        idle = self.sent[1]
        self.assertEqual((idle["priority"], idle["channels"], idle["exit"]), (3, ["full_body"], ["focus_change"]))
        self.assertValid()


class ExitTest(SpatialCase):
    """agentd judges five exit conditions on every poll and ends the behavior with behavior_cancel / exit."""

    def test_listen_ends_one_poll_after_the_user_stops_speaking(self):
        self.step(user_speaking=True)
        [listen] = self.ids()
        self.step()
        self.assertEqual(self.cancels(), [])
        self.step(spatial.POLL, user_speaking=False)  # the condition holds at this poll: the cancel goes now
        [cancel] = [m for m in self.log if m["event"] == "behavior_cancel"]
        self.assertEqual({k: v for k, v in cancel.items() if k != "event"},
                         {"seq": cancel["seq"], "behavior_id": listen, "reason": "exit", "condition": "speech_end",
                          "turn_generation": 3})
        self.assertEqual(self.receipts(listen)[-1], ("completed", None))
        self.assertEqual(self.spatial.running(), [])
        self.assertEqual((self.spatial.records[listen]["ended"], self.spatial.records[listen]["outcome"]),
                         ("exit", "done"))
        self.step()
        self.step(30)
        self.assertEqual(len(self.cancels()), 1)  # a behavior ends once
        self.assertEqual(self.ids(), [listen])  # and nothing replaces it
        self.assertValid()

    def test_each_cancel_is_traced_with_its_reason_and_the_method_that_sent_it(self):
        written = traced(self.spatial)
        self.step(user_speaking=True)
        [listen] = self.sent
        self.step(spatial.POLL, user_speaking=False)
        dispatched, cancelled = [e for e in written if e["kind"] != "director.level"]
        self.assertEqual((cancelled["kind"], cancelled["attrs"], cancelled["trace_id"], cancelled["causation_id"]),
                         ("behavior.cancelled", {"behavior_id": listen["behavior_id"], "behavior_type": listen["type"],
                                                 "reason": "exit", "condition": "speech_end", "source": "_exit"},
                          dispatched["trace_id"], dispatched["event_id"]))
        self.step(user_speaking=True)
        self.spatial.cancel_all("character_switch")
        self.assertEqual(written[-1]["attrs"], {"behavior_id": self.sent[-1]["behavior_id"],
                                                "behavior_type": self.sent[-1]["type"], "reason": "character_switch",
                                                "source": "cancel_all"})

    def test_the_characters_voice_starts_speech_too(self):
        self.do("idle")
        [idle] = self.ids()
        self.step(speaking=True, voicing=True, line_id="l-1")  # think takes eyes and head beside the idle
        think = self.ids()[-1]
        self.assertEqual(self.sent[-1]["replaces"], None)
        self.assertEqual(self.cancels(), [(idle, "exit", "speech_start")])
        self.step(speaking=False, voicing=False)
        self.assertEqual(self.cancels(), [(idle, "exit", "speech_start"), (think, "exit", "session_state")])
        self.assertEqual(self.spatial.running(), [])
        self.assertValid()

    def test_accompany_ends_when_the_focus_session_goes_idle(self):
        self.step(window_id=None, session="claude:A", state="thinking")
        [accompany] = self.ids()
        self.step()
        self.step(state="idle")
        self.assertEqual(self.cancels(), [(accompany, "exit", "session_state")])
        self.assertEqual(self.receipts(accompany)[-1], ("completed", None))
        self.assertEqual(self.spatial.running(), [])
        self.assertValid()

    def test_accompany_ends_when_the_focus_moves_to_a_session_without_a_row(self):
        self.step(window_id=None, session="claude:A", state="thinking")
        [accompany] = self.ids()
        self.step(session="codex:B", state="idle")
        self.assertEqual(self.cancels(), [(accompany, "exit", "session_state")])
        self.assertValid()

    def test_a_walk_ends_when_the_user_types(self):
        self.routine.wanted = "walk"
        self.step(typing=True)
        self.step(typing=False)  # the typing accompany keeps running: it ends on focus_change only
        self.step()
        accompany, walk = self.ids()
        self.assertEqual(self.shape(), [("accompany", None, ("user", "typing"), None),
                                        ("short_walk", "step", ("tick", "routine:walk"), None)])
        self.step(typing=True)  # the typing row's behavior already runs: nothing new replaces the walk
        self.assertEqual(self.ids(), [accompany, walk])
        self.assertEqual(self.cancels(), [(walk, "exit", "user_typing")])
        self.assertEqual(self.receipts(walk)[-1], ("cancelled", None))
        self.assertEqual([b["behavior_id"] for b in self.spatial.running()], [accompany])
        self.assertValid()

    def test_observe_ends_when_the_focus_window_changes(self):
        self.do("observe")
        [observe] = self.ids()
        self.assertEqual(self.sent[0]["target"], window(101))
        self.step()
        self.assertEqual(self.cancels(), [])
        self.step(window_id=202)
        self.assertEqual(self.cancels(), [(observe, "exit", "focus_change")])
        self.assertEqual(self.receipts(observe)[-1], ("completed", None))
        self.assertValid()

    def test_the_fullscreen_idle_ends_when_fullscreen_is_off(self):
        self.step(fullscreen=True)
        [idle] = self.ids()
        self.step()
        self.step(fullscreen=False)
        self.assertEqual(self.cancels(), [(idle, "exit", "focus_change")])
        self.assertValid()

    def test_think_ends_when_the_voice_starts(self):
        self.step(speaking=True, line_id="l-1")
        [think] = self.ids()
        self.assertEqual(self.sent[0]["exit"], ["speech_start", "session_state"])
        self.step()
        self.step(voicing=True)  # her speech is requested and synthesized: she still thinks
        self.step()
        self.assertEqual(self.cancels(), [])
        self.step(voice_started=True)  # the renderer started playing it
        self.assertEqual(self.cancels(), [(think, "exit", "speech_start")])
        self.assertEqual(self.receipts(think)[-1], ("cancelled", None))
        self.step()  # the think row still holds: not sent again, not cancelled again
        self.assertEqual((self.ids(), len(self.cancels())), ([think], 1))
        self.assertValid()

    def test_a_text_only_turn_ends_think_when_it_settles(self):
        self.step(speaking=True, line_id="l-1")
        [think] = self.ids()
        self.step()
        self.step(speaking=False)
        self.assertEqual(self.cancels(), [(think, "exit", "session_state")])
        self.assertEqual(self.receipts(think)[-1], ("completed", None))
        self.assertValid()

    def test_a_speech_that_fails_or_is_cancelled_before_it_plays_ends_think(self):
        for turn in ("failed", "cancelled"):
            with self.subTest(turn=turn):
                self.step(speaking=True, voicing=False, line_id=turn)
                think = self.ids()[-1]
                self.step(voicing=True)
                self.step(speaking=False, voicing=False)  # it ended with nothing played
                self.assertEqual(self.cancels()[-1], (think, "exit", "session_state"))
                self.step()
        self.assertValid()

    def test_text_turn_finishes_its_motion_and_a_new_turn_has_its_own_trace(self):
        first_trace, second_trace = (self.spatial.trace_id() for _ in range(2))
        self.step(speaking=True, line_id="line-first", turn_trace=(first_trace, "line-first", (0, 1, 2)))
        [first] = self.ids()
        self.assertEqual(self.spatial.receipt_trace(first), (first_trace, "line-first", "think", (0, 1, 2)))
        self.step()
        self.assertEqual(self.ids(), [first])
        self.step(line_id="line-second", turn_trace=(second_trace, "line-second", (0, 1, 2)))
        _, second = self.ids()
        self.assertEqual(self.sent[1]["replaces"], first)
        self.assertEqual(self.spatial.receipt_trace(second), (second_trace, "line-second", "think", (0, 1, 2)))
        self.step(speaking=False, turn_trace=None)
        self.assertEqual(self.spatial.running(), [])
        self.assertEqual(self.cancels(), [(second, "exit", "session_state")])
        self.assertEqual(self.receipts(second)[-1], ("completed", None))
        self.assertValid()

    def test_a_replaced_behavior_gets_no_exit_cancel(self):
        self.step(window_id=None, session="claude:A", state="thinking")
        [accompany] = self.ids()
        # session_state holds too
        self.step(state="awaiting_approval", needs_user=True, related=["claude:A"], window_id=3101)
        self.assertEqual(self.sent[-1]["replaces"], accompany)
        self.assertEqual(self.cancels(), [])
        self.assertValid()

    def test_a_behavior_unity_ended_gets_no_exit_cancel(self):
        self.do("observe")
        [observe] = self.ids()
        self.receipt(observe, "cancelled", "user_drag")
        self.step(window_id=202)
        self.assertEqual(self.cancels(), [])
        self.assertValid()

    def test_the_first_listed_condition_is_named(self):
        for exits, named in ((("focus_change", "speech_start"), "focus_change"),
                             (("user_drag", "speech_start", "focus_change"), "speech_start")):
            with self.subTest(exits=exits):
                self.setUp()
                spec = spatial._spec("idle", None, "tick", None, 0, ("full_body",), exits, 0.5, 120.0)
                self.spatial.offer(spec)
                self.flush()
                [idle] = self.ids()
                self.step(window_id=202, user_speaking=True)
                self.assertEqual(self.cancels(), [(idle, "exit", named)])
                self.assertValid()


class SwitchTest(SpatialCase):
    def ticks(self, switches, count=300, seed=0):
        self.setUp()
        self.use(random.Random(seed))
        self.live(seed)
        self.spatial.set_switches(switches)
        for _ in range(count):
            self.step(ROUND)
        self.assertValid()
        return self.sent

    def test_every_tick_type_shows_up_with_the_defaults(self):
        sent = self.ticks(SWITCHES)
        self.assertEqual({m["type"] for m in sent}, set(director.TICK_TYPES))
        self.assertTrue(any(m["type"] == "sit" and m["target"] for m in sent))

    def test_stay_in_place_never_walks_or_climbs(self):
        sent = self.ticks({**SWITCHES, "stay_in_place": True})
        self.assertGreater(len(sent), 100)
        self.assertFalse({m["type"] for m in sent} & set(c1.MOVING))

    def test_bust_framing_keeps_stationary_interactions(self):
        sent = self.ticks({**SWITCHES, "bust_framing": True})
        self.assertGreater(len(sent), 100)
        self.assertFalse([m for m in sent if m["type"] in c1.MOVING or m["type"] == "sit"])
        self.assertTrue(self.spatial.forbidden("sit", None, False))
        self.assertFalse(self.spatial.forbidden("face", window(101), False))
        self.assertFalse(self.spatial.forbidden("hold_window_edge", window(101), False))
        self.assertTrue(self.spatial.forbidden("sit", window(101), False))

    def test_turning_a_switch_on_cancels_the_running_behavior_it_rules_out(self):
        for name, switch in (("walk", "bust_framing"), ("walk", "stay_in_place")):
            with self.subTest(switch=switch):
                self.setUp()
                self.use(Prefer("left"))
                self.do(name)
                self.spatial.set_switches({**SWITCHES, switch: True})
                self.flush()
                self.assertEqual(self.cancels(), [(self.ids()[0], "switch_off", None)])
                self.assertEqual(self.spatial.running(), [])
                self.assertValid()

    def test_each_switch_off_rules_out_its_type(self):
        sent = self.ticks({**SWITCHES, "sit_window_top": False})
        self.assertFalse([m for m in sent if m["type"] == "climb_window_top" or m["type"] == "sit" and m["target"]])
        self.assertTrue(any(m["type"] == "sit" for m in sent))  # a sit on the ground stays
        sent = self.ticks({**SWITCHES, "hold_window_edge": False})
        self.assertNotIn("hold_window_edge", {m["type"] for m in sent})

    def test_hold_free_walks_starts_no_walk_climb_hold_or_window_sit(self):
        sent = self.ticks({**SWITCHES, "hold_free_walks": True})
        self.assertGreater(len(sent), 100)
        self.assertFalse([m for m in sent if m["type"] in c1.MOVING + ("hold_window_edge",)
                          or m["type"] == "sit" and m["target"]])
        self.assertTrue(any(m["type"] == "sit" for m in sent))  # a sit on the ground stays

    def test_hold_free_walks_lets_a_running_walk_finish_and_off_walks_again(self):
        self.do("walk")
        [walk] = self.sent
        self.spatial.set_switches({**SWITCHES, "hold_free_walks": True})
        self.flush()
        self.assertEqual(self.cancels(), [])
        self.assertEqual([b["behavior_id"] for b in self.spatial.running()], [walk["behavior_id"]])
        self.receipt(walk["behavior_id"], "completed")
        for _ in range(20):
            self.do("walk")
        self.assertEqual([m for m in self.sent if m["type"] == "short_walk"], [walk])
        self.spatial.set_switches(SWITCHES)
        self.do("walk")
        self.assertEqual(self.sent[-1]["type"], "short_walk")
        self.assertValid()

    def test_a_character_switch_cancels_every_running_behavior(self):
        self.use(Prefer("left"))
        self.do("window_edge")
        self.step(user_speaking=True)  # listen runs beside the hold: no shared channel
        running = [b["behavior_id"] for b in self.spatial.running()]
        self.assertEqual(len(running), 2)
        self.generation = 4
        self.spatial.cancel_all("character_switch")
        self.flush()
        self.assertEqual([(m["behavior_id"], m["reason"], m["turn_generation"]) for m in self.log
                          if m["event"] == "behavior_cancel"], [(b, "character_switch", 4) for b in running])
        self.assertEqual(self.spatial.running(), [])
        self.step()  # the user still speaks: listen is sent again for the new character
        self.assertEqual(self.sent[-1]["type"], "listen")
        self.assertValid()

    def test_a_blocked_receipt_after_a_character_switch_picks_nothing_new(self):
        # control, a blocked receipt of a behavior still running: test_05 (it retargets at once)
        self.use(Prefer("hold_window_edge", "left", "idle", fraction=0.0))
        self.do("window_edge")
        [hold] = self.sent
        self.spatial.cancel_all("character_switch")
        self.assertEqual(self.receipt(hold["behavior_id"], "blocked", "target_gone"), (True, None))
        self.assertEqual(self.sent, [hold])
        self.assertEqual(self.spatial.running(), [])
        self.assertEqual(self.spatial.records[hold["behavior_id"]]["phase"], "blocked")


class UnsupportedTest(SpatialCase):
    def tick(self, wanted=("walk", "idle"), **over):
        """Her routine's next activity at this poll, the first of wanted that may start; what runs completes first."""
        for behavior_id, message in list(self.unity.items()):
            if message["expires_at_ms"] > self.now * 1000:
                self.receipt(behavior_id, "completed")
        self.do(wanted, **over)

    def types(self):
        return [m["type"] for m in self.sent]

    def test_an_unsupported_tick_type_is_not_chosen_again_until_a_character_switch(self):
        self.unsupported = {"short_walk"}
        self.tick()
        self.assertEqual(self.receipts(self.ids()[0]), [("rejected", "unsupported")])
        for _ in range(50):
            self.tick()
        self.assertEqual(len(self.sent), 51)
        self.assertNotIn("short_walk", self.types()[1:])
        self.assertEqual(self.spatial.diag()["unsupported"], {"short_walk@step": 50})  # seconds since its answer
        self.now += 7200
        self.tick()
        self.assertNotIn("short_walk", self.types()[1:], "however long")
        self.unsupported = set()
        self.spatial.cancel_all("character_switch")
        self.tick()
        self.assertEqual(self.types()[-1], "short_walk")
        self.assertValid()

    def test_a_lost_connection_ends_the_unsupported_period(self):
        self.unsupported = {"short_walk"}
        self.tick()
        self.tick()
        self.assertEqual(self.types(), ["short_walk", "idle"])
        self.unsupported = set()  # another Avatar
        self.receipt(self.ids()[-1], "cancelled", "connection_lost")
        self.tick()
        self.assertEqual(self.types()[-1], "short_walk")
        self.assertEqual(self.spatial.diag()["unsupported"], {})
        self.assertValid()

    def test_a_renderer_that_connects_again_is_asked_afresh(self):
        caps = {"short_walk": None, "idle": None}
        self.spatial.set_capabilities("aster", caps)
        self.unsupported = {"short_walk"}
        self.tick()
        self.tick()  # her idle completes at the next tick: nothing open for a connection_lost
        self.assertEqual(self.types(), ["short_walk", "idle"])
        self.unsupported = set()  # the renderer that connects next runs it
        self.spatial.set_capabilities("aster", caps)  # its report: the same table
        self.tick()
        self.assertEqual(self.types()[-1], "short_walk")
        self.assertValid()

    def test_a_rejected_window_sit_keeps_floor_sits(self):
        self.unsupported = {"sit@window"}
        self.use(Prefer("window"))
        self.tick("quiet_sit")
        self.tick("quiet_sit")  # the still variant got rejected: the plain sit on the window
        self.assertEqual([(m["type"], m["target"], m.get("variant")) for m in self.sent],
                         [("sit", window(101), "still"), ("sit", window(101), None)])
        self.assertEqual([self.receipts(b) for b in self.ids()], [[("rejected", "unsupported")]] * 2)
        for _ in range(50):
            self.tick("quiet_sit")
        sits = [m["target"] for m in self.sent[2:] if m["type"] == "sit"]
        self.assertIn(None, sits)
        self.assertEqual(set(map(json.dumps, sits)), {"null"})
        self.assertEqual(self.spatial.diag()["unsupported"], {"sit@window/still": 51, "sit@window": 50})
        self.unsupported = set()
        self.spatial.cancel_all("character_switch")
        self.tick("quiet_sit")
        self.assertEqual((self.sent[-1]["type"], self.sent[-1]["target"]), ("sit", window(101)))
        self.assertValid()

    def test_an_unsupported_event_type_is_not_sent_for_the_next_events(self):
        self.unsupported = {"attend_session"}
        self.step(session="codex:B", state="awaiting_approval", needs_user=True, related=["codex:B"], window_id=3101)
        self.step(state="error", needs_user=True)
        self.step(session="claude:A", state="done", related=["claude:A"], window_id=3202)
        self.assertEqual(self.types(), ["attend_session"])
        self.step(typing=True)  # another event type is still sent
        self.assertEqual(self.types(), ["attend_session", "accompany"])
        self.assertValid()

    def test_a_type_the_report_rules_out_is_held_back_by_spatials_answer_alone_also_after_forget(self):
        self.spatial.set_capabilities("demo", {"attend_session": "unavailable"})
        self.step(session="codex:B", state="awaiting_approval", needs_user=True, related=["codex:B"], window_id=3101)
        self.spatial.director.forget()  # what she proposed starts over, as after the user's play
        self.step(state="error", needs_user=True)
        self.assertEqual(self.types(), [])
        self.assertEqual(self.spatial.diag()["refused"], {})
        self.assertEqual([scope for scope in self.spatial.director._latched if scope[0] == "unsupported"], [])

    def test_busy_and_stale_rejections_leave_the_type_choosable(self):
        self.tick()
        self.receipt(self.ids()[-1], "rejected", "busy")
        self.now += spatial.BUSY_FOR  # without a body_state no sign that her body came free comes
        self.tick()
        self.receipt(self.ids()[-1], "rejected", "stale")
        self.tick()
        self.assertEqual(self.types(), ["short_walk"] * 3)


class FocusWalkTest(SpatialCase):
    """A focus that moves to another window and stays FOCUS_SETTLE draws one walk toward it."""

    def setUp(self):
        super().setUp()
        self.use(Prefer("idle", fraction=0.0))  # every draw wins
        self.stay(15, window_id=101)  # the first window agentd sees is no change

    def stay(self, seconds, **over):
        self.step(**over)
        for _ in range(seconds - 1):
            self.step()

    def walks(self):
        return [m for m in self.sent if m["type"] == "short_walk"]

    def test_a_settled_focus_change_sends_a_walk_toward_that_window(self):
        self.assertEqual(self.sent, [])
        self.stay(10, window_id=202)
        self.assertEqual(self.sent, [])  # 9 s on 202
        self.step()
        self.assertEqual(self.shape(), [("short_walk", window(202), ("user", "focus_change"), None)])
        walk = self.sent[0]
        self.assertEqual((walk["priority"], walk["channels"], walk["exit"]),
                         (0, ["full_body"], ["user_typing", "user_drag", "speech_start"]))
        self.assertValid()

    def test_a_lost_draw_sends_none(self):
        self.use(Prefer("idle", fraction=self.spatial.director.interaction.focus_walk_probability))
        self.stay(30, window_id=202)
        self.assertEqual(self.sent, [])

    def test_a_focus_that_flips_back_within_10_s_sends_none(self):
        self.stay(5, window_id=202)
        self.stay(30, window_id=101)
        self.assertEqual(self.sent, [])

    def test_one_focus_walk_per_focus_run(self):
        self.stay(11, window_id=202)
        [walk] = self.walks()
        self.receipt(walk["behavior_id"], "completed")
        self.stay(120)
        self.assertEqual(self.walks(), [walk])
        self.use(Prefer("idle", fraction=0.9))  # the next run's draw is lost ...
        self.stay(11, window_id=303)
        self.use(Prefer("idle", fraction=0.0))  # ... and not drawn again
        self.stay(120)
        self.assertEqual(self.walks(), [walk])
        self.stay(11, window_id=202)
        self.assertEqual([m["target"] for m in self.walks()], [window(202), window(202)])
        self.assertValid()

    def test_hold_free_walks_defers_the_focus_walk_until_it_is_off(self):
        self.spatial.set_switches({**SWITCHES, "hold_free_walks": True})
        self.stay(30, window_id=202)
        self.assertEqual(self.walks(), [])
        self.spatial.set_switches(SWITCHES)
        self.step()
        self.assertEqual([m["target"] for m in self.walks()], [window(202)])
        self.assertValid()

    def test_no_focus_walk_while_hidden_fullscreen_typing_or_busy(self):
        for over in ({"window_id": None}, {"window_id": 202, "fullscreen": True}, {"window_id": 202, "typing": True},
                     {"window_id": 202, "meeting": True},
                     *({"window_id": 202, "activity": a} for a in ("gaming", "switching"))):
            with self.subTest(over=over):
                self.setUp()
                if "meeting" in over:  # user_now's meeting, as the server's situation() carries it
                    self.user_now(meeting=True)
                self.stay(30, **{k: v for k, v in over.items() if k != "meeting"})
                self.assertEqual(self.walks(), [])


def local(hour):
    return time.mktime((2026, 10, 19, hour, 0, 0, 0, 0, -1))


class StateTest(SpatialCase):
    """Her own state scales the random tick's gap, weights, intensity and walk gap, inside the rules."""

    def with_state(self, hour, profile=None):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        db = open_store(Path(tmp.name) / "agentd.sqlite")
        self.addCleanup(db.close)
        self.now = local(hour)
        state = CharacterState(db, {"aster": profile}.get, clock=lambda: self.now)
        state.use("aster")
        self.spatial = Spatial(lambda: dict(self.s), self.registry.publish_event, lambda: self.generation, 7,
                               clock=lambda: self.now, rng=self.rng, state=state, routine=self.routine)
        return state

    def walks(self, hour, seed):
        """(random walks, polls she was tired) in an hour; the card's energy_offset -0.3 keeps a night tired while
        sit and idle give energy back."""
        self.setUp()
        state = self.with_state(hour, {"energy_offset": -0.3})
        self.use(random.Random(seed))
        self.live(seed, state)
        tired = 0
        for _ in range(360):
            self.step(10.0)
            tired += state.labels()["energy"] in ("sleepy", "very_sleepy")
        self.assertValid()
        return sum(m["type"] == "short_walk" and m["trigger"]["source"] == "tick" for m in self.sent), tired

    def test_a_tired_night_walks_at_most_half_as_often(self):
        night = [self.walks(2, seed) for seed in range(6)]
        day = [self.walks(14, seed) for seed in range(6)]
        self.assertGreater(sum(t for _, t in night), 0.8 * 6 * 360)  # control: the night is a tired one
        self.assertEqual(sum(t for _, t in day), 0)
        self.assertGreater(sum(w for w, _ in day), 0)
        self.assertLessEqual(sum(w for w, _ in night), sum(w for w, _ in day) / 2)

    def test_the_typing_cap_wins_over_a_lively_state(self):
        for seed in range(5):
            with self.subTest(seed=seed):
                self.setUp()
                state = self.with_state(12)
                self.assertEqual(state.labels()["energy"], "lively")
                self.use(random.Random(seed))
                self.live(seed, state)
                self.s["typing"] = True
                for _ in range(300):
                    self.step(1.0)
                types = [m["type"] for m in self.sent]
                self.assertTrue(any(m["trigger"]["source"] == "tick" for m in self.sent))  # control: ticks did happen
                self.assertFalse(set(types) & set(c1.MOVING))
                self.assertTrue(all(m["intensity"] <= c1.TYPING_MAX for m in self.sent))
                self.assertValid()


class ActivityTest(SpatialCase):
    """The random tick follows the ActivityContext activity."""

    with_state = StateTest.with_state

    def test_switching_and_meeting_suppress_the_tick(self):
        for activity in ("switching", "meeting"):
            with self.subTest(activity=activity):
                self.setUp()
                if activity == "meeting":  # user_now's meeting, as the server's situation() carries it
                    self.user_now(meeting=True)
                else:
                    self.s["activity"] = activity
                self.do("idle")
                self.assertEqual(self.sent, [])
                self.user_over = {}
                self.step(ROUND, activity=None)  # the next round ticks as usual
                self.assertEqual([m["trigger"]["source"] for m in self.sent], ["tick"])
                self.assertValid()

    def test_reading_prefers_observe_window(self):
        for state in (False, True):
            with self.subTest(state=state):
                self.setUp()
                if state:
                    self.with_state(12)
                self.use(Prefer("idle", fraction=0.0))  # the state's weights would draw idle too
                self.do("walk", activity="reading")
                self.receipt(self.ids()[0], "blocked", "no_room")  # a step with no room goes to her other side
                self.assertEqual(self.shape()[1:], [("short_walk", "step", ("receipt", "blocked:no_room"), None)])
                self.assertNotEqual(self.sent[1]["target"]["side"], self.sent[0]["target"]["side"])
                self.receipt(self.ids()[1], "blocked", "no_room")  # no room on either side: its retarget follows the activity
                self.assertEqual(self.shape()[2:], [("observe", window(101), ("receipt", "blocked:no_room"), None)])
                self.assertValid()


class VariantTest(SpatialCase):
    """A routine sit's variant the renderer rejected falls back to the plain sit; typing starts no sit."""

    def test_unsupported_read_falls_back_to_plain_sit(self):
        self.unsupported = {"sit"}  # the fake renderer has no reading sit
        self.do("read", activity="reading", window_id=None)
        self.assertEqual(self.receipts(self.ids()[0]), [("rejected", "unsupported")])
        self.unsupported = set()
        self.do("read")
        self.assertEqual([(m["type"], m.get("variant", "absent")) for m in self.sent],
                         [("sit", "read"), ("sit", "absent")])
        self.assertValid()

    def test_typing_holds_back_no_sit_where_she_is(self):
        self.do("read", typing=True, activity="reading", window_id=None)
        self.assertEqual([(m["type"], m["target"]) for m in self.sent], [("accompany", None), ("sit", None)])
        self.assertValid()


class PostureTest(SpatialCase):
    """user_now's absence lets her rest; the user's return, typing, speech or a session ends it."""

    def setUp(self):
        super().setUp()
        self.user_now()

    def sits(self):
        return [m for m in self.sent if m["type"] == "sit"]

    def away(self):
        """user_now's absence, begun now."""
        return {"absence": {"id": "1-1", "since": self.now}}

    def test_her_routine_does_not_walk_while_she_rests(self):
        self.now = local(14)
        self.step(0, idle_s=0.0, **self.away())
        self.step(routine.SLEEP_AFTER, idle_s=routine.SLEEP_AFTER)
        [rest] = self.sits()
        self.use(Prefer("window"))
        for _ in range(40):
            self.do(("walk", "window_top"), 5)
        self.assertFalse({m["type"] for m in self.sent} & {"short_walk", "climb_window_top"})
        self.assertIn(rest["behavior_id"], [b["behavior_id"] for b in self.spatial.running()])
        self.assertValid()

    def test_rest_after_away_10_min(self):
        self.step(0, activity="away")
        self.step(routine.SLEEP_AFTER)
        self.assertEqual(self.sits(), [])  # the scene's away is not user_now's absence
        self.step(0, **self.away())
        self.step(routine.SLEEP_AFTER - 1)
        self.assertEqual(self.sits(), [])
        self.step(1)
        [rest] = self.sits()
        self.assertEqual((rest["target"], rest["trigger"], rest["priority"], rest["channels"], "variant" in rest),
                         (None, {"source": "user", "event": "rest"}, 1, ["full_body", "contact"], False))
        self.assertValid()

    def test_rest_at_2330_as_soon_as_the_user_is_away(self):
        for hour, rests in ((23, True), (14, False)):
            with self.subTest(hour=hour):
                self.setUp()
                self.now = local(hour) + 1800
                self.step(0, idle_s=0.0)
                self.step(spatial.QUIET, idle_s=spatial.QUIET)
                self.assertEqual(self.sits(), [], "a quiet desk is not an absence")
                self.step(1, idle_s=spatial.QUIET + 1, **self.away())
                self.assertEqual([m["trigger"]["event"] for m in self.sits()], ["rest"] if rests else [])
                if rests:  # the checker wants at least one message
                    self.assertValid()

    def test_rest_ends_on_input_speech_or_session(self):
        # condition None: the typing accompany replaces it (it ends on user_typing)
        for wake, condition in (({"absence": None}, "user_typing"),
                                ({"typing": True}, None), ({"user_speaking": True}, "speech_start"),
                                ({"session": "codex:A", "state": "thinking"}, "session_state")):
            with self.subTest(wake=wake):
                self.setUp()
                self.now = local(14)
                self.step(0, idle_s=0.0, **self.away())
                self.step(routine.SLEEP_AFTER, idle_s=routine.SLEEP_AFTER)
                [rest] = self.sits()
                self.step(1, **wake)
                if condition is None:
                    self.assertEqual(self.sent[-1]["replaces"], rest["behavior_id"])
                else:
                    self.assertIn((rest["behavior_id"], "exit", condition), self.cancels())
                self.step(1)
                self.assertEqual(self.sits(), [rest])
                self.assertNotIn(rest["behavior_id"], [b["behavior_id"] for b in self.spatial.running()])
                self.assertValid()

    def test_rest_variant_only_when_the_host_says_so(self):
        for caps, variant in ((None, None), ({"sit": None, "sit/rest": "no rest pool"}, None),
                              ({"sit": None, "sit/rest": None}, "rest")):
            with self.subTest(caps=caps):
                self.setUp()
                if caps is not None:
                    self.spatial.set_capabilities("aster", caps)
                self.step(0, **self.away())
                self.step(routine.SLEEP_AFTER)
                self.assertEqual([m.get("variant") for m in self.sits()], [variant])


class RunTest(SpatialCase):
    """run() polls every POLL, and at once after wake()."""

    def start(self, poll):
        polled, stop = threading.Event(), threading.Event()
        self.spatial.poll = polled.set
        patcher = unittest.mock.patch.object(spatial, "POLL", poll)
        patcher.start()
        self.addCleanup(patcher.stop)
        loop = threading.Thread(target=self.spatial.run, args=(stop,), daemon=True)
        loop.start()
        self.addCleanup(loop.join, 1)
        self.addCleanup(self.spatial.wake)
        self.addCleanup(stop.set)
        return polled

    def test_wake_polls_long_before_poll_and_only_once(self):
        polled = self.start(30.0)
        time.sleep(0.05)  # the loop waits
        self.spatial.wake()
        self.assertTrue(polled.wait(0.2))
        polled.clear()
        self.assertFalse(polled.wait(0.2))

    def test_without_wake_it_polls_every_poll(self):
        polled = self.start(0.05)
        for _ in range(3):
            self.assertTrue(polled.wait(1))
            polled.clear()


class ReceiptTest(SpatialCase):
    def test_unknown_after_terminal_and_stale(self):
        self.do("idle")
        behavior_id = self.ids()[0]
        self.assertEqual(self.spatial.receipt({"behavior_id": "b-7-99", "phase": "running", "reason": None,
                                               "at_ms": 1, "turn_generation": 3}), (False, "unknown_behavior"))
        self.assertEqual(self.receipt(behavior_id, "completed"), (True, None))
        self.assertEqual(self.spatial.records[behavior_id]["outcome"], "done")
        self.assertEqual(self.spatial.running(), [])
        self.assertEqual(self.spatial.receipt({"behavior_id": behavior_id, "phase": "running", "reason": None,
                                               "at_ms": 2, "turn_generation": 3}), (False, "after_terminal"))
        self.do("idle", ROUND)
        later = self.ids()[-1]
        self.assertEqual(self.spatial.records[later]["behavior"]["turn_generation"], 3)
        self.generation = 4  # a new turn: the behavior lives on and its receipts carry its own generation
        self.assertEqual(self.spatial.receipt({"behavior_id": later, "phase": "running", "reason": None,
                                               "at_ms": 3, "turn_generation": 2}), (False, "stale"))
        self.assertNotEqual(self.spatial.running(), [])
        self.assertEqual(self.spatial.receipt({"behavior_id": later, "phase": "completed", "reason": None,
                                               "at_ms": 4, "turn_generation": 3}), (True, None))
        self.assertEqual(self.spatial.records[later]["outcome"], "done")

    def test_connection_lost_is_lost_neither_done_nor_interrupted(self):
        self.do("window_edge")
        lost = self.ids()[0]
        self.assertEqual(self.receipt(lost, "cancelled", "connection_lost"), (True, None))
        self.assertEqual(self.spatial.records[lost]["outcome"], "lost")
        self.assertEqual(self.spatial.running(), [])  # a reconnect's snapshot does not resume it (fixture 10)
        self.do("idle", ROUND)
        cut = self.ids()[-1]
        self.receipt(cut, "cancelled")
        self.assertEqual(self.spatial.records[cut]["outcome"], "interrupted")
        self.assertEqual(self.spatial.last_receipt["phase"], "cancelled")
        self.assertValid()

    def test_a_behavior_no_renderer_answered_ends_when_one_connects_and_her_routine_goes_on(self):
        answer, self.flush = self.flush, lambda: None  # no renderer yet, or it died: what goes out reaches none
        self.do("walk")
        [walk] = self.spatial.active
        self.step(30)
        self.assertIn(walk, self.spatial.active)  # its lifetime is minutes
        self.spatial.set_capabilities("aster", {"short_walk": None})  # a renderer connects
        self.assertNotIn(walk, self.spatial.active)
        unheard = [m for m in self.registry.intents_since(self.seen) if "event" in m]
        self.assertEqual([(m["event"], m["behavior_id"], m.get("reason")) for m in unheard],
                         [("behavior", walk, None), ("behavior_cancel", walk, "expired")])
        self.seen, self.flush = unheard[-1]["seq"], answer  # the new renderer hears only what comes from now on
        self.do("walk")
        self.assertEqual(self.shape()[-1][:3], ("short_walk", "step", ("tick", "routine:walk")))
        self.assertEqual(self.receipts(self.ids()[-1]), [("prepared", None), ("running", None)])

    def test_only_the_last_64_behaviors_that_ended_are_kept(self):
        for _ in range(70):
            self.do("idle", 150)  # each idle runs out as the next starts
        self.assertEqual(len(self.spatial.records) - len(self.spatial.active), spatial.KEPT)
        self.assertEqual(self.spatial.receipt({"behavior_id": "b-7-1", "phase": "running", "reason": None,
                                               "at_ms": 1, "turn_generation": 3}), (False, "unknown_behavior"))

    def observes(self, count):
        for _ in range(count):
            self.assertTrue(self.spatial.offer(spatial._spec("observe", window(101), "tick", None, 0, director.EYES,
                                                             (), 0.5, 600.0))[0])
            self.flush()

    def test_a_behavior_that_runs_past_kept_other_dispatches_keeps_its_trace_and_is_restored_after_a_rejection(self):
        sit = spatial._spec("sit", None, "tick", "routine:tea", 0, director.POSTURE, ("user_drag",), 0.3, 600.0)
        self.assertEqual(self.spatial.offer(sit), (True, None))
        self.flush()
        sit = self.sent[-1]["behavior_id"]
        self.observes(spatial.KEPT + 2)
        self.assertIsNotNone(self.spatial.receipt_trace(sit))
        self.busy = {"short_walk"}  # the renderer does not let the walk take her out of the sit
        walk = spatial._spec("short_walk", STEP, "user", "test", 0, ("full_body",), ("user_drag",), 0.5, 60.0)
        self.assertEqual(self.spatial.offer(walk), (True, None))
        self.flush()
        self.assertEqual(self.receipts(self.sent[-1]["behavior_id"]), [("rejected", "busy")])
        self.assertIn(sit, self.spatial.active)
        self.assertValid()


def perform(generation):
    """A Performer's game action as it hands it to Spatial.offer."""
    return {"behavior_id": "b-ga-0123456789abcdef", "type": "perform", "target": None,
            "trigger": {"source": "agent", "event": None}, "display_session": None, "turn_id": None,
            "turn_generation": generation, "priority": 1, "expires_at_ms": int((T0 + 60) * 1000), "intensity": 1.0,
            "channels": ["full_body"], "exit": [], "trace_id": "trace-1",
            "action": {"id": "dialog_single_wave1", "length_s": 2.0}}


class ObserveRoutine:
    """A routine that picks an observe whenever one may start."""

    def advance(self, now, sitting, away=False, rate=1.0, typing=False):
        pass

    def urge_nod(self):
        return False

    def doing(self, now):
        return None

    def end(self, now, name):
        pass

    def withdraw(self, name):
        pass

    def wants(self, now, name):
        return False

    def choose(self, now, kinds, context):
        return ("look", types.SimpleNamespace(kind="observe", variant=None), 60.0) if "observe" in kinds else None


class AdmitTest(SpatialCase):
    """Every proposal passes Spatial.admit before _send touches a channel; a refused one cancels nothing."""

    def setUp(self):
        super().setUp()
        self.stage = "normal"
        self.spatial.stage = lambda: self.stage

    def propose(self, spec):
        self.spatial.offer(spec)
        self.flush()

    def test_a_lower_priority_tick_never_cancels_a_running_listen(self):
        self.step(user_speaking=True)
        [listen] = self.sent
        self.assertEqual((listen["type"], listen["priority"]), ("listen", 2))
        tick = spatial._spec("observe", window(101), "tick", None, 0, director.EYES, ("focus_change",), 0.5, 30.0)
        self.propose(tick)
        self.assertEqual(self.cancels(), [])
        self.assertEqual(self.sent, [listen])
        self.assertEqual([b["behavior_id"] for b in self.spatial.running()], [listen["behavior_id"]])
        self.assertEqual(self.spatial.diag()["refused"], {"busy": 1})
        self.assertEqual(self.spatial.admit(tick, dict(self.s), self.now), (False, "busy"))
        self.assertValid()

    def test_offstage_renews_a_running_sit(self):
        self.now = local(14)
        self.user_now()
        self.step(0, idle_s=0.0, absence={"id": "1-1", "since": self.now})
        self.step(routine.SLEEP_AFTER, idle_s=routine.SLEEP_AFTER)
        [sit] = self.sent
        self.assertEqual((sit["type"], sit["target"], sit["trigger"]["event"]), ("sit", None, "rest"))
        self.stage = "offstage"
        self.step(600 - director.RENEW + 1)
        self.assertEqual(self.shape()[1:], [("sit", None, ("user", "rest"), sit["behavior_id"])])
        self.assertEqual(self.cancels(), [])
        self.assertValid()

    def test_quiet_admits_task_behaviors_on_the_head_only(self):
        self.stage = "quiet"
        self.step(session="claude:A", state="thinking")
        [accompany] = self.sent
        self.assertEqual((accompany["type"], accompany["channels"]), ("accompany", ["eyes", "head"]))
        self.assertEqual(self.spatial.offer(perform(3)), (False, "stage"))  # a task's game action takes the full body
        self.flush()
        self.assertEqual(self.sent, [accompany])
        self.assertEqual(self.spatial.diag()["refused"], {"stage": 1})
        self.assertValid()

    def test_while_she_speaks_seated_only_head_channels_are_admitted(self):
        self.do("quiet_sit")
        [sit] = self.sent
        self.step(speaking=True, line_id="l-1")
        think = self.sent[-1]
        self.assertEqual((think["type"], think["channels"]), ("think", ["eyes", "head"]))
        body = {**spatial._spec("perform", None, "agent", None, 1, ("full_body",), (), 1.0, 5.0),
                "action": {"id": "dialog_single_wave1", "length_s": 2.0}}
        self.propose(body)
        self.assertEqual(self.sent, [sit, think])
        self.assertEqual(self.cancels(), [])
        self.assertEqual(self.spatial.diag()["refused"], {"posture": 1})

    def test_while_she_speaks_in_a_seat_the_renderer_took_her_body_stays_seated(self):
        self.spatial.body_report({**BODY, "rev": 1, "holder": "window_seat"})
        body = {**spatial._spec("perform", None, "agent", None, 1, ("full_body",), (), 1.0, 5.0),
                "action": {"id": "dialog_single_wave1", "length_s": 2.0}}
        self.assertEqual(self.spatial.admit(body, dict(self.s, speaking=True), self.now), (False, "posture"))


EDGE = {"kind": "edge", "side": "nearest"}


class QuietEdgeTest(SpatialCase):
    """Entering the quiet stage walks her once to the nearest free edge, where she stays until quiet ends."""

    def setUp(self):
        super().setUp()
        self.stage = "normal"
        self.spatial.stage = lambda: self.stage

    def enter(self, stage="quiet"):
        self.stage = stage
        self.spatial.stage_event(f"stage.{stage}")

    def edge_walks(self):
        return [m for m in self.sent if m["type"] == "short_walk" and m["target"] == EDGE]

    def test_entering_quiet_sends_one_walk_to_the_nearest_edge(self):
        self.enter()
        self.assertTrue(self.spatial.diag()["edge_pending"])
        self.step()
        [walk] = self.sent
        self.assertEqual((walk["type"], walk["target"], walk["trigger"]["source"], walk["priority"],
                          walk["channels"], walk["exit"]),
                         ("short_walk", EDGE, "decision", 0, ["full_body"], ["user_drag"]))
        for _ in range(5):
            self.step()
        self.assertEqual(self.sent, [walk])
        self.assertEqual(self.spatial.diag()["edge_pending"], False)
        self.assertValid()

    def test_after_the_walk_she_is_parked_until_quiet_ends(self):
        self.use(Prefer(fraction=0.0))
        self.enter()
        self.step()
        [walk] = self.sent
        self.receipt(walk["behavior_id"], "completed")
        self.assertTrue(self.spatial.diag()["parked"])
        for _ in range(3):
            self.do(("walk", "window_top", "window_edge"), ROUND * 2)
        self.assertFalse([m for m in self.sent[1:] if m["type"] in ("short_walk", "climb_window_top",
                                                                    "hold_window_edge")])
        self.enter("normal")
        self.assertFalse(self.spatial.diag()["parked"])
        self.spatial.director._waiting = None
        self.do("walk")
        self.assertEqual(self.sent[-1]["type"], "short_walk")
        self.assertNotEqual(self.sent[-1]["target"], EDGE)  # leaving quiet does not walk her back
        self.assertValid()

    def test_a_drag_during_the_walk_parks_her_too(self):
        self.enter()
        self.step()
        [walk] = self.sent
        self.receipt(walk["behavior_id"], "cancelled", "user_drag")
        self.assertTrue(self.spatial.diag()["parked"])
        self.step()
        self.assertEqual(self.sent, [walk])

    def test_a_second_quiet_entry_walks_again(self):
        self.enter()
        self.step()
        self.receipt(self.sent[0]["behavior_id"], "completed")
        self.enter("normal")
        self.step()
        self.enter()
        self.step()
        self.assertEqual(len(self.edge_walks()), 2)
        self.assertValid()

    def test_while_the_user_types_the_walk_waits_until_typing_has_been_off_for_a_while(self):
        self.s["typing"] = True
        self.step()
        self.enter()
        for _ in range(3):
            self.step()
        self.assertEqual(self.edge_walks(), [])
        self.assertTrue(self.spatial.diag()["edge_pending"])
        self.step(typing=False)
        self.step(1.0)  # typing off 1 s
        self.assertEqual(self.edge_walks(), [])
        self.step(1.0)  # 2 s: past the give-way pause
        self.assertEqual(len(self.edge_walks()), 1)
        self.assertNotIn("typing", self.spatial.diag()["refused"])
        self.assertValid()

    def test_seated_she_does_not_walk_and_is_parked(self):
        self.do("quiet_sit")
        [sit] = self.sent
        self.assertEqual(sit["type"], "sit")
        self.enter()
        self.step()
        self.assertEqual(self.sent, [sit])
        self.assertEqual((self.spatial.diag()["parked"], self.spatial.diag()["edge_pending"]), (True, False))

    def test_stay_in_place_sends_nothing_and_parks(self):
        self.spatial.set_switches({**SWITCHES, "stay_in_place": True})
        self.enter()
        self.step()
        self.assertEqual(self.sent, [])
        self.assertTrue(self.spatial.diag()["parked"])

    def test_hold_free_walks_does_not_hold_the_edge_walk(self):
        self.spatial.set_switches({**SWITCHES, "hold_free_walks": True})
        self.enter()
        for _ in range(3):
            self.step()
        self.assertEqual(len(self.edge_walks()), 1)
        self.assertEqual(self.spatial.diag()["edge_pending"], False)
        self.assertValid()

    def test_each_reason_the_edge_walk_is_not_sent_is_traced_once_per_quiet_segment(self):
        written = []
        self.spatial.lane = MotionLane(lambda kind, trace_id, causation_id=None, attrs=None: written.append(
            (kind, attrs)) or f"e-{len(written)}")

        def untaken():
            return [a["reason"] for k, a in written if k == "behavior.refused" and a["behavior_type"] == "short_walk"
                    and a["trigger_event"] == "stage_quiet"]
        self.do("quiet_sit")
        self.enter()
        for _ in range(3):
            self.step()
        self.assertEqual(untaken(), ["seated"])
        self.enter("normal")
        self.receipt(self.sent[0]["behavior_id"], "cancelled", "user_drag")
        self.spatial.set_switches({**SWITCHES, "stay_in_place": True})
        self.enter()
        for _ in range(3):
            self.step()
        self.assertEqual(untaken(), ["seated", "switch_off"])
        self.assertEqual(self.edge_walks(), [])

    def test_an_unsupported_edge_parks_her_and_the_next_entry_sends_nothing(self):
        self.unsupported.add("short_walk@edge")
        self.enter()
        self.step()
        self.assertEqual(self.receipts(self.sent[0]["behavior_id"]), [("rejected", "unsupported")])
        self.assertTrue(self.spatial.diag()["parked"])
        self.enter("normal")
        self.enter()
        self.step()
        self.assertEqual(len(self.edge_walks()), 1)
        self.assertTrue(self.spatial.diag()["parked"])

class ServerCase(unittest.TestCase):
    def setUp(self):
        self.server = AgentdServer(("127.0.0.1", 0), HOOK, UI, events_token=EVENTS)
        self.port = self.server.server_port
        self.thread = support.serve_in_thread(self.server)
        self.server.spatial.observe = lambda: situation()
        self.server.spatial.director.rng = Prefer("idle")
        self.server.spatial.director.routine = Quiet()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(2)

    request = support.request

    def snapshot(self):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        conn.request("GET", "/events", headers={"Authorization": f"Bearer {EVENTS}"})
        response = conn.getresponse()
        self.assertEqual(response.fp.readline().decode(), "event: snapshot\n")
        data = json.loads(response.fp.readline().decode()[len("data: "):])
        conn.close()
        return data


class SituationServerTest(ServerCase):
    def test_voicing_is_the_relay_with_audio_in_flight(self):
        class Relay:
            playing = False

            def busy(self):
                return self.playing
        self.assertFalse(self.server.spatial_situation()["voicing"])  # no --tts-url
        self.server.speech = relay = Relay()
        self.assertFalse(self.server.spatial_situation()["voicing"])
        relay.playing = True
        self.assertTrue(self.server.spatial_situation()["voicing"])

    def test_voice_started_is_the_turns_first_playback_start(self):
        class Relay:
            turns = {"s-old": "l-0", "s-1": "l-1"}

            def receipt(self, speech_id, state, sample, rate, reason=None):
                return True, None

            def turn_of(self, speech_id):
                return self.turns[speech_id]

            def busy(self):
                return True

            utterance_of = clause_ref = lambda self, speech_id: None
        self.server.speech = Relay()
        self.server._turn_trace = {"turn_id": "l-1", "done": True}
        self.assertFalse(self.server.spatial_situation()["voice_started"])  # requested and streaming, not played
        self.server.playback("s-old", "started", 0, 32000, None)  # an earlier turn's speech
        self.assertFalse(self.server.spatial_situation()["voice_started"])
        self.server.spatial._wake.clear()
        self.server.playback("s-1", "started", 0, 32000, None)
        self.assertTrue(self.server.spatial_situation()["voice_started"])
        self.assertTrue(self.server.spatial._wake.is_set())  # the poll that ends her think runs now
        self.server._turn_trace = {"turn_id": "l-2", "done": True}  # the next turn
        self.assertFalse(self.server.spatial_situation()["voice_started"])


class MotionWakeServerTest(ServerCase):
    def run_spatial(self, skip=lambda: False):
        """Spatial.run on a thread, its motion steps counted: the event set at each step."""
        stepped, stop = threading.Event(), threading.Event()
        self.server.spatial.motion_step = stepped.set
        loop = threading.Thread(target=self.server.spatial.run, args=(stop, skip), daemon=True)
        loop.start()
        self.addCleanup(loop.join, 1)
        self.addCleanup(self.server.spatial.wake)
        self.addCleanup(stop.set)
        return stepped

    def test_showing_her_resumes_the_motion_clock_within_one_wake(self):
        self.server.spatial.avatar_visible = lambda: self.server.avatar["visible"]
        self.server.set_avatar(False, "user")
        stepped = self.run_spatial()
        self.assertFalse(stepped.wait(3 * spatial.MOTION_WAKE))
        self.server.set_avatar(True, "user")
        self.assertTrue(stepped.wait(spatial.MOTION_WAKE))

    def test_skipped_it_runs_no_motion_step(self):
        self.assertFalse(self.run_spatial(skip=lambda: True).wait(3 * spatial.MOTION_WAKE))


class SwitchServerTest(ServerCase):
    def test_put_switches_stores_and_echoes(self):
        changed = {**SWITCHES, "stay_in_place": True}
        self.assertEqual(self.request("PUT", "/behavior/switches", changed), (200, changed))
        self.assertEqual(self.request("GET", "/diag/state")[1]["behavior"]["switches"], changed)

    def test_bad_bodies_are_400_and_no_token_401(self):
        bad = [{k: v for k, v in SWITCHES.items() if k != "stay_in_place"}, {**SWITCHES, "extra": True},
               {**SWITCHES, "stay_in_place": 1}, [True], None]
        for body in bad:
            with self.subTest(body=body):
                self.assertEqual(self.request("PUT", "/behavior/switches", body), (400, {"error": "invalid_switches"}))
        self.assertEqual(self.request("PUT", "/behavior/switches", SWITCHES, token=None)[0], 401)
        self.assertEqual(self.request("PUT", "/behavior/switches", SWITCHES, token=EVENTS)[0], 401)
        self.assertEqual(self.request("GET", "/diag/state")[1]["behavior"]["switches"], SWITCHES)  # the defaults stand


class ReceiptServerTest(ServerCase):
    def test_receipts_answer_and_the_snapshot_carries_the_running_behavior(self):
        self.server.registry.tick()  # the first intent, which the snapshot is made of
        self.server.turn_generation = 3
        self.server.spatial.director.routine.wanted = "idle"
        self.server.spatial.poll()
        snapshot = self.snapshot()
        [behavior] = snapshot["behaviors"]
        self.assertEqual((behavior["type"], behavior["turn_generation"]), ("idle", 3))
        self.assertEqual(c1.check_message({**snapshot, "event": "snapshot"}), [])
        body = {"behavior_id": behavior["behavior_id"], "phase": "running", "reason": None, "at_ms": 1,
                "turn_generation": 3}
        self.assertEqual(self.request("POST", "/behavior/receipts", body), (200, {"applied": True, "why": None}))
        state = self.request("GET", "/diag/state")[1]["behavior"]
        [running] = state["running"]  # every running behavior, as the snapshot's behaviors
        self.assertEqual((running["behavior_id"], running["type"]), (behavior["behavior_id"], "idle"))
        self.assertEqual(self.request("POST", "/behavior/receipts", {**body, "phase": "completed"}),
                         (200, {"applied": True, "why": None}))
        self.assertEqual(self.snapshot()["behaviors"], [])
        state = self.request("GET", "/diag/state")[1]["behavior"]
        self.assertEqual(state["running"], [])
        self.assertEqual((state["last_receipt"]["behavior_id"], state["last_receipt"]["phase"]),
                         (behavior["behavior_id"], "completed"))
        self.assertEqual(self.request("POST", "/behavior/receipts", body),
                         (200, {"applied": False, "why": "after_terminal"}))
        self.assertEqual(self.request("POST", "/behavior/receipts", {**body, "behavior_id": "b-0-0"}),
                         (200, {"applied": False, "why": "unknown_behavior"}))
        published = [i for i in self.server.registry.intents_since(0) if i.get("event") == "behavior"]
        self.assertEqual([i["behavior_id"] for i in published], [behavior["behavior_id"]])

    def test_a_receipt_of_a_behavior_without_a_turn_is_traced_caused_by_its_dispatch(self):
        from traces.trace_store import TraceStore
        db = Path(tempfile.mkdtemp()) / "trace.sqlite3"
        self.addCleanup(shutil.rmtree, db.parent)
        self.server.trace = TraceStore(open_store(db), producer_epoch=self.server.registry.epoch)
        self.addCleanup(self.server.trace.db.close)
        self.server.registry.tick()
        self.server.turn_generation = 3
        self.server.spatial.director.routine.wanted = "idle"
        self.server.spatial.poll()
        [behavior] = self.snapshot()["behaviors"]
        body = {"behavior_id": behavior["behavior_id"], "phase": "running", "reason": None, "at_ms": 1,
                "turn_generation": 3}
        self.assertEqual(self.request("POST", "/behavior/receipts", body), (200, {"applied": True, "why": None}))
        events = [json.loads(raw) for (raw,) in self.server.trace.db.execute(
            "SELECT event FROM trace_events WHERE kind IN ('behavior.dispatched', 'behavior.receipt') ORDER BY id")]
        [dispatched] = [e for e in events if e["kind"] == "behavior.dispatched"
                        and e["attrs"]["behavior_id"] == behavior["behavior_id"]]
        [receipt] = [e for e in events if e["kind"] == "behavior.receipt"]
        self.assertEqual((receipt["trace_id"], receipt["causation_id"]), (dispatched["trace_id"], dispatched["event_id"]))
        rows = self.server.trace.db.execute("SELECT turn_id FROM trace_events WHERE kind = 'behavior.receipt'").fetchall()
        self.assertEqual((rows, self.server.trace_errors), ([(None,)], 0))

    def test_the_snapshot_carries_the_stage_and_a_stage_change_sends_it(self):
        self.assertEqual(self.snapshot()["stage"], {"level": "normal", "revision": 0})
        self.server.spatial.stage = lambda: "quiet"
        seq = self.server.registry.intent_seq
        self.server.spatial.stage_event("stage.quiet")
        [sent] = [i for i in self.server.registry.intents_since(seq) if i["event"] == "snapshot"]
        self.assertEqual(sent["stage"], {"level": "quiet", "revision": 1})
        self.assertEqual(c1.check_message(sent), [])
        self.assertEqual(self.snapshot()["stage"], {"level": "quiet", "revision": 1})

    def test_bad_receipts_are_400_and_no_token_401(self):
        good = {"behavior_id": "b-1-1", "phase": "running", "reason": None, "at_ms": 1, "turn_generation": 0}
        for body in ({**good, "phase": "walking"}, {**good, "phase": "blocked", "reason": None},
                     {**good, "phase": "running", "reason": "connection_lost"}, {**good, "at_ms": "1"}, [good]):
            with self.subTest(body=body):
                self.assertEqual(self.request("POST", "/behavior/receipts", body), (400, {"error": "invalid_receipt"}))
        self.assertEqual(self.request("POST", "/behavior/receipts", good, token=None)[0], 401)

class MotionLaneServerTest(ServerCase):
    """The motion lane in the T1 trace: what made her do what, each event pointing at its cause."""

    def setUp(self):
        super().setUp()
        from traces.trace_store import TraceStore
        db = Path(tempfile.mkdtemp()) / "trace.sqlite3"
        self.addCleanup(shutil.rmtree, db.parent)
        self.server.trace = TraceStore(open_store(db), producer_epoch=self.server.registry.epoch)
        self.addCleanup(self.server.trace.db.close)

    def events(self, *kinds):
        rows = self.server.trace.db.execute("SELECT event FROM trace_events ORDER BY id").fetchall()
        return [e for e in map(lambda row: json.loads(row[0]), rows) if not kinds or e["kind"] in kinds]

    def test_a_refused_proposal_writes_behavior_refused(self):
        self.server.spatial.stage = lambda: "offstage"
        walk = spatial._spec("short_walk", STEP, "tick", None, 0, ("full_body",), ("user_drag",), 0.5, 60.0)
        self.assertEqual(self.server.spatial.offer(walk), (False, "stage"))
        [refused] = self.events("behavior.refused")
        self.assertEqual(refused["attrs"], {"behavior_type": "short_walk", "trigger_source": "tick",
                                            "trigger_event": None, "priority": 0, "channels": ["full_body"],
                                            "reason": "stage"})
        self.assertEqual((refused["causation_id"], self.server.trace_errors), (None, 0))

    def test_the_lane_s_events_are_stored_valid_from_the_user_s_signal_to_the_renderer_s_answer(self):
        from traces.trace_format import validate_stream
        self.server.user_now.coarse({"ts": time.time(), "idle_s": 0, "mic_active": True})
        self.server.spatial.use_motion(MotionChooser(PACK))
        self.server.spatial.motion_step()
        [loop] = [r["behavior"] for r in self.server.spatial.active.values()]
        self.server.spatial.motion({"kind": "clause", "intent": "explain"})
        self.server.spatial.motion_state({"behavior_id": loop["behavior_id"], "origin": "agent", "phase": "started",
                                          "resting": True, "busy": False, "clip": "base_loop"})
        self.server.spatial.motion_state({"behavior_id": None, "origin": "local", "phase": "started",
                                          "resting": False, "busy": True, "clip": "wave"})
        events = self.events()
        self.assertEqual(self.server.trace_errors, 0)
        self.assertEqual(validate_stream(events), [])
        self.assertEqual({e["kind"] for e in events},
                         {"signal.changed", "stage.changed", "motion.chosen", "behavior.dispatched", "motion.state"})
        stage = next(e for e in events if e["kind"] == "stage.changed")
        self.assertEqual(stage["attrs"], {"from": "normal", "to": "quiet", "revision": 1})

    def test_a_started_clip_is_traced_and_the_daily_brief_counts_it(self):
        from personal.brief_day import _traces
        self.server.spatial.use_motion(MotionChooser(PACK))
        self.server.spatial.motion_step()
        [loop] = [r["behavior"] for r in self.server.spatial.active.values()]
        started = {"behavior_id": loop["behavior_id"], "origin": "agent", "phase": "started", "resting": True,
                   "busy": False, "clip": "base_loop"}
        local = {"behavior_id": None, "origin": "local", "phase": "started", "resting": False, "busy": True,
                 "clip": "wave"}
        for body in (started, {**started, "phase": "cycle_end"}, local):
            self.assertEqual(self.request("POST", "/behavior/motion_state", body), (204, None))
        motions = self.events("motion.started")
        self.assertEqual([e["attrs"] for e in motions], [{"behavior_id": loop["behavior_id"], "clip": "base_loop"},
                                                         {"behavior_id": None, "clip": "wave"}])
        [dispatched] = [e for e in self.events("behavior.dispatched")
                        if e["attrs"]["behavior_id"] == loop["behavior_id"]]
        self.assertEqual((motions[0]["trace_id"], motions[0]["causation_id"]),
                         (dispatched["trace_id"], dispatched["event_id"]))
        self.assertEqual(self.server.trace_errors, 0)
        now = time.time()
        counted, _, _ = _traces(lambda query, params: self.server.trace.db.execute(query, params).fetchall(),
                                {"voice": False, "scr": False, "shot": False}, self.server.spatial,
                                now - 60, now - 60, now + 60, now + 60, lambda *_: None)
        self.assertEqual(dict(counted), {"base_loop": 1, "wave": 1})

    def test_an_ended_clip_is_traced_with_its_length_and_tallied_for_the_daily_brief(self):
        from datetime import date
        from infra import plugins
        from observation.attention import AttentionStore
        from observation.blacklist import Blacklist
        tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, tmp)
        self.server.attention = AttentionStore(tmp / "attention.sqlite", Blacklist(support.deny_blacklist(tmp / "b.json")))
        self.addCleanup(self.server.attention.close)
        switches = unittest.mock.patch.dict(plugins.resolved, daily_brief=True)
        switches.start()
        self.addCleanup(switches.stop)
        clock = [time.time()]
        self.server.spatial.clock = lambda: clock[0]
        wave = {"behavior_id": None, "origin": "local", "phase": "started", "resting": False, "busy": True,
                "clip": "wave"}
        for phase, seconds in (("started", 0), ("cycle_end", 1.0), ("ended", 0.5), ("ended", 1.0),
                               ("started", 3.0), ("rejected", 1.0)):
            clock[0] += seconds
            self.assertEqual(self.request("POST", "/behavior/motion_state", {**wave, "phase": phase}), (204, None))
        [ended] = self.events("motion.ended")
        self.assertEqual((ended["attrs"], ended["duration_ms"]), ({"behavior_id": None, "clip": "wave"}, 1500))
        self.assertEqual(self.server.trace_errors, 0)
        day = date.fromtimestamp(clock[0]).isoformat()
        hours, clips = self.server.attention.rollup(day, day)
        self.assertEqual(clips, {(day, "wave"): (1, 1.5)})
        self.assertEqual(sum(v for (_, _, key), v in hours.items() if key == "her:stand"), 6.5)


class MotionStateServerTest(ServerCase):
    GOOD ={"behavior_id": "b-1-1", "origin": "agent", "phase": "cycle_end", "resting": True, "busy": False,
            "clip": "base_loop"}

    def test_bad_bodies_are_400_and_other_tokens_401_and_reach_nothing(self):
        good = self.GOOD
        user = {**good, "behavior_id": None, "origin": "user", "phase": "started"}
        bad = [{**good, "phase": "running"}, {**good, "behavior_id": None}, {**user, "phase": "cycle_end"},
               {**user, "behavior_id": "b-1-1"}, {**good, "origin": "remote"}, {**good, "behavior_id": ""},
               {**good, "behavior_id": "b" * 65}, {**good, "resting": 1}, {**good, "clip": ""},
               {k: v for k, v in good.items() if k != "clip"}, {**good, "extra": 1}, [good]]
        with unittest.mock.patch.object(self.server.spatial, "motion_state") as motion_state:
            for body in bad:
                with self.subTest(body=body):
                    self.assertEqual(self.request("POST", "/behavior/motion_state", body),
                                     (400, {"error": "invalid_motion_state"}))
            for token in (None, HOOK, EVENTS):
                self.assertEqual(self.request("POST", "/behavior/motion_state", good, token=token)[0], 401)
        motion_state.assert_not_called()


class UnitStateServerTest(ServerCase):
    """POST /behavior/unit_states: a C3 unit_state without v and type, forwarded by the Companion."""
    GOOD = {"behavior_id": "b-u1-1", "phase": "arrived", "at_ms": 1763700000900, "point": [812.5, 344]}

    def test_it_reaches_spatial_and_answers_as_a_receipt(self):
        with unittest.mock.patch.object(self.server.spatial, "unit_state", return_value=(True, None)) as unit_state:
            self.assertEqual(self.request("POST", "/behavior/unit_states", self.GOOD), (200, {"applied": True, "why": None}))
        unit_state.assert_called_once_with(self.GOOD)
        self.assertEqual(self.request("POST", "/behavior/unit_states", {**self.GOOD, "phase": "acted"}),
                         (200, {"applied": False, "why": "unknown_behavior"}))

    def test_bad_bodies_are_400_and_other_tokens_401_and_reach_nothing(self):
        good = self.GOOD
        bad = [{**good, "phase": "returned"}, {**good, "behavior_id": ""}, {**good, "behavior_id": "b" * 65},
               {**good, "at_ms": -1}, {**good, "at_ms": 1.5}, {**good, "at_ms": True}, {**good, "point": [1]},
               {**good, "point": [1, "y"]}, {**good, "point": [1, 2e6]}, {**good, "point": None},
               {k: v for k, v in good.items() if k != "point"}, {**good, "extra": 1}, [good]]
        with unittest.mock.patch.object(self.server.spatial, "unit_state") as unit_state:
            for body in bad:
                with self.subTest(body=body):
                    self.assertEqual(self.request("POST", "/behavior/unit_states", body),
                                     (400, {"error": "invalid_unit_state"}))
            for token in (None, HOOK, EVENTS):
                self.assertEqual(self.request("POST", "/behavior/unit_states", good, token=token)[0], 401)
        unit_state.assert_not_called()


class ConsumedServerTest(ServerCase):
    def test_a_terminal_on_the_quiet_stage_is_listed_in_every_snapshot_and_never_shown(self):
        stage = ["quiet"]
        self.server.spatial.stage = lambda: stage[0]
        registry = self.server.registry
        registry.set_quiet(True)
        now = time.time()
        registry.set_role_focus({"display_session": "role:r1", "state": "done", "priority": 7, "tool_name": None,
                                 "tool_category": None, "expires_at": now + 8, "run_id": "r1",
                                 "conversation_id": "c", "run_generation": 1, "phase": "completed",
                                 "outcome": "succeeded", "intent_override": "celebrate"}, generation=0)
        snapshot = self.snapshot()
        occurrence = snapshot["occurrence_id"]
        self.assertEqual(snapshot["consumed"], [occurrence])
        self.assertNotIn("outcome", snapshot)
        self.assertEqual(c1.check_message({**snapshot, "event": "snapshot"}), [])
        stage[0] = "normal"
        registry.set_quiet(False)
        self.assertNotIn("outcome", registry.intents[-1])
        again = self.snapshot()  # a renderer reconnect
        self.assertEqual((again["consumed"], again["occurrence_id"]), ([occurrence], occurrence))
        self.assertNotIn("outcome", again)
        self.assertEqual(c1.check_message({**again, "event": "snapshot"}), [])

    def test_a_quiet_stage_event_walks_her_to_the_edge(self):
        self.server.spatial.stage = lambda: "quiet"
        self.server.user_event({"revision": 1, "ts": time.time(), "name": "stage.quiet", "data": {}})
        self.server.spatial.poll()
        [walk] = self.snapshot()["behaviors"]
        self.assertEqual((walk["type"], walk["target"]), ("short_walk", EDGE))


class HostCapabilityTest(SpatialCase):
    def test_unavailable_behaviors_are_never_sent_and_the_rest_are(self):
        self.use(random.Random(0))
        self.live(0)
        self.spatial.set_capabilities('aster', {'sit@window': 'no window_top', 'climb_window_top': 'no climb',
                                                'short_walk': None})
        for _ in range(200):
            self.step(ROUND)
        sent = {(m['type'], (m['target'] or {}).get('kind')) for m in self.sent}
        self.assertFalse({('sit', 'window'), ('climb_window_top', 'window')} & sent)
        self.assertTrue({('sit', None), ('short_walk', 'step')} <= sent)
        self.assertEqual(self.spatial.diag()['unsupported'], {})  # filtered up front, not rejected
        self.assertValid()

    def test_a_positive_report_ends_an_unsupported_period_and_a_negative_one_starts_none(self):
        self.unsupported = {'short_walk'}
        self.do('walk')
        self.assertEqual(self.receipts(self.ids()[0]), [('rejected', 'unsupported')])
        self.unsupported = set()
        self.spatial.set_capabilities('aster', {'short_walk': None})
        self.assertEqual(self.spatial.diag()['unsupported'], {})
        self.do('walk')
        self.assertEqual(self.sent[-1]['type'], 'short_walk')
        self.spatial.set_capabilities('birch', {'short_walk': 'no gait'})
        self.receipt(self.ids()[-1], 'completed')
        self.do(('walk', 'idle'))
        self.assertNotEqual(self.sent[-1]['type'], 'short_walk')
        self.spatial.cancel_all('character_switch')
        self.assertIsNone(self.spatial.diag()['capabilities'])
        self.assertValid()

    def test_session_event_path_obeys_capability_report(self):
        self.spatial.set_capabilities('birch', {'attend_session': 'no turn roots'})
        self.step(session='codex:B', state='awaiting_approval', needs_user=True, related=['codex:B'], window_id=3101)
        self.assertNotIn('attend_session', [m['type'] for m in self.sent])
        self.spatial.set_capabilities('aster', {'attend_session': None})
        self.step()
        self.assertIn('attend_session', [m['type'] for m in self.sent])

    def test_a_room_report_rules_out_her_walks_and_the_ground_sit_whatever_the_places(self):
        # hc_capability_room_keys: in a room the renderer gives short_walk and sit a reason, here with a floor seat and free sides.
        self.use(random.Random(0))
        self.live(0)
        room = '房间场景下不可用'
        self.spatial.set_capabilities('aster', {key: room for key in ('short_walk', 'sit', 'sit@window', 'hold_window_edge', 'climb_window_top')})
        self.spatial.body_report({**BODY, 'places': {**BODY['places'], 'floor_seat': True,
                                                     'walk': {'left_pt': 0, 'right_pt': 1000, 'free_left': 400, 'free_right': 400}}})
        for _ in range(200):
            self.step(ROUND)
        stage = ['quiet']
        self.spatial.stage = lambda: stage[0]
        self.spatial.stage_event('stage.quiet')
        self.step()
        self.assertTrue(self.sent)
        self.assertFalse([m for m in self.sent if m['type'] in ('short_walk', 'sit', 'hold_window_edge', 'climb_window_top')])
        self.assertTrue(self.spatial.diag()['parked'])  # the quiet stage's edge walk: unsupported, not sent
        self.assertEqual(self.spatial.diag()['unsupported'], {})
        self.assertValid()

class CapabilityServerTest(ServerCase):
    def test_loaded_character_report_auth_validation_and_scope(self):
        path = '/behavior/capabilities'
        body = {'character_id': self.server.character, 'capabilities': {'short_walk': None, 'sit@window': 'no window_top'}}
        self.assertEqual(self.request('PUT', path, body, token=HOOK)[0], 401)
        self.assertEqual(self.request('PUT', path, body)[0], 200)
        self.assertEqual(self.server.spatial.diag()['capabilities'], body['capabilities'])
        status, state = self.request('GET', '/diag/state')
        self.assertEqual(status, 200)
        self.assertEqual(state['behavior']['capabilities'], body['capabilities'])
        self.assertEqual(state['behavior']['capability_character'], self.server.character)
        recorded = []
        self.server.errors = ErrorLog(recorded.append)
        self.assertEqual(self.request('PUT', path, {**body, 'character_id': 'old-character'}),
                         (409, {'error': 'character_changed'}))
        self.assertEqual(recorded, [], 'a report for another character is no agentd error')
        for caps in ({'short_walk': False}, {'unknown': None}, {'short_walk': ''}, {'short_walk': 'a' * 513}):
            self.assertEqual(self.request('PUT', path, {**body, 'capabilities': caps})[0], 400)

    def test_the_hosts_whole_table_is_accepted(self):
        # Every key a renderer reports: gaze, sit variants and chain performs included.
        caps = {'short_walk': None, 'face': None, 'auto_facing': None, 'observe': None, 'attend_session': None,
                'attend_session@user': None, 'sit': None, 'sit/rest': None, 'sit@window': None, 'hold_window_edge': None,
                'fullscreen_give_way': None, 'climb_window_top': 'no climb clips', 'perform': None,
                'perform/chain': None, 'sit/read': None, 'sit/tea': '当前角色的坐姿没有 tea 变体'}
        body = {'character_id': self.server.character, 'capabilities': caps}
        self.assertEqual(self.request('PUT', '/behavior/capabilities', body)[0], 200)
        self.assertEqual(self.server.spatial.diag()['capabilities'], caps)

    def test_a_report_that_races_a_switch_does_not_outlive_it(self):
        spatial, committed, replies = self.server.spatial, threading.Event(), []
        body = {'character_id': self.server.character, 'capabilities': {'perform': None, 'perform/chain': None}}
        real = spatial.set_capabilities
        def late(character, caps):
            committed.wait(5)
            return real(character, caps)
        with unittest.mock.patch.object(spatial, 'set_capabilities', side_effect=late):
            with self.server._switch_lock:  # a switch commits under it
                worker = threading.Thread(target=lambda: replies.append(self.request('PUT', '/behavior/capabilities', body)[0]))
                worker.start(); worker.join(0.3)
                self.server.character = 'other'; spatial.cancel_all('character_switch')
            committed.set(); worker.join(5)
        self.assertEqual(replies, [409])
        self.assertIsNone(spatial.diag()['capabilities'])


PACK = Path(__file__).resolve().parent / "fixtures" / "motion-chooser" / "demo"  # a runtime character directory


def role(state):
    """A role focus row in `state`, as the character agent sets it."""
    done = state == "done"
    return {"display_session": "role:r1", "state": state, "priority": 7 if done else 4, "tool_name": None,
            "tool_category": None, "expires_at": time.time() + 600, "run_id": "r1", "conversation_id": "c",
            "run_generation": 1, "phase": "completed" if done else "running",
            **({"outcome": "succeeded"} if done else {})}


class ChooserTest(SpatialCase):
    """Spatial owns the demo pack's chooser: each choice reaches the fake renderer as a perform through admit."""

    def setUp(self):
        super().setUp()
        self.stage = "normal"
        self.spatial.stage = lambda: self.stage
        self.registry.consumed = self.spatial.consumed
        self.registry.on_intent = self.spatial.motion_intent
        self.at = {}  # behavior_id -> clock time the fake renderer got it
        self.spatial.use_motion(MotionChooser(PACK))

    def flush(self):
        SpatialCase.flush(self)
        for message in self.sent:
            self.at.setdefault(message["behavior_id"], self.now)

    def run_clock(self, seconds):
        """The motion clock's wakes over `seconds`."""
        for _ in range(round(seconds / spatial.MOTION_WAKE)):
            self.now += spatial.MOTION_WAKE
            self.spatial.motion_step()
            self.flush()

    def performs(self):
        return [m for m in self.sent if m["type"] == "perform"]

    def renewal(self, message):
        old = next((m for m in self.sent if m["behavior_id"] == message["replaces"]), None)
        return old is not None and old.get("loop") is True and old["clip"] == message["clip"]

    def chosen(self):
        """The performs but the renewals."""
        return [m for m in self.performs() if not self.renewal(m)]

    def test_a_character_starts_on_its_idle_loop_and_the_base_layer_never_lapses(self):
        self.run_clock(spatial.MOTION_WAKE)
        [loop] = self.performs()
        self.assertEqual({k: loop[k] for k in ("clip", "layer", "loop", "ttl_s", "channels", "priority")},
                         {"clip": {"id": "base_loop"}, "layer": "base", "loop": True, "ttl_s": spatial.REST_TTL,
                          "channels": ["full_body"], "priority": 0})
        self.run_clock(120)
        base = [m for m in self.performs() if m["layer"] == "base"]
        for a, b in zip(base, base[1:]):  # the base layer never lapses
            if a.get("loop"):
                self.assertLess(self.at[b["behavior_id"]] - self.at[a["behavior_id"]], a["ttl_s"], (a, b))
        self.assertLess(self.now - self.at[base[-1]["behavior_id"]], spatial.REST_TTL)
        self.assertValid()

    def test_her_rest_loop_is_leased_for_two_minutes_and_renewed_ten_seconds_before_it_ends(self):
        self.stage = "offstage"  # the chooser draws nothing over it
        self.run_clock(spatial.MOTION_WAKE)
        [loop] = self.performs()
        self.assertTrue(self.spatial.active[loop["behavior_id"]]["spec"]["rest"])
        self.assertEqual(loop["ttl_s"], 120)
        self.assertEqual(loop["expires_at_ms"], int((self.at[loop["behavior_id"]] + 120) * 1000))
        self.run_clock(240)
        base = [m for m in self.performs() if m["layer"] == "base"]
        self.assertEqual(base[1:], [m for m in base if self.renewal(m)])
        self.assertEqual({(m["clip"]["id"], m.get("start")) for m in base[1:]}, {("base_loop", None)})
        self.assertEqual([round(self.at[b["behavior_id"]] - self.at[a["behavior_id"]]) for a, b in zip(base, base[1:])],
                         [110, 110])
        self.assertValid()

    def test_the_chooser_runs_on_after_the_wall_clock_steps_back(self):
        self.run_clock(5)
        before = self.spatial.chooser.t_s
        self.now -= 60  # a manual change or an NTP step
        self.run_clock(30)
        self.assertGreater(self.spatial.chooser.t_s, before + 25)

    def test_a_clip_the_renderer_rejects_unsupported_keeps_only_that_clip_out(self):
        self.unsupported = {"base_loop"}
        self.run_clock(30)
        loops = [m for m in self.performs() if m["clip"] == {"id": "base_loop"}]
        self.assertEqual(len(loops), 1)
        self.assertEqual(self.receipts(loops[0]["behavior_id"]), [("rejected", "unsupported")])
        others = [m for m in self.performs() if m["clip"] != {"id": "base_loop"}]
        self.assertTrue(others)  # her idle tier clips still go out
        self.assertIn(("running", None), self.receipts(others[0]["behavior_id"]))
        self.unsupported = set()
        self.now += 7200
        self.run_clock(5)
        self.assertEqual([m for m in self.performs() if m["clip"] == {"id": "base_loop"}], loops, "however long")
        self.spatial.reload_motion(MotionChooser(PACK))  # a new version of her package
        self.run_clock(10)
        self.assertGreater(len([m for m in self.performs() if m["clip"] == {"id": "base_loop"}]), 1)

    def test_a_new_chooser_s_first_loop_takes_up_the_phase_the_renderer_plays(self):
        self.run_clock(120)
        first, *rest = self.performs()
        self.assertEqual((first["clip"], first.get("start")), ({"id": "base_loop"}, "sync"))
        self.assertIn({"id": "base_loop"}, [m["clip"] for m in rest])
        self.assertEqual([m for m in rest if m.get("start", "after_exit") != "after_exit"], [])
        self.spatial.use_motion(MotionChooser(PACK))
        self.sent.clear()
        self.run_clock(spatial.MOTION_WAKE)
        self.assertEqual(self.performs()[0].get("start"), "sync")
        self.assertValid()

    def test_chosen_clips_play_under_her_idle_and_gaze_and_give_way_to_walks(self):
        self.run_clock(spatial.MOTION_WAKE)
        [loop] = self.performs()
        for kind, channels in (("idle", ("full_body",)), ("observe", director.EYES)):  # neither owns the clip layer
            self.assertTrue(self.spatial.offer(spatial._spec(kind, None, "tick", None, 0, channels, (), 0.5, 600.0))[0],
                            kind)
        self.flush()
        self.assertEqual(self.cancels(), [])
        self.assertIn(loop["behavior_id"], self.spatial.active)
        self.run_clock(120)
        self.assertNotIn("busy", self.spatial.diag()["refused"])
        # a walk drives the whole body: the chosen loop ends, and none starts under it
        self.assertTrue(self.spatial.offer(spatial._spec("short_walk", STEP, "tick", None, 0, ("full_body",), (),
                                                         0.5, 60.0))[0])
        self.flush()
        self.assertEqual([m for m in self.performs() if m["layer"] == "base" and m["behavior_id"] in self.spatial.active],
                         [])
        self.run_clock(30)
        self.assertGreater(self.spatial.diag()["refused"].get("busy", 0), 0)
        self.assertValid()

    def test_idle_tier_picks_reach_the_renderer_at_the_choosers_times(self):
        reference, expected = MotionChooser(PACK), []
        for _ in range(round(59.9 * 60)):
            expected += reference.tick(1 / 60)
        self.assertGreaterEqual(len([c for c in expected if c["why"] == "idle.t1"]), 2)
        origin = self.now + spatial.MOTION_WAKE  # the first wake starts the chooser's frames
        self.run_clock(60)
        chosen = self.chosen()[1:]  # after the idle loop it starts on
        self.assertEqual([(m["clip"]["id"], m["trigger"]["event"]) for m in chosen],
                         [(c["clip"], c["why"]) for c in expected])
        for m, c in zip(chosen, expected):
            late = self.at[m["behavior_id"]] - (origin + c["t_s"])
            self.assertTrue(-1e-3 <= late <= spatial.MOTION_WAKE + 1e-3, (m, c, late))
            self.assertEqual((m["layer"], m["trigger"]["source"]), ("base", "tick"))
            self.assertEqual(m.get("loop", False), c["clip"] == "base_loop")
        self.assertValid()

    def test_a_focus_thinking_intent_is_the_session_clip_and_a_consumed_done_none(self):
        self.run_clock(1)
        self.registry.set_role_focus(role("thinking"), generation=self.generation)
        self.run_clock(spatial.MOTION_WAKE)
        think = self.performs()[-1]
        self.assertEqual((think["clip"], think["layer"], think["loop"], think["trigger"]),
                         ({"id": "think_loop"}, "base", True, {"source": "session", "event": "session.thinking"}))
        self.stage = "quiet"
        self.registry.set_role_focus(role("done"), generation=self.generation)
        self.assertNotIn("outcome", self.registry.intents[-1])  # consumed
        self.run_clock(3)
        self.assertNotIn({"id": "cheer"}, [m["clip"] for m in self.performs()])
        self.assertEqual(self.performs()[-1]["clip"], {"id": "base_loop"})
        self.assertValid()

    def test_a_done_on_the_quiet_stage_turns_her_head_to_it_once_and_never_shows_on_her_body(self):
        self.run_clock(1)
        self.registry.set_role_focus(role("thinking"), generation=self.generation)
        self.step(0, session="role:r1", state="thinking", related=["role:r1"])
        self.run_clock(1)
        self.stage = "quiet"
        self.spatial.stage_event("stage.quiet")
        self.registry.set_quiet(True)
        self.flush()
        count = len(self.log)
        self.registry.set_role_focus(role("done"), generation=self.generation)
        self.step(0, state="done")
        self.run_clock(3)
        during = [m for m in self.log[count:] if m["event"] == "behavior"]
        self.assertEqual([(m["type"], m["channels"]) for m in during if m["trigger"]["source"] == "session"],
                         [("attend_session", ["eyes", "head"])])  # the quiet stage's walk to the edge goes on too
        self.assertNotIn({"id": "cheer"}, [m.get("clip") for m in during])
        self.assertFalse({m["event"] for m in self.log[count:]} & {"text_line", "clause_intent"})  # she says nothing
        self.stage = "normal"
        self.spatial.stage_event("stage.normal")
        self.registry.set_quiet(False)  # the done still holds when quiet ends
        again = [i for i in self.registry.intents if "event" not in i][-1]
        self.assertEqual((again["state"], self.spatial.consumed.ids()), ("done", [again["occurrence_id"]]))
        self.assertNotIn("outcome", again)  # its body cue is consumed: it never shows later
        self.run_clock(3)
        self.assertNotIn({"id": "cheer"}, [m["clip"] for m in self.performs()])
        self.assertValid()

    def test_a_shown_done_plays_its_terminal_clip(self):
        self.run_clock(1)
        self.registry.set_role_focus(role("thinking"), generation=self.generation)
        self.run_clock(1)
        self.registry.set_role_focus(role("done"), generation=self.generation)
        self.run_clock(1)
        done = self.performs()[-1]
        self.assertEqual((done["clip"], done["layer"], done.get("loop"), done["trigger"]["source"]),
                         ({"id": "cheer"}, "base", None, "session"))

    def test_a_clause_during_speech_is_an_overlay_chosen_in_the_same_call(self):
        self.run_clock(1)
        self.spatial.motion({"kind": "voice", "on": True})
        self.flush()
        self.spatial.motion({"kind": "clause", "intent": "explain"})
        [gesture] = [m for m in self.registry.intents_since(self.seen) if m["event"] == "behavior"]  # no clock between
        self.assertEqual({k: gesture.get(k) for k in ("clip", "layer", "loop", "channels")},
                         {"clip": {"id": "point"}, "layer": "overlay", "loop": None,
                          "channels": ["head", "left_hand", "right_hand"]})
        self.assertEqual(gesture["trigger"]["source"], "speech")
        self.assertValid()

    def test_offstage_keeps_only_the_rest_loop_and_the_chooser_draws_nothing(self):
        self.stage = "offstage"
        chooser = self.spatial.chooser
        self.run_clock(spatial.REST_TTL)
        self.assertEqual({m["clip"]["id"] for m in self.performs()}, {"base_loop"})
        self.assertTrue(any(self.renewal(m) for m in self.performs()))
        self.assertEqual([c for c in chooser.choices if c["why"] == "idle.t1"], [])  # nothing drawn to hold back
        self.assertEqual(self.spatial.diag()["refused"], {})
        self.assertEqual(chooser.playhead()[0], "base_loop")
        self.assertValid()

    def test_the_quiet_stage_ends_no_return_that_plays_or_waits(self):
        for waits in (False, True):
            with self.subTest(waits=waits):
                self.setUp()
                self.run_clock(1)
                decision = {"row": "welcome", "away_s": 600, "ended": None, "why": None}
                if waits:  # as while a session loop holds the chooser
                    record = self.spatial.last_return = {**decision, "played": []}
                    self.spatial._return_played = lambda part: None
                    self.spatial._return_wait = (self.now, "full", False)
                else:
                    record = self.spatial.perform_return(decision, lambda part: None)
                    self.run_clock(0.2)
                    self.assertTrue(self.spatial.returning())
                self.stage = "quiet"
                self.spatial.stage_event("stage.quiet")
                self.assertTrue(self.spatial.returning())
                self.run_clock(0.5)
                self.assertTrue(self.spatial.returning())
                self.assertIsNone(record["why"])
                self.run_clock(10)
                self.assertEqual((self.spatial.returning(), record["why"]), (False, None))
                self.assertIn("welcome", record["played"])
                self.assertEqual(list(self.spatial._intents), [], "the quiet stage's input went in after it")

    def test_a_desktop_conversation_uses_the_standing_bridges_without_a_speech_refusal(self):
        for signal in ({"user_speaking": True}, {"speaking": True}, {"session": "role", "needs_user": True}):
            with self.subTest(signal=signal), tempfile.TemporaryDirectory() as root:
                self.setUp()
                chooser = MotionChooser(transitions_pack(root))
                self.spatial.use_motion(chooser)
                self.spatial._enter = False
                self.run_clock(6)
                self.assertEqual(chooser.current, "relax_loop")
                self.spatial._seen = {**self.s, **signal}
                self.run_clock(2)
                self.assertEqual(chooser.current, "base_loop")
                self.assertEqual([m["clip"]["id"] for m in self.chosen()][-2:], ["lean_out", "base_loop"])
                self.assertFalse(self.spatial.diag()["refused"])
                self.assertValid()

    def test_while_she_speaks_the_chooser_draws_nothing_and_nothing_is_refused(self):
        self.run_clock(1)
        self.s["speaking"] = True  # her reply is generated: the chooser hears of her voice only once it plays
        for _ in range(60):
            self.spatial.poll()
            self.run_clock(1)
        self.assertEqual([c for c in self.spatial.chooser.choices if c["why"] == "idle.t1"], [])
        self.assertEqual(self.spatial.diag()["refused"], {})
        self.s["speaking"] = False
        self.spatial.poll()
        self.run_clock(30)
        self.assertIn("idle.t1", [m["trigger"]["event"] for m in self.performs()])
        self.assertValid()

    def tier_performs(self):
        return [m for m in self.performs() if m["trigger"]["event"] == "idle.t1"]

    def assertSentAsUntouched(self, sent):
        """sent, tier performs, are the first tier picks of a chooser that never drew anything else, at their gaps: the
        same draws and the same clocks."""
        untouched = [c for c in (c for _ in range(240 * 60) for c in self.reference.tick(1 / 60)) if c["why"] == "idle.t1"]
        self.assertEqual([m["clip"]["id"] for m in sent[:4]], [c["clip"] for c in untouched[:4]])
        for (a, b), (c, d) in zip(zip(sent, sent[1:4]), zip(untouched, untouched[1:4])):
            self.assertAlmostEqual(self.at[b["behavior_id"]] - self.at[a["behavior_id"]], d["t_s"] - c["t_s"],
                                   delta=spatial.MOTION_WAKE + 1e-3)

    def test_offstage_leaves_the_chooser_as_if_it_never_drew_there(self):
        self.reference = MotionChooser(PACK)
        self.stage = "offstage"
        self.run_clock(12)
        self.assertEqual([c for c in self.spatial.chooser.choices if c["why"] == "idle.t1"], [])
        self.stage = "normal"
        self.run_clock(240)
        self.assertSentAsUntouched(self.tier_performs())
        self.assertValid()

    def test_a_pick_the_renderer_rejected_leaves_the_chooser_as_if_it_never_drew_it(self):
        self.reference, probe = MotionChooser(PACK), MotionChooser(PACK)
        self.busy = {next(c for _ in range(60 * 60) for c in probe.tick(1 / 60))["clip"]}  # her first pick
        while not self.tier_performs():
            self.run_clock(spatial.MOTION_WAKE)
        [rejected] = self.tier_performs()
        self.assertEqual(self.receipts(rejected["behavior_id"]), [("rejected", "busy")])
        self.busy = set()
        self.run_clock(240)
        self.assertSentAsUntouched(self.tier_performs()[1:])
        self.assertValid()

    USER = {"behavior_id": None, "origin": "user", "resting": False, "busy": True, "clip": "wave"}

    def user_play(self, phase, busy=None):
        """A user-play motion_state; busy by default only when it starts, as its last clip's end is free."""
        self.spatial.motion_state({**self.USER, "phase": phase, "busy": phase == "started" if busy is None else busy})

    def base_performs(self):
        return [m for m in self.performs() if m["layer"] == "base"]

    def test_a_user_play_whose_last_clip_ends_busy_gives_her_base_clips_back(self):
        self.run_clock(1)
        [loop] = self.performs()
        self.receipt(loop["behavior_id"], "cancelled", "user_play")
        self.user_play("started")
        self.user_play("ended", busy=True)
        self.sent.clear()
        self.run_clock(spatial.HOLD_RETRY)  # her loop's retry is due
        self.assertEqual([m["clip"] for m in self.base_performs()], [{"id": "base_loop"}])
        self.assertValid()

    def test_a_long_user_play_without_motion_states_holds_her_base_clips_until_its_end(self):
        self.run_clock(1)
        [loop] = self.performs()
        self.receipt(loop["behavior_id"], "cancelled", "user_play")
        self.user_play("started")
        self.sent.clear()
        self.run_clock(300)  # a dance or a pose scene sends no state until it ends
        self.assertEqual(self.base_performs(), [])
        self.user_play("ended", busy=True)
        self.run_clock(1 + spatial.MOTION_WAKE)
        self.assertEqual([m["clip"] for m in self.base_performs()], [{"id": "base_loop"}])
        self.assertValid()

    def test_a_user_play_holds_her_base_clips_and_she_goes_on_from_her_rest_loop_after_it(self):
        self.run_clock(1)
        [loop] = self.performs()
        for end in ("ended", "expired", "rejected"):
            with self.subTest(end):
                self.receipt(self.base_performs()[-1]["behavior_id"], "cancelled", "user_play")
                self.user_play("started")
                self.sent.clear()
                self.run_clock(60)
                self.assertEqual(self.base_performs(), [])  # neither her loop again nor an idle tier
                self.spatial.motion({"kind": "voice", "on": True})
                self.spatial.motion({"kind": "clause", "intent": "explain"})
                self.spatial.motion({"kind": "voice", "on": False})
                self.flush()
                self.assertTrue(self.performs())
                self.assertEqual({m["layer"] for m in self.performs()}, {"overlay"})
                for m in self.performs():
                    self.receipt(m["behavior_id"], "completed")
                self.sent.clear()
                self.user_play(end)
                self.run_clock(spatial.MOTION_WAKE)
                self.assertEqual([m["clip"] for m in self.base_performs()], [{"id": "base_loop"}])
        self.assertValid()

    def test_a_base_clip_the_user_play_ended_is_not_tried_again_before_her_play_starts(self):
        self.run_clock(1)
        [loop] = self.performs()
        self.receipt(loop["behavior_id"], "cancelled", "user_play")
        self.run_clock(10)
        self.assertEqual(self.performs(), [loop])
        self.assertNotIn(loop["behavior_id"], self.spatial.active)
        self.user_play("started")
        self.run_clock(10)
        self.user_play("ended")
        self.run_clock(spatial.MOTION_WAKE)
        self.assertEqual([m["clip"] for m in self.performs()], [{"id": "base_loop"}] * 2)
        self.assertValid()

    def test_a_lost_renderer_ends_the_hold(self):
        self.run_clock(1)
        [loop] = self.performs()
        self.receipt(loop["behavior_id"], "cancelled", "user_play")
        self.user_play("started")
        self.assertTrue(self.spatial.offer(spatial._spec("observe", None, "tick", None, 0, director.EYES, (), 0.5,
                                                         600.0))[0])
        self.flush()
        observe = self.sent[-1]["behavior_id"]
        self.run_clock(10)
        self.assertEqual(self.performs(), [loop])
        self.receipt(observe, "cancelled", "connection_lost")
        self.run_clock(spatial.MOTION_WAKE)
        self.assertEqual([m["clip"] for m in self.performs()], [{"id": "base_loop"}] * 2)
        self.assertValid()

    def test_a_character_switch_ends_the_hold(self):
        self.run_clock(1)
        [loop] = self.performs()
        self.receipt(loop["behavior_id"], "cancelled", "user_play")
        self.user_play("started")
        self.spatial.use_motion(MotionChooser(PACK))
        self.run_clock(1)
        self.assertEqual(len(self.performs()), 2)  # the new character's base loop goes out

    def test_her_sit_owns_the_body_and_the_chooser_stands_again_after_it(self):
        self.run_clock(1)
        [loop] = self.performs()
        sit = spatial._spec("sit", None, "tick", "routine:test", 0, ("full_body", "contact"), ("user_drag",), 0.3, 600.0)
        self.assertEqual(self.spatial.offer(sit), (True, None))
        self.flush()
        self.assertEqual(self.cancels(), [])  # the sit replaces the idle loop
        self.assertEqual(self.sent[-1]["replaces"], loop["behavior_id"])
        self.run_clock(20)
        self.assertEqual(self.performs(), [loop])  # the chooser plays its seat, the sit its own clips
        self.assertEqual(self.spatial.chooser.playhead()[0], "sit_loop")
        self.receipt(self.sent[-1]["behavior_id"], "completed")
        self.run_clock(1)
        self.assertEqual(self.performs()[-1]["clip"], {"id": "base_loop"})
        self.assertEqual(self.spatial.chooser.playhead()[0], "base_loop")
        self.run_clock(20)
        self.assertIn("idle.t1", [m["trigger"]["event"] for m in self.performs()])  # standing tiers again
        self.assertValid()

    def test_a_rejected_sit_leaves_the_loop_the_base_layer_plays(self):
        for stepped in (False, True):  # the rejection comes before the next motion step, or after it
            with self.subTest(stepped=stepped):
                self.setUp()
                self.spatial.chooser.report_playhead("relax_loop", 0.0)  # a loop of hers other than the pack's overview
                self.run_clock(1)
                [loop] = self.performs()
                self.assertEqual(loop["clip"], {"id": "relax_loop"})
                self.unsupported = {"sit"}
                sit = spatial._spec("sit", None, "tick", "routine:tea", 0, director.POSTURE, ("user_drag",), 0.3, 600.0,
                                    variant="tea")
                self.assertEqual(self.spatial.offer(sit), (True, None))
                self.assertEqual(self.registry.intents[-1]["replaces"], loop["behavior_id"])
                if stepped:
                    self.spatial.motion_step()
                self.flush()
                self.assertEqual(self.receipts(self.sent[-1]["behavior_id"]), [("rejected", "unsupported")])
                self.run_clock(1)
                self.assertEqual(self.performs(), [loop])  # no restart of the loop the renderer still plays
                self.assertIn(loop["behavior_id"], self.spatial.active)
                self.assertEqual(self.spatial.chooser.playhead()[0], "relax_loop")
                self.assertValid()


class MotionLaneTest(SpatialCase):
    """The chooser's choices, what became of them and the renderer's motion_state on the motion lane."""
    run_clock, performs, flush = ChooserTest.run_clock, ChooserTest.performs, ChooserTest.flush

    def setUp(self):
        super().setUp()
        self.written = []
        self.lane = self.spatial.lane = MotionLane(self.emit)
        self.spatial.stage = lambda: "normal"
        self.registry.on_intent = self.spatial.motion_intent
        self.at = {}
        self.spatial.use_motion(MotionChooser(PACK))

    def emit(self, kind, trace_id, causation_id=None, attrs=None):
        self.written.append({"event_id": f"e-{len(self.written) + 1}", "kind": kind, "trace_id": trace_id,
                             "causation_id": causation_id, "attrs": attrs})
        return self.written[-1]["event_id"]

    def kinds(self, *kinds):
        return [e for e in self.written if e["kind"] in kinds]

    def state(self, behavior_id, origin, phase, clip):
        self.spatial.motion_state({"behavior_id": behavior_id, "origin": origin, "phase": phase, "resting": False,
                                   "busy": True, "clip": clip})

    def test_a_run_of_the_same_refusal_is_traced_once(self):
        refused = {"behavior_type": "perform", "trigger_source": "tick", "trigger_event": "idle", "priority": 0,
                   "channels": ["full_body"], "reason": "busy"}
        for _ in range(3):
            self.lane.write("behavior.refused", "t-1", None, refused)
        self.lane.write("signal.changed", "t-2", None, {"source": "coarse", "key": "typing", "value": True,
                                                         "revision": 1}, input=True)
        self.lane.write("behavior.refused", "t-1", None, refused)
        self.lane.write("behavior.refused", "t-1", None, {**refused, "reason": "stage"})
        self.assertEqual([(e["kind"], e["attrs"].get("reason")) for e in self.written],
                         [("behavior.refused", "busy"), ("behavior.refused_repeats", "busy"), ("signal.changed", None),
                          ("behavior.refused", "busy"), ("behavior.refused", "stage")])

    def test_a_refusal_s_repeats_between_other_events_are_counted_before_the_next_input(self):
        refused = {"behavior_type": "perform", "trigger_source": "tick", "trigger_event": "idle", "priority": 0,
                   "channels": ["full_body"], "reason": "busy"}
        for _ in range(2):
            self.lane.write("behavior.refused", "t-1", None, refused)
            self.lane.write("behavior.refused", "t-2", None, {**refused, "reason": "stage"})
            self.lane.write("motion.chosen", "t-3", None, {"clip": "wave", "why": "idle.t1", "layer": "base",
                                                          "behavior_id": None, "t_s": 1.0})
        self.lane.write("behavior.refused", "t-1", None, refused)
        self.lane.write("signal.changed", "t-4", None, {"source": "coarse", "key": "typing", "value": True,
                                                         "revision": 1}, input=True)
        first, other, _, _, busy, stage, signal = self.written
        self.assertEqual([e["kind"] for e in self.written],
                         ["behavior.refused", "behavior.refused", "motion.chosen", "motion.chosen",
                          "behavior.refused_repeats", "behavior.refused_repeats", "signal.changed"])
        self.assertEqual((busy["attrs"], busy["trace_id"], busy["causation_id"]),
                         ({"behavior_type": "perform", "trigger_event": "idle", "reason": "busy", "count": 2},
                          "t-1", first["event_id"]))
        self.assertEqual((stage["attrs"]["reason"], stage["attrs"]["count"], stage["causation_id"]),
                         ("stage", 1, other["event_id"]))

    def test_an_input_s_choice_its_perform_and_the_renderer_s_answer_are_one_chain(self):
        self.run_clock(1)
        UserNow(clock=lambda: self.now, lane=self.lane).coarse({"ts": self.now, "idle_s": 0})
        signal = self.kinds("signal.changed")[-1]
        self.spatial.motion({"kind": "voice", "on": True})
        self.spatial.motion({"kind": "clause", "intent": "explain"})
        self.flush()
        gesture = self.performs()[-1]
        [chosen] = [e for e in self.kinds("motion.chosen") if e["attrs"]["clip"] == "point"]
        self.assertEqual({k: chosen["attrs"][k] for k in ("why", "layer", "behavior_id")},
                         {"why": gesture["trigger"]["event"], "layer": "overlay",
                          "behavior_id": gesture["behavior_id"]})
        self.assertEqual((chosen["trace_id"], chosen["causation_id"]), (signal["trace_id"], signal["event_id"]))
        dispatched = self.kinds("behavior.dispatched")[-1]
        self.assertEqual((dispatched["attrs"], dispatched["trace_id"], dispatched["causation_id"]),
                         ({"behavior_id": gesture["behavior_id"], "behavior_type": "perform", "target_kind": None,
                           "variant": None, "window_id": None}, signal["trace_id"], chosen["event_id"]))
        self.assertEqual(gesture["trace_id"], signal["trace_id"])  # its receipts land in this trace
        self.state(gesture["behavior_id"], "agent", "started", "point")
        state = self.written[-1]
        self.assertEqual((state["kind"], state["trace_id"], state["causation_id"]),
                         ("motion.state", signal["trace_id"], dispatched["event_id"]))
        self.assertEqual(state["attrs"], {"origin": "agent", "phase": "started", "clip": "point",
                                          "behavior_id": gesture["behavior_id"], "resting": False, "busy": True})
        self.assertEqual(self.lane.newest, (signal["trace_id"], signal["event_id"]))  # her own perform is no input

    def test_each_tick_of_her_own_starts_its_own_trace(self):
        self.run_clock(60)
        ticked = [e for e in self.kinds("motion.chosen") if e["attrs"]["why"] == "idle.t1"]
        self.assertGreaterEqual(len(ticked), 2)
        self.assertEqual({e["causation_id"] for e in ticked}, {None})
        self.assertEqual(len({e["trace_id"] for e in ticked}), len(ticked))

    def test_a_base_choice_during_the_user_s_play_is_refused_for_it(self):
        self.run_clock(1)
        [loop] = self.performs()
        self.receipt(loop["behavior_id"], "cancelled", "user_play")
        self.state(None, "user", "started", "wave")
        play = self.written[-1]
        self.assertEqual((play["kind"], play["causation_id"]), ("motion.state", None))
        self.assertEqual(self.lane.newest, (play["trace_id"], play["event_id"]))
        self.registry.set_role_focus(role("thinking"), generation=self.generation)
        self.run_clock(spatial.MOTION_WAKE)
        self.assertEqual(self.performs(), [loop])
        chosen, refused = self.written[-2:]
        self.assertEqual((chosen["kind"], chosen["attrs"]["clip"], chosen["attrs"]["layer"],
                          chosen["attrs"]["behavior_id"], chosen["causation_id"]),
                         ("motion.chosen", "think_loop", "base", None, play["event_id"]))
        self.assertEqual((refused["kind"], refused["attrs"]["reason"], refused["trace_id"], refused["causation_id"]),
                         ("behavior.refused", "user_play", play["trace_id"], chosen["event_id"]))


class RestartTest(SpatialCase):
    """agentd restarts while the renderer plays on; the next agentd keeps the state-dir file of the last."""
    run_clock, performs, flush = ChooserTest.run_clock, ChooserTest.performs, ChooserTest.flush

    def setUp(self):
        super().setUp()
        tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, tmp)
        self.path = Path(tmp) / "spatial.json"
        self.stage, self.at = "normal", {}
        self.start(7)

    def start(self, epoch):
        """An agentd's Spatial on the demo pack and the file."""
        self.registry, self.seen, self.sent, self.log = Registry(epoch=epoch), 0, [], []
        self.spatial = Spatial(lambda: dict(self.s), self.registry.publish_event, lambda: self.generation, epoch,
                               clock=lambda: self.now, rng=self.rng,
                               routine=Quiet())
        self.spatial.stage = lambda: self.stage
        self.spatial.use_motion(MotionChooser(PACK))
        self.spatial.keep(self.path)

    def restart(self, after):
        """A new agentd `after` seconds later; the fake renderer plays on."""
        self.now += after
        self.start(8)

    def test_a_restart_takes_up_the_loop_the_renderer_still_plays(self):
        self.spatial.chooser.report_playhead("relax_loop", 0.0)  # a loop of hers other than the pack's overview
        self.run_clock(4)
        self.assertEqual([m["clip"] for m in self.performs()], [{"id": "relax_loop"}])
        self.restart(3)
        self.run_clock(spatial.MOTION_WAKE)
        [first] = self.performs()
        self.assertEqual((first["clip"], first.get("start")), ({"id": "relax_loop"}, "sync"))
        self.assertValid()

    def test_a_restart_after_the_loop_s_ttl_starts_on_the_default_loop(self):
        self.spatial.chooser.report_playhead("relax_loop", 0.0)
        self.run_clock(4)
        self.restart(spatial.REST_TTL)  # the renderer has dropped the loop it got no renewal for
        self.run_clock(spatial.MOTION_WAKE)
        self.assertEqual(self.performs()[0]["clip"], {"id": "base_loop"})

    def test_the_stage_revision_keeps_growing_over_restarts(self):
        self.stage = "engaged"
        self.spatial.stage_event("stage.engaged")
        self.assertEqual(self.spatial.stage_level(), {"level": "engaged", "revision": 1})
        self.stage = "normal"  # the new agentd derives the stage again: a change
        self.restart(3)
        self.assertEqual(self.spatial.stage_level(), {"level": "normal", "revision": 2})
        self.restart(3)  # the same level: no change
        self.assertEqual(self.spatial.stage_level(), {"level": "normal", "revision": 2})
        self.stage = "quiet"
        self.spatial.stage_event("stage.quiet")
        self.assertEqual(self.spatial.stage_level(), {"level": "quiet", "revision": 3})

    def test_a_damaged_file_reads_as_a_first_start(self):
        base = {"pack": "demo", "clip": "relax_loop", "until_ms": 10 ** 12}
        for saved in ('{"revision": 4, "lev', '[]', {"level": "normal", "base": None},
                      {"revision": "4", "level": "normal", "base": None}, {"revision": 4, "level": None, "base": None},
                      {"revision": 4, "level": "normal"}, {"revision": 4, "level": "normal", "base": "relax_loop"},
                      {"revision": 4, "level": "normal", "base": {**base, "clip": None}},
                      {"revision": 4, "level": "normal", "base": {"pack": "demo", "clip": "relax_loop"}}):
            with self.subTest(saved=saved):
                self.path.write_text(saved if isinstance(saved, str) else json.dumps(saved), encoding="utf-8")
                with self.assertLogs("observation.spatial", "WARNING"):
                    self.restart(1)
                self.assertEqual(self.spatial.stage_level(), {"level": "normal", "revision": 0})


class ChooserServerTest(ServerCase):
    def test_a_character_with_a_motion_pack_starts(self):
        # the chooser's first snapshot reads the turn generation while the server is still being built
        with unittest.mock.patch.object(AgentdServer, "motion_chooser", lambda server, cid: MotionChooser(PACK)):
            server = AgentdServer(("127.0.0.1", 0), HOOK, UI)
        self.addCleanup(server.server_close)
        self.assertIsNotNone(server.spatial.chooser)

    def test_the_snapshot_carries_the_reaction_table_and_a_switch_sends_the_new_one(self):
        self.server.spatial.use_motion(MotionChooser(PACK))
        snapshot = self.snapshot()
        self.assertEqual(snapshot["reactions"], {"click": whole_body("tap", "nod"), "pat": whole_body("pat_react"),
                                                 "attention_left": whole_body("look_left")})
        self.assertEqual(c1.check_message({**snapshot, "event": "snapshot"}), [])
        other = Path(tempfile.mkdtemp()) / "other"
        self.addCleanup(shutil.rmtree, other.parent)
        shutil.copytree(PACK, other)
        table = other / "animation" / "intent-motion-map.json"
        table.write_text(table.read_text(encoding="utf-8").replace('[{"clip": "tap"}, {"clip": "nod"}]',
                                                                   '[{"clip": "wave"}]'), encoding="utf-8")
        self.server.motion_chooser = lambda cid: MotionChooser(other)
        seq = self.server.registry.intent_seq
        status, body = self.request("POST", "/character/prepare", {"id": "aster"})
        self.assertEqual(status, 200)
        self.assertEqual(self.request("POST", "/character/commit", {"switch_id": body["switch_id"]})[0], 200)
        [sent] = [i for i in self.server.registry.intents_since(seq) if i["event"] == "snapshot"]
        self.assertEqual(sent["reactions"]["click"], whole_body("wave"))
        self.assertEqual(c1.check_message(sent), [])
        self.assertEqual(self.snapshot()["reactions"], sent["reactions"])


def whole_body(*clips):
    return [{"clip": c, "weight": 1, "layer": "base"} for c in clips]


NO_OVERRIDES = {"chains": {}, "pools": {}, "blend_in": {}}


class MotionPrefsTest(SpatialCase):
    """The user's motion settings reach the chooser Spatial owns, and its reaction table follows them."""

    def setUp(self):
        super().setUp()
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        self.spatial.stage = lambda: "normal"
        self.pack = prefs_pack(root)
        self.spatial.use_motion(MotionChooser(self.pack))
        self.flush()

    def snapshots(self, seq):
        return [i for i in self.registry.intents_since(seq) if i.get("event") == "snapshot"]

    def test_a_setting_that_turns_a_clip_off_publishes_the_table_without_it(self):
        before = self.spatial.reactions()
        self.assertEqual((before["click"], before["hover"]), (whole_body("tap", "nod"), whole_body("glance")))
        seq = self.registry.intent_seq
        reply = self.spatial.set_motion_prefs({"touch_tap": False}, {**NO_OVERRIDES, "blend_in": {"ghost": 1.0}})
        chooser = self.spatial.chooser
        self.assertEqual(reply, {"action_switches": {"switches": chooser.switches, "adjusted": []},
                                 "motion_overrides": {"applied": {"chains": 0, "pools": 0, "blend_in": 0},
                                                      "adjusted": [{"kind": "blend_in", "key": "ghost",
                                                                    "reason": "unknown_clip"}]}})
        self.assertFalse(chooser.switches["touch_tap"])
        [snapshot] = self.snapshots(seq)
        self.assertEqual(snapshot["reactions"], {**before, "click": whole_body("nod")})
        self.assertEqual(self.spatial.reactions(), snapshot["reactions"])
        self.assertEqual(c1.check_message(snapshot), [])
        # The same table again publishes nothing.
        seq = self.registry.intent_seq
        self.spatial.set_motion_prefs({"touch_tap": False}, NO_OVERRIDES)
        self.assertEqual(self.snapshots(seq), [])

    def test_a_blend_in_override_is_the_perform_s_blend_s(self):
        self.spatial.set_motion_prefs({}, {**NO_OVERRIDES, "blend_in": {"wave": 1.5}})
        for _ in range(10):
            self.now += spatial.MOTION_WAKE
            self.spatial.motion_step()
            self.flush()
        self.spatial.motion({"kind": "event", "key": "user.greet"})
        self.flush()
        [wave] = [m for m in self.sent if m["type"] == "perform" and m["clip"] == {"id": "wave"}]
        self.assertEqual(wave["blend_s"], 1.5)
        self.assertValid()

    def test_without_a_chooser_nothing_is_stored(self):
        self.spatial.use_motion(None)
        self.assertIsNone(self.spatial.set_motion_prefs({}, NO_OVERRIDES))

    def test_the_bust_framing_switch_frames_this_chooser_and_the_next(self):
        self.spatial.set_switches({**SWITCHES, "bust_framing": True})
        self.assertEqual(self.spatial.chooser.framing, "bust")
        self.spatial.use_motion(MotionChooser(self.pack))
        self.assertEqual(self.spatial.chooser.framing, "bust")
        self.spatial.set_switches(SWITCHES)
        self.assertEqual(self.spatial.chooser.framing, "full")


class MotionPrefsServerTest(ServerCase):
    PATH = "/behavior/motion_prefs"
    EXAMPLE = Path(__file__).resolve().parents[3] / "protocol" / "C6-agentd-api" / "fixtures" / "behavior-motion-prefs.json"

    def setUp(self):
        super().setUp()
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        self.pack = prefs_pack(root)
        self.server.spatial.use_motion(MotionChooser(self.pack))
        self.body = {**json.loads(self.EXAMPLE.read_text(encoding="utf-8")), "character_id": self.server.character}

    def test_the_route_stores_the_settings_for_the_committed_character_and_a_switch_clears_them(self):
        status, reply = self.request("PUT", self.PATH, self.body)
        self.assertEqual(status, 200, reply)
        chooser = self.server.spatial.chooser
        self.assertEqual(reply, {"character_id": self.server.character,
                                 "action_switches": {"switches": chooser.switches,
                                                     "adjusted": [{"id": "react_wave", "reason": "last_in_section"}]},
                                 "motion_overrides": {"applied": {"chains": 1, "pools": 1, "blend_in": 1},
                                                      "adjusted": []}})
        self.assertEqual((chooser.switches["touch_tap"], chooser.disabled_chains), (False, {"shrug"}))
        reactions = self.snapshot()["reactions"]
        self.assertEqual((reactions["click"], reactions["hover"]), (whole_body("nod"), whole_body("glance")))
        recorded = []
        self.server.errors = ErrorLog(recorded.append)
        self.assertEqual(self.request("PUT", self.PATH, {**self.body, "character_id": "aster"}),
                         (409, {"error": "character_changed"}))
        self.assertEqual(recorded, [], "prefs for another character are no agentd error")
        self.server.motion_chooser = lambda cid: MotionChooser(self.pack)
        status, body = self.request("POST", "/character/prepare", {"id": "aster"})
        self.assertEqual(status, 200)
        self.assertEqual(self.request("POST", "/character/commit", {"switch_id": body["switch_id"]})[0], 200)
        chooser = self.server.spatial.chooser
        self.assertEqual((chooser.switches["touch_tap"], chooser.disabled_chains), (True, set()))
        self.assertEqual(self.snapshot()["reactions"]["click"], whole_body("tap", "nod"))
        self.assertEqual(self.request("PUT", self.PATH, {**self.body, "character_id": "aster"})[0], 200)

    def test_bad_bodies_are_400_and_a_wrong_token_401(self):
        pools = lambda rows: {**NO_OVERRIDES, "pools": {"idle.t1": rows}}  # noqa: E731
        overrides = lambda **o: {**self.body, "motion_overrides": {**NO_OVERRIDES, **o}}  # noqa: E731
        bad = [None, [], {**self.body, "extra": 1}, {k: v for k, v in self.body.items() if k != "action_switches"},
               {**self.body, "character_id": ""}, {**self.body, "framing": "bust"},
               {**self.body, "action_switches": {"touch_tap": 0}},
               {**self.body, "action_switches": {f"row{n}": True for n in range(193)}},
               {**self.body, "motion_overrides": {"chains": {}, "pools": {}}},
               {**self.body, "motion_overrides": {**NO_OVERRIDES, "notes": {}}},
               overrides(chains={"a" * 129: False}), overrides(chains={"nod": 1}),
               overrides(blend_in={"wave": 2.5}), overrides(blend_in={"wave": True}),
               overrides(blend_in={"wave": float("nan")}),
               {**self.body, "motion_overrides": pools([])},
               {**self.body, "motion_overrides": pools([{"clip": "nod", "weight": 0}])},
               {**self.body, "motion_overrides": pools([{"clip": "nod", "weight": 1.5}])},
               {**self.body, "motion_overrides": pools([{"clip": "nod", "weight": True}])},
               {**self.body, "motion_overrides": pools([{"clip": "nod", "weight": 1}, {"clip": "nod", "weight": 2}])},
               {**self.body, "motion_overrides": pools([{"clip": "nod", "weight": 1, "x": 1}])}]
        for body in bad:
            with self.subTest(body=body):
                self.assertEqual(self.request("PUT", self.PATH, body), (400, {"error": "invalid_motion_prefs"}))
        self.assertEqual(self.request("PUT", self.PATH, self.body, token=EVENTS)[0], 401)
        self.assertEqual(self.server.spatial.chooser.switches["touch_tap"], True)

    def test_a_character_without_a_motion_pack_has_no_chooser_to_set(self):
        self.server.spatial.use_motion(None)
        self.assertEqual(self.request("PUT", self.PATH, self.body), (409, {"error": "no_motion"}))


LOCAL_CLIPS = {  # name -> (length, loop, stance start, stance end, its intent-motion-map row)
    "pat_start": (1.0, False, "stand", "stand", {"next": "pat_loop", "exit": "pat_end", "interruptible": True}),
    "pat_loop": (2.0, True, "stand", "stand", {"next": "pat_end", "exit": "pat_end", "interruptible": True}),
    "pat_end": (1.0, False, "stand", "stand", {}),
    "look_start": (0.5, False, "stand", "stand", {"next": "look_loop"}),
    "look_loop": (1.0, True, "stand", "stand", {"next": "look_end", "exit": "look_end", "hold_seconds": 3}),
    "look_end": (0.5, False, "stand", "stand", {}),
    "snap_start": (3.0, False, "stand", "stand", {"next": "snap_loop", "stroke_s": 2.45}),
    "snap_loop": (1.0, True, "stand", "stand", {"hold_policy": "while_requested", "exit": "snap_end"}),
    "snap_end": (1.5, False, "stand", "stand", {"stroke_s": 1.18}),
    "lift_start": (0.5, False, "stand", "stand", {"next": "lift_loop"}),
    "lift_loop": (1.0, True, "stand", "stand", {"exit": "lift_end"}),
    "lift_end": (0.5, False, "stand", "stand", {}),
    "land": (1.0, False, "stand", "stand", {}),
    "slam": (2.0, False, "stand", "stand", {"hold_seconds": 0.8}),
    "angry_start": (1.0, False, "stand", "stand", {"next": "angry_loop"}),
    "angry_loop": (1.0, True, "stand", "stand", {"next": "angry_end", "hold_seconds": 4}),
    "angry_end": (1.0, False, "stand", "stand", {}),
    "sit_nod": (1.0, False, "sit", "sit", {}),
    "sit_think": (2.0, True, "sit", "sit", {}),
    "sit_doze": (3.0, True, "sit", "sit", {}),
    "fly_start": (1.0, False, "stand", "air", {"next": "fly_loop"}),
    "fly_loop": (2.0, True, "air", "air", {"hold_policy": "while_requested"}),
}
LOCAL_EVENTS = {"pat.head": ["pat_start"], "look.left": ["look_start"], "present.snap": ["snap_start"],
                "click.head": ["nod"], "click.face": ["tap"], "click.repeat": ["shrug"], "pinch.annoyed": ["angry_start"],
                "drag.lift": ["lift_start"], "drag.land": ["land"], "character.enter": ["wave"],
                "session.thinking@sit": ["sit_think"], "rest.sleep@sit": ["sit_doze"]}


def local_pack(root, roles=None):
    """The demo pack in root with the pools of her reactions, entrance, seated clips and air activity: held pat, look
    and present chains, region and repeated clicks, the annoyed pinch's chain with a timed loop, the lift and its
    landing, the entrance, a seated idle tier, a seated session pool, rest dozing and a `fly` activity that holds her in
    the air.
    roles: motion-bindings.json's lift_start / lift_end, None for none."""
    pack = Path(root) / "local"
    shutil.copytree(PACK, pack)

    def edit(name, change):
        path = pack / name
        doc = json.loads(path.read_text(encoding="utf-8"))
        change(doc)
        path.write_text(json.dumps(doc), encoding="utf-8")

    def motion_map(m):
        m["clips"].update({name: row[4] for name, row in LOCAL_CLIPS.items()})
        for key, clips in LOCAL_EVENTS.items():
            interrupt = "low" if key == "rest.sleep@sit" else "mid" if "@" in key or key == "character.enter" else "user"
            m["events"][key] = {"pool": [{"clip": c} for c in clips], "interrupt": interrupt}
        m["idle_tiers"].append({"after_s": [2, 3], "interval_s": [2, 3], "stance": "sit", "pool": [{"clip": "sit_nod"}]})
        m["activities"] = {"fly": {"*": ["fly_start"]}}
    edit("actor/manifest.json", lambda d: d["clips"].extend(
        {"name": n, "length": r[0], "loop": r[1]} for n, r in LOCAL_CLIPS.items()))
    edit("animation/palette-contract.json", lambda d: d["clips"].extend(
        {"name": n, "loop": r[1]} for n, r in LOCAL_CLIPS.items()))
    edit("animation/intent-motion-map.json", motion_map)
    edit("interaction/motion-metadata.json", lambda d: d["clips"].update(
        {n: {"stance_start": r[2], "stance_end": r[3]} for n, r in LOCAL_CLIPS.items()}))
    if roles is not None:
        edit("animation/motion-bindings.json", lambda d: d.update(roles=roles))
    return pack


class LocalMotionsTest(SpatialCase):
    """The chooser's reactions, entrance and seated clips: held reaction chains, the region, repeated-click, pinch and
    drag triggers, the entrance, her seated clips within the sit, and an air activity that keeps her standing."""
    run_clock, performs, flush = ChooserTest.run_clock, ChooserTest.performs, ChooserTest.flush

    def setUp(self):
        super().setUp()
        self.root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.root)
        self.stage, self.at = "normal", {}
        self.spatial.stage = lambda: self.stage
        self.pack = local_pack(self.root)

    def start(self, pack=None, enter=True):
        self.spatial.use_motion(MotionChooser(pack or self.pack))
        self.flush()
        if not enter:
            self.spatial._enter = False  # no entrance
            self.run_clock(1)

    def within(self):
        return [m for m in self.performs() if "within" in m]

    def sit(self, variant=None):
        spec = spatial._spec("sit", None, "tick", "routine:test", 0, director.POSTURE, ("user_drag",), 0.3, 600.0,
                             variant=variant)
        answer = self.spatial.offer(spec)
        self.flush()
        return answer

    def test_a_renewed_sit_keeps_the_clip_she_plays_within_it(self):
        self.start(enter=False)
        self.sit()
        sit = self.sent[-1]
        perform = spatial._spec("perform", None, "tick", "idle.t1", 0, ("full_body",), (), 0.5, 60.0)
        perform.update(clip={"id": "sit_nod"}, layer="base", within=sit["behavior_id"])
        self.assertEqual(self.spatial.offer(perform), (True, None))
        self.flush()
        child = self.sent[-1]["behavior_id"]
        record = self.spatial.active[sit["behavior_id"]]
        self.assertTrue(self.spatial.submit(record["spec"], self.s, self.now, renews=record)[0])
        self.flush()
        renewal = self.sent[-1]
        self.assertEqual((renewal["type"], renewal["replaces"]), ("sit", sit["behavior_id"]))
        self.assertNotIn(child, [c[0] for c in self.cancels()])
        self.assertIn(child, self.spatial.active)
        self.assertIn(child, [b["behavior_id"] for b in self.spatial.running()])
        self.assertValid()

    def test_a_rejected_sit_renewal_leaves_the_clip_she_plays_within_the_sit_that_runs_on(self):
        self.start(enter=False)
        self.sit()
        sit = self.sent[-1]
        perform = spatial._spec("perform", None, "tick", "idle.t1", 0, ("full_body",), (), 0.5, 60.0)
        perform.update(clip={"id": "sit_nod"}, layer="base", within=sit["behavior_id"])
        self.assertEqual(self.spatial.offer(perform), (True, None))
        self.flush()
        child = self.sent[-1]["behavior_id"]
        record = self.spatial.active[sit["behavior_id"]]
        self.busy = {"sit"}
        self.assertTrue(self.spatial.submit(record["spec"], self.s, self.now, renews=record)[0])
        self.flush()
        self.assertEqual(self.receipts(self.sent[-1]["behavior_id"]), [("rejected", "busy")])
        self.assertIn(sit["behavior_id"], self.spatial.active)
        self.assertEqual(self.spatial.active[child]["spec"]["within"], sit["behavior_id"])
        self.assertIn(child, [b["behavior_id"] for b in self.spatial.running()])

    def test_the_table_holds_the_chains_of_pat_look_present_and_the_lift_times_the_others_and_names_the_new_triggers(
            self):
        self.start()
        entry = lambda clip, layer="base", **more: {"clip": clip, "weight": 1, "layer": layer, **more}  # noqa: E731
        self.assertEqual(self.spatial.reactions(), {
            "click": [entry("tap"), entry("nod")],
            "pat": [entry("pat_start", chain=["pat_loop", "pat_end"], hold="pat_loop")],
            "attention_left": [entry("look_start", chain=["look_loop", "look_end"], hold="look_loop")],
            "present": [entry("snap_start", chain=["snap_loop", "snap_end"], hold="snap_loop",
                              stroke_s={"snap_start": 2.45, "snap_end": 1.18})],
            "drag_lift": [entry("lift_start", "base", chain=["lift_loop", "lift_end"], hold="lift_loop")],
            "drop": [entry("land", "base")],
            "click_head": [entry("nod")], "click_cheek": [entry("tap")], "click_repeat": [entry("shrug")],
            "pinch_annoyed": [entry("angry_start", chain=["angry_loop", "angry_end"], hold_s={"angry_loop": 4})]})
        snapshot = next(m for m in reversed(self.log) if m["event"] == "snapshot")
        self.assertEqual(c1.check_message(snapshot), [])
        self.spatial.set_motion_prefs({}, {**NO_OVERRIDES, "pools": {"click.head": [{"clip": "tap", "weight": 2}]}})
        self.assertEqual(self.spatial.reactions()["click_head"], [{"clip": "tap", "weight": 2, "layer": "base"}])

    def test_with_lift_roles_the_lift_holds_their_chain_and_the_drop_plays_nothing_more(self):
        self.start(local_pack(Path(self.root) / "roles", {"lift_start": "pat_start", "lift_end": "land"}))
        table = self.spatial.reactions()
        self.assertEqual(table["drag_lift"], [{"clip": "pat_start", "weight": 1, "layer": "base",
                                               "chain": ["pat_loop", "land"], "hold": "pat_loop"}])
        self.assertNotIn("drop", table)

    def test_with_land_start_the_drop_is_its_land_cut_at_its_hold_seconds(self):
        roles = {"lift_start": "pat_start", "lift_end": "pat_end", "land_start": "slam"}
        self.start(local_pack(Path(self.root) / "roles", roles))
        self.assertEqual(self.spatial.reactions()["drop"], [{"clip": "slam", "weight": 1, "layer": "base", "hold_s": {"slam": 0.8}}])
        snapshot = next(m for m in reversed(self.log) if m["event"] == "snapshot")
        self.assertEqual(c1.check_message(snapshot), [])

    def test_with_land_start_the_lift_ends_at_its_hold_so_she_lands_once(self):
        # The renderer plays the drop after the lift's list, so a lift_end left in that list lands her twice.
        roles = {"lift_start": "pat_start", "lift_end": "land", "land_start": "land"}
        self.start(local_pack(Path(self.root) / "roles", roles))
        table = self.spatial.reactions()
        self.assertEqual(table["drag_lift"], [{"clip": "pat_start", "weight": 1, "layer": "base",
                                               "chain": ["pat_loop"], "hold": "pat_loop"}])
        self.assertEqual([r["clip"] for r in table["drop"]], ["land"])

    def test_she_enters_on_launch_and_after_a_switch_but_not_after_a_quick_restart(self):
        self.start()
        self.run_clock(spatial.MOTION_WAKE)
        first = self.performs()[0]
        self.assertEqual((first["clip"], first["layer"], first["trigger"]["event"]),
                         ({"id": "wave"}, "base", "character.enter"))
        self.run_clock(10)
        self.assertEqual([m["clip"]["id"] for m in self.performs()].count("wave"), 1)
        self.start()  # a character switch commits
        self.run_clock(spatial.MOTION_WAKE)
        self.assertEqual(self.performs()[-1]["trigger"]["event"], "character.enter")
        self.stage = "offstage"
        self.start()
        count = len(self.performs())
        self.run_clock(1)
        self.assertNotIn("character.enter", [m["trigger"]["event"] for m in self.performs()[count:]])
        self.stage = "normal"
        path = Path(self.root) / "spatial.json"
        self.start()
        self.spatial.keep(path)
        self.run_clock(4)  # the loop after the entrance is kept for the next agentd
        self.start()
        self.spatial.keep(path)  # a quick restart: the renderer still plays that loop
        count = len(self.performs())
        self.run_clock(1)
        self.assertNotIn("character.enter", [m["trigger"]["event"] for m in self.performs()[count:]])
        self.assertValid()

    def entrances(self):
        return [m for m in self.performs() if m["trigger"]["event"] == "character.enter"]

    def test_her_entrance_waits_for_a_stage_she_shows_on(self):
        self.stage = "offstage"
        self.start()
        self.run_clock(2)
        self.assertEqual(self.entrances(), [])
        self.stage = "normal"
        self.run_clock(spatial.MOTION_WAKE)
        self.assertEqual([m["clip"]["id"] for m in self.entrances()], ["wave"])
        self.assertValid()

    def test_her_entrance_waits_for_her_to_stand(self):
        self.start()
        self.assertEqual(self.sit(), (True, None))
        sit = self.sent[-1]
        self.run_clock(2)
        self.assertEqual(self.entrances(), [])
        self.receipt(sit["behavior_id"], "completed")
        self.run_clock(spatial.MOTION_WAKE)
        self.assertEqual([m["clip"]["id"] for m in self.entrances()], ["wave"])
        self.assertValid()

    def test_a_switch_while_her_entrance_waits_leaves_one_entrance(self):
        self.stage = "offstage"
        self.start()
        self.run_clock(1)
        self.start()  # a character switch commits while the stage is still offstage
        self.run_clock(1)
        self.stage = "normal"
        self.run_clock(4)
        self.assertEqual(len(self.entrances()), 1)
        self.assertValid()

    def run_expiring(self, seconds, **over):
        """run_clock, with the renderer's expired receipts and a poll each second."""
        for _ in range(round(seconds)):
            self.run_clock(1)
            self.step(0, **over)

    def test_a_seated_move_and_its_destination_play_within_one_sit(self):
        for name, row in (("interaction/motion-metadata.json", {"transition_from": "sit_loop"}),
                          ("animation/intent-motion-map.json", {"next": "sit_think", "interruptible": False})):
            path = self.pack / name
            doc = json.loads(path.read_text(encoding="utf-8"))
            doc["clips"]["sit_nod"].update(row)
            path.write_text(json.dumps(doc), encoding="utf-8")
        self.start(enter=False)
        self.assertEqual(self.sit(), (True, None))
        seat = self.sent[-1]["behavior_id"]
        self.run_clock(2)
        self.spatial.motion_intent({"intent": "think", "state": "thinking", "activity": None, "mood": None,
                                    "display_session": "claude:A"}, False)
        self.run_expiring(12)
        self.assertEqual([(m["clip"]["id"], m["within"]) for m in self.within()][:2],
                         [("sit_nod", seat), ("sit_think", seat)])
        self.assertIn(seat, self.spatial.active)
        self.assertValid()

    def test_her_seated_tier_clip_plays_within_the_sit(self):
        self.start(enter=False)
        self.assertEqual(self.sit(), (True, None))
        sit = self.sent[-1]
        self.run_expiring(59)
        self.assertGreater(len(self.within()), 1, "each tier interval")
        self.assertEqual({(m["clip"]["id"], m["within"], m["layer"], m["trigger"]["event"]) for m in self.within()},
                         {("sit_nod", sit["behavior_id"], "base", "idle.t2 seat tierPick")})
        self.assertIn(sit["behavior_id"], self.spatial.active)
        self.assertNotIn(sit["behavior_id"], [c[0] for c in self.cancels()])
        self.assertValid()

    def test_a_session_plays_its_seated_pool_within_the_sit(self):
        self.start(enter=False)
        self.sit()
        sit = self.sent[-1]
        self.run_clock(2)
        self.spatial.motion_intent({"intent": "think", "state": "thinking", "activity": None, "mood": None,
                                    "display_session": "claude:A"}, False)
        self.run_clock(14)
        [think] = [m for m in self.within() if m["clip"] == {"id": "sit_think"}]
        self.assertEqual((think["within"], think["loop"], think["trigger"]), (
            sit["behavior_id"], True, {"source": "session", "event": "session.thinking@sit seat posturePick"}))
        self.assertIn((think["behavior_id"], "expired", None), self.cancels())  # back to the sit's own loop
        self.assertIn(sit["behavior_id"], self.spatial.active)
        self.assertValid()

    def test_offstage_while_a_seated_clip_plays_proposes_its_way_back_a_few_times_at_most(self):
        self.pack = local_pack(Path(self.root) / "move")
        for name, change in (
                ("actor/manifest.json", lambda d: d["clips"].append({"name": "hand_sit", "length": 1.0, "loop": False})),
                ("animation/palette-contract.json", lambda d: d["clips"].append({"name": "hand_sit", "loop": False})),
                ("animation/intent-motion-map.json", lambda d: d["clips"].update(hand_sit={"next": "sit_loop"})),
                ("interaction/motion-metadata.json", lambda d: d["clips"].update(hand_sit={
                    "stance_start": "sit", "stance_end": "sit", "transition_from": "sit_think"}))):
            path = self.pack / name
            doc = json.loads(path.read_text(encoding="utf-8"))
            change(doc)
            path.write_text(json.dumps(doc), encoding="utf-8")
        self.start(enter=False)
        self.sit()
        self.run_clock(2)
        self.spatial.motion_intent({"intent": "think", "state": "thinking", "activity": None, "mood": None,
                                    "display_session": "claude:A"}, False)
        for _ in range(200):
            if any(m["behavior_id"] in self.spatial.active for m in self.within()):
                break
            self.run_clock(spatial.MOTION_WAKE)
        self.assertTrue(any(m["behavior_id"] in self.spatial.active for m in self.within()))
        written = traced(self.spatial)
        self.stage = "offstage"
        self.run_expiring(60)
        chosen = [e["attrs"]["clip"] for e in written if e["kind"] == "motion.chosen"]
        self.assertLessEqual(max([chosen.count(c) for c in set(chosen)] or [0]), 3, chosen[:20])
        self.assertValid()

    def test_a_sit_sent_while_she_sits_on_the_same_seat_replaces_her_sit_and_not_what_plays_within_it(self):
        self.start(enter=False)
        self.sit("tea")
        sit = self.sent[-1]
        self.run_clock(2)
        self.spatial.motion_intent({"intent": "think", "state": "thinking", "activity": None, "mood": None,
                                    "display_session": "claude:A"}, False)
        for _ in range(200):
            if any(m["behavior_id"] in self.spatial.active for m in self.within()):
                break
            self.run_clock(spatial.MOTION_WAKE)
        [within] = [m for m in self.within() if m["behavior_id"] in self.spatial.active]
        read = spatial._spec("sit", None, "user", "activity:reading", 1, director.POSTURE, ("target_gone", "user_drag"),
                             0.2, 300.0, variant="read")
        self.assertEqual(self.spatial.offer(read), (True, None))
        self.flush()
        read = self.sent[-1]
        self.assertEqual((read["type"], read["variant"], read["replaces"]), ("sit", "read", sit["behavior_id"]))
        self.assertNotIn(sit["behavior_id"], [c[0] for c in self.cancels()])
        self.assertIn((within["behavior_id"], "replaced", None), self.cancels())
        self.assertValid()

    def test_the_fullscreen_give_way_leaves_what_plays_within_her_sit_and_her_seated_playhead(self):
        self.spatial.set_capabilities("local", {"sit": None, "perform": None, "idle": "off"})  # no fullscreen idle
        self.start(enter=False)
        self.sit()
        sit = self.sent[-1]
        self.run_clock(2)
        self.spatial.motion_intent({"intent": "think", "state": "thinking", "activity": None, "mood": None,
                                    "display_session": "claude:A"}, False)
        for _ in range(200):
            if any(m["behavior_id"] in self.spatial.active for m in self.within()):
                break
            self.run_clock(spatial.MOTION_WAKE)
        [within] = [m for m in self.within() if m["behavior_id"] in self.spatial.active]
        chooser = self.spatial.chooser
        clip = chooser.playhead()[0]
        self.step(0, fullscreen=True)
        self.assertEqual(self.cancels(), [])
        self.assertIn(within["behavior_id"], self.spatial.active)
        self.assertIn(sit["behavior_id"], self.spatial.active)
        self.assertEqual(chooser.playhead()[0], clip)
        self.assertValid()

    def test_a_new_version_of_her_package_leaves_her_body_as_it_is(self):
        self.start()
        self.run_clock(10)
        self.assertEqual(len(self.entrances()), 1)
        self.spatial.motion_state({**ChooserTest.USER, "phase": "started"})
        self.spatial._unsupported["perform:clip:nod"] = self.now
        self.spatial.reload_motion(MotionChooser(self.pack))
        self.assertTrue(self.spatial.body_taken(), "the user's play holds on")
        self.assertEqual(self.spatial.diag()["unsupported"], {})
        self.spatial.motion_state({**ChooserTest.USER, "phase": "ended", "busy": False})
        self.run_clock(5)
        self.assertEqual(len(self.entrances()), 1, "no second entrance")
        self.assertValid()

    def test_a_clip_within_her_sit_the_renderer_rejects_is_undone_in_the_chooser(self):
        self.start(enter=False)
        self.sit()
        chooser, undone = self.spatial.chooser, []
        refused = chooser.refused
        chooser.refused = lambda plan, reason, *rest: (undone.append((plan, reason)), refused(plan, reason, *rest))
        self.busy = {"sit_nod"}
        for _ in range(900):
            if self.within():
                break
            self.run_clock(spatial.MOTION_WAKE)
        [nod] = self.within()
        self.assertEqual(self.receipts(nod["behavior_id"]), [("rejected", "busy")])
        plan = self.spatial.records[nod["behavior_id"]]["plan"]
        self.assertIsNotNone(plan)
        self.assertIn((plan, "busy"), undone)
        self.assertValid()

    def test_the_fullscreen_give_way_lets_her_seated_clips_play_within_her_sit(self):
        self.spatial.set_capabilities("local", {"sit": None, "perform": None, "idle": "off"})  # no fullscreen idle
        self.start(enter=False)
        self.sit()
        self.run_clock(1)
        self.step(0, fullscreen=True)
        self.run_expiring(60, fullscreen=True)
        self.assertNotIn("give_way", self.spatial.diag()["refused"])
        self.assertTrue(self.within())
        self.assertValid()

    def test_a_seated_detour_carries_its_pose_gap_blend_in_and_out(self):
        self.start(families_pack(self.root), enter=False)
        self.sit()
        sit = self.sent[-1]
        self.run_clock(16)
        [read] = [m for m in self.within() if m["clip"] == {"id": "sit_read"}]
        self.assertEqual((read["within"], read["blend_s"]), (sit["behavior_id"], 1.032))
        [cancel] = [m for m in self.log if m["event"] == "behavior_cancel" and m["behavior_id"] == read["behavior_id"]]
        self.assertEqual((cancel["mode"], cancel["fade_s"]), ("fade_out", 1.032))  # back to the sit's own loop
        self.assertValid()

    def test_a_chain_start_the_renderer_rejects_is_drawn_again_from_its_start(self):
        """The renderer holds her body while she stands up from a sit: the chooser does not go on to the rejected
        start's next clip, and the base loop that still plays is not sent again."""
        self.start(enter=False)
        self.spatial.set_motion_prefs({}, {**NO_OVERRIDES, "pools": {
            "idle.t1": [{"clip": "angry_start", "weight": 1}, {"clip": "nod", "weight": 1}]}})
        self.busy = {"angry_start"}
        while not [m for m in self.performs() if m["clip"] == {"id": "angry_start"}]:
            self.run_clock(spatial.MOTION_WAKE)
        start = self.performs()[-1]
        self.assertEqual(self.receipts(start["behavior_id"]), [("rejected", "busy")])
        self.assertEqual(self.spatial.chooser.playhead()[0], "base_loop")
        self.run_clock(2)
        clips = [m["clip"]["id"] for m in self.performs()]
        self.assertNotIn("angry_loop", clips, "the rejected start's loop played without it")
        self.assertEqual(clips[-2:], ["base_loop", "angry_start"])  # the loop the renderer plays on is not sent again
        self.assertEqual(self.spatial.active[start["replaces"]]["spec"]["clip"], {"id": "base_loop"})
        self.busy = set()
        self.run_clock(80)
        clips = [m["clip"]["id"] for m in self.performs()]
        self.assertIn("angry_loop", clips)
        self.assertEqual(clips[clips.index("angry_loop") - 1], "angry_start")
        self.assertValid()

    def test_a_rest_sit_dozes_within_itself(self):
        self.start(enter=False)
        self.sit("rest")
        sit = self.sent[-1]
        self.run_clock(8)
        self.assertEqual([(m["clip"]["id"], m["within"]) for m in self.within()][:1],
                         [("sit_doze", sit["behavior_id"])])

    def test_her_sleep_activity_dozes_within_any_sit(self):
        self.start(enter=False)
        self.sit()
        sit = self.sent[-1]
        self.spatial.set_activity("sleep", None)
        self.run_clock(8)
        self.assertEqual([(m["clip"]["id"], m["within"]) for m in self.within()][:1],
                         [("sit_doze", sit["behavior_id"])])
        self.assertValid()

    def test_an_error_and_her_background_run_play_their_session_pools(self):
        path = self.pack / "animation" / "intent-motion-map.json"
        table = json.loads(path.read_text(encoding="utf-8"))
        table["events"].update({"session.error": {"pool": [{"clip": "shrug"}], "interrupt": "high"},
                                "session.background": {"pool": [{"clip": "nod"}], "interrupt": "mid"}})
        path.write_text(json.dumps(table), encoding="utf-8")
        self.registry.on_intent = self.spatial.motion_intent
        for state, clip in (("error", "shrug"), ("background", "nod")):
            with self.subTest(state=state):
                self.start(enter=False)
                mark = len(self.sent)
                self.registry.set_role_focus({**role("thinking"), "state": state}, generation=self.generation)
                self.flush()
                self.run_clock(5)
                self.assertIn((clip, "session." + state),
                              [(m["clip"]["id"], m["trigger"]["event"]) for m in self.performs()[mark:]])

    def test_a_sit_that_ends_before_the_next_step_has_nothing_played_within_it(self):
        self.start(enter=False)
        self.sit("rest")
        sit = self.sent[-1]
        self.run_clock(1)
        self.receipt(sit["behavior_id"], "completed")
        for _ in range(10):  # the quiet stage reaches the chooser before the motion clock's next step
            self.now += 1
            self.spatial.motion({"kind": "quiet"})
            self.flush()
        self.assertEqual(self.within(), [])
        self.assertValid()

    def test_a_seat_the_renderer_takes_on_its_own_keeps_her_seated_until_it_ends(self):
        for holder in ("window_seat", "seat"):  # dropped on a window top, or on the floor's seat
            with self.subTest(holder=holder):
                self.setUp()
                self.start(enter=False)
                [loop] = self.performs()
                self.spatial.body_report({**BODY, "rev": 1, "holder": "drag"})
                self.receipt(loop["behavior_id"], "cancelled", "user_drag")
                self.spatial.body_report({**BODY, "rev": 2, "holder": holder})
                self.run_clock(30)
                self.assertEqual([m["clip"]["id"] for m in self.performs()[1:] if "within" not in m], [])
                self.assertEqual(self.spatial.posture(), "sit")
                self.spatial.body_report({**BODY, "rev": 3})
                self.run_clock(1)
                self.assertEqual(self.spatial.posture(), "stand")
                stood = self.performs()[1:2]  # her standing loop on the base layer again
                self.assertEqual([(m["clip"], m["layer"], m.get("loop")) for m in stood], [(loop["clip"], "base", True)])
                self.assertValid()

    def test_a_sit_plays_nothing_within_it_until_she_is_seated(self):
        def edit(name, change):
            path = self.pack / name
            doc = json.loads(path.read_text(encoding="utf-8"))
            change(doc)
            path.write_text(json.dumps(doc), encoding="utf-8")
        edit("actor/manifest.json", lambda d: d["clips"].append({"name": "think_end", "length": 1.0, "loop": False}))
        edit("animation/palette-contract.json", lambda d: d["clips"].append({"name": "think_end", "loop": False}))
        edit("animation/intent-motion-map.json", lambda d: d["clips"].update(
            think_loop={"hold_policy": "while_requested", "interruptible": False, "exit": "think_end"},
            think_end={"interruptible": True}))
        edit("interaction/motion-metadata.json", lambda d: d["clips"].update(
            think_end={"stance_start": "stand", "stance_end": "stand"}))
        self.start(enter=False)
        self.spatial.motion_intent({"intent": "think", "state": "thinking", "activity": None, "mood": None,
                                    "display_session": "claude:A"}, False)
        self.run_clock(3)
        self.assertEqual(self.performs()[-1]["clip"], {"id": "think_loop"})
        self.sit()
        sit = self.sent[-1]
        self.run_clock(14)  # her think loop plays out its exit, then the sit's enter clip
        self.assertEqual(self.within(), [])
        self.spatial.motion_intent({"intent": "think", "state": "thinking", "activity": None, "mood": None,
                                    "display_session": "claude:A"}, False)
        self.run_clock(14)
        self.assertEqual([(m["clip"]["id"], m["within"]) for m in self.within()][:1],
                         [("sit_think", sit["behavior_id"])])
        self.assertValid()

    def test_a_rest_sit_that_replaces_her_sit_dozes_and_a_sit_that_replaces_it_does_not(self):
        self.start(enter=False)
        self.sit()
        self.run_clock(2)
        self.assertEqual(self.sit("rest"), (True, None))
        rest = self.sent[-1]
        self.run_clock(8)
        self.assertIn(("sit_doze", rest["behavior_id"]), [(m["clip"]["id"], m["within"]) for m in self.within()])
        self.assertEqual(self.sit(), (True, None))
        count = len(self.within())
        self.run_clock(8)
        self.assertNotIn("sit_doze", [m["clip"]["id"] for m in self.within()[count:]])
        self.assertValid()

    def hover_pack(self):
        """The local pack with a `user.hover` pool of nod, a standing clip."""
        path = self.pack / "animation" / "intent-motion-map.json"
        doc = json.loads(path.read_text(encoding="utf-8"))
        doc["events"]["user.hover"] = {"pool": [{"clip": "nod"}], "interrupt": "user"}
        path.write_text(json.dumps(doc), encoding="utf-8")
        return self.pack

    def published_hover(self):
        snapshot = next(m for m in reversed(self.log) if m["event"] == "snapshot")
        return snapshot["reactions"].get("hover"), self.spatial.reactions().get("hover")

    def test_hover_plays_no_standing_clip_while_she_sits_and_the_standing_one_again_after(self):
        self.start(self.hover_pack(), enter=False)
        self.assertEqual(self.published_hover(), (whole_body("nod"), whole_body("nod")))
        self.sit()
        sit = self.sent[-1]
        self.run_clock(1)
        self.assertEqual(self.published_hover(), (None, None))
        self.receipt(sit["behavior_id"], "completed")
        self.run_clock(1)
        self.assertEqual(self.published_hover(), (whole_body("nod"), whole_body("nod")))
        self.assertValid()

    def test_hover_plays_nothing_while_she_walks(self):
        self.start(self.hover_pack(), enter=False)
        walk = spatial._spec("short_walk", STEP, "tick", None, 0, ("full_body",), ("user_drag",), 0.5, 60.0)
        self.assertEqual(self.spatial.offer(walk), (True, None))
        self.flush()
        walk = self.sent[-1]
        self.run_clock(1)
        self.assertEqual(self.published_hover(), (None, None))
        self.receipt(walk["behavior_id"], "completed")
        self.run_clock(1)
        self.assertEqual(self.published_hover(), (whole_body("nod"), whole_body("nod")))
        self.assertValid()

    def test_a_user_play_that_seats_her_closes_the_standing_reactions_until_it_ends(self):
        self.start(enter=False)
        published = lambda: next(m for m in reversed(self.log) if m["event"] == "snapshot")["reactions"]  # noqa: E731
        self.assertIn("attention_left", published())
        user = {"behavior_id": None, "origin": "user", "resting": False, "clip": "sit_think"}
        self.spatial.motion_state({**user, "phase": "started", "busy": True})
        self.run_clock(1)
        self.assertNotIn("attention_left", published())
        self.spatial.motion_state({**user, "phase": "ended", "busy": False})
        self.run_clock(1)
        self.assertIn("attention_left", published())
        self.assertValid()

    def test_the_lift_and_the_drop_stay_in_the_table_while_she_sits_so_a_drag_lifts_her_at_once(self):
        self.start(enter=False)
        standing = {t: self.spatial.reactions()[t] for t in spatial.BASE_REACTIONS}
        self.sit()
        self.run_clock(1)
        self.assertEqual({t: self.spatial.reactions().get(t) for t in spatial.BASE_REACTIONS}, standing)

    def test_with_lift_roles_a_seated_drag_still_has_the_lift(self):
        self.start(local_pack(Path(self.root) / "roles", {"lift_start": "pat_start", "lift_end": "land"}), enter=False)
        self.sit()
        self.run_clock(1)
        self.assertEqual([r["clip"] for r in self.spatial.reactions().get("drag_lift", [])], ["pat_start"])

    def test_reactions_play_on_her_whole_body_while_she_stands_and_on_her_upper_body_while_she_sits(self):
        self.start(enter=False)
        layers = lambda: {t: {e["layer"] for e in rows} for t, rows in self.spatial.reactions().items()}  # noqa: E731
        self.assertEqual(set().union(*layers().values()), {"base"})
        self.sit()
        sit = self.sent[-1]
        self.run_clock(1)
        for trigger, used in layers().items():
            self.assertEqual(used, {"base" if trigger in spatial.BASE_REACTIONS else "overlay"}, trigger)
        self.receipt(sit["behavior_id"], "completed")
        self.run_clock(1)
        self.assertEqual(set().union(*layers().values()), {"base"})
        self.assertValid()

    def test_reactions_play_on_her_upper_body_in_a_seat_the_renderer_took_on_its_own(self):
        self.start(enter=False)
        layers = lambda: {t: {e["layer"] for e in rows} for t, rows in self.spatial.reactions().items()}  # noqa: E731
        [loop] = self.performs()
        self.spatial.body_report({**BODY, "rev": 1, "holder": "drag"})
        self.receipt(loop["behavior_id"], "cancelled", "user_drag")
        self.spatial.body_report({**BODY, "rev": 2, "holder": "window_seat"})
        self.run_clock(1)
        self.assertEqual(self.spatial.posture(), "sit")
        for trigger, used in layers().items():
            self.assertEqual(used, {"base" if trigger in spatial.BASE_REACTIONS else "overlay"}, trigger)
        self.spatial.body_report({**BODY, "rev": 3})
        self.run_clock(1)
        self.assertEqual(set().union(*layers().values()), {"base"})
        self.assertValid()

    def test_an_air_activity_on_the_intent_stream_never_stands_her_up(self):
        self.start(enter=False)
        self.sit()
        sit = self.sent[-1]
        self.run_clock(2)
        self.spatial.motion_intent({"intent": "idle", "state": None, "activity": "fly", "mood": None,
                                    "display_session": None}, False)
        self.run_clock(4)
        self.assertNotIn(sit["behavior_id"], [c[0] for c in self.cancels()])
        self.assertIn(sit["behavior_id"], self.spatial.active)
        self.assertNotIn({"id": "fly_start"}, [m["clip"] for m in self.performs()])
        self.assertValid()

    def directed(self, **over):
        """The Director's activity layer on: her facts are self.facts, her Behavior publishes to the registry."""
        self.facts = {"focus_state": "idle", "busy_since": None, "tool_since": None, "pending": 0,
                      "presence": "active", "presence_s": 30.0, "focus": False, "own_job": False, "scene": None,
                      "meeting": False, "fullscreen": False, "typing": False, **over}
        self.spatial.director.facts = lambda: dict(self.facts)
        self.behavior = Behavior(self.registry.set_activity, clock=lambda: self.now)
        self.spatial.director.behavior = self.behavior

    def live(self, seconds, check=lambda: None):
        """A poll each second, the motion clock's wakes between them; check() after each poll."""
        for _ in range(round(seconds)):
            self.run_clock(1)
            self.step(0)
            check()

    def test_seated_with_a_long_busy_session_she_thinks_in_her_seat_and_never_flies(self):
        self.start(enter=False)
        self.sit()
        sit = self.sent[-1]
        self.directed(focus_state="thinking", busy_since=self.now - 200)
        self.live(30)
        self.assertNotIn(sit["behavior_id"], [c[0] for c in self.cancels()])
        self.assertIn(sit["behavior_id"], self.spatial.active)
        self.assertEqual((self.registry.activity, self.spatial.chooser.directed), ("think", "think"))
        self.assertNotIn({"id": "fly_start"}, [m["clip"] for m in self.performs()])
        self.assertIn("session.thinking@sit seat posturePick", [m["trigger"]["event"] for m in self.within()])
        self.assertValid()

    def test_the_face_label_is_the_body_activity_the_director_sent_at_every_poll(self):
        (self.pack / "animation" / "motion-graph.json").write_text(json.dumps({"chains": {}, "edges": [
            {"from": "fly_loop", "to": "base_loop", "kind": "exit", "blend_s": 0.9, "runtime_gap_cm": 54.0}]}),
            encoding="utf-8")  # her way down: she flies only with one
        path = self.pack / "presentation.json"
        doc = json.loads(path.read_text(encoding="utf-8"))
        doc["animation"]["data"].append({"file": "animation/motion-graph.json"})
        path.write_text(json.dumps(doc), encoding="utf-8")
        self.start(enter=False)
        self.directed()
        shown = []

        def same():
            self.assertEqual(self.registry.activity, self.spatial.chooser.directed)
            shown.append(self.registry.activity)
        self.live(5, same)
        self.facts.update(focus_state="thinking", busy_since=self.now)
        self.live(routine.FLY_AFTER + 10, same)
        self.facts.update(focus_state="awaiting_approval", busy_since=None, pending=1)
        self.live(5, same)
        self.facts.update(focus_state="idle", pending=0)
        self.behavior.event("dispatch_done")
        self.live(10, same)
        self.facts.update(presence="afk", presence_s=routine.SLEEP_AFTER + 1)
        self.live(5, same)
        runs = [name for i, name in enumerate(shown) if i == 0 or shown[i - 1] != name]
        # the busy session's think spell gives way to a relax spell before she flies
        self.assertEqual(runs, ["relax", "think", "relax", "fly", "wait", "react", "relax", "sleep"])
        self.assertValid()

    def activity(self, name):
        self.spatial.motion({"kind": "activity", "activity": name, "mood": None})

    def test_an_air_activity_without_a_way_down_keeps_her_in_the_air_and_says_so(self):
        written = traced(self.spatial)
        self.start(enter=False)
        self.activity("fly")
        self.run_clock(4)
        self.assertEqual(self.spatial.chooser.posture, "air")
        count = len(self.performs())
        self.activity(None)
        self.run_clock(4)
        self.assertEqual(self.spatial.chooser.posture, "air")
        self.assertNotIn("base_loop", [m["clip"]["id"] for m in self.performs()[count:]])  # no blend down
        [blend] = [e["attrs"] for e in written if e["kind"] == "motion.blend"]
        self.assertEqual(blend, {"from": "air", "to": "stand", "from_clip": "fly_loop", "to_clip": "base_loop",
                                 "gap_cm": None, "blend_s": None, "skipped": True})
        self.assertValid()

    def test_an_air_activity_lands_on_the_graph_s_authored_edge_down_with_its_blend_and_says_so(self):
        """The pack authors an exit from her air loop down to her base over a 54 cm blend: that edge is her way down."""
        (self.pack / "animation" / "motion-graph.json").write_text(json.dumps({"chains": {}, "edges": [
            {"from": "fly_loop", "to": "base_loop", "kind": "exit", "blend_s": 0.9, "runtime_gap_cm": 54.0}]}),
            encoding="utf-8")
        path = self.pack / "presentation.json"
        doc = json.loads(path.read_text(encoding="utf-8"))
        doc["animation"]["data"].append({"file": "animation/motion-graph.json"})
        path.write_text(json.dumps(doc), encoding="utf-8")
        written = traced(self.spatial)
        self.start(enter=False)
        self.activity("fly")
        self.run_clock(4)
        self.assertEqual(self.spatial.chooser.posture, "air")
        count = len(self.performs())
        self.activity(None)
        self.run_clock(4)
        self.assertEqual(self.spatial.chooser.posture, "stand")
        [down] = [m for m in self.performs()[count:] if m["clip"] == {"id": "base_loop"}][:1]
        self.assertEqual(down["blend_s"], 0.9)
        [blend] = [e["attrs"] for e in written if e["kind"] == "motion.blend"]
        self.assertEqual(blend, {"from": "air", "to": "stand", "from_clip": "fly_loop", "to_clip": "base_loop",
                                 "gap_cm": 54.0, "blend_s": 0.9, "skipped": False})
        self.assertValid()

    def test_a_move_to_another_pose_family_without_a_path_blends_and_says_so(self):
        written = traced(self.spatial)
        self.start(families_pack(self.root), enter=False)
        self.spatial.motion({"kind": "intent", "intent": "think", "state": None, "activity": None, "mood": None,
                             "display_session": None})
        self.run_clock(spatial.MOTION_WAKE)
        relax = self.performs()[-1]
        self.assertEqual((relax["clip"], relax["blend_s"]), ({"id": "relax_loop"}, round(blend_seconds(f32(10)), 3)))
        [blend] = [e["attrs"] for e in written if e["kind"] == "motion.blend"]
        self.assertEqual(blend, {"from": "dialog", "to": "relax", "from_clip": "base_loop", "to_clip": "relax_loop",
                                 "gap_cm": 10.0, "blend_s": relax["blend_s"], "skipped": False})
        self.assertValid()

    def test_the_quiet_stage_keeps_her_seated_activity_on_its_loop(self):
        self.assertNotIn("lounge_end", self.lounge_through_quiet("idle"))
        self.assertValid()

    def test_the_quiet_stage_ends_a_task_owned_activity_through_its_exit(self):
        self.assertIn("lounge_end", self.lounge_through_quiet("think"))
        self.assertValid()

    def lounge_through_quiet(self, intent):
        def edit(name, change):
            path = self.pack / name
            doc = json.loads(path.read_text(encoding="utf-8"))
            change(doc)
            path.write_text(json.dumps(doc), encoding="utf-8")
        clips = {"lounge_start": (1.0, False, "stand", "sit", {"next": "lounge_loop"}),
                 "lounge_loop": (2.0, True, "sit", "sit", {"hold_policy": "while_requested", "interruptible": False,
                                                           "exit": "lounge_end"}),
                 "lounge_end": (1.0, False, "sit", "stand", {})}
        edit("actor/manifest.json", lambda d: d["clips"].extend(
            {"name": n, "length": r[0], "loop": r[1]} for n, r in clips.items()))
        edit("animation/palette-contract.json", lambda d: d["clips"].extend(
            {"name": n, "loop": r[1]} for n, r in clips.items()))
        edit("animation/intent-motion-map.json", lambda d: (d["clips"].update({n: r[4] for n, r in clips.items()}),
                                                              d["activities"].update(lounge={"*": ["lounge_start"]})))
        edit("interaction/motion-metadata.json", lambda d: d["clips"].update(
            {n: {"stance_start": r[2], "stance_end": r[3]} for n, r in clips.items()}))
        self.start(enter=False)
        self.spatial.motion({"kind": "intent", "intent": intent, "state": None, "display_session": None})
        self.activity("lounge")
        self.run_clock(3)
        chosen = lambda: [c["clip"] for c in self.spatial.chooser.choices]  # noqa: E731
        self.assertEqual(chosen()[-1], "lounge_loop")
        self.spatial.stage_event("stage.quiet")
        self.run_clock(6)  # three of her loop's cycles
        return chosen()

    def test_offstage_draws_no_tier_chain_and_her_return_does_not_play_one(self):
        def edit(name, change):
            path = self.pack / name
            doc = json.loads(path.read_text(encoding="utf-8"))
            change(doc)
            path.write_text(json.dumps(doc), encoding="utf-8")
        clips = {"nap_start": (1.0, False, {"next": "nap_loop"}),
                 "nap_loop": (2.0, True, {"hold_policy": "while_requested", "interruptible": False, "exit": "nap_end"}),
                 "nap_end": (1.0, False, {})}
        edit("actor/manifest.json", lambda d: d["clips"].extend(
            {"name": n, "length": r[0], "loop": r[1]} for n, r in clips.items()))
        edit("animation/palette-contract.json", lambda d: d["clips"].extend(
            {"name": n, "loop": r[1]} for n, r in clips.items()))
        edit("animation/intent-motion-map.json", lambda d: (d["clips"].update({n: r[2] for n, r in clips.items()}),
                                                              d.update(idle_tiers=[{"after_s": [2, 3], "interval_s": [2, 3],
                                                                                    "pool": [{"clip": "nap_start"}]}])))
        edit("interaction/motion-metadata.json", lambda d: d["clips"].update(
            {n: {"stance_start": "stand", "stance_end": "stand"} for n in clips}))
        self.start(enter=False)
        self.stage = "offstage"
        self.run_clock(30)
        self.assertNotIn("nap_start", [c["clip"] for c in self.spatial.chooser.choices])
        self.stage = "normal"
        self.run_clock(2 * spatial.MOTION_WAKE)
        self.assertNotIn("nap_start", [m["clip"]["id"] for m in self.performs()])
        self.assertValid()

    def test_reactions_play_on_her_upper_body_while_the_chooser_holds_her_in_the_air(self):
        self.start(enter=False)
        layers = lambda: {t: {e["layer"] for e in rows} for t, rows in self.spatial.reactions().items()}  # noqa: E731
        self.activity("fly")
        self.run_clock(2)
        self.assertEqual(self.spatial.chooser.posture, "air")
        for trigger, used in layers().items():
            self.assertEqual(used, {"base" if trigger in spatial.BASE_REACTIONS else "overlay"}, trigger)
        self.assertValid()


    def test_her_reactions_follow_the_clip_she_plays_not_an_air_choice_her_local_reaction_refused(self):
        self.start(enter=False)
        standing = self.spatial.reactions()
        self.spatial.motion_state({"behavior_id": None, "origin": "local", "phase": "started", "resting": False,
                                   "busy": True, "clip": "tap"})
        self.activity("fly")
        self.run_clock(2)
        self.assertEqual(self.spatial.chooser.posture, "air")
        self.assertNotIn("fly_start", [m["clip"]["id"] for m in self.performs()])
        self.assertEqual(self.spatial.reactions(), standing)
        self.assertValid()

THINK = {"think1_start": (1.0, False, {"next": "think1_loop", "interruptible": True}),
         "think1_loop": (2.0, True, {"hold_policy": "while_requested", "interruptible": True})}
# the think chain of a real pack: its loop plays hold_seconds, then its end
TIMED_THINK = {"think1_start": (1.0, False, {"next": "think1_loop", "exit": "think1_end"}),
               "think1_loop": (2.0, True, {"hold_seconds": 10, "next": "think1_end", "exit": "think1_end",
                                           "interruptible": True}),
               "think1_end": (1.0, False, {"next": None})}
# a held think loop that leaves through its end once the request is over
HELD_THINK = {**THINK, "think1_loop": (2.0, True, {"hold_policy": "while_requested", "interruptible": True,
                                                   "exit": "think1_end"}),
              "think1_end": (1.0, False, {"next": None})}


def think_pack(root, clips=THINK):
    """The demo pack in root whose session.thinking starts a chain: think1_start, then its loop think1_loop."""
    pack = Path(root) / "think"
    shutil.copytree(PACK, pack)

    def edit(name, change):
        path = pack / name
        doc = json.loads(path.read_text(encoding="utf-8"))
        change(doc)
        path.write_text(json.dumps(doc), encoding="utf-8")

    def motion_map(m):
        m["clips"].update({name: row[2] for name, row in clips.items()})
        m["events"]["session.thinking"]["pool"] = [{"clip": "think1_start"}]
    edit("presentation.json", lambda d: d.update(id="think"))
    edit("actor/manifest.json", lambda d: d["clips"].extend(
        {"name": n, "length": r[0], "loop": r[1]} for n, r in clips.items()))
    edit("animation/palette-contract.json", lambda d: d["clips"].extend(
        {"name": n, "loop": r[1]} for n, r in clips.items()))
    edit("animation/intent-motion-map.json", motion_map)
    edit("interaction/motion-metadata.json", lambda d: d["clips"].update(
        {n: {"stance_start": "stand", "stance_end": "stand"} for n in clips}))
    return pack


class HandoverTest(SpatialCase):
    """The chooser's performs hand the body over: a chain's next clip, her local reaction, the end of a sit."""
    run_clock, performs, flush = ChooserTest.run_clock, ChooserTest.performs, ChooserTest.flush
    LOCAL = {"behavior_id": None, "origin": "local", "resting": False, "clip": "tap"}

    def setUp(self):
        super().setUp()
        self.stage, self.at = "normal", {}
        self.spatial.stage = lambda: self.stage
        self.registry.on_intent = self.spatial.motion_intent
        self.spatial.use_motion(MotionChooser(PACK))

    def local(self, phase, busy):
        self.spatial.motion_state({**self.LOCAL, "phase": phase, "busy": busy})

    def test_a_session_chain_s_next_loop_goes_out_while_her_turn_speaks(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        self.spatial.use_motion(MotionChooser(think_pack(root)))
        self.run_clock(1)
        self.registry.set_role_focus(role("thinking"), generation=self.generation)
        self.run_clock(spatial.MOTION_WAKE)
        start = self.performs()[-1]
        self.assertEqual((start["clip"], start["trigger"]), ({"id": "think1_start"},
                                                              {"source": "session", "event": "session.thinking"}))
        self.step(0, speaking=True, line_id="l-1")  # the model's turn begins
        self.run_clock(1.5)
        loop = self.performs()[-1]
        self.assertEqual((loop["clip"], loop["trigger"]), ({"id": "think1_loop"},
                                                            {"source": "session", "event": "next of think1_start"}))
        self.assertNotIn("speech", self.spatial.diag()["refused"])
        self.assertValid()

    CHAINS = {"perform": None, "perform/chain": None}

    def think(self, clips, capabilities=CHAINS, unsupported=()):
        """The think pack with clips, the renderer's capabilities (None: no report), and her session thinking, which
        the fake renderer answers rejected / unsupported for the types in unsupported; the perform of the chain's
        start."""
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        if capabilities is not None:
            self.spatial.set_capabilities("think", capabilities)
        self.spatial.use_motion(MotionChooser(think_pack(root, clips)))
        self.run_clock(1)
        self.unsupported = set(unsupported)
        self.registry.set_role_focus(role("thinking"), generation=self.generation)
        self.run_clock(spatial.MOTION_WAKE)
        self.unsupported = set()
        return self.performs()[-1]

    def state(self, behavior_id, clip, phase, busy=True):
        self.spatial.motion_state({"behavior_id": behavior_id, "origin": "agent", "phase": phase, "clip": clip,
                                   "resting": False, "busy": busy})

    def after(self, message):
        return self.performs()[self.performs().index(message) + 1:]

    def test_a_think_chain_goes_out_as_one_base_perform_whose_steps_move_the_chooser(self):
        start = self.think(TIMED_THINK)
        chain = start["behavior_id"]
        self.assertEqual((start["clip"], start["layer"], start["exit"], start["trigger"]["event"]),
                         ({"id": "think1_start", "chain": ["think1_loop", "think1_end"], "hold_s": {"think1_loop": 10}},
                          "base", [], "session.thinking"))
        self.assertFalse({"loop", "ttl_s", "start"} & set(start))
        chooser = self.spatial.chooser
        self.state(chain, "think1_start", "started")
        self.run_clock(0.3)
        self.state(chain, "think1_start", "ended")
        self.state(chain, "think1_loop", "started")  # the renderer's blend went sooner than the chooser's
        self.assertEqual(chooser.playhead()[:2], ("think1_loop", 0.0))
        self.run_clock(4)
        self.state(chain, "think1_loop", "cycle_end")
        self.assertEqual(chooser.playhead()[:2], ("think1_loop", 4.0))
        self.run_clock(5.5)
        self.state(chain, "think1_loop", "ended")
        self.state(chain, "think1_end", "started")
        self.assertEqual(chooser.playhead()[:2], ("think1_end", 0.0))
        self.run_clock(2)
        self.assertEqual(self.after(start), [])  # neither its steps nor the base she goes back to meanwhile
        self.assertEqual(chooser.playhead()[0], "relax_loop")
        self.state(chain, "think1_end", "ended", busy=False)
        self.receipt(chain, "completed")
        [back] = self.after(start)
        self.assertEqual((back["clip"], back["replaces"]), ({"id": "relax_loop"}, None))
        self.assertValid()

    def test_a_held_think_chain_is_renewed_released_with_request_end_and_its_completed_ends_the_request(self):
        start = self.think(HELD_THINK)
        self.assertEqual((start["clip"], start["exit"], start["ttl_s"]),
                         ({"id": "think1_start", "chain": ["think1_loop", "think1_end"], "hold": "think1_loop",
                           "release": "now"}, ["request_end"], spatial.LOOP_TTL))
        self.run_clock(25)
        [renewal] = self.after(start)
        self.assertEqual((renewal["clip"], renewal["replaces"]), (start["clip"], start["behavior_id"]))
        chain, chooser = renewal["behavior_id"], self.spatial.chooser
        self.state(chain, "think1_loop", "cycle_end")
        self.registry.set_role_focus(role("done"), generation=self.generation)
        self.run_clock(spatial.MOTION_WAKE)
        self.assertEqual(self.cancels(), [(chain, "exit", "request_end")])
        self.assertEqual(self.after(renewal), [])  # the renderer plays the end clip itself
        self.state(chain, "think1_loop", "ended")
        self.state(chain, "think1_end", "started")
        self.receipt(chain, "completed")
        self.run_clock(spatial.MOTION_WAKE)
        self.assertIsNone(chooser.requested)
        self.run_clock(1)
        self.assertEqual([m["clip"] for m in self.after(renewal)], [{"id": "relax_loop"}, {"id": "cheer"}])
        self.assertValid()

    def test_a_chain_held_on_its_last_step_that_the_chooser_left_while_her_local_reaction_held_her_is_not_renewed(self):
        start = self.think(THINK)
        chain = start["behavior_id"]
        self.assertEqual((start["clip"]["chain"], start["clip"]["hold"]), (["think1_loop"], "think1_loop"))
        self.run_clock(2)
        self.local("started", True)  # on the overlay: the chain plays on
        self.registry.set_role_focus(role("done"), generation=self.generation)
        self.run_clock(3)
        self.assertEqual(self.after(start), [])
        self.local("ended", False)
        self.flush()
        self.run_clock(30)
        after = self.after(start)
        self.assertEqual([m for m in after if "chain" in m["clip"]], [])
        self.assertNotIn(chain, self.spatial.active)
        self.assertEqual(self.spatial.chooser.playhead()[0], after[-1]["clip"]["id"])
        self.assertIn(after[-1]["behavior_id"], self.spatial.active)
        self.assertValid()

    def test_a_chain_perform_rejected_unsupported_falls_back_to_one_perform_per_clip(self):
        start = self.think(TIMED_THINK, unsupported={"perform"})
        self.assertIn("chain", start["clip"])
        self.assertEqual(self.receipts(start["behavior_id"]), [("rejected", "unsupported")])
        self.assertEqual(self.spatial.diag()["unsupported"], {})  # her other performs still go out
        self.registry.set_role_focus(role("done"), generation=self.generation)
        self.run_clock(3)
        self.assertIn({"id": "cheer"}, [m["clip"] for m in self.after(start)])
        self.registry.set_role_focus(role("thinking"), generation=self.generation)
        self.run_clock(30)
        self.assertNotIn("chain", self.performs()[-1]["clip"])
        self.assertFalse(self.chains_again())
        self.spatial.set_capabilities("think", {**self.CHAINS, "face": None})  # a new report: chains again
        self.assertTrue(self.chains_again())

    def chains_again(self):
        """Whether her session's next thinking, after a done, goes out as a chain perform."""
        count = len(self.performs())
        self.registry.set_role_focus(role("done"), generation=self.generation)
        self.run_clock(3)
        self.registry.set_role_focus(role("thinking"), generation=self.generation)
        self.run_clock(30)
        return any("chain" in m["clip"] for m in self.performs()[count:])

    def test_a_rejected_unsupported_of_the_last_character_s_perform_leaves_the_new_character_s_report(self):
        start = self.think(TIMED_THINK)
        self.unity.pop(start["behavior_id"])  # the old renderer answers it later
        self.spatial.cancel_all("character_switch")
        self.flush()
        self.spatial.set_capabilities("next", {**self.CHAINS, "observe": None})
        self.assertEqual(self.receipt(start["behavior_id"], "rejected", "unsupported"), (True, None))
        self.assertEqual(self.spatial.diag()["unsupported"], {})
        self.assertTrue(self.chains_again())

    def test_a_chain_perform_the_renderer_cancels_leaves_the_chooser_on_what_the_base_layer_plays(self):
        start = self.think(TIMED_THINK)
        self.run_clock(2)
        self.assertEqual(self.spatial.chooser.playhead()[0], "think1_loop")
        self.receipt(start["behavior_id"], "cancelled", "give_way")
        self.assertEqual(self.spatial.chooser.playhead()[0], "base_loop")
        self.run_clock(spatial.MOTION_WAKE)
        self.assertEqual([m["clip"] for m in self.after(start)], [{"id": "base_loop"}])
        self.assertValid()

    def test_a_held_chain_is_released_now_where_the_chooser_leaves_its_loop_at_once(self):
        for row, release in (({"interruptible": True}, "now"), ({"exit_condition": "immediate"}, "now"),
                             ({"interruptible": True, "exit_condition": "cycle_end"}, "cycle_end"), ({}, "cycle_end")):
            with self.subTest(row=row):
                self.setUp()
                start = self.think({**HELD_THINK, "think1_loop": (2.0, True, {"hold_policy": "while_requested",
                                                                              "exit": "think1_end", **row})})
                self.assertEqual((start["clip"]["hold"], start["clip"]["release"]), ("think1_loop", release))

    def choose(self, clip, why, kind="pick", **fields):
        """The chooser's choice of clip, proposed at the next wake: a pick from the pool why names, else of kind with
        fields."""
        choice = {"clip": clip, "why": why, "t_s": self.spatial.chooser.t_s, "id": None, "kind": kind, "plan": None,
                  **({"pool": why} if kind == "pick" else {}), **fields}
        with self.spatial._lock:
            self.spatial._chosen.append((choice, None, "event", None, (self.spatial.trace_id(), None)))

    def test_a_restart_of_the_running_chain_that_may_not_start_leaves_the_chain_running(self):
        for hold in ("user_play", "fullscreen"):
            with self.subTest(hold=hold):
                self.setUp()
                start = self.think(TIMED_THINK)
                chain = start["behavior_id"]
                self.run_clock(0.5)
                if hold == "user_play":
                    self.spatial.user_play(True)  # a perform does not hold her body against it
                else:
                    # the poll observed it outside the lock, and gives way once it holds the lock
                    self.spatial._seen = {**self.spatial._seen, "fullscreen": True}
                self.flush()
                self.choose("think1_start", "session.thinking")
                self.run_clock(spatial.MOTION_WAKE)
                self.assertIn(chain, self.spatial.active)
                self.assertEqual(self.cancels(), [])
                self.assertEqual(self.after(start), [])
        self.setUp()
        start = self.think(TIMED_THINK)
        self.run_clock(0.5)
        self.choose("think1_start", "session.thinking")
        self.run_clock(spatial.MOTION_WAKE)
        [again] = self.after(start)
        self.assertEqual(self.cancels(), [(start["behavior_id"], "replaced", None)])
        self.assertEqual((again["clip"], again["replaces"]), (start["clip"], None))
        self.assertLess(self.log.index(next(m for m in self.log if m["event"] == "behavior_cancel")),
                        self.log.index(again))
        self.assertValid()

    def test_a_late_state_of_a_chain_that_ended_moves_nothing(self):
        start = self.think(TIMED_THINK)
        old, chooser = start["behavior_id"], self.spatial.chooser
        self.run_clock(0.3)
        self.choose("think1_start", "session.thinking")
        self.run_clock(spatial.MOTION_WAKE)
        [again] = self.after(start)
        self.state(again["behavior_id"], "think1_start", "started")
        before = chooser.playhead()
        self.state(old, "think1_end", "started")
        self.state(old, "think1_start", "ended")
        self.assertEqual(chooser.playhead(), before)
        self.assertValid()

    def test_a_late_or_repeated_start_of_a_step_leaves_the_step_the_renderer_plays(self):
        start = self.think(TIMED_THINK)
        chain, chooser = start["behavior_id"], self.spatial.chooser
        self.run_clock(0.3)
        self.state(chain, "think1_loop", "started")
        since = chooser.t_s
        self.run_clock(0.5)
        self.state(chain, "think1_start", "started")  # the intro's started arrives late
        self.state(chain, "think1_loop", "started")
        self.busy = {"wave"}  # a rejected one-shot puts the chooser back on the step the renderer plays
        self.spatial.motion({"kind": "event", "key": "user.greet"})
        self.flush()
        clip, time_s, _ = chooser.playhead()
        self.assertEqual(clip, "think1_loop")
        self.assertAlmostEqual(time_s, chooser.t_s - since)
        self.assertGreater(time_s, 0.4)
        self.assertValid()

    def test_a_greeting_that_draws_the_chain_s_end_clip_goes_out_as_its_own_perform(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        pack = think_pack(root, TIMED_THINK)
        path = pack / "animation" / "intent-motion-map.json"
        doc = json.loads(path.read_text(encoding="utf-8"))
        doc["events"]["user.greet"]["pool"] = [{"clip": "think1_end"}]
        path.write_text(json.dumps(doc), encoding="utf-8")
        self.spatial.set_capabilities("think", self.CHAINS)
        self.spatial.use_motion(MotionChooser(pack))
        self.run_clock(1)
        self.registry.set_role_focus(role("thinking"), generation=self.generation)
        self.run_clock(spatial.MOTION_WAKE)
        start = self.performs()[-1]
        chain = start["behavior_id"]
        self.state(chain, "think1_start", "started")
        self.run_clock(0.3)
        self.state(chain, "think1_start", "ended")
        self.state(chain, "think1_loop", "started")
        self.run_clock(2)
        self.spatial.motion({"kind": "event", "key": "user.greet"})
        self.flush()
        [greet] = self.after(start)
        self.assertEqual((greet["clip"], greet["trigger"]["event"], greet["replaces"]),
                         ({"id": "think1_end"}, "user.greet", chain))
        self.assertIn(greet["behavior_id"], self.spatial.active)
        self.assertValid()

    def play_timed_think_to_its_end(self):
        """A timed think chain the renderer has played to its end clip, which it still plays; its perform."""
        start = self.think(TIMED_THINK)
        chain = start["behavior_id"]
        self.state(chain, "think1_start", "started")
        self.run_clock(0.3)
        self.state(chain, "think1_start", "ended")
        self.state(chain, "think1_loop", "started")
        self.run_clock(9.5)
        self.state(chain, "think1_loop", "ended")
        self.state(chain, "think1_end", "started")
        return start

    def test_the_latest_choice_that_waits_for_a_chain_s_end_goes_out_at_its_end(self):
        start = self.play_timed_think_to_its_end()
        self.run_clock(2)
        self.assertEqual(self.spatial.chooser.playhead()[0], "relax_loop")
        self.spatial.motion({"kind": "event", "key": "user.greet"})
        self.flush()
        self.assertEqual(self.spatial.chooser.playhead()[0], "wave")
        self.assertEqual(self.after(start), [])
        self.state(start["behavior_id"], "think1_end", "ended", busy=False)
        self.receipt(start["behavior_id"], "completed")
        [wave] = self.after(start)
        self.assertEqual((wave["clip"], wave["layer"]), ({"id": "wave"}, "base"))
        self.assertIn(wave["behavior_id"], self.spatial.active)
        self.assertValid()

    def test_a_choice_of_the_ending_chain_s_own_start_that_waits_goes_out_at_its_end(self):
        start = self.play_timed_think_to_its_end()
        chain, chooser = start["behavior_id"], self.spatial.chooser
        self.run_clock(0.3)
        chooser.report_playhead("think1_start", 0.0)  # the chooser starts the same chain again
        self.choose("think1_start", "session.thinking")
        self.run_clock(spatial.MOTION_WAKE)
        self.assertEqual(self.after(start), [])
        self.state(chain, "think1_end", "ended", busy=False)
        self.receipt(chain, "completed")
        [again] = self.after(start)
        self.assertEqual((again["clip"]["id"], again["replaces"]), ("think1_start", None))
        self.assertIn(again["behavior_id"], self.spatial.active)
        self.assertEqual(chooser.playhead()[0], "think1_start")
        self.assertValid()

    def test_a_chain_start_and_its_next_that_wait_for_a_chain_s_end_go_out_from_that_start(self):
        start = self.play_timed_think_to_its_end()
        chain, chooser = start["behavior_id"], self.spatial.chooser
        self.run_clock(2)
        chooser.report_playhead("to_relax", 0.0)  # the chooser, ahead of the renderer, starts a chain
        self.choose("to_relax", "toward relax_loop", "bridge", toward="relax_loop")
        self.run_clock(spatial.MOTION_WAKE)
        chooser.report_playhead("relax_loop", 0.0)  # and plays it on to its next before the renderer's chain ends
        self.choose("relax_loop", "next of to_relax", "chain", step="next", after="to_relax")
        self.run_clock(spatial.MOTION_WAKE)
        self.assertEqual(self.after(start), [])
        self.state(chain, "think1_end", "ended", busy=False)
        self.receipt(chain, "completed")
        [first] = self.after(start)
        self.assertEqual((first["clip"]["id"], first["layer"]), ("to_relax", "base"))
        self.assertEqual(chooser.playhead()[:2], ("to_relax", 0.0))
        self.assertValid()

    def test_a_chain_perform_that_runs_out_before_its_receipt_leaves_the_chooser_on_what_the_base_layer_plays(self):
        start = self.play_timed_think_to_its_end()
        chain, chooser = start["behavior_id"], self.spatial.chooser
        self.run_clock(2)
        self.unity.pop(chain)  # the renderer's expired comes later
        self.now = start["expires_at_ms"] / 1000 + 0.05
        self.spatial.poll()
        self.flush()
        self.assertNotIn(chain, self.spatial.active)
        self.assertEqual(chooser.playhead()[0], "base_loop")
        self.receipt(chain, "expired")
        self.run_clock(spatial.MOTION_WAKE)
        [back] = self.after(start)
        self.assertEqual((back["clip"], back["layer"]), ({"id": "base_loop"}, "base"))
        self.assertIn(back["behavior_id"], self.spatial.active)
        self.assertValid()

    def test_a_report_without_perform_chain_ends_the_chain_perform_and_her_next_base_perform_is_one_clip(self):
        start = self.think(HELD_THINK)
        chain = start["behavior_id"]
        self.run_clock(2)
        self.spatial.set_capabilities("think", {"perform": None})
        self.flush()
        self.assertEqual(self.cancels(), [(chain, "switch_off", None)])
        self.assertNotIn(chain, self.spatial.active)
        self.run_clock(3)
        after = self.after(start)
        self.assertEqual([m["clip"] for m in after][:1], [{"id": "think1_start"}])
        self.assertFalse([m for m in after if "chain" in m["clip"]])
        self.assertIn(after[-1]["behavior_id"], self.spatial.active)
        self.assertValid()

    def test_a_report_without_perform_ends_the_chain_perform_and_the_chooser_goes_on_from_the_rest_loop(self):
        start = self.think(HELD_THINK)
        self.run_clock(2)
        self.assertEqual(self.spatial.chooser.playhead()[0], "think1_loop")
        self.spatial.set_capabilities("think", {"perform": "no clips"})
        self.flush()
        self.assertEqual(self.cancels(), [(start["behavior_id"], "switch_off", None)])
        self.assertEqual(self.spatial.chooser.playhead()[0], "base_loop")

    def test_a_chain_whose_lease_or_timed_loop_it_cannot_carry_goes_out_one_clip_per_perform(self):
        long_loop = {**HELD_THINK, "think1_loop": (9.0, True, HELD_THINK["think1_loop"][2]),
                     "think1_end": (1.5, False, {"next": None})}  # one more cycle and the end outlast LOOP_RENEW
        no_time = {**TIMED_THINK, "think1_loop": (2.0, True, {**TIMED_THINK["think1_loop"][2], "hold_seconds": 0.0004})}
        for clips in (long_loop, no_time):
            with self.subTest(clips=clips["think1_loop"]):
                self.setUp()
                start = self.think(clips)
                self.assertEqual(start["clip"], {"id": "think1_start"})
        self.setUp()
        fits = {**long_loop, "think1_end": (1.0, False, {"next": None})}
        self.assertEqual(self.think(fits)["clip"]["hold"], "think1_loop")

    def test_the_exit_of_a_session_loop_keeps_the_session_source(self):
        self.think(HELD_THINK, None)
        self.run_clock(3)
        self.assertEqual((self.performs()[-1]["clip"], self.performs()[-1]["trigger"]["source"]),
                         ({"id": "think1_loop"}, "session"))
        self.registry.set_role_focus(role("done"), generation=self.generation)
        self.run_clock(spatial.MOTION_WAKE)
        end = next(m for m in self.performs() if m["clip"] == {"id": "think1_end"})
        self.assertEqual(end["trigger"], {"source": "session", "event": "exit of think1_loop"})
        self.assertValid()

    def test_a_held_think_chain_the_renderer_cancels_starts_again_from_its_start(self):
        start = self.think(HELD_THINK)
        chooser = self.spatial.chooser
        self.run_clock(2)
        self.receipt(start["behavior_id"], "cancelled", "give_way")
        self.assertEqual(chooser.playhead()[0], "base_loop")
        self.run_clock(5)
        again = [m for m in self.after(start) if m["clip"]["id"] == "think1_start"]
        self.assertEqual(len(again), 1)
        self.assertEqual(again[0]["clip"]["hold"], "think1_loop")
        self.assertIn(again[0]["behavior_id"], self.spatial.active)
        self.assertEqual(chooser.requested.start, "think1_start")
        self.assertValid()

    def sit_think(self):
        """The held think pack whose start sits her down onto its loop, one perform per clip as efw plays them, and her
        session thinking; the perform of the chain's start."""
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        pack = think_pack(root, HELD_THINK)
        path = pack / "interaction" / "motion-metadata.json"
        doc = json.loads(path.read_text(encoding="utf-8"))
        doc["clips"].update({"think1_start": {"stance_start": "stand", "stance_end": "sit"},
                             "think1_loop": {"stance_start": "sit", "stance_end": "sit"},
                             "think1_end": {"stance_start": "sit", "stance_end": "stand"}})
        path.write_text(json.dumps(doc), encoding="utf-8")
        self.spatial.use_motion(MotionChooser(pack))
        self.run_clock(1)
        self.registry.set_role_focus(role("thinking"), generation=self.generation)
        self.run_clock(spatial.MOTION_WAKE)
        return self.performs()[-1]

    def thinks_after(self, message):
        return [m["clip"]["id"] for m in self.after(message) if m["clip"]["id"].startswith("think1_")]

    def test_a_sitting_loop_the_renderer_cancels_sits_her_down_again_from_its_chain_s_start(self):
        start = self.sit_think()
        self.run_clock(2)
        loop = self.performs()[-1]
        self.assertEqual(loop["clip"], {"id": "think1_loop"})
        self.assertEqual(self.spatial.chooser.posture, "sit")
        self.receipt(loop["behavior_id"], "cancelled", "replaced")  # a give-way walk stood her up
        self.run_clock(12)
        self.assertEqual(self.thinks_after(loop)[:1], ["think1_start"])
        self.assertValid()

    def test_a_sitting_loop_the_renderer_drops_again_right_after_its_restart_is_not_started_a_third_time(self):
        self.sit_think()
        self.run_clock(2)
        loop = self.performs()[-1]
        self.receipt(loop["behavior_id"], "cancelled", "replaced")
        while not [m for m in self.after(loop) if m["clip"]["id"] == "think1_loop"]:
            self.run_clock(0.1)
        again = [m for m in self.after(loop) if m["clip"]["id"] == "think1_loop"][0]
        self.receipt(again["behavior_id"], "cancelled", "replaced")
        self.run_clock(12)
        self.assertEqual(self.thinks_after(again).count("think1_start"), 0)
        self.assertValid()

    def test_a_sitting_loop_the_renderer_rejects_busy_sits_her_down_again_from_its_chain_s_start(self):
        start = self.sit_think()
        self.run_clock(0.5)
        self.receipt(start["behavior_id"], "completed")  # the renderer stands her on its rest loop
        self.busy = {"think1_loop"}  # a give-way walk holds her body
        self.run_clock(1)
        loop = self.after(start)[0]
        self.assertEqual(loop["clip"], {"id": "think1_loop"})
        self.assertEqual(self.receipts(loop["behavior_id"]), [("rejected", "busy")])
        self.busy = set()
        self.run_clock(12)
        self.assertEqual(self.thinks_after(loop)[:1], ["think1_start"])
        self.assertValid()

    def test_an_interrupted_request_that_stops_is_over_and_what_it_left_pending_goes_on(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        chooser = MotionChooser(think_pack(root, HELD_THINK))
        for _ in range(60):
            chooser.tick()
        chooser.send({"kind": "event", "key": "session.thinking"})
        for _ in range(30):
            chooser.tick()
        self.assertEqual(chooser.requested.start, "think1_start")
        chooser.interrupt("think1_loop", 0.5)  # a clip of the request: nothing changes
        self.assertEqual(chooser.requested.start, "think1_start")
        chooser.send({"kind": "event", "key": "user.greet"})
        self.assertTrue(chooser.requested.stopping)
        chooser.interrupt("base_loop", 0.0)
        self.assertEqual((chooser.requested, chooser.pending), (None, ("event", "user.greet")))
        choices = [c for _ in range(130) for c in chooser.tick()]
        self.assertIn("wave", [c["clip"] for c in choices])

    def test_a_held_think_chain_the_fullscreen_give_way_cancels_starts_again_once_it_is_over(self):
        start = self.think(HELD_THINK)
        chooser = self.spatial.chooser
        self.run_clock(2)
        self.step(0, fullscreen=True)
        self.assertIn((start["behavior_id"], "fullscreen", None), self.cancels())
        self.run_clock(5)
        self.step(0, fullscreen=False)
        self.run_clock(5)
        think = [m for m in self.after(start) if m["clip"]["id"].startswith("think1_")
                 and m["behavior_id"] in self.spatial.active]
        self.assertEqual(len(think), 1)
        self.assertIsNotNone(chooser.requested)
        self.assertIn(chooser.playhead()[0], ("think1_start", "think1_loop"))
        self.assertValid()

    def test_a_fullscreen_refusal_leaves_the_chooser_on_what_her_base_layer_plays(self):
        self.run_clock(1)
        self.step(0, fullscreen=True)
        chooser, count = self.spatial.chooser, len(self.performs())
        self.spatial.motion({"kind": "event", "key": "user.greet"})
        self.flush()
        self.assertEqual(self.spatial.diag()["refused"], {"give_way": 1})
        self.assertEqual(chooser.playhead()[0], "base_loop")
        self.run_clock(5)
        self.assertEqual(self.spatial.diag()["refused"], {"give_way": 1})
        self.assertEqual({m["clip"]["id"] for m in self.performs()[count:]} - {"base_loop"}, set())
        self.assertValid()

    def greeting(self):
        """Her greeting, a chosen one-shot on her base layer, as it starts to play; its perform."""
        self.run_clock(1)
        self.spatial.motion({"kind": "event", "key": "user.greet"})
        self.flush()
        wave = self.performs()[-1]
        self.assertEqual(wave["clip"], {"id": "wave"})
        self.assertTrue(self.spatial.performing())
        return wave

    def test_no_proposal_of_priority_1_cuts_her_chosen_one_shot(self):
        wave = self.greeting()
        walk = spatial._spec("short_walk", STEP, "user", "focus_change", 1, ("full_body",), ("user_drag",), 0.5, 60.0)
        self.assertEqual(self.spatial.offer(walk), (False, "busy"))  # it waits for the greeting to play out
        self.assertIn(wave["behavior_id"], self.spatial.active)
        self.assertEqual(self.spatial.offer(perform(self.generation)), (True, None))
        self.flush()
        self.assertEqual(self.sent[-1]["behavior_id"], wave["behavior_id"])  # it waits for the greeting to play out
        self.assertNotIn(wave["behavior_id"], [c[0] for c in self.cancels()])
        self.step(self.spatial.chooser.pack.lengths["wave"] + spatial.POLL)
        action = self.sent[-1]
        self.assertEqual((action["type"], action["action"]["id"], "start" in action), ("perform", "dialog_single_wave1", False))
        self.assertValid()

    def test_a_reply_perform_waits_for_her_walk_and_goes_out_once_it_is_over(self):
        written = traced(self.spatial)
        walk = spatial._spec("short_walk", STEP, "user", "focus_change", 0, ("full_body",),
                             ("user_typing", "user_drag", "speech_start"), 0.5, 60.0)
        self.assertEqual(self.spatial.offer(walk), (True, None))
        self.flush()
        walk = self.sent[-1]
        self.assertEqual(self.spatial.offer(perform(self.generation)), (True, None))
        self.flush()
        for _ in range(3):
            self.step(1)
        self.assertEqual(self.sent[-1]["behavior_id"], walk["behavior_id"])
        self.assertIn(walk["behavior_id"], self.spatial.active)
        self.assertNotIn(walk["behavior_id"], [c[0] for c in self.cancels()])
        self.assertTrue(self.spatial.performing())  # the Director proposes nothing over it meanwhile
        self.receipt(walk["behavior_id"], "completed")  # she arrived
        self.step(1)
        action = self.sent[-1]
        self.assertEqual((action["type"], action["action"]["id"], action["replaces"]),
                         ("perform", "dialog_single_wave1", None))
        self.assertLessEqual(len([e for e in written if e["kind"] == "behavior.refused"]), 1)
        self.assertValid()

    def test_a_perform_deferred_behind_her_walk_waits_for_the_walk_whatever_frees_her_body_meanwhile(self):
        walk = spatial._spec("short_walk", STEP, "user", "focus_change", 0, ("full_body",), ("user_drag",), 0.5, 60.0)
        self.assertEqual(self.spatial.offer(walk), (True, None))
        self.flush()
        walk, action, offered = self.sent[-1], perform(self.generation), self.now
        expires = action["expires_at_ms"]
        self.assertEqual(self.spatial.offer(action), (True, None))
        self.step(spatial.BUSY_FOR + 1)  # without a body_state, a busy refusal lapses while she still walks
        self.assertEqual(self.sent[-1]["behavior_id"], walk["behavior_id"])
        self.receipt(walk["behavior_id"], "completed")  # it goes out as the walk ends
        sent = self.sent[-1]
        self.assertEqual(sent["behavior_id"], action["behavior_id"])
        self.assertEqual(sent["expires_at_ms"], expires + round((self.now - offered) * 1000))  # it waited this long
        self.assertValid()

    def test_a_deferred_perform_refused_once_it_may_go_out_tells_its_receipt(self):
        walk = spatial._spec("short_walk", STEP, "user", "focus_change", 0, ("full_body",), ("user_drag",), 0.5, 60.0)
        self.spatial.offer(walk)
        self.flush()
        heard, action = [], perform(self.generation)
        action["receipt"] = lambda phase, reason: heard.append((phase, reason))
        self.assertEqual(self.spatial.offer(action), (True, None))
        self.generation += 1  # the turn moved on while she walked
        self.receipt(self.sent[-1]["behavior_id"], "completed", generation=self.generation - 1)
        self.step(1)
        self.assertEqual(heard, [("rejected", "stale")])
        self.assertNotIn(action["behavior_id"], [m["behavior_id"] for m in self.sent])

    def walking(self):
        """Her walk as it runs; its message."""
        walk = spatial._spec("short_walk", STEP, "user", "focus_change", 0, ("full_body",), ("user_drag",), 0.5, 60.0)
        self.assertEqual(self.spatial.offer(walk), (True, None))
        self.flush()
        return self.sent[-1]

    def test_a_deferred_perform_without_a_receipt_refused_once_it_may_go_out_writes_its_fallback(self):
        walk = self.walking()
        written, action = traced(self.spatial), perform(self.generation)
        self.assertEqual(self.spatial.offer(action), (True, None))
        self.generation += 1  # the turn moved on while she walked
        self.receipt(walk["behavior_id"], "completed", generation=self.generation - 1)
        self.step(1)
        self.assertEqual([(e["trace_id"], e["attrs"]) for e in written if e["kind"] == "motion.fallback"],
                         [("trace-1", {"reason": "stale"})])

    def test_a_deferred_perform_goes_out_before_a_newer_one_offered_once_her_walk_is_over(self):
        walk = self.walking()
        older, newer = perform(self.generation), {**perform(self.generation), "behavior_id": "b-ga-fedcba9876543210"}
        self.assertEqual(self.spatial.offer(older), (True, None))
        self.receipt(walk["behavior_id"], "completed")
        self.assertEqual(self.spatial.offer(newer), (True, None))
        self.flush()
        self.step(1)
        self.assertEqual([m["behavior_id"] for m in self.sent][-2:], [older["behavior_id"], newer["behavior_id"]])
        self.assertValid()

    def test_a_deferred_perform_ends_expired_at_the_end_of_its_own_lifetime_or_with_everything_cancelled(self):
        for end in ("walked_past_it", "cancel_all"):
            with self.subTest(end=end):
                self.setUp()
                walk = self.walking()
                heard, action = [], perform(self.generation)
                action["expires_at_ms"] = int((self.now + 2.0) * 1000)
                action["receipt"] = lambda phase, reason: heard.append((phase, reason))
                self.assertEqual(self.spatial.offer(action), (True, None))
                if end == "cancel_all":
                    self.spatial.cancel_all("hidden")
                    self.flush()
                else:
                    self.step(3)
                    self.receipt(walk["behavior_id"], "completed")
                for _ in range(3):
                    self.step(1)
                self.assertEqual(heard, [("rejected", "expired")])
                self.assertNotIn(action["behavior_id"], [m["behavior_id"] for m in self.sent])

    def unanswered(self):
        """What Spatial published since, which the renderer does not answer yet."""
        for message in self.registry.intents_since(self.seen):
            self.seen = message["seq"]
            if message.get("event") == "behavior":
                self.sent.append(message)

    def test_a_perform_offered_before_the_successor_of_her_greeting_runs_waits_for_it(self):
        wave = self.greeting()
        self.flush = self.unanswered
        self.run_clock(self.spatial.chooser.pack.lengths["wave"] + spatial.MOTION_WAKE)
        [successor] = self.after(wave)
        self.assertEqual(successor.get("start"), "after_exit")
        action = perform(self.generation)
        self.assertEqual(self.spatial.offer(action), (True, None))
        self.unanswered()
        self.assertNotIn(action["behavior_id"], [m["behavior_id"] for m in self.sent])

    def test_a_generated_motion_offered_during_her_greeting_goes_out_once_the_greeting_is_over(self):
        wave = self.greeting()
        motion = {**perform(self.generation), "behavior_id": "b-gm-0123456789abcdef"}
        del motion["action"]
        motion["motion"] = {"id": "gm-0123456789abcdef", "package": "pkg@1.0.0", "length_s": 2.0}
        offered, expires = self.now, motion["expires_at_ms"]
        self.assertEqual(self.spatial.offer(motion), (True, None))
        self.flush()
        self.assertEqual(self.sent[-1]["behavior_id"], wave["behavior_id"])  # the renderer would cut the greeting
        self.step(self.spatial.chooser.pack.lengths["wave"] + spatial.POLL)
        sent = self.sent[-1]
        self.assertEqual((sent["behavior_id"], "start" in sent), (motion["behavior_id"], False))
        self.assertEqual(sent["expires_at_ms"], expires + round((self.now - offered) * 1000))
        self.assertValid()

    def test_a_session_intent_that_comes_while_her_greeting_plays_goes_in_once_it_is_over(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        self.spatial.set_capabilities("think", self.CHAINS)
        self.spatial.use_motion(MotionChooser(think_pack(root, TIMED_THINK)))
        wave = self.greeting()
        self.registry.set_role_focus(role("thinking"), generation=self.generation)
        self.run_clock(0.5)
        self.assertEqual(self.after(wave), [])
        self.run_clock(self.spatial.chooser.pack.lengths["wave"] + 0.5)
        self.assertIn("think1_start", [m["clip"]["id"] for m in self.after(wave)])
        self.assertValid()

    def test_a_session_intent_that_comes_while_she_gives_way_standing_goes_in_once_the_give_way_is_over(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        self.spatial.set_capabilities("think", self.CHAINS)
        self.spatial.use_motion(MotionChooser(think_pack(root, TIMED_THINK)))
        self.run_clock(1)
        self.step(0, fullscreen=True)
        count = len(self.performs())
        self.registry.set_role_focus(role("thinking"), generation=self.generation)
        self.run_clock(2)
        self.step(0, fullscreen=False)
        self.run_clock(2)
        self.assertIn("think1_start", [m["clip"]["id"] for m in self.performs()[count:]])
        self.assertValid()

    def test_her_one_shot_counts_its_length_from_the_renderers_running_receipt(self):
        wave = self.greeting()
        length = self.spatial.chooser.pack.lengths["wave"]
        self.assertEqual(wave["expires_at_ms"], int((self.now + length + spatial.ONE_SHOT_WAIT) * 1000))
        self.step(length + spatial.POLL - 0.2)
        self.assertIn(wave["behavior_id"], self.spatial.active)
        self.step(0.4)  # no completed receipt came a poll after its length from running: it played out
        self.assertNotIn(wave["behavior_id"], self.spatial.active)
        self.assertFalse(self.spatial.performing())

    def test_a_perform_counts_its_length_from_the_running_receipt_else_the_watchdog(self):
        action = perform(self.generation)
        action["expires_at_ms"] = int((self.now + 2.0 + spatial.ONE_SHOT_WAIT) * 1000)
        self.assertEqual(self.spatial.offer(action), (True, None))
        self.now += 3.0  # the renderer starts it late, as once a generated motion's files came, and never completes it
        self.flush()
        self.step(1.9 + spatial.POLL)
        self.assertIn(action["behavior_id"], self.spatial.active)
        self.step(0.2)
        self.assertNotIn(action["behavior_id"], self.spatial.active)
        self.assertIn((action["behavior_id"], "expired", None), self.cancels())
        self.setUp()
        action = perform(self.generation)
        action["expires_at_ms"] = int((self.now + 2.0 + spatial.ONE_SHOT_WAIT) * 1000)
        self.spatial.offer(action)  # no receipt at all: only the watchdog ends it
        self.now += 2.0 + spatial.ONE_SHOT_WAIT - 0.1
        self.spatial.poll()
        self.assertIn(action["behavior_id"], self.spatial.active)
        self.now += 0.2
        self.spatial.poll()
        self.assertNotIn(action["behavior_id"], self.spatial.active)

    def test_the_guide_above_priority_1_and_the_give_way_end_her_chosen_one_shot_at_once(self):
        wave = self.greeting()
        walk = spatial._spec("short_walk", STEP, "user", "guide", 2, ("full_body",), ("user_drag",), 0.5, 60.0)
        self.assertEqual(self.spatial.offer(walk), (True, None))
        self.flush()
        self.assertEqual((self.sent[-1]["type"], self.sent[-1]["replaces"]), ("short_walk", wave["behavior_id"]))
        self.assertNotIn(wave["behavior_id"], self.spatial.active)
        self.setUp()
        wave = self.greeting()
        self.step(0, fullscreen=True)
        self.assertIn((wave["behavior_id"], "fullscreen", None), self.cancels())
        self.assertNotIn(wave["behavior_id"], self.spatial.active)
        self.assertValid()

    def test_a_rejected_one_shot_over_a_chain_puts_the_chooser_on_the_step_the_renderer_plays(self):
        start = self.think(TIMED_THINK)
        chain, chooser = start["behavior_id"], self.spatial.chooser
        self.state(chain, "think1_start", "started")
        self.run_clock(0.3)
        self.state(chain, "think1_start", "ended")
        self.state(chain, "think1_loop", "started")
        self.run_clock(3)
        self.busy = {"wave"}
        self.spatial.motion({"kind": "event", "key": "user.greet"})
        self.flush()
        [wave] = self.after(start)
        self.assertEqual((wave["clip"], wave["replaces"], self.receipts(wave["behavior_id"])),
                         ({"id": "wave"}, chain, [("rejected", "busy")]))
        self.assertIn(chain, self.spatial.active)
        clip, time_s, _ = chooser.playhead()
        self.assertEqual(clip, "think1_loop")
        self.assertAlmostEqual(time_s, 3.0, delta=spatial.MOTION_WAKE)
        self.assertValid()

    def test_the_fullscreen_give_way_ends_her_chosen_performs_but_the_rest_loop_until_it_is_over(self):
        start = self.think(HELD_THINK)
        chain = start["behavior_id"]
        self.run_clock(2)
        self.step(0, fullscreen=True)
        self.assertIn((chain, "fullscreen", None), self.cancels())
        self.assertNotIn(chain, self.spatial.active)
        count = len(self.performs())
        for _ in range(30):
            self.step(0)
            self.run_clock(1)
        during = [m for m in self.performs()[count:] if m["layer"] == "base"]
        self.assertEqual({m["clip"]["id"] for m in during} - {"base_loop"}, set())
        self.assertEqual(self.spatial.diag()["refused"], {})  # the chooser chose nothing to refuse meanwhile
        self.assertEqual(self.spatial.chooser.pending[:2], ("held", "think1_start"))  # her session still thinks
        self.step(0, fullscreen=False)
        self.run_clock(2)
        again = self.performs()[-1]  # from its start, not into its loop
        self.assertEqual((again["clip"]["id"], again["clip"].get("hold"), again["layer"]),
                         ("think1_start", "think1_loop", "base"))
        self.assertIn(again["behavior_id"], self.spatial.active)
        self.assertValid()

    def test_a_give_way_from_a_covering_window_cancels_her_chosen_performs_as_covered(self):
        chain = self.think(HELD_THINK)["behavior_id"]
        self.run_clock(2)
        self.spatial.body_state.update({"rev": 1, "at_ms": int(self.now * 1000), "holder": "give_way",
                                        "blocks": ["body_locked:give_way"], "places": BodyHolderTest.PLACES})
        self.step(0)
        self.assertIn((chain, "covered", None), self.cancels())
        self.assertNotIn(chain, self.spatial.active)

    OLD = [({"id": "base_loop"}, "hold"), ({"id": "think1_start"}, "session.thinking"),
           ({"id": "think1_loop"}, "next of think1_start"), ({"id": "think1_end"}, "next of think1_loop"),
           ({"id": "relax_loop"}, "return to base"), ({"id": "cheer"}, "session.done"),
           ({"id": "relax_loop"}, "return to base")]

    def test_without_perform_chain_each_clip_of_the_chain_goes_out_as_before(self):
        for capabilities in (None, {"perform": None}, {"perform": None, "perform/chain": "no chain player"}):
            with self.subTest(capabilities=capabilities):
                self.setUp()
                self.think(TIMED_THINK, capabilities)
                self.run_clock(13)
                self.registry.set_role_focus(role("done"), generation=self.generation)
                self.run_clock(6)
                self.assertEqual([(m["clip"], m["trigger"]["event"]) for m in self.performs()], self.OLD)
                self.assertEqual([m["exit"] for m in self.performs()], [[]] * len(self.OLD))
                self.assertValid()

    def test_her_local_reaction_holds_the_chosen_performs_and_its_end_sends_the_playhead_at_once(self):
        self.run_clock(1)
        [loop] = self.performs()
        chooser, reported = self.spatial.chooser, []
        report = chooser.report_playhead
        chooser.report_playhead = lambda clip, time_s: (reported.append(clip), report(clip, time_s))
        self.local("started", True)
        self.receipt(loop["behavior_id"], "cancelled", "user_click")  # the reaction took the base layer
        self.sent.clear()
        for _ in range(3):
            self.run_clock(10)
            self.local("started", True)  # the next step of her chain
        self.assertEqual(self.performs(), [])
        self.assertNotIn("idle.t1", [c["why"] for c in chooser.choices])  # nothing chosen meanwhile
        self.assertLess(chooser.t_s, 2)  # its clocks wait with her reaction
        self.assertEqual(reported, [])  # and the playhead not put back each time
        for _ in range(100):
            if chooser.pack.loop(chooser.playhead()[0]):
                break
            self.run_clock(spatial.MOTION_WAKE)
        self.local("ended", True)  # a step of the chain that still holds her
        self.flush()
        self.assertEqual(self.performs(), [])
        self.local("ended", False)  # the chain's last step
        self.flush()
        [held] = self.performs()
        self.assertEqual((held["clip"], held["layer"]), ({"id": chooser.playhead()[0]}, "base"))
        self.assertIn("blend_s", held)
        self.assertValid()

    def test_a_request_s_loop_her_local_reaction_cut_starts_again_from_its_start_once_the_reaction_ends(self):
        start = self.think(HELD_THINK, capabilities={"perform": None})
        self.state(start["behavior_id"], "think1_start", "started")
        self.run_clock(1.5)
        loop = self.performs()[-1]
        self.assertEqual(loop["clip"]["id"], "think1_loop")
        self.local("started", True)
        self.receipt(loop["behavior_id"], "cancelled", "user_click")  # the reaction took the base layer
        count = len(self.performs())
        self.run_clock(3)
        self.local("ended", False)
        self.run_clock(0.5)
        again = [m["clip"]["id"] for m in self.performs()[count:] if m["clip"]["id"].startswith("think1_")]
        self.assertEqual(again[:1], ["think1_start"])
        self.assertValid()

    def test_a_chain_start_her_local_reaction_refused_goes_out_from_that_start_once_the_reaction_ends(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        self.spatial.use_motion(MotionChooser(think_pack(root)))
        self.run_clock(1)
        [loop] = self.performs()
        self.local("started", True)
        self.receipt(loop["behavior_id"], "cancelled", "user_click")  # the reaction took the base layer
        self.sent.clear()
        self.registry.set_role_focus(role("thinking"), generation=self.generation)
        self.run_clock(spatial.MOTION_WAKE)  # think1_start is chosen and refused: her reaction holds her
        self.run_clock(1.5)
        chooser = self.spatial.chooser
        self.assertEqual(chooser.playhead()[0], "think1_start")  # the chooser waits on it meanwhile
        self.assertEqual(self.performs(), [])
        self.local("ended", False)
        self.flush()
        [start] = self.performs()
        self.assertEqual((start["clip"]["id"], start["layer"]), ("think1_start", "base"))
        self.assertEqual(chooser.playhead()[:2], ("think1_start", 0.0))
        self.assertValid()

    def refused_start(self, body=False):
        """Her local reaction takes the base layer, named in a body_state when body, and refuses the think chain's
        start, which the chooser still plays."""
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        self.spatial.use_motion(MotionChooser(think_pack(root)))
        self.run_clock(1)
        [loop] = self.performs()
        if body:
            self.spatial.body_report({**BODY, "rev": 1, "holder": "local", "blocks": ["local_holds"]})
        self.local("started", True)
        self.receipt(loop["behavior_id"], "cancelled", "user_click")  # the reaction took the base layer
        self.sent.clear()
        self.registry.set_role_focus(role("thinking"), generation=self.generation)
        self.run_clock(spatial.MOTION_WAKE)
        self.run_clock(0.3)
        self.assertEqual(self.performs(), [])
        self.assertEqual(self.spatial.chooser.playhead()[0], "think1_start")

    def test_a_chain_start_her_local_reaction_refused_goes_out_when_the_reaction_ends_within_that_start(self):
        self.refused_start()
        self.local("ended", False)
        self.flush()
        [start] = self.performs()
        self.assertEqual((start["clip"]["id"], start["layer"]), ("think1_start", "base"))
        self.assertValid()

    def test_a_chain_start_her_local_reaction_refused_goes_out_once_the_body_state_hands_her_body_back(self):
        self.refused_start(body=True)
        self.local("ended", False)  # her reaction's last state, while the body_state still names it
        self.flush()
        self.assertEqual(self.performs(), [])
        self.spatial.body_report({**BODY, "rev": 2})
        self.flush()
        [start] = self.performs()
        self.assertEqual((start["clip"]["id"], start["layer"]), ("think1_start", "base"))
        self.assertValid()

    def test_a_body_state_without_her_local_reaction_ends_its_hold_on_the_chosen_performs(self):
        self.run_clock(1)
        [loop] = self.performs()
        self.spatial.body_report({**BODY, "rev": 1, "holder": "local", "blocks": ["local_holds"]})
        self.local("started", True)
        self.receipt(loop["behavior_id"], "cancelled", "user_click")  # the reaction took the base layer
        self.sent.clear()
        self.run_clock(1)
        self.spatial.body_report({**BODY, "rev": 2})  # her reaction's last motion_state got lost
        self.flush()
        self.choose("wave", "user.greet")
        self.run_clock(spatial.MOTION_WAKE)
        self.assertIn({"id": "wave"}, [m["clip"] for m in self.performs()])
        self.assertNotIn("local", self.spatial.diag()["refused"])
        self.assertValid()

    def test_with_a_body_state_its_holder_alone_says_whether_her_local_reaction_holds_the_chosen_performs(self):
        self.spatial.body_report({**BODY, "rev": 1})
        self.run_clock(1)
        [loop] = self.performs()
        self.local("started", True)  # a busy motion_state of her reaction that the body_state does not back
        self.receipt(loop["behavior_id"], "cancelled", "user_click")
        self.sent.clear()
        self.choose("wave", "user.greet")
        self.run_clock(spatial.MOTION_WAKE)
        self.assertIn({"id": "wave"}, [m["clip"] for m in self.performs()])
        self.assertNotIn("local", self.spatial.diag()["refused"])
        self.spatial.body_report({**BODY, "rev": 2, "holder": "local", "blocks": ["local_holds"]})
        self.sent.clear()
        self.run_clock(4 * spatial.BUSY_FOR)  # however long the renderer names her reaction as the holder
        self.assertEqual(self.performs(), [])
        self.assertValid()

    def test_her_in_place_turn_holds_the_chosen_performs_until_it_ends(self):
        self.run_clock(1)
        [loop] = self.performs()
        self.spatial.body_report({**BODY, "rev": 1, "holder": "turn"})
        self.receipt(loop["behavior_id"], "cancelled", "replaced")  # the turn clip took the base layer
        self.sent.clear()
        self.run_clock(2)
        self.assertEqual(self.performs(), [])  # resending her loop would cut the turn short
        self.spatial.body_report({**BODY, "rev": 2, "holder": None})
        self.flush()
        [again] = self.performs()
        self.assertEqual((again["clip"]["id"], again["layer"]), (loop["clip"]["id"], "base"))
        self.assertValid()

    def test_a_held_chain_perform_is_not_a_one_shot_she_performs(self):
        self.think(HELD_THINK)
        self.run_clock(60)
        self.assertFalse(self.spatial.performing())

    def test_a_package_update_without_a_step_of_the_chain_she_plays_hands_the_base_layer_to_the_new_chooser(self):
        start = self.think(HELD_THINK)
        chain = start["behavior_id"]
        self.run_clock(2)
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        self.spatial.reload_motion(MotionChooser(think_pack(root)))  # no think1_end
        self.run_clock(2)
        after = self.after(start)
        self.assertTrue(after)
        self.assertEqual(after[0]["replaces"], chain)
        self.assertNotIn("chain", after[0]["clip"])
        self.assertNotIn(chain, self.spatial.active)
        self.assertValid()

    def test_an_expired_sit_holds_the_body_until_the_renderer_s_terminal_receipt(self):
        self.run_clock(1)
        sit = spatial._spec("sit", None, "user", "test", 0, director.POSTURE, ("user_drag",), 0.3, 5.0)
        self.assertEqual(self.spatial.offer(sit), (True, None))
        self.flush()
        sit = self.sent[-1]
        self.run_clock(4)
        self.now += 2  # past its time: the renderer stands her up, which takes a while
        self.spatial.poll()
        self.flush()
        self.sent.clear()
        self.run_clock(3)
        walk = spatial._spec("short_walk", STEP, "tick", None, 0, ("full_body",), ("user_drag",), 0.5, 60.0)
        self.assertEqual(self.spatial.offer(walk), (False, "busy"))
        self.spatial.poll()
        self.flush()
        self.assertEqual(self.sent, [])  # nothing the renderer would reject busy
        self.assertEqual(self.spatial.running(), [])
        self.receipt(sit["behavior_id"], "expired")
        self.run_clock(1)
        self.assertEqual([m["clip"] for m in self.performs()], [{"id": "base_loop"}])
        self.assertValid()

    def test_the_loop_the_chooser_holds_goes_out_with_its_blend(self):
        self.run_clock(spatial.MOTION_WAKE)
        [loop] = self.performs()
        self.assertEqual(loop["trigger"]["event"], "hold")
        self.assertIn("blend_s", loop)
        self.assertValid()

    def holds(self):
        return [m for m in self.performs() if m["trigger"]["event"] == "hold"]

    def test_a_loop_the_renderer_rejects_busy_waits_for_a_behavior_to_end_or_busy_for(self):
        self.busy = {"base_loop"}  # something the renderer does on its own holds her body
        self.run_clock(spatial.MOTION_WAKE)
        self.assertEqual(len(self.holds()), 1)
        self.run_clock(5)
        self.assertEqual(len(self.holds()), 1)  # not again each HOLD_RETRY
        self.assertTrue(self.spatial.offer(spatial._spec("observe", None, "tick", None, 0, director.EYES, (), 0.5,
                                                         600.0))[0])
        self.flush()
        self.receipt(self.sent[-1]["behavior_id"], "completed")
        self.run_clock(spatial.MOTION_WAKE)
        self.assertEqual(len(self.holds()), 2)  # a behavior's end may have freed her body
        self.run_clock(9.5)
        self.assertEqual(len(self.holds()), 2)
        self.run_clock(1)
        self.assertEqual(len(self.holds()), 3)  # no signal: once BUSY_FOR is over
        self.assertValid()

    def test_a_loop_refused_busy_here_while_a_walk_holds_her_body_waits_as_one_the_renderer_rejected(self):
        self.run_clock(1)
        self.assertEqual(len(self.holds()), 1)
        walk = spatial._spec("short_walk", STEP, "user", "test", 0, ("full_body",), ("user_drag",), 0.5, 60.0)
        self.assertEqual(self.spatial.offer(walk), (True, None))  # it replaces the loop
        self.flush()
        [walk_id] = [m["behavior_id"] for m in self.sent if m["type"] == "short_walk"]
        self.run_clock(5)
        self.assertEqual(self.spatial.diag()["refused"], {"busy": 1}, "not proposed again each HOLD_RETRY")
        self.receipt(walk_id, "completed")
        self.run_clock(spatial.HOLD_RETRY + spatial.MOTION_WAKE)
        self.assertEqual(len(self.holds()), 2)  # the walk's end freed her body
        self.assertValid()

    def test_the_end_of_her_local_reaction_ends_the_wait_of_a_loop_rejected_busy(self):
        self.busy = {"base_loop"}
        self.run_clock(spatial.MOTION_WAKE)
        self.run_clock(3)
        self.assertEqual(len(self.holds()), 1)
        self.local("started", True)
        self.run_clock(3)
        self.busy = set()
        self.local("ended", False)
        self.flush()
        self.assertEqual(len(self.holds()), 2)
        self.assertIn(self.holds()[-1]["behavior_id"], self.spatial.active)
        self.assertValid()

    def test_a_choice_the_renderer_rejected_busy_is_not_proposed_again_while_it_waits(self):
        self.run_clock(1)
        self.busy = {"wave"}
        self.choose("wave", "user.greet")
        self.run_clock(spatial.MOTION_WAKE)
        self.choose("wave", "user.greet")
        self.run_clock(spatial.MOTION_WAKE)
        waves = [m for m in self.performs() if m["clip"] == {"id": "wave"}]
        self.assertEqual(len(waves), 1)
        self.assertEqual(self.spatial.diag()["refused"], {})
        self.assertValid()

    def test_a_character_switch_ends_the_wait_of_a_loop_rejected_busy(self):
        for switch in ("cancel_all", "use_motion"):
            with self.subTest(switch=switch):
                self.setUp()
                self.busy = {"base_loop"}
                self.run_clock(spatial.MOTION_WAKE)
                self.assertEqual(len(self.holds()), 1)
                self.busy = set()
                if switch == "cancel_all":
                    self.spatial.cancel_all("character_switch")
                else:
                    self.spatial.use_motion(MotionChooser(PACK))
                self.run_clock(1.1)
                self.assertEqual(len(self.holds()), 2)

    def test_the_same_report_or_a_lost_renderer_lets_chain_performs_out_again(self):
        for reset in ("same report", "connection_lost"):
            with self.subTest(reset=reset):
                self.setUp()
                self.think(TIMED_THINK, unsupported={"perform"})
                if reset == "same report":
                    self.spatial.set_capabilities("think", self.CHAINS)
                else:
                    self.assertTrue(self.spatial.offer(spatial._spec("observe", None, "tick", None, 0, director.EYES,
                                                                     (), 0.5, 600.0))[0])
                    self.flush()
                    self.receipt(self.sent[-1]["behavior_id"], "cancelled", "connection_lost")
                self.assertTrue(self.chains_again())

    def test_a_lost_release_of_her_local_reaction_ends_after_busy_for_a_report_or_a_cancel_all(self):
        self.spatial.set_capabilities("demo", {"perform": None})
        self.run_clock(1)
        [loop] = self.performs()
        self.local("started", True)
        self.receipt(loop["behavior_id"], "cancelled", "user_click")  # the reaction took the base layer
        self.sent.clear()
        self.run_clock(10)
        self.local("ended", True)  # a step of the chain that still holds her; its last step's state gets lost
        self.run_clock(spatial.BUSY_FOR - 0.5)
        self.assertEqual(self.performs(), [])
        self.run_clock(5)
        self.assertTrue(self.performs())
        self.assertValid()
        for reset in (lambda: self.spatial.set_capabilities("demo", {"perform": None}),
                      lambda: self.spatial.cancel_all("character_switch")):
            self.local("started", True)
            reset()
            self.sent.clear()
            self.choose("wave", "user.greet")
            self.run_clock(spatial.MOTION_WAKE)
            self.assertTrue(self.performs())

    def test_an_hour_of_fullscreen_with_a_held_think_request_proposes_nothing_and_it_starts_again_after(self):
        self.think(HELD_THINK)
        chooser = self.spatial.chooser
        self.run_clock(2)
        self.step(0, fullscreen=True)
        self.run_clock(5)
        refused, count = dict(self.spatial.diag()["refused"]), len(self.performs())
        for _ in range(60):
            self.step(60)
            self.spatial.motion_step()
            self.flush()
        self.assertEqual(self.spatial.diag()["refused"], refused)
        self.assertEqual({m["clip"]["id"] for m in self.performs()[count:]}, {"base_loop"})  # her rest loop only
        self.assertEqual(chooser.pending[:2], ("held", "think1_start"))
        count = len(self.performs())
        self.step(0, fullscreen=False)
        self.run_clock(0.5)
        start = self.performs()[count]  # its loop goes on from its start, not cut in
        self.assertEqual((start["clip"]["id"], start["layer"]), ("think1_start", "base"))
        self.assertIn(start["behavior_id"], self.spatial.active)
        self.assertValid()


class BodyHolderTest(SpatialCase):
    """The renderer's body_state against the chooser's performs and the proposals refused busy."""
    PLACES = {"floor_seat": True, "window_tops": [], "edges": [], "walk": {"left_pt": 0, "right_pt": 1000, "free_left": 100, "free_right": 100}}
    run_clock, performs, choose = HandoverTest.run_clock, HandoverTest.performs, HandoverTest.choose
    flush = HandoverTest.flush

    def setUp(self):
        super().setUp()
        self.stage, self.at = "normal", {}
        self.spatial.stage = lambda: self.stage
        self.spatial.use_motion(MotionChooser(PACK))

    def body(self, holder, blocks=()):
        self.rev = getattr(self, "rev", 0) + 1
        self.spatial.body_state.update({"rev": self.rev, "at_ms": int(self.now * 1000), "holder": holder,
                                        "blocks": list(blocks), "places": self.PLACES})

    def waves(self):
        return [m for m in self.performs() if m["clip"] == {"id": "wave"}]

    def test_a_busy_refusal_ends_once_the_body_state_hands_her_body_from_one_holder_to_another(self):
        self.run_clock(1)
        self.body("walk")
        self.busy = {"wave"}
        self.choose("wave", "user.greet")
        self.run_clock(spatial.MOTION_WAKE)
        [wave] = self.waves()
        self.assertEqual(self.receipts(wave["behavior_id"]), [("rejected", "busy")])
        self.busy = set()
        self.body("agent")  # the walk hands her body to her base loop, never to no holder
        self.run_clock(spatial.BUSY_FOR + 1)
        self.assertFalse(self.spatial.busy_on("perform", None, self.now))
        self.choose("wave", "user.greet")
        self.run_clock(spatial.MOTION_WAKE)
        self.assertEqual(len(self.waves()), 2)
        self.assertValid()

    def test_a_busy_refusal_for_a_block_waits_while_the_body_state_reports_that_block(self):
        self.run_clock(1)
        self.body(None, ["framing_locked"])
        self.busy, self.busy_detail = {"wave"}, "framing_locked"
        self.choose("wave", "user.greet")
        self.run_clock(spatial.MOTION_WAKE)
        self.busy = set()
        self.run_clock(spatial.BUSY_FOR + 5)
        self.choose("wave", "user.greet")
        self.run_clock(spatial.MOTION_WAKE)
        self.assertEqual(len(self.waves()), 1, "not again while the block that refused it holds")
        self.body(None)
        self.choose("wave", "user.greet")
        self.run_clock(spatial.MOTION_WAKE)
        self.assertEqual(len(self.waves()), 2)
        self.assertValid()

    def test_a_chosen_perform_the_renderer_s_give_way_holds_back_is_refused_give_way(self):
        self.run_clock(1)
        self.body("give_way", ["body_locked:give_way"])
        self.choose("wave", "user.greet")
        self.run_clock(spatial.MOTION_WAKE)
        self.assertEqual(self.waves(), [])
        self.assertEqual(self.spatial.diag()["refused"], {"give_way": 1})

    def test_a_locked_pose_takes_her_body(self):
        self.body("pose", ["body_locked:pose"])
        self.assertTrue(self.spatial.body_taken())
        self.body(None)
        self.assertFalse(self.spatial.body_taken())

    def test_while_the_user_drags_her_the_chooser_sends_nothing_on_her_body(self):
        self.run_clock(1)
        [loop] = self.performs()
        self.body("drag", ["dragging"])
        self.receipt(loop["behavior_id"], "cancelled", "user_drag")
        self.sent.clear()
        self.run_clock(5)
        self.assertEqual(self.performs(), [])
        self.body(None)
        self.run_clock(spatial.HOLD_RETRY + spatial.MOTION_WAKE)
        self.assertEqual([m["clip"] for m in self.performs()], [{"id": "base_loop"}])
        self.assertValid()

    def test_a_renderer_that_reports_its_capabilities_again_ends_the_user_s_play(self):
        self.spatial.set_capabilities("demo", {"perform": None})
        self.run_clock(1)
        [loop] = self.performs()
        self.receipt(loop["behavior_id"], "cancelled", "user_play")
        self.spatial.motion_state({**ChooserTest.USER, "phase": "started"})
        self.assertTrue(self.spatial.body_taken())
        self.spatial.set_capabilities("demo", {"perform": None})  # a renderer that started again
        self.assertFalse(self.spatial.body_taken())
        self.sent.clear()
        self.run_clock(spatial.HOLD_RETRY)
        self.assertEqual([m["clip"] for m in self.performs()], [{"id": "base_loop"}])
        self.assertValid()


class FacingPollTest(SpatialCase):
    """The poll's face toward the user that FacingDecisions finds due: sent only when admit lets it run now."""

    def setUp(self):
        super().setUp()
        self.stage = "normal"
        self.spatial.stage = lambda: self.stage
        self.spatial.set_capabilities("demo", {"face": None})
        self.facing = FacingDecisions(clock=lambda: self.now)

    def poll(self, **context):
        self.s["face_user"] = self.facing.apply(context, allowed=True)
        self.step(1)

    def faces(self):
        return [m for m in self.sent if m["type"] == "face"]

    def test_no_face_while_the_user_drags_her_and_only_a_sent_one_starts_the_next_interval(self):
        state = {"rev": 1, "at_ms": int(self.now * 1000), "holder": "drag", "blocks": ["dragging"],
                 "places": BodyHolderTest.PLACES}
        self.spatial.body_state.update(state)
        self.poll(user_speaking=True)
        self.assertEqual((self.faces(), self.facing.last), ([], float("-inf")))
        self.spatial.body_state.update({**state, "rev": 2, "holder": None, "blocks": []})
        self.poll(user_speaking=True)
        self.assertEqual(len(self.faces()), 1)
        self.assertEqual(self.facing.last, self.now)
        self.assertValid()

    def test_no_face_while_her_return_holds_her_body(self):
        self.spatial._return_wait = (self.now, None, False)
        for _ in range(3):
            self.poll(user_speaking=True)
        self.assertEqual((self.faces(), self.facing.last), ([], float("-inf")))
        self.assertEqual(self.spatial.director.level, "returned")

    def test_a_face_the_quiet_stage_keeps_off_her_body_is_not_proposed(self):
        self.stage = "quiet"
        for _ in range(3):
            self.poll(session="codex:A", state="awaiting_approval")
        self.assertEqual(self.faces(), [])
        self.assertNotIn("stage", self.spatial.diag()["refused"])


def blank(x):
    """x but its trace ids and its triggers' events."""
    if isinstance(x, list):
        return [blank(v) for v in x]
    if isinstance(x, dict):
        return {k: {"source": v["source"]} if k == "trigger" else blank(v) for k, v in x.items() if k != "trace_id"}
    return x


class WhyTest(SpatialCase):
    """Spatial decides by a choice's kind and fields, never by the text of its why."""
    run_clock = ChooserTest.run_clock

    def sends(self, scramble):
        """What the fake renderer gets, but each perform's trigger event (the why it carries), while the families pack
        draws a pick staged at another base, a timed chain played as a chain perform, a clause's overlay, her seat's own
        clips and detours, and a session's loop and its done; scramble: each choice's why is other text."""
        self.setUp()
        self.spatial.stage = lambda: "normal"
        self.registry.on_intent = self.spatial.motion_intent
        self.spatial.set_capabilities("families", {"perform": None, "perform/chain": None, "sit": None})
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        pack = families_pack(root)
        path = pack / "animation" / "pose-families.json"
        doc = json.loads(path.read_text(encoding="utf-8"))
        doc["clips"]["stretch"] = {"start": "relax", "end": "relax", "start_cm": 0, "end_cm": 0}
        path.write_text(json.dumps(doc), encoding="utf-8")
        chooser = MotionChooser(pack)
        if scramble:
            for name in ("send", "tick"):
                setattr(chooser, name, lambda *args, _call=getattr(chooser, name), **kwargs: [
                    c.update(why="other text %s" % c["id"]) or c for c in _call(*args, **kwargs)])
        self.spatial.use_motion(chooser)
        self.spatial.set_motion_prefs({}, {**NO_OVERRIDES, "pools": {"idle.t1": [
            {"clip": c, "weight": 1} for c in ("stretch", "muse_start", "nod")]}})
        self.flush()
        self.run_clock(60)
        self.spatial.motion({"kind": "voice", "on": True})
        self.spatial.motion({"kind": "clause", "intent": "explain"})
        self.spatial.motion({"kind": "voice", "on": False})
        self.run_clock(5)
        while not self.spatial.offer(spatial._spec("sit", None, "tick", "routine:test", 0, director.POSTURE,
                                                   ("user_drag",), 0.3, 600.0))[0]:
            self.run_clock(spatial.MOTION_WAKE)  # a one-shot of hers plays out first
        self.flush()
        self.run_clock(90)
        self.receipt(next(m for m in self.sent if m["type"] == "sit")["behavior_id"], "completed")
        self.run_clock(5)
        self.registry.set_role_focus(role("thinking"), generation=self.generation)
        self.run_clock(10)
        self.registry.set_role_focus(role("done"), generation=self.generation)
        self.run_clock(5)
        return blank(self.log)

    def test_she_sends_the_same_whatever_the_whys_say(self):
        sent = self.sends(False)
        kinds = {(m["type"], m.get("layer"), "chain" in m.get("clip", {}), "within" in m) for m in sent
                 if m["event"] == "behavior"}
        self.assertTrue({("perform", "base", True, False), ("perform", "overlay", False, False), ("sit", None, False, False),
                         ("perform", "base", False, True)} <= kinds, kinds)
        self.assertEqual(self.sends(True), sent)


class WalkRoutine(ObserveRoutine):
    """A routine that picks a short walk whenever one may start."""

    def choose(self, now, kinds, context):
        return ("walk", types.SimpleNamespace(kind="short_walk", variant=None), 60.0) if "short_walk" in kinds else None


class BusyTest(SpatialCase):
    """A proposal of her own the renderer rejects busy waits for her body to come free before it goes out again."""

    def test_a_routine_walk_rejected_busy_while_her_sit_holds_her_goes_out_once(self):
        sit = spatial._spec("sit", None, "tick", "routine:tea", 0, director.POSTURE, ("user_drag",), 0.3, 600.0)
        self.assertEqual(self.spatial.offer(sit), (True, None))
        self.flush()
        self.busy = {"short_walk"}  # the renderer does not let the walk take her out of the sit
        self.spatial.director.routine = WalkRoutine()
        for _ in range(10):
            self.step()
        walks = [m for m in self.sent if m["type"] == "short_walk"]
        self.assertEqual(len(walks), 1)
        self.assertEqual(self.receipts(walks[0]["behavior_id"]), [("rejected", "busy")])
        self.assertValid()

    def test_a_proposal_refused_busy_by_a_behavior_that_ends_without_its_receipt_frees_her_body_may_go_out_again(self):
        for end in ("rejected", "expired"):
            with self.subTest(end=end):
                self.setUp()
                self.spatial.body_state.update({"rev": 1, "at_ms": int(self.now * 1000), "holder": None, "blocks": [],
                                                "places": BodyHolderTest.PLACES})
                walk = spatial._spec("short_walk", STEP, "user", "test", 2, ("full_body",), ("user_drag",), 0.5, 5.0)
                self.assertEqual(self.spatial.offer(walk), (True, None))  # not flushed: the renderer has not answered
                blocker = next(reversed(self.spatial.active))
                idle = spatial._spec("idle", None, "tick", "routine:test", 0, ("full_body",), (), 0.3, 60.0)
                self.assertEqual(self.spatial.submit(idle, self.s, self.now)[:2], (False, "busy"))
                if end == "rejected":
                    self.spatial.receipt({"behavior_id": blocker, "phase": "rejected", "reason": "target_gone",
                                          "at_ms": int(self.now * 1000), "turn_generation": self.generation})
                else:
                    self.now += 6  # it runs out here before the renderer says so
                    self.spatial.poll()
                self.assertNotIn(blocker, self.spatial.active)
                self.assertFalse(self.spatial.busy_on("idle", None, self.now))


class ExitingSitTest(SpatialCase):
    """A floor sit past its time holds her body while the renderer stands her up: until its terminal receipt, or
    EXIT_WAIT without one."""

    def setUp(self):
        super().setUp()

    def exiting(self, within=False):
        """A floor sit past its time that the renderer still stands her up from, with a perform within it when within;
        the sit's message."""
        sit = spatial._spec("sit", None, "tick", "routine:tea", 0, director.POSTURE, ("user_drag",), 0.3, 5.0)
        self.assertEqual(self.spatial.offer(sit), (True, None))
        self.flush()
        sit = self.sent[-1]
        if within:
            perform = spatial._spec("perform", None, "tick", "idle.t1", 0, ("full_body",), (), 0.5, 60.0)
            perform.update(clip={"id": "nod"}, layer="base", within=sit["behavior_id"])
            self.assertEqual(self.spatial.offer(perform), (True, None))
            self.flush()
        self.unity.pop(sit["behavior_id"])  # its terminal receipt comes once she stands
        self.step(6)
        self.assertNotIn(sit["behavior_id"], [b["behavior_id"] for b in self.spatial.running()])
        self.assertIn(sit["behavior_id"], self.spatial.active)
        return sit

    def test_her_tick_leaves_the_channels_of_an_exiting_sit_alone(self):
        self.spatial.set_capabilities("birch", {"sit": None, "observe": None})
        sit = self.exiting()
        self.use(Prefer("short_walk"))
        self.spatial.director._waiting = None  # a tick at this poll
        self.step(0, window_id=None)
        for _ in range(6):
            self.step(1, activity="reading", window_id=101)
        self.assertNotIn("busy", self.spatial.diag()["refused"])
        self.assertEqual(self.sent[1:], [])
        self.receipt(sit["behavior_id"], "expired")
        self.assertValid()

    def test_a_posture_refused_busy_while_she_stands_up_goes_out_after_the_sit_s_receipt(self):
        self.now = local(14)
        self.user_now()
        self.step(0, idle_s=0.0, absence={"id": "1-1", "since": self.now})
        self.step(routine.SLEEP_AFTER - 8, idle_s=routine.SLEEP_AFTER)
        sit = self.exiting()
        self.step(2)  # away long enough: her rest may sit her down from now on
        postures = lambda: [m for m in self.sent if m["type"] == "sit" and m["trigger"]["event"] == "rest"]  # noqa: E731
        self.assertEqual(postures(), [])
        self.assertIn("busy", self.spatial.diag()["refused"])
        self.receipt(sit["behavior_id"], "expired")
        self.step(1)
        self.assertEqual(len(postures()), 1)
        self.assertValid()

    def test_a_switch_leaves_an_exiting_sit_to_the_renderer(self):
        sit = self.exiting()
        self.spatial.set_switches({**SWITCHES, "bust_framing": True})
        self.spatial.use_motion(MotionChooser(PACK))
        self.spatial.motion_step()
        self.flush()
        self.assertEqual(self.cancels(), [])
        self.assertIn(sit["behavior_id"], self.spatial.active)

    def test_an_exiting_sit_ends_on_its_receipt_after_more_than_kept_other_dispatches(self):
        sit = self.exiting()
        for _ in range(spatial.KEPT + 1):
            self.assertTrue(self.spatial.offer(spatial._spec("observe", window(101), "tick", None, 0, director.EYES,
                                                             (), 0.5, 600.0))[0])
            self.flush()
        self.assertIn(sit["behavior_id"], self.spatial.records)
        self.assertEqual(self.receipt(sit["behavior_id"], "expired"), (True, None))
        self.assertNotIn(sit["behavior_id"], self.spatial.active)

    def test_what_plays_within_an_exiting_sit_is_not_running(self):
        sit = self.exiting(within=True)
        self.assertEqual(self.spatial.running(), [])
        self.receipt(sit["behavior_id"], "expired")  # before the motion clock ends what played within it
        self.assertEqual(self.spatial.running(), [])

    def test_an_exiting_sit_without_a_terminal_receipt_ends_after_exit_wait(self):
        sit = self.exiting()
        walk = spatial._spec("short_walk", STEP, "user", "test", 0, ("full_body",), ("user_drag",), 0.5, 60.0)
        self.step(spatial.EXIT_WAIT - 1.5)
        self.assertIn(sit["behavior_id"], self.spatial.active)
        self.assertEqual(self.spatial.offer(walk), (False, "busy"))
        self.step(1.5)
        self.assertNotIn(sit["behavior_id"], self.spatial.active)
        self.assertEqual(self.spatial.offer(walk), (True, None))
        self.flush()
        self.assertEqual(self.receipt(sit["behavior_id"], "expired"), (True, None))  # its late receipt still counts


BODY = {"rev": 1, "at_ms": 1, "holder": None, "blocks": [], "places": {
    "floor_seat": False, "window_tops": [], "edges": [], "walk": {"left_pt": 0, "right_pt": 1000, "free_left": 0, "free_right": 0}}}


def look_pack(root):
    """local_pack with a look pool on each of her sides: look.left the held look chain, look.right a nod."""
    pack = local_pack(root)
    path = pack / "animation" / "intent-motion-map.json"
    doc = json.loads(path.read_text(encoding="utf-8"))
    doc["events"]["look.right"] = {"pool": [{"clip": "nod"}], "interrupt": "user"}
    path.write_text(json.dumps(doc), encoding="utf-8")
    return pack


class PanelLookTest(SpatialCase):
    """A panel the user opens beside her: agentd turns the screen side into her own by her facing and asks the chooser for
    one look of that side, which admit lets run or refuses as any of the chooser's picks; motion.panel says why none was
    asked for."""
    run_clock, performs = ChooserTest.run_clock, ChooserTest.performs

    def setUp(self):
        super().setUp()
        self.root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.root)
        self.spatial.stage = lambda: "normal"
        self.written = traced(self.spatial)
        self.spatial.use_motion(MotionChooser(look_pack(self.root)))
        self.spatial._enter = False
        self.run_clock(1)

    def facing(self, yaw):
        state = dict(BODY)
        if yaw is not None:
            state["facing_yaw"] = yaw
        self.spatial.body_report(state)

    def looks(self):
        return [m["trigger"]["event"] for m in self.performs() if m["trigger"]["event"] in ("look.left", "look.right")]

    def panels(self):
        return [(e["attrs"]["look"], e["attrs"]["why"]) for e in self.written if e["kind"] == "motion.panel"]

    def test_an_opened_panel_draws_one_look_of_her_own_side_for_either_facing(self):
        self.facing(0)
        self.spatial.panel("comm", True, "right")
        self.flush()
        self.assertEqual(self.looks(), ["look.left"], "facing the camera, screen right is her left")
        self.run_clock(10)
        self.facing(180)
        self.spatial.panel("comm", True, "right")
        self.flush()
        self.assertEqual(self.looks(), ["look.left", "look.right"], "turned away, screen right is her right")
        self.run_clock(10)
        self.spatial.panel("comm", False, "right")
        self.run_clock(1)
        self.assertEqual(self.looks(), ["look.left", "look.right"], "a close draws none")
        self.assertEqual(self.panels(), [("look.left", None), ("look.right", None), (None, "closed")])
        panel = next(e for e in self.written if e["kind"] == "motion.panel")
        self.assertEqual({k: panel["attrs"][k] for k in ("panel", "open", "side", "facing_yaw")},
                         {"panel": "comm", "open": True, "side": "right", "facing_yaw": 0})
        self.assertValid()

    def test_a_panel_opened_again_on_its_side_after_it_closed_draws_its_look_again(self):
        self.facing(0)
        self.spatial.panel("comm", True, "right")
        self.flush()
        self.run_clock(10)
        self.spatial.panel("comm", False, "right")
        self.run_clock(10)
        self.spatial.panel("comm", True, "right")
        self.flush()
        self.assertEqual(self.looks(), ["look.left", "look.left"])

    def test_while_she_walks_admit_refuses_the_look_and_the_trace_says_busy(self):
        self.facing(0)
        walk = spatial._spec("short_walk", STEP, "user", "test", 1, ("full_body",), ("user_drag",), 0.5, 60.0)
        self.assertEqual(self.spatial.offer(walk), (True, None))
        self.flush()
        self.spatial.panel("comm", True, "left")
        self.flush()
        self.assertEqual(self.looks(), [])
        self.assertEqual(self.panels(), [("look.right", None)])
        panel = next(e for e in self.written if e["kind"] == "motion.panel")
        chosen = next(e for e in self.written if e["kind"] == "motion.chosen" and e["causation_id"] == panel["event_id"])
        [refused] = [e for e in self.written if e["kind"] == "behavior.refused" and e["causation_id"] == chosen["event_id"]]
        self.assertEqual((refused["attrs"]["trigger_event"], refused["attrs"]["reason"]), ("look.right", "busy"))
        self.assertValid()

    def test_while_she_speaks_no_look_and_the_trace_says_speech(self):
        self.facing(0)
        self.s["speaking"] = True
        self.spatial.panel("comm", True, "left")
        self.run_clock(1)
        self.assertEqual(self.looks(), [])
        self.assertEqual(self.panels(), [("look.right", "speech")])

    def test_without_her_facing_no_look_and_the_trace_says_no_facing(self):
        self.spatial.panel("comm", True, "right")
        self.facing(None)
        self.spatial.panel("comm", True, "right")
        self.run_clock(1)
        self.assertEqual(self.looks(), [])
        self.assertEqual(self.panels(), [(None, "no_facing"), (None, "no_facing")])

    def test_an_intent_queued_before_the_panel_opens_goes_in_before_the_chooser_s_readiness_is_read(self):
        self.registry.on_intent = self.spatial.motion_intent
        self.facing(0)
        self.registry.set_role_focus(role("thinking"), generation=self.generation)  # queued: no motion step yet
        self.spatial.panel("comm", True, "right")
        self.flush()
        self.assertEqual(self.panels(), [("look.left", "not_ready")])
        self.assertEqual(self.looks(), [])
        self.assertFalse(self.spatial.chooser.requested.stopping)


class TypingGlanceTest(SpatialCase):
    """The user starts typing: one glance of her eyes and head at the window the user types in."""

    def test_typing_that_starts_glances_at_the_focus_window_with_eyes_and_head_for_a_short_time(self):
        self.spatial.user_typing()
        self.flush()
        [glance] = self.sent
        self.assertEqual((glance["type"], glance["target"], glance["channels"], glance["trigger"]),
                         ("observe", window(101), ["eyes", "head"], {"source": "user", "event": "typing"}))
        self.assertLessEqual(glance["expires_at_ms"] - self.now * 1000, 5000)
        self.assertValid()

    def test_without_a_focus_window_no_glance(self):
        self.s["window_id"] = None
        self.spatial.user_typing()
        self.flush()
        self.assertEqual(self.sent, [])

    def test_while_she_is_hidden_no_glance(self):
        self.spatial.avatar_visible = lambda: False
        self.spatial.user_typing()
        self.flush()
        self.assertEqual(self.sent, [])


class TypingGlanceServerTest(ServerCase):
    def test_each_start_of_typing_glances_once_and_typing_that_goes_on_does_not_repeat_it(self):
        support.enable_plugins(self, "screen_awareness")  # with it off a beat judges presence alone
        counts = {"key_idle_s": 0, "pointer_idle_s": 0, "keys_10s": 12, "keys_60s": 60}
        ts = time.time()

        def beat(i, keys):
            self.assertEqual(self.request("POST", "/user/coarse", {"ts": ts + i, "idle_s": 0, "input": keys})[0], 200)

        def glances():
            return [m for m in self.server.registry.intents_since(0) if m.get("event") == "behavior"
                    and m["trigger"] == {"source": "user", "event": "typing"}]
        for i in range(4):
            beat(i, counts)
        [glance] = glances()
        self.assertEqual((glance["type"], glance["target"], glance["channels"]), ("observe", window(101), ["eyes", "head"]))
        beat(4, dict(counts, keys_10s=0, key_idle_s=5))
        self.server.spatial.cancel_all("test")  # the first glance is over
        beat(5, counts)
        self.assertEqual(len(glances()), 2)


if __name__ == "__main__":
    unittest.main()
