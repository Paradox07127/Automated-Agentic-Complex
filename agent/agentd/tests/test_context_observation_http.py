"""Context inputs and deletions reach the character agent's observation store only as consent allows."""
from pathlib import Path
import sys
import threading
import time
import unittest

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from observation.attention import AttentionStore
from observation.blacklist import Blacklist
from support import deny_blacklist
from brain.egress import EgressPolicy
from character_agent.integration import CharacterAgentController
from daemon.error_record import ErrorLog
from personal.history import History
from personal.memory import Memory
from infra.store import open_store
import test_server
from test_character_agent_runtime import FakeSession


class ContextObservationHTTPTests(test_server.FeedServerCase):
    request=test_server.SayTest.request

    def setUp(self):
        super().setUp()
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


if __name__=='__main__':unittest.main()
