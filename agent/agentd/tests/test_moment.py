from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from character.gate import Gate  # noqa: E402
from character.moment import OWN, RESULT, TIMED  # noqa: E402
from observation.user_now import UserNow  # noqa: E402

SAID, WAITS, CARD, NO = "said", "waits", "card", "no"
TYPES = {"input": {"keys_10s": 20, "key_idle_s": 0}}
# what the user does: (beat, dnd, focus timer, hidden) -> a reminder at its minute, a result, her own line, whether a card
# rings, whether she looks at the screen
TABLE = {
    "nothing special": (({}, False, False, False), SAID, SAID, SAID, True, True),
    "ten minutes in one app": (({"input": {"switches_60s": 0}}, False, False, False), SAID, SAID, SAID, True, True),
    "types": ((TYPES, False, False, False), SAID, SAID, SAID, True, True),
    "speaks": (({"user_speaking": True}, False, False, False), WAITS, WAITS, NO, True, True),
    "in a call": (({"mic_active": True}, False, False, False), CARD, CARD, NO, True, False),
    "shares the screen": (({"screen_captured": True}, False, False, False), CARD, CARD, NO, True, False),
    "a video in a window": (({"front_video": True}, False, False, False), SAID, SAID, NO, True, False),
    "a fullscreen video": (({"front_video": True, "fullscreen": True}, False, False, False), CARD, WAITS, NO, True, False),
    "a fullscreen game": (({"front_gpu": .9, "fullscreen": True}, False, False, False), CARD, WAITS, NO, True, False),
    "a fullscreen editor": (({"fullscreen": True}, False, False, False), SAID, SAID, NO, True, False),
    "the focus timer": (({}, False, True, False), SAID, SAID, NO, True, True),
    "do not disturb": (({}, True, False, False), CARD, CARD, NO, False, False),
    "do not disturb in a call": (({"mic_active": True}, True, False, False), CARD, CARD, NO, False, False),
    "she is hidden": (({}, False, False, True), CARD, CARD, NO, True, False),
    "the screen is locked": (({"locked": True}, False, False, False), CARD, WAITS, NO, True, False),
    "she dances": (({}, False, False, False), CARD, WAITS, NO, True, False),
    "she plays cards": (({}, False, False, False), WAITS, WAITS, NO, True, False),
    "she plays cards in the quiet hours": (({}, True, False, False), CARD, WAITS, NO, False, False),
    "away from the keyboard": (({"idle_s": 600}, False, False, False), SAID, WAITS, NO, True, False),
}


class MomentTest(unittest.TestCase):
    def answer(self, gate, kind, level):
        why = gate.check(kind, level)
        if gate.moment(level).waits if level == "P1" else why in ("user_speaking", "card_table") and level == "P0":
            return WAITS
        return (NO if level == "P2" else CARD) if why else SAID

    def test_while_a_program_holds_her_only_her_own_lines_wait(self):
        gate = Gate(enabled=True)
        gate.held = lambda: True
        self.assertEqual([gate.check(*asked) for asked in (
            ("thought", OWN), ("integration_say", OWN), ("reminder_due", TIMED), ("result", RESULT), ("approval_wait", OWN), ("turn_done", OWN))],
                         ["held", None, None, None, None, None])
        self.assertEqual((gate.moment().look, gate.moment().still), (False, None))

    def test_what_she_says_shows_and_looks_at_in_each_moment(self):
        for name, ((beat, dnd, focus, hidden), *expected) in TABLE.items():
            with self.subTest(name):
                now, gate = UserNow(clock=lambda: 700.0), Gate(enabled=True)
                gate.user, gate.dnd, gate.focus = now.snapshot, dnd, focus
                gate.dancing, gate.at_table = lambda: name == "she dances", lambda: name.startswith("she plays cards")
                now.set_overrides(hidden=hidden, dnd_until=float("inf") if dnd else None)
                for ts in range(701):
                    now.coarse({"ts": float(ts), "idle_s": 10.0, **beat})
                moment = gate.moment()
                self.assertEqual([self.answer(gate, "reminder_due", "P0"), self.answer(gate, "task_interrupted", "P1"),
                                  self.answer(gate, "comment", "P2"), moment.ring, moment.look], expected)

    def test_only_her_own_lines_stop_with_speaking_first_switched_off(self):
        gate = Gate(enabled=False)
        self.assertEqual([gate.check("line", level) for level in ("P0", "P1", "P2")], [None, None, "disabled"])
