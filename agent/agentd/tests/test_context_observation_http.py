"""Context inputs and deletions reach the character agent's observation store only as consent allows."""
import json
from pathlib import Path
import sys
import threading
import time
import unittest
from unittest import mock
from types import SimpleNamespace

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from observation.attention import AttentionStore
from observation.blacklist import Blacklist
from support import deny_blacklist
from brain.egress import EgressPolicy
from character.judge import Judge
from character_agent.integration import CharacterAgentController
from character_agent.services.observation_briefs import ObservationBriefs
from daemon.error_record import ErrorLog
from infra import paths
from personal.episodes import Episodes
from personal.history import History
from personal.memory import Memory
from infra.store import open_store
from sessions.tasks import TaskLedger
import test_server
from test_character_agent_runtime import FakeSession


class ContextObservationHTTPTests(test_server.FeedServerCase):
    request=test_server.SayTest.request

    def setUp(self):
        super().setUp()
        # The scheduled brief starts by the wall clock (09:00 local) and would add rows to the ones a test counts.
        scheduled=mock.patch.object(ObservationBriefs,'tick',lambda briefs:None);scheduled.start();self.addCleanup(scheduled.stop)
        self.root=Path(self.tmp.name)/'context';self.root.mkdir()
        self.db=open_store(self.root/'domain.sqlite');lock=threading.RLock()
        self.server.memory=Memory(self.db,lock=lock);self.server.history=History(self.db,lock=lock, character_id="birch")
        self.server.egress=EgressPolicy();self.server.share_page_text=True;self.server.share_typed_text=True
        self.server.attention=AttentionStore(self.root/'attention.sqlite',Blacklist(deny_blacklist(self.root/'blacklist.json')))
        self.controller=self.server.character_agent=CharacterAgentController(
            self.server,self.root,session_factory=lambda definitions:FakeSession(lambda *args:iter(())))
        self.controller.settings.save({'backend':'codex','runtime_source':'local'})

    def tearDown(self):
        super().tearDown()
        self.server.attention.close();self.db.close()

    def count(self,table):
        return self.db.execute('SELECT COUNT(*) FROM '+table).fetchone()[0]

    def page(self,text='pw'):
        body={'type':'page','ts':time.time(),'url_host':'example.com','title':'Login','text':text,
              'browser_session':'s','tab_id':1}
        return self.request('POST','/context/browser',body,token=test_server.HOOK)

    def test_browser_text_is_kept_only_while_the_attention_store_admits_it(self):
        for flag in ('_secure','_locked_asleep'):
            with self.subTest(flag=flag):
                setattr(self.server.attention,flag,True)
                self.assertEqual(self.page()[0],200)
                self.assertEqual(self.count('observation_frames'),0)
                setattr(self.server.attention,flag,False)
        self.assertEqual(self.page()[0],200)
        self.assertEqual(self.count('observation_frames'),1)

    def test_attention_on_a_closed_store_while_closing_answers_shutting_down_without_an_error(self):
        records=[];errors=self.server.errors;self.server.errors=ErrorLog(records.append)
        self.server.closing=True;self.server.attention.close()
        try:
            beat={'ts':time.time(),'idle_s':0,'front':{'app':'Fixture'}}
            self.assertEqual(self.request('POST','/context/attention',beat),(503,{'error':'shutting_down'}))
            self.assertEqual(records,[])
        finally:
            self.server.closing=False;self.server.errors=errors
            self.server.attention=AttentionStore(self.root/'attention.sqlite',Blacklist(deny_blacklist(self.root/'blacklist.json')))

    def test_attention_delete_takes_the_observed_page_text(self):
        self.assertEqual(self.page('PAGE_SECRET')[0],200)
        self.assertEqual(self.count('observation_frames'),1)
        self.assertEqual(self.request('DELETE','/attention')[0],200)
        self.assertEqual((self.count('observation_frames'),self.count('observation_content')),(0,0))

    def test_observation_delete_takes_the_content_of_the_deleted_frames(self):
        self.assertEqual(self.page('PAGE_SECRET')[0],200)
        self.assertEqual(self.count('observation_content'),1)
        self.assertEqual(self.request('DELETE','/observation?range=15m')[0],200)
        self.assertEqual((self.count('observation_frames'),self.count('observation_content')),(0,0))

    def test_observation_delete_takes_the_screenshots_and_links_of_its_frames_alone_with_awareness_on_or_off(self):
        tables={'observation_frames':'id','observation_content':'hash','observation_input_identity':'observation_id',
                'observation_aliases':'id'}
        for awareness,controller in (('on',self.controller),('off',None)):
            with self.subTest(awareness=awareness):
                self.server.character_agent=controller
                now=self.server.clock()
                with self.db:
                    for table in tables:self.db.execute('DELETE FROM '+table)
                    for sha in ('recent','older','shared'):
                        self.db.execute("INSERT INTO observation_content VALUES(?,'text',x'89504e47',?)",(sha,now-3600))
                    for ident,at,sha in (('f-recent',now-60,'recent'),('f-older',now-3600,'older'),
                                         ('f-shared-recent',now-60,'shared'),('f-shared-older',now-3600,'shared')):
                        self.db.execute("INSERT INTO observation_frames VALUES(?,'birch',?,'screen','k','r',0,'[]','{}',?,NULL)",(ident,at,sha))
                        self.db.execute('INSERT INTO observation_input_identity VALUES(?,?)',('fp-'+ident,ident))
                    self.db.executemany('INSERT INTO observation_aliases VALUES(?,?)',
                                        [('f-recent','f-older'),('f-shared-older','f-older'),('f-older','f-shared-recent')])
                self.assertEqual(self.request('DELETE','/observation?range=15m')[0],200)
                left={table:sorted(row[0] for row in self.db.execute('SELECT '+column+' FROM '+table)) for table,column in tables.items()}
                self.assertEqual(left,{'observation_frames':['f-older','f-shared-older'],'observation_content':['older','shared'],
                                       'observation_input_identity':['f-older','f-shared-older'],
                                       'observation_aliases':['f-shared-older']})
                self.assertEqual(self.db.execute("SELECT image FROM observation_content WHERE hash='shared'").fetchone()[0],b'\x89PNG')

    def observed(self):
        """An hour-old and a minute-old frame, analysis and episode, each episode with its index row and a completed
        report that read it."""
        now=time.time()
        with self.db:
            for name,at in (('old',now-3600),('recent',now-60)):
                self.db.execute("INSERT INTO observation_content VALUES(?,'text',NULL,?)",(name,at))
                self.db.execute("INSERT INTO observation_frames VALUES(?,'birch',?,'screen','k','r',0,'[]','{}',?,NULL)",('f-'+name,at,name))
                self.db.execute("INSERT INTO observation_analyses VALUES(?,'birch',?,'run','{}','[]')",('a-'+name,at))
                episode=self.db.execute("INSERT INTO episodes(start,end,title,description,threads,open_questions,apps,hosts,created_at,"
                    "titles,typed,presence,user_actions,agent_actions,version) VALUES(?,?,?,'d','[]','[]','[]','[]',?,'[]',0,NULL,'[]','[]',1)",
                    (at-60,at,'EPISODE '+name,at)).lastrowid
                self.db.execute('INSERT INTO episodes_fts(rowid,body) VALUES(?,?)',(episode,'episode '+name))
                read=[{'kind':'episode','id':str(episode),'stored_hash':self.controller.observation_briefs._stored_hash('episode',episode)}]
                self.db.execute("INSERT INTO observation_briefs VALUES(?,'birch','daily','2026-12-22','UTC',?,?,?,'completed',1,?,?,0)",
                                ('b-'+name,at-60,at,at,'REPORT '+name,json.dumps(read)))

    def left(self):
        rows=lambda sql:[tuple(row) if len(row)>1 else row[0] for row in self.db.execute(sql)]  # noqa: E731
        return {'frames':rows('SELECT id FROM observation_frames ORDER BY id'),'analyses':rows('SELECT id FROM observation_analyses ORDER BY id'),
                'episodes':rows('SELECT title FROM episodes ORDER BY id'),'index':rows('SELECT body FROM episodes_fts ORDER BY rowid'),
                'reports':rows('SELECT id,body FROM observation_briefs ORDER BY id')}

    ALL_OBSERVED={'frames':['f-old','f-recent'],'analyses':['a-old','a-recent'],'episodes':['EPISODE old','EPISODE recent'],
                  'index':['episode old','episode recent'],'reports':[('b-old','REPORT old'),('b-recent','REPORT recent')]}
    OLD_OBSERVED={'frames':['f-old'],'analyses':['a-old'],'episodes':['EPISODE old'],'index':['episode old'],
                  'reports':[('b-old','REPORT old'),('b-recent',None)]}
    NOTHING_OBSERVED={'frames':[],'analyses':[],'episodes':[],'index':[],'reports':[]}
    RUNS=('old-reader','recent-reader','recent-plain','last-line')

    def stored_runs(self):
        """Runs that ended an hour ago or just now, that read observations or not, each with its words and a task they
        named; the hour-old one that read none was the last main line, made with the activity."""
        self.server.tasks=TaskLedger(self.db,lock=self.server.memory.lock)
        store,now=self.controller.store,time.time()
        seen=[{'source':'observations','id':'f-x','version':1,'hash':''}]
        for ident,ended,used in (('old-reader',now-3600,seen),('recent-reader',now,seen),('recent-plain',now,[]),('last-line',now-3600,[])):
            self.server.tasks.create('task-'+ident,'character',str(self.root),'TITLE '+ident,'workspace_write')
            store.begin(ident,'c'*32,'birch',0)
            store.item({'run_id':ident,'item_id':'said','seq':1,'kind':'assistant_text','status':'completed','summary':'SAID '+ident,'text':'SAID '+ident})
            store.finish(ident,'completed',task_id='task-'+ident,dependencies=used)
            with store.lock:
                store.db.execute('UPDATE character_runs SET ended_at=? WHERE run_id=?',(ended,ident));store.db.commit()
        self.server._line_context={threading.Event():('last-line',{'activity'})}

    def runs(self, *taken):
        """run -> (its words, its task's title), and what they are with every run but taken kept."""
        got={ident:(''.join(item['text'] for item in self.controller.store.items(ident)),self.server.tasks.get('task-'+ident)['title'])
             for ident in self.RUNS}
        return got,{ident:('','') if ident in taken else ('SAID '+ident,'TITLE '+ident) for ident in self.RUNS}

    def test_deleting_the_last_minutes_takes_back_only_what_was_seen_in_them_and_the_runs_since_that_read_it(self):
        self.server.episodes=Episodes(self.db,lock=self.server.memory.lock)
        self.observed();self.stored_runs()
        self.assertEqual(self.request('DELETE','/observation?range=15m')[0],200)
        self.assertEqual(self.left(),self.OLD_OBSERVED)
        # The last line ended before the span: what it was made from is older than what went.
        self.assertEqual(*self.runs('recent-reader'))

    def test_clearing_all_observations_takes_back_every_run_that_read_one_or_used_the_scene(self):
        self.server.episodes=Episodes(self.db,lock=self.server.memory.lock)
        self.observed();self.stored_runs()
        self.assertEqual(self.request('DELETE','/attention')[0],200)
        self.assertEqual(self.left(),self.NOTHING_OBSERVED)
        self.assertEqual(*self.runs('old-reader','recent-reader','last-line'))

    def test_a_correction_or_a_cleared_selection_ends_the_line_that_used_it_and_keeps_what_was_stored(self):
        self.server.episodes=Episodes(self.db,lock=self.server.memory.lock)
        self.observed();self.stored_runs()
        self.assertEqual(self.request('DELETE','/context/items/selection')[0],200)
        self.assertEqual(self.left(),self.ALL_OBSERVED)
        self.assertEqual(*self.runs())
        self.assertEqual(self.request('PUT','/context/activity',{'activity':None})[0],200)
        self.assertEqual(self.left(),self.ALL_OBSERVED)
        self.assertEqual(*self.runs('last-line'))

    def test_with_the_features_that_read_them_off_deleting_observations_takes_their_episodes_index_and_reports(self):
        briefs=self.controller.observation_briefs
        for case in ('services off','no controller'):
            with self.subTest(case):
                with self.db:
                    for table in ('observation_content','observation_frames','observation_analyses','episodes','episodes_fts','observation_briefs'):
                        self.db.execute('DELETE FROM '+table)
                self.server.character_agent,self.controller.observation_briefs=self.controller,briefs;self.observed()
                self.server.episodes=self.controller.observations=self.controller.observation_briefs=None
                if case=='no controller':self.server.character_agent=None
                self.assertEqual(self.request('DELETE','/observation?range=15m')[0],200)
                self.assertEqual(self.left(),self.OLD_OBSERVED)
                self.assertEqual(self.request('DELETE','/attention')[0],200)
                self.assertEqual(self.left(),self.NOTHING_OBSERVED)

    def test_with_the_daily_brief_off_deleting_the_last_minutes_takes_the_reports_that_read_their_summaries(self):
        from observation.timeline import SEGMENT_S, Timeline
        timeline=self.server.timeline=Timeline(self.root/'timeline.sqlite',self.server.attention.blacklist)
        self.addCleanup(timeline.close);self.addCleanup(setattr,self.server,'timeline',None)
        for case in ('services off','no controller'):
            with self.subTest(case):
                self.server.character_agent=None if case=='no controller' else self.controller
                self.controller.observation_briefs=None
                now=time.time()
                with self.db:
                    self.db.execute('DELETE FROM observation_briefs')
                    for name,at in (('old',now-3600),('recent',now-60)):
                        segment=int(at//SEGMENT_S*SEGMENT_S)
                        self.assertTrue(timeline.add_summary(segment,'SUMMARY '+name,timeline.revision))
                        read=[{'kind':'timeline_summary','id':str(segment),'stored_hash':'h'}]
                        self.db.execute("INSERT INTO observation_briefs VALUES(?,'birch','daily','2026-12-22','UTC',?,?,?,'completed',1,?,?,0)",
                                        ('b-'+name,at-60,at,at,'REPORT '+name,json.dumps(read)))
                self.assertEqual(self.request('DELETE','/observation?range=15m')[0],200)
                self.assertEqual(self.left()['reports'],[('b-old','REPORT old'),('b-recent',None)])

    def test_with_no_character_agent_deleting_observations_takes_back_the_runs_that_read_them(self):
        self.stored_runs()
        with self.db:
            self.db.execute("INSERT INTO memory_agent_runs VALUES('memory-run','codex','native','birch',?,NULL,'completed','v1','digest','{\"evidence\":\"SEEN\"}',NULL)",(time.time(),))
        self.server.character_agent,self.server.state_dir=None,self.root
        self.assertEqual(self.request('DELETE','/observation?range=15m')[0],200)
        self.assertEqual(*self.runs('recent-reader'))
        self.assertEqual(self.db.execute('SELECT detail FROM memory_agent_runs').fetchall(),[(None,)])
        self.assertEqual(self.request('DELETE','/attention')[0],200)
        self.assertEqual(*self.runs('old-reader','recent-reader','last-line'))

    def test_deleting_observations_takes_the_window_titles_the_judges_logged(self):
        self.server.state_dir=self.root
        logs=(paths.capture_judge_log(self.root),paths.proactive_judge_log(self.root))
        now=time.time()
        def write():
            for path in logs:
                path.write_text(''.join(json.dumps({'ts':at,'state':{'front':{'title':title}}})+'\n'
                                        for at,title in ((now-3600,'OLD TITLE'),(now-60,'RECENT TITLE'))),encoding='utf-8')
        read=lambda:[path.read_text(encoding='utf-8') for path in logs]  # noqa: E731
        write()
        self.assertEqual(self.request('DELETE','/observation?range=15m')[0],200)
        for text in read():
            self.assertIn('OLD TITLE',text);self.assertNotIn('RECENT TITLE',text)
        write()
        self.assertEqual(self.request('DELETE','/attention')[0],200)
        self.assertEqual(read(),['',''])
        # A judge that runs empties its own log.
        write();self.server.proactive=SimpleNamespace(judge=Judge(None,logs[1]))
        try:
            self.assertEqual(self.request('DELETE','/attention')[0],200)
        finally:
            self.server.proactive=None
        self.assertEqual(read(),['',''])


if __name__=='__main__':unittest.main()
