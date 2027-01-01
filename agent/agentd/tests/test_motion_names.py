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
    {"id": "chair", "name": "坐着", "section": "idle", "pose": "sit", "command": "seat", "duration": 12},
    {"id": "wave", "name": "Wave", "section": "talk", "clips": ["a"], "gestures": ["wave"]},
    {"id": "wave_long", "name": "Wave", "section": "talk", "clips": ["b"]},
    {"id": "nod", "name": "Nod", "section": "react", "clips": ["b"], "gestures": ["nod"]},
    {"name": "No id", "section": "talk", "clips": ["a"]},
    {"id": "lost", "name": "Lost", "section": "idle", "clips": ["a", "missing"]},
    {"id": "dance", "name": "Dance", "section": "idle", "clips": ["long"]},
    {"id": "ready", "name": "备战", "section": "idle", "clips": ["b"]},
    # A held loop of any length plays for its row's duration.
    {"id": "photo", "name": "拍照姿势", "section": "idle", "clips": ["long"], "pose": "photo", "duration": 8, "gestures": ["photo"]},
]
CLIPS = [{"name": "a", "length": 2.0}, {"name": "b", "length": 5.0}, {"name": "long", "length": 30.0}]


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
        self.offered = []
        self.server.motion = Performer(MotionSettings(self.root, MemorySecrets()), self.server.registry.publish_event,
                                       lambda: package, self.root / "cache",
                                       offer=lambda spec: (self.offered.append(spec["action"]["id"]), (True, None))[1],
                                       client=NoGenerator(), service_url=None,
                                       titles=lambda: {"wave_long": "招手", "nod": "点点头"}, off=lambda: {"nod"})

    def test_a_marker_plays_the_motion_it_names_and_never_one_switched_off(self):
        for text, seconds, played in (("招手", 2.0, "wave_long"), ("Wave", 5.0, "wave"), ("waves her hand", 2.0, "wave"), ("备战", 3.0, "ready"),
                                      ("poses for a photo", 8.0, "photo"), ("拍照姿势", 2.0, "photo"),
                                      ("点点头", 2.0, None), ("nods her head", 2.0, None), ("Lost", 2.0, None), ("Dance", 2.0, None)):
            with self.subTest(text):
                self.offered.clear()
                [[(name, length)]] = self.parsed(f"[intent:greet][motion:{text}|{seconds}]你好。")
                self.server.motion.gesture([(name, length)], 0, "trace-1")
                self.assertEqual(self.offered, [played] if played else [])

    def test_a_program_names_each_motion_it_is_listed_by_its_id(self):
        listed = self.server.motion.actions()
        self.assertIn({"id": "wave_long", "name": "招手", "seconds": 5.0}, listed)
        self.assertEqual({row["id"] for row in listed}, {"chair", "wave", "wave_long", "ready", "photo"}, "none that is off, incomplete or too long")
        for ident in ("wave", "wave_long", "ready"):
            self.server.motion.gesture([(ident, 3)], 0, "trace-1")
        self.assertEqual(self.offered, ["wave", "wave_long", "ready"])

    def test_a_motion_list_that_does_not_read_leaves_her_without_motions_to_name(self):
        motion = self.server.motion
        for name, key in (("actions.json", "actions"), ("clip-catalog.json", "clips")):
            path = self.root / "pkg" / "animation" / name
            whole = path.read_text(encoding="utf-8")
            for text in ("{", "{}", "[]", "null", *(json.dumps({key: rows}) for rows in (None, ["wave"], [{"id": "x", "name": "a", "section": "talk", "clips": 1}]))):
                with self.subTest(file=name, text=text), self.assertLogs("motion.performer", "WARNING") as logs:
                    path.write_text(text, encoding="utf-8")
                    motion._playable = None, []
                    self.assertEqual((motion.phrases(), motion.actions()), ([], []))
                    self.assertEqual(len(logs.output), 1, "told once")
            path.write_text(whole, encoding="utf-8")

    def test_a_motion_list_that_cannot_be_opened_for_a_moment_is_read_again(self):
        motion = self.server.motion
        with patch("motion.catalog.Path.read_text", side_effect=PermissionError(13, "in use")), self.assertLogs("motion.performer", "WARNING"):
            self.assertEqual(motion.phrases(), [])
        self.assertIn("ready", [row["id"] for row in motion.actions()])

    def test_a_plain_sit_marker_uses_the_seat_instead_of_a_seated_gesture(self):
        sent = []
        self.server.motion.offer = lambda spec: (sent.append(spec) or True, None)
        for name in ("sits down", "坐着"):
            [parts] = self.parsed(f"[motion:{name}|6]")
            self.server.motion.gesture(parts, 0, "trace-1", asked=True)
        self.assertEqual([spec["type"] for spec in sent], ["sit", "sit"])

    def parsed(self, reply):
        stream = MarkerStream()
        stream.feed(reply)
        return stream.motions

    def test_she_is_told_the_names_and_one_way_to_act_and_one_to_walk(self):
        self.server.motion.serve("http://127.0.0.1:9")
        for backend in ("game", "generated"):
            with self.subTest(backend), patch.dict(plugins.resolved, motion_generation=True):
                self.server.motion.settings.backend = backend
                self.line("你好")
                call = self.sessions[-1].calls[-1]
                prompt = call["system_prompt"] + call["prompt"]
                self.assertIn("招手", prompt)
                self.assertIn("备战", prompt)
                self.assertNotIn("点点头", prompt)
                self.assertFalse([example for example in re.findall(r"\[motion:[^\]]*\]", prompt)
                                  if re.search(r"\b(walk|step|run|stroll|march)", example)])
                until(self, lambda: not self.server._live_lines)
