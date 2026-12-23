"""What cites a hidden frame goes with it, and a held understanding follows consent, the lists and the character."""
import time
import unittest

from support import budget_store, deny_blacklist
import test_continuous_observation as base
from infra.canonical_json import dump
from observation.attention import AttentionStore
from observation.blacklist import Blacklist
from observation.capture import CaptureManager


PNG=b'\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR'+(16).to_bytes(4,'big')*2


class ObservationQueueTests(unittest.TestCase):
    setUp=base.ObservationTests.setUp
    tearDown=base.ObservationTests.tearDown
    factory=base.ObservationTests.factory
    ready=base.ObservationTests.ready
    source=base.ObservationTests.source
    finding=base.ObservationTests.finding

    def work_event(self):
        self.ready();frame=self.source()
        self.reply=self.finding(frame);self.o.run_once()
        return self.server.activity_db.execute('SELECT id FROM observation_work_events').fetchone()[0]

    def store_event(self,ident,cited,analysis):
        deps=dump([self.o.dependency(self.o.get(c)) for c in cited])
        self.server.activity_db.execute('INSERT INTO observation_work_events VALUES(?,?,?,?,?,?,?)',
            (ident,self.o.character,time.time(),ident,dump({'title':ident,'summary':'quotes the window'}),deps,analysis))
        self.server.activity_db.execute('INSERT OR IGNORE INTO observation_analyses VALUES(?,?,?,?,?,?)',(analysis,self.o.character,time.time(),'run',dump({}),deps))
        self.server.activity_db.commit()

    def test_delete_existing_removes_what_cites_a_hidden_frame_through_work_events(self):
        work=self.work_event()
        self.store_event('work-second',[work],'analysis-second')
        self.store_event('work-third',['work-second'],'analysis-third')
        self.o.forget_hidden(lambda window:window.get('app')=='Xcode',True)
        for table in ('observation_analyses','observation_work_events'):
            self.assertEqual(self.server.activity_db.execute('SELECT id FROM '+table).fetchall(),[],table)

    def understood(self):
        """An analysis whose understanding has been read once."""
        self.work_event()
        self.assertEqual(self.tasks(),['render-fix'])

    def tasks(self):
        current=self.o.understanding()
        if not current['tasks']: self.assertNotIn('Compile failed',dump(current))
        return [t['task_key'] for t in current['tasks']]

    def test_the_understanding_read_follows_a_consent_switch_turned_off(self):
        self.understood()
        self.server.capture.share_text=False
        self.assertEqual(self.tasks(),[])

    def test_the_understanding_read_follows_a_blacklist_entry_added_without_a_store_write(self):
        attention=self.server.attention=AttentionStore(self.root/'attention.sqlite',Blacklist(deny_blacklist(self.root/'blacklist.json')))
        try:  # closed here: tearDown deletes the folder before addCleanup callbacks run
            self.understood()
            attention.blacklist.add('app_names','Xcode')
            self.assertEqual(self.tasks(),[])
            attention.blacklist.remove('app_names','Xcode')
            self.assertEqual(self.tasks(),['render-fix'])
        finally: attention.db.close();self.server.attention=None

    def test_a_window_without_text_is_pictured_for_each_run_and_leaves_the_users_own_looks_room(self):
        clock,front=[time.time()],{'app':'Canvas','bundle_id':'x.canvas','window_id':9,'title':'Board'}
        self.ready();self.o.clock=lambda:clock[0]
        self.server.share_background_screenshots=self.server.share_screenshots=True
        capture=self.server.capture=CaptureManager(self.server.feed,self.server.capture.blacklist,lambda:front,
            budget_store(self),clock=lambda:clock[0],vision=object(),per_day=1500,share_text=True)
        capture.on_image=self.o.ingest_image
        self.server.sync_privacy()
        taken,runs,seen=[],[],[0]
        def run():
            runs.append(clock[0]-taken[-1]);self.o.last_attempt=clock[0]
            self.server.activity_db.execute("INSERT OR IGNORE INTO observation_processed SELECT id,'analysis',? FROM observation_frames",(clock[0],));self.server.activity_db.commit()
            self.o._queue_moved()
        self.o.run_once=run
        def second(at):
            clock[0]+=1
            if at%30==0:
                body={**front,'text':f'tool {at}','source':'ax','secure_input':False,'request_id':None}
                capture.text(body);self.o.ingest_text(body)
            capture.tick()
            for item in self.server.feed.since(seen[0]):
                seen[0]=item['seq']
                if item['event']=='request' and item['data']['mode']=='image' and item['data']['reason']!='look':
                    taken.append(clock[0])
                    self.assertEqual(capture.image(item['data']['request_id'],9,PNG+str(at).encode())[0],202)
            self.o.step(0)
        for at in range(3600): second(at)
        self.assertGreaterEqual(len(runs),5)
        self.assertLessEqual(len(taken),7)
        self.assertLessEqual(max(runs),60)
        for hour in range(24):  # the background asks whenever it may
            for minute in range(60):
                clock[0]+=60;capture.refresh('image')
                for ident in list(capture.open): capture.image(ident,9,PNG+f'{hour}:{minute}'.encode())
        self.assertLessEqual(capture.budget.today()['used'],480)
        self.assertEqual(capture.look()[0],202)

    def test_a_window_that_cannot_be_pictured_does_not_hold_back_its_runs(self):
        clock,front=[time.time()],{'app':'Canvas','bundle_id':'x.canvas','window_id':9,'title':'Board'}
        self.ready();self.o.clock=lambda:clock[0]
        self.server.share_background_screenshots=self.server.share_screenshots=True
        capture=self.server.capture=CaptureManager(self.server.feed,self.server.capture.blacklist,lambda:front,
            budget_store(self),clock=lambda:clock[0],vision=object(),per_day=1500,share_text=True)
        self.server.sync_privacy()
        body={**front,'text':'tool','source':'ax','secure_input':False,'request_id':None}
        capture.text(body);self.o.ingest_text(body)
        asked,runs=[],[]
        def run(): runs.append(clock[0]);self.o.last_attempt=clock[0]
        self.o.run_once=run;self.o.next_scope=lambda cycle:self.o
        for _ in range(1800):
            clock[0]+=1;capture.tick();self.o.step(0)
            for ident in list(capture.open):
                asked.append(ident);capture.failure(ident,9,'permission_denied')
        self.assertGreaterEqual(len(runs),3)
        self.assertLessEqual(len(asked),60)

    def test_the_understanding_read_follows_a_character_switch(self):
        self.understood()
        self.server.character='birch'
        self.assertEqual(self.tasks(),[]);self.assertEqual(self.o.understanding()['character_id'],'birch')
