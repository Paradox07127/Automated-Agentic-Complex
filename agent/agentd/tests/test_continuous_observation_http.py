"""Native payloads, authorized observation tools and the reports through the actual HTTP server."""
import base64
import datetime
import json
from pathlib import Path
import sys
import threading
import time

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import test_server
from brain.egress import EgressPolicy
from character_agent.integration import CharacterAgentController
from infra.canonical_json import dump
from observation.attention import AttentionStore
from observation.capture import CaptureManager
from observation.blacklist import Blacklist
from observation.summary import Summarizer, summarize
from models.usage import UsageMeter
import support
from support import open_timeline, give_stores, HANG, add_episode, budget_store, clock_tick, wait_for, typed  # noqa: E402
from test_character_agent_runtime import FakeSession


class ObservationHTTPTests(test_server.FeedServerCase):
    def setUp(self):
        super().setUp()
        self.port=self.server.server_port
        self.root=Path(self.tmp.name)/'agent';self.root.mkdir()
        self.db=give_stores(self,self.server,self.root);self.server.egress=EgressPolicy()
        self.server.usage=UsageMeter(self.db)
        self.server.share_screen_text=self.server.share_typed_text=True
        self.started,self.release=threading.Event(),threading.Event()
        def factory(definitions):
            def script(session,prompt,options):
                self.started.set();self.release.wait(HANG)
                yield {'type':'result','success':True,'model':'fixture','text':dump({'headline':'交了周报','projects':[],'open_loops':[],'suggestions':['补上附件']})}
            return FakeSession(script)
        self.c=CharacterAgentController(self.server,self.root,session_factory=factory)
        self.addCleanup(self.release.set)
        self.c.settings.save({'backend':'codex','runtime_source':'local'})
        self.server.character_agent=self.c

    request=support.request

    def ready(self):
        window={'app':'Fixture','bundle_id':'fixture.editor','window_id':7,'title':'Long log'}
        self.server.capture=CaptureManager(self.server.feed,Blacklist(self.root/'blacklist.json'),lambda:window,budget_store(self),share_text=True,vision=object())
        self.server.capture.on_image=self.c.observations.ingest_image
        self.server.sync_privacy();return window

    def test_ui_token_only_a_long_text_is_stored_once_and_read_in_ranges(self):
        window=self.ready();self.server.attention=AttentionStore(self.root/'attention.sqlite',self.server.capture.blacklist)
        self.addCleanup(self.server.attention.close)
        timeline=open_timeline(self,self.root/'timeline.sqlite',self.server.capture.blacklist,self.server)
        text='START '+ 'x'*200000+' LATE_ERROR: missing declaration'
        for token in (support.HOOK,support.EVENTS,None):
            self.assertEqual(self.request('GET','/observation/sources',token=token)[0],401)
        for _ in range(2): self.assertEqual(self.request('POST','/context/text',{**window,'source':'ax','text':text})[0],202)
        self.assertEqual(timeline.db.execute("SELECT 'rec-'||id,tree_text FROM timeline").fetchall(),
            [(self.request('GET','/observation/sources')[1]['items'][0]['id'],text)])
        row=self.request('GET','/observation/sources?query=LATE_ERROR')[1]['items'][0]
        path='/observation/sources/'+row['id']
        self.assertEqual(self.request('GET',path+'?offset=64000')[1]['text'],text[64000:80000])
        self.assertEqual(self.request('GET',path+'?offset=-1')[0],400)

    def test_a_window_the_shell_may_not_show_is_no_missing_system_permission(self):
        self.ready();recorded=[]
        self.server.errors.record=lambda code,text,**_:recorded.append((code,text))
        self.assertEqual(self.request('POST','/context/image',{'request_id':'0'*32,'window_id':7,'error':'permission_denied'})[0],404)
        self.assertNotIn('permission_denied',[code for code,_ in recorded],'nobody asked for that picture')
        recorded.clear()
        for error,told in (('blocked',[]),('permission_denied',[('permission_denied','screen_recording denied: window capture')])):
            with self.subTest(error=error):
                ident=self.server.capture.look()[1]['request_id']
                self.assertEqual(self.request('POST','/context/image',{'request_id':ident,'window_id':7,'error':error}),(200,{'request_id':ident,'status':'declined'}))
                self.assertEqual(recorded,told)

    def test_the_ten_minute_summary_reads_what_each_text_switch_lets_in(self):
        """A switch of its own text is enough; turned off, its text and the summaries made from it go."""
        window=self.ready();blacklist=self.server.capture.blacklist
        self.server.attention=AttentionStore(self.root/'attention.sqlite',blacklist)
        self.addCleanup(self.server.attention.close)
        timeline=open_timeline(self,self.root/'timeline.sqlite',blacklist,self.server)
        self.server.privacy_config=config=self.root/'config.json'
        def share(**on):
            config.write_text(json.dumps({f'share_{k}':v for k,v in on.items()}),encoding='utf-8')
            self.server.sync_privacy()
        def summary(marks):
            """The marks the one summary of this ten minutes read, stored with it."""
            read=[]
            def run(instructions,evidence,current):
                read.extend(m for m in marks if m in evidence['record'])
                return {'title':'t','summary':' '.join(read),'threads':[],'tasks':[]}
            for segment in timeline.segments(): summarize(timeline,segment['segment'],run,Summarizer(self.server).recording)
            return read
        marks={'window':'屏幕上的字','typed':'打出来的字'}
        def observe():
            clock_tick()  # what is no newer than the last clear is dropped
            self.request('POST','/context/text',{**window,'source':'ax','text':'x'})
            asked=[r['request_id'] for r in self.server.capture.observations_snapshot() if r['mode']=='ocr' and r['status']=='pending']
            for ident in asked: self.request('POST','/context/text',{**window,'source':'ocr','request_id':ident,'text':marks['window']+'\n第二行'})
            self.request('POST','/context/timeline',{'records':[typed(time.time()+n/100,marks['typed']+str(n),app='Fixture',window_title='Long log')
                                                                for n in range(3)]})
        for switch,read in (('screen_text',[marks['window']]),('typed_text',[marks['typed']])):
            with self.subTest(switch=switch):
                timeline.clear();self.server.summaries.clear();self.server.capture.clear();self.server.capture.windows.clear()
                share(**{switch:True})
                observe()
                self.assertEqual(summary(marks.values()),read)
                self.assertTrue(timeline.summaries.summarized())
                share()
                self.assertEqual((timeline.summaries.summarized(),[r for s in timeline.segments() for r in timeline.records(s['segment']) if r['text'] or r['tree']]),(set(),[]))
                self.assertFalse(Summarizer(self.server).recording())
        timeline.clear();self.server.summaries.clear();self.server.capture.clear();self.server.capture.windows.clear()
        share(screen_text=True)
        self.request('POST','/context/text',{**window,'source':'ax','text':marks['window']})
        self.assertEqual(summary(marks.values()),[],'the recorded actions bring what a window\'s controls give')
        blacklist.add('app_names','Fixture')
        share(screen_text=True,typed_text=True);timeline.clear();self.server.summaries.clear();self.server.capture.clear();self.server.capture.windows.clear()
        observe()
        self.assertEqual(timeline.segments(),[])

    def test_excluding_an_app_keeps_records_or_deletes_only_that_apps(self):
        self.ready();o=self.c.observations;now=time.time()
        self.server.attention=AttentionStore(self.root/'attention.sqlite',self.server.capture.blacklist)
        self.addCleanup(self.server.attention.close)
        png=b'\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR'+(16).to_bytes(4,'big')*2+b'pixels'
        frames={app:o.ingest_image(n,'request',png+app.encode(),{'app':app,'bundle_id':'x.'+app,'title':app},consent='screenshots')
                for n,app in enumerate(('Xapp','Yapp'))}
        rows=lambda:sorted(r[0] for r in self.server.activity_db.execute('SELECT id FROM observation_frames'))  # noqa: E731
        kept=rows();self.assertEqual(len(kept),2)
        exclude=lambda delete:self.request('POST','/blacklist',{'field':'app_names','value':'Xapp','delete_existing':delete})[0]  # noqa: E731
        self.assertEqual(exclude(False),200)
        self.assertEqual(rows(),kept)
        self.assertEqual(exclude(True),200)
        self.assertEqual(rows(),[frames['Yapp']])

    def test_a_looked_at_window_known_only_by_the_look_is_judged_and_deleted_by_its_metadata(self):
        self.ready();blacklist=self.server.capture.blacklist
        self.server.attention=AttentionStore(self.root/'attention.sqlite',blacklist)
        self.addCleanup(self.server.attention.close)
        png=b'\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR'+(16).to_bytes(4,'big')*2+b'pixels'
        window={'window_id':77,'pid':9,'app':'Xapp','bundle_id':'x.Xapp','title':'Payroll'}
        status,looked=self.server.look(window=window);self.assertEqual(status,202,looked)
        ident=looked['request_id']
        self.assertEqual(self.request('POST','/context/image',{'request_id':ident,'window_id':77,
            'png_base64':base64.b64encode(png).decode()})[0],202)
        stored=lambda:[json.loads(m) for m, in self.server.activity_db.execute('SELECT metadata FROM observation_frames')]  # noqa: E731
        self.assertEqual({(m['app'],m['bundle_id'],m['title']) for m in stored()},{('Xapp','x.Xapp','Payroll')})
        self.assertEqual(self.request('POST','/blacklist',{'field':'app_names','value':'Xapp','delete_existing':True})[0],200)
        self.assertEqual(stored(),[])
        self.assertEqual(self.server.capture.observations_snapshot(),[])

    def test_a_report_is_written_when_asked_for_listed_and_deleted_for_good(self):
        day=datetime.date.today()-datetime.timedelta(days=1);noon=datetime.datetime.combine(day,datetime.time(12)).timestamp()
        path='/observation/briefs';ask=lambda **body:self.request('POST',path,body)  # noqa: E731
        ident=f'daily-{day}'
        self.assertEqual(ask(),(202,{'id':ident,'state':'empty'}))
        self.assertEqual(ask(date=str(datetime.date.today())),(400,{'error':'brief_period_incomplete'}))
        add_episode(self.server.episodes,noon,noon+60,'周报','写完了周报',run_id='r1')
        self.assertEqual(ask(period='daily',date=str(day)),(202,{'id':ident,'state':'running'}))
        self.assertTrue(self.started.wait(HANG))
        self.assertEqual([(a['id'],a['state']) for a in self.request('GET',path)[1]['attempts']],[(ident,'running')])
        self.assertEqual(ask(),(409,{'error':'brief_busy'}))
        self.release.set()
        listed=lambda:[(r['id'],r['headline'],r['suggestions']) for r in self.request('GET',path)[1]['reports']]  # noqa: E731
        self.assertTrue(wait_for(listed,timeout=HANG))
        self.assertEqual(listed(),[(ident,'交了周报',['补上附件'])])
        self.assertTrue(wait_for(lambda:ask()[1].get('state')=='completed',timeout=HANG))
        self.assertEqual(self.request('DELETE',f'{path}/{ident}'),(200,{'id':ident,'state':'dismissed'}))
        self.assertEqual((listed(),ask()[1]['state']),([],'dismissed'))
