"""observation.summary and the summaries Timeline keeps: stored, searched, and gone with their records."""
import json
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock

from support import open_timeline, typed
from observation import summary  # noqa: E402
from observation.blacklist import Blacklist, entry_deletes  # noqa: E402
from observation.timeline import KEEP_S, SEGMENT_S, made_from, typed_only  # noqa: E402
from infra.store import open_store  # noqa: E402
from models.usage import PURPOSES, UsageMeter  # noqa: E402

T0 = 1_800_000_000.0  # a segment start


def rec(ts, app="Code", kind="click", title="build.py", **fields):
    return {"ts": ts, "kind": kind, "app": app, "bundle_id": f"x.{app}", "pid": 7, "window_id": 3, "window_title": title,
            "url_host": None, "target": None, "keys": None, "text": None, "tree": {"mode": "full", "text": "0 build ok"}, **fields}


def answer(title):
    return {"title": title, "summary": "The build passed.", "threads": [{"name": "Build", "points": ["ran build.py"]}], "tasks": []}


class SummaryTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "timeline.sqlite"
        self.blacklist = Blacklist(Path(tmp.name) / "blacklist.json")
        self.timeline = open_timeline(self, self.path, self.blacklist, clock=lambda: T0 + 3 * SEGMENT_S)
        self.summaries = self.timeline.summaries
        self.asked = []

    def run_model(self, title, during=None):
        def run(instructions, evidence, current):
            self.asked.append(evidence)
            if during:
                during()
            return answer(title)
        return run

    def summarize(self, segment, title, app="Code", **fields):
        self.timeline.ingest([{**rec(segment + i, app), **fields} for i in range(summary.MIN_RECORDS)])
        return summary.summarize(self.timeline, segment, self.run_model(title))

    def test_a_single_character_is_found_inside_a_word_and_alone_rules_out_what_lacks_it(self):
        for n, title in enumerate(("买了猫粮和 food 盆", "只有 food 盆", "小狗看见猫")):
            self.summarize(T0 + n * SEGMENT_S, title)
        for query, found in (("猫 food", [0]), ("food", [1, 0]), ("猫粮 盆", [0]), ("猫", [2, 0]), ("狗 猫", [2]), ("鱼 food", []),
                             ("鱼", []), ("！", [])):
            with self.subTest(query=query):
                self.assertEqual([(row["segment"] - T0) // SEGMENT_S for row in self.summaries.search(query)], found)
        self.assertEqual([row["segment"] for row in self.summaries.search("猫 food", limit=1)], [T0])

    def test_summaries_go_with_a_hidden_window_after_its_records_expired(self):
        self.summarize(T0, "bankMarker", app="Bank", url_host="bank.com")
        self.summarize(T0 + SEGMENT_S, "code")
        self.timeline.expire(T0 + KEEP_S + 2 * SEGMENT_S)
        self.assertEqual(self.timeline.segments(), [])
        self.assertEqual(self.summaries.delete_hidden(lambda w: w["url_host"] == "github.com"), [])
        self.assertEqual(self.timeline.summaries.summarized(), {T0, T0 + SEGMENT_S})  # control
        self.summaries.delete_hidden(lambda w: w["url_host"] == "bank.com")
        self.assertEqual(self.summaries.search("bankMarker"), [])
        self.assertEqual(self.timeline.summaries.summarized(), set())  # the later one read it as the summary before

    def test_a_page_of_named_controls_leaves_room_for_what_it_says(self):
        controls = "\n".join(f"\t{i} button Tool {i} (collapsed)\n\t{i} static text, Value: Tool {i} (collapsed)" for i in range(1, 400))
        self.assertEqual(summary.tree_lines("0 window Chat\n\t1 text area, Value: 早\n\t2 text field 收件人\n\t3 text 晚"),
                         ["window Chat", "text area, Value: 早", "text field 收件人", "晚"])
        tree = f"0 window Chat (collapsed)\n{controls}\n\t400 group (collapsed)\n\t\t401 static text, Value: ship it on Friday (collapsed)"
        self.summarize(T0, "chat", tree={"mode": "full", "text": tree})
        record = self.asked[-1]["record"]
        self.assertEqual((record.count("ship it on Friday"), "Tool 7" in record, "collapsed" in record), (1, False, False))

    def test_a_long_run_of_clicks_leaves_room_for_what_followed(self):
        clicks = [rec(T0 + i, tree=None, target={"role": "AXButton", "title": f"Row {i} " + "x" * 110}) for i in range(80)]
        window = rec(T0 + 90, kind="window", title="release notes", tree=None)
        later = rec(T0 + 91, kind="shortcut", tree=None, keys="cmd+s")
        record = summary.digest([*clicks, window, later])
        self.assertIn("Row 0 ", record)
        self.assertIn('window "release notes"', record)
        self.assertIn("shortcut cmd+s", record)
        self.assertLessEqual(len(record), summary.CAP)

    def test_what_was_selected_in_two_windows_or_fields_is_told_of_both(self):
        def select(at, text, window=3, title="body"):
            return rec(T0 + at, kind="selection", tree=None, text=text, window_id=window, target={"role": "AXTextArea", "title": title})
        record = summary.digest([select(0, "one"), select(1, "one two"), select(2, "three", window=4), select(3, "four", window=4, title="to")])
        self.assertEqual([line.split('"')[1] for line in record.split("\n") if "selected" in line], ["one two", "three", "four"])

    def test_unplaced_text_goes_with_every_summary_that_read_it(self):
        for i, (field, value) in enumerate((("domains", "bank.example"), ("titles", "Payroll"))):
            with self.subTest(field=field):
                start = T0 + i * 16 * SEGMENT_S
                self.summaries.allowed = lambda requires: "window_text" not in requires
                self.timeline.ingest([typed_only(typed(start + n, "privateDraft")) for n in range(summary.MIN_RECORDS)])
                summary.summarize(self.timeline, start, self.run_model("privateDraft"))
                self.summaries.allowed = lambda requires: True
                self.summarize(start + SEGMENT_S, "privateDraft reviewed")
                self.assertIn("privateDraft", self.asked[-1]["previous"][0])
                self.summarize(start + 8 * SEGMENT_S, "unrelated", window_title=None)
                self.timeline.expire(start + KEEP_S + 9 * SEGMENT_S)
                self.summaries.delete_hidden(lambda window: entry_deletes(field, value, window))
                self.assertEqual(self.summaries.search("privateDraft", since=start), [])
                self.assertIsNotNone(self.summaries.get(start + 8 * SEGMENT_S))

    def test_unplaced_field_value_in_a_mixed_segment_goes_with_its_domain(self):
        field = typed(T0, None, doc=None, window_title=None, target={"role": "AXTextField", "value": "privateDraft"})
        self.timeline.ingest([field, rec(T0 + 1), rec(T0 + 2)])
        summary.summarize(self.timeline, T0, self.run_model("privateDraft"))
        self.assertIn("privateDraft", self.asked[-1]["record"])
        [made] = self.summaries.between(T0, T0 + 1)  # what a memory drawn from it keeps
        self.assertTrue(any(entry_deletes("domains", "bank.example", w) for w in made_from(made["windows"], made["requires"])))
        self.timeline.expire(T0 + KEEP_S + SEGMENT_S)
        self.assertEqual(self.summaries.delete_hidden(lambda w: entry_deletes("domains", "bank.example", w)), [T0])

    def test_continuity_stops_at_each_character_switch(self):
        with self.summaries.db as db:
            db.execute("INSERT INTO memory_settings VALUES ('character_came', ?)",
                       (json.dumps([[0, "aster"], [T0 + SEGMENT_S, "birch"], [T0 + 2 * SEGMENT_S, "aster"]]),))
        for i, title in enumerate(("old draft", "birch draft", "new draft", "review")):
            self.summarize(T0 + i * SEGMENT_S, title)
        self.assertEqual([len(e["previous"]) for e in self.asked], [0, 0, 0, 1])
        self.assertIn("new draft", self.asked[-1]["previous"][0])

    def test_a_switch_recorded_during_the_call_invalidates_continuity(self):
        self.summarize(T0, "old draft")
        start = T0 + SEGMENT_S
        self.timeline.ingest([rec(start + n) for n in range(summary.MIN_RECORDS)])

        def switch():
            with self.summaries.db as db:
                db.execute("INSERT INTO memory_settings VALUES ('character_came', ?)", (json.dumps([[0, "aster"], [start, "birch"]]),))
        summary.summarize(self.timeline, start, self.run_model("old draft copied", switch))
        self.assertIsNone(self.summaries.get(start))

    def test_a_switch_that_goes_off_while_the_model_answers_leaves_the_marks_of_what_it_was_given(self):
        def off():
            self.summaries.allowed = lambda requires: "window_text" not in requires
        self.timeline.ingest([rec(T0 + i) for i in range(summary.MIN_RECORDS)])
        summary.summarize(self.timeline, T0, self.run_model("screen", off))
        self.summaries.allowed = lambda requires: True
        typed = {**rec(T0, kind="text_input", title=None), "text": "hello", "tree": None}
        self.timeline.ingest([{**typed, "ts": T0 + SEGMENT_S + i} for i in range(summary.MIN_RECORDS)])
        summary.summarize(self.timeline, T0 + SEGMENT_S, self.run_model("after", off))  # it read the screen summary before it
        self.assertEqual([s["requires"] for s in self.summaries.between(T0, T0 + 2 * SEGMENT_S)],
                         [["window_text"], ["window_text", "typed_text"]])

    def test_what_was_typed_alone_keeps_its_window_for_a_later_exclusion_and_what_was_selected_is_told(self):
        self.summaries.allowed = lambda requires: "window_text" not in requires
        self.summarize(T0, "typed", kind="text_input", text="hello", url_host="bank.com")
        self.summarize(T0 - 7 * SEGMENT_S, "selected", kind="selection", text="chosen")
        self.assertIn("chosen", self.asked[-1]["record"])
        self.assertNotIn("bank.com", str(self.asked))
        self.timeline.expire(T0 + KEEP_S + 2 * SEGMENT_S)
        self.assertEqual(self.summaries.delete_hidden(lambda w: w["url_host"] == "bank.com"), [T0])

    def test_a_picture_title_needs_screen_text_even_without_a_text_record(self):
        picture = {"id": "obs-1", "at": T0, "metadata": {"app": "Preview", "title": "Payroll"}}
        self.summaries.allowed = lambda requires: "window_text" not in requires
        summary.summarize(self.timeline, T0, self.run_model("blank"), pictures=[picture])
        [sent] = self.asked[-1]["pictures"]
        self.assertEqual(sent["observation_id"], picture["id"])
        self.assertNotIn("Payroll", str(sent))
        [stored] = self.summaries.between(T0, T0 + 1)
        self.assertNotIn("Payroll", str(stored["windows"]))
        self.assertEqual(stored["requires"], ["background_screenshots"])
        self.assertEqual(self.summaries.delete_hidden(lambda w: entry_deletes("titles", "Payroll", w)), [T0])
        self.summaries.allowed = lambda requires: True
        summary.summarize(self.timeline, T0, self.run_model("document"), pictures=[picture])
        self.assertEqual(self.asked[-1]["pictures"][0]["title"], "Payroll")
        self.summaries.delete_permissions(["window_text"])
        self.assertIsNone(self.summaries.get(T0))

    def test_a_revoke_drops_the_summaries_made_from_what_it_covers(self):
        label, typed, plain = T0 - 21 * SEGMENT_S, T0 - 14 * SEGMENT_S, T0 - 7 * SEGMENT_S  # none reads another
        self.summarize(label, "label", tree=None, target={"role": "AXStaticText", "title": "Deploy"})
        self.summarize(typed, "typed", kind="text_input", text="hello", tree=None)
        self.summarize(plain, "plain", tree=None)
        self.summarize(T0, "screen")
        self.summarize(T0 + SEGMENT_S, "after", tree=None)  # reads the screen summary before it
        self.summarize(T0 - 28 * SEGMENT_S, "field", kind="click", tree=None, target={"role": "AXTextField", "title": "To", "value": "Ann"})
        self.assertEqual(self.summaries.between(T0 - 28 * SEGMENT_S, label)[0]["requires"], ["window_text", "typed_text"])
        self.summaries.delete_permissions(["typed_text"])
        self.assertEqual(self.timeline.summaries.summarized(), {label, plain, T0, T0 + SEGMENT_S})
        self.summaries.delete_permissions(["window_text"])
        self.assertEqual(self.timeline.summaries.summarized(), set())  # plain holds what the user did on the screen


class Server:
    """What Summarizer reads of AgentdServer; run is the semantic run, answering for each segment."""

    def __init__(self, timeline, config, now, store):
        self.timeline, self.summaries, self.privacy_config, self.now = timeline, timeline.summaries, config, now
        self.closing = self.paused = False
        self.consent = SimpleNamespace(epoch=0)
        self.usage = UsageMeter(store, clock=self.clock)
        self.character_agent = SimpleNamespace(semantic=SimpleNamespace(run=self.run, usage=None, chars=lambda most: most,
                                                                         away=lambda purpose, item: self.waits.get(item),
                                                                         failed=lambda purpose, item: False), observations=SimpleNamespace(
            epoch=0, tasks_before=lambda segment: None, pictures=lambda start, end: [], pictured=lambda since: set()))
        self.asked, self.sent, self.during = [], [], None
        self.waits = {}  # segment: the code its call waits out

    def clock(self):
        return self.now

    def observation_paused(self):
        return self.paused

    def screen_paused(self):
        return self.paused

    def run(self, purpose, instructions, evidence, *, schema, validate_output, item, valid=lambda: True):
        self.asked.append(purpose)
        if cap := self.usage.refusal(purpose):
            raise ValueError(cap)
        self.usage.record("m", purpose, SimpleNamespace())  # as semantic.run counts it
        if self.during:
            self.during()
        if not valid():
            raise ValueError("semantic_cancelled")
        self.sent.append(evidence)  # what reaches the model: semantic.run checks valid() before it sends
        value = answer(f"call {len(self.asked)} build")
        validate_output(value)
        return {"value": value}


class SummarizerTest(unittest.TestCase):
    def setUp(self):
        patch = mock.patch.object(summary, "CHECK_EVERY", 0)
        patch.start()
        self.addCleanup(patch.stop)
        tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.addCleanup(tmp.cleanup)
        self.config = Path(tmp.name) / "config.json"
        self.share_screen_text(True)
        now = T0 + 15 * SEGMENT_S + summary.SETTLE_S  # segment 14 ended SETTLE_S ago; segment 15 is open
        self.blacklist = Blacklist(Path(tmp.name) / "b.json")
        self.timeline = open_timeline(self, Path(tmp.name) / "timeline.sqlite", self.blacklist, clock=lambda: now)
        store = open_store(Path(tmp.name) / "agentd.sqlite")
        self.addCleanup(store.close)
        self.server = Server(self.timeline, self.config, now, store)
        self.summarizer = summary.Summarizer(self.server)

    def segments(self, *starts, records=summary.MIN_RECORDS):
        self.timeline.ingest([rec(start + i) for start in starts for i in range(records)])

    def drain(self):
        while True:
            self.summarizer.tick()
            if self.summarizer.thread is None or not self.summarizer.thread.is_alive():
                return
            self.summarizer.thread.join()

    def drained(self):
        for _ in range(40):  # each tick starts at most one call
            self.drain()
        return len(self.server.asked)

    def test_each_closed_segment_is_summarized_once_and_the_usage_meter_caps_the_day(self):
        cap = 12
        self.enterContext(mock.patch.dict(PURPOSES, observation_summary=PURPOSES["observation_summary"]._replace(day=cap)))
        self.segments(*(T0 + i * SEGMENT_S for i in range(16)))
        self.segments(T0 - SEGMENT_S, records=summary.MIN_RECORDS - 1)
        self.assertEqual(self.drained(), cap)
        self.assertEqual(sorted(self.timeline.summaries.summarized()), [T0 + i * SEGMENT_S for i in range(cap)])
        self.assertEqual(self.summarizer.failures, {})  # a capped segment waits; it has not failed
        self.assertTrue(self.summarizer.awaits(T0 + cap * SEGMENT_S, T0 + 16 * SEGMENT_S))  # so the day it belongs to waits
        self.server.now += SEGMENT_S
        self.server.usage.clock = lambda: self.server.now + 86400
        self.assertEqual(self.drained(), 16)
        self.assertEqual(self.drained(), 16)
        self.assertEqual(set(self.server.asked), {"observation_summary"})
        self.assertNotIn(T0 - SEGMENT_S, self.timeline.summaries.summarized())  # too few records

    def share_screen_text(self, on):
        self.config.write_text(json.dumps({"observe_activity": True, "share_screen_text": on}), encoding="utf-8")

    def test_nothing_is_asked_while_observation_is_paused_or_the_timeline_is_off(self):
        self.segments(T0, T0 + 15 * SEGMENT_S)
        self.server.paused = True
        self.assertEqual(self.drained(), 0)
        self.server.paused = False
        self.share_screen_text(False)
        self.assertEqual(self.drained(), 0)
        self.share_screen_text(True)
        self.assertEqual(self.drained(), 1)  # control; segment 15 is still open
        self.assertEqual(self.timeline.summaries.summarized(), {T0})

    def test_an_invalid_answer_counts_and_the_segment_is_left_after_failures(self):
        self.segments(T0)

        def invalid():
            raise ValueError("invalid_observation_summary")
        self.server.during = invalid
        self.assertEqual(self.drained(), summary.FAILURES)
        self.assertEqual(self.summarizer.failures, {T0: summary.FAILURES})
        self.assertEqual(self.timeline.summaries.summarized(), set())

    def test_a_segment_waits_for_an_engine_that_is_away(self):
        self.segments(T0)

        def away():
            raise ValueError("quota_exhausted")
        self.server.during = away
        for _ in range(summary.FAILURES + 1):
            self.summarizer.tick()
            self.summarizer.thread.join()
        self.server.during = None
        self.drained()
        self.assertEqual(self.timeline.summaries.summarized(), {T0})

    def test_a_segment_that_waits_alone_holds_no_later_one(self):
        self.segments(T0, T0 + SEGMENT_S)
        self.server.waits = {T0: "timeout"}
        self.assertEqual(self.drained(), 1)
        self.assertEqual(self.timeline.summaries.summarized(), {T0 + SEGMENT_S})

    def test_a_late_edit_during_the_call_or_after_completion_is_summarized(self):
        self.segments(T0)

        def late():
            self.server.during = None
            self.timeline.ingest([typed(T0 + 590, "final edit")])
        self.server.during = late
        self.drained()
        with self.subTest("during"):
            self.assertIn("final edit", self.server.sent[-1]["record"])
        self.timeline.ingest([typed(T0 + 595, "later edit")])
        self.drained()
        with self.subTest("after"):
            self.assertIn("later edit", self.server.sent[-1]["record"])
        self.timeline.ingest([typed(T0 + 596, None, kind="focus"), rec(T0 + 2 * SEGMENT_S)])
        self.assertEqual(self.drained(), 3)

    def test_a_late_record_does_not_replace_a_summary_of_a_window_hidden_since(self):
        self.timeline.ingest([rec(T0 + i, app) for i, app in enumerate(("Code", "Bank") * summary.MIN_RECORDS)])
        self.assertEqual(self.drained(), 1)
        self.blacklist.add("app_names", "Bank")
        self.timeline.ingest([typed(T0 + 595, "later edit")])
        self.assertEqual(self.drained(), 1)
        self.blacklist.remove("app_names", "Bank")
        self.assertEqual(self.drained(), 2)

    def test_a_summary_made_from_records_revoked_during_the_call_is_not_stored(self):
        self.segments(T0)

        def revoke():
            self.timeline.clear_screen()
            self.server.during = None
        self.server.during = revoke
        self.summarizer.tick()
        self.summarizer.thread.join()
        self.assertEqual(self.timeline.summaries.summarized(), set())
        self.assertEqual(self.drained(), 1)  # the revoke left nothing to write from

    def test_records_deleted_while_the_summary_waits_are_not_sent(self):
        self.segments(T0)
        self.server.during = lambda: self.timeline.clear(since=T0)
        self.summarizer.tick()
        self.summarizer.thread.join()
        self.assertEqual((self.server.sent, self.timeline.summaries.summarized(), self.summarizer.failures), ([], set(), {}))
