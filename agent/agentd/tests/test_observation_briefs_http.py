"""Real HTTP routing, UI-token boundary and asynchronous report generation."""
import datetime as dt
import json
from pathlib import Path
import sys
import threading
from unittest.mock import Mock, patch
from zoneinfo import ZoneInfo

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from brain.egress import EgressPolicy
from character_agent.integration import CharacterAgentController
from infra.canonical_json import dump
from character_agent.services.observation_briefs import window
from personal.episodes import Episodes
from personal.history import History
from personal.memory import Memory
from infra.store import open_store
from support import HANG, add_episode, wait_for
import test_server
from test_character_agent_runtime import FakeSession


class BriefHTTPFixture(test_server.FeedServerCase):
    request = test_server.ServerTest.request

    def setUp(self):
        super().setUp()
        self.port=self.server.server_port
        self.root=Path(self.tmp.name)/'briefs'; self.root.mkdir()
        self.db=open_store(self.root/'domain.sqlite'); lock=threading.RLock()
        self.server.memory=Memory(self.db,lock=lock); self.server.history=History(self.db,lock=lock, character_id="birch")
        self.server.episodes=Episodes(self.db,lock=lock); self.server.egress=EgressPolicy()
        self.server.share_page_text=True; self.server.share_typed_text=True
        self.started=threading.Event(); self.release=threading.Event()
        def factory(definitions):
            def script(session,prompt,options):
                source=json.loads(prompt)['evidence']['sources'][0]
                self.started.set(); self.release.wait(HANG)
                value={'observed_details':[{'detail':'出现测试失败线索','evidence':[{'source_id':source['source_id'],'quote':'渲染测试失败'}]}],
                       'recurring_problems':[],'next_steps':[],'unknowns':['结果待核验']}
                yield {'type':'result','success':True,'final_text':dump(value),'model':'fixture'}
            return FakeSession(script)
        self.c=CharacterAgentController(self.server,self.root,session_factory=factory)
        self.c.settings.save({'backend':'codex','runtime_source':'local'})
        self.service=self.c.observation_briefs
        # Set up manual generation before the ticker can start an automatic report on the system clock.
        self.service.configure({'timezone':'America/New_York','daily':False,'weekly':False})
        self.service.clock=lambda:dt.datetime(2026,10,31,2,tzinfo=ZoneInfo('America/New_York')).timestamp()
        # The run journal purges runs older than 30 days by its own clock; the fixture's runs are on 10-29 and 10-30.
        self.c.memory_journal.clock=self.service.clock
        start=window('daily','2026-10-30','America/New_York')[1]+3600
        run='fixture-episode-run'
        self.db.execute("INSERT INTO memory_agent_runs(run_id,backend,model,character_id,started_at,state,prompt_version,input_sha256) VALUES(?,?,?,?,?,'completed','fixture','fixture')",
            (run,'codex','fixture',self.server.character,start))
        self.db.commit()
        self.episode_id=add_episode(self.server.episodes,start,start+120,'渲染测试失败','渲染测试失败，需要核验',run_id=run)
        self.server.character_agent=self.c

    def tearDown(self):
        self.release.set()
        self.assertTrue(self.service.worker_lock.acquire(timeout=HANG))
        self.service.worker_lock.release()
        super().tearDown()
        self.db.close()


