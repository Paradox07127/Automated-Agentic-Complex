"""Live item display and final-only speech/history through the product delivery path."""
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from daemon.line import Line, Message
from daemon.optional import start_optional
from brain.egress import EgressPolicy
from brain.provider import Mouth
from character_library import PackageError
from character_agent.integration import CharacterAgentController
from personal.history import History, PAGE_MAX
from daemon.agentd_server import AgentdServer
from voice.providers.base import AudioChunk, EngineError
import support
from support import dev_character, enable_plugins, fetch, give_stores, model_services, wait_for
from test_character_agent_runtime import FakeSession
from test_run_items import item


def history_rows(history):
    """Every history row as stored, oldest first."""
    return history.page(limit=PAGE_MAX)[0][::-1]


class AgentItemStreamTests(unittest.TestCase):
    def setUp(self):
        enable_plugins(self, "personal_agent", "light_ai")
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.start_server()

    def start_server(self):
        root = Path(self.tmp.name)
        with patch('daemon.agentd_server.LocalServer.__init__', return_value=None):
            # These tests drive each line. The answer scheduler also asks speech.busy() between lines.
            self.server = AgentdServer(('127.0.0.1', 0), 'fixture-hook', 'fixture-ui', tick_interval=1000)
        s = self.server
        self.db = give_stores(self, s, root)
        s.history.recover()
        s.egress = EgressPolicy()
        model_services(s, root, self.db)
        s.mouth = Mouth(**dev_character())
        s.speech = support.FakeRelay()
        self.frames = []
        self.controller = s.character_agent = CharacterAgentController(s, root, session_factory=self.factory)
        self.addCleanup(self.controller.workspace.close)
        self.addCleanup(s.shutdown_cleanly)
        self.controller.engine.discovery = SimpleNamespace(scan=lambda **_: {'runtimes': [], 'scanned_at': 0})
        self.controller.configure({'backend': 'pi', 'runtime_source': 'bundled'})

    def factory(self, definitions):
        return FakeSession(lambda *args: iter(self.frames))

    def deliver(self, remember=True, run='run', side=False):
        s = self.server
        line = Line(s, run, s.turn_generation, 'text', 'Question', side=side)
        if side:
            line.running = {'reply': ''}
        else:
            s._line = line
        s._live_lines.add(line)
        line.trace = s._open_trace(run, s.turn_generation, 'text', 'Question', remember=remember)
        line.trace['conversation_id'] = s._active_conversation()
        line.run()
        return line

    def events(self, kind):
        return [e['data'] for e in self.server.feed.since(0) if e['event'] == kind]

    def held_answer(self, first, rest, final_text, remember=True, **started):
        """Delivers a run whose final answer sends first, then waits for the returned release before rest."""
        blocked, release = threading.Event(), threading.Event()
        fields = {'item_id': 'answer', 'kind': 'assistant_text', 'phase': 'final'}
        def frames():
            yield {'type': 'item', **fields, 'status': 'started', **started}
            yield {'type': 'text_delta', **fields, 'status': 'delta', 'text': first}
            blocked.set()
            release.wait(5)
            for part in rest:
                yield {'type': 'text_delta', **fields, 'status': 'delta', 'text': part}
            yield {'type': 'item', **fields, 'status': 'completed'}
            yield {'type': 'result', 'success': True, 'text': final_text}
        self.frames = frames()
        worker = threading.Thread(target=self.deliver, args=(remember,), daemon=True)
        worker.start()
        self.addCleanup(worker.join, 5)
        self.addCleanup(release.set)
        self.assertTrue(blocked.wait(2))
        return release, worker

    def forget(self, fact):
        """As when it goes with what was seen."""
        self.server.memory.delete(fact)
        self.server._memories_changed([fact])

    def observed_fact(self):
        self.server.share_screen_text = True
        return self.server.memory.add('Private itinerary', 'observed_context', evidence=['episode:7'])

    def test_a_package_lost_during_a_reply_leaves_one_finished_turn(self):
        s = self.server
        revision = s.characters.revision(s.character)
        self.frames = [{'type': 'result', 'success': True, 'text': 'Done'}]

        def lookup(character):
            if self.events('line'):
                raise PackageError('unreadable package')
            return revision

        with patch.object(s.characters, 'revision', lookup):
            self.deliver()
        self.assertEqual([e['error'] for e in self.events('line') if e['final']], [None])
        self.assertEqual([(r['persona_revision'], r['state'], r['reply']) for r in history_rows(s.history)],
                         [(revision, 'completed', 'Done')])

    def test_a_missing_character_at_start_still_ends_the_turn(self):
        with patch.object(self.server.characters, 'revision', side_effect=ValueError('unknown character')):
            self.deliver()
        [end] = [e for e in self.events('line') if e['final']]
        self.assertTrue(end['error'])
        self.assertEqual([(r['persona_revision'], r['state']) for r in history_rows(self.server.history)], [(None, 'failed')])

    def test_a_cut_after_an_uncut_reply_keeps_what_was_heard(self):
        s = self.server
        self.frames = [{'type': 'result', 'success': True, 'text': '(laugh) Keep going `(sigh)`'}]
        line = self.deliver()
        self.assertEqual(history_rows(s.history)[0]['reply'], 'Keep going `(sigh)`')
        s.speech.utterance = lambda _: [{'text': text} for _, _, text in s.speech.calls]
        for heard in ('Keep', 'Keep go'):
            s.speech.heard_utterance = lambda _, words=heard: words
            line.voice_cut(line.utterance_id)
            [row] = history_rows(s.history)
            self.assertEqual((row['state'], row['raw_reply']), ('interrupted', heard))

    def test_retry_and_restart_finish_an_episode_deletion_before_fact_retirement(self):
        support.enable_plugins(self, 'daily_brief')
        for restart in (False, True):
            with self.subTest(restart=restart):
                s = self.server
                episode = support.add_episode(s.episodes, 100, 200, 'Travel')
                source = f'episode:{episode}'
                fact = s.memory.add('Private itinerary', 'observed_context', evidence=[source])
                s.worklog.put_day('day', '2026-10-23', {'headline': 'Trip', 'body': {}, 'inject': '', 'partial': False,
                                                       'sources': [source], 'requires': []})
                path = f'/episodes/{episode}'
                with patch.object(s.worklog, 'forget_days', side_effect=sqlite3.OperationalError('busy')), patch.object(s, 'handle_error'):
                    self.assertEqual(fetch(s, 'DELETE', path)[0], 500)
                self.assertIsNone(s.episodes.get(episode))
                self.assertTrue(s.worklog.reports())
                if restart:
                    s.shutdown_cleanly()
                    self.start_server()
                    self.server._finish_erasures()
                else:
                    self.assertEqual(fetch(s, 'DELETE', path)[0], 200)
                self.assertRaises(KeyError, self.server.memory.check, fact)
                self.assertFalse(self.server.worklog.reports())
                self.assertEqual(fetch(self.server, 'DELETE', path)[0], 404)

    def test_restart_finishes_a_deletion_interrupted_after_retirement(self):
        fact = self.observed_fact()
        self.frames = [{'type': 'result', 'success': True, 'text': 'Private itinerary'}]
        trace = self.deliver().trace['trace_id']
        s = self.server
        self.assertEqual(s.memory.lines(fact), ['run'])
        self.assertIn('Private itinerary', str(s.trace.turn(trace, with_text=True)))
        self.assertEqual(s.memory.delete_derived([7]), [fact])
        s.shutdown_cleanly()
        self.start_server()
        self.server._finish_erasures()
        self.assertEqual(self.server.window(), [])
        self.assertNotIn('Private itinerary', str(self.server.trace.turn(trace, with_text=True)))
        self.assertTrue(self.server.runs.get('run')['delivery_revoked'])

    def test_the_next_reply_finishes_deleting_chat_and_starts_waiting_work(self):
        s, jobs = self.server, self.controller.jobs
        fact = self.observed_fact()
        self.frames = [{'type': 'result', 'success': True, 'text': 'Private itinerary'}]
        self.deliver()
        s.memory.delete_derived([7])
        s.jobs_held = True
        job = jobs.store.submit('Other work', {})
        with patch.object(s.history, 'retract', side_effect=sqlite3.OperationalError('busy')), self.assertRaises(sqlite3.OperationalError):
            s._finish_erasures()
        self.assertEqual(jobs.store.get(job['job_id'])['state'], 'queued')
        self.assertIn(fact, s.memory.pending_erasures())
        self.frames = [{'type': 'result', 'success': True, 'text': 'Next'}]
        def execute(job, cancel):
            return {'job_state': 'succeeded', 'reply': str(s.window())}
        with patch.object(jobs, 'execute', execute):
            self.deliver(run='next')
            self.assertTrue(wait_for(lambda: jobs.store.get(job['job_id'])['state'] == 'succeeded'))
            self.assertNotIn('Private itinerary', jobs.store.get(job['job_id'])['result']['reply'])

    def test_the_next_reply_retries_starting_waiting_work(self):
        s, jobs = self.server, self.controller.jobs
        s.jobs_held = True
        job = jobs.store.submit('Other work', {})
        with patch.object(self.controller.job_runner, 'go_on', side_effect=sqlite3.OperationalError('busy')), self.assertLogs('daemon.main'):
            start_optional(s, 'finish_erasures', s._finish_erasures)
        self.assertIn('finish_erasures', s.degraded)
        self.frames = [{'type': 'result', 'success': True, 'text': 'Next'}]
        with patch.object(jobs, 'execute', return_value={'job_state': 'succeeded'}):
            self.deliver()
            self.assertTrue(wait_for(lambda: jobs.store.get(job['job_id'])['state'] == 'succeeded'))
        self.assertNotIn('finish_erasures', s.degraded)

    def test_work_refused_during_deletion_says_why(self):
        from character_agent.services.orchestration import OrchestrationTurn

        self.server.jobs_held = True
        turn = OrchestrationTurn(self.controller, 'Plan the trip', {}, self.server.character, None, 'run')
        turn.open(lambda: True)
        with self.subTest('chat'):
            self.assertEqual(turn.call('work_start', {'title': 'Plan', 'instruction': 'Plan the trip'}),
                             {'error': {'code': 'deletion_pending'}})
        with self.subTest('task list'):
            self.assertEqual(fetch(self.server, 'POST', '/work', {'title': 'Plan', 'text': 'Plan the trip'}),
                             (409, {'error': 'deletion_pending'}))

    def test_a_failed_trace_cleanup_is_retried_before_the_next_reply(self):
        self.observed_fact()
        self.frames = [{'type': 'result', 'success': True, 'text': 'Private itinerary'}]
        trace = self.deliver().trace['trace_id']
        s = self.server
        with patch.object(s.trace, 'forget', side_effect=sqlite3.OperationalError('busy')), self.assertLogs('daemon.memory_sync'):
            s._forget_derived([7])
        self.assertEqual(s.window(), [])
        s.memory.clear()
        self.frames = [{'type': 'result', 'success': True, 'text': 'Next'}]
        self.deliver(run='next')
        self.assertNotIn('Private itinerary', str(s.trace.turn(trace, with_text=True)))
        self.assertEqual([ident for ident, _ in s.window()], ['next'])

    def test_deletion_blanks_stream_progress_before_the_engine_returns(self):
        self.observed_fact()
        s = self.server
        release, worker = self.held_answer('Private itinerary', [' secret'], 'Private itinerary secret')
        restarted = History(self.db, character_id=s.character)
        self.assertTrue(wait_for(lambda: restarted.window(s.character, 10, {})))
        s._forget_derived([7])
        restarted.recover()
        self.assertEqual(restarted.window(s.character, 10, {}), [])
        release.set()
        worker.join(5)
        self.assertFalse(worker.is_alive())
        self.assertNotIn('secret', str(s.feed.since(0)))
        self.assertNotIn('Private itinerary', str(s.feed.since(0)))
        self.assertNotIn('Private', str(history_rows(s.history)))

    def test_restart_erases_a_partial_reply_without_a_final_mention(self):
        fact = self.observed_fact()
        s = self.server
        release, worker = self.held_answer('Private itinerary', [], 'Private itinerary')
        self.assertTrue(wait_for(lambda: self.db.execute("SELECT reply FROM history_turns").fetchone() == ('Private itinerary',)))
        self.assertEqual(s.memory.lines(fact), [])
        s.memory.delete_derived([7])
        s._current = lambda trace: False  # the dying process cannot finish its row
        release.set()
        worker.join(5)
        self.assertFalse(worker.is_alive())
        s.shutdown_cleanly()
        self.start_server()
        self.server._finish_erasures()
        self.assertEqual(self.server.window(), [])
        self.assertNotIn('Private itinerary', str(self.server.runs.items('run')))

    def test_stopping_a_stream_keeps_the_mention_until_the_episode_goes(self):
        fact = self.observed_fact()
        release, worker = self.held_answer('Private itinerary', [], 'Private itinerary')
        self.assertTrue(wait_for(lambda: self.events('line')))
        self.server.cancel_turn('client_cancel')
        release.set()
        worker.join(5)
        self.assertFalse(worker.is_alive())
        self.assertEqual(history_rows(self.server.history)[0]['state'], 'interrupted')
        self.assertEqual(self.server.memory.lines(fact), ['run'])
        self.server._forget_derived([7])
        self.assertEqual(self.server.window(), [])

    def test_the_replies_that_told_a_corrected_memory_go_with_its_source_and_those_that_tell_the_correction_stay(self):
        for wait in (True, False):
            with self.subTest(wait=wait):
                s, fact = self.server, self.observed_fact()
                old, new = f'old-{wait}', f'new-{wait}'
                self.frames = [{'type': 'result', 'success': True, 'text': 'Private itinerary'}]
                self.deliver(run=old)
                s.memory.correct(fact, 'Travels by train')
                self.frames = [{'type': 'result', 'success': True, 'text': 'You travel by train'}]
                self.deliver(run=new)
                self.assertEqual(s.memory.lines(fact), [old, new])
                s._forget_derived([7], wait=wait)
                self.assertTrue(wait_for(lambda: not s.memory.pending_erasures()))
                self.assertEqual([row['state'] for row in history_rows(s.history) if row['turn_id'] in (old, new)], ['cancelled', 'completed'])
                self.assertEqual([f['text'] for f in s.memory.active()], ['Travels by train'])
                s.memory.delete(fact)

    def test_forgetting_another_fact_does_not_hide_a_streamed_mention(self):
        fact = self.observed_fact()
        other = self.server.memory.add('Tea', 'asserted_by_user')
        def script(session, prompt, options):
            yield from session.use(options, 'memory_propose', {'operation': 'forget', 'fact_id': other, 'expected_version': 1})
            fields = {'item_id': 'answer', 'kind': 'assistant_text', 'phase': 'final'}
            yield {'type': 'item', **fields, 'status': 'started'}
            yield {'type': 'text_delta', **fields, 'status': 'delta', 'text': 'Private itinerary'}
            yield {'type': 'item', **fields, 'status': 'completed'}
            yield {'type': 'result', 'success': True, 'text': 'Private itinerary'}
        self.controller.engine.session_factory_override = lambda _: FakeSession(script)
        self.deliver()
        self.assertRaises(KeyError, self.server.memory.check, other)
        self.assertEqual(history_rows(self.server.history)[0]['state'], 'completed')
        self.assertEqual(self.server.memory.lines(fact), ['run'])
        self.server._forget_derived([7])
        self.assertEqual(self.server.window(), [])

    def window_context(self, wait, refused, used, **options):
        used.append(('window_text', None))
        return 'Private window'

    def test_correcting_what_the_user_does_keeps_the_turn(self):
        s = self.server
        s.context = self.window_context
        release, worker = self.held_answer('Two plus two', [], 'Two plus two')
        self.assertTrue(wait_for(lambda: self.events('line')))
        s._context_changed('window_text')
        release.set()
        worker.join(5)
        self.assertFalse(worker.is_alive())
        row = history_rows(s.history)[0]
        self.assertEqual((row['state'], row['user_text']), ('cancelled', 'Question'))

    def test_a_fact_of_many_old_replies_leaves_the_one_she_gives_now_too(self):
        fact = self.observed_fact()
        s = self.server
        s.memory.record_uses([(fact, 1)], 'old', 'mentioned')
        for n in range(60):
            s.memory.record_uses([(fact, 1)], f'old-{n}', 'mentioned')
        release, worker = self.held_answer('Private itinerary', [], 'Private itinerary')
        self.assertTrue(wait_for(lambda: self.events('line')))
        trace = s._line.trace['trace_id']
        s._forget_derived([7])
        self.assertIn('run', s._erased)
        release.set()
        worker.join(5)
        self.assertFalse(worker.is_alive())
        self.assertNotIn('Private itinerary', str(s.trace.turn(trace, with_text=True)))

    def side_reply(self):
        self.server.context = self.window_context
        self.frames = [{'type': 'result', 'success': True, 'text': 'Private window'}]
        return self.deliver(side=True)

    def test_a_side_reply_held_by_push_to_talk_skips_speech_clearance(self):
        s = self.server

        def frames():
            s.cancel_turn('barge_in')
            yield {'type': 'result', 'success': True, 'text': 'Done'}

        self.frames = frames()
        with patch.object(s.speech, 'busy', return_value=False) as busy:
            self.deliver(side=True)
        self.assertEqual([(e['text_delta'], e['speak']) for e in self.events('line') if not e['final']], [('Done', False)])
        busy.assert_not_called()

    def test_a_muted_side_reply_skips_speech_clearance(self):
        self.server.set_mute(True)
        with patch.object(self.server.speech, 'busy', return_value=False) as busy:
            self.side_reply()
        self.assertEqual(self.events('line')[0]['text_delta'], 'Private window')
        busy.assert_not_called()

    def test_a_side_reply_shown_during_a_pause_skips_speech_clearance(self):
        s = self.server
        s._line.word_at -= 10
        with patch.object(self.controller, 'busy', return_value=True), s._mouth_turn(s._line), \
                patch.object(s.speech, 'busy', return_value=False) as busy:
            self.side_reply()
        self.assertEqual(self.events('line')[0]['text_delta'], 'Private window')
        busy.assert_not_called()

    def test_push_to_talk_releases_a_side_reply_already_waiting_for_speech(self):
        s = self.server

        def playing():
            if busy.call_count == 1:
                s.cancel_turn('barge_in')
                return True
            return False

        with patch.object(s.speech, 'busy', side_effect=playing) as busy:
            self.side_reply()
        self.assertEqual([(e['text_delta'], e['speak']) for e in self.events('line') if not e['final']], [('Private window', False)])
        busy.assert_called_once()

    def test_clearing_window_text_stops_a_side_reply_waiting_for_speech(self):
        s = self.server
        s.speech.playing = True
        worker = threading.Thread(target=self.side_reply, daemon=True)
        worker.start()
        self.addCleanup(worker.join, 5)
        self.assertTrue(wait_for(lambda: s.runs.get('run') and s.runs.get('run')['state'] == 'completed'
                                 and not self.controller._side_runtimes))
        s._context_changed('window_text')
        s.speech.playing = False
        worker.join(5)
        self.assertFalse(worker.is_alive())
        self.assertNotIn('Private window', str(self.events('line')))
        self.assertEqual(self.events('line')[-1]['error'], 'context_cleared')
        self.assertEqual(s.speech.calls, [])
        self.assertFalse(s._line.is_set())

    def test_clearing_window_text_stops_playback_of_a_settled_side_reply(self):
        line = self.side_reply()
        self.assertNotIn(line, self.server._live_lines)
        self.assertEqual(self.server.speech.calls, [('speak', 'run', 'Private window')])
        self.server.speech.playing = True
        self.server._context_changed('window_text')
        self.assertEqual(self.server.speech.calls[-1], ('cancel', 'client_cancel', True))
        self.assertFalse(self.server._line.is_set())

    def speech(self, synthesize):
        engine = SimpleNamespace(provider='gsv_api', kind='remote', synthesize_clause=synthesize)
        relay = self.server.speech = support.speech_relay(None, 1, engine=lambda _: engine)
        relay.on_event = self.server.on_speech_event
        return relay

    def test_the_main_reply_waits_for_a_side_answer_still_awaiting_audio(self):
        def synthesize(request):
            yield AudioChunk(bytes(9600), 48000)

        relay = self.speech(synthesize)
        relay.hold(60)
        self.side_reply()
        self.frames = [{'type': 'result', 'success': True, 'text': 'Report ready.'}]
        worker = threading.Thread(target=self.deliver, kwargs={'run': 'report'}, daemon=True)
        worker.start()
        self.addCleanup(worker.join, 5)
        self.addCleanup(relay.release)
        support.until(self, lambda: self.server._delivering.line_id == 'report')
        worker.join(0.2)
        relay.release()
        worker.join(5)
        self.assertFalse(worker.is_alive())
        self.assertTrue(relay._utterance.finished.wait(5))
        self.assertEqual([e['data']['turn_id'] for e in relay.lines.since(0) if e['data']['event'] == 'audio'], ['run', 'report'])

    def test_terminal_playback_failures_keep_only_the_samples_heard(self):
        words = '下午不用来。'
        for state, sample, reason, heard in [('failed', 0, 'playback_failed', ''),
                                             ('failed', 24000, 'playback_failed', '下午不'),
                                             ('interrupted', 12000, 'speech_stream_cancelled', '下')]:
            with self.subTest(state=state, sample=sample):
                def synthesize(request):
                    yield AudioChunk(bytes(96000), 48000)
                    if state == 'interrupted':
                        raise EngineError('unreachable')

                relay = self.speech(synthesize)
                if state == 'interrupted':
                    run = 'run'
                    release, worker = self.held_answer(words, [], words)
                    support.until(self, lambda: relay._utterance and relay._utterance.clauses)
                else:
                    run = str(sample)
                    self.frames = [{'type': 'result', 'success': True, 'text': words}]
                    self.deliver(run=run)
                clause, = relay._utterance.clauses
                self.assertTrue(clause.done.wait(5))
                self.assertTrue(self.server.playback(clause.speech_id, state, sample, 48000, reason)[0])
                if state == 'interrupted':
                    release.set()
                    worker.join(5)
                    self.assertFalse(worker.is_alive())
                self.assertEqual(''.join(turn[1]['content'] for key, turn in self.server.window() if key == run), heard)

    def test_restart_during_a_talk_key_interruption_keeps_only_the_heard_prefix(self):
        def synthesize(request):
            yield AudioChunk(bytes(96000), 48000)

        s = self.server
        s.speech_readers = 1
        relay = self.speech(synthesize)
        words = '明天上午开会。下午不用来。'
        release, worker = self.held_answer(words, [], words)
        restarted = History(self.db, character_id=s.character)
        support.until(self, lambda: restarted.window(s.character, 1, {}))
        first, second = relay._utterance.clauses
        self.assertTrue(second.done.wait(5))
        s.playback(first.speech_id, 'ended', 48000, 48000, None)
        s.playback(second.speech_id, 'started', 0, 48000, None)
        s.cancel_turn('barge_in_keep')
        s.playback(second.speech_id, 'interrupted', 8000, 48000, 'client_cancel')
        self.assertEqual(restarted.recover(), [('run', 'text')])
        for progress in (False, True):
            with self.subTest(progress=progress):
                if progress:
                    s._line._record_progress(words, words)
                self.assertEqual(restarted.window(s.character, 1, {})[0][1][1]['content'], '明天上午开会。下')
        release.set()
        worker.join(5)

    def test_a_clause_that_failed_before_audio_is_shown_but_never_heard(self):
        first, last = '我先说第一句。', '然后再说第二句。'

        def synthesize(request):
            if request.text == last:
                raise EngineError('bad_stream')
            yield AudioChunk(bytes(9600), 48000)

        relay = self.speech(synthesize)
        self.frames = [{'type': 'result', 'success': True, 'text': first + last}]
        line = self.deliver()
        self.assertTrue(relay._utterance.finished.wait(5))
        self.assertEqual(''.join(e['text_delta'] for e in self.events('line')), first + last)
        self.assertEqual(self.server.window(), [])
        played = relay.utterance(line.utterance_id)[0]['speech_id']
        self.server.playback(played, 'ended', 4800, 48000, None)
        self.assertEqual([turn[1]['content'] for _, turn in self.server.window()], [first])

    def test_unreachable_voice_skips_the_queue_and_retries_next_reply(self):
        requests = []

        def synthesize(request):
            requests.append(request.text)
            if len(requests) == 1:
                raise EngineError('unreachable')
            yield AudioChunk(bytes(9600), 48000)

        first, queued, rest, later = '我先说第一句。', '然后再说第二句。', '最后还有第三句。', '现在听得见了。'
        relay = self.speech(synthesize)
        relay.hold(60)
        release, worker = self.held_answer(first + queued, [rest], first + queued + rest)
        support.until(self, lambda: len(relay.utterance(self.server._line.utterance_id)) == 2)
        relay.release()
        support.until(self, lambda: self.events('speech_failed') and not relay.busy())
        release.set()
        worker.join(5)
        self.assertEqual(''.join(e['text_delta'] for e in self.events('line')), first + queued + rest)
        self.assertFalse(self.events('line')[-1]['speak'])
        self.frames = [{'type': 'result', 'success': True, 'text': later}]
        self.deliver(run='next')
        self.assertTrue(relay._utterance.finished.wait(5))
        self.assertEqual(requests, [first, later])

    def test_first_answer_delta_reaches_line_and_speech_before_the_run_ends(self):
        release, worker = self.held_answer('我先说第一句。', ['然后再说第二句。'], '我先说第一句。然后再说第二句。')
        lines = wait_for(lambda: self.events('line'))
        self.assertEqual([e['text_delta'] for e in lines], ['我先说第一句。'])
        self.assertTrue(lines[0]['speak'])
        self.assertFalse(lines[0]['final'])
        spoken = lambda: [c for c in self.server.speech.calls if c[0] == 'speak']
        self.assertEqual(wait_for(spoken), [('speak', 'run', '我先说第一句。')])
        release.set()
        worker.join(5)
        self.assertFalse(worker.is_alive())
        lines = self.events('line')
        self.assertEqual(''.join(e['text_delta'] for e in lines), '我先说第一句。然后再说第二句。')
        self.assertEqual(lines[-1]['final_item_id'], 'answer')
        self.assertIsNone(lines[-1]['error'])
        self.assertEqual(spoken(), [('speak', 'run', '我先说第一句。'), ('speak', 'run', '然后再说第二句。')])
        self.assertEqual([turn[1]['content'] for _, turn in self.server.window()], ['我先说第一句。然后再说第二句。'])
        self.assertEqual(history_rows(self.server.history)[0]['reply'], '我先说第一句。然后再说第二句。')

    def test_reply_and_speech_mask_keys_in_traces_and_diagnostics(self):
        reply = 'token=EXAMPLE'
        self.frames = [{'type': 'text_delta', 'text': reply}, {'type': 'result', 'success': True, 'text': reply}]
        self.deliver()
        kinds = {'line.parsed', 'speech.requested'}
        events = [item['data'] for item in self.server.diag.since(0) if item['data'].get('kind') in kinds]
        self.assertEqual({event['kind'] for event in events}, kinds)
        stored = self.server.trace.turn(events[0]['trace_id'], with_text=True)['events']
        texts = [event['text']['text'] for event in stored if event['kind'] in kinds]
        heads = [event['attrs']['text']['head'] for event in events]
        self.assertEqual(texts, ['token=[已遮蔽:密钥]'] * 2)
        self.assertTrue(all(head and texts[0].startswith(head) for head in heads))

    def test_the_trace_names_what_decided_a_call_without_a_card_click(self):
        s = self.server
        self.controller.store.begin('run', s._active_conversation(), s.character, 1)
        s._open_trace('run', 1, 'text', 'Question')
        refused = s.broker.open('claude', 'session', 'Bash')
        self.assertEqual(s.say(Message('不批准'))[0], 200)
        waiting = s.broker.open('pi', 'run', 'Bash', work={'run_id': 'run'})
        for mode in ('all', 'auto'):
            self.controller.follow_choices({'approval_mode': mode})
            request = {'run_id': 'run', 'request_id': mode, 'title': 'Bash', 'kind': 'execute', 'raw_input': {'command': 'ls'},
                       'options': [{'option_id': 'yes', 'kind': 'allow_once'}]}
            self.assertEqual(self.controller._harness_permission(request, 'pi', 'Pi'), 'yes')
        events = support.trace_events(s.trace)
        self.assertEqual([(e['attrs']['request_id'], e['attrs']['by']) for e in events if e['kind'] == 'approval.decided'],
                         [(refused.request_id, 'command'), (waiting.request_id, 'setting'), ('all', 'setting'), ('auto', 'auto')])
        self.assertEqual(support.validate_stream(events), [])

    def test_the_trace_shows_a_short_masked_tool_target_only_with_turn_text(self):
        self.frames = [
            {'type': 'tool_started', 'item_id': 'read', 'kind': 'tool_call', 'status': 'started', 'name': 'artifact_read',
             'args': {'path': 'notes.md', 'password': 'two private words', 'body': 'x' * 500 + 'tail'}},
            {'type': 'item', 'item_id': 'cmd', 'kind': 'tool_call', 'status': 'started', 'name': 'shell',
             'summary': 'deploy docs token=PRIVATE'},
            {'type': 'result', 'success': True, 'text': 'Done'}]
        store = self.server.trace
        trace = self.deliver().trace['trace_id']
        events = store.turn(trace, with_text=True)['events']
        previews = [e.get('text', {}).get('args', '') for e in events if e['kind'] == 'tool.started']
        self.assertIn('notes.md', previews[0])
        self.assertIn('deploy docs', previews[1])
        for hidden in ('two private words', 'PRIVATE', 'tail'):
            self.assertNotIn(hidden, str(events))
        self.assertNotIn('notes.md', str(store.turn(trace)))
        store.forget(['run'])
        self.assertNotIn('notes.md', str(store.turn(trace, with_text=True)))
        temporary = self.deliver(remember=False, run='temporary').trace['trace_id']
        self.assertNotIn('notes.md', str(store.turn(temporary, with_text=True)))

    def test_the_engine_page_hears_when_a_turn_starts_and_ends_however_it_ends(self):
        answer = {'type': 'result', 'success': True, 'text': 'Done'}
        for name, frames in (('answered', [answer]), ('failed', [{'type': 'result', 'success': False, 'error': 'model_error'}]),
                             ('asked', [{'type': 'waiting_user'}])):
            with self.subTest(name):
                self.frames = [{'type': 'ready', 'model': 'fixture'}, {'type': 'text_delta', 'text': 'Done'}, *frames]
                busy = []
                self.server.runtime_notice = SimpleNamespace(poke=lambda: busy.append(self.controller.busy()))
                self.deliver(run=name)
                self.assertEqual(busy, [True, False])

    def test_temporary_interrupted_run_publishes_items_without_persisting_edges_or_flush(self):
        release, worker = self.held_answer('Private', [], 'Private', remember=False)
        self.controller.runtime.cancel('client_cancel', interrupted=True)
        release.set()
        worker.join(3)
        self.assertFalse(worker.is_alive())
        self.assertEqual(self.controller.store.get('run')['state'], 'interrupted')
        self.assertEqual(''.join(e.get('text_delta', '') for e in self.events('agent_item')), 'Private')
        self.assertEqual(self.controller.store.items('run'), [])

    def test_a_fact_gone_with_what_was_seen_takes_the_items_of_the_runs_that_said_or_read_it(self):
        fact = self.server.memory.add('Private preference', 'asserted_by_user', kind='preference')
        fields = {'item_id': 'answer', 'kind': 'assistant_text', 'phase': 'final'}
        self.frames = [{'type': 'item', **fields, 'status': 'started'},
                       {'type': 'text_delta', **fields, 'status': 'delta', 'text': 'Private answer'},
                       {'type': 'item', **fields, 'status': 'completed'},
                       {'type': 'result', 'success': True, 'text': 'Private answer'}]
        self.deliver()
        store = self.controller.store
        self.assertEqual(self.server.memory.lines(fact), ['run'])
        store.item(item('tool', 5, kind='tool_call', status='completed', summary='Private summary'))
        store.begin('older', 'conversation', 'character', 1)
        store.finish('older', 'completed', dependencies=[{'source': 'memory', 'id': fact, 'version': 1}])
        store.item(item(run_id='older', summary='Private summary'))
        store.begin('other', 'conversation', 'character', 1)
        store.item(item(run_id='other', summary='Unrelated summary'))
        before = {run: store.items(run) for run in ('run', 'older', 'other')}
        self.forget(fact)
        for run in ('run', 'older'):
            self.assertEqual(store.items(run), [{**row, 'text': '', 'summary': None} for row in before[run]])
        self.assertEqual(store.items('other'), before['other'])
        status, reply = fetch(self.server, 'GET', '/agent/runs/run/items')
        self.assertEqual(status, 200)
        self.assertNotIn('Private', json.dumps(reply))
        # A scripted line has no run: its page is no error of the day.
        self.assertEqual(fetch(self.server, 'GET', '/agent/runs/line-1/items'), (200, {'items': []}))

    def test_a_fact_gone_during_the_run_prevents_final_flush_restoring_item_content(self):
        fact = self.server.memory.add('Private preference', 'asserted_by_user', kind='preference')
        release, worker = self.held_answer('Private answer', [], 'Private answer', summary='Private summary')
        self.assertEqual(self.controller.store.get('run')['dependencies'], [])
        self.forget(fact)
        release.set()
        worker.join(3)
        self.assertFalse(worker.is_alive())
        self.assertEqual(self.controller.store.get('run')['state'], 'completed')
        [row] = self.controller.store.items('run')
        self.assertEqual((row['kind'], row['status'], row['seq']), ('assistant_text', 'completed', 1))
        self.assertEqual((row['text'], row['summary']), ('', None))

    def test_redacted_plan_summary_stays_empty_after_later_revision(self):
        def frames():
            yield {'type': 'plan', 'title': None, 'steps': [{'text': 'Private', 'status': 'pending'}], 'source': 'codex'}
            self.controller.store.redact_items(['run'])
            yield {'type': 'plan', 'title': None, 'steps': [{'text': 'Private', 'status': 'completed'}], 'source': 'codex'}
            yield {'type': 'result', 'success': True, 'text': 'Done'}
        self.frames = frames()
        self.deliver()
        rows = self.controller.store.items('run')
        self.assertEqual(len(rows), 1)
        self.assertEqual((rows[0]['summary'], rows[0]['text'], rows[0]['status']), (None, '', 'completed'))
        self.assertEqual([p['revision'] for p in self.events('plan')], [1, 2])
