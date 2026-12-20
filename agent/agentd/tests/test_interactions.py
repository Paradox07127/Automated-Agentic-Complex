"""Interaction presets bound background work; hard gates and explicit/local responses retain their rules."""
import datetime
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from character.gate import Gate  # noqa: E402
from character.interactions import PRESETS  # noqa: E402
from character.routine import Routine  # noqa: E402
from sessions.registry import Registry  # noqa: E402
from observation.spatial import Spatial  # noqa: E402


class PresetTest(unittest.TestCase):
    def test_quiet_blocks_background_speech_but_not_p0_and_active_keeps_hard_gates(self):
        noon = datetime.datetime(2026, 10, 21, 14)
        quiet = Gate(enabled=True, interaction=PRESETS["quiet"])
        self.assertEqual(quiet.admit("comment", "P2", noon), (False, "disabled"))
        self.assertEqual(quiet.admit("approval", "P0", noon), (True, None))
        active = Gate(enabled=True, interaction=PRESETS["active"])
        active.set_companion(True)
        self.assertEqual(active.bar("comment"), .3)
        for flag, reason in (("meeting", "meeting"), ("user_speaking", "user_speaking"), ("fullscreen", "fullscreen")):
            setattr(active, flag, True)
            self.assertEqual(active.check("comment", noon), reason)
            setattr(active, flag, False)
        self.assertEqual(active.admit("comment", "P2", noon, subject="s", value=.3), (True, None))
        self.assertEqual(active.check("comment", noon, subject="s"), "said")

    def test_presets_leave_local_listen_and_stop_as_they_are(self):
        for name in PRESETS:
            with self.subTest(preset=name):
                now = [100.0]
                situation = {"fullscreen": False, "user_speaking": True, "speaking": False, "voicing": False,
                             "line_id": None, "typing": False, "session": None, "state": "idle", "needs_user": False, "related": [],
                             "window_id": 1}
                registry = Registry(epoch=7)
                spatial = Spatial(lambda: dict(situation), registry.publish_event, lambda: 1, 7,
                                  clock=lambda: now[0], interaction=PRESETS[name], routine=Routine())
                spatial.begin()
                spatial.poll()
                self.assertEqual([b["type"] for b in spatial.running()], ["listen"])
                spatial.cancel_all("character_switch")
                self.assertEqual(spatial.running(), [])
