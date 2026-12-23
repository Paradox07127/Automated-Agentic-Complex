"""What cites a hidden frame goes with it, and a held understanding follows consent, the lists and the character."""
from pathlib import Path
import sys
import time
import unittest

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import test_continuous_observation as base
from infra.canonical_json import dump
from observation.attention import AttentionStore
from observation.blacklist import Blacklist
from support import deny_blacklist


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
        return self.db.execute('SELECT id FROM observation_work_events').fetchone()[0]

    def store_event(self,ident,cited,analysis):
        deps=dump([self.o.dependency(self.o.get(c)) for c in cited])
        self.db.execute('INSERT INTO observation_work_events VALUES(?,?,?,?,?,?,?)',
            (ident,self.o.character,time.time(),ident,dump({'title':ident,'summary':'quotes the window'}),deps,analysis))
        self.db.execute('INSERT OR IGNORE INTO observation_analyses VALUES(?,?,?,?,?,?)',(analysis,self.o.character,time.time(),'run',dump({}),deps))
        self.db.commit()

    def test_delete_existing_removes_what_cites_a_hidden_frame_through_work_events(self):
        work=self.work_event()
        self.store_event('work-second',[work],'analysis-second')
        self.store_event('work-third',['work-second'],'analysis-third')
        self.o.forget_hidden(lambda window:window.get('app')=='Xcode',True)
        for table in ('observation_analyses','observation_work_events'):
            self.assertEqual(self.db.execute('SELECT id FROM '+table).fetchall(),[],table)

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

    def test_the_understanding_read_follows_a_character_switch(self):
        self.understood()
        self.server.character='birch'
        self.assertEqual(self.tasks(),[]);self.assertEqual(self.o.understanding()['character_id'],'birch')


if __name__=='__main__':
    unittest.main()
