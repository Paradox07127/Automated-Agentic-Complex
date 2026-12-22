"""Properties of her behavior state machine, the Director's levels over Spatial, on random but repeatable sequences of
what happens around her: windows that cover her, fullscreen, the user's typing, speech, drags, plays and poses, the card
table, her own lines and reactions, the Performer's motions, hiding, do-not-disturb, session events, the user's absences
and the places she points the user to, against a fake renderer that answers every behavior. Each outside condition but
the cover changes at most twice in WINDOW seconds, so a pair of levels that switches more often does so of agentd's own
accord; the cover comes and goes within seconds, as windows do, and a pointing moves from place to place within
seconds."""
import datetime
import math
import random
import shutil
import tempfile
import unittest

import support  # noqa: F401

import c1  # noqa: E402
from character import director  # noqa: E402
from character.behavior import Behavior  # noqa: E402
from character.gate import Gate  # noqa: E402
from character.returning import Return  # noqa: E402
from character.routine import Routine  # noqa: E402
from motion import performer  # noqa: E402
from motion.chooser import MotionChooser  # noqa: E402
from observation import spatial  # noqa: E402
from test_director import rising_pack, unit_pack  # noqa: E402
from test_spatial import SpatialCase, role  # noqa: E402

SEEDS = range(10)
LENGTH = 600  # seconds of each sequence before every outside condition clears
WINDOW = 10.0  # seconds in which one pair of levels switches at most SWITCHES times
SWITCHES = 2
TALK_GAP = 10.0  # seconds without a pointed place that end the talk of the places before them
# seconds after every outside condition cleared by which she is on her own schedule again: the longest a level outlasts
# what made it hold (a hold on her body nothing of the renderer's backs, LOCAL_BUSY_MAX), and two polls
SETTLE = max(spatial.LOCAL_BUSY_MAX, spatial.GIVE_WAY_CLEAR, spatial.RETURN_WAIT) + 2 * spatial.POLL
OWN = ("routine", "hard", "idle")  # the levels of her own schedule
# the holds on her body something outside agentd's own schedule backs: the user's drag, play and pose, her reaction, the
# card table
BACKED = ("drag", "play", "local", "pose", "table")
# the body_state holders of the protocol that take her body: the user's drag, own play and locked pose, her reaction
HOLDERS = ("drag", "user", "local", "pose")
# the body types of the protocol the renderer plays in place, holding no channel of her body against another source
IN_PLACE_TYPES = ("face", "idle", "think", "listen", "accompany")
SPOKEN = ("speech", "attend")  # the levels at which she turns to the user to talk or to have a session seen to
NOON = datetime.datetime(2026, 12, 15, 12, 0)  # the gate's clock: outside quiet hours
EDGE = {"kind": "edge", "side": "nearest"}  # the quiet stage's walk to the edge, a task behavior on her body
PLACES = {"floor_seat": True, "window_tops": [], "edges": [],
          "walk": {"left_pt": 0, "right_pt": 1000, "free_left": 100, "free_right": 100}}
HER = {"x": 480, "y": 600, "w": 60, "h": 160}  # her body in the shell's window scene
# the focus windows in that scene; 303, which the scene does not list, is out of her reach, and so is 404, past the end
# of her walk, to which her unit goes
FRAMES = {101: {"x": 100, "y": 100, "w": 300, "h": 400}, 202: {"x": 700, "y": 100, "w": 250, "h": 400},
          404: {"x": 1100, "y": 100, "w": 300, "h": 400}}
ROOT = tempfile.mkdtemp()  # the pack the worlds share, with a floating unit
PACK = unit_pack(ROOT, rising_pack(ROOT))


def tearDownModule():
    shutil.rmtree(ROOT)


