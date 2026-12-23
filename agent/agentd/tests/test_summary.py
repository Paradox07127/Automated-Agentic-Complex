"""observation.summary and the summaries Timeline keeps: stored, searched, and gone with their records."""
import json
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock

from support import deny_blacklist
from observation import summary  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402
from observation.timeline import KEEP_S, SEGMENT_S, Timeline  # noqa: E402
from infra.store import open_store  # noqa: E402
from models.usage import OWN_HOUR_CAPS, UsageMeter  # noqa: E402

T0 = 1_800_000_000.0  # a segment start


def rec(ts, app="Code", kind="click", title="build.py"):
    return {"ts": ts, "kind": kind, "app": app, "bundle_id": f"x.{app}", "pid": 7, "window_id": 3, "window_title": title,
            "url_host": None, "target": None, "keys": None, "text": None, "tree": {"mode": "full", "text": "0 build ok"}}


def answer(title):
    return {"title": title, "summary": "The build passed.", "threads": [{"name": "Build", "points": ["ran build.py"]}],
            "not_seen": []}


class SummaryTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "timeline.sqlite"
        self.blacklist = Blacklist(deny_blacklist(Path(tmp.name) / "blacklist.json"))
        self.timeline = Timeline(self.path, self.blacklist, clock=lambda: T0 + 3 * SEGMENT_S)
        self.addCleanup(self.timeline.close)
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

    def test_summaries_go_with_a_hidden_window_after_its_records_expired(self):
        self.summarize(T0, "bankMarker", app="Bank", url_host="bank.com")
        self.summarize(T0 + SEGMENT_S, "code")
        self.timeline.expire(T0 + KEEP_S + 2 * SEGMENT_S)
        self.assertEqual(self.timeline.segments(), [])
        self.assertEqual(self.timeline.delete_hidden(lambda w: w["url_host"] == "github.com"), 0)
        self.assertEqual(self.timeline.summarized(), {T0, T0 + SEGMENT_S})  # control
        self.timeline.delete_hidden(lambda w: w["url_host"] == "bank.com")
        self.assertEqual(self.timeline.search_summaries("bankMarker"), [])
        self.assertEqual(self.timeline.summarized(), set())  # the later one read it as the summary before

    def test_a_revoke_drops_the_summaries_made_from_what_it_covers(self):
        label, typed, plain = T0 - 21 * SEGMENT_S, T0 - 14 * SEGMENT_S, T0 - 7 * SEGMENT_S  # none reads another
        self.summarize(label, "label", tree=None, target={"role": "AXStaticText", "title": "Deploy"})
        self.summarize(typed, "typed", kind="text_input", text="hello", tree=None)
        self.summarize(plain, "plain", tree=None)
        self.summarize(T0, "screen")
        self.summarize(T0 + SEGMENT_S, "after", tree=None)  # reads the screen summary before it
        self.timeline.clear_typed_text()
        self.assertEqual(self.timeline.summarized(), {label, plain, T0, T0 + SEGMENT_S})
        self.timeline.clear_trees()
        self.assertEqual(self.timeline.summarized(), {plain})

    def test_a_summary_made_after_clear_trees_survives_the_next_one(self):
        self.timeline.ingest([{**rec(T0 + i), "tree": None, "target": {"role": "AXStaticText", "title": "Deploy"}}
                              for i in range(summary.MIN_RECORDS)])
        self.timeline.clear_trees()
        summary.summarize(self.timeline, T0, self.run_model("label"))
        self.timeline.clear_trees()
        self.assertEqual(self.timeline.summarized(), {T0})

    def test_the_stored_apps_are_the_records_apps_not_the_models(self):
        self.timeline.ingest([rec(T0, "Safari"), rec(T0 + 1, "Code"), rec(T0 + 2, "Safari")])
        body = summary.summarize(self.timeline, T0, lambda instructions, evidence, current: {**answer("t"), "apps": ["Bogus"]})
        self.assertIn("Apps: Safari, Code", body.split("\n"))
        self.assertNotIn("Bogus", body)

    def test_a_summary_written_while_a_window_it_read_is_hidden_is_not_stored(self):
        self.summarize(T0, "bankMarker", app="Bank")
        self.timeline.ingest([rec(T0 + SEGMENT_S + i) for i in range(summary.MIN_RECORDS)])
        # POST /blacklist without delete_existing: the records and summaries it hides stay, hidden.
        hide = self.run_model("after", during=lambda: self.blacklist.add("app_names", "Bank"))
        self.assertIs(summary.summarize(self.timeline, T0 + SEGMENT_S, hide), False)
        self.assertIn("bankMarker", self.asked[-1]["previous"][0])
        self.assertEqual(self.timeline.summaries(), [])
        self.assertEqual(self.timeline.summarized(), {T0})  # hidden, not deleted
        self.assertTrue(summary.summarize(self.timeline, T0 + SEGMENT_S, self.run_model("again")))  # control
        self.assertEqual(self.asked[-1]["previous"], [])

    def test_an_answer_that_comes_after_the_timeline_was_turned_off_is_not_stored(self):
        self.timeline.ingest([rec(T0 + i) for i in range(summary.MIN_RECORDS)])
        recording = [True]
        turn_off = self.run_model("late", during=lambda: recording.__setitem__(0, False))
        self.assertIs(summary.summarize(self.timeline, T0, turn_off, lambda: recording[0]), False)
        self.assertEqual(self.timeline.summarized(), set())


