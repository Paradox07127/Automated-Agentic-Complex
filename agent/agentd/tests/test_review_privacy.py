"""Review findings: a session title obeys the blacklist and secure input, revoking agent_sessions forgets its
summaries, POST /reset forgets her thoughts, and a privacy wipe leaves no bytes of what it removes."""
import json
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
import unittest.mock
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import test_character_agent_semantic as semantic  # noqa: E402
import test_reset  # noqa: E402
from character.gate import Gate  # noqa: E402
from character.thoughts import Thoughts  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from infra.store import open_store  # noqa: E402
from observation.attention import AttentionStore  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402
from personal.episodes import Episodes  # noqa: E402
from personal.worklog import WorkLog  # noqa: E402
from sessions.events import normalize_claude  # noqa: E402
from support import add_episode, deny_blacklist, enable_plugins  # noqa: E402
from test_thoughts import FakeSemantic, session  # noqa: E402


class HookTitleTest(unittest.TestCase):
    def setUp(self):
        enable_plugins(self, 'coding_sessions')
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        with patch.object(AgentdServer, 'server_bind'), patch.object(AgentdServer, 'server_activate'):
            self.server = AgentdServer(('127.0.0.1', 48810), 'hook-token', 'ui-token')
        self.server.server_port = 48810
        self.addCleanup(self.server.server_close)
        self.server.share_typed_text = self.server.share_agent_sessions = True
        self.attention = self.server.attention = AttentionStore(root / 'attention.sqlite', Blacklist(deny_blacklist(root / 'blacklist.json')))
        self.addCleanup(self.attention.close)

    def hook(self, prompt, session_id='A'):
        """The prompt as the session log gives it."""
        payload = {'hook_event_name': 'UserPromptSubmit', 'session_id': session_id, 'cwd': '/w', 'prompt': prompt}
        self.assertTrue(self.server.observe_agent_event(normalize_claude(payload), payload, logged=True))

    def prompts(self):
        return self.attention.db.execute("SELECT value FROM events_raw WHERE kind = 'prompt'").fetchall()

    def test_a_blacklisted_agent_app_keeps_no_prompt_title(self):
        self.attention.blacklist.add('app_names', 'claude')
        self.hook('Rename the payroll export')
        self.assertEqual(self.prompts(), [])
        self.assertEqual(self.server.registry.titles(), {})

    def test_a_prompt_under_secure_input_keeps_no_title(self):
        self.attention.ingest({'ts': time.time(), 'idle_s': 0, 'front': {'app': 'Terminal', 'window_id': 7},
                               'secure_input': True})
        self.hook('my password is hunter2')
        self.assertEqual(self.prompts(), [(None,)])
        self.assertEqual(self.server.registry.titles(), {})

    def test_an_allowed_prompt_is_still_the_title(self):
        self.hook('Please fix the failing build')
        self.assertEqual(self.prompts(), [('Please fix the failing build',)])
        self.assertEqual(self.server.registry.titles(), {'claude:A': 'Please fix the failing build'})


