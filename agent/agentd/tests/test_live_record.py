"""The session's write record across regenerated replies: no write with an unknown or confirmed result goes out twice."""
from pathlib import Path
import sys
import threading
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from live.desktop import Action
from live.record import ExecutionRecord, Step

WINDOW = (412, 7)
SECRET = "Quarterly salary 98321"


def fill(text=SECRET, occurrence=1, window=WINDOW):
    action = Action({"action": "set_value", "element_id": "field-3", "text": text},
                    {"x": 10, "y": 20, "width": 200, "height": 24}, "Payroll note")
    return Step.of(action, window, role="AXTextField", occurrence=occurrence, authorization={"grant": "consent-77"})


def press(title="Next", occurrence=1, element="button-9"):
    return Step.of(Action({"action": "press", "element_id": element}, {"x": 1, "y": 2, "width": 3, "height": 4}, title),
                   WINDOW, role="AXButton", occurrence=occurrence)


def state(record, key):
    return next(e.state for e in record.entries() if e.key == key)


class RegeneratedReplies(unittest.TestCase):
    def test_the_same_write_from_another_reply_is_refused_while_its_result_is_open_or_known(self):
        for first in ("dispatching", "accepted", "unknown", "verified"):
            with self.subTest(first=first):
                record = ExecutionRecord()
                key = record.plan("task", fill())
                record.begin(key)
                if first == "accepted":
                    record.settle(key, "accept", evidence={"action_id": "a1"})
                elif first == "unknown":
                    record.settle(key, "lose")
                elif first == "verified":
                    record.settle(key, "verify", evidence={"readback": True})
                # A new reply resolves the same field again, with a fresh element snapshot.
                again = record.plan("task", fill())
                self.assertEqual(record.begin(again), first)
                self.assertEqual(state(record, again), "refused")
                self.assertEqual(state(record, key), first)


class UnknownWrites(unittest.TestCase):
    def test_unknown_blocks_the_same_control_and_later_writes_of_its_task_only(self):
        record = ExecutionRecord()
        lost = record.plan("task", fill())
        later_planned = record.plan("other task", press(title="Cancel", element="button-2"))
        record.begin(lost)
        record.settle(lost, "lose")
        self.assertEqual(record.begin(record.plan("other task", fill(text="another value"))), "blocked")
        self.assertIsNone(record.begin(record.plan("other task", press(title="Save", element="button-6"))))
        self.assertIsNone(record.begin(later_planned))
        dependent = record.plan("task", press(title="Submit", element="button-5"))
        self.assertEqual(record.begin(dependent), "blocked")
        self.assertEqual(state(record, dependent), "refused")

    def test_resolving_the_unknown_write_unblocks_its_dependents(self):
        record = ExecutionRecord()
        lost = record.plan("task", fill())
        record.begin(lost)
        record.settle(lost, "lose")
        record.settle(lost, "resolve_done", evidence={"readback": "field shows value"})
        self.assertIsNone(record.begin(record.plan("task", press(title="Submit", element="button-5"))))
        self.assertEqual(record.begin(record.plan("task", fill())), "verified")

    def test_a_new_request_takes_every_unknown_write_as_not_done(self):
        record = ExecutionRecord()
        lost = record.plan("task", fill())
        record.begin(lost)
        record.settle(lost, "lose")
        record.resolve_unknowns({"by": "user_request"})
        self.assertEqual(state(record, lost), "refused")
        self.assertIsNone(record.begin(record.plan("task", press(title="Submit", element="button-5"))))

    def test_a_late_receipt_can_only_confirm_its_own_open_step(self):
        record = ExecutionRecord()
        lost = record.plan("task", fill())
        record.begin(lost)
        record.settle(lost, "lose")
        planned = record.plan("task", press())
        refused = record.plan("task", press(title="Back", element="button-3"))
        record.settle(refused, "fail_before_dispatch", "focus")
        self.assertFalse(record.settle_late(999, {"action_id": "late"}))
        self.assertFalse(record.settle_late(planned, {"action_id": "late"}))
        self.assertFalse(record.settle_late(refused, {"action_id": "late"}))
        self.assertEqual([state(record, k) for k in (planned, refused)], ["planned", "refused"])
        self.assertEqual(len(record.steps("task")), 3)
        self.assertTrue(record.settle_late(lost, {"action_id": "late"}))
        self.assertEqual(state(record, lost), "verified")
        self.assertEqual(record.steps("task")[0].evidence, ({"action_id": "late"},))


class PrivateFields(unittest.TestCase):
    def test_the_step_keeps_its_authorization_and_target_with_agentd(self):
        record = ExecutionRecord()
        key = record.plan("task", fill())
        record.begin(key)
        record.settle(key, "accept", evidence={"action_id": "native-55", "value": SECRET})
        kept = record.steps("task")[0]
        self.assertEqual(kept.step.authorization, {"grant": "consent-77"})
        self.assertEqual(kept.step.target["title"], "Payroll note")


class Threads(unittest.TestCase):
    def test_concurrent_begins_of_one_write_admit_exactly_one(self):
        for _ in range(50):
            record = ExecutionRecord()
            keys = [record.plan("task", fill()) for _ in range(8)]
            barrier = threading.Barrier(len(keys))
            results = {}

            def run(key):
                barrier.wait()
                results[key] = record.begin(key)

            threads = [threading.Thread(target=run, args=(key,)) for key in keys]
            for t in threads:
                t.start()
            for t in threads:
                t.join()
            self.assertEqual(sum(r is None for r in results.values()), 1)
            self.assertEqual(sorted(e.state for e in record.steps("task")), ["dispatching"] + ["refused"] * 7)


class Occurrence(unittest.TestCase):
    def test_only_a_verified_press_may_come_again_as_the_next_occurrence(self):
        for kind, again in (("press", 2), ("click", 2), ("insert_text", 1), ("key", 1), ("set_value", 1), ("drag", 1)):
            with self.subTest(kind=kind):
                record = ExecutionRecord()
                step = Step(kind, (88, 123), "下一步", payload="文字")
                self.assertEqual(record.occurrence("t", step), 1)
                key = record.plan("t", step)
                record.begin(key)
                self.assertEqual(record.occurrence("t", step), 1)  # still out: the same step, so begin refuses it
                record.settle(key, "verify", evidence={})
                self.assertEqual(record.occurrence("t", step), again)
                self.assertEqual(record.occurrence("other", step), 1)


if __name__ == "__main__":
    unittest.main()