class Server:
    """What Summarizer reads of AgentdServer; run is the semantic run, answering for each segment."""

    def __init__(self, timeline, config, now, store):
        self.timeline, self.privacy_config, self.now = timeline, config, now
        self.resetting = self.closing = self.paused = False
        self.visible = True
        self.usage = UsageMeter(store, clock=self.clock)
        self.character_agent = SimpleNamespace(semantic=SimpleNamespace(run=self.run, usage=None))
        self.asked, self.sent, self.during = [], [], None

    def clock(self):
        return self.now

    def observation_paused(self):
        return self.paused

    def screen_paused(self):
        return not self.visible or self.paused

    def run(self, purpose, instructions, evidence, *, validate_output, valid=lambda: True):
        self.asked.append(purpose)
        self.usage.attempt(purpose, "admitted")  # as semantic.run counts it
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
        self.config.write_text(json.dumps({"observe_activity": True, "share_actions": True}), encoding="utf-8")
        now = T0 + 15 * SEGMENT_S + summary.SETTLE_S  # segment 14 ended SETTLE_S ago; segment 15 is open
        self.blacklist = Blacklist(deny_blacklist(Path(tmp.name) / "b.json"))
        self.timeline = Timeline(Path(tmp.name) / "timeline.sqlite", self.blacklist, clock=lambda: now)
        self.addCleanup(self.timeline.close)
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

    def test_each_closed_segment_is_summarized_once_and_the_usage_meter_caps_the_hour(self):
        hour = OWN_HOUR_CAPS["observation_summary"]
        self.segments(*(T0 + i * SEGMENT_S for i in range(16)))
        self.segments(T0 - SEGMENT_S, records=summary.MIN_RECORDS - 1)
        self.assertEqual(self.drained(), hour)
        self.assertEqual(sorted(self.timeline.summarized()), [T0 + i * SEGMENT_S for i in range(hour)])
        self.assertEqual(self.summarizer.failures, {})  # a capped segment waits; it has not failed
        self.server.now += 3600  # segment 15 has closed meanwhile
        self.assertEqual(self.drained(), 16)
        self.assertEqual(self.drained(), 16)
        self.assertEqual(set(self.server.asked), {"observation_summary"})
        self.assertNotIn(T0 - SEGMENT_S, self.timeline.summarized())  # too few records

    def test_nothing_is_asked_while_observation_is_paused(self):
        self.segments(T0, T0 + 15 * SEGMENT_S)
        self.server.paused = True
        self.assertEqual(self.drained(), 0)
        self.server.paused = False
        self.assertEqual(self.drained(), 1)  # control; segment 15 is still open
        self.assertEqual(self.timeline.summarized(), {T0})

    def test_nothing_is_asked_while_she_is_hidden_and_the_due_segment_waits(self):
        self.segments(T0)
        self.server.visible = False
        self.assertEqual(self.drained(), 0)
        self.server.visible = True
        self.assertEqual(self.drained(), 1)
        self.assertEqual(self.timeline.summarized(), {T0})

    def test_a_summary_under_way_when_she_is_hidden_is_dropped_and_waits_for_her(self):
        self.segments(T0)

        def hide():
            self.server.visible = False
        self.server.during = hide
        self.assertEqual(self.drained(), 1)
        self.assertEqual(self.timeline.summarized(), set())
        self.server.during, self.server.visible = None, True
        self.assertEqual(self.drained(), 2)  # a cancel by hiding is not one of the segment's failures
        self.assertEqual(self.timeline.summarized(), {T0})

    def test_a_busy_model_a_cap_or_a_cancel_is_not_a_failure_of_the_segment(self):
        self.segments(T0)
        codes = ["semantic_busy", "semantic_busy", "usage_cap", "semantic_cancelled"]

        def deferred():
            raise ValueError(codes.pop(0))
        self.server.during = lambda: deferred() if codes else None
        self.assertEqual(self.drained(), 5)
        self.assertEqual(self.summarizer.failures, {})
        self.assertEqual(self.timeline.summarized(), {T0})

    def test_failures_of_segments_the_timeline_no_longer_keeps_are_forgotten(self):
        self.segments(T0)
        self.summarizer.failures = {T0 - (i + 1) * SEGMENT_S: summary.FAILURES for i in range(144)}
        self.summarizer.failures[T0] = summary.FAILURES
        self.assertEqual(self.drained(), 0)
        self.assertEqual(self.summarizer.failures, {T0: summary.FAILURES})  # control: a kept segment stays left alone

    def test_an_invalid_answer_counts_and_the_segment_is_left_after_failures(self):
        self.segments(T0)

        def invalid():
            raise ValueError("invalid_observation_summary")
        self.server.during = invalid
        self.assertEqual(self.drained(), summary.FAILURES)
        self.assertEqual(self.summarizer.failures, {T0: summary.FAILURES})
        self.assertEqual(self.timeline.summarized(), set())

    def test_a_summary_made_from_records_revoked_during_the_call_is_not_stored(self):
        self.segments(T0)

        def revoke():
            self.timeline.clear_trees()
            self.server.during = None
        self.server.during = revoke
        self.summarizer.tick()
        self.summarizer.thread.join()
        self.assertEqual(self.timeline.summarized(), set())
        self.assertEqual(self.drained(), 2)  # the next turn makes it again from what the revoke left
        self.assertEqual(self.timeline.summarized(), {T0})

    def waiting_call_sends(self, change):
        """What reaches the model when change runs while the segment's call waits for its turn."""
        self.segments(T0)
        self.server.during = change
        self.summarizer.tick()
        self.summarizer.thread.join()
        self.assertEqual(self.timeline.summarized(), set())
        self.assertEqual(self.summarizer.failures, {})
        return self.server.sent

    def test_records_deleted_while_the_summary_waits_are_not_sent(self):
        self.assertEqual(self.waiting_call_sends(lambda: self.timeline.clear(since=T0)), [])

    def test_records_hidden_while_the_summary_waits_are_not_sent(self):
        self.assertEqual(self.waiting_call_sends(lambda: self.blacklist.add("app_names", "Code")), [])
        self.server.during = None
        self.blacklist.remove("app_names", "Code")
        self.assertEqual(self.drained(), 2)  # control: shown again, they are summarized
        self.assertEqual(len(self.server.sent), 1)

    def test_records_of_a_timeline_turned_off_while_the_summary_waits_are_not_sent(self):
        off = json.dumps({"observe_activity": True, "share_actions": False})
        self.assertEqual(self.waiting_call_sends(lambda: self.config.write_text(off, encoding="utf-8")), [])

    def test_records_kept_with_the_timeline_off_are_not_summarized(self):
        self.segments(T0)
        self.config.write_text(json.dumps({"observe_activity": True, "share_actions": False}), encoding="utf-8")
        self.assertEqual(self.drained(), 0)
        self.config.write_text(json.dumps({"observe_activity": True, "share_actions": True}), encoding="utf-8")
        self.assertEqual(self.drained(), 1)  # control
        self.assertEqual(self.timeline.summarized(), {T0})

    def expiring_during_calls(self, now):
        """Each call takes a minute, in which the daemon's tick expires the timeline."""
        self.server.now = now
        self.timeline.expire(now)

        def minute():
            self.server.now += 60
            self.timeline.expire(self.server.now)
        self.server.during = minute

    def test_a_partly_expired_segment_is_not_asked_and_its_expiry_spares_the_due_one(self):
        self.timeline.ingest([rec(T0 + 50 * i) for i in range(12)])
        due = T0 + KEEP_S - 3 * SEGMENT_S
        self.segments(due)
        self.expiring_during_calls(T0 + KEEP_S + 30)  # the segment at T0 has lost its first record
        self.assertEqual(self.drained(), 1)
        self.assertEqual(self.timeline.summarized(), {due})
        self.assertEqual(len(self.server.sent), 1)

    def test_a_short_segment_expiring_during_a_call_does_not_void_it(self):
        self.segments(T0, records=summary.MIN_RECORDS - 1)
        due = T0 + KEEP_S - 3 * SEGMENT_S
        self.segments(due)
        self.expiring_during_calls(T0 + KEEP_S - 30)
        self.assertEqual(self.drained(), 1)
        self.assertEqual(self.timeline.summarized(), {due})
        self.assertEqual(self.timeline.segments()[0]["segment"], due)  # control: the short one expired meanwhile