class World(SpatialCase):
    """Spatial with the demo pack's chooser, whose seat has an exit, her real routine, the Director's facts, her return
    and the proactive gate, driven one second at a time by the outside conditions of a seed, with what each poll and each
    behavior saw kept for the properties."""

    def setUp(self):
        super().setUp()
        self.flushing = False
        self.notes = {}  # behavior id -> what held when it went out
        self.noted = 0
        self.cancelled = set()  # behavior ids agentd sent behavior_cancel for
        self.crowded = []  # (clock time, units()) of each flush after which more than one unit was out on a side
        self.stage = "normal"
        self.spatial.stage = lambda: self.stage
        self.registry.consumed = self.spatial.consumed
        self.registry.on_intent = self.spatial.motion_intent
        self.spatial.use_motion(MotionChooser(PACK))
        self.spatial.set_capabilities("demo", {"dispatch_unit": None})
        self.returning = Return(self.spatial, lambda: True, clock=lambda: self.now)
        self.spatial.consumed.seen = self.returning.ended
        self.gate = Gate(enabled=True, spawn=lambda fn: None)
        self.facts = {"focus_state": "idle", "busy_since": None, "tool_since": None, "pending": 0,
                      "presence": "active", "presence_s": 30.0, "focus": False, "own_job": False, "scene": None,
                      "meeting": False, "fullscreen": False, "typing": False}
        self.spatial.director.facts = lambda: dict(self.facts)
        self.spatial.director.behavior = Behavior(self.registry.set_activity, lambda *_: None, clock=lambda: self.now)
        self.covered = False
        self.spatial.window_scene.covering = lambda: self.covered
        self.spatial.window_scene.post(1, {
            "display_id": 1, "y_down": True, "play": False, "body": dict(HER), "visual": dict(HER), "her": "free",
            "attached_visible": None, "window_drag": False, "front": None,
            "windows": [{"window_id": w, "generation": 1, "display_id": 1, "order": i, "frame": dict(frame), "edges": []}
                        for i, (w, frame) in enumerate(FRAMES.items())], "pointed": []}, "shell")
        self.pointing = False  # a place she points the user to holds
        self.place = None  # the place she points the user to
        # (clock time, how, her level, whether the pointing held, whether the user held her body, whether it is a walk
        # that went out for another place than the one pointed now, whether no renderer had it) of each guide behavior
        # cut short
        self.cuts = []
        self.rises = []  # clock time of each end of her seat the guide level sent
        self.rev = 0
        self.connected, self.reconnecting = True, False  # a renderer is connected; a new one reports
        self.dropping = False  # the fake renderer loses the terminal receipt of what runs out
        self.dropped = set()  # the ids of the behaviors whose terminal receipt got lost
        self.losses = 0
        self.table_open = False  # the card table's seat holds her body
        self.holder = None  # the holder of the last body_state reported, None once agentd hears the renderer got lost
        self.stated = True  # the renderer connected now has reported a body_state
        # clock time of the last busy motion_state of her local reaction agentd heard while no body_state was reported,
        # until it heard the reaction's end, a body_state or the renderer's loss
        self.local_heard = None
        # [local reactions only motion states told agentd of, those of them whose end it never heard]
        self.stateless = [0, 0]
        self.play_since = None  # clock time the user's play was asked for, until it ended or agentd hears of the loss
        self.offers = []  # (clock time, held(), admit's answer) of each of the Performer's offers
        # (clock time, how) of each loss of the renderer after which her body still counted as taken, the table aside
        self.held_after_loss = []
        self.backed_at = self.now  # the last clock time something outside held her body or asked for it
        self.taken_late = []  # clock times body_taken() held past LOCAL_BUSY_MAX after the last such hold
        # (clock time, behavior type) of each record agentd counted as running past its expiry and EXIT_WAIT
        self.stuck = []
        self.contending = []  # (clock time, both types) of each pair the fake renderer ran on one channel at once
        self.overlapping = []  # (clock time, type) of each behavior of agentd's that ran on under the play or table
        self.body(None)
        self.polls = []  # one entry per poll of the sequence
        self.switches = []  # (clock time, from, to) of each level change
        self.activities = []  # the Director's level at each activity it gave the chooser
        self.dangling = []  # (clock time, behavior id, which side still runs it)
        self.repeated = []  # (clock time, behavior) a second poll on the same input sent again
        self.lines = []  # (clock time, stage) of each line of her own that started
        self.dones = []  # (stage, whether the terminal kept its body cue) of each done
        trace_level = self.spatial.trace_level
        self.spatial.trace_level = lambda previous, level, reason: (
            self.switches.append((self.now, previous, level)), trace_level(previous, level, reason))
        set_activity = self.spatial.set_activity
        self.spatial.set_activity = lambda name, mood: (
            self.activities.append(self.spatial.director.level), set_activity(name, mood))

    def body(self, holder, blocks=()):
        self.holder, self.stated, self.local_heard = holder, True, None
        self.rev += 1
        self.spatial.body_report({"rev": self.rev, "at_ms": int(self.now * 1000), "holder": holder,
                                  "blocks": list(blocks), "places": PLACES}, traced=False)
        self.flush()

    def flush(self):
        """SpatialCase's fake renderer, which takes each message in order: one its answers publish waits for the
        messages before it."""
        if self.flushing:
            return
        self.flushing = True
        try:
            if self.connected:
                SpatialCase.flush(self)
            else:
                for message in self.registry.intents_since(self.seen):
                    self.seen = message["seq"]
                    if "event" in message:
                        self.log.append(message)
                        if message["event"] == "behavior":
                            self.sent.append(message)
        finally:
            self.flushing = False
        level, held, outside = self.spatial.director.level, self.spatial.body_taken(), self.held()
        running = list(self.unity.values())
        self.contending += [(self.now, a["type"], b["type"]) for i, a in enumerate(running) for b in running[i + 1:]
                            if set(a["channels"]) & set(b["channels"]) and c1.contends(a, b)]
        units = self.units()
        if max(map(len, units)) > 1:
            self.crowded.append((self.now, units))
        for i, message in enumerate(self.log[self.noted:], self.noted):
            # her unit is no look, walk or point of hers
            guided = (self.notes.get(message.get("behavior_id")) or {}).get("guide") \
                and self.notes[message["behavior_id"]]["message"]["type"] != "dispatch_unit"
            # _send cancels what a behavior replaces just before it sends that behavior
            by = next((m for m in self.log[i:] if m["event"] == "behavior"), None) \
                if message["event"] == "behavior_cancel" and message["reason"] == "replaced" else None
            cut = self.notes.get(message.get("behavior_id" if message["event"] == "behavior_cancel" else "replaces"))
            elsewhere = cut is not None and cut["message"]["type"] == "short_walk" and cut["place"] != self.place
            gone = self.reconnecting or not self.connected
            if message["event"] == "behavior_cancel" and guided and not (by is not None and _guide(by)):
                self.cuts.append((self.now, message["reason"], level, self.pointing, held, elsewhere, gone))
            elif message["event"] == "behavior" and not _guide(message) \
                    and (self.notes.get(message["replaces"]) or {}).get("guide"):
                self.cuts.append((self.now, "replaced by " + message["type"], level, self.pointing, held, elsewhere,
                                  gone))
            if message["event"] == "behavior_cancel" and message["reason"] == "expired" and level == "guide" \
                    and message["behavior_id"] in self.notes \
                    and self.notes[message["behavior_id"]]["message"]["type"] in director.SEATED:
                self.rises.append(self.now)  # the guide level ended her seat: she stands up
            if message["event"] == "behavior_cancel":
                self.cancelled.add(message["behavior_id"])
            elif message["event"] == "behavior" and message["behavior_id"] not in self.notes:
                record = self.spatial.records.get(message["behavior_id"])
                spec = record["spec"] if record is not None else {}
                old = self.notes.get(message["replaces"])
                self.notes[message["behavior_id"]] = {
                    "message": message, "at": self.now, "level": self.spatial.director.level, "stage": self.stage,
                    "holder": self.spatial.body_state.holder, "taken": held, "held": outside,
                    "chosen": bool(spec.get("chosen")),
                    "rest": bool(spec.get("rest")), "consumed": bool(self.dones) and not self.dones[-1][1],
                    "guide": _guide(message), "place": self.place,
                    "renewal": old is not None and all(old["message"].get(k) == message.get(k)
                                                       for k in ("type", "target", "trigger", "clip", "variant"))}
        self.noted = len(self.log)

    def held(self):
        """Whether, by what the world itself did, something outside agentd's schedule holds her body: a holder of
        HOLDERS reported, the card table, the user's play asked for within LOCAL_BUSY_MAX, or without a body_state her
        local reaction within BUSY_FOR of its last busy motion_state agentd heard."""
        return self.holder in HOLDERS or self.table_open or self.playing() \
            or self.local_heard is not None and self.now - self.local_heard < spatial.BUSY_FOR

    def playing(self):
        return self.play_since is not None and self.now - self.play_since < spatial.LOCAL_BUSY_MAX

    def units(self):
        """The ids of the dispatch_units agentd counts as running and of those the fake renderer runs."""
        return ([i for i, r in self.spatial.active.items() if r["behavior"]["type"] == "dispatch_unit"],
                [i for i, m in self.unity.items() if m["type"] == "dispatch_unit"])

    def run_clock(self, seconds):
        """The motion clock's wakes over seconds; the fake renderer lets what runs out expire."""
        for _ in range(round(seconds / spatial.MOTION_WAKE)):
            self.now = round(self.now + spatial.MOTION_WAKE, 3)
            for behavior_id, message in list(self.unity.items()):
                if message["expires_at_ms"] <= self.now * 1000:
                    self.end(behavior_id, "expired")
            self.spatial.motion_step()
            self.flush()

    def end(self, behavior_id, phase, reason=None):
        """The fake renderer ends a behavior of its own accord; its terminal receipt gets lost while dropping."""
        if self.dropping:
            del self.unity[behavior_id]
            self.dropped.add(behavior_id)
        else:
            self.receipt(behavior_id, phase, reason)

    def lose_renderer(self):
        """The renderer's connection drops: what ran ends connection_lost, and what agentd sends reaches no one."""
        ran = bool(self.unity)
        if self.play_since is not None:  # the shell ends the user's play of a lost link
            self.spatial.user_play(False)
        for behavior_id in list(self.unity):
            self.receipt(behavior_id, "cancelled", "connection_lost")
        if ran and self.spatial.body_taken() and not self.table_open:
            self.held_after_loss.append((self.now, "connection_lost"))
        if ran:  # the loss agentd hears of; else the next renderer's capabilities tell it
            self.holder = self.play_since = self.local_heard = None
        self.connected = False
        self.losses += 1

    def reconnect(self):
        """A new renderer connects and reports its capabilities: what went to none ends."""
        self.connected, self.reconnecting, self.stated = True, True, False
        self.holder = self.play_since = self.local_heard = None
        self.spatial.set_capabilities("demo", {"dispatch_unit": None})
        if self.spatial.body_taken() and not self.table_open:
            self.held_after_loss.append((self.now, "reconnect"))
        self.flush()
        self.reconnecting = False

    def motion_state(self, origin, phase, busy):
        """The renderer's motion_state of the user's play or her local reaction; lost as terminal receipts are."""
        if self.connected and not self.dropping:
            if origin == "local" and not self.stated:
                self.local_heard = self.now if busy else None
            self.spatial.motion_state({"behavior_id": None, "origin": origin, "phase": phase, "clip": "wave",
                                       "resting": False, "busy": busy})
            self.flush()

    def table(self, on):
        self.table_open = on
        self.spatial.table(frozenset({"deal"}) if on else None)
        self.flush()

    def offer(self, asked):
        """The Performer's perform of a game action the model, or the user (asked), asked for, offered outside the
        poll."""
        spec = performer._perform_spec(f"b-ga-{len(self.offers)}", "action", {"id": "wave", "length_s": 3.0},
                                       self.generation, self.spatial.trace_id(), asked=asked)
        spec["expires_at_ms"] = int((self.now + 3.0 + director.ONE_SHOT_WAIT) * 1000)
        held = self.held()
        self.offers.append((self.now, held, self.spatial.offer(spec)))
        self.flush()

    # the outside conditions

    def set_stage(self, offstage, quiet):
        stage = "offstage" if offstage else "quiet" if quiet else "normal"
        if stage != self.stage:
            self.stage = self.gate.stage = stage
            self.spatial.stage_event(f"stage.{stage}")
            self.registry.set_quiet(stage != "normal")
            self.flush()

    def set_session(self, state):
        needs = state in ("awaiting_approval", "awaiting_input", "error")
        self.s.update(session=None if state == "idle" else "role:r1", state=state, needs_user=needs,
                      related=[] if state == "idle" else ["role:r1"])
        self.facts.update(focus_state=state, busy_since=self.now if state == "thinking" else None,
                          pending=1 if needs else 0)
        self.registry.set_role_focus(None if state == "idle" else role(state), generation=self.generation)
        if state == "done":
            focus = [i for i in self.registry.intents if "event" not in i][-1]
            self.dones.append((self.stage, "outcome" in focus))
        self.flush()

    def drag(self, on):
        if on:
            for behavior_id, message in list(self.unity.items()):
                if "full_body" in message["channels"]:
                    self.end(behavior_id, "cancelled", "user_drag")
        self.body("drag" if on else None, ["dragging"] if on else ())

    def point(self, place):
        """Guide's pointing: a place {window_id, rect} or None."""
        self.pointing, self.place = place is not None, place
        self.spatial.director.guided(place and {**place, "target": {"pid": 4, "window_id": place["window_id"]}})

    def speak(self, user, own):
        """The user's speech, and her voice: her reply or a line of her own."""
        voice = user is None and own is not None
        self.s.update(user_speaking=user is not None, speaking=voice, voicing=voice, voice_started=voice,
                      line_id=own)
        self.gate.user_speaking = user is not None

    # one sequence

    def play(self, seed):
        rng = random.Random(seed)
        self.use(random.Random(seed))
        self.spatial.director.routine = Routine(rng=random.Random(seed))
        world = Conditions(rng, random.Random(f"lost {seed}"), random.Random(f"more {seed}"))
        neutral_since = self.now
        for second in range(LENGTH + int(SETTLE) + 5):
            world.advance(self, second, last=second >= LENGTH)
            if world.asked or world.on["hold"] and world.hold in BACKED:
                self.backed_at = self.now
            self.run_clock(1)
            if not world.neutral():
                neutral_since = self.now
            before = len(self.sent)
            self.step(0)
            self.check(neutral_since, world)
            if rng.random() < 0.2:  # the same input once more
                first = {_identity(m) for m in self.sent[before:]}
                after = len(self.sent)
                self.step(0)
                self.repeated += [(self.now, m) for m in self.sent[after:] if _identity(m) in first]

    def check(self, neutral_since, world):
        self.polls.append({"at": self.now, "level": self.spatial.director.level, "stage": self.stage,
                           "settled": self.now - neutral_since, "one_shot": self.spatial.director._one_shot is not None,
                           "user_turn": world.user_turn,
                           "line_before": world.line_stage, "pointing": self.pointing, "typing": self.s["typing"],
                           "talk": world.on["talk"], "units": self.units(), "holder": self.spatial.body_state.holder})
        running = {i for i, r in self.spatial.active.items() if not r.get("exiting")}
        # unheard until the next report while no renderer is connected; on until it expires when its end got lost
        for behavior_id in running - set(self.unity) - self.dropped if self.connected else ():
            self.dangling.append((self.now, behavior_id, "agentd"))
        for behavior_id in set(self.unity) - set(self.spatial.active) - self.cancelled:
            self.dangling.append((self.now, behavior_id, "renderer"))
        # what holds her body for the user's play asked for or the card table runs no more on the renderer, but a sit
        # it still stands her up from
        self.overlapping += [(self.now, m["type"]) for i, m in self.unity.items()
                             if (self.playing() and spatial._holds_body(m) or self.table_open)
                             and not (self.spatial.active.get(i) or {}).get("exiting")]
        if self.spatial.body_taken() and self.now - self.backed_at > spatial.LOCAL_BUSY_MAX + 2 * spatial.POLL:
            self.taken_late.append(self.now)
        late = (spatial.EXIT_WAIT + 2 * spatial.POLL) * 1000
        self.stuck += [(self.now, r["behavior"]["type"]) for r in self.spatial.active.values()
                       if self.now * 1000 > r["behavior"]["expires_at_ms"] + late]


