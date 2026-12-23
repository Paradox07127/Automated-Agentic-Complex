"""Product stores + selected adapter + evidence, lifecycle and budget boundaries."""
import datetime as dt
import os
import threading
import unittest
from unittest.mock import patch
from zoneinfo import ZoneInfo

from support import add_episode, deny_blacklist
from character_agent.services.observation_briefs import ObservationBriefs, window
from infra.store import DataLifecycle
from observation.blacklist import Blacklist
import test_character_agent_semantic as semantic_fixture


class BriefTests(unittest.TestCase):
    setUp = semantic_fixture.SemanticTests.setUp
    tearDown = semantic_fixture.SemanticTests.tearDown
    factory = semantic_fixture.SemanticTests.factory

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
                self.during=(lambda:setattr(self.server,'share_page_text',False)) if change=='consent' else lambda:self.service.configure({'minute':0})
                with self.assertRaises(ValueError): self.service.run_once('daily','2026-10-30')
                self.assertEqual(self.service.list(),[])
                self.during=lambda:None
                self.server.share_page_text=True; self.service.clear()

    def test_only_the_weekly_switch_stops_a_period_and_older_stored_switches_do_not(self):
        self.ready(); self.segment(); self.reply = self.findings()
        self.server.memory.set_setting('observation_brief_settings',
                                       '{"enabled": false, "daily": false, "weekly": false, "minute": 0, "timezone": null}')
        self.service.tick()
        self.assertTrue(self.service.worker_lock.acquire(timeout=10)); self.service.worker_lock.release()
        self.assertEqual([(a['period'],a['date'],a['state']) for a in self.service.attempts()],[('daily','2026-10-30','completed')])

    def test_a_brief_due_under_do_not_disturb_is_written_once_that_ends_the_next_morning(self):
        self.ready(); self.segment(); self.reply = self.findings()
        self.service.configure({'minute': 23*60, 'weekly': False})
        at = lambda day, hour: dt.datetime(2026,*day,hour,tzinfo=ZoneInfo('America/New_York')).timestamp()  # noqa: E731
        self.server.clock = lambda: self.now
        self.server.quiet_until = at((11,1),8)
        for self.now in (at((10,31),23), at((11,1),3)):
            self.service.tick()
            self.assertFalse(self.service.worker_lock.locked() or self.sessions)
        self.now = at((11,1),8)
        self.service.tick()
        self.assertTrue(self.service.worker_lock.acquire(timeout=10)); self.service.worker_lock.release()
        self.assertEqual([(a['date'],a['state']) for a in self.service.attempts()],[('2026-10-30','completed')])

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

    def test_reset_retention_and_privacy_clear_report_data(self):
        self.ready(); self.segment(); self.generate()
        self.c.cancel('context_changed')
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM observation_briefs').fetchone()[0],0)
        self.generate(); self.now+=31*86400; self.service.prune()
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM observation_briefs').fetchone()[0],0)
        lifecycle=DataLifecycle([self.db])
        self.assertIn('observation_briefs',lifecycle.counts())

    def test_quiet_ending_before_commit_does_not_deadlock_memory_lock(self):
        self.ready(); self.segment(); self.reply=self.findings()
        lock=threading.Lock(); self.server.memory.lock=self.service.lock=lock
        checked=self.service._sources_now
        def quiet_ends(*args):
            self.server.quiet_until=self.server.clock()-1
            return checked(*args)
        done=[]
        with patch.object(self.service,'_sources_now',side_effect=quiet_ends):
            worker=threading.Thread(target=lambda:done.append(self.service.run_once('daily','2026-10-30')),daemon=True)
            worker.start(); worker.join(2)
            # Unstick a self-deadlocked worker so tearDown can close the store.
            if worker.is_alive(): lock.release(); worker.join(2)
        self.assertEqual([r['state'] for r in done],['completed'],'run_once hung on memory.lock')
