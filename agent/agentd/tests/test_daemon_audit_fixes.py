from pathlib import Path
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import support
import test_character_agent_integration as integration
import test_server as server_tests
from daemon import announce
from infra.store import open_store
from personal.history import History


class SwitchAfterWriteTest(server_tests.FeedServerCase):
    request = server_tests.SayTest.request
    prepare, commit, abort, state = (server_tests.CharacterSwitchTest.prepare, server_tests.CharacterSwitchTest.commit,
                                     server_tests.CharacterSwitchTest.abort, server_tests.CharacterSwitchTest.state)

    def setUp(self):
        super().setUp()
        self.server.mouth = server_tests.FakeMouth(["嗯。"])
        self.server.speech = server_tests.FakeRelay()
        self.server.mouth_factory = lambda cid: server_tests.FakeMouth(["哼。"])

    def test_a_step_failing_after_the_switch_is_written_still_commits_it_and_closes_the_switch(self):
        switch_id = self.prepare()[1]["switch_id"]
        with patch.object(self.server.spatial, "use_motion", side_effect=RuntimeError("late")):
            self.assertEqual(self.commit(switch_id), (200, {"id": "birch", "character_generation": 1}))
        state = self.state()
        self.assertEqual((state["character"], state["character_generation"], state["switching"]), ("birch", 1, None))
        self.assertEqual(self.abort(switch_id), (409, {"error": "committed", "id": "birch"}))


class HiddenWhileWritingTest(server_tests.FeedServerCase):
    request = server_tests.SayTest.request

    def setUp(self):
        super().setUp()
        self.server.speech = server_tests.FakeRelay()

    def test_a_proactive_line_hidden_before_its_first_text_is_cancelled_not_shown(self):
        rows, asked = [], []
        self.server.history = SimpleNamespace(record=lambda **row: rows.append(row),
                                              conversations=SimpleNamespace(active=None))

        def stream(text, context):
            status, _ = self.request("PUT", "/avatar/visibility", {"visible": False, "reason": "user"})
            self.assertEqual(status, 200)  # hidden while the model writes, before any text
            yield "好久没动了。"
        self.server.mouth = SimpleNamespace(stream=stream, history=[])
        recheck = lambda: asked.append(self.server.avatar["visible"]) or self.server.avatar["visible"]  # noqa: E731
        self.assertTrue(self.server.claim_line("p-1", "（主动搭话）", recheck))
        self.assertTrue(support.wait_for(lambda: not self.server._live_lines, timeout=support.HANG))
        self.assertEqual(asked, [True, False])
        lines = [i["data"] for i in self.server.feed.since(0) if i["event"] == "line"]
        self.assertTrue(lines[-1]["cancelled"])
        self.assertEqual([(row["turn_id"], row["state"]) for row in rows], [("p-1", "cancelled")])


class LineConversationTest(server_tests.FeedServerCase):
    def test_a_line_cancelled_before_its_first_text_stays_in_the_conversation_it_started_in(self):
        db = open_store(Path(self.tmp.name) / "domain.sqlite")
        self.addCleanup(db.close)
        history = self.server.history = History(db, lock=threading.RLock(), character_id=self.server.character)
        started = history.conversations.active
        switched = []

        def recheck():
            switched.append(history.conversations.create()["id"])  # the user went on in a new conversation
            return False
        self.assertTrue(self.server.claim_line("p-1", "（主动搭话）", recheck, scripted=("greeting_back", "回来啦。")))
        self.assertTrue(support.wait_for(lambda: not self.server._live_lines, timeout=support.HANG))
        self.assertEqual([(turn["turn_id"], turn["state"]) for turn in history.conversations.turns(started)["turns"]],
                         [("p-1", "cancelled")])
        self.assertEqual(history.conversations.turns(switched[0])["turns"], [])


class HeldReportTest(integration.IntegrationFixture):
    handed_off = integration.JobReportTests.handed_off

    def setUp(self):
        super().setUp()
        self.server._stopped.set(); self.server._ticker.join(2)  # each test ticks by hand
        self.server.gate.enabled = True

    def tearDown(self):
        self.controller.jobs.close()
        super().tearDown()

    def tick(self):
        marker = self.server._schedules_waiting()
        if marker is not None:
            self.server._schedules_due(marker)

    def test_a_held_back_report_is_tried_again_after_the_ritual_interval_not_every_tick(self):
        self.handed_off()
        # The job's end event can still be on its way to _job_event, which produces the delivery too.
        self.assertTrue(support.wait_for(lambda: not self.controller.jobs.store.pending_events()))
        self.server.quiet_until = 10 ** 12  # do not disturb holds the report back
        produced = []
        real = self.controller.deliveries.produce
        with patch.object(self.controller.deliveries, "produce",
                          side_effect=lambda *a, **k: produced.append(1) or real(*a, **k)):
            for _ in range(5):
                self.tick()
            self.assertEqual(len(produced), 1)
            later = time.monotonic() + announce.RITUAL_EVERY
            with patch.object(announce.time, "monotonic", return_value=later):
                self.tick()
            self.assertEqual(len(produced), 2)


class OverlappingUtterancesTest(server_tests.FeedServerCase):
    def test_an_utterance_begun_meanwhile_settles_the_one_it_displaced(self):
        inside, release = threading.Event(), threading.Event()

        class Relay(server_tests.FakeRelay):
            def begin_utterance(self, turn_id, generation=None, trace_id=None, interrupt_policy="immediate"):
                if turn_id == "line":
                    inside.set()
                    release.wait(0.5)  # the announcement's begin, if it is not held back, ends this wait
                else:
                    release.set()
                return super().begin_utterance(turn_id, generation, trace_id, interrupt_policy)
        self.server.speech = Relay()
        dropped = []
        with patch.object(self.server, "_dropped", side_effect=dropped.append):
            line = threading.Thread(target=self.server._begin_utterance, args=("line", 1, None, "clause_end"))
            line.start()
            inside.wait(2)
            told = threading.Thread(target=self.server._begin_utterance, args=("announce-1", 1, None, "clause_end"))
            told.start()
            line.join(2)
            told.join(2)
        self.assertEqual([None if voiced is None else voiced[0] for voiced in dropped], [None, "line"])


class DiagStreamTest(server_tests.FeedServerCase):
    def test_a_failing_state_snapshot_is_logged(self):
        self.server._diag_clients = 1
        with patch.object(self.server, "diag_state", side_effect=RuntimeError("block")), \
                self.assertLogs("daemon.announce", "ERROR") as logged:
            self.assertTrue(support.wait_for(lambda: logged.records, timeout=5.0))
        self.assertIn("diag_check failed", logged.records[0].getMessage())


if __name__ == "__main__":
    unittest.main()
