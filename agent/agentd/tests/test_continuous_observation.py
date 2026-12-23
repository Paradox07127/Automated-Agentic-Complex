"""What is kept of the screen and of coding sessions, and how a revocation takes it away."""
import dataclasses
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
from observation.timeline import SEGMENT_S
from observation.privacy import ConsentPolicy
from daemon.start_observation import startup_privacy
from infra import plugins
from support import budget_store, deny_blacklist, open_timeline  # noqa: E402
from sessions.events import normalize_codex
from infra.canonical_json import digest, dump
from character_agent.services.observation import FRAME_KEEP_S, IMAGE_KEEP_S, ObservationService, TEXT_KEEP_S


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
        return self.o

    def source(self,text='Compile failed: missing RenderTarget declaration',key='editor',**extra):
        return self.o.ingest('native_ax',text,source_key=key,metadata={'app':'Xcode','bundle_id':'fixture.editor','window_id':7,
            **extra})

    def tasked(self):
        """A task a ten-minute summary found."""
        open_timeline(self,self.root/'timeline.sqlite',Blacklist(deny_blacklist(self.root/'blacklist.json')),self.server)
        self.o.update_tasks(int(time.time()//SEGMENT_S-1)*SEGMENT_S,{'character':'aster','generation':self.o.epoch,'segments':[],'current':[],'rejected':[]},
                            [{'key':'render','title':'修复渲染编译','state':'blocked','progress':'缺少声明','next_step':''}])
        self.assertEqual(len(self.o.tasks()),1)

    def test_nothing_waits_for_the_user_store_while_it_holds_the_consent_or_the_activity_store(self):
        """A chat turn reads the consent with the store's lock held, a summary's tasks take both files': the other way round, two threads
        would wait for each other for ever."""
        self.ready();consent,memory=self.server.consent,self.server.memory
        activity,store,wrong=self.o.lock,memory.lock,[]
        class Watched:
            def __enter__(self):
                if (consent.lock._is_owned() or activity._is_owned()) and not store._is_owned():wrong.append(way)
                return store.__enter__()
            def __exit__(self,*args):return store.__exit__(*args)
        self.enterContext(patch.object(memory,'lock',Watched()));self.enterContext(patch.object(memory.db,'lock',Watched()))
        way='a frame';self.assertIsNotNone(self.source())
        way='the tasks of a summary';self.tasked()
        task=self.o.tasks()[0];self.o.correct_task(task['id'],1,action='reject')
        way='the switches owed since the start';consent.startup_owed=True;self.server.sync_privacy()
        self.assertFalse(consent.startup_owed)
        self.assertEqual(wrong,[])

    def test_a_domain_or_title_entry_added_after_the_metadata_strip_still_forgets_the_frame(self):
        self.ready();start=time.time()
        for now,field,value in ((start,'domains','secret.example'),(start+60,'title_patterns','Quarterly')):
            with self.subTest(field=field):
                self.o.clock=lambda:now
                ident=self.source(url_host='docs.secret.example',title='Quarterly plan')
                self.o.clock=lambda:now+TEXT_KEEP_S+3600;self.o.prune()
                self.o.forget_hidden(lambda window:entry_hides(field,value,window),True)
                self.assertIsNone(self.o.get(ident))
                self.o.clear()

    def test_a_start_that_cannot_read_the_switches_reads_nothing_stored_before_it_and_deletes_none(self):
        self.ready();ident=self.source();self.tasked();consent=self.server.consent
        def restart(unread):
            consent.unread_at_start=unread
            self.c.observations=self.o=ObservationService(self.c)
        self.addCleanup(setattr,consent,'unread_at_start',False)
        restart(True)
        self.assertEqual((self.o.get(ident),self.o.search('Compile')['items'],self.o.read(ident),self.o.tasks()),
                         (None,[],{'error':{'code':'source_unavailable'}},[]))
        # What this start reads itself is read.
        later=self.source('Linker warning: unused symbol',key='terminal')
        self.assertEqual([i['id'] for i in self.o.search('Linker')['items']],[later])
        self.assertEqual(self.server.activity_db.execute('SELECT count(*) FROM observation_frames').fetchone()[0],2)
        restart(False)
        self.assertEqual((self.o.get(ident)['id'],len(self.o.tasks())),(ident,1))

    def test_a_background_screenshot_is_kept_only_while_background_screenshots_is_on(self):
        self.ready();png=b'\x89PNG\r\n\x1a\n'+b'\x00\x00\x00\rIHDR'+(640).to_bytes(4,'big')+(480).to_bytes(4,'big')+b'fake-test-pixels'
        ingest=lambda:self.o.ingest_image(7,'request-one',png,{'app':'Canvas'},consent='background_screenshots')
        self.assertIsNone(ingest(),'attached screenshots alone keep none')
        self.server.share_background_screenshots=True;self.server.sync_privacy()
        ident=ingest()
        self.assertIsNotNone(self.o.get(ident))
        self.server.share_background_screenshots=False;self.server.sync_privacy()
        self.assertIsNone(self.o.get(ident))

    def test_agent_sessions_alone_keeps_tools_and_what_the_user_typed_to_the_agent(self):
        self.ready();self.attend()
        self.server.share_agent_sessions=True;self.server.share_typed_text=False;self.server.sync_privacy()
        body={'session_id':'consented-tools','tool_name':'exec_command',
              'tool_input':{'command':'echo Compile failed'},'tool_output':'Compile failed: missing declaration'}
        event=normalize_codex({**body,'hook_event_name':'PostToolUse'})
        ident=self.o.ingest_hook(event,body)
        self.assertIsNotNone(ident)
        self.assertEqual(json.loads(self.o.get(ident)['text']),
                         {k:body[k] for k in ('tool_input','tool_output')})
        self.assertEqual(self.o.get(ident)['requires'],['agent_sessions'])
        prompt={'session_id':'human-prompt','prompt':'Please fix the compile error'}
        event=normalize_codex({**prompt,'hook_event_name':'UserPromptSubmit'})
        ident=self.o.ingest_hook(event,prompt,origin='human')
        self.assertEqual(self.o.get(ident)['requires'],['agent_sessions'])

    def test_agent_sessions_off_keeps_no_live_hook_content_even_with_typed_text(self):
        self.ready();self.attend()
        self.server.share_agent_sessions=False;self.server.sync_privacy()
        bodies=[('PostToolUse',{'tool_input':{'command':'echo private'},'tool_output':'private output'}),
                ('Stop',{'result':'private result','last_assistant_message':'private answer'}),
                ('UserPromptSubmit',{'prompt':'private prompt'})]
        for kind,content in bodies:
            body={'session_id':kind,**content}
            event=normalize_codex({**body,'hook_event_name':kind})
            self.assertIsNone(self.o.ingest_hook(event,body,origin='human'))
            self.server.record_agent_event(event,body)
        self.assertEqual(self.server.activity_db.execute('SELECT count(*) FROM observation_frames').fetchone()[0],0)

    def test_revoking_agent_sessions_deletes_live_frames_and_the_tasks(self):
        self.ready();self.attend()
        config=self.root/'privacy.json';self.server.privacy_config=config
        self.server.share_agent_sessions=True
        config.write_text(dump({'share_typed_text':True,'share_agent_sessions':True}), encoding='utf-8')
        self.server.sync_privacy()
        body={'session_id':'revoke-tools','tool_input':{'command':'echo Compile failed'},'tool_output':'Compile failed'}
        event=normalize_codex({**body,'hook_event_name':'PostToolUse'})
        ident=self.o.ingest_hook(event,body)
        self.assertIsNotNone(ident)
        self.tasked()
        config.write_text(dump({'share_typed_text':True,'share_agent_sessions':False}), encoding='utf-8')
        self.server.sync_privacy()
        for table in ('observation_frames','observation_content','observation_analyses'):
            self.assertEqual(self.server.activity_db.execute('SELECT count(*) FROM '+table).fetchone()[0],0,table)
        self.assertIsNone(self.o.ingest_hook(event,body))

    def filled(self,frames=5000):
        """Frames under three permissions and a task; config.json holds the switches."""
        self.ready();self.attend();config=self.root/'privacy.json';self.server.privacy_config=config
        def switches(**off):
            config.write_text(dump({'share_'+kind:True for kind in ('page_text','window_text','typed_text','agent_sessions')}|off),encoding='utf-8')
        self.switches=switches;self.server.share_page_text=True;switches();self.server.sync_privacy()
        self.source();self.tasked();now=time.time()
        kinds=(('browser','page_text','page'),('native_ax','window_text','window'),('input_event','agent_sessions','live_hook'))
        with self.o.lock,self.server.activity_db:
            for n in range(frames):
                origin,requires,kind=kinds[n%3]
                self.server.activity_db.execute('INSERT INTO observation_content VALUES(?,?,NULL,?)',(f'old-{n}',f'SYNTHETIC_OLD {n} '+'x'*400,now))
                self.server.activity_db.execute('INSERT INTO observation_frames VALUES(?,?,?,?,?,?,0,?,?,?,NULL)',(f'old-{n}','aster',now-n/1000,origin,f'k{n%50}',
                    f'r{n}',dump([requires]),dump({'app':'codex','label':f's{n%50}','kind':kind,'role':'tool_end'}),f'old-{n}'))

    def shown(self):
        """What each reader gives of the old rows."""
        o,now=self.o,time.time()
        old=lambda rows:[r['id'] for r in rows if r['id'].startswith('old-')]  # noqa: E731
        return {'get':[i for i in ('old-0','old-1','old-2','old-4999') if o.get(i)],'read':'text' in o.read('old-0'),
            'search':old(o.search('SYNTHETIC_OLD')['items']),'tasks':o.tasks(),'worklog':old(self.c.worklog._frames(o,now-3600))}

    def assert_gone(self,kept=()):
        """No reader and neither file nor its log has an old row; the frames of kept are there."""
        db=self.server.activity_db
        self.assertEqual([name for name,rows in self.shown().items() if rows],[])
        self.assertEqual([i for (i,) in db.execute('SELECT id FROM observation_frames')],list(kept))
        store=db.execute('PRAGMA database_list').fetchone()[2]
        for path in (store,store+'-wal'):
            with open(path,'rb') as file: self.assertNotIn(b'SYNTHETIC_OLD',file.read(),path)

    def test_a_kind_turned_off_and_on_again_leaves_nothing_from_before_in_a_reader_or_on_disk(self):
        self.filled()
        self.assertEqual([name for name,rows in self.shown().items() if not rows],[])
        self.switches(share_page_text=False);self.server.consent.snapshot()  # any reader's look, before the next sync
        self.switches()
        self.assertEqual([name for name,rows in self.shown().items() if rows],[])
        self.server.sync_privacy()
        self.assert_gone()
        kept=self.source('new line, the old window',key='k1')
        self.assertEqual([r['id'] for r in self.o.search()['items']],[kept])
        self.assert_gone([kept])

    def test_a_switch_turned_off_just_before_the_process_ends_still_deletes_after_it_is_on_again(self):
        self.filled();consent=self.server.consent;consent.mark=self.root/'revoked.json'
        self.switches(share_page_text=False);consent.snapshot()  # a reader's look, and the process ends before the next sync
        self.switches()
        self.server.consent=ConsentPolicy(consent.path,consent.capabilities);self.server.consent.mark=consent.mark
        startup_privacy(self.server)
        self.c.observations=self.o=ObservationService(self.c)
        self.assertEqual([name for name,rows in self.shown().items() if rows],[])
        self.server.sync_privacy()
        self.assertFalse(consent.mark.exists())
        self.assert_gone()

    def test_a_start_under_a_narrower_scope_deletes_what_the_wider_one_kept_with_awareness_on_or_off(self):
        for awareness in (True,False):
            with self.subTest(awareness=awareness):
                self.filled(300);self.switches(share_page_text=False)
                self.server.consent.snapshot();self.server.consent.revoked.clear()  # a new process
                if awareness: self.c.observations=self.o=ObservationService(self.c)
                else:
                    with patch.dict(plugins.resolved,{'screen_awareness':False}): self.server.forget_rescoped_observations()
                self.assert_gone()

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
        body='Compile failed: private body'
        text=self.source(body,title='Private title')
        hook=self.o.ingest('input_event',dump({'tool_response':'ok'}),source_key='hook',metadata={'kind':'live_hook','app':'claude',
            'label':'s1','doc':'/repo','role':'tool_end','subrole':'Bash','ts':now,'id':'event-one','prompt_origin':'human','cwd_title':'Private'})
        content_hash=self.o.get(text)['content_hash']
        def stored(ident):
            row=self.server.activity_db.execute('SELECT c.text,c.image,f.metadata FROM observation_frames f JOIN observation_content c ON c.hash=f.content_hash WHERE f.id=?',(ident,)).fetchone()
            return row and (row[0],row[1],json.loads(row[2]))
        def at(offset): self.o.clock=lambda:now+offset;self.o.prune()
        at(IMAGE_KEEP_S-1);self.assertEqual(stored(image)[1],png)
        at(IMAGE_KEEP_S+1)
        self.assertIsNone(stored(image)[1]);self.assertEqual(self.o.image(image)['error']['code'],'image_unavailable')
        self.assertEqual(stored(text)[0],body)
        at(TEXT_KEEP_S-1);self.assertEqual(stored(text)[0],body)
        at(TEXT_KEEP_S+1)
        self.assertEqual(stored(text),('',None,{'app':'Xcode','bundle_id':'fixture.editor','title':'Private title'}))
        self.assertEqual(stored(image)[2],{'app':'Canvas','bundle_id':'fixture.canvas','title':'Private board'})
        self.assertEqual(stored(hook),('',None,{'kind':'live_hook','app':'claude','label':'s1','doc':'/repo','role':'tool_end','subrole':'Bash',
            'ts':now,'id':'event-one','prompt_origin':'human'}))
        self.assertEqual((self.o.get(text)['text'],self.o.get(text)['content_hash']),('',content_hash))
        # An unchanged recapture brings back the text the frame had lost.
        self.assertEqual(self.source(body,title='Private title'),text)
        self.assertEqual(stored(text)[0],body)
        at(FRAME_KEEP_S-1);self.assertIsNotNone(stored(image))
        at(FRAME_KEEP_S+1)
        self.assertIsNone(stored(image));self.assertIsNone(stored(hook));self.assertEqual(stored(text)[0],'')
        self.assertIsNone(self.server.activity_db.execute('SELECT 1 FROM observation_content WHERE hash=?',(hashlib.sha256(png).hexdigest(),)).fetchone())

    def test_an_equal_event_gets_its_own_frame_whose_metadata_the_text_expiry_leaves_as_it_was(self):
        self.ready();self.attend();now=time.time();self.o.clock=lambda:now
        prompt={'session_id':'s1','prompt':'run the tests again'}
        event=lambda n:dataclasses.replace(normalize_codex({**prompt,'hook_event_name':'UserPromptSubmit'}),seq=n)
        hook=[self.o.ingest_hook(event(n),prompt,origin='human') for n in range(2)]
        rows=[{'id':n,'ts':now,'kind':'value','app':'Code','bundle_id':'x.Code','window':'a.py','role':'AXTextArea','value':'same words',
            'value_len':10,'shrink':0,'edits':1,'input_near':1} for n in range(2)]
        self.o.ingest_inputs(rows)
        stored=lambda:dict(self.server.activity_db.execute('SELECT id,metadata FROM observation_frames'))
        before=stored()
        self.assertEqual((len(set(hook)),len(before)),(2,4))
        self.o.clock=lambda:now+TEXT_KEEP_S+9;self.o.prune()
        self.assertEqual(stored(),before)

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
