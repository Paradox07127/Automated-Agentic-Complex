"""Full-content evidence -> native harness -> task continuity -> report/memory, with revocation."""
import copy
import dataclasses
import datetime
import hashlib
import json
from pathlib import Path
import sys
import threading
import time
import unittest
from unittest.mock import patch

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import test_character_agent_semantic as fixture
from observation.capture import CaptureManager
from observation.attention import AttentionStore
from observation.blacklist import Blacklist, entry_hides
from observation.privacy import GONE, ConsentPolicy
from daemon.start_observation import startup_privacy
from infra import plugins
from support import budget_store, deny_blacklist  # noqa: E402
from sessions.events import normalize_codex
from infra.canonical_json import digest, dump
from character_agent.services.observation import FRAME_KEEP_S, IMAGE_KEEP_S, ObservationService, TEXT_KEEP_S
from character_agent.services.observation_briefs import ObservationBriefs
from test_character_agent_runtime import FakeSession


class ObservationTests(unittest.TestCase):
    setUp=fixture.SemanticTests.setUp
    factory=fixture.SemanticTests.factory

    def tearDown(self):
        if self.server.attention is not None:self.server.attention.close()
        fixture.SemanticTests.tearDown(self)

    def attend(self):
        self.server.attention=AttentionStore(self.root/'attention.sqlite',Blacklist(deny_blacklist(self.root/'blacklist.json')))
        return self.server.attention

    def ready(self):
        self.server.capture=CaptureManager(self.server.feed,Blacklist(deny_blacklist(self.root/'blacklist.json')),lambda:None,budget_store(self),share_text=True,vision=object())
        self.server.share_typed_text=True;self.server.share_agent_sessions=True;self.server.share_page_text=False
        self.server.sync_privacy()
        self.o=self.c.observations
        self.o.pace=lambda:self.o.clock()  # the tests move one clock for both the frames and the run pace
        return self.o

    def source(self,text='Compile failed: missing RenderTarget declaration',key='editor',**extra):
        return self.o.ingest('native_ax',text,source_key=key,metadata={'app':'Xcode','bundle_id':'fixture.editor','window_id':7,
            **extra})

    def finding(self,ident,quote='Compile failed',key='render-fix',state='blocked'):
        ev=[{'observation_id':ident,'quote':quote}]
        return {'observed_facts':[{'text':'编译报告缺少声明','evidence':ev}],
          'work_events':[{'title':'检查编译结果','summary':'编译失败，尚无测试结果','task_key':key,'state':state,'evidence':ev}],
          'task_updates':[{'task_key':key,'title':'修复渲染编译','objective':'恢复构建','current_step':'检查声明',
             'state':state,'confidence':.9,'unresolved':['测试结果未知'],'next_steps':['核对声明'],'evidence':ev}],
          'uncertainties':['尚无测试证据']}

    def test_a_batch_under_way_when_she_is_hidden_is_not_kept(self):
        self.ready();self.reply=self.finding(self.source())
        self.during=lambda:self.server.set_avatar(False,'user')
        with self.assertRaises(ValueError): self.o.run_once()
        self.assertEqual(self.db.execute('SELECT count(*) FROM observation_analyses').fetchone()[0],0)

    def test_fabrication_bad_states_and_revocation_cannot_commit(self):
        self.ready();ident=self.source();value=self.finding(ident)
        bad=copy.deepcopy(value);bad['task_updates'][0]['state']='deployed'
        with self.assertRaises(ValueError):self.o.validate(bad)
        bad=copy.deepcopy(value);bad['observed_facts'][0]['evidence'][0]['quote']='fabricated quote'
        self.assertEqual(self.o.validate(bad),[])
        self.assertEqual([bad[s] for s in ('observed_facts','work_events','task_updates')],[[],[],[]])
        self.reply=value;self.during=lambda:setattr(self.server.capture,'share_text',False)
        with self.assertRaises(ValueError):self.o.run_once()
        self.assertEqual(self.o.events(),[]);self.assertIsNone(self.o.get(ident))
        self.assertEqual(self.db.execute('SELECT count(*) FROM observation_analyses').fetchone()[0],0)

    def test_a_domain_or_title_entry_added_after_the_metadata_strip_still_forgets_the_frame_and_its_events(self):
        self.ready();start=time.time()
        for now,field,value in ((start,'domains','secret.example'),(start+60,'title_patterns','Quarterly')):
            with self.subTest(field=field):
                self.o.clock=lambda:now
                ident=self.source(url_host='docs.secret.example',title='Quarterly plan')
                self.reply=self.finding(ident);self.o.run_once();self.assertEqual(len(self.o.events()),1)
                self.o.clock=lambda:now+TEXT_KEEP_S+3600;self.o.prune()
                self.o.forget_hidden(lambda window:entry_hides(field,value,window),True)
                self.assertEqual(self.o.events(),[]);self.assertIsNone(self.o.get(ident))
                self.o.clear()

    def test_forgetting_a_frame_drops_the_carried_task_that_cites_it(self):
        # An hour old, so the second batch no longer reads it as a current source.
        self.ready();first=self.o.ingest('native_ax','Compile failed: missing RenderTarget declaration',source_key='editor',
            at=time.time()-3600,metadata={'app':'Xcode'})
        self.reply=self.finding(first);self.o.run_once()
        second=self.source('Build succeeded; tests not run',key='terminal',app='Terminal')
        self.reply=self.finding(second,'Build succeeded',key='deploy',state='result_observed');self.o.run_once()
        cited=lambda:[e['observation_id'] for t in self.o.understanding()['tasks'] for e in t.get('evidence',[])]  # noqa: E731
        self.assertIn(first,cited())
        self.o.forget_hidden(lambda window:window.get('app')=='Xcode',True)
        self.assertNotIn(first,cited())
        # The second run read the carried task as its previous state, so its work events go with its analysis.
        self.assertEqual(self.o.events(),[])
        self.assertEqual(self.db.execute('SELECT count(*) FROM observation_work_events').fetchone()[0],0)

    def test_a_window_read_while_interpreting_goes_with_the_analysis_when_forgotten(self):
        self.ready();now=time.time()
        # Too old to be pending or a current source: only the model's own read reaches them.
        old=self.o.ingest('native_ax','Vault deploy key rotated',source_key='old-editor',at=now-3*3600,metadata={'app':'Xcode'})
        self.o.ingest('native_ax','Grocery list: milk',source_key='notes',at=now-3*3600,metadata={'app':'Notes'})
        result=self.finding(self.source('Build succeeded; tests not run',key='terminal',app='Terminal'),'Build succeeded',key='deploy',state='result_observed')
        def factory(definitions):
            def script(session,prompt,options):
                yield from session.use(options,'observation_read',{'observation_id':old})
                yield {'type':'result','success':True,'text':dump(result),'model':'fixture'}
            return FakeSession(script)
        self.c.engine.session_factory_override=factory
        self.assertEqual(self.o.run_once()['state'],'completed')
        tasks=lambda:[t['task_key'] for t in self.o.understanding()['tasks']]  # noqa: E731
        self.o.forget_hidden(lambda window:window.get('app')=='Notes',True)
        self.assertEqual(tasks(),['deploy'])
        self.o.forget_hidden(lambda window:window.get('app')=='Xcode',True)
        self.assertEqual(tasks(),[]);self.assertEqual(self.o.events(),[])

    def test_an_unread_frame_of_a_window_now_left_out_does_not_send_the_read_page_again(self):
        self.ready();attention=self.attend()
        base=time.time(); now=[base]; self.o.clock=lambda:now[0]
        calls=[]; run=self.c.semantic.run
        self.c.semantic.run=lambda *a,**k:(calls.append(now[0]-base),run(*a,**k))[1]
        self.reply=self.finding(self.source()); self.o.run_once()
        self.assertEqual(len(calls),1)
        now[0]+=700
        hidden=self.o.ingest('native_ax','Private ledger text '*30,source_key='ledger',metadata={'app':'Ledger','bundle_id':'x.ledger',
            'window_id':9})
        attention.blacklist.add('app_names','Ledger')
        self.o.forget_hidden(lambda w:entry_hides('app_names','Ledger',w),False)
        self.assertIsNone(self.o.get(hidden))
        for _ in range(3):
            now[0]+=600; self.source(); self.o.run_once()
        self.assertEqual(len(calls),1)

    def test_a_start_that_cannot_read_the_switches_reads_nothing_stored_before_it_and_deletes_none(self):
        self.ready();ident=self.source();self.reply=self.finding(ident);self.o.run_once()
        [event]=self.o.events();consent=self.server.consent
        def restart(unread):
            consent.unread_at_start=unread
            self.c.observations=self.o=ObservationService(self.c)
        self.addCleanup(setattr,consent,'unread_at_start',False)
        restart(True)
        self.assertEqual((self.o.get(ident),self.o.get(event['id']),self.o.search('Compile')['items'],self.o.events(),
                          self.o.read(ident),self.o.understanding()['tasks']),
                         (None,None,[],[],{'error':{'code':'source_unavailable'}},[]))
        with patch.object(self.o,'clock',lambda:time.time()+FRAME_KEEP_S+60):  # a work event outlives its frames
            self.assertEqual(self.o.events(),[])
        # What this start reads itself is read.
        later=self.source('Linker warning: unused symbol',key='terminal')
        self.assertEqual([i['id'] for i in self.o.search('Linker')['items']],[later])
        self.assertEqual(self.db.execute('SELECT count(*) FROM observation_frames').fetchone()[0],2)
        restart(False)
        self.assertEqual((self.o.get(ident)['id'],[e['id'] for e in self.o.events()]),(ident,[event['id']]))

    def test_a_brief_of_a_work_event_outlives_two_restarts_also_from_rows_that_name_an_epoch(self):
        for old in (False,True):
            with self.subTest(old_rows=old):
                self.ready();self.o.clear();self.c.observation_briefs.clear()
                self.reply=self.finding(self.source());self.o.run_once();[event]=self.o.events()
                if old:
                    self.db.execute('UPDATE observation_frames SET consent_epoch=7')
                    for table in ('observation_analyses','observation_work_events'):
                        for ident,raw in self.db.execute('SELECT id,dependencies FROM '+table).fetchall():
                            self.db.execute('UPDATE '+table+' SET dependencies=? WHERE id=?',(dump([{**d,'consent_epoch':7} for d in json.loads(raw)]),ident))
                    self.db.commit()
                briefs=self.c.observation_briefs;briefs.clock=lambda:time.time()+86400
                self.reply={'observed_details':[{'detail':'检查了编译结果','evidence':[{'source_id':'work_event:'+event['id'],'quote':'检查编译结果'}]}],
                            'recurring_problems':[],'next_steps':[],'unknowns':[]}
                report=briefs.run_once('daily',datetime.date.fromtimestamp(event['at']).isoformat())
                self.assertEqual(report['state'],'completed')
                if old: self.server.memory.set_setting('observation_brief_scope',dump([briefs._scope(),7]))
                for _ in range(2):
                    self.server.consent.epoch+=3
                    self.c.observations=self.o=ObservationService(self.c)
                    self.c.observation_briefs=ObservationBriefs(self.c,clock=briefs.clock)
                    self.assertEqual([e['id'] for e in self.o.events()],[event['id']])
                    self.assertEqual(self.c.observation_briefs.get(report['id'])['id'],report['id'])

    def test_a_brief_reads_a_work_event_again_with_its_quotes_and_state(self):
        self.ready();self.reply=self.finding(self.source());self.o.run_once();[event]=self.o.events()
        read=[]
        def factory(definitions):
            def script(session,prompt,options):
                read.append((yield from session.use(options,'knowledge_read',{'source':'observations','id':event['id']})))
                yield {'type':'result','success':True,'model':'fixture','text':dump({'observed_details':[{'detail':'编译失败',
                    'evidence':[{'source_id':'work_event:'+event['id'],'quote':'Compile failed'}]}],'recurring_problems':[],'next_steps':[],'unknowns':[]})}
            return FakeSession(script)
        self.c.engine.session_factory_override=factory
        briefs=self.c.observation_briefs;briefs.clock=lambda:time.time()+86400
        self.assertEqual(briefs.run_once('daily',datetime.date.fromtimestamp(event['at']).isoformat())['state'],'completed')
        body=json.loads(read[0]['text'])
        self.assertEqual((body['state'],body['evidence'][0]['quote']),('blocked','Compile failed'))

    def test_a_background_screenshot_is_kept_only_while_background_screenshots_is_on(self):
        self.ready();png=b'\x89PNG\r\n\x1a\n'+b'\x00\x00\x00\rIHDR'+(640).to_bytes(4,'big')+(480).to_bytes(4,'big')+b'fake-test-pixels'
        ingest=lambda:self.o.ingest_image(7,'request-one',png,{'app':'Canvas'},consent='background_screenshots')
        self.assertIsNone(ingest(),'attached screenshots alone keep none')
        self.server.share_background_screenshots=True;self.server.sync_privacy()
        ident=ingest()
        self.assertIsNotNone(self.o.get(ident))
        self.server.share_background_screenshots=False;self.server.sync_privacy()
        self.assertIsNone(self.o.get(ident))

    def test_agent_sessions_keeps_tools_without_typed_text_but_not_human_prompts(self):
        self.ready();attention=self.attend()
        self.server.share_agent_sessions=True;self.server.share_typed_text=False;self.server.sync_privacy()
        body={'session_id':'consented-tools','tool_name':'exec_command',
              'tool_input':{'command':'echo Compile failed'},'tool_output':'Compile failed: missing declaration'}
        event=normalize_codex({**body,'hook_event_name':'PostToolUse'})
        ident=self.o.ingest_hook(event,body,typed_generation=attention.typed_generation)
        self.assertIsNotNone(ident)
        self.assertEqual(json.loads(self.o.get(ident)['text']),
                         {k:body[k] for k in ('tool_input','tool_output')})
        self.assertEqual(self.o.get(ident)['requires'],['agent_sessions'])
        prompt={'session_id':'human-prompt','prompt':'Please fix the compile error'}
        event=normalize_codex({**prompt,'hook_event_name':'UserPromptSubmit'})
        for origin in ('human','unknown'):
            self.assertIsNone(self.o.ingest_hook(event,prompt,origin=origin,typed_generation=attention.typed_generation))
        self.server.share_typed_text=True;self.server.sync_privacy()
        ident=self.o.ingest_hook(event,prompt,origin='human',typed_generation=attention.typed_generation)
        self.assertIsNotNone(ident)
        self.assertEqual(set(self.o.get(ident)['requires']),{'agent_sessions','typed_text'})

    def test_agent_sessions_off_keeps_no_live_hook_content_even_with_typed_text(self):
        self.ready();attention=self.attend()
        self.server.share_agent_sessions=False;self.server.sync_privacy()
        bodies=[('PostToolUse',{'tool_input':{'command':'echo private'},'tool_output':'private output'}),
                ('Stop',{'result':'private result','last_assistant_message':'private answer'}),
                ('UserPromptSubmit',{'prompt':'private prompt'})]
        for kind,content in bodies:
            body={'session_id':kind,**content}
            event=normalize_codex({**body,'hook_event_name':kind})
            self.assertIsNone(self.o.ingest_hook(event,body,origin='human',typed_generation=attention.typed_generation))
            self.server.record_agent_event(event,body)
        self.assertEqual(self.db.execute('SELECT count(*) FROM observation_frames').fetchone()[0],0)

    def test_revoking_agent_sessions_deletes_live_frames_and_derived_summaries(self):
        self.ready();attention=self.attend()
        config=self.root/'privacy.json';self.server.privacy_config=config
        self.server.share_agent_sessions=True
        config.write_text(dump({'share_typed_text':True,'share_agent_sessions':True}), encoding='utf-8')
        self.server.sync_privacy()
        body={'session_id':'revoke-tools','tool_input':{'command':'echo Compile failed'},'tool_output':'Compile failed'}
        event=normalize_codex({**body,'hook_event_name':'PostToolUse'})
        ident=self.o.ingest_hook(event,body,typed_generation=attention.typed_generation)
        self.assertIsNotNone(ident)
        # The user's typed text makes the batch; the analysis still cites the hook frame.
        self.o.ingest_inputs([{'id':1,'ts':time.time(),'kind':'value','app':'Editor','value':'make build'}])
        self.reply=self.finding(ident);self.assertEqual(self.o.run_once()['state'],'completed')
        self.assertEqual(self.db.execute('SELECT count(*) FROM observation_analyses').fetchone()[0],1)
        self.assertTrue(self.o.events())
        config.write_text(dump({'share_typed_text':True,'share_agent_sessions':False}), encoding='utf-8')
        self.server.sync_privacy()
        for table in ('observation_frames','observation_content','observation_analyses','observation_work_events'):
            self.assertEqual(self.db.execute('SELECT count(*) FROM '+table).fetchone()[0],0,table)
        self.assertIsNone(self.o.ingest_hook(event,body,typed_generation=attention.typed_generation))

    def filled(self,frames=5000):
        """Frames under three permissions, an analysis with its event and a brief; config.json holds the switches."""
        self.ready();self.attend();config=self.root/'privacy.json';self.server.privacy_config=config
        def switches(**off):
            config.write_text(dump({'share_'+kind:True for kind in ('page_text','window_text','typed_text','agent_sessions')}|off),encoding='utf-8')
        self.switches=switches;self.server.share_page_text=True;switches();self.server.sync_privacy()
        self.reply=self.finding(self.source());self.o.run_once();[event]=self.o.events();now=time.time()
        kinds=(('browser','page_text','page'),('native_ax','window_text','window'),('input_event','agent_sessions','live_hook'))
        with self.o.lock,self.db:
            for n in range(frames):
                origin,requires,kind=kinds[n%3]
                self.db.execute('INSERT INTO observation_content VALUES(?,?,NULL,?)',(f'old-{n}',f'SYNTHETIC_OLD {n} '+'x'*400,now))
                self.db.execute('INSERT INTO observation_frames VALUES(?,?,?,?,?,?,0,?,?,?,NULL)',(f'old-{n}','aster',now-n/1000,origin,f'k{n%50}',
                    f'r{n}',dump([requires]),dump({'app':'codex','label':f's{n%50}','kind':kind,'role':'tool_end'}),f'old-{n}'))
            self.db.execute('INSERT INTO observation_briefs VALUES(?,?,?,?,?,?,?,?,?,?,?,?,0)',('brief-old','aster','daily','2026-12-22','UTC',now-9,now,now,
                'completed',1,dump({'id':'brief-old'}),'[]'))
        self.old=event['id']

    def shown(self):
        """What each reader gives of the old rows."""
        o,now=self.o,time.time()
        old=lambda rows:[r['id'] for r in rows if r['id'].startswith('old-') or r['id']==self.old]  # noqa: E731
        return {'get':[i for i in ('old-0','old-1','old-2','old-4999',self.old) if o.get(i)],'read':'text' in o.read('old-0'),
            'latest':old(o.latest(12)),'search':old(o.search('SYNTHETIC_OLD')['items'])+old(o.search('',kind='work_events')['items']),
            'events':old(o.events()),'understanding':o.understanding()['tasks'],'context':old(o.context().get('current_sources',[])),
            'pending':sum(1 for r in o._pending_rows() if r[1].startswith('old-') and o.allowed()),
            'briefs':self.c.observation_briefs.list(),'worklog':old(self.c.worklog._frames(o,now-3600))}

    def left(self): return self.db.execute("SELECT count(*) FROM observation_frames WHERE id LIKE 'old-%'").fetchone()[0]

    def wait_deleted(self):
        end=time.monotonic()+60
        while self.server.memory.setting(GONE) is not None and time.monotonic()<end: time.sleep(.05)

    def assert_deleted_by_the_thread(self,kept):
        self.o.start();self.addCleanup(self.o.close);self.wait_deleted()
        self.assertEqual(self.db.execute('SELECT id FROM observation_frames').fetchall(),[(kept,)])
        self.assertEqual(self.db.execute('SELECT count(*) FROM observation_content').fetchone()[0],1)
        self.assertIn('new line',self.o.get(kept)['text'])
        store=self.db.execute('PRAGMA database_list').fetchone()[2]
        for path in (store,store+'-wal'):
            with open(path,'rb') as file: self.assertNotIn(b'SYNTHETIC_OLD',file.read(),path)

    def test_a_kind_turned_off_and_on_again_shows_nothing_from_before_and_the_thread_deletes_it(self):
        self.filled()
        self.assertEqual([name for name,rows in self.shown().items() if not rows],[])
        self.switches(share_page_text=False);self.server.consent.snapshot()  # any reader's look, before the next sync
        self.switches();hidden=self.shown()
        self.assertEqual([name for name,rows in hidden.items() if rows],[])
        self.server.sync_privacy()
        self.assertGreater(self.left(),0,'the request itself deleted every row')
        self.assertEqual([name for name,rows in self.shown().items() if rows],[])
        kept=self.source('new line, the old window',key='k1')
        self.assertEqual([r['id'] for r in self.o.latest()],[kept])
        self.assert_deleted_by_the_thread(kept)

    def test_a_restart_finishes_the_deletion_a_revocation_began(self):
        self.filled();before=self.source('new line, the old window',key='k1')
        self.switches(share_page_text=False);self.server.sync_privacy();self.switches();self.server.sync_privacy()
        kept=self.source('new line, the old window',key='k1');self.assertNotEqual(kept,before)  # the window did not change
        self.c.observations=self.o=ObservationService(self.c)
        self.assertGreater(self.left(),0)
        self.assertEqual([name for name,rows in self.shown().items() if name not in ('latest','search','context') and rows],[])
        self.assertEqual([r['id'] for r in self.o.latest()],[kept])
        self.assert_deleted_by_the_thread(kept)

    def test_a_start_with_screen_awareness_off_finishes_it_too(self):
        self.filled();self.switches(share_page_text=False);self.server.sync_privacy()
        self.assertGreater(self.left(),0)
        with patch.dict(plugins.resolved,{'screen_awareness':False}): self.server.forget_rescoped_observations()
        self.wait_deleted();self.assertEqual(self.left(),0)

    def test_a_new_frame_outlives_the_deletion_when_the_marked_rows_went_another_way(self):
        self.filled(1000);self.switches(share_page_text=False);self.server.sync_privacy();self.assertGreater(self.left(),0)
        self.o.forget_hidden(lambda window:window.get('app')=='codex',True);self.assertEqual(self.left(),0)
        self.assert_deleted_by_the_thread(self.source('new line, the old window',key='k1'))

    def test_a_switch_turned_off_just_before_the_process_ends_still_deletes_after_it_is_on_again(self):
        self.filled();consent=self.server.consent;consent.mark=self.root/'revoked.json'
        self.switches(share_page_text=False);consent.snapshot()  # a reader's look, and the process ends before the next sync
        self.switches()
        self.server.consent=ConsentPolicy(consent.path,consent.capabilities);self.server.consent.mark=consent.mark
        startup_privacy(self.server)
        self.c.observations=self.o=ObservationService(self.c)
        self.assertEqual([name for name,rows in self.shown().items() if rows],[])
        self.server.sync_privacy()
        self.assertEqual([name for name,rows in self.shown().items() if rows],[])
        self.assertFalse(consent.mark.exists())
        self.assert_deleted_by_the_thread(self.source('new line, the old window',key='k1'))

    def test_a_start_with_screen_awareness_off_finishes_a_deletion_without_readable_switches(self):
        self.filled();self.switches(share_page_text=False);self.server.sync_privacy();self.assertGreater(self.left(),0)
        self.server.privacy_config.write_text('{',encoding='utf-8')
        self.server.consent=ConsentPolicy(self.server.consent.path,self.server.consent.capabilities);self.server._stored_scope=None
        with patch.dict(plugins.resolved,{'screen_awareness':False}): startup_privacy(self.server)
        self.wait_deleted();self.assertEqual(self.left(),0)

    def test_a_start_under_a_narrower_scope_hides_the_rows_and_leaves_them_to_the_thread(self):
        self.filled();self.switches(share_page_text=False);self.server.consent.snapshot();self.server.consent.revoked.clear()  # a new process
        self.c.observations=self.o=ObservationService(self.c)
        self.assertGreater(self.left(),0,'the start itself deleted every row')
        self.assertEqual([name for name,rows in self.shown().items() if name!='briefs' and rows],[])
        self.assert_deleted_by_the_thread(self.source('new line, the old window',key='k1'))

    def test_a_scope_saved_as_a_digest_is_read_once_and_rewritten(self):
        self.ready();setting=self.server.memory.setting
        granted=sorted(kind for kind,on in self.server.consent.snapshot()[0].items() if on)
        for extra,stays in (([],True),(['page_text'],False)):
            with self.subTest(extra=extra):
                ident=self.source();self.server.memory.set_setting('observation_permission_signature',digest([sorted([*granted,*extra]),'focused']))
                self.c.observations=self.o=ObservationService(self.c)
                self.assertEqual(self.o.get(ident) is not None,stays)
                if stays: self.assertEqual(json.loads(setting('observation_permission_signature')),{'level':'focused','granted':granted})

    def test_retention_drops_the_screenshot_then_the_text_and_metadata_then_the_frame(self):
        self.ready();now=time.time();self.o.clock=lambda:now
        png=b'\x89PNG\r\n\x1a\n'+b'\x00\x00\x00\rIHDR'+(640).to_bytes(4,'big')+(480).to_bytes(4,'big')+b'fake-test-pixels'
        image=self.o.ingest_image(7,'request-one',png,{'app':'Canvas','bundle_id':'fixture.canvas','title':'Private board'},consent='screenshots')
        nodes=[{'id':n,'role':'AXStaticText','value':'row '+str(n)} for n in range(3)]
        body='Compile failed: private body'
        text=self.source(body,nodes=nodes,title='Private title')
        hook=self.o.ingest('input_event',dump({'tool_response':'ok'}),source_key='hook',metadata={'kind':'live_hook','app':'claude',
            'label':'s1','doc':'/repo','role':'tool_end','subrole':'Bash','ts':now,'id':'event-one','prompt_origin':'human','cwd_title':'Private'})
        content_hash=self.o.get(text)['content_hash']
        def stored(ident):
            row=self.db.execute('SELECT c.text,c.image,f.metadata FROM observation_frames f JOIN observation_content c ON c.hash=f.content_hash WHERE f.id=?',(ident,)).fetchone()
            return row and (row[0],row[1],json.loads(row[2]))
        def at(offset): self.o.clock=lambda:now+offset;self.o.prune()
        at(IMAGE_KEEP_S-1);self.assertEqual(stored(image)[1],png)
        at(IMAGE_KEEP_S+1)
        self.assertIsNone(stored(image)[1]);self.assertEqual(self.o.image(image)['error']['code'],'image_unavailable')
        self.assertEqual(stored(text)[0],body)
        at(TEXT_KEEP_S-1);self.assertEqual(stored(text)[0],body);self.assertIn('nodes',stored(text)[2])
        self.assertNotIn('row 1',dump([self.o.context(),self.o.search(),self.o.read(text,part='metadata'),self.o._evidence()[2]]))
        at(TEXT_KEEP_S+1)
        self.assertEqual(stored(text),('',None,{'app':'Xcode','bundle_id':'fixture.editor','title':'Private title'}))
        self.assertEqual(stored(image)[2],{'app':'Canvas','bundle_id':'fixture.canvas','title':'Private board'})
        self.assertEqual(stored(hook),('',None,{'kind':'live_hook','app':'claude','label':'s1','doc':'/repo','role':'tool_end','subrole':'Bash',
            'ts':now,'id':'event-one','prompt_origin':'human'}))
        self.assertEqual((self.o.get(text)['text'],self.o.get(text)['content_hash']),('',content_hash))
        # An unchanged recapture brings back the text the frame had lost.
        self.assertEqual(self.source(body,nodes=nodes,title='Private title'),text)
        self.assertEqual(stored(text)[0],body)
        at(FRAME_KEEP_S-1);self.assertIsNotNone(stored(image))
        at(FRAME_KEEP_S+1)
        self.assertIsNone(stored(image));self.assertIsNone(stored(hook));self.assertEqual(stored(text)[0],'')
        self.assertIsNone(self.db.execute('SELECT 1 FROM observation_content WHERE hash=?',(hashlib.sha256(png).hexdigest(),)).fetchone())

    def test_an_equal_event_gets_its_own_frame_whose_metadata_the_text_expiry_leaves_as_it_was(self):
        self.ready();attention=self.attend();now=time.time();self.o.clock=lambda:now
        prompt={'session_id':'s1','prompt':'run the tests again'}
        event=lambda n:dataclasses.replace(normalize_codex({**prompt,'hook_event_name':'UserPromptSubmit'}),seq=n)
        hook=[self.o.ingest_hook(event(n),prompt,origin='human',typed_generation=attention.typed_generation) for n in range(2)]
        rows=[{'id':n,'ts':now,'kind':'value','app':'Code','bundle_id':'x.Code','window':'a.py','role':'AXTextArea','value':'same words',
            'value_len':10,'shrink':0,'edits':1,'input_near':1} for n in range(2)]
        self.o.ingest_inputs(rows)
        stored=lambda:dict(self.db.execute('SELECT id,metadata FROM observation_frames'))
        before=stored()
        self.assertEqual((len(set(hook)),len(before)),(2,4))
        self.o.clock=lambda:now+TEXT_KEEP_S+9;self.o.prune()
        self.assertEqual(stored(),before)

    def test_a_start_drops_the_pages_of_a_text_an_older_version_was_still_joining(self):
        self.ready();whole=self.source()
        self.o.ingest('native_ax','half of a window',source_key='page:0',metadata={'app':'Xcode','transport_page':True})
        started=ObservationService(self.c)
        self.assertEqual([i['id'] for i in started.search()['items']],[whole])
        self.assertEqual(self.db.execute("SELECT count(*) FROM observation_content WHERE text LIKE 'half%'").fetchone()[0],0)

    def test_quiet_ending_between_check_and_commit_does_not_deadlock_memory_lock(self):
        self.ready()
        lock=threading.Lock();self.server.memory.lock=self.o.lock=lock
        def quiet_ends():
            self.server.quiet_until=self.server.clock()-1;return True
        done=[]
        worker=threading.Thread(target=lambda:done.append(self.o.ingest('native_ax','Compile failed',source_key='editor',
            metadata={'app':'Xcode','bundle_id':'fixture.editor','window_id':7},capture_valid=quiet_ends)),daemon=True)
        worker.start();worker.join(2)
        # Unstick a self-deadlocked worker so tearDown can close the store.
        if worker.is_alive(): lock.release();worker.join(2)
        self.assertEqual(len(done),1,'ingest hung on memory.lock')
        self.assertIsNotNone(done[0])
        self.assertFalse(self.server.observation_paused())


if __name__=='__main__':unittest.main()
