"""Full-content evidence -> native harness -> task continuity -> report/memory, with revocation."""
import copy
import hashlib
import json
from pathlib import Path
import sys
import threading
import time
import unittest
from unittest.mock import patch
import uuid

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import test_character_agent_semantic as fixture
from observation.capture import CaptureManager
from observation.attention import AttentionStore
from observation.blacklist import Blacklist, entry_hides
from support import deny_blacklist  # noqa: E402
from sessions.events import normalize_codex
from infra.canonical_json import digest, dump
from observation.privacy import forget_rescoped
from character_agent.services.observation import FRAME_KEEP_S, IMAGE_KEEP_S, MIN_GAP, ObservationService, TEXT_KEEP_S
from character_agent.services.worklog import WorkLogService
from character_agent.services.observation_briefs import ObservationBriefs, local_timezone, window
from test_character_agent_runtime import FakeSession


class ObservationTests(unittest.TestCase):
    setUp=fixture.SemanticTests.setUp
    tearDown=fixture.SemanticTests.tearDown
    factory=fixture.SemanticTests.factory

    def ready(self):
        self.server.capture=CaptureManager(self.server.feed,Blacklist(deny_blacklist(self.root/'blacklist.json')),lambda:None,None,share_text=True,vision=object())
        self.server.share_typed_text=True;self.server.share_agent_sessions=True;self.server.share_page_text=False
        self.server.sync_privacy()
        self.o=self.c.observations
        self.o.pace=lambda:self.o.clock()  # the tests move one clock for both the frames and the run pace
        return self.o

    def actions(self):
        # Coding-agent frames never join the user-activity queue, so backlog_count() does not count them.
        return self.db.execute('SELECT count(*) FROM observation_frames f WHERE NOT EXISTS (SELECT 1 FROM observation_aliases a WHERE a.id=f.id)').fetchone()[0]

    def source(self,text='Compile failed: missing RenderTarget declaration',key='editor',**extra):
        return self.o.ingest('native_ax',text,source_key=key,metadata={'app':'Xcode','bundle_id':'fixture.editor','window_id':7,
            'coverage':{'status':'complete','scope':'window'},**extra})

    def finding(self,ident,quote='Compile failed',key='render-fix',state='blocked'):
        ev=[{'observation_id':ident,'quote':quote}]
        return {'observed_facts':[{'text':'编译报告缺少声明','evidence':ev}],
          'work_events':[{'title':'检查编译结果','summary':'编译失败，尚无测试结果','task_key':key,'state':state,'evidence':ev}],
          'task_updates':[{'task_key':key,'title':'修复渲染编译','objective':'恢复构建','current_step':'检查声明',
             'state':state,'confidence':.9,'unresolved':['测试结果未知'],'next_steps':['核对声明'],'evidence':ev}],
          'uncertainties':['尚无测试证据']}

    def test_full_text_tree_paging_and_source_specific_permission(self):
        self.ready();text='start\n'+'正文🙂'*30000+'\nLATE_ERROR: RenderTarget missing'
        ident=self.source(text,nodes=[{'id':n,'value':str(n)} for n in range(250)])
        self.assertIsNotNone(ident);self.assertFalse(self.server.share_page_text)
        chunks=[];offset=0
        while True:
            r=self.o.read(ident,offset,64000);chunks.append(r['text']);offset=r['next_offset']
            if offset is None: break
        self.assertEqual(''.join(chunks),text)
        self.assertIn('LATE_ERROR',self.o.read(ident,query='LATE_ERROR')['text'])
        self.assertEqual(len(json.loads(self.o.read(ident,part='tree')['text'])),250)
        self.assertEqual(self.o.search('LATE_ERROR')['items'][0]['id'],ident)
        self.assertIsNone(self.o.ingest('browser','not authorized'))
        self.assertNotIn('nodes',self.o.context()['current_sources'][0]['metadata'])

    def test_no_current_character_stores_no_frame(self):
        # A fresh install has an empty character library, so no character is current.
        self.ready();self.server.character=None
        self.assertIsNone(self.source())
        self.assertIsNone(self.o.ingest('input_event','typed',metadata={'app':'Notes'}))
        self.assertEqual(self.o.db.execute('SELECT COUNT(*) FROM observation_frames').fetchone()[0],0)

    def test_native_transport_pages_join_without_loss_or_partial_promotion(self):
        self.ready();body={'app':'Xcode','bundle_id':'fixture.editor','window_id':7,'pid':1,'source':'ax',
            'snapshot_pages':3,'snapshot_id':'full-one','coverage':{'status':'complete','scope':'window'}}
        parts=['a'*64000,'中文🙂'*24000,'END COMPLETE LOG']
        for i in (2,0,1):
            ident=self.o.ingest_text({**body,'snapshot_page':i,'text':parts[i]})
            if i!=1: self.assertEqual(self.o.latest(),[])
        self.assertEqual(self.o.get(ident)['text'],''.join(parts));self.assertEqual(len(self.o.latest()),1)
        with self.assertRaises(ValueError): self.o.ingest_text({**body,'snapshot_page':4,'text':'bad'})

    def test_a_transport_page_left_past_the_text_retention_joins_no_later_snapshot(self):
        self.ready();now=time.time();self.o.clock=lambda:now
        body={'app':'Xcode','bundle_id':'fixture.editor','window_id':7,'pid':1,'source':'ax',
            'snapshot_pages':2,'snapshot_id':'1','coverage':{'status':'complete','scope':'window'}}
        self.o.ingest_text({**body,'snapshot_page':0,'text':'STALE HALF '})
        self.o.clock=lambda:now+TEXT_KEEP_S+3600;self.o.prune()
        # A later helper process numbers its snapshots from 1 again.
        self.assertTrue(self.o.get(self.o.ingest_text({**body,'snapshot_page':1,'text':'second half'}))['metadata']['transport_page'])
        self.assertEqual(self.o.latest(),[])
        ident=self.o.ingest_text({**body,'snapshot_page':0,'text':'first half, '})
        self.assertEqual(self.o.get(ident)['text'],'first half, second half')

    def test_a_page_sent_again_within_one_clock_tick_joins_by_its_newest_revision(self):
        self.ready();now=time.time();self.o.clock=lambda:now
        body={'app':'Xcode','bundle_id':'fixture.editor','window_id':7,'pid':1,'source':'ax',
            'snapshot_pages':2,'snapshot_id':'1','coverage':{'status':'complete','scope':'window'}}
        # Each frame id sorts before the one stored ahead of it, so the store's index order is not the arrival order.
        ids=iter(uuid.UUID(int=n) for n in range(2**64,0,-1))
        with patch('character_agent.services.observation.uuid.uuid4',lambda:next(ids)):
            self.o.ingest_text({**body,'snapshot_page':0,'text':'old half, '})
            self.o.ingest_text({**body,'snapshot_page':0,'text':'new half, '})
            ident=self.o.ingest_text({**body,'snapshot_page':1,'text':'end'})
        self.assertEqual(self.o.get(ident)['text'],'new half, end')

    def test_pages_read_before_a_character_or_consent_change_are_not_joined_after_it(self):
        for name,change in (('character',lambda:setattr(self.server,'character','birch')),
                            ('consent',lambda:setattr(self.server.consent,'epoch',self.server.consent.epoch+1))):
            with self.subTest(change=name):
                self.ready();self.server.character='aster'
                body={'app':'Xcode','bundle_id':'fixture.editor','window_id':7,'pid':1,'source':'ax',
                    'snapshot_pages':2,'snapshot_id':name,'coverage':{'status':'complete','scope':'window'}}
                self.o.ingest_text({**body,'snapshot_page':0,'text':'Offer letter: '})
                ingest=self.o.ingest
                def changed_before_join(origin,text='',**kwargs):
                    if not kwargs['source_key'].startswith('page:'): change()
                    return ingest(origin,text,**kwargs)
                with patch.object(self.o,'ingest',changed_before_join):
                    self.assertIsNone(self.o.ingest_text({**body,'snapshot_page':1,'text':'salary 98k'}))
                self.assertEqual(self.db.execute("SELECT count(*) FROM observation_frames f JOIN observation_content c ON c.hash=f.content_hash WHERE c.text LIKE 'Offer letter: salary%'").fetchone()[0],0)
                self.o.clear()

    def test_hidden_the_loop_interprets_nothing_and_shown_it_reads_the_waiting_frame(self):
        self.ready();self.reply=self.finding(self.source())
        with patch('character_agent.services.observation.threading.Thread') as thread: self.o.start()
        loop=thread.call_args.kwargs['target'];self.addCleanup(setattr,self.o,'worker',None)
        def once():
            with patch.object(self.o.stopped,'wait',side_effect=[False,True]),patch.object(self.o,'interval',return_value=0): loop()
            return self.db.execute('SELECT count(*) FROM observation_analyses').fetchone()[0]
        self.server.set_avatar(False,'user')
        self.assertEqual(once(),0)
        self.server.set_avatar(True,'user')
        self.assertEqual(once(),1)

    def test_offstage_the_loop_interprets_nothing_and_back_on_stage_it_reads_the_waiting_frame(self):
        self.ready();self.reply=self.finding(self.source())
        with patch('character_agent.services.observation.threading.Thread') as thread: self.o.start()
        loop=thread.call_args.kwargs['target'];self.addCleanup(setattr,self.o,'worker',None)
        def once():
            with patch.object(self.o.stopped,'wait',side_effect=[False,True]),patch.object(self.o,'interval',return_value=0): loop()
        self.server.user_now.set_overrides(hidden=True)
        self.assertEqual(self.server.user_now.snapshot()['stage'],'offstage');self.assertFalse(self.server.screen_paused())
        once();self.assertEqual(self.attempts(),0);self.assertEqual(self.o.backlog_count(),1)
        self.server.user_now.set_overrides(hidden=False)
        self.assertEqual(self.server.user_now.snapshot()['stage'],'normal')
        once();self.assertEqual(self.attempts(),1);self.assertEqual(self.o.backlog_count(),0)

    def test_a_batch_under_way_when_she_is_hidden_is_not_kept(self):
        self.ready();self.reply=self.finding(self.source())
        self.during=lambda:self.server.set_avatar(False,'user')
        with self.assertRaises(ValueError): self.o.run_once()
        self.assertEqual(self.db.execute('SELECT count(*) FROM observation_analyses').fetchone()[0],0)

    def test_image_must_be_read_and_never_journaled_as_base64(self):
        self.ready();png=b'\x89PNG\r\n\x1a\n'+b'\x00\x00\x00\rIHDR'+(2560).to_bytes(4,'big')+(1440).to_bytes(4,'big')+b'fake-test-pixels'
        ident=self.o.ingest_image(7,'request-one',png,{'app':'Canvas'},consent='screenshots')
        result=self.finding(ident);ev=[{'observation_id':ident,'image':True}]
        for section in ('observed_facts','work_events','task_updates'):result[section][0]['evidence']=ev
        with self.assertRaisesRegex(ValueError,'observation_image_not_read'):self.o.validate(result)
        def factory(definitions):
            def script(session,prompt,options):
                image=yield from session.use(options,'observation_image',{'observation_id':ident})
                self.assertEqual(image['content'][0]['type'],'image')
                yield {'type':'result','success':True,'final_text':dump(result),'model':'fixture'}
            return FakeSession(script)
        self.c.session_factory_override=factory
        run=self.o.run_once();detail=self.c.memory_journal.get(run['run_id'])['detail']
        self.assertIn('image_read',str(detail));self.assertNotIn('ZmFrZS10ZXN0LXBpeGVscw',str(detail))
        self.assertEqual(self.o.get(ident)['metadata']['pixel_width'],2560)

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
            at=time.time()-3600,metadata={'app':'Xcode','coverage':{'status':'complete','scope':'window'}})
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

    def test_a_frame_blacklisted_while_it_is_sanitized_is_not_stored(self):
        self.ready();attention=self.server.attention=AttentionStore(self.root/'attention.sqlite',Blacklist(deny_blacklist(self.root/'blacklist.json')))
        fingerprint=self.o._input_fingerprint
        def blacklisted(*args):
            attention.blacklist.add('title_patterns','Quarterly');return fingerprint(*args)
        try:
            with patch.object(self.o,'_input_fingerprint',blacklisted):
                self.assertIsNone(self.source(title='Quarterly plan'))
            self.assertEqual(self.db.execute('SELECT count(*) FROM observation_frames').fetchone()[0],0)
        finally: attention.db.close();self.server.attention=None

    def test_a_frame_whose_span_is_deleted_while_it_is_sanitized_is_not_stored(self):
        self.ready();fingerprint=self.o._input_fingerprint
        def deleted(*args):
            self.o.delete_since(time.time()-900);return fingerprint(*args)
        with patch.object(self.o,'_input_fingerprint',deleted):
            self.assertIsNone(self.source())
        self.assertEqual(self.db.execute('SELECT count(*) FROM observation_frames').fetchone()[0],0)
        self.assertIsNotNone(self.source())
    def test_a_frame_whose_store_is_cleared_while_it_is_processed_is_not_stored(self):
        self.ready();fingerprint=self.o._input_fingerprint
        def cleared(*args):
            self.o.clear();return fingerprint(*args)
        with patch.object(self.o,'_input_fingerprint',cleared):
            self.assertIsNone(self.source())
        self.assertEqual(self.db.execute('SELECT count(*) FROM observation_frames').fetchone()[0],0)
        self.assertIsNotNone(self.o.get(self.source()))

    def test_a_window_read_while_interpreting_goes_with_the_analysis_when_forgotten(self):
        self.ready();now=time.time();meta={'coverage':{'status':'complete','scope':'window'}}
        # Too old to be pending or a current source: only the model's own read reaches them.
        old=self.o.ingest('native_ax','Vault deploy key rotated',source_key='old-editor',at=now-3*3600,metadata={'app':'Xcode',**meta})
        self.o.ingest('native_ax','Grocery list: milk',source_key='notes',at=now-3*3600,metadata={'app':'Notes',**meta})
        result=self.finding(self.source('Build succeeded; tests not run',key='terminal',app='Terminal'),'Build succeeded',key='deploy',state='result_observed')
        def factory(definitions):
            def script(session,prompt,options):
                yield from session.use(options,'observation_read',{'observation_id':old})
                yield {'type':'result','success':True,'final_text':dump(result),'model':'fixture'}
            return FakeSession(script)
        self.c.session_factory_override=factory
        self.assertEqual(self.o.run_once()['state'],'completed')
        tasks=lambda:[t['task_key'] for t in self.o.understanding()['tasks']]  # noqa: E731
        self.o.forget_hidden(lambda window:window.get('app')=='Notes',True)
        self.assertEqual(tasks(),['deploy'])
        self.o.forget_hidden(lambda window:window.get('app')=='Xcode',True)
        self.assertEqual(tasks(),[]);self.assertEqual(self.o.events(),[])

    def test_the_status_tool_holds_the_sources_of_the_analysis_it_returns(self):
        self.ready()
        self.o.ingest('native_ax','Grocery list: milk',source_key='notes',at=time.time()-3*3600,
            metadata={'app':'Notes','coverage':{'status':'complete','scope':'window'}})
        private=self.source('Offer letter: salary 98k',key='mail',app='Mail')
        for i in range(4): self.source(f'Compile failed {i}',key=f'editor-{i}')
        self.reply=self.finding(private,'Offer letter');self.assertEqual(self.o.run_once()['state'],'completed')
        knowledge=self.c.knowledge();status=knowledge.call('observation_status',{})
        self.assertNotIn(private,[s['id'] for s in status['current_sources']])
        self.assertEqual([t['task_key'] for t in status['tasks']],['render-fix'])
        self.assertNotIn('dependencies',status)
        self.assertTrue(knowledge.valid())
        self.o.forget_hidden(lambda window:window.get('app')=='Notes',True)
        self.assertTrue(knowledge.valid())
        self.o.forget_hidden(lambda window:window.get('app')=='Mail',True)
        self.assertFalse(knowledge.valid())

    def test_a_recapture_of_the_same_window_keeps_a_read_valid_and_a_changed_tree_does_not(self):
        self.ready();ident=self.source(snapshot_id='s1',nodes=[{'id':1,'value':'a'}])
        knowledge=self.c.knowledge();knowledge.call('observation_status',{})
        self.assertTrue(knowledge.valid())
        coverage={'status':'complete','scope':'window','capture_duration_ms':12}
        self.assertEqual(self.source(snapshot_id='s2',request_id='r2',captured_at=time.time(),coverage=coverage,
            nodes=[{'id':1,'value':'a'}]),ident)
        self.assertTrue(knowledge.valid())
        self.assertEqual(self.source(snapshot_id='s3',nodes=[{'id':1,'value':'changed'}]),ident)
        self.assertFalse(knowledge.valid())

    def test_a_read_stays_valid_when_newer_captures_of_the_window_compact_its_tree_and_goes_with_the_frame(self):
        for tool,args in (('observation_search',{'query':'RenderTarget'}),('observation_read',{})):
            with self.subTest(tool=tool):
                self.ready();ident=self.source(nodes=[{'id':1,'value':'RenderTarget'}])
                knowledge=self.c.knowledge();knowledge.call(tool,args or {'observation_id':ident})
                self.assertIn(ident,[d['id'] for d in knowledge.dependencies()])
                for text in ('Compile running','Compile succeeded'):
                    self.assertNotEqual(self.source(text,nodes=[{'id':1,'value':text}]),ident)
                self.assertNotIn('nodes',self.o.get(ident)['metadata'])
                self.assertTrue(knowledge.valid())
                self.o.forget_hidden(lambda window:window.get('app')=='Xcode',True)
                self.assertFalse(knowledge.valid())
                self.o.clear()

    def test_a_work_event_read_while_interpreting_lends_its_sources_not_itself(self):
        self.ready()
        first=self.o.ingest('native_ax','Vault deploy key rotated',source_key='old-editor',at=time.time()-3600,
            metadata={'app':'Xcode','coverage':{'status':'complete','scope':'window'}})
        self.reply=self.finding(first,'Vault deploy',key='vault');self.o.run_once()
        [earlier]=self.o.events()
        result=self.finding(self.source('Build succeeded; tests not run',key='terminal',app='Terminal'),'Build succeeded',
            key='deploy',state='result_observed')
        def factory(definitions):
            def script(session,prompt,options):
                found=yield from session.use(options,'observation_search',{'kind':'work_events'})
                self.assertEqual([i['id'] for i in found['items']],[earlier['id']])
                yield {'type':'result','success':True,'final_text':dump(result),'model':'fixture'}
            return FakeSession(script)
        self.c.session_factory_override=factory
        self.assertEqual(self.o.run_once()['state'],'completed')
        later=next(e for e in self.o.events() if e['id']!=earlier['id'])
        self.assertNotIn(earlier['id'],[d['id'] for d in later['dependencies']])
        self.assertIn(first,[d['id'] for d in later['dependencies']])
        self.o.forget_hidden(lambda window:window.get('app')=='Xcode',True)
        self.assertEqual(self.o.events(),[])

    def test_a_work_event_read_later_goes_with_a_frame_only_its_analysis_read(self):
        # The analysis that made the work event read a hidden window's frame through a carried task; the event's own
        # sources do not name that frame, so an answer made from the event has to go by the analysis's.
        self.ready();base=self.o.clock;ahead=[0.0];self.o.clock=lambda:base()+ahead[0]
        first=self.o.ingest('native_ax','Vault deploy key rotated',source_key='old-editor',at=time.time()-3600,
            metadata={'app':'Xcode','coverage':{'status':'complete','scope':'window'}})
        self.reply=self.finding(first,'Vault deploy',key='vault');self.o.run_once()
        terminal=self.source('Build succeeded; tests not run',key='terminal',app='Terminal')
        self.reply=self.finding(terminal,'Build succeeded',key='deploy',state='result_observed')
        self.assertEqual(self.o.run_once()['state'],'completed')
        made=next(e for e in self.o.events() if terminal in [d['id'] for d in e['dependencies']])
        self.assertNotIn(first,[d['id'] for d in made['dependencies']])
        ahead[0]=9*3600
        notes=self.o.ingest('native_ax','Notes: release checklist',source_key='notes',
            metadata={'app':'Notes','coverage':{'status':'complete','scope':'window'}})
        result=self.finding(notes,'release checklist',key='release',state='result_observed')
        def factory(definitions):
            def script(session,prompt,options):
                yield from session.use(options,'observation_read',{'observation_id':made['id']})
                yield {'type':'result','success':True,'final_text':dump(result),'model':'fixture'}
            return FakeSession(script)
        self.c.session_factory_override=factory
        self.assertEqual(self.o.run_once()['state'],'completed')
        self.o.forget_hidden(lambda window:window.get('app')=='Xcode',True)
        self.assertEqual(self.o.events(),[])
        self.assertEqual(self.db.execute('SELECT count(*) FROM observation_analyses').fetchone()[0],0)

    def test_an_analysis_that_read_a_work_event_whose_frame_aged_out_stays_current_and_the_frame_unread(self):
        self.ready();base=self.o.clock;ahead=[0.0];self.o.clock=lambda:base()+ahead[0]
        first=self.o.ingest('native_ax','Vault deploy key rotated',source_key='old-editor',at=time.time()-3600,
            metadata={'app':'Xcode','coverage':{'status':'complete','scope':'window'}})
        self.reply=self.finding(first,'Vault deploy',key='vault');self.o.run_once()
        [earlier]=self.o.events()
        ahead[0]=FRAME_KEEP_S-1800  # the frame aged out; the work event made of it has not
        self.assertIsNone(self.o.get(first))
        result=self.finding(self.source('Build succeeded; tests not run',key='terminal',app='Terminal'),'Build succeeded',
            key='deploy',state='result_observed')
        def factory(definitions):
            def script(session,prompt,options):
                found=yield from session.use(options,'observation_search',{'kind':'work_events'})
                self.assertEqual([i['id'] for i in found['items']],[earlier['id']])
                yield {'type':'result','success':True,'final_text':dump(result),'model':'fixture'}
            return FakeSession(script)
        self.c.session_factory_override=factory
        self.assertEqual(self.o.run_once()['state'],'completed')
        self.assertEqual([t['task_key'] for t in self.o.understanding()['tasks']],['deploy'])
        self.assertEqual((self.o.get(first),self.o.read(first),self.o.search('Vault',kind='raw')['items']),
                         (None,{'error':{'code':'source_unavailable'}},[]))
        # What the run made of the aged-out event still goes when its app is hidden with what it showed.
        self.assertTrue(self.o.events())
        self.o.forget_hidden(lambda window:window.get('app')=='Xcode',True)
        self.assertEqual((self.o.events(),self.o.understanding()['tasks']),([],[]))

    def test_continuous_events_feed_memory_and_daily_weekly_briefs(self):
        self.ready();ident=self.source();self.reply=self.finding(ident);self.o.run_once()
        events=self.o.events();self.assertTrue(events)
        self.assertTrue(any(s['kind']=='authorized_observation' for s in self.pipeline.sources()))
        service=self.c.observation_briefs
        service.clock=lambda:time.time()+8*86400
        date,zone=time.strftime('%Y-%m-%d'),local_timezone();sources,coverage,_=service.sources(*window('daily',date,zone)[1:],zone)
        item=next(s for s in sources if s['kind']=='work_event')
        self.reply={'observed_details':[{'detail':'编译失败，测试未知','evidence':[{'source_id':item['source_id'],'quote':'编译失败'}]}],
            'recurring_problems':[],'next_steps':[],'unknowns':['测试结果未知']}
        for period in ('daily','weekly'):
            report=service.run_once(period,date);self.assertEqual(report['state'],'completed');self.assertEqual(report['observed_details'][0]['detail'],'编译失败，测试未知')
        knowledge=self.c.knowledge();self.assertTrue(knowledge.call('knowledge_search',{'sources':['briefs'],'query':'编译失败'})['items'])
        self.assertFalse(self.server.memory.active())
        self.reply={'no_new_knowledge':True,'projects':[],'memories':[]}
        self.assertIsNone(self.pipeline.run_once())  # one fresh work event waits for more
        with patch.object(self.pipeline,'clock',lambda:time.time()+3600):
            self.pipeline.run_once()
        self.assertEqual(self.pipeline.sources(),[])
        self.server.consent.epoch+=5
        self.c.observation_briefs=service=ObservationBriefs(self.c,clock=service.clock)
        self.c.observations=self.o=ObservationService(self.c)
        self.o.restore_report_consents()
        self.assertEqual(len(service.list()),2)
        self.assertEqual(self.pipeline.sources(),[])

    def test_a_restart_keeps_the_briefs_of_a_character_that_is_not_current(self):
        self.server.character='birch';self.ready();self.reply=self.finding(self.source());self.o.run_once()
        service=self.c.observation_briefs;service.clock=lambda:time.time()+8*86400
        date,zone=time.strftime('%Y-%m-%d'),local_timezone();sources,_,_=service.sources(*window('daily',date,zone)[1:],zone)
        item=next(s for s in sources if s['kind']=='work_event')
        self.reply={'observed_details':[{'detail':'编译失败，测试未知','evidence':[{'source_id':item['source_id'],'quote':'编译失败'}]}],
            'recurring_problems':[],'next_steps':[],'unknowns':['测试结果未知']}
        for period in ('daily','weekly'): self.assertEqual(service.run_once(period,date)['state'],'completed')
        def restart_as_aster():
            self.server.character='aster';self.server.consent.epoch+=5
            self.c.observation_briefs=briefs=ObservationBriefs(self.c,clock=service.clock)
            self.c.observations=self.o=ObservationService(self.c)
            self.o.restore_report_consents();self.server.character='birch'
            return briefs
        self.assertEqual(len(restart_as_aster().list()),2)
        # A work event changed while agentd was down still takes its briefs with it.
        with self.db: self.db.execute("UPDATE observation_work_events SET body=json_set(body,'$.summary','改过的摘要')")
        self.assertEqual(restart_as_aster().list(),[])

    def test_a_start_that_cannot_read_the_switches_reads_nothing_stored_before_it_and_deletes_none(self):
        self.ready();ident=self.source();self.reply=self.finding(ident);self.o.run_once()
        [event]=self.o.events();consent=self.server.consent
        stored=self.db.execute('SELECT consent_epoch FROM observation_frames WHERE id=?',(ident,)).fetchone()[0]
        def restart(unread):
            consent.epoch,consent.unread_at_start=stored,unread  # the new process's own counter, as the old one's was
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

    def test_what_a_start_that_cannot_read_the_switches_held_back_goes_by_the_scope_it_was_stored_under(self):
        self.ready();ident=self.source();self.reply=self.finding(ident);self.o.run_once()
        [event]=self.o.events();consent=self.server.consent
        stored=self.db.execute('SELECT consent_epoch FROM observation_frames WHERE id=?',(ident,)).fetchone()[0]
        def restart(unread):
            consent.epoch,consent.unread_at_start=stored,unread
            self.c.observations=self.o=ObservationService(self.c)
        self.addCleanup(setattr,consent,'unread_at_start',False)
        restart(False)  # an unchanged scope keeps what is stored readable
        self.assertEqual((self.o.get(ident)['id'],[e['id'] for e in self.o.events()]),(ident,[event['id']]))
        self.server.share_typed_text=False
        restart(True)
        # A capture under the narrower scope rewrites the store's signature.
        later=self.source('Linker warning: unused symbol',key='terminal')
        self.assertIsNotNone(self.o.get(later))
        restart(False)
        unavailable={'error':{'code':'source_unavailable'}}
        self.assertEqual((self.o.get(ident),self.o.read(ident),self.o.changes(ident),self.o.image(ident),self.o.get(event['id']),
                          self.o.search('Compile')['items'],self.o.search('检查',kind='work_events')['items'],self.o.events(),
                          self.o.understanding()['tasks'],self.o.task_understanding_context()['hypotheses'],
                          self.o.refresh(observation_id=ident)),
                         (None,unavailable,unavailable,{'error':{'code':'image_unavailable'}},None,[],[],[],[],[],
                          {'state':'unavailable','reason':'source_unavailable'}))
        for rows in (self.o.latest(),self.o.pending(),self.o.context()['current_sources']):
            self.assertNotIn(ident,[r['id'] for r in rows])

    def test_held_back_content_stays_out_after_a_wider_start_between_and_under_a_damaged_record(self):
        self.ready();ident=self.source();consent=self.server.consent
        stored=self.db.execute('SELECT consent_epoch FROM observation_frames WHERE id=?',(ident,)).fetchone()[0]
        def restart(unread,typed):
            self.server.share_typed_text=typed
            consent.epoch,consent.unread_at_start=stored,unread
            self.c.observations=self.o=ObservationService(self.c)
        self.addCleanup(setattr,consent,'unread_at_start',False)
        restart(True,False)
        self.assertIsNotNone(self.o.get(self.source('Linker warning: unused symbol',key='terminal')))
        restart(False,True)  # the wide grants are back and nothing is captured: what was held is readable again
        self.assertEqual(self.o.get(ident)['id'],ident)
        restart(False,False)
        self.assertIsNone(self.o.get(ident))
        self.assertEqual(self.db.execute('SELECT count(*) FROM observation_frames').fetchone()[0],0)
        for damaged in ('not json','','{}','null','5'):
            with self.subTest(damaged):
                restart(False,True);ident=self.source(key='again'+damaged)
                self.server.memory.set_setting('observation_held_signatures',damaged)
                restart(False,True)
                self.assertIsNone(self.o.get(ident))

    def test_a_search_a_pause_or_revocation_comes_during_returns_nothing(self):
        self.ready();ident=self.source();reply=self.finding(ident)
        reply['work_events'].append({**reply['work_events'][0],'title':'检查链接结果'})
        self.reply=reply;self.o.run_once()
        self.assertEqual(len(self.o.search('检查',kind='work_events')['items']),2)
        get,consent=self.o.get,self.server.consent
        for case,change,undo in (('paused',lambda:setattr(self.server,'paused_until',time.time()+60),
                                  lambda:setattr(self.server,'paused_until',None)),
                                 ('revoked',lambda:setattr(consent,'epoch',consent.epoch+1),lambda:None)):
            with self.subTest(case):
                def changed_after_the_first(ident,**kwargs):
                    row=get(ident,**kwargs)
                    if ident.startswith('work-'): change()
                    return row
                with patch.object(self.o,'get',changed_after_the_first):
                    self.assertEqual(self.o.search('检查',kind='work_events')['items'],[])
                undo()

    def test_an_update_keeps_a_store_whose_grants_stand_and_a_lost_grant_or_lower_level_empties_it(self):
        self.ready()
        now={'window_text':True,'page_text':True,'screenshots':False,'background_screenshots':False,'typed_text':True,'agent_sessions':True}
        released={kind:on for kind,on in now.items() if kind!='background_screenshots'}
        frames=lambda:self.db.execute('SELECT count(*) FROM observation_frames').fetchone()[0]
        def restart(permissions,level):
            with patch.object(self.server.consent,'snapshot',lambda:(permissions,self.server.consent.epoch)),patch.object(self.server.consent,'level',level):
                ObservationService(self.c)
        starts={'awareness on':restart,'awareness off':lambda permissions,level:forget_rescoped(self.server.memory,(permissions,level))}
        for name,start in starts.items():
            for stored in (released,now):
                for case,permissions,level,kept in (
                        ('unchanged',now,'focused',1),('a further kind, off',{**now,'later_kind':False},'focused',1),
                        ('typed text off',{**now,'typed_text':False},'focused',0),
                        ('a lower level',{**now,'window_text':False},'status',0),('a higher level',now,'window',1)):
                    with self.subTest(start=name,kinds=len(stored),case=case):
                        self.source(key=f'{name}{len(stored)}{case}')
                        self.server.memory.set_setting('observation_permission_signature',digest([stored,'focused']))
                        self.assertGreater(frames(),0)
                        start(permissions,level)
                        self.assertEqual(frames()>0,bool(kept))

    def test_a_store_kept_now_survives_a_further_kind_that_is_off(self):
        self.ready();self.source()
        permissions,epoch=self.server.consent.snapshot()
        with patch.object(self.server.consent,'snapshot',lambda:({**permissions,'later_kind':False},epoch)):
            ObservationService(self.c)
        self.assertEqual(self.db.execute('SELECT count(*) FROM observation_frames').fetchone()[0],1)

    def test_product_nonrecursive_memory_lock_and_search_cursor(self):
        self.ready();self.server.memory.lock=self.o.lock=threading.Lock()
        for i in range(35): self.source('Compile failed '+str(i),key='window-'+str(i))
        rows=[];cursor=None
        while True:
            result=self.o.search('Compile failed',limit=10,cursor=cursor,kind='raw')
            rows.extend(r['id'] for r in result['items']);cursor=result['next_cursor']
            if not cursor: break
        self.assertEqual(len(set(rows)),35)
        with self.assertRaises(ValueError):self.o.search(cursor='not-a-cursor')
        self.reply=self.finding(rows[0]);self.assertEqual(self.o.run_once()['state'],'completed')

    def test_newer_frames_are_interpreted_first_and_stale_frames_never(self):
        self.ready();now=time.time()
        for i in range(3):
            self.o.ingest('native_ax','Compile failed old '+str(i),source_key='old-'+str(i),at=now-3*3600)
        fresh=[self.o.ingest('native_ax','Compile failed new '+str(i),source_key='new-'+str(i),at=now-600) for i in range(3)]
        self.assertEqual({r['id'] for r in self.o.pending(3)},set(fresh))
        metrics=self.o.queue_metrics()
        self.assertEqual(self.o.backlog_count(),3);self.assertEqual(metrics['by_origin'],{'native_ax':3})
        self.assertEqual(metrics['all_characters'],{self.o.character:3})
        self.assertLessEqual(metrics['oldest_pending_age_seconds'],600+60)
        self.reply=self.finding(fresh[0],'Compile failed')
        with patch('character_agent.services.observation.BATCH_SOURCES',3):
            self.assertEqual(self.o.run_once()['state'],'completed')
            self.assertEqual(self.o.backlog_count(),0)
            self.o.run_once()
        processed={r[0] for r in self.db.execute('SELECT id FROM observation_processed')}
        self.assertEqual(processed,set(fresh))
        for i in range(70): self.o.ingest('native_ax','Compile failed later '+str(i),source_key='later-'+str(i),at=now-3*3600)
        self.assertGreater(self.o.interval(),60)

    def hooks(self,count,now):
        return [self.o.ingest('input_event',dump({'tool_input':{'command':f'make step {i}'},'tool_response':'ok '*40}),
            source_key=f'hook-{i%4}',at=now-100+i*.1,metadata={'kind':'live_hook','app':'claude','label':f'session-{i%4}',
            'bundle_id':'com.anthropic.claudefordesktop','role':'tool_end','subrole':'Bash'}) for i in range(count)]

    def test_hook_frames_reach_the_worklog_only_with_agent_sessions(self):
        self.ready();since=time.time()-3600;self.hooks(3,time.time())
        worklog=WorkLogService.__new__(WorkLogService)
        self.assertEqual(len(worklog._frames(self.o,since)),3)
        self.server.share_agent_sessions=False;self.server.sync_privacy()
        self.assertEqual(worklog._frames(self.o,since),[])
        self.assertEqual(self.hooks(3,time.time()),[None]*3)

    def test_the_worklog_judges_its_hook_frames_by_one_consent_read_unless_consent_changes_while_it_does(self):
        self.ready();since=time.time()-3600;hooks=self.hooks(100,time.time())
        worklog=WorkLogService.__new__(WorkLogService)
        consent,allowed,reads=self.server.consent,self.o.allowed,[]
        snapshot=consent.snapshot
        with patch.object(consent,'snapshot',lambda:(reads.append(1),snapshot())[1]):
            self.assertEqual([f['id'] for f in worklog._frames(self.o,since)],hooks)
        self.assertLessEqual(len(reads),4)

        def revoking(requires=()):  # the switch goes off once the first frame is judged
            answer=allowed(requires)
            if self.server.share_agent_sessions:
                self.server.share_agent_sessions=False;self.server.sync_privacy()
            return answer
        with patch.object(self.o,'allowed',revoking):
            self.assertEqual(worklog._frames(self.o,since),[])
        self.server.share_agent_sessions=True;self.server.sync_privacy()
        later=self.hooks(3,time.time())
        self.assertEqual([f['id'] for f in worklog._frames(self.o,since)],later)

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
        self.ready();attention=self.server.attention=AttentionStore(self.root/'attention.sqlite',Blacklist(deny_blacklist(self.root/'blacklist.json')))
        self.server.share_agent_sessions=True;self.server.share_typed_text=False;self.server.sync_privacy()
        body={'session_id':'consented-tools','tool_name':'exec_command',
              'tool_input':{'command':'echo Compile failed'},'tool_output':'Compile failed: missing declaration'}
        try:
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
        finally: attention.db.close();self.server.attention=None

    def test_agent_sessions_off_keeps_no_live_hook_content_even_with_typed_text(self):
        self.ready();attention=self.server.attention=AttentionStore(self.root/'attention.sqlite',Blacklist(deny_blacklist(self.root/'blacklist.json')))
        self.server.share_agent_sessions=False;self.server.sync_privacy()
        bodies=[('PostToolUse',{'tool_input':{'command':'echo private'},'tool_output':'private output'}),
                ('Stop',{'result':'private result','last_assistant_message':'private answer'}),
                ('UserPromptSubmit',{'prompt':'private prompt'})]
        try:
            for kind,content in bodies:
                body={'session_id':kind,**content}
                event=normalize_codex({**body,'hook_event_name':kind})
                self.assertIsNone(self.o.ingest_hook(event,body,origin='human',typed_generation=attention.typed_generation))
                self.server.record_agent_event(event,body)
            self.o.ingest_inputs(attention.recent_events(time.time()-600))
            self.assertEqual(self.db.execute('SELECT count(*) FROM observation_frames').fetchone()[0],0)
        finally: attention.db.close();self.server.attention=None

    def test_revoking_agent_sessions_deletes_live_frames_and_derived_summaries(self):
        self.ready();attention=self.server.attention=AttentionStore(self.root/'attention.sqlite',Blacklist(deny_blacklist(self.root/'blacklist.json')))
        config=self.root/'privacy.json';self.server.privacy_config=config
        self.server.share_agent_sessions=True
        config.write_text(dump({'share_typed_text':True,'share_agent_sessions':True}), encoding='utf-8')
        self.server.sync_privacy()
        body={'session_id':'revoke-tools','tool_input':{'command':'echo Compile failed'},'tool_output':'Compile failed'}
        try:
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
        finally: attention.db.close();self.server.attention=None

    def test_a_coding_session_source_is_listed_with_a_readable_summary(self):
        self.ready();attention=self.server.attention=AttentionStore(self.root/'attention.sqlite',Blacklist(deny_blacklist(self.root/'blacklist.json')))
        try:
            hooks=[({'session_id':'readable','tool_name':'exec_command','tool_input':{'command':'cargo build'},'tool_output':'ok'},'PostToolUse','cargo build'),
                   ({'session_id':'readable','prompt':'修一下渲染'},'UserPromptSubmit','修一下渲染')]
            expected={}
            for body,kind,summary in hooks:
                ident=self.o.ingest_hook(normalize_codex({**body,'hook_event_name':kind}),body,origin='human',typed_generation=attention.typed_generation)
                self.assertIsNotNone(ident);expected[ident]=summary
            items=self.o.search(kind='raw')['items']
            self.assertEqual({item['id']:item['metadata'].get('summary') for item in items},expected)
            self.assertTrue(all(item['excerpt'].startswith('{') for item in items))  # the stored content itself is unchanged
        finally: attention.db.close();self.server.attention=None

    def test_sharing_one_more_kind_keeps_what_is_stored_readable_and_a_revocation_takes_its_kind(self):
        self.ready();config=self.root/'privacy.json';self.server.privacy_config=config
        config.write_text(dump({'share_window_text':True,'share_screenshots':False}), encoding='utf-8')
        self.server.sync_privacy()
        ident=self.source();self.reply=self.finding(ident)
        self.assertEqual(self.o.run_once()['state'],'completed')
        self.assertTrue(self.o.events())
        config.write_text(dump({'share_window_text':True,'share_screenshots':True}), encoding='utf-8')
        self.server.sync_privacy()
        self.assertTrue(self.server.consent.snapshot()[0]['screenshots'])
        self.assertIsNotNone(self.o.get(ident))
        self.assertTrue(self.o.events())
        self.assertEqual([item['id'] for item in self.o.search(kind='raw')['items']],[ident])
        config.write_text(dump({'share_window_text':False,'share_screenshots':True}), encoding='utf-8')
        self.server.sync_privacy()
        self.assertIsNone(self.o.get(ident))
        for table in ('observation_frames','observation_work_events'):
            self.assertEqual(self.db.execute('SELECT count(*) FROM '+table).fetchone()[0],0,table)

    def test_character_switch_during_packet_build_never_egresses_mixed_roles(self):
        self.ready();self.source();build=self.o._evidence
        def racing_build():
            rows,tasks,packet=build();self.server.character='birch';return rows,tasks,packet
        with patch.object(self.o,'_evidence',racing_build):
            with self.assertRaisesRegex(ValueError,'observation_source_changed'):self.o.run_once()
        self.assertEqual(self.sessions,[])

    def test_a_quote_that_is_not_verbatim_drops_only_its_item(self):
        self.ready();ident=self.source()
        value=self.finding(ident)
        value['observed_facts'].append({'text':'编造的事实','evidence':[{'observation_id':ident,'quote':'not in the source text'}]})
        self.o.validate(value)
        self.assertEqual([f['text'] for f in value['observed_facts']],['编译报告缺少声明'])
        self.assertEqual(len(value['work_events']),1)

    def test_live_hook_releases_attention_lock_and_rechecks_capture_generation(self):
        self.ready();attention=self.server.attention=AttentionStore(self.root/'attention.sqlite',Blacklist(deny_blacklist(self.root/'blacklist.json')))
        body={'session_id':'lock-test','tool_name':'exec_command','tool_input':{'command':'echo allowed'}}
        event=normalize_codex({**body,'hook_event_name':'PostToolUse'});ingest=self.o.ingest
        def checked(*args,**kwargs):
            acquired=attention.lock.acquire(False);self.assertTrue(acquired)
            if acquired:attention.lock.release()
            return ingest(*args,**kwargs)
        try:
            with patch.object(self.o,'ingest',checked):self.server.record_agent_event(event,body)
            self.assertEqual(self.actions(),1);self.o.clear()
            observed=self.server.egress.observed
            def revoke(value):attention.typed_generation+=1;return observed(value)
            with patch.object(self.server.egress,'observed',revoke):
                self.assertIsNone(self.o.ingest_hook(event,body,typed_generation=attention.typed_generation))
            self.assertEqual(self.actions(),0)
        finally:attention.db.close();self.server.attention=None

    def test_a_step_that_fails_once_does_not_end_the_loop(self):
        self.ready();now=time.time();self.o.clock=lambda:now;self.o.dirty_at=None;runs=[]
        prune=self.o.prune;failures=[RuntimeError('database is locked')]
        def flaky():
            if failures:raise failures.pop()
            prune()
        with self.assertLogs('character_agent.services.observation','ERROR'), \
                patch.object(self.o,'prune',flaky),patch.object(self.o,'next_scope',return_value=self.o), \
                patch.object(self.o,'interval',return_value=MIN_GAP),patch.object(self.o,'run_once',lambda:runs.append(1)):
            self.o.last_attempt=now-MIN_GAP-40;self.tick(3)
            self.assertEqual(failures,[]);self.assertTrue(runs)

    def test_retention_drops_the_screenshot_then_the_text_and_metadata_then_the_frame(self):
        self.ready();now=time.time();self.o.clock=lambda:now
        png=b'\x89PNG\r\n\x1a\n'+b'\x00\x00\x00\rIHDR'+(640).to_bytes(4,'big')+(480).to_bytes(4,'big')+b'fake-test-pixels'
        image=self.o.ingest_image(7,'request-one',png,{'app':'Canvas','bundle_id':'fixture.canvas','title':'Private board'},consent='screenshots')
        nodes=[{'id':n,'role':'AXStaticText','value':'row '+str(n)} for n in range(3)]
        body='Compile failed: private body'
        text=self.source(body,nodes=nodes,title='Private title')
        hook=self.o.ingest('input_event',dump({'tool_response':'ok'}),source_key='hook',metadata={'kind':'live_hook','app':'claude',
            'label':'s1','doc':'/repo','role':'tool_end','subrole':'Bash','ts':now,'id':'event-one','cwd_title':'Private'})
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
        at(TEXT_KEEP_S+1)
        self.assertEqual(stored(text),('',None,{'app':'Xcode','bundle_id':'fixture.editor','title':'Private title','nodes_sha256':hashlib.sha256(dump(nodes).encode()).hexdigest(),'nodes_count':3}))
        self.assertEqual(stored(image)[2],{'app':'Canvas','bundle_id':'fixture.canvas','title':'Private board'})
        self.assertEqual(stored(hook),('',None,{'kind':'live_hook','app':'claude','label':'s1','doc':'/repo','role':'tool_end','subrole':'Bash','ts':now}))
        self.assertEqual((self.o.get(text)['text'],self.o.get(text)['content_hash']),('',content_hash))
        # An unchanged recapture brings back the text the frame had lost.
        self.assertEqual(self.source(body,nodes=nodes,title='Private title'),text)
        self.assertEqual(stored(text)[0],body)
        at(FRAME_KEEP_S-1);self.assertIsNotNone(stored(image))
        at(FRAME_KEEP_S+1)
        self.assertIsNone(stored(image));self.assertIsNone(stored(hook));self.assertEqual(stored(text)[0],'')
        self.assertIsNone(self.db.execute('SELECT 1 FROM observation_content WHERE hash=?',(hashlib.sha256(png).hexdigest(),)).fetchone())

    LOG='Compile failed: missing RenderTarget declaration\n'+'build step ok\n'*40
    def interpreted(self,now,**extra):
        """The clock fixed at now, LOG interpreted on the editor source, and a due check."""
        self.ready();self.o.clock=lambda:now
        ident=self.source(self.LOG,**extra);self.reply=self.finding(ident)
        self.assertEqual(self.o.run_once()['state'],'completed')
        return lambda:self.o.clock()-self.o.last_attempt>=self.o.interval()

    def tick(self,turns=2):
        """Runs the scheduler loop for turns seconds at the current clock."""
        class Turns:
            def __init__(self,count):self.count=count
            def wait(self,timeout):self.count-=1;return self.count<0
            def is_set(self):return False
            def set(self):pass
        stopped=self.o.stopped;self.o.worker=None;self.o.stopped=Turns(turns)
        try:self.o.start();self.o.worker.join(5)
        finally:self.o.stopped=stopped;self.o.worker=None

    def attempts(self):
        return self.db.execute("SELECT count(*) FROM semantic_attempts WHERE purpose='observation_interpret'").fetchone()[0]

    def test_a_small_text_change_waits_without_a_model_call(self):
        now=time.time();due=self.interpreted(now)
        self.o.clock=lambda:now+5;self.source(self.LOG+'streamed reply chunk 30 chars.')
        self.o.clock=lambda:now+300;self.assertFalse(due())
        self.tick();self.assertEqual(self.attempts(),1)
        self.assertEqual(self.o.last_attempt,now)
        self.assertEqual(self.o.backlog_count(),1)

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
        self.assertFalse(self.server.observation_paused());self.assertIsNone(self.server.quiet_until)

    def test_a_model_written_authority_stays_an_inferred_hypothesis(self):
        self.ready();a=self.source()
        self.reply=self.finding(a);self.reply['task_updates'][0]['authority']='user_correction_of_hypothesis'
        self.assertEqual(self.o.run_once()['state'],'completed')
        [hypothesis]=self.o.task_understanding_context()['hypotheses']
        self.assertEqual((hypothesis['state'],hypothesis['authority']),('active','inferred_hypothesis'))

    def test_an_answer_without_evidence_requests_is_stored(self):
        self.ready();a=self.source()
        self.reply=self.finding(a)
        self.assertEqual(self.o.run_once()['state'],'completed')
        body=json.loads(self.db.execute('SELECT body FROM observation_analyses').fetchone()[0])
        self.assertNotIn('evidence_requests',body)
        self.assertEqual(body['uncertainties'],['尚无测试证据'])
        self.assertEqual(self.o.task_understanding_context()['hypotheses'][0]['confidence'],.9)


if __name__=='__main__':unittest.main()
