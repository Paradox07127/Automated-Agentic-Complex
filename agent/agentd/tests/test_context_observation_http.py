"""Context inputs and deletions reach the character agent's observation store only as consent allows."""
import json
from pathlib import Path
import sys
import time
import unittest

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from observation.attention import AttentionStore
from observation.blacklist import Blacklist
from observation.capture import CaptureManager
from observation.privacy import scope_signature
from support import budget_store, enable_plugins, open_timeline, give_stores, typed
from brain.egress import EgressPolicy
from character_agent.integration import CharacterAgentController
from character_agent.services.observation import ObservationService
from daemon.line import Line
from daemon.start_observation import startup_privacy
from personal.episodes import Episodes
from sessions.events import normalize_claude
from sessions.tasks import TaskLedger
import test_server
from test_character_agent_runtime import FakeSession


class ContextObservationHTTPTests(test_server.FeedServerCase):
    request=test_server.SayTest.request

    def setUp(self):
        super().setUp()
        self.root=Path(self.tmp.name)/'context';self.root.mkdir()
        self.db=give_stores(self,self.server,self.root)
        self.server.egress=EgressPolicy();self.server.share_screen_text=True;self.server.share_typed_text=True
        self.server.attention=AttentionStore(self.root/'attention.sqlite',Blacklist(self.root/'blacklist.json'))
        self.controller=self.server.character_agent=CharacterAgentController(
            self.server,self.root,session_factory=lambda definitions:FakeSession(lambda *args:iter(())))
        self.controller.settings.save({'backend':'codex','runtime_source':'local'})

    def tearDown(self):
        super().tearDown()
        self.server.attention.close();self.db.close()

    def share(self,**on):
        """config.json as the user left it: typed text and the text on screen on, everything else as on says."""
        self.server.privacy_config=self.root/'config.json'
        self.server.privacy_config.write_text(json.dumps({'share_screen_text':True,'share_typed_text':True,'share_agent_sessions':True}
            |{'share_'+kind:value for kind,value in on.items()}),encoding='utf-8')

    def test_input_that_arrives_before_an_unreadable_config_is_read_again_does_not_save_a_picture_whose_switch_went_off(self):
        enable_plugins(self,'screen_awareness')
        server,db=self.server,self.server.activity_db
        open_timeline(self,self.root/'timeline.sqlite',server.attention.blacklist,server)
        self.share();server.privacy_config.unlink()
        server.memory.set_setting('observation_permission_signature',scope_signature({'typed_text','screenshots'}))
        with db: db.execute("INSERT INTO observation_frames VALUES('f','birch',1,'[]','k','{}','h',x'89')")
        startup_privacy(server)
        self.assertEqual(self.request('POST','/context/timeline',{'records':[typed(time.time())]}),(200,{'stored':1,'dropped':0}))
        self.share(screenshots=False);server.sync_privacy()
        self.assertEqual(db.execute('SELECT COUNT(*) FROM observation_frames').fetchone()[0],0)

    def test_a_task_goes_on_after_what_it_read_aged_out_but_not_after_it_was_deleted_excluded_or_its_switch_went_off(self):
        enable_plugins(self,'screen_awareness','coding_sessions')
        server=self.server;server.share_agent_sessions=True;self.share()
        timeline=open_timeline(self,self.root/'timeline.sqlite',server.attention.blacklist,server)
        server.capture=CaptureManager(server.feed,server.attention.blacklist,lambda:None,budget_store(self),vision=object())
        clock=lambda:now+self.later  # noqa: E731
        self.controller.observations=ObservationService(self.controller,clock=clock)
        exclude=lambda delete:lambda:self.assertEqual(self.request('POST','/blacklist',  # noqa: E731
            {'field':'app_names','value':'Mail','delete_existing':delete})[0],200)
        def cleared(): timeline.clear()
        def switched_off(): self.share(typed_text=False);server.sync_privacy()
        def off_and_on():  # each while agentd did not run
            for on in (False,True):
                self.share(typed_text=on);server.consent.snapshot();server.consent.revoked.clear();startup_privacy(server)
        for name,happens,after,goes_on in (('aged out',None,72,True),('still there',None,23,True),('gone early',cleared,23,False),
                ('excluded',exclude(False),72,False),('excluded and deleted',exclude(True),72,False),
                ('switched off',switched_off,72,False),('off and on',off_and_on,72,False)):
            with self.subTest(name):
                now,self.later=time.time(),0;self.share();server.sync_privacy()
                server.attention.blacklist.remove('app_names','Mail')
                server.memory.set_setting('observations_forgotten_at',None)
                timeline.ingest([typed(now,'dear all',app='Mail',bundle_id=None)],live=False)
                body={'session_id':'s','hook_event_name':'UserPromptSubmit','prompt':'go'}
                server.record_agent_event(normalize_claude(body),body)
                knowledge=self.controller.knowledge()
                for prefix,db,table in (('rec-',timeline.db,'timeline'),('hook-',server.activity_db,'coding_entries')):
                    ident=prefix+str(db.execute('SELECT MAX(id) FROM '+table).fetchone()[0])
                    self.assertNotIn('error',knowledge.call('knowledge_read',{'source':'observations','id':ident}))
                waiting=json.loads(json.dumps(knowledge.dependencies()))  # as the checkpoint keeps them
                self.later=3600
                if happens: happens()
                self.later=after*3600
                timeline.expire(clock());server.coding.expire(clock())
                self.assertEqual(self.controller.knowledge().valid(waiting),goes_on)

    def test_the_words_of_what_she_did_in_a_window_go_with_what_was_seen_and_with_the_history(self):
        enable_plugins(self,'screen_awareness');self.share()
        server,store=self.server,self.controller.store
        open_timeline(self,self.root/'timeline.sqlite',server.attention.blacklist,server)
        server.capture=CaptureManager(server.feed,server.attention.blacklist,lambda:None,budget_store(self),vision=object())
        exclude=lambda field,value:('POST','/blacklist',{'field':field,'value':value,'delete_existing':True})  # noqa: E731
        for controller in (self.controller,None):
            for n,(method,path,*body) in enumerate((exclude('app_names','Mail'),exclude('titles','工资'),('DELETE','/observation?range=today'),('DELETE','/observation?range=15m'),
                    ('DELETE','/attention'),('DELETE','/memory?scope=history'),('DELETE','/memory?scope=all'))):
                with self.subTest(path,body=body,character_agent=controller is not None):
                    server.character_agent=controller
                    for state in ('done','lost','refused'):
                        run=f'{state} {n} {controller is None}'
                        store.begin(run,server.history.conversations.active,'birch',1,None);store.finish(run,'completed')
                        self.controller.tools.ledger.note(run,state,{'way':'press','effect':'send','window':'工资 - 邮件','name':'发送','part':'给老板','typed':4,'at':1.0})
                    self.assertEqual(self.request(method,path,*body)[0],200)
                    kept=store.db.execute('SELECT receipt FROM character_effects').fetchall()
                    said=[json.loads(act) for act, in kept]
                    self.assertFalse([word for word in ('工资','发送','老板') if word in str(said)],said)

    def test_observation_delete_takes_the_pictures_and_session_steps_of_that_time_alone_with_awareness_on_or_off(self):
        db=self.server.activity_db
        for awareness,controller in (('on',self.controller),('off',None)):
            with self.subTest(awareness=awareness):
                self.server.character_agent=controller
                now=self.server.clock()
                with db:
                    db.execute('DELETE FROM observation_frames');db.execute('DELETE FROM coding_entries')
                    for ident,at in (('f-recent',now-60),('f-older',now-3600)):
                        db.execute("INSERT INTO observation_frames VALUES(?,'birch',?,'[]','k','{}','h',x'89504e47')",(ident,at))
                        db.execute("INSERT INTO coding_entries(character_id,at,agent,session,role,text) VALUES('birch',?,'claude','s','stop',?)",(at,ident))
                self.assertEqual(self.request('DELETE','/observation?range=15m')[0],200)
                self.assertEqual(db.execute('SELECT id,image FROM observation_frames').fetchall(),[('f-older',b'\x89PNG')])
                self.assertEqual(db.execute('SELECT text FROM coding_entries').fetchall(),[('f-older',)])

    def observed(self):
        """An hour-old and a minute-old frame, analysis and episode, each episode with its index row and a completed
        report that read it."""
        now=time.time()
        with self.db,self.server.activity_db:
            for name,at in (('old',now-3600),('recent',now-60)):
                self.server.activity_db.execute("INSERT INTO observation_frames VALUES(?,'birch',?,'[]','k','{}',?,x'89')",('f-'+name,at,name))
                self.server.activity_db.execute("INSERT INTO observation_analyses VALUES(?,'birch',?,'run','{}','[]')",('a-'+name,at))
                episode=self.db.execute("INSERT INTO episodes(start,end,title,description,threads,open_questions,apps,hosts,created_at,"
                    "titles,typed,presence,user_actions,agent_actions,version) VALUES(?,?,?,'d','[]','[]','[]','[]',?,'[]',0,NULL,'[]','[]',1)",
                    (at-60,at,'EPISODE '+name,at)).lastrowid
                self.db.execute('INSERT INTO episodes_fts(rowid,body) VALUES(?,?)',(episode,'episode '+name))
                self.report(name,f'episode:{episode}')

    def report(self,name,source):
        """A day's report made from source."""
        self.db.execute("INSERT INTO day_summaries VALUES(?,'birch','day',?,'',?,'{}','',0,?,'[]','completed',NULL,NULL,?)",
                        ('birch-day-'+name,name,'REPORT '+name,json.dumps([source]),time.time()))

    def left(self):
        rows=lambda sql,db=self.db:[tuple(row) if len(row)>1 else row[0] for row in db.execute(sql)]  # noqa: E731
        return {'frames':rows('SELECT id FROM observation_frames ORDER BY id',self.server.activity_db),
                'analyses':rows('SELECT id FROM observation_analyses ORDER BY id',self.server.activity_db),
                'episodes':rows('SELECT title FROM episodes ORDER BY id'),'index':rows('SELECT body FROM episodes_fts ORDER BY rowid'),
                'reports':rows('SELECT headline FROM day_summaries ORDER BY id')}

    def on_disk(self, *words):
        """The words a store's file or its -wal still holds."""
        return [(word,path.name) for path in self.root.rglob('*.sqlite*') for word in words if word.encode() in path.read_bytes()]

    OLD_OBSERVED={'frames':['f-old'],'analyses':['a-old'],'episodes':['EPISODE old'],'index':['episode old'],
                  'reports':['REPORT old']}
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
            store.begin(ident,'conversation','birch',0)
            store.item({'run_id':ident,'item_id':'said','seq':1,'kind':'assistant_text','status':'completed','summary':'SAID '+ident,'text':'SAID '+ident})
            store.finish(ident,'completed',task_id='task-'+ident,dependencies=used)
            with store.lock:
                store.db.execute('UPDATE character_runs SET ended_at=? WHERE run_id=?',(ended,ident));store.db.commit()
        self.server._last_delivered=line=Line(self.server,'last-line')
        line.kinds={'activity'}

    def runs(self, *taken):
        """run -> (its words, its task's title), and what they are with every run but taken kept."""
        got={ident:(''.join(item['text'] for item in self.controller.store.items(ident)),self.server.tasks.get('task-'+ident)['title'])
             for ident in self.RUNS}
        return got,{ident:('','') if ident in taken else ('SAID '+ident,'TITLE '+ident) for ident in self.RUNS}

    def test_deleting_observations_takes_their_episodes_index_and_reports_with_the_features_that_read_them_on_or_off(self):
        for case in ('on','services off','no controller'):
            with self.subTest(case):
                self.server.character_agent=self.controller;self.observed()
                self.server.episodes=Episodes(self.db,lock=self.server.memory.lock)
                if case!='on':self.controller.observations=None
                if case=='no controller':self.server.character_agent=None
                self.assertEqual(self.request('DELETE','/observation?range=15m')[0],200)
                self.assertEqual(self.left(),self.OLD_OBSERVED)
                self.assertEqual(self.on_disk('EPISODE recent','REPORT recent'),[])
                self.report('screen','tl-1')
                self.assertEqual(self.request('DELETE','/attention')[0],200)
                self.assertEqual(self.left(),self.NOTHING_OBSERVED)
                self.assertEqual(self.on_disk('EPISODE old','REPORT old','REPORT screen'),[])

    def test_with_the_daily_brief_off_deleting_the_last_minutes_takes_the_reports_that_read_their_summaries(self):
        from observation.timeline import SEGMENT_S
        timeline=open_timeline(self,self.root/'timeline.sqlite',self.server.attention.blacklist,self.server)
        self.addCleanup(setattr,self.server,'timeline',None)
        for case in ('services off','no controller'):
            with self.subTest(case):
                self.server.character_agent=None if case=='no controller' else self.controller
                now=time.time()
                with self.db:
                    self.db.execute('DELETE FROM day_summaries')
                    for name,at in (('old',now-3600),('recent',now-60)):
                        segment=int(at//SEGMENT_S*SEGMENT_S)
                        self.assertTrue(timeline.add_summary(segment,'SUMMARY '+name,timeline.revision))
                        self.report(name,f'tl-{segment}')
                self.assertEqual(self.request('DELETE','/observation?range=15m')[0],200)
                self.assertEqual(self.left()['reports'],['REPORT old'])

    def test_deleting_observations_takes_back_the_runs_that_read_them_with_the_character_agent_on_or_off(self):
        self.stored_runs()
        store=self.controller.store
        store.begin('memory-run','semantic','birch',0,purpose='memory_extract')
        store.keep_detail('memory-run',{'user_input':'SEEN','proposals':[],'sources':[]},lambda:True)
        self.server.state_dir=self.root
        # The last line ended before the span: what it was made from is older than what went.
        self.assertEqual(self.request('DELETE','/observation?range=15m')[0],200)
        self.assertEqual(*self.runs('recent-reader'))
        self.server.character_agent=None
        self.assertEqual(self.request('DELETE','/observation?range=15m')[0],200)
        self.assertEqual(*self.runs('recent-reader'))
        self.assertIsNone(store.detail('memory-run')['detail'])
        self.assertEqual(self.request('DELETE','/attention')[0],200)
        self.assertEqual(*self.runs('old-reader','recent-reader','last-line'))


if __name__=='__main__':unittest.main()
