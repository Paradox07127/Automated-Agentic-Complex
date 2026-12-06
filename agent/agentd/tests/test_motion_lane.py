from pathlib import Path
import sys
import tempfile
import threading
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from infra.store import open_store  # noqa: E402
from traces.motion_lane import MotionLane  # noqa: E402
from traces.trace_store import TraceStore, new_trace_id  # noqa: E402

SIGNAL = {"source": "coarse", "key": "presence", "value": "present", "revision": 1}


def refusal(event):
    return {"behavior_type": "perform", "trigger_source": "tick", "trigger_event": event, "priority": 0,
            "channels": ["full_body"], "reason": "busy"}


class MotionLaneTest(unittest.TestCase):
    """Writers on several threads share one lane: UserNow's tick, the Spatial loops and the HTTP handlers."""

    def test_a_refusal_written_while_an_input_flushes_repeats_is_kept_for_the_next_input(self):
        written, inside, go = [], threading.Event(), threading.Event()

        def emit(kind, trace_id, **fields):
            written.append((kind, fields["attrs"].get("trigger_event")))
            if kind == "behavior.refused_repeats":
                inside.set()
                go.wait(0.5)
            return new_trace_id()

        lane, errors = MotionLane(emit), []
        for _ in range(2):
            lane.write("behavior.refused", new_trace_id(), None, refusal("a"))

        def flush():
            try:
                lane.write("signal.changed", new_trace_id(), None, SIGNAL, input=True)
            except RuntimeError as error:
                errors.append(error)

        first = threading.Thread(target=flush)
        first.start()
        self.assertTrue(inside.wait(1))
        second = threading.Thread(target=lambda: lane.write("behavior.refused", new_trace_id(), None, refusal("b")))
        second.start()
        second.join(0.1)
        go.set()
        first.join(1)
        second.join(1)
        self.assertEqual(errors, [])
        self.assertEqual(written, [("behavior.refused", "a"), ("behavior.refused_repeats", "a"), ("signal.changed", None),
                                   ("behavior.refused", "b")])

    def test_after_the_store_is_cleared_no_summary_points_into_the_cleared_rows(self):
        with tempfile.TemporaryDirectory() as tmp:
            db = open_store(Path(tmp) / "agentd.db")
            try:
                store = TraceStore(db, 1)
                lane = MotionLane(lambda kind, trace_id, **fields: store.emit(kind, trace_id, **fields), cleared=lambda: store.cleared)
                for _ in range(3):
                    lane.write("behavior.refused", new_trace_id(), None, refusal("a"))
                store.clear()
                lane.write("signal.changed", new_trace_id(), None, SIGNAL, input=True)
                self.assertEqual([e["kind"] for e in store.export()], ["signal.changed"])
                self.assertIsNotNone(lane.newest)
            finally:
                db.close()


if __name__ == "__main__":
    unittest.main()