class AgentSessionsRevocationTest(unittest.TestCase):
    setUp = semantic.SemanticTests.setUp
    tearDown = semantic.SemanticTests.tearDown
    factory = semantic.SemanticTests.factory
    source = semantic.SemanticTests.source
    findings = semantic.SemanticTests.findings

    def test_revoking_agent_sessions_deletes_the_summaries_built_from_them_and_their_facts(self):
        self.server.share_agent_sessions = True
        self.server.sync_privacy()
        self.source(); self.reply = self.findings('建议改用更短的报告。'); result = self.pipeline.run_once()
        episode = result['episode_id']
        threads = self.server.episodes.get(episode)['threads']
        for thread in threads: thread['requires'] = ['agent_sessions']
        self.db.execute('UPDATE episodes SET threads=? WHERE id=?', (json.dumps(threads), episode)); self.db.commit()
        self.assertTrue(self.c._permitted('episodes', self.server.episodes.get(episode)))
        self.assertTrue(self.server.memory.candidates())
        self.server.share_agent_sessions = False
        self.server.sync_privacy()
        self.assertIsNone(self.server.episodes.get(episode))
        self.assertEqual(self.server.memory.candidates(), [])

    def session_episode(self):
        self.server.share_agent_sessions = True
        self.server.sync_privacy()
        self.source(); self.reply = self.findings('建议改用更短的报告。'); episode = self.pipeline.run_once()['episode_id']
        threads = self.server.episodes.get(episode)['threads']
        for thread in threads: thread['requires'] = ['agent_sessions']
        self.db.execute('UPDATE episodes SET threads=? WHERE id=?', (json.dumps(threads), episode)); self.db.commit()
        return episode

    def test_the_privacy_preview_counts_what_revoking_agent_sessions_deletes(self):
        episode = self.session_episode()
        self.assertEqual(self.server.privacy_preview({'agent_sessions'})['episodes'], 1)
        self.assertIsNotNone(self.server.episodes.get(episode))

    def test_startup_forgets_session_summaries_when_agent_sessions_was_turned_off_while_stopped(self):
        from daemon.main import startup_privacy
        episode = self.session_episode()
        self.server.share_agent_sessions = False
        with patch.object(self.server, 'attention', unittest.mock.MagicMock(), create=True) as attention:
            startup_privacy(self.server)
        self.assertIsNone(self.server.episodes.get(episode))
        attention.clear_agent_sessions.assert_called_once_with()


class ResetThoughtsTest(unittest.TestCase):
    setUp = test_reset.ResetTest.setUp
    tearDown = test_reset.ResetTest.tearDown

    def thoughts(self, semantic):
        self.published = []
        self.server.thoughts = Thoughts(Gate(enabled=True),
                                        lambda event, data: self.published.append((event, data)), semantic,
                                        scene=lambda: {"activity": "editing_code", "confidence": 0.8},
                                        sessions=lambda: {"sessions": [session("claude:A", "thinking")]},
                                        spawn=lambda f: f())
        return self.server.thoughts

    def test_reset_forgets_the_latest_thought(self):
        thoughts = self.thoughts(FakeSemantic())
        thoughts.notice("started", {"session_id": "claude:A"})
        self.assertIsNotNone(thoughts.latest())
        self.assertEqual(self.server.reset()[0], 200)
        self.assertIsNone(thoughts.latest())

    def test_a_thought_asked_for_before_the_reset_is_not_kept_or_published(self):
        semantic = FakeSemantic()
        run = semantic.run
        statuses = []

        def reset_during_the_call(*args, **options):
            statuses.append(self.server.reset()[0])
            return run(*args, **options)
        semantic.run = reset_during_the_call
        thoughts = self.thoughts(semantic)
        thoughts.notice("started", {"session_id": "claude:A"})
        self.assertEqual(statuses, [200])
        self.assertIsNone(thoughts.latest())
        self.assertEqual(self.published, [])


