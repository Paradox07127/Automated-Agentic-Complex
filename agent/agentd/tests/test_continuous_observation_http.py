"""Native payloads and authorized observation tools through the actual HTTP server."""
import base64
import json
from pathlib import Path
import sys
import time
import unittest

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import test_server
import test_observation_briefs_http as fixture
from observation.attention import AttentionStore
from observation.capture import CaptureManager
from observation.blacklist import Blacklist
from observation.summary import Summarizer, summarize
from observation.timeline import Timeline
from support import budget_store, deny_blacklist  # noqa: E402


class ObservationHTTPTests(fixture.BriefHTTPFixture):
    def request(self,method,path,body=None,token=test_server.UI,timeout=20):
        return test_server.ServerTest.request(self,method,path,body,token,timeout)

    def ready(self):
        window={'app':'Fixture','bundle_id':'fixture.editor','window_id':7,'title':'Long log'}
        self.server.capture=CaptureManager(self.server.feed,Blacklist(deny_blacklist(self.root/'blacklist.json')),lambda:window,budget_store(self),share_text=True,vision=object())
        self.server.capture.on_image=self.c.observations.ingest_image
        self.server.sync_privacy();return window

    def test_ui_token_only_a_long_text_is_stored_once_and_read_in_ranges(self):
        window=self.ready();text='START '+ 'x'*200000+' LATE_ERROR: missing declaration'
        for token in (test_server.HOOK,test_server.EVENTS,None):
            self.assertEqual(self.request('GET','/observation/sources',token=token)[0],401)
        for _ in range(2): self.assertEqual(self.request('POST','/context/text',{**window,'source':'ax','text':text})[0],202)
        self.assertEqual(self.db.execute('SELECT f.id,c.text FROM observation_frames f JOIN observation_content c ON c.hash=f.content_hash').fetchall(),
            [(self.request('GET','/observation/sources')[1]['items'][0]['id'],text)])
        row=self.request('GET','/observation/sources?query=LATE_ERROR')[1]['items'][0]
        path='/observation/sources/'+row['id']
        self.assertEqual(self.request('GET',path+'?offset=64000')[1]['text'],text[64000:80000])
        self.assertEqual(self.request('GET',path+'?offset=-1')[0],400)

    def test_the_ten_minute_summary_reads_what_each_text_switch_lets_in(self):
        """A switch of its own text is enough; turned off, its text and the summaries made from it go."""
        window=self.ready();blacklist=self.server.capture.blacklist
        self.server.attention=AttentionStore(self.root/'attention.sqlite',blacklist)
        self.addCleanup(self.server.attention.close)
        self.server.timeline=timeline=Timeline(self.root/'timeline.sqlite',blacklist)
        self.addCleanup(timeline.close)
        self.server.privacy_config=config=self.root/'config.json'
        def share(**on):
            config.write_text(json.dumps({'observe_activity':True,'share_actions':False}|{f'share_{k}':v for k,v in on.items()}),encoding='utf-8')
            self.server.sync_privacy()
        def summary(marks):
            """The marks the one summary of this ten minutes read, stored with it."""
            read=[]
            def run(instructions,evidence,current):
                read.extend(m for m in marks if m in evidence['record'])
                return {'title':'t','summary':' '.join(read),'threads':[]}
            for segment in timeline.segments(): summarize(timeline,segment['segment'],run,Summarizer(self.server).recording)
            return read
        tab={'url_host':'news.test','title':'News','browser_session':'s','tab_id':1}
        marks={'window_text':'屏幕上的字','page_text':'网页里的字','typed_text':'打出来的字'}
        def observe():
            self.request('POST','/context/text',{**window,'source':'ax','text':'x'})
            asked=[r['request_id'] for r in self.server.capture.observations_snapshot() if r['mode']=='ocr' and r['status']=='pending']
            for ident in asked: self.request('POST','/context/text',{**window,'source':'ocr','request_id':ident,'text':marks['window_text']+'\n第二行'})
            self.request('POST','/context/browser',{'type':'page','ts':time.time(),**tab,'text':marks['page_text']},test_server.HOOK)
            self.request('POST','/context/events',{'events':[{'ts':time.time()+n/100,'kind':'value','app':'Fixture','window':'Long log','label':str(n),
                                                              'value':marks['typed_text']+str(n)} for n in range(3)]})
        for switch,mark in marks.items():
            with self.subTest(switch=switch):
                timeline.clear();self.server.capture.clear();self.server.capture.windows.clear()
                share(**{switch:True})
                observe()
                self.assertEqual(summary(marks.values()),[mark])
                self.assertTrue(timeline.summarized())
                share()
                self.assertEqual((timeline.summarized(),[r for s in timeline.segments() for r in timeline.records(s['segment']) if r['text'] or r['tree']]),(set(),[]))
                self.assertFalse(Summarizer(self.server).recording())
        blacklist.add('app_names','Fixture')
        share(window_text=True,typed_text=True);timeline.clear();self.server.capture.clear();self.server.capture.windows.clear()
        observe()
        self.assertEqual(timeline.segments(),[])

    def test_excluding_an_app_keeps_records_or_deletes_only_that_apps(self):
        self.ready();o=self.c.observations;now=time.time()
        self.server.attention=AttentionStore(self.root/'attention.sqlite',self.server.capture.blacklist)
        self.addCleanup(self.server.attention.close)
        frames={app:o.ingest('native_ax','notes of '+app,metadata={'app':app,'bundle_id':'x.'+app,'title':app},source_key='k-'+app,at=now-10)
                for app in ('Xapp','Yapp')}
        with self.db:
            self.db.executemany('INSERT INTO observation_work_events VALUES(?,?,?,?,?,?,?)',
                [('work-'+app,self.server.character,now-5,app,json.dumps({'title':app}),json.dumps([o.dependency(o.get(ident))]),'analysis')
                 for app,ident in frames.items()])
        rows=lambda:(sorted(r[0] for r in self.db.execute('SELECT id FROM observation_frames')),  # noqa: E731
                     sorted(r[0] for r in self.db.execute('SELECT id FROM observation_work_events')))
        kept=rows();self.assertEqual(len(kept[0]),2)
        exclude=lambda delete:self.request('POST','/blacklist',{'field':'app_names','value':'Xapp','delete_existing':delete})[0]  # noqa: E731
        self.assertEqual(exclude(False),200)
        self.assertEqual(rows(),kept)
        self.assertEqual(exclude(True),200)
        self.assertEqual(rows(),([frames['Yapp']],['work-Yapp']))

    def test_a_looked_at_window_known_only_by_the_look_is_judged_and_deleted_by_its_metadata(self):
        self.ready();blacklist=self.server.capture.blacklist
        self.server.attention=AttentionStore(self.root/'attention.sqlite',blacklist)
        self.addCleanup(self.server.attention.close)
        png=b'\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR'+(16).to_bytes(4,'big')*2+b'pixels'
        blacklist.add('bundle_ids','x.Xapp',allow=True)
        for mode in ('allow','deny'):  # deny last: the exclusion below reads its frame
            with self.subTest(mode=mode):
                blacklist.set_mode(mode)
                window={'window_id':77,'pid':9,'app':'Xapp','bundle_id':'x.Xapp','title':'Payroll'}
                status,looked=self.server.look(window=window);self.assertEqual(status,202,looked)
                ident=looked['request_id']
                self.assertEqual(self.request('POST','/context/image',{'request_id':ident,'window_id':77,
                    'png_base64':base64.b64encode(png).decode()})[0],202)
        stored=lambda:[json.loads(m) for m, in self.db.execute('SELECT metadata FROM observation_frames')]  # noqa: E731
        self.assertEqual({(m['app'],m['bundle_id'],m['title']) for m in stored()},{('Xapp','x.Xapp','Payroll')})
        self.assertEqual(self.request('POST','/blacklist',{'field':'app_names','value':'Xapp','delete_existing':True})[0],200)
        self.assertEqual(stored(),[])
        self.assertEqual(self.server.capture.observations_snapshot(),[])


if __name__=='__main__':unittest.main()