def _identity(message):
    return message["type"], str(message["target"]), message["trigger"]["source"], message["trigger"]["event"], \
        str(message.get("clip"))


def _guide(message):
    """Whether a behavior message is one of the guide level's."""
    return (message["trigger"]["source"], message["trigger"]["event"]) == director.GUIDE


class Conditions:
    """The outside conditions of one sequence: each runs on and off for random spells of its own."""

    def __init__(self, rng, losses, more):
        self.rng = rng
        self.losses = losses  # the renderer's losses, of its connection and of terminal receipts, apart from rng
        self.more = more  # the Performer's offers and the holds but drag, play and reaction, apart from both
        self.offer_at = 0  # the first second the Performer offers again
        self.back_at = None  # while the renderer is lost: the second a new one connects
        self.until = {}  # condition -> clock second its current spell ends
        self.on = {name: False for name in ("cover", "fullscreen", "typing", "quiet", "offstage", "hold", "talk",
                                            "focus", "guide", "dropping")}
        self.hold = self.away = None  # the kind of hold; the second the absence began
        self.move_at = 0  # the second a pointing moves to its next place
        self.session, self.session_until = "idle", 0
        self.user_turn = False  # the talk is the user's: their speech and her reply
        self.line_stage = None  # the stage a line of her own started on, while it plays
        self.talk_parts = []
        self.asked = False  # the user's play was asked for at this second

    def neutral(self):
        """No condition from outside holds a level: no cover, fullscreen, stage, speech, need of the user or hold on
        her body that the renderer backs; a play asked for that nothing backs holds only at the second it is asked."""
        asked, self.asked = self.asked, False
        return not (asked or self.on["cover"] or self.on["fullscreen"] or self.on["quiet"] or self.on["offstage"]
                    or self.on["talk"] or self.on["guide"] or self.session in ("awaiting_approval",)
                    or self.on["hold"] and self.hold in BACKED)

    def spell(self, name, second, on, off, rng=None):
        """Whether condition name turns now: its spells last a draw of on or off seconds, the first one off."""
        rng = rng or self.rng
        if name not in self.until:
            self.until[name] = second + rng.randint(*off)
        if second < self.until[name]:
            return False
        self.until[name] = second + rng.randint(*(off if self.on[name] else on))
        return True

    def advance(self, w, second, last):
        r = self.rng
        if self.back_at is not None and (last or second >= self.back_at):
            self.back_at = None
            w.reconnect()
        if last:  # every outside condition clears
            for name in ("cover", "fullscreen", "typing", "quiet", "offstage", "hold", "talk", "guide"):
                if self.on[name]:
                    self.toggle(w, name, second)
            if self.session != "idle":
                self.session = "idle"
                w.set_session("idle")
            return
        # the renderer loses the terminal receipts of what runs out for a spell, and now and then its connection, with
        # the end of a hold on her body that its user or reaction had
        if self.spell("dropping", second, (10, 60), (30, 150), self.losses):
            w.dropping = self.on["dropping"] = not self.on["dropping"]
        if self.back_at is None and self.losses.random() < (1 / 40 if self.on["hold"] else 1 / 120):
            if self.on["hold"] and self.hold != "table":  # the card table is agentd's own
                self.on["hold"], self.until["hold"] = False, second + self.losses.randint(20, 120)
            self.back_at = second + self.losses.randint(0, 8)
            w.lose_renderer()
        # a cover comes back within seconds of going, then stays away for a while
        if self.spell("cover", second, (1, 4), (1, 10) if r.random() < 0.5 else (30, 180)):
            self.toggle(w, "cover", second)
        for name, on, off in (("fullscreen", (10, 60), (60, 300)), ("typing", (5, 30), (7, 60)),
                              ("quiet", (10, 90), (30, 150)), ("focus", (20, 120), (20, 120)),
                              ("hold", (1, 12), (20, 120)), ("talk", (5, 18), (7, 60))):
            if name == "hold" and self.back_at is not None:  # no renderer to hold her body or report it
                continue
            if self.spell(name, second, on, off):
                self.toggle(w, name, second)
        # a pointing moves from place to place within seconds while it holds
        if self.spell("guide", second, (5, 40), (5, 90)):
            self.toggle(w, "guide", second)
        elif self.on["guide"] and second >= self.move_at:
            self.move_at = second + r.randint(2, 8)
            w.point(self.place())
        # hidden for a while, or the user away long enough for a return
        if self.spell("offstage", second, (150, 300) if r.random() < 0.3 else (10, 60), (30, 150)):
            self.toggle(w, "offstage", second)
        if self.talk_parts and second >= self.talk_parts[0][0]:
            _, user, own = self.talk_parts.pop(0)
            w.speak(user, own)
        if second >= self.session_until:
            nxt = {"idle": ("thinking",), "thinking": ("done", "awaiting_approval"), "done": ("idle",),
                   "awaiting_approval": ("thinking",)}[self.session]
            self.session = r.choice(nxt)
            self.session_until = second + r.randint(*{"idle": (10, 60), "thinking": (10, 120), "done": (4, 8),
                                                      "awaiting_approval": (5, 40)}[self.session])
            w.set_session(self.session)
        # a [motion:] of her reply or the avatar_motion tool, once in WINDOW at most as any other condition
        if self.more.random() < 1 / 15 and second >= self.offer_at:
            self.offer_at = second + WINDOW
            w.offer(asked=self.more.random() < 0.3)

    def place(self):
        """A place on one of the windows, the one out of her reach too."""
        r = self.rng
        return {"window_id": r.choice((101, 202, 303, 404)),
                "rect": {"x": r.randint(0, 200), "y": r.randint(0, 300), "width": 40, "height": 20}}

    def toggle(self, w, name, second):
        on = self.on[name] = not self.on[name]
        r = self.rng
        if name == "cover":
            w.covered = on
        elif name == "fullscreen":
            w.s["fullscreen"] = w.gate.fullscreen = w.facts["fullscreen"] = on
        elif name == "typing":
            w.s["typing"] = w.gate.typing = w.facts["typing"] = on
        elif name == "focus":
            w.s["window_id"] = 202 if w.s["window_id"] == 101 else 101
        elif name == "guide":
            self.move_at = second + r.randint(2, 8)
            w.point(self.place() if on else None)
        elif name in ("quiet", "offstage"):
            if name == "offstage" and on and self.until["offstage"] - second >= 150:  # the user is away
                self.away = w.now
                w.s["absence"] = {"id": "1-1", "since": w.now}
                w.facts.update(presence="afk", presence_s=0.0)
            w.set_stage(self.on["offstage"], self.on["quiet"])
            if name == "offstage" and not on and self.away is not None:
                w.s["absence"] = None
                w.facts.update(presence="active", presence_s=0.0)
                w.returning.returned({"ts": w.now, "data": {"away_s": w.now - self.away}}, lambda: None)
                w.flush()
                self.away = None
        elif name == "hold":
            if on:
                self.hold = r.choice(("drag", "play", "unbacked"))
                if self.losses.random() < (0.25 if w.stated else 0.6):  # oftener in the rare spell without a body_state
                    self.hold = "local"
                if self.more.random() < 0.2:
                    self.hold = self.more.choice(("pose", "table"))
                if self.hold == "drag":
                    w.drag(True)
                elif self.hold == "local":  # her local reaction, which takes the base layer from the chooser
                    for behavior_id, message in list(w.unity.items()):
                        if message["type"] == "perform" and message.get("layer") == "base":
                            w.end(behavior_id, "cancelled", "user_click")
                    w.motion_state("local", "started", True)
                    if w.stated:  # else before the renderer's first body_state its motion states alone tell
                        w.body("local", ["body_locked:local"])
                    else:
                        w.stateless[0] += w.local_heard is not None
                elif self.hold == "pose":  # the user's locked pose
                    w.body("pose", ["body_locked:pose"])
                elif self.hold == "table":
                    w.table(True)
                else:
                    w.play_since = w.now
                    w.spatial.user_play(True)
                    self.asked = True
                    if self.hold == "play":
                        w.body("user")
                        w.motion_state("user", "started", True)
                    w.flush()
            elif self.hold == "drag":
                w.drag(False)
            elif self.hold in ("local", "pose"):
                if w.stated:
                    w.body(None)
                if self.hold == "local":
                    w.motion_state("local", "ended", False)
                    w.stateless[1] += w.local_heard is not None
            elif self.hold == "table":
                w.table(False)
            elif self.hold == "play":
                w.play_since = None
                w.motion_state("user", "ended", False)
                w.body(None)
                w.spatial.user_play(False)
                w.flush()
        elif name == "talk":
            self.talk_parts.clear()
            if not on:
                self.user_turn, self.line_stage = False, None
                w.speak(None, None)
            elif r.random() < 0.5:  # the user speaks, then she replies
                self.user_turn = True
                listen = r.randint(2, 6)
                w.speak("user", None)
                self.talk_parts.append((second + listen, None, f"l-{second}"))
            elif w.gate.check("comment", now=NOON, level="P1") is None:  # a line of her own, as the gate lets it
                self.line_stage = w.stage
                w.lines.append((w.now, w.stage))
                w.speak(None, f"l-{second}")
            else:
                self.on["talk"] = False


