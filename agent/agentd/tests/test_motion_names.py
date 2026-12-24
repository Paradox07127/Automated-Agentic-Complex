"""One way to act and one to change place: her marker plays a motion by its name, avatar_move walks."""
import json
import re
from types import SimpleNamespace
from unittest.mock import patch

from support import until
import test_character_agent_integration as integration
from brain.markers import MarkerStream
from infra import plugins
from infra.secrets import MemorySecrets
from motion.performer import Performer
from motion.settings import MotionSettings

ROWS = [
    {"id": "wave", "name": "Wave", "section": "talk", "clips": ["a"], "gestures": ["wave"]},
    {"id": "wave_long", "name": "Wave", "section": "talk", "clips": ["b"]},
    {"id": "nod", "name": "Nod", "section": "react", "clips": ["b"], "gestures": ["nod"]},
    {"id": "lost", "name": "Lost", "section": "idle", "clips": ["a", "missing"]},
    {"id": "dance", "name": "Dance", "section": "idle", "clips": ["long"]},
    {"id": "ready", "name": "备战", "section": "idle", "clips": ["b"]},
    {"id": "mmd_short", "name": "极乐净土", "section": "idle", "clips": ["imported_vmd_short"]},
]
CLIPS = [{"name": "a", "length": 2.0}, {"name": "b", "length": 5.0}, {"name": "long", "length": 30.0},
         {"name": "imported_vmd_short", "length": 8.0}]


class NoGenerator:
    def __getattr__(self, name):
        raise AssertionError(f"the motion service was touched: {name}")


class MotionNamesTest(integration.IntegrationFixture):
    def setUp(self):
        super().setUp()
        package = SimpleNamespace(root=self.root / "pkg", id="t", version="1.0.0", key=("t", "1.0.0", "pkg", None))
        animation = package.root / "animation"
        animation.mkdir(parents=True)
        (animation / "actions.json").write_text(json.dumps({"schema": "x", "actions": ROWS}), encoding="utf-8")
        (animation / "clip-catalog.json").write_text(json.dumps({"schema": "x", "clips": CLIPS}), encoding="utf-8")
        self.offered, self.traced = [], []
        self.server.motion = Performer(MotionSettings(self.root, MemorySecrets()), self.server.registry.publish_event,
                                       lambda: package, self.root / "cache",
                                       offer=lambda spec: (self.offered.append(spec["action"]["id"]), (True, None))[1],
                                       trace=lambda kind, trace_id, **fields: self.traced.append((kind, fields["attrs"].get("reason"))),
                                       client=NoGenerator(), service_url=None,
                                       titles=lambda: {"wave_long": "招手", "nod": "点点头"}, off=lambda: {"nod"})

    def test_a_marker_plays_the_motion_it_names_and_never_one_switched_off(self):
        for text, seconds, played in (("招手", 2.0, "wave_long"), ("Wave", 5.0, "wave"), ("waves her hand", 2.0, "wave"), ("备战", 3.0, "ready"),
                                      ("点点头", 2.0, None), ("nods her head", 2.0, None), ("Lost", 2.0, None), ("Dance", 2.0, None),
                                      ("极乐净土", 6.0, None)):
            with self.subTest(text):
                self.offered.clear()
                [[(name, length)]] = self.parsed(f"[intent:greet][motion:{text}|{seconds}]你好。")
                self.server.motion.gesture([(name, length)], 0, "trace-1")
                self.assertEqual(self.offered, [played] if played else [])

    def parsed(self, reply):
        stream = MarkerStream()
        stream.feed(reply)
        return stream.motions

    def test_words_that_name_no_motion_and_are_not_english_never_reach_the_generator(self):
        self.server.motion.start([("后空翻", 3.0)], 0, "trace-1")
        self.assertEqual((self.offered, self.traced), ([], [("motion.fallback", "not_english")]))

    def test_she_is_told_the_names_and_one_way_to_act_and_one_to_walk(self):
        self.server.motion.serve("http://127.0.0.1:9")
        for backend in ("game", "generated"):
            with self.subTest(backend), patch.dict(plugins.resolved, motion_generation=True):
                self.server.motion.settings.update({"backend": backend})
                self.line("你好")
                call = self.sessions[-1].calls[-1]
                prompt = call["system_prompt"] + call["prompt"]
                self.assertIn("招手", prompt)
                self.assertIn("备战", prompt)
                self.assertNotIn("点点头", prompt)
                self.assertNotIn("极乐净土", prompt)
                self.assertFalse([example for example in re.findall(r"\[motion:[^\]]*\]", prompt)
                                  if re.search(r"\b(walk|step|run|stroll|march)", example)])
                until(self, lambda: not self.server._live_lines)