class BriefHTTPTests(BriefHTTPFixture):
    def test_generate_responds_before_inference_and_can_be_polled_and_dismissed(self):
        code,queued=self.request('POST','/observation/briefs',{'period':'daily','date':'2026-10-30'})
        self.assertEqual(code,202,queued); self.assertTrue(self.started.wait(HANG))
        path='/observation/briefs/'+queued['id']
        self.assertEqual(self.request('GET',path)[1]['state'],'running')
        self.assertEqual(self.request('POST','/observation/briefs',{'date':'2026-10-30'})[0],409)
        self.release.set()
        self.assertTrue(wait_for(lambda: self.request('GET',path)[1]['state']=='completed',timeout=HANG))
        self.assertEqual(len(self.request('GET','/observation/briefs')[1]['reports']),1)
        self.assertEqual(self.request('DELETE',path)[0],200)
        self.assertEqual(self.request('GET',path)[1]['state'],'dismissed')

    def test_source_delete_clears_persisted_report_without_any_memory_fact(self):
        self.release.set();self.service.run_once('daily','2026-10-30')
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM facts').fetchone()[0],0)
        self.db.execute('DELETE FROM episodes WHERE id=?', (self.episode_id,)); self.db.commit()
        self.assertEqual(self.request('GET','/observation/briefs')[1]['reports'],[])
        self.assertIsNone(self.db.execute('SELECT body FROM observation_briefs').fetchone()[0])

    def test_episode_edits_and_deletes_invalidate_only_the_briefs_that_read_the_episode(self):
        self.release.set()
        def episode(date):
            start=window('daily',date,'America/New_York')[1]+3600;run='run-'+date
            self.db.execute("INSERT INTO memory_agent_runs(run_id,backend,model,character_id,started_at,state,prompt_version,input_sha256) VALUES(?,?,?,?,?,'completed','fixture','fixture')",
                (run,'codex','fixture',self.server.character,start))
            self.db.commit()
            return add_episode(self.server.episodes,start,start+120,'渲染测试失败','渲染测试失败，需要核验',run_id=run)
        other,unread=episode('2026-10-29'),episode('2026-10-24')
        first,second=(self.service.run_once('daily',date)['id'] for date in ('2026-10-30','2026-10-29'))
        states=lambda:dict(self.db.execute('SELECT id,state FROM observation_briefs').fetchall())  # noqa: E731
        def edit(ident):
            with self.server.episodes.lock:
                self.server.episodes.db.execute('UPDATE episodes SET title=?,description=?,edited=1 WHERE id=?',('改过的标题','渲染测试失败，改过的描述',ident))
                self.server.episodes.db.commit()
            self.c.observation_briefs.forget_episodes([ident])
        edit(unread)
        self.assertEqual(states(),{first:'completed',second:'completed'})
        edit(self.episode_id)
        self.assertEqual(states(),{first:'invalidated',second:'completed'})
        self.assertEqual(self.request('DELETE',f'/episodes/{other}')[0],200)
        self.assertEqual(states(),{first:'invalidated',second:'invalidated'})
        self.assertIsNone(self.db.execute('SELECT body FROM observation_briefs WHERE id=?',(first,)).fetchone()[0])
        self.assertTrue(next(a for a in self.service.attempts() if a['id']==first)['can_retry'])
        self.assertEqual(self.request('POST','/observation/briefs',{'period':'daily','date':'2026-10-30','retry':True})[0],202)
        self.assertTrue(wait_for(lambda: states()[first]=='completed',timeout=HANG))

    def two_reports(self):
        """Finished reports of 10-30, from self.episode_id, and of 10-29; returns their ids."""
        self.release.set()
        start=window('daily','2026-10-29','America/New_York')[1]+3600
        self.db.execute("INSERT INTO memory_agent_runs(run_id,backend,model,character_id,started_at,state,prompt_version,input_sha256) VALUES('run-29','codex','fixture',?,?,'completed','fixture','fixture')",
            (self.server.character,start))
        self.db.commit()
        add_episode(self.server.episodes,start,start+120,'渲染测试失败','渲染测试失败，需要核验',run_id='run-29')
        return [self.service.run_once('daily',date)['id'] for date in ('2026-10-30','2026-10-29')]

    def states(self):
        return dict(self.db.execute('SELECT id,state FROM observation_briefs').fetchall())

    def test_deleting_recent_observation_takes_only_the_reports_that_read_it(self):
        read,older=self.two_reports()
        self.server.attention=Mock(delete_since=Mock(return_value=(0,0)))
        end=window('daily','2026-10-30','America/New_York')[1]+3720
        with patch.object(self.server,'clock',lambda:end+60):
            self.assertEqual(self.request('DELETE','/observation?range=15m')[0],200)
        self.assertEqual(self.states(),{read:'invalidated',older:'completed'})
        self.assertIsNone(self.db.execute('SELECT body FROM observation_briefs WHERE id=?',(read,)).fetchone()[0])
        self.assertEqual([r['id'] for r in self.service.list()],[older])

    def test_evidence_of_a_trimmed_run_detail_is_expired(self):
        for detail in ({'request':''},{'request':'{'},{}):
            with self.subTest(detail=detail), patch.object(self.c,'memory_run_details',return_value={'detail':{**detail,'response':'x'}}):
                self.assertEqual(self.request('GET',f'/episodes/{self.episode_id}/evidence'),(410,{'error':'evidence_expired'}))