class PrivacyWipeTest(unittest.TestCase):
    """Clearing the chat, deleting a fact, a blacklisted app, revoking page or typed text and deleting attention leave no
    bytes of what they remove."""
    setUp = test_reset.ResetTest.setUp
    tearDown = test_reset.ResetTest.tearDown
    request = test_reset.ResetTest.request
    turn = test_reset.ResetTest.turn
    stuck_after = test_reset.ResetTest.stuck_after

    def assert_gone(self, marker):
        wal = Path(f"{self.db}-wal")
        self.assertNotIn(marker.encode(), wal.read_bytes() if wal.exists() else b"")
        self.assertNotIn(marker.encode(), self.db.read_bytes())

    def test_clearing_the_chat_leaves_no_bytes_in_the_file_or_the_wal(self):
        marker = "partial-marker-" + "9d2a71" * 8
        for n in range(20):
            self.turn(marker)
            self.server._open_trace(f"line-{n}", 1, "text", marker)
        self.assertIn(marker.encode(), self.db.read_bytes() + Path(f"{self.db}-wal").read_bytes())
        self.assertEqual(self.server.clear_history(), 20)
        self.assert_gone(marker)

    def test_deleting_a_fact_leaves_no_bytes_of_it_or_the_turns_that_said_it(self):
        marker = "fact-marker-" + "3b8e04" * 8
        status, body = self.request("POST", "/memory/facts", {"text": marker})
        self.assertEqual(status, 201)
        for n in range(20):
            self.turn(marker)
        self.server.memory.record_uses([(body["fact_id"], 1)], "t", "mentioned")
        self.assertIn(marker.encode(), self.db.read_bytes() + Path(f"{self.db}-wal").read_bytes())
        self.assertEqual(self.request("DELETE", f"/memory/facts/{body['fact_id']}?expected_version=1&cascade="), (200, {"deleted": True}))
        self.assert_gone(marker)

    def test_a_blacklisted_app_leaves_no_bytes_of_its_episodes(self):
        marker = "episode-marker-" + "6c1f58" * 8
        db = open_store(self.db)
        self.addCleanup(db.close)
        episodes = self.server.episodes = Episodes(db)
        now = time.time()
        for n in range(20):
            add_episode(episodes, now - 600 * (n + 1), now - 600 * n, "写代码", marker, apps=["x.Marker"])
        self.assertIn(marker.encode(), self.db.read_bytes() + Path(f"{self.db}-wal").read_bytes())
        body = {"field": "bundle_ids", "value": "x.Marker", "delete_existing": True}
        self.assertEqual(self.request("POST", "/blacklist", body)[0], 200)
        self.assertEqual(episodes.between(0, now), [])
        self.assert_gone(marker)

    def consent(self, page_text, typed_text):
        config = self.state / "config.json"
        config.write_text(json.dumps({"share_page_text": page_text, "share_typed_text": typed_text}), encoding="utf-8")
        self.server.share_page_text = self.server.share_typed_text = True
        self.server.privacy_config = str(config)

    def episodes_with(self, *markers, typed=False):
        """20 episodes per marker, its description; the store, with the ids of each marker's episodes."""
        db = open_store(self.db)
        self.addCleanup(db.close)
        episodes = self.server.episodes = Episodes(db)
        now, ids = time.time(), []
        for m, marker in enumerate(markers):
            ids.append([add_episode(episodes, now - 600 * (20 * m + n + 1), now - 600 * (20 * m + n), "写代码",
                                    f"你在写 {marker}", [{"subject": "写代码"}], apps=["Xcode"],
                                    requires=["page_text", "typed_text"] if typed and m == 0 else ["page_text"])
                        for n in range(20)])
        for marker in markers:
            self.assertIn(marker.encode(), self.db.read_bytes() + Path(f"{self.db}-wal").read_bytes())
        return episodes, ids

    def test_revoking_page_text_leaves_no_bytes_of_the_episodes(self):
        marker = "pagemarker" + "4d7a19" * 8
        self.consent(True, True)
        self.server.sync_privacy()
        episodes, _ = self.episodes_with(marker)
        self.consent(False, True)
        self.server.sync_privacy()
        self.assertEqual(episodes.between(0, time.time()), [])
        self.assert_gone(marker)

    def test_revoking_page_text_takes_the_work_memory_built_on_it(self):
        self.consent(True, True)
        self.server.sync_privacy()
        db = open_store(self.db)
        work = self.server.worklog = WorkLog(db, lambda: "aster")
        now = time.time()
        kept = work.add_segment("agent_session", "s-plain", now - 600, now, input_sha256="h", requires=[], sources=[])
        work.add_segment("agent_session", "s-page", now - 600, now, input_sha256="h", requires=["page_text"], sources=[])
        self.consent(False, True)
        self.server.sync_privacy()
        self.assertEqual([r[0] for r in db.execute("SELECT id FROM session_summaries")], [kept])

    def test_revoking_page_text_takes_the_stuck_work_proactive_kept(self):
        self.consent(True, True)
        self.server.sync_privacy()

        def revoke():
            self.consent(False, True)
            self.server.sync_privacy()
        self.assertEqual(self.stuck_after(revoke), [])

    def test_revoking_typed_text_takes_only_the_episodes_with_typed_text(self):
        typed, plain = "typedmarker" + "81c3e2" * 8, "plainmarker" + "0b9f47" * 8
        self.consent(True, True)
        self.server.sync_privacy()
        episodes, (_, kept) = self.episodes_with(typed, plain, typed=True)
        self.consent(True, False)
        self.server.sync_privacy()
        self.assertEqual(sorted(e["id"] for e in episodes.between(0, time.time())), kept)
        self.assert_gone(typed)

    def test_a_sync_returns_after_a_revocation_the_ticker_is_still_applying(self):
        """The ticker's sync_privacy can find the revocation first; a turn's sync_privacy then must not return before
        the episodes are gone."""
        typed = "typedmarker" + "5e07a3" * 8
        self.consent(True, True)
        self.server.sync_privacy()
        episodes, _ = self.episodes_with(typed, typed=True)
        entered, release, waiting, seen = threading.Event(), threading.Event(), threading.Event(), []
        turn_lock = self.server._turn_lock

        def cancel(*args, **kwargs):
            if not entered.is_set():
                entered.set()
                release.wait(10)

        class TurnLock:
            """The server's turn lock; tells the test when the turn's sync is about to wait for it."""
            def __enter__(self):
                if threading.current_thread() is turn:
                    waiting.set()
                return turn_lock.__enter__()

            def __exit__(self, *exc):
                return turn_lock.__exit__(*exc)

        def sync():
            try:
                self.server.sync_privacy()
                seen.append(episodes.between(0, time.time()))
            finally:
                waiting.set()
        turn = threading.Thread(target=sync)
        try:
            with patch.object(self.server.character_agent, "cancel", side_effect=cancel), \
                    patch.object(self.server, "_turn_lock", TurnLock()):
                self.consent(True, False)
                self.assertTrue(entered.wait(10))
                turn.start()
                # The ticker stays in its cancel until the turn's sync waits for it or has returned without waiting.
                self.assertTrue(waiting.wait(10))
                release.set()
                turn.join(10)
            self.assertEqual(seen, [[]])
        finally:
            release.set()

    def test_delete_attention_leaves_no_bytes_of_the_episodes(self):
        marker = "attentionmarker" + "e25d60" * 8
        episodes, _ = self.episodes_with(marker)
        self.server.trace = None  # the trace's checkpoint would empty the shared WAL too
        self.assertEqual(self.request("DELETE", "/attention")[0], 200)
        self.assertEqual(episodes.between(0, time.time()), [])
        self.assert_gone(marker)

    def test_page_text_off_at_startup_clears_the_episodes(self):
        from daemon.main import startup_privacy
        marker = "startupmarker" + "7f20a8" * 8
        episodes, _ = self.episodes_with(marker)
        self.consent(False, True)
        startup_privacy(self.server)
        self.assertEqual(episodes.between(0, time.time()), [])
        self.assert_gone(marker)

    def test_typed_text_off_at_startup_takes_only_the_episodes_with_typed_text(self):
        from daemon.main import startup_privacy
        typed, plain = "startuptyped" + "39ab5c" * 8, "startupplain" + "c6e014" * 8
        episodes, (_, kept) = self.episodes_with(typed, plain, typed=True)
        self.consent(True, False)
        startup_privacy(self.server)
        self.assertEqual(sorted(e["id"] for e in episodes.between(0, time.time())), kept)
        self.assert_gone(typed)


if __name__ == "__main__":
    unittest.main()
