"""avatar_motion plays only a listed action the user left on."""
import json
from types import SimpleNamespace

import test_character_agent_integration as integration
from infra.secrets import MemorySecrets
from infra.store import open_store
from motion.performer import Performer
from motion.settings import MotionSettings
from traces.trace_store import TraceStore

ROWS = [
    {"id": "wave", "name": "Wave", "description": "waves her hand", "section": "talk", "tags": ["greet"], "clips": ["a"]},
    {"id": "nod", "name": "Nod", "description": "nods", "section": "react", "clips": ["b"]},
    {"id": "gone", "name": "Gone", "section": "idle", "clips": ["a"]},
    {"id": "lost", "name": "Lost", "section": "idle", "clips": ["a", "missing"]},
    {"id": "dance", "name": "Dance", "section": "idle", "clips": ["long"]},
]
CLIPS = [{"name": "a", "length": 2.0}, {"name": "b", "length": 1.5}, {"name": "long", "length": 30.0}]


class NoGenerator:
    def __getattr__(self, name):
        raise AssertionError(f"the motion service was touched: {name}")


class AvatarMotionToolTest(integration.IntegrationFixture):
    def setUp(self):
        super().setUp()
        package = SimpleNamespace(root=self.root / "pkg", id="t", version="1.0.0", key=("t", "1.0.0", "pkg", None))
        animation = package.root / "animation"
        animation.mkdir(parents=True)
        (animation / "actions.json").write_text(json.dumps({"schema": "x", "actions": ROWS}), encoding="utf-8")
        (animation / "clip-catalog.json").write_text(json.dumps({"schema": "x", "clips": CLIPS}), encoding="utf-8")
        self.server.trace = TraceStore(open_store(self.root / "trace.sqlite"), producer_epoch=self.server.registry.epoch)
        self.server.motion = Performer(MotionSettings(self.root, MemorySecrets()), self.server.registry.publish_event,
                                       lambda: package, self.root / "cache", offer=self.server.spatial.offer,
                                       trace=self.server._trace, client=NoGenerator(), service_url=None,
                                       titles=lambda: {"wave": "招手"})
        self.addCleanup(setattr, self.server.spatial, "chooser", self.server.spatial.chooser)
        self.server.spatial.chooser = SimpleNamespace(pack=SimpleNamespace(missing={"gone"}, seat_use=None, lengths={}),
                                                      switches={"wave": True, "nod": False, "gone": False})

    def test_an_unlisted_or_switched_off_id_publishes_nothing(self):
        for action_id, reason in (("bow", "unknown_action"), ("dance", "unknown_action"), ("lost", "unknown_action"),
                                  ("gone", "unknown_action"), ("nod", "switched_off")):
            with self.subTest(action_id=action_id):
                self.assertEqual(self.controller._native("avatar_motion", {"action_id": action_id},
                                                         run_id="turn-motion", is_current=lambda: True),
                                 {"accepted": False, "reason": reason})
        self.assertEqual([e for e in self.server.registry.intents if e.get("event") == "behavior"], [])

    def test_she_reads_a_motion_by_the_name_the_user_gave_it(self):
        listed = self.controller._native("avatar_motions_list", {}, run_id="turn-motion", is_current=lambda: True)["motions"]
        self.assertEqual([(m["id"], m["name"]) for m in listed], [("wave", "招手")])
