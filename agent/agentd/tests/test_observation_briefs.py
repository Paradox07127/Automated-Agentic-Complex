"""Product stores + selected adapter + evidence, lifecycle and budget boundaries."""
import datetime as dt
from contextlib import suppress
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import threading
import unittest
from types import SimpleNamespace
from unittest.mock import patch
from zoneinfo import ZoneInfo

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from character_agent.services.observation_briefs import ObservationBriefs, window
from infra.store import DataLifecycle
from observation.blacklist import Blacklist
from observation.timeline import Timeline
import test_character_agent_semantic as semantic_fixture
from support import add_episode, deny_blacklist


class BriefTests(unittest.TestCase):
    setUp = semantic_fixture.SemanticTests.setUp
    tearDown = semantic_fixture.SemanticTests.tearDown
    factory = semantic_fixture.SemanticTests.factory

    def test_failure_path_is_persisted_and_manual_retry_does_not_change_automatic_or_usage_limits(self):
        self.ready(); self.segment(); self.reply=self.findings()
        self.reply['observed_details'][0]['detail']='x'*601
        with self.assertRaisesRegex(ValueError,'invalid_brief_shape'): self.service.run_once('daily','2026-10-30')
        [attempt] = self.service.attempts()
        self.assertEqual(attempt['validation_path'],'observed_details[0].detail')
        self.assertEqual(attempt['error_code'],'invalid_brief_shape')
        self.assertTrue(attempt['automatic_retry']); self.assertEqual(attempt['retry_at'],self.now+3600)
        self.assertEqual(self.service.list(),[])
        self.reply=self.findings()
        self.assertEqual(self.service._run_once('daily','2026-10-30',manual_retry=True)['state'],'completed')
        self.assertIsNone(self.service.attempts()[0]['error_code'])
        self.service.clear()
        self.assertFalse(self.db.execute('SELECT * FROM observation_brief_failures').fetchall())

    def ready(self):
        self.server.share_page_text = True
        self.server.share_typed_text = True
        self.service = self.c.observation_briefs
        # The fixtures' dates are New York's, and the brief's default timezone is the system's.
        system = patch.dict(os.environ, {'TZ': 'America/New_York'}); system.start(); self.addCleanup(system.stop)
        self.now = dt.datetime(2026,10,31,14,tzinfo=ZoneInfo('America/New_York')).timestamp()
        self.service.clock = lambda:self.now
        # The run journal purges runs older than 30 days by its own clock; the fixture's runs are in late October.
        self.c.memory_journal.clock = lambda:self.now
        return self.service

    def segment(self, ident='seg-one', offset=0, subject='渲染测试失败，需要核验实际帧率', *, date='2026-10-30'):
        start = window('daily',date,'America/New_York')[1]+3600+offset
        run = 'run-' + ident
        self.db.execute("INSERT OR IGNORE INTO memory_agent_runs(run_id,backend,model,character_id,started_at,state,prompt_version,input_sha256) VALUES(?,?,?,?,?,'completed','fixture','fixture')",
            (run,'codex','fixture',self.server.character,start))
        self.db.commit()
        ep_id = add_episode(self.server.episodes, start, start+120, subject, subject, run_id=run)
        if not hasattr(self, '_seg_ids'): self._seg_ids = {}
        self._seg_ids[ident] = ep_id
        return 'episode:'+str(ep_id)

    def findings(self, source=None):
        if source is None: source = 'episode:'+str(getattr(self, '_seg_ids', {}).get('seg-one', 1))
        ref = {'source_id':source,'quote':'渲染测试失败'}
        return {'observed_details':[{'detail':'出现一次渲染测试失败线索，结果待核验','evidence':[ref]}],
                'recurring_problems':[], 'next_steps':[{'action':'核对渲染测试与实际帧率','reason':'样本中记录了测试失败','evidence':[ref]}],
                'unknowns':['仅覆盖已保留的有限片段']}

    def generate(self):
        self.reply = self.findings()
        return self.service.run_once('daily','2026-10-30')

    def test_empty_day_costs_no_model_call(self):
        self.ready()
        result = self.generate()
        self.assertEqual(result['state'],'empty')
        self.assertFalse(self.sessions)
        # The page learns of the empty day from its attempt, not from a report, when the feed says it is settled.
        self.assertEqual(self.service.list(),[])
        self.assertEqual([(a['id'],a['state'],a['date']) for a in self.service.attempts()],[(result['id'],'empty','2026-10-30')])
        self.assertIn({'id':result['id'],'period':'daily','date':'2026-10-30','state':'empty'},
                      [{k:v for k,v in i['data'].items() if k!='seq'} for i in self.server.feed.since(0) if i['event']=='observation_brief'])

    def test_consent_change_or_configuration_change_in_flight_discards_result(self):
        for change in ('consent','configuration'):
            with self.subTest(change=change):
                self.ready(); src = self.segment('seg-'+change)
                self.reply=self.findings(src)
                self.during=(lambda:setattr(self.server,'share_page_text',False)) if change=='consent' else lambda:self.service.configure({'enabled':False})
                with self.assertRaises(ValueError): self.service.run_once('daily','2026-10-30')
                self.assertEqual(self.service.list(),[])
                self.during=lambda:None
                self.server.share_page_text=True; self.service.configure({'enabled':True}); self.service.clear()

    def test_role_boundary_and_temporary_knowledge(self):
        self.ready(); self.segment(); report=self.generate()
        self.server.character='birch'
        self.assertIsNone(self.service.get(report['id']))
        self.assertEqual(self.service.list(),[])
        self.assertEqual(self.c.knowledge(temporary=True).call('knowledge_search',{'sources':['briefs']})['items'],[])
        self.server.character='aster'
        self.assertIsNotNone(self.service.get(report['id']))

    def test_a_brief_whose_source_the_lists_hide_goes_out_nowhere_and_comes_back_as_it_was(self):
        lists = Blacklist(deny_blacklist(self.root / 'blacklist.json'))
        self.ready(); self.server.episodes.blacklist = lists
        self.segment(); report = self.generate()
        ref = {'source_id': self.segment('seg-kept', subject='整理发布说明', date='2026-10-29'), 'quote': '整理发布说明'}
        self.reply = {'observed_details': [{'detail': '整理了一版发布说明', 'evidence': [ref]}], 'recurring_problems': [],
                      'next_steps': [], 'unknowns': []}
        other = self.service.run_once('daily', '2026-10-29')
        shown = self.service.get(report['id'])

        def out():
            items = self.c.knowledge().call('knowledge_search', {'sources': ['briefs'], 'query': '渲染测试'})['items']
            return (self.service.get(report['id']) is not None, [r['id'] for r in self.service.list()],
                    '渲染测试失败线索' in str(items))
        self.assertEqual(out(), (True, [report['id'], other['id']], True))
        lists.add('title_patterns', '渲染测试')
        self.assertEqual(out(), (False, [other['id']], False))
        self.assertEqual(self.db.execute('SELECT state FROM observation_briefs WHERE id=?', (report['id'],)).fetchone(),
                         ('completed',))
        lists.remove('title_patterns', '渲染测试')
        self.assertEqual(self.service.get(report['id']), shown)
        # A source that is gone, not hidden, still drops the brief for a retry to write again.
        with self.db:
            self.db.execute('DELETE FROM episodes WHERE id=?', (self._seg_ids['seg-one'],))
        self.assertIsNone(self.service.get(report['id']))
        self.assertEqual(self.db.execute('SELECT state FROM observation_briefs WHERE id=?', (report['id'],)).fetchone(),
                         ('invalidated',))

    def test_a_listing_reads_a_source_its_briefs_share_once_and_the_next_listing_reads_it_again(self):
        lists = Blacklist(deny_blacklist(self.root / 'blacklist.json'))
        self.ready(); self.server.episodes.blacklist = lists
        self.segment(); report = self.generate()
        columns = 'character_id,period,timezone,start,end,updated_at,state,attempts,body,dependencies,consent_epoch'
        with self.db:
            for n in range(19):
                self.db.execute(f'INSERT INTO observation_briefs(id,date,{columns}) SELECT ?,?,{columns} FROM observation_briefs WHERE id=?',
                                (f'copy-{n}', f'2026-10-{n + 1:02d}', report['id']))
        reads, get = [], self.server.episodes.get
        self.server.episodes.get = lambda ident: (reads.append(ident), get(ident))[1]
        self.assertEqual(len(self.service.list()), 20)
        self.assertEqual(len(reads), 1)
        self.assertEqual([a['state'] for a in self.service.attempts()], ['completed'] * 20)
        self.assertEqual(len(reads), 2)
        lists.add('title_patterns', '渲染测试')
        self.assertEqual(self.service.list(), [])
        lists.remove('title_patterns', '渲染测试')
        self.assertEqual(len(self.service.list()), 20)

    def test_no_run_or_retry_writes_a_brief_whose_source_the_lists_hide_and_it_comes_back_byte_for_byte(self):
        lists = Blacklist(deny_blacklist(self.root / 'blacklist.json'))
        self.ready(); self.server.episodes.blacklist = lists
        self.segment(); report = self.generate()
        row = lambda: self.db.execute('SELECT * FROM observation_briefs WHERE id=?', (report['id'],)).fetchone()
        stored, calls = row(), len(self.sessions)
        lists.add('title_patterns', '渲染测试')
        self.now += 2 * 3600
        self.reply = self.findings()
        self.assertEqual(self.service.run_once('daily', '2026-10-30')['state'], 'disabled')
        self.assertEqual(self.service._run_once('daily', '2026-10-30', manual_retry=True)['state'], 'disabled')
        # Nothing is scheduled, and no read calls it completed while it gives no body.
        self.assertEqual(self.service.request('daily', '2026-10-30', retry=True), {'id': report['id'], 'state': 'disabled'})
        self.assertEqual(self.service.status(report['id'])['state'], 'disabled')
        self.assertEqual([a['state'] for a in self.service.attempts()], ['disabled'])
        self.assertTrue(self.service.worker_lock.acquire(timeout=10)); self.service.worker_lock.release()
        self.assertEqual((row(), len(self.sessions)), (stored, calls))
        lists.remove('title_patterns', '渲染测试')
        self.assertEqual(row(), stored)
        self.assertEqual(self.service.get(report['id']), json.loads(stored[10]))
        self.assertEqual(self.service.status(report['id']), json.loads(stored[10]))
        self.assertEqual([a['state'] for a in self.service.attempts()], ['completed'])
        self.assertEqual(self.service.request('daily', '2026-10-30', retry=True)['state'], 'scheduled')
        self.assertTrue(self.service.worker_lock.acquire(timeout=10)); self.service.worker_lock.release()
        self.assertEqual((row(), len(self.sessions)), (stored, calls))  # the shown brief is not written again

    def test_a_brief_whose_timeline_summary_the_lists_hide_keeps_its_body_and_comes_back(self):
        lists = Blacklist(deny_blacklist(self.root / 'blacklist.json'))
        self.ready()
        # Its own directory: tearDown removes self.root before any cleanup could close the timeline.
        directory = tempfile.TemporaryDirectory(); self.addCleanup(directory.cleanup)
        timeline = self.server.timeline = Timeline(Path(directory.name) / 'timeline.sqlite', lists, clock=lambda: self.now)
        self.addCleanup(timeline.close)
        segment = int(window('daily', '2026-10-30', 'America/New_York')[1]) + 3600
        timeline.ingest([{'ts': segment + 60, 'kind': 'window', 'app': 'Terminal', 'bundle_id': 'com.apple.Terminal',
                          'pid': 7, 'window_id': 1, 'window_title': 'zsh', 'url_host': None, 'target': None,
                          'keys': None, 'text': None, 'tree': None}])
        self.assertTrue(timeline.add_summary(segment, '在终端里调渲染测试，帧率不达标', timeline.revision))
        ref = {'source_id': f'timeline_summary:{segment}', 'quote': '在终端里调渲染测试'}
        self.reply = {'observed_details': [{'detail': '在终端里调过渲染测试', 'evidence': [ref]}],
                      'recurring_problems': [], 'next_steps': [], 'unknowns': []}
        report = self.service.run_once('daily', '2026-10-30')
        row = lambda: self.db.execute('SELECT * FROM observation_briefs WHERE id=?', (report['id'],)).fetchone()
        stored = row()
        self.assertEqual(stored[8], 'completed')
        lists.add('app_names', 'Terminal')
        self.assertIsNone(self.service.get(report['id']))
        self.assertEqual(self.service.list(), [])
        self.assertEqual(row(), stored)
        lists.remove('app_names', 'Terminal')
        self.assertEqual(self.service.get(report['id']), json.loads(stored[10]))

    def test_a_restart_keeps_every_characters_briefs_and_a_privacy_change_across_it_drops_them(self):
        self.ready(); self.segment()
        consent = self.server.consent
        consent.epoch += 1  # a privacy switch changed earlier in the run
        report = self.generate(); self.assertEqual(report['state'],'completed')
        def restart(character='aster'):
            consent.epoch = 1  # the counter is the new process's own
            self.server.character = character
            self.service = ObservationBriefs(self.c, clock=lambda: self.now)
            self.server.character = 'aster'
        restart('birch')
        self.assertEqual(self.service.get(report['id'])['id'],report['id'])
        restart()
        self.assertEqual([r['id'] for r in self.service.list()],[report['id']])
        self.server.share_page_text = False; consent.snapshot()
        restart()
        self.assertEqual(self.service.list(),[])
        self.server.share_page_text = True
        self.assertIsNone(self.service.get(report['id']))

    def test_a_start_that_cannot_read_the_switches_shows_no_brief_from_before_it_and_deletes_none(self):
        self.ready(); self.segment()
        consent = self.server.consent
        report = self.generate(); self.assertEqual(report['state'],'completed')
        stored = lambda: self.db.execute('SELECT state,body FROM observation_briefs WHERE id=?',(report['id'],)).fetchone()  # noqa: E731
        before = stored()
        def restart(unread):
            consent.epoch, consent.unread_at_start = 1, unread  # the new process's own counter, as the old one's was
            self.service = self.c.observation_briefs = ObservationBriefs(self.c, clock=lambda: self.now)
        self.addCleanup(setattr, consent, 'unread_at_start', False)
        restart(True)
        items = self.c.knowledge().call('knowledge_search', {'sources': ['briefs'], 'query': '渲染测试'})['items']
        self.assertEqual((self.service.get(report['id']), self.service.list(), '渲染测试失败线索' in str(items)), (None, [], False))
        self.assertEqual(stored(), before)
        restart(False)
        self.assertEqual([r['id'] for r in self.service.list()], [report['id']])

    def test_a_brief_made_again_after_a_start_that_could_not_read_the_switches_is_shown(self):
        self.ready(); self.segment()
        consent = self.server.consent
        report = self.generate()
        consent.epoch, consent.unread_at_start = 1, True
        self.addCleanup(setattr, consent, 'unread_at_start', False)
        self.service = self.c.observation_briefs = ObservationBriefs(self.c, clock=lambda: self.now)
        self.service.clear()
        again = self.generate()
        self.assertEqual((again['state'], again['id']), ('completed', report['id']))
        self.assertEqual([r['id'] for r in self.service.list()], [report['id']])
        self.assertIsNotNone(self.service.get(report['id']))

    def test_a_damaged_saved_scope_starts_and_keeps_no_brief_it_cannot_vouch_for(self):
        self.ready(); self.segment(); report = self.generate()
        for raw in ('{damaged', '[1]', '["signature", [1]]'):
            with self.subTest(raw=raw):
                with self.db:
                    self.db.execute("UPDATE observation_briefs SET state='completed' WHERE id=?", (report['id'],))
                    self.db.execute("INSERT OR REPLACE INTO memory_settings(key,value) VALUES('observation_brief_scope',?)", (raw,))
                self.service = ObservationBriefs(self.c, clock=lambda: self.now)
                self.assertEqual(self.db.execute('SELECT state FROM observation_briefs WHERE id=?', (report['id'],)).fetchone()[0],
                                 'invalidated')
                self.assertNotEqual(self.server.memory.setting('observation_brief_scope'), raw)

    def test_a_brief_dismissed_while_its_sources_change_stays_dismissed(self):
        self.ready(); self.segment(); report = self.generate(); kept = self.segment('seg-kept', date='2026-10-29')
        self.reply = self.findings(kept); other = self.service.run_once('daily', '2026-10-29')
        invalidate, published = self.service._invalidate, []
        def dismissed_meanwhile(ids):
            self.service.dismiss(report['id']); invalidate(ids)
        with patch.object(self.service, '_invalidate', side_effect=dismissed_meanwhile), \
                patch.object(self.server.feed, 'publish', side_effect=lambda kind, value: published.append(value)):
            self.service.forget_episodes([self._seg_ids['seg-one']])
        states = dict(self.db.execute('SELECT id,state FROM observation_briefs').fetchall())
        self.assertEqual((states[report['id']], states[other['id']]), ('dismissed', 'completed'))
        self.assertNotIn({'id': report['id'], 'state': 'invalidated'}, published)

    def test_quota_refusals_do_not_spend_retries_and_backlog_yields_to_current_period(self):
        self.ready(); self.segment(); latest_src = self.segment('latest', date='2026-10-31')
        self.service.configure({'weekly': False})
        meter = self.c.semantic.usage
        meter.clock = lambda: self.now
        for _ in range(3):
            meter.attempt('observation_brief', 'admitted')
        for _ in range(2):
            with self.assertRaisesRegex(ValueError, 'usage_cap'):
                self.service.run_once('daily', '2026-10-30')
            self.now += 3601
        [old] = self.service.attempts()
        self.assertEqual((old['state'], old['attempts'], old['error_code']), ('failed', 0, 'usage_cap'))
        self.assertEqual(self.db.execute("SELECT counted FROM semantic_attempts WHERE outcome='usage_cap'").fetchall(), [(0,), (0,)])
        self.assertFalse(self.sessions)

        self.now += 86400
        self.service = ObservationBriefs(self.c, clock=lambda: self.now)
        self.assertTrue(self.service.status(old['id'])['automatic_retry'])
        for _ in range(2):
            meter.attempt('observation_brief', 'admitted')
        self.reply = self.findings(latest_src)
        with patch('character_agent.services.observation_briefs.threading.Thread') as thread:
            self.service.tick()
            thread.call_args.kwargs['target']()
            self.now += 61
            thread.reset_mock()
            self.service.tick()
            thread.assert_not_called()
        self.assertEqual(self.service.list()[0]['date'], '2026-10-31')
        self.assertEqual(self.service.status(old['id'])['attempts'], 0)

        self.now += 86400
        self.reply = self.findings()
        with patch('character_agent.services.observation_briefs.threading.Thread') as thread:
            self.service.tick()
            thread.call_args.kwargs['target']()
        self.assertEqual(self.service.get(old['id'])['state'], 'completed')
        self.assertEqual(len(self.sessions), 2)

    def test_weekly_sampling_and_timezone_dst(self):
        self.ready()
        _,lo,hi=window('daily','2026-11-01','America/New_York')
        self.assertEqual(hi-lo,25*3600)
        _,lo,hi=window('daily','2026-03-08','America/New_York')
        self.assertEqual(hi-lo,23*3600)
        self.assertEqual(window('weekly','2026-10-30','America/New_York')[0],'2026-10-26')
        with self.assertRaisesRegex(ValueError,'brief_period_incomplete'): self.service.run_once('daily','2026-10-31')
        with self.assertRaises(ValueError): self.service.configure({'timezone':'bad/timezone'})

    def test_hidden_no_brief_starts_and_shown_it_catches_up(self):
        self.ready(); self.segment(); self.service.configure({'minute': 8*60+45})
        self.now = dt.datetime(2026,10,31,8,45,tzinfo=ZoneInfo('America/New_York')).timestamp()
        self.server.set_avatar(False, 'user')
        with patch('character_agent.services.observation_briefs.threading.Thread') as thread:
            self.service.tick(); thread.assert_not_called()
        self.server.set_avatar(True, 'user'); self.now += 60
        with patch('character_agent.services.observation_briefs.threading.Thread') as thread:
            self.service.tick(); thread.assert_called_once()

    def test_hiding_during_a_due_brief_discards_it_and_starts_no_other(self):
        self.ready(); self.segment(); self.segment('week', date='2026-10-21'); self.reply = self.findings()
        self.during = lambda: self.server.set_avatar(False, 'user')
        with patch('character_agent.services.observation_briefs.threading.Thread') as thread:
            self.service.tick()
            thread.call_args.kwargs['target']()
        self.assertEqual(len(self.sessions), 1)
        self.assertEqual(self.service.list(), [])

    def test_last_source_check_is_atomic_with_report_commit(self):
        self.ready(); self.segment(); self.reply=self.findings()
        original=self.service._dependencies_valid
        def change_after_validation(deps):
            result=original(deps)
            self.db.execute("DELETE FROM episodes WHERE id=?", (self._seg_ids['seg-one'],));self.db.commit()
            return result
        with patch.object(self.service,'_dependencies_valid',side_effect=change_after_validation):
            with self.assertRaisesRegex(ValueError,'brief_sources_changed'): self.service.run_once('daily','2026-10-30')
        self.assertEqual(self.service.list(),[])

    def test_reset_retention_and_privacy_clear_report_data(self):
        self.ready(); self.segment(); self.generate()
        self.c.cancel('context_changed')
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM observation_briefs').fetchone()[0],0)
        self.generate(); self.now+=31*86400; self.service.prune()
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM observation_briefs').fetchone()[0],0)
        lifecycle=DataLifecycle([self.db])
        self.assertIn('observation_briefs',lifecycle.counts())

    def test_a_clear_while_a_brief_reads_its_sources_leaves_no_brief_row(self):
        self.ready(); self.segment(); self.reply=self.findings()
        read=self.service.sources
        def cleared(*args):
            self.service.clear()  # a reset lands between the run's start and its first write
            return read(*args)
        with patch.object(self.service,'sources',side_effect=cleared), suppress(ValueError):  # the stale run may stop
            self.service.run_once('daily','2026-10-30')
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM observation_briefs').fetchone()[0],0)

    def test_quiet_ending_before_commit_does_not_deadlock_memory_lock(self):
        self.ready(); self.segment(); self.reply=self.findings()
        lock=threading.Lock(); self.server.memory.lock=self.service.lock=lock
        checked=self.service._dependencies_valid
        def quiet_ends(deps):
            self.server.quiet_until=self.server.clock()-1
            return checked(deps)
        done=[]
        with patch.object(self.service,'_dependencies_valid',side_effect=quiet_ends):
            worker=threading.Thread(target=lambda:done.append(self.service.run_once('daily','2026-10-30')),daemon=True)
            worker.start(); worker.join(2)
            # Unstick a self-deadlocked worker so tearDown can close the store.
            if worker.is_alive(): lock.release(); worker.join(2)
        self.assertEqual([r['state'] for r in done],['completed'],'run_once hung on memory.lock')

    def test_a_failed_request_insert_releases_the_worker_lock(self):
        self.ready()
        def refuse(*_): raise sqlite3.OperationalError('disk I/O error')
        with patch.object(self.service,'db',SimpleNamespace(execute=refuse)):
            with self.assertRaises(sqlite3.OperationalError): self.service.request('daily','2026-10-30')
        self.assertFalse(self.service.worker_lock.locked())

    def test_without_a_character_nothing_is_requested_or_scheduled(self):
        self.ready()
        self.server.character = None
        with patch('character_agent.services.observation_briefs.threading.Thread') as thread:
            with self.assertRaisesRegex(ValueError, 'no_character'): self.service.request('daily','2026-10-30')
            self.service.tick()
            thread.assert_not_called()
        self.assertFalse(self.service.worker_lock.locked())


if __name__=='__main__': unittest.main()