class SummaryDownstreamWiringTest(unittest.TestCase):
    def test_observation_search_read_and_briefs_consume_timeline_summaries(self):
        import datetime as dt
        import os
        from zoneinfo import ZoneInfo
        import test_character_agent_semantic as semantic_fixture
        from character_agent.services.observation_briefs import window

        fixture = semantic_fixture.SemanticTests("setUp")
        fixture.setUp()
        self.addCleanup(fixture.tearDown)
        system = mock.patch.dict(os.environ, {"TZ": "America/New_York"})
        system.start()
        self.addCleanup(system.stop)
        fixture.now = dt.datetime(2026, 10, 31, 14, tzinfo=ZoneInfo("America/New_York")).timestamp()
        bl = Blacklist(deny_blacklist(fixture.root / "blacklist.json"))
        tl = Timeline(fixture.root / "timeline.sqlite", bl, clock=lambda: fixture.now)
        self.addCleanup(tl.close)
        fixture.server.timeline = tl
        fixture.server.share_page_text = True
        fixture.server.share_typed_text = True
        fixture.c.observation_briefs.clock = lambda: fixture.now
        seg = int((window("daily", "2026-10-30", "America/New_York")[1] + 3600) // SEGMENT_S) * SEGMENT_S
        summary_text = "# Shader Fix\nApps: Code\nThe metal shader build passes again.\n## Render test\n- 渲染测试失败已定位并修复。"
        self.assertTrue(tl.add_summary(seg, summary_text, tl.revision))

        obs = fixture.c.observations
        found = obs.search(query="metal", kind="summaries")
        self.assertEqual([item["id"] for item in found["items"]], [f"tl-{seg}"])
        self.assertEqual(found["items"][0]["origin"], "timeline_summary")
        read = obs.read(f"tl-{seg}")
        self.assertIn("metal shader build", read["text"])

        sources, _, _ = fixture.c.observation_briefs.sources(
            *window("daily", "2026-10-30", "America/New_York")[1:], "America/New_York")
        self.assertEqual([s["source_id"] for s in sources], [f"timeline_summary:{seg}"])
        ref = {"source_id": f"timeline_summary:{seg}", "quote": "渲染测试失败已定位并修复"}
        fixture.reply = {"observed_details": [{"detail": "已定位并修复渲染测试失败", "evidence": [ref]}],
                         "recurring_problems": [], "next_steps": [], "unknowns": []}
        report = fixture.c.observation_briefs.run_once("daily", "2026-10-30")
        self.assertEqual(report["state"], "completed")
        self.assertIsNotNone(fixture.c.observation_briefs.get(report["id"]))
        tl.clear(since=seg)
        self.assertIsNone(fixture.c.observation_briefs.get(report["id"]))


if __name__ == "__main__":
    unittest.main()
