"""The session's write record across regenerated replies: no write with an unknown or confirmed result goes out twice."""
import json
from pathlib import Path
import sys
import threading
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from live.desktop import Action
from live.record import ExecutionRecord, IllegalTransition, Step

WINDOW = (412, 7)
SECRET = "Quarterly salary 98321"


def fill(text=SECRET, occurrence=1, window=WINDOW):
    action = Action({"action": "set_value", "element_id": "field-3", "text": text},
                    {"x": 10, "y": 20, "width": 200, "height": 24}, "Payroll note")
    return Step.of(action, window, role="AXTextField", occurrence=occurrence, authorization={"grant": "consent-77"})


def press(title="Next", occurrence=1, element="button-9"):
    return Step.of(Action({"action": "press", "element_id": element}, {"x": 1, "y": 2, "width": 3, "height": 4}, title),
                   WINDOW, role="AXButton", occurrence=occurrence)


def at(record, state):
    """A key whose step has reached the given state by legal moves."""
    key = record.plan("task", press(title=f"to {state}"))
    path = {"planned": [], "dispatching": ["begin"], "accepted": ["begin", "accept"],
            "verified": ["begin", "verify"], "unknown": ["begin", "lose"], "refused": ["fail"],
            "cancelled": ["cancel"]}[state]
    for move in path:
        {"begin": lambda: record.begin(key), "accept": lambda: record.accept(key, {"action_id": "a"}),
         "verify": lambda: record.verify(key, {"readback": True}), "lose": lambda: record.lose(key),
         "fail": lambda: record.fail_before_dispatch(key, "pointer_moved"), "cancel": lambda: record.cancel(key)}[move]()
    return key


def state(record, key):
    return next(e.state for task in record.tasks() for e in record.steps(task) if e.key == key)


class Transitions(unittest.TestCase):
    LEGAL = [
        ("planned", lambda r, k: r.begin(k), "dispatching"),
        ("planned", lambda r, k: r.fail_before_dispatch(k, "focus"), "refused"),
        ("planned", lambda r, k: r.cancel(k), "cancelled"),
        ("dispatching", lambda r, k: r.accept(k, {}), "accepted"),
        ("dispatching", lambda r, k: r.verify(k, {}), "verified"),
        ("dispatching", lambda r, k: r.fail_before_dispatch(k, "pointer_moved"), "refused"),
        ("dispatching", lambda r, k: r.lose(k), "unknown"),
        ("accepted", lambda r, k: r.verify(k, {}), "verified"),
        ("accepted", lambda r, k: r.lose(k), "unknown"),
        ("accepted", lambda r, k: r.settle_late(k, {}), "verified"),
        ("unknown", lambda r, k: r.settle_late(k, {}), "verified"),
        ("unknown", lambda r, k: r.resolve_unknown(k, True), "verified"),
        ("unknown", lambda r, k: r.resolve_unknown(k, False), "refused"),
    ]
    ILLEGAL = [
        ("planned", lambda r, k: r.accept(k, {})),
        ("dispatching", lambda r, k: r.cancel(k)),
        ("accepted", lambda r, k: r.fail_before_dispatch(k, "pointer_moved")),
        ("verified", lambda r, k: r.lose(k)),
        ("unknown", lambda r, k: r.fail_before_dispatch(k, "pointer_moved")),
        ("unknown", lambda r, k: r.cancel(k)),
        ("refused", lambda r, k: r.begin(k)),
        ("cancelled", lambda r, k: r.begin(k)),
    ]

    def test_every_legal_move(self):
        for start, move, end in self.LEGAL:
            with self.subTest(start=start, end=end):
                record = ExecutionRecord()
                key = at(record, start)
                move(record, key)
                self.assertEqual(state(record, key), end)

    def test_an_illegal_move_raises_and_changes_nothing(self):
        for start, move in self.ILLEGAL:
            with self.subTest(start=start):
                record = ExecutionRecord()
                key = at(record, start)
                with self.assertRaises(IllegalTransition):
                    move(record, key)
                self.assertEqual(state(record, key), start)

    def test_an_unrecorded_key_raises(self):
        with self.assertRaises(IllegalTransition):
            ExecutionRecord().begin(5)