_RUNS = {}


def run(seed):
    """The World that played seed's sequence, played once for every property."""
    if seed not in _RUNS:
        world = World()
        world.setUp()
        world.play(seed)
        _RUNS[seed] = world
    return _RUNS[seed]


def worlds():
    for seed in SEEDS:
        yield seed, run(seed)


class BehaviorPropertyTest(unittest.TestCase):
    def test_hidden_she_neither_speaks_nor_starts_a_body_behavior(self):
        for seed, w in worlds():
            with self.subTest(seed=seed):
                self.assertEqual([p for p in w.polls if p["stage"] == "offstage" and p["level"] in SPOKEN], [])
                self.assertEqual([at for at, stage in w.lines if stage == "offstage"], [])
                self.assertEqual([(n["at"], n["message"]["type"]) for n in w.notes.values()
                                  if n["stage"] == "offstage" and set(n["message"]["channels"]) & set(spatial.BODY)
                                  and not n["renewal"] and not n["rest"]], [])
                self.assertEqual([kept for stage, kept in w.dones if stage == "offstage" and kept], [])

    def test_on_do_not_disturb_she_starts_no_line_and_no_task_takes_her_body(self):
        """Her speech level holds on the quiet stage only for the user's own turn; her body goes on, but a task
        behavior takes her head only, and a session that ends shows on her body neither then nor later."""
        body = done = 0
        for seed, w in worlds():
            with self.subTest(seed=seed):
                self.assertEqual([at for at, stage in w.lines if stage == "quiet"], [])
                self.assertEqual([p["at"] for p in w.polls if p["stage"] == "quiet" and p["level"] == "speech"
                                  and not p["user_turn"] and p["line_before"] in (None, "quiet")], [])
                fresh = [n for n in w.notes.values() if n["stage"] == "quiet" and not n["renewal"]]
                self.assertEqual([(n["at"], n["message"]["type"]) for n in fresh
                                  if n["message"]["trigger"]["source"] in spatial.TASK
                                  and set(n["message"]["channels"]) & set(spatial.BODY)
                                  and n["message"]["type"] != "idle" and n["message"]["target"] != EDGE], [])
                self.assertEqual([kept for stage, kept in w.dones if stage == "quiet" and kept], [])
                self.assertEqual([n["at"] for n in w.notes.values()
                                  if n["message"]["trigger"]["event"] == "session.done" and n["consumed"]], [])
                body += sum(1 for n in fresh if set(n["message"]["channels"]) & set(spatial.BODY))
                done += sum(1 for stage, _ in w.dones if stage == "quiet")
        self.assertGreater(body, 0, "no body behavior went out on the quiet stage")
        self.assertGreater(done, 0, "no session ended on the quiet stage")

    def test_once_nothing_from_outside_holds_she_is_on_her_own_schedule_within_settle(self):
        for seed, w in worlds():
            with self.subTest(seed=seed):
                self.assertEqual([(p["at"], p["level"]) for p in w.polls
                                  if p["settled"] >= SETTLE and p["level"] not in OWN], [])
                self.assertIn(w.polls[-1]["level"], OWN)

    def test_a_pair_of_levels_switches_at_most_twice_in_ten_seconds(self):
        for seed, w in worlds():
            with self.subTest(seed=seed):
                pairs = {}
                for at, previous, level in w.switches:
                    if previous is not None:
                        pairs.setdefault(frozenset((previous, level)), []).append(at)
                flapping = [(sorted(pair), times[i]) for pair, times in pairs.items() for i in range(len(times))
                            if sum(1 for t in times[i:] if t - times[i] < WINDOW) > SWITCHES]
                self.assertEqual(flapping, [])

    def test_a_cover_that_flips_every_second_switches_her_level_at_most_twice(self):
        w = World()
        w.setUp()
        for second in range(60):
            w.covered = second % 2 == 0
            w.run_clock(1)
            w.step(0)
        w.covered = False
        for _ in range(int(spatial.GIVE_WAY_CLEAR) + 1):
            w.run_clock(1)
            w.step(0)
        self.assertLessEqual(len([s for s in w.switches if s[1] is not None]), SWITCHES)

    def test_her_routine_activity_is_replaced_only_once_it_ended_or_a_level_above_took_over(self):
        order = list(director.LEVELS)
        for seed, w in worlds():
            with self.subTest(seed=seed):
                replaced = []
                for note in w.notes.values():
                    message = note["message"]
                    old = w.notes.get(message["replaces"])
                    if old is None or note["renewal"] or note["chosen"] or old["chosen"]:
                        continue
                    same_source = message["trigger"]["source"] == old["message"]["trigger"]["source"] == "tick"
                    if same_source and order.index(note["level"]) >= order.index(old["level"]):
                        replaced.append((note["at"], old["message"]["trigger"]["event"], message["trigger"]["event"]))
                self.assertEqual(replaced, [])

    def test_what_agentd_counts_as_running_is_what_the_renderer_runs(self):
        for seed, w in worlds():
            with self.subTest(seed=seed):
                self.assertEqual(w.dangling, [])
                unanswered = [i for i in w.notes if i in w.unity and i not in w.spatial.active and i not in w.cancelled]
                self.assertEqual(unanswered, [])

    def test_one_source_at_a_time_holds_each_channel_of_her_body(self):
        """No two behaviors the renderer runs contend on a channel, and while the user's drag, play (also one only
        asked for) or pose, her local reaction or the card table holds her body nothing of agentd's that holds it starts,
        from her schedule, the chooser or the Performer."""
        taken, holders, offered, free = 0, set(), 0, 0
        for seed, w in worlds():
            with self.subTest(seed=seed):
                self.assertEqual((w.contending, w.overlapping), ([], []))
                self.assertEqual([(n["at"], n["holder"], n["message"]["type"]) for n in w.notes.values()
                                  if (n["taken"] or n["held"]) and set(n["message"]["channels"]) & set(spatial.BODY)
                                  and n["message"]["type"] not in IN_PLACE_TYPES and not n["renewal"]], [])
                taken += sum(1 for p in w.polls if p["holder"] in HOLDERS)
                holders |= {p["holder"] for p in w.polls if p["holder"] in HOLDERS}
                # what holds her body keeps none of the Performer's offers from it once it let go
                self.assertEqual([(at, answer) for at, held, answer in w.offers
                                  if not held and answer == (False, "local")], [])
                offered += sum(1 for _, held, _ in w.offers if held)
                free += sum(1 for _, held, answer in w.offers if not held and answer[0])
        self.assertGreater(taken, 0, "the renderer never held her body")
        self.assertEqual(holders, set(HOLDERS), "a holder that takes her body never held it")
        self.assertGreater(offered, 0, "the Performer never offered while her body was taken")
        self.assertGreater(free, 0, "no offer of the Performer's went out while her body was free")
        self.assertGreater(sum(w.stateless[0] for _, w in worlds()), 0, "no local reaction went without a body_state")

    def test_what_held_her_body_lets_go_in_bounded_time_once_its_source_ended_or_got_lost(self):
        """A hold on her body nothing outside backs any more, the user's play asked for that never played, one whose
        renderer is gone or whose end never came, ends within LOCAL_BUSY_MAX; the renderer's loss, as soon as a
        connection_lost receipt, the shell's end of the user's play or the next renderer's capabilities tell it, ends
        every hold but the card table's; agentd
        counts no behavior as running past its expiry and EXIT_WAIT, also one whose terminal receipt got lost."""
        for seed, w in worlds():
            with self.subTest(seed=seed):
                self.assertEqual((w.taken_late, w.held_after_loss, w.stuck), ([], [], []))
        self.assertGreater(sum(w.losses for _, w in worlds()), 0, "the renderer never got lost")
        self.assertGreater(sum(len(w.dropped) for _, w in worlds()), 0, "no terminal receipt got lost")
        self.assertGreater(sum(w.stateless[1] for _, w in worlds()), 0,
                           "the end of no local reaction without a body_state got lost")

    def test_a_confirmed_local_hold_waits_for_the_renderer_to_release_it(self):
        w = World()
        w.setUp()
        w.body("local", ["body_locked:local"])
        for _ in range(int(SETTLE) + 1):
            w.run_clock(1)
            w.step(0)
        self.assertTrue(w.spatial.body_taken())
        w.body(None)
        w.run_clock(1)
        w.step(0)
        self.assertIn(w.spatial.director.level, OWN)

    def test_the_same_input_polled_again_sends_nothing_again(self):
        for seed, w in worlds():
            with self.subTest(seed=seed):
                self.assertEqual([(at, m["type"]) for at, m in w.repeated], [])

    def test_a_guide_walk_and_point_go_on_while_the_pointed_place_stays_the_same(self):
        """While the pointed place does not change and her level is guide, nothing but the user taking her body or the
        loss of the renderer that had it cuts a
        look, walk or point of the guide level, whether the user types or she speaks; a new place ends her walk to the
        last one; no exit condition of agentd's cuts one ever; once the pointing and all else from outside cleared, she
        is on her own schedule within SETTLE."""
        busy = cleared = 0
        for seed, w in worlds():
            with self.subTest(seed=seed):
                self.assertEqual([cut for cut in w.cuts if cut[3] and cut[2] == "guide" and not cut[4] and not cut[6]
                                  and not (cut[1] == "expired" and cut[5]) or cut[1] == "exit"], [])
                after = [p for p, before in zip(w.polls[1:], w.polls) if before["pointing"] and not p["pointing"]]
                self.assertEqual([(p["at"], p["level"]) for p in w.polls
                                  if p["settled"] >= SETTLE and p["level"] not in OWN], [])
                busy += sum(1 for p in w.polls if p["level"] == "guide" and (p["typing"] or p["talk"]))
                cleared += len(after)
        self.assertGreater(busy, 0, "the user never typed and no one spoke at the guide level")
        self.assertGreater(cleared, 0, "no pointing ever cleared")
        self.assertGreater(sum(1 for _, w in worlds() for n in w.notes.values()
                               if n["guide"] and n["message"]["type"] == "short_walk"), 0, "no guide walk went out")

    def test_at_most_one_unit_is_out_at_any_time_and_none_once_the_pointing_ended(self):
        """Her unit, sent where a pointed place is out of her reach, is out once at a time on agentd's side and the
        renderer's, and no poll without a pointed place finds one out on either."""
        sent = 0
        for seed, w in worlds():
            with self.subTest(seed=seed):
                self.assertEqual(w.crowded, [])
                self.assertEqual([(p["at"], p["units"]) for p in w.polls if not p["pointing"] and p["units"] != ([], [])],
                                 [])
                sent += sum(1 for n in w.notes.values() if n["message"]["type"] == "dispatch_unit")
        self.assertGreater(sent, 0, "no unit went out")

    def test_through_one_talk_she_stands_up_at_most_once_and_does_not_sit_down_again(self):
        """Seated where she would walk to a pointed place she stands up; from then until the end of the talk, the first
        TALK_GAP without a pointed place, no seated behavior of hers starts and she stands up no more: the places of one
        talk never sit her down and stand her up again."""
        rises = 0
        for seed, w in worlds():
            with self.subTest(seed=seed):
                sits = [n["at"] for n in w.notes.values()
                        if n["message"]["type"] in director.SEATED and not n["renewal"]]
                pointed = [p["at"] for p in w.polls if p["pointing"]]
                for at in w.rises:
                    end = next((p["at"] for p in w.polls if p["at"] > at and not p["pointing"]
                                and not any(p["at"] < t < p["at"] + TALK_GAP for t in pointed)), math.inf)
                    self.assertEqual(([t for t in sits if at < t < end], [t for t in w.rises if at < t < end]),
                                     ([], []), at)
                rises += len(w.rises)
        self.assertGreater(rises, 0, "she never stood up for a pointed place")


if __name__ == "__main__":
    unittest.main()
