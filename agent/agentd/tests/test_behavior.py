from pathlib import Path
import sys
import tempfile
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from character.behavior import Behavior, category  # noqa: E402
from character.character_state import CharacterState  # noqa: E402
from infra.store import open_store  # noqa: E402

T0 = 1792300000.0
NOON = time.mktime((2026, 10, 19, 12, 0, 0, 0, 0, -1))


class CategoryTest(unittest.TestCase):
    def test_a_packaged_windows_app_is_known_by_its_package_name(self):
        for app_id, kind in (("Microsoft.YourPhone_8wekyb3d8bbwe!App", "chat"), ("Microsoft.WindowsNotepad_8wekyb3d8bbwe!App", "writing"),
                             ("Vendor.Package_0123456789abc!App", "other")):
            with self.subTest(app_id=app_id):
                self.assertEqual(category({"bundle_id": app_id}), kind)


class BehaviorTest(unittest.TestCase):
    def setUp(self):
        self.now, self.emitted = T0, []

    def make(self):
        return Behavior(lambda a, m: self.emitted.append((a, m)), lambda *_: None, clock=lambda: self.now)

    def test_each_session_end_reacts_once(self):
        b = self.make()
        b.event("session_done")  # one session's turn ends
        self.assertEqual(b.reaction(self.now), "happy")
        self.assertIsNone(b.reaction(self.now))
        self.now += 5
        b.event("session_done")  # two other sessions end, one right after the other
        b.event("session_error")
        self.assertEqual((b.reaction(self.now), b.reaction(self.now + 1)), ("happy", "sad"))
        self.assertIsNone(b.reaction(self.now + 2))

    def test_a_failing_decision_record_changes_nothing(self):
        from collections import OrderedDict
        import threading
        from daemon.tracing import TracingMixin
        tracing = TracingMixin()
        tracing._decision_lock, tracing._decision_traces = threading.Lock(), OrderedDict()
        tracing._trace = lambda *_, **__: 1 / 0
        b = Behavior(lambda a, m: self.emitted.append((a, m)), tracing._decision, clock=lambda: self.now)
        with self.assertLogs("daemon.tracing", "WARNING"):
            b.show("relax", "normal", "rules", "default", None)
        self.assertEqual(self.emitted, [("relax", "normal")])


class StateTest(unittest.TestCase):
    """Her mood under her own state; the clock is noon."""

    def setUp(self):
        self.now, self.emitted = NOON, []

    def stated(self, profile=None):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        db = open_store(Path(tmp.name) / "agentd.sqlite")
        self.addCleanup(db.close)
        state = CharacterState(db, {"aster": profile}.get, clock=lambda: self.now)
        state.use("aster")
        return state, Behavior(lambda a, m: self.emitted.append((a, m)), lambda *_: None, clock=lambda: self.now, state=state)

    def test_state_affects_off_keeps_her_mood_normal(self):
        from types import SimpleNamespace
        from daemon.agentd_server import StateView
        state, b = self.stated()
        state.on_event("dispatch_done")
        state.on_event("dispatch_done")
        server = SimpleNamespace(state=state, state_affects=True)
        b.state = StateView(server)
        self.assertEqual(b.mood(), "happy")
        server.state_affects = False
        self.assertEqual(b.mood(), "normal")


if __name__ == "__main__":
    unittest.main()