class RegeneratedReplies(unittest.TestCase):
    def test_the_same_write_from_another_reply_is_refused_while_its_result_is_open_or_known(self):
        for first in ("dispatching", "accepted", "unknown", "verified"):
            with self.subTest(first=first):
                record = ExecutionRecord()
                key = record.plan("task", fill())
                record.begin(key)
                if first == "accepted":
                    record.accept(key, {"action_id": "a1"})
                elif first == "unknown":
                    record.lose(key)
                elif first == "verified":
                    record.verify(key, {"readback": True})
                # A new reply resolves the same field again, with a fresh element snapshot.
                again = record.plan("task", fill())
                self.assertEqual(record.begin(again), first)
                self.assertEqual(state(record, again), "refused")
                self.assertEqual(state(record, key), first)

    def test_the_same_write_may_go_again_after_a_definite_refusal_or_cancel(self):
        for first in ("refused", "cancelled"):
            with self.subTest(first=first):
                record = ExecutionRecord()
                key = record.plan("task", fill())
                record.fail_before_dispatch(key, "pointer_moved") if first == "refused" else record.cancel(key)
                again = record.plan("task", fill())
                self.assertIsNone(record.begin(again))
                self.assertEqual(state(record, again), "dispatching")

    def test_a_pixel_click_is_the_same_write_at_the_same_point_whatever_the_model_called_it(self):
        def click(title, x=40.2, y=60.0):
            return Step.of(Action({"action": "click", "x": x, "y": y}, None, title), WINDOW)
        self.assertEqual(click("circle").identity, click("dot", 39.8, 60.4).identity)
        self.assertNotEqual(click("circle").identity, click("circle", 80, 60).identity)
        self.assertEqual(press().element, "next")
        self.assertEqual(press().identity, press(element="button-10").identity)

    def test_a_drag_from_the_same_start_to_another_place_is_another_write(self):
        def drag(to_x):
            return Step.of(Action({"action": "drag", "x": 10, "y": 20, "to_x": to_x, "to_y": 300}, None, ""), WINDOW)
        self.assertNotEqual(drag(100).identity, drag(400).identity)
        self.assertEqual(drag(100).identity, drag(100.3).identity)

    def test_a_deliberate_repeat_is_a_different_step(self):
        record = ExecutionRecord()
        first = record.plan("task", press(occurrence=1))
        record.begin(first)
        record.verify(first, {"advanced": True})
        self.assertIsNone(record.begin(record.plan("task", press(occurrence=2))))
        self.assertEqual(record.begin(record.plan("task", press(occurrence=1))), "verified")

    def test_another_text_or_another_window_is_another_write(self):
        record = ExecutionRecord()
        record.begin(record.plan("task", fill()))
        self.assertIsNone(record.begin(record.plan("task", fill(window=(412, 8)))))
        other = record.plan("other task", fill(text="something else"))
        self.assertIsNone(record.begin(other))


class UnknownWrites(unittest.TestCase):
    def test_unknown_blocks_the_same_control_and_later_writes_of_its_task_only(self):
        record = ExecutionRecord()
        lost = record.plan("task", fill())
        later_planned = record.plan("other task", press(title="Cancel", element="button-2"))
        record.begin(lost)
        record.lose(lost)
        self.assertTrue(record.blocked("task", press(title="Submit", element="button-5")))
        self.assertTrue(record.blocked("other task", fill(text="another value")))
        self.assertFalse(record.blocked("other task", press(title="Save", element="button-6")))
        self.assertIsNone(record.begin(later_planned))
        dependent = record.plan("task", press(title="Submit", element="button-5"))
        self.assertEqual(record.begin(dependent), "blocked")
        self.assertEqual(state(record, dependent), "refused")

    def test_a_step_planned_before_the_unknown_one_is_not_its_dependent(self):
        record = ExecutionRecord()
        earlier = record.plan("task", press(title="Open", element="button-1"))
        lost = record.plan("task", fill())
        record.begin(lost)
        record.lose(lost)
        self.assertIsNone(record.begin(earlier))

    def test_resolving_the_unknown_write_unblocks_its_dependents(self):
        record = ExecutionRecord()
        lost = record.plan("task", fill())
        record.begin(lost)
        record.lose(lost)
        record.resolve_unknown(lost, True, {"readback": "field shows value"})
        self.assertFalse(record.blocked("task", press(title="Submit", element="button-5")))
        self.assertEqual(record.begin(record.plan("task", fill())), "verified")

    def test_a_late_receipt_can_only_confirm_its_own_open_step(self):
        record = ExecutionRecord()
        lost = record.plan("task", fill())
        record.begin(lost)
        record.lose(lost)
        planned = record.plan("task", press())
        refused = record.plan("task", press(title="Back", element="button-3"))
        record.fail_before_dispatch(refused, "focus")
        self.assertFalse(record.settle_late(999, {"action_id": "late"}))
        self.assertFalse(record.settle_late(planned, {"action_id": "late"}))
        self.assertFalse(record.settle_late(refused, {"action_id": "late"}))
        self.assertEqual([state(record, k) for k in (planned, refused)], ["planned", "refused"])
        self.assertEqual(len(record.steps("task")), 3)
        self.assertTrue(record.settle_late(lost, {"action_id": "late"}))
        self.assertEqual(state(record, lost), "verified")
        self.assertEqual(record.steps("task")[0].evidence, ({"action_id": "late"},))


class ModelView(unittest.TestCase):
    def test_the_view_holds_kinds_and_states_and_none_of_the_private_fields(self):
        record = ExecutionRecord()
        key = record.plan("task", fill())
        record.begin(key)
        record.accept(key, {"action_id": "native-55", "value": SECRET})
        record.begin(record.plan("task", press()))
        view = record.view("task", None)
        self.assertEqual(view, [{"kind": "set_value", "state": "accepted"}, {"kind": "press", "state": "dispatching"}])
        text = json.dumps(view)
        for private in (SECRET, "Payroll", "consent-77", "native-55", "field-3", "button-9", "Next", "412", "AXTextField"):
            self.assertNotIn(private, text)
        self.assertEqual(record.view("task", {"press"}), [{"kind": "press", "state": "dispatching"}])
        # The private data stays with agentd.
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
                record.verify(key, {})
                self.assertEqual(record.occurrence("t", step), again)
                self.assertEqual(record.occurrence("other", step), 1)


if __name__ == "__main__":
    unittest.main()
