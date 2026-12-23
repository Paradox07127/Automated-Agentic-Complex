"""Consent regression tests across saved config, cached context and the line dispatch boundary."""
import http.client
import itertools
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import threading
import time
from types import SimpleNamespace as NS
import unittest
from unittest.mock import patch

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from observation.attention import AttentionStore
from observation.blacklist import Blacklist
from support import add_episode, deny_blacklist, enable_plugins
from observation.capture import CaptureManager
from observation.privacy import SIGNED_KINDS, ConsentPolicy, delete_stored, same_scope, saved_consent, saved_switch, scope_signature
from daemon.agentd_server import AgentdServer
from infra.canonical_json import digest
from infra.localtime import wall
from infra.store import checkpoint, open_store
from personal.episodes import Episodes
from personal.memory import Memory
from personal.worklog import WorkLog
from sessions.events import normalize_codex
from support import NO_LOG, serve_in_thread
from brain.egress import EgressPolicy
from test_server import KernelLines, Script, ScriptedMouth
from test_thoughts import T0, FakeSemantic, session
from character.gate import Gate
from character.thoughts import Thoughts


def privacy_stores(case, path):
    episodes = Episodes(open_store(path))
    case.addCleanup(episodes.db.close)
    memory = Memory(open_store(path))
    case.addCleanup(memory.db.close)
    return episodes, memory


class PrivacyCheckpointTest(unittest.TestCase):
    def test_episode_checkpoint_during_revoked_fact_scan(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        episodes, memory = privacy_stores(self, Path(temp.name) / 'domain.sqlite')
        ident = memory.add('observed', 'observed_context', evidence=['episode:1@d'])
        deleted = memory.delete_derived([1])
        checkpoint(memory)
        execute = memory.db.execute

        def checkpoint_during_select(statement, *args):
            cursor = execute(statement, *args)
            if statement == 'SELECT fact_id,state,evidence FROM facts':
                checkpoint(episodes)
            return cursor

        with patch.object(memory.db, 'execute', checkpoint_during_select):
            self.assertEqual(memory.revoked_with(deleted), {ident})


class PrivacyRevocationTest(unittest.TestCase):
    def setUp(self):
        enable_plugins(self,'screen_awareness')
        self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup)
        self.root=Path(self.temp.name);self.config=self.root/'config.json'
        self.settings={"share_window_text":True,"share_page_text":True,"share_screenshots":True}
        self.save()
        black=Blacklist(deny_blacklist(self.root/'blacklist.json'))
        self.attention=AttentionStore(self.root/'attention.sqlite',black)
        self.addCleanup(self.attention.close)
        self.front={"window_id":42,"pid":1234,"app":"Fixture","title":"Synthetic"}
        self.attention.ingest({"ts":time.time(),"idle_s":0,"front":self.front})
        self.server=AgentdServer(('127.0.0.1',0),'hook','ui',attention=self.attention,
                                share_page_text=True,tick_interval=1000)
        self.server.character_agent=KernelLines(self.server)
        self.addCleanup(self.server.server_close)
        self.server.privacy_config=str(self.config)
        self.server.capture=CaptureManager(self.server.feed,black,lambda:self.front,self.root/'capture.log',share_text=True)
        self.server.sync_privacy()
        self.server.capture.text({**self.front,"text":"SYNTHETIC_WINDOW_SECRET "*15,"source":"ax","secure_input":False})

    def save(self,**changes):
        self.settings.update(changes);self.config.write_text(json.dumps(self.settings), encoding='utf-8')

    def test_a_turn_whose_observation_context_holds_the_window_text_leaves_it_out(self):
        self.assertIn('SYNTHETIC_WINDOW_SECRET',self.server.context('hello'))  # control
        self.assertNotIn('SYNTHETIC_WINDOW_SECRET',self.server.context('hello',window=False))

    def test_revoked_window_text_is_removed_before_next_context_without_restart(self):
        self.assertIn('SYNTHETIC_WINDOW_SECRET',self.server.context('hello'))
        self.save(share_window_text=False)
        self.assertNotIn('SYNTHETIC_WINDOW_SECRET',self.server.context('hello'))
        self.assertIsNone(self.server.capture.window_text())
        self.save(share_window_text=True)
        self.assertNotIn('SYNTHETIC_WINDOW_SECRET',self.server.context('hello'),'re-enabling cannot resurrect a cache')

    def test_reducing_context_level_or_unreadable_config_fails_closed(self):
        for value in ({"screen_context_level":"status"},None):
            with self.subTest(value=value):
                if value is None: self.config.write_text('{', encoding='utf-8')
                else: self.save(**value)
                self.assertNotIn('SYNTHETIC_WINDOW_SECRET',self.server.context('hello'))

    def test_narrowing_full_window_to_focused_discards_the_wider_cache(self):
        self.save(screen_context_level='window');self.server.sync_privacy()
        self.server.capture.text({**self.front,"text":"WIDER_WINDOW_SECRET "*20,"source":"ax","secure_input":False})
        self.assertIn('WIDER_WINDOW_SECRET',self.server.context('hello'))
        self.save(screen_context_level='focused')
        self.assertNotIn('WIDER_WINDOW_SECRET',self.server.context('hello'))

    def test_live_dispatch_is_cancelled_and_late_reply_not_retained(self):
        entered,released,closed=threading.Event(),threading.Event(),threading.Event()
        class HeldMouth(ScriptedMouth):
            def stream(self,text,context):
                entered.set();released.wait(3);yield from super().stream(text,context)
            def cancel_active(self): closed.set();released.set()
        mouth=HeldMouth(Script(['late secret reply']),lore=False)
        self.server.mouth=mouth
        cancel=self.server._line_cancel=threading.Event()
        self.server._live_lines.add(cancel)
        trace=self.server._open_trace('privacy-line',self.server.turn_generation,'text','hello')
        trace['conversation_id']=None
        errors=[]
        def run():
            try: self.server._run_line('privacy-line','hello',cancel,self.server.turn_generation,'text',trace,prepared=mouth)
            except Exception as error: errors.append(error)
        thread=threading.Thread(target=run);thread.start()
        try:
            self.assertTrue(entered.wait(2))
            self.save(share_window_text=False);self.server.sync_privacy()
            self.assertTrue(closed.wait(1));self.assertTrue(cancel.is_set())
        finally: released.set();thread.join(3)
        self.assertFalse(thread.is_alive());self.assertEqual(errors,[]);self.assertEqual(mouth.history,[])

    def test_late_vision_result_is_dropped_after_screenshot_revocation(self):
        entered,released,finished=threading.Event(),threading.Event(),threading.Event()
        def describe(_,user):
            entered.set();released.wait(3);finished.set();return 'SYNTHETIC_IMAGE_SECRET'
        capture=self.server.capture;capture.vision=NS(describe=describe)
        self.server.sync_privacy();status,request=self.server.look();self.assertEqual(status,202)
        capture.image(request['request_id'],42,b'synthetic-image')
        try:
            self.assertTrue(entered.wait(2));self.save(share_screenshots=False);self.server.sync_privacy()
        finally: released.set()
        self.assertTrue(finished.wait(2))
        self.assertIsNone(capture.view())
        self.assertNotEqual(capture.observation(request['request_id'])['status'],'ready')

    def test_revocation_discards_cached_browser_text(self):
        self.attention.ingest_browser({"type":"page","ts":time.time(),"url_host":"example.com","text":"page secret"})
        self.assertGreater(self.attention.db.execute('SELECT COUNT(*) FROM context').fetchone()[0],0)
        self.save(share_page_text=False);self.server.sync_privacy()
        self.assertEqual(self.attention.db.execute('SELECT COUNT(*) FROM context').fetchone()[0],0)

    def test_with_the_daily_brief_off_a_revocation_and_a_blacklist_delete_take_the_work_cards_they_cover(self):
        self.server.memory=Memory(open_store(self.root/'domain.sqlite'));self.addCleanup(self.server.memory.db.close)
        self.assertIsNone(self.server.worklog)  # no work memory service without the daily brief
        work=WorkLog(self.server.memory.db,lambda:'c')
        for title,kind in (('page card','page_text'),('window card','window_text'),('SYNTHETIC_HIDDEN card','window_text')):
            work.upsert_task({'project':None,'title':title,'goal':'g','goal_authority':'inferred','status':'active',
                              'status_authority':'inferred','progress':'p','next_step':None,'blockers':[],'first_at':1.0,
                              'last_at':2.0,'requires':[kind]})
        cards=lambda:sorted(t['title'] for t in work.tasks())  # noqa: E731
        self.save(share_page_text=False);self.server.sync_privacy()
        self.assertEqual(cards(),['SYNTHETIC_HIDDEN card','window card'])  # window text is still shared
        thread=serve_in_thread(self.server)
        try:
            conn=http.client.HTTPConnection('127.0.0.1',self.server.server_port,timeout=2)
            body={"field":"title_patterns","value":"SYNTHETIC_HIDDEN","delete_existing":True}
            conn.request('POST','/blacklist',json.dumps(body),{'Authorization':'Bearer ui','Content-Type':'application/json'})
            reply=conn.getresponse();reply.read();conn.close()
            self.assertEqual(reply.status,200)
        finally:self.server.shutdown();thread.join(2)
        self.assertEqual(cards(),['window card'])

    def test_revocation_drops_her_kept_thought_and_a_trigger_held_for_the_typing_pause(self):
        gate,semantic,now=Gate(enabled=True),FakeSemantic(),[T0]
        thoughts=self.server.thoughts=Thoughts(gate,lambda event,data:None,semantic,
            scene=lambda:{"activity":"editing_code","confidence":0.8},context=lambda:"",
            sessions=lambda:{"sessions":[session("claude:A","thinking")]},consent=self.server.page_text_allowed,
            egress=EgressPolicy(),log=NO_LOG,clock=lambda:now[0],spawn=lambda f:f())
        thoughts.notice("started",{"session_id":"claude:A"})
        self.assertIsNotNone(thoughts.latest())
        now[0]+=91;gate.typing=True
        thoughts.notice("blocked",{"task_key":"render","state":"blocked","title":"WINDOW_TITLE_SECRET","summary":"WINDOW_SUMMARY_SECRET"})
        self.save(share_window_text=False);self.server.sync_privacy()
        self.assertTrue(self.server.page_text_allowed())
        self.assertIsNone(thoughts.latest())
        gate.typing=False;thoughts.observe(None)
        self.assertNotIn('WINDOW_TITLE_SECRET',json.dumps([c['evidence'] for c in semantic.calls],ensure_ascii=False))

    def test_a_sync_under_the_turn_lock_and_a_sync_cancelling_the_run_both_finish(self):
        """A job continuation syncs under the turn lock while another sync's revocation cancels the run, which takes it."""
        cancelling,turn_held=threading.Event(),threading.Event()
        def cancel(*args,**kwargs):
            cancelling.set();turn_held.wait(.5)
            with self.server._turn_lock: pass
        def continuation():
            self.assertTrue(cancelling.wait(2))
            with self.server._turn_lock:
                turn_held.set();self.server.sync_privacy()
        self.save(share_page_text=False)
        with patch.object(self.server.character_agent,'cancel',cancel):
            revoking=threading.Thread(target=self.server.sync_privacy,daemon=True)
            resuming=threading.Thread(target=continuation,daemon=True)
            revoking.start();resuming.start();revoking.join(2);resuming.join(2)
        self.assertFalse(revoking.is_alive());self.assertFalse(resuming.is_alive())

    def test_revoked_page_messages_are_not_persisted(self):
        thread=serve_in_thread(self.server)
        try:
            self.save(share_page_text=False)
            conn=http.client.HTTPConnection('127.0.0.1',self.server.server_port,timeout=2)
            body={"type":"page","ts":time.time(),"url_host":"example.com","title":"Fixture","text":"REVOKED_PAGE_SECRET"}
            conn.request('POST','/context/browser',json.dumps(body),{'Authorization':'Bearer hook','Content-Type':'application/json'})
            reply=conn.getresponse();reply.read();conn.close()
            self.assertEqual(reply.status,200)
            self.assertEqual(self.attention.db.execute('SELECT COUNT(*) FROM context').fetchone()[0],0)
        finally:self.server.shutdown();thread.join(2)

    def test_native_revocation_tombstone_survives_a_quick_off_on(self):
        self.assertIn('SYNTHETIC_WINDOW_SECRET',self.server.context('hello'))
        self.save(share_window_text=False)
        self.save(share_window_text=True)  # the next file poll only sees the final grant
        self.server.sync_privacy(['window_text'])
        self.assertNotIn('SYNTHETIC_WINDOW_SECRET',self.server.context('hello'))

    def test_native_sync_endpoint_authenticates_and_applies_only_saved_policy(self):
        thread=serve_in_thread(self.server)
        try:
            self.save(share_window_text=False)
            for token,expected in (('hook',401),('ui',200)):
                conn=http.client.HTTPConnection('127.0.0.1',self.server.server_port,timeout=2)
                conn.request('POST','/context/privacy/sync','{}',{'Authorization':'Bearer '+token,'Content-Type':'application/json'})
                reply=conn.getresponse();body=json.loads(reply.read());conn.close()
                self.assertEqual(reply.status,expected)
                if expected==200:self.assertFalse(body['permissions']['window_text'])
        finally:self.server.shutdown();thread.join(2)

    def typed(self):
        self.server.share_typed_text=True;self.save(share_typed_text=True);self.server.sync_privacy()
        now=time.time()
        self.attention.ingest_events([{"ts":now,"kind":"value","app":"Fixture","value":"SYNTHETIC_TYPED"},
                                      {"ts":now,"kind":"prompt","app":"claude","value":"SYNTHETIC_PROMPT"}])
        return lambda:[(e['kind'],e['value']) for e in self.attention.recent_events(0)]

    def test_native_sync_revokes_typed_text(self):
        kept=self.typed()
        thread=serve_in_thread(self.server)
        try:
            conn=http.client.HTTPConnection('127.0.0.1',self.server.server_port,timeout=2)
            conn.request('POST','/context/privacy/sync',json.dumps({'revoke':['typed_text']}),
                         {'Authorization':'Bearer ui','Content-Type':'application/json'})
            reply=conn.getresponse();reply.read();conn.close()
            self.assertEqual(reply.status,200)
        finally:self.server.shutdown();thread.join(2)
        self.assertEqual(kept(),[('value',None),('prompt',None)])

    def test_dry_run_counts_equal_the_rows_the_real_sync_then_deletes(self):
        self.typed()
        self.attention.ingest_browser({"type":"page","ts":time.time(),"url_host":"example.com","text":"page secret"})
        s=self.server;s.episodes,s.memory=privacy_stores(self,self.root/'domain.sqlite')
        typed=add_episode(s.episodes,1,2,"t","d",[{"subject":"x"}],requires=["page_text","typed_text"])
        linked,kept=(add_episode(s.episodes,3,4,"t","d",[{"subject":"x"}],requires=["window_text"]) for _ in range(2))
        s.memory.add("observed one","observed_context",evidence=[f"episode:{typed}@d",f"episode:{linked}@d"])
        s.memory.add("told via linked","asserted_by_user",evidence=[f"episode:{linked}@d"])
        s.memory.add("observed kept","observed_context",evidence=[f"episode:{kept}@d"])
        queries={"browser_text":(self.attention.db,"SELECT COUNT(*) FROM context"),
                 "typed_values":(self.attention.db,"SELECT COUNT(*) FROM events_raw WHERE value IS NOT NULL"),
                 "episodes":(s.episodes.db,"SELECT COUNT(*) FROM episodes"),
                 "facts":(s.memory.db,"SELECT COUNT(DISTINCT fact_id) FROM facts WHERE state IN ('active','candidate')")}
        rows=lambda:{k:conn.execute(sql).fetchone()[0] for k,(conn,sql) in queries.items()}
        thread=serve_in_thread(self.server)
        def sync(body):
            conn=http.client.HTTPConnection('127.0.0.1',self.server.server_port,timeout=2)
            conn.request('POST','/context/privacy/sync',json.dumps(body),{'Authorization':'Bearer ui','Content-Type':'application/json'})
            reply=conn.getresponse();value=json.loads(reply.read());conn.close()
            return reply.status,value
        try:
            before=rows()
            self.assertEqual(sync({'revoke':['typed_text','page_text'],'dry_run':1})[0],400)
            status,dry=sync({'revoke':['typed_text','page_text'],'dry_run':True})
            self.assertEqual(status,200,dry)
            self.assertEqual(rows(),before)
            self.assertEqual(sync({'revoke':['typed_text','page_text']})[0],200)
        finally:self.server.shutdown();thread.join(2)
        after=rows()
        self.assertEqual({k:dry['counts'][k] for k in queries},{k:before[k]-after[k] for k in queries})
        self.assertEqual({k:dry['counts'][k] for k in queries},
                         {"browser_text":1,"typed_values":2,"episodes":2,"facts":2})
        self.assertEqual({k:v for k,v in dry['counts'].items() if k not in queries},
                         {"task_understanding":0})


class AgentSessionsRevocationTest(unittest.TestCase):
    def setUp(self):
        enable_plugins(self,'screen_awareness','coding_sessions')
        self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup)
        self.root=Path(self.temp.name);self.config=self.root/'config.json'
        self.save(share_agent_sessions=True)
        self.attention=AttentionStore(self.root/'attention.sqlite',Blacklist(deny_blacklist(self.root/'blacklist.json')))
        self.addCleanup(self.attention.close)
        self.server=AgentdServer(('127.0.0.1',0),'hook','ui',attention=self.attention,tick_interval=1000)
        self.addCleanup(self.server.server_close)
        self.server.share_typed_text=self.server.share_agent_sessions=True
        self.server.privacy_config=str(self.config)
        self.server.sync_privacy()

    def save(self,share_agent_sessions):
        self.config.write_text(json.dumps({"share_typed_text":True,"share_agent_sessions":share_agent_sessions}), encoding='utf-8')

    def hook(self,name,**body):
        body={'session_id':'agent-revoke','cwd':str(self.root),**body}
        self.server.record_agent_event(normalize_codex({**body,'hook_event_name':name}),body)

    def kinds(self):
        return [e['kind'] for e in self.attention.recent_events(0)]

    def test_a_revocation_after_the_consent_check_keeps_no_row(self):
        paused=self.server.observation_paused
        def revoke():
            self.save(False);self.server.sync_privacy();return paused()
        self.server.observation_paused=revoke
        self.hook('UserPromptSubmit',prompt='SYNTHETIC_PROMPT')
        self.server.share_agent_sessions=True;self.save(True);self.server.sync_privacy()
        self.hook('PostToolUse',tool_name='exec_command',tool_input={'command':'echo x'})
        self.assertEqual(self.kinds(),[])

    def test_revoking_agent_sessions_deletes_the_kept_agent_rows(self):
        self.attention.ingest_events([{"ts":time.time(),"kind":"value","app":"Fixture","value":"SYNTHETIC_TYPED"}])
        self.hook('UserPromptSubmit',prompt='SYNTHETIC_PROMPT')
        self.hook('PostToolUse',tool_name='exec_command',tool_input={'command':'echo x'})
        self.assertEqual(sorted(self.kinds()),['agent','prompt','value'])
        self.save(False);self.server.sync_privacy()
        self.assertEqual(self.kinds(),['value'])


class StoredObservationScopeTest(unittest.TestCase):
    """Screen Awareness off: the observations kept from an earlier period go only at a revocation or another scope."""
    def setUp(self):
        from infra import plugins
        switches=patch.dict(plugins.resolved,{'screen_awareness':False,'screen_reading':True});switches.start()
        self.addCleanup(switches.stop)
        self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup)
        self.root=Path(self.temp.name);self.config=self.root/'config.json'
        self.server=AgentdServer(('127.0.0.1',0),'hook','ui',tick_interval=1000)
        self.addCleanup(self.server.server_close)
        self.server.privacy_config=str(self.config)
        self.server.capture=CaptureManager(self.server.feed,Blacklist(deny_blacklist(self.root/'blacklist.json')),
                                           lambda:None,self.root/'capture.log',share_text=True)
        self.server.episodes,self.server.memory=privacy_stores(self,self.root/'domain.sqlite')

    def save(self,**settings):
        self.config.write_text(json.dumps({'share_window_text':True,'share_background_screenshots':False,**settings}), encoding='utf-8')

    def keep(self,signature):
        """One stored observation, kept under signature."""
        memory=self.server.memory
        memory.db.execute('INSERT INTO observation_frames VALUES (?,?,?,?,?,?,?,?,?,?,?)',
                          ('frame','c',1.0,'o','k','r',0,'[]','{}','h',None))
        memory.set_setting('observation_permission_signature',signature)

    def scope(self):
        from infra import plugins
        kinds=('window_text','page_text','screenshots','background_screenshots','typed_text')
        return saved_consent(self.config,{**dict.fromkeys(kinds,True),'agent_sessions':plugins.on('coding_sessions')})

    def frames(self):
        return self.server.memory.db.execute('SELECT count(*) FROM observation_frames').fetchone()[0]

    def test_an_unreadable_config_is_no_scope_change_and_no_revocation(self):
        self.save(screen_context_level='focused')
        self.server.sync_privacy()
        self.keep(scope_signature(*self.scope()))
        self.config.write_text('{', encoding='utf-8')
        self.server.forget_rescoped_observations()
        self.assertEqual(self.frames(),1)
        self.server.sync_privacy()
        self.assertEqual(self.frames(),1)
        self.assertFalse(self.server.consent.snapshot()[0]['window_text'])  # shares nothing while unreadable
        self.save(screen_context_level='focused');self.server.sync_privacy()
        self.assertEqual(self.frames(),1)
        self.save(share_window_text=False);self.server.sync_privacy()  # control: a revocation after the failure still applies
        self.assertEqual(self.frames(),0)

    def test_a_signature_no_version_wrote_is_another_scope_even_with_every_switch_on(self):
        self.save(screen_context_level='window',**{'share_'+kind:True for kind in KINDS})
        self.keep('not-a-signature')
        self.server.forget_rescoped_observations()
        self.assertEqual(self.frames(),0)

    def test_a_dry_run_counts_the_stored_observations_and_memories_its_revocation_then_deletes(self):
        from character_agent.services.observation import ObservationService
        from infra import plugins
        memory=self.server.memory
        def facts():
            return dict(memory.db.execute("SELECT fact_id,text FROM facts WHERE state IN ('active','candidate')"))
        service=ObservationService(NS(server=self.server))
        # her controller's cancel at a changed context, as CharacterAgentController._cancel clears her observations
        agent=NS(observations=service,cancel=lambda reason,**_:reason=='context_changed' and service.clear())
        self.addCleanup(setattr,self.server,'character_agent',None)
        for (awareness,serving),kind in itertools.product(((False,False),(True,False),(True,True)),KINDS):
            label=f'Screen Awareness {"on" if awareness else "off"}, service {serving}, {kind} revoked (of 3 x {len(KINDS)})'
            self.server.character_agent=agent if serving else None
            with patch.dict(plugins.resolved,{'screen_awareness':awareness}):
                self.save();self.server.sync_privacy()
                with memory.lock:
                    delete_stored(memory.db);memory.db.execute('DELETE FROM facts');memory.db.execute('DELETE FROM facts_fts');memory.db.commit()
                self.keep(scope_signature(*self.scope()))
                for each in KINDS:  # as the extraction marks a memory from an observation that needed each
                    memory.add(f'seen through {each}','observed_context',state='candidate',evidence=[f'requires:{each}','agent_run:r'])
                memory.add('the user said it','asserted_by_user',evidence=[f'requires:{kind}','agent_run:r'])
                frames,kept=self.frames(),facts()
                dry=self.server.privacy_preview([kind])
                self.assertEqual((self.frames(),facts()),(frames,kept),label)
                self.server.sync_privacy([kind])
                gone=[text for fact_id,text in kept.items() if fact_id not in facts()]
                self.assertEqual(gone,[f'seen through {kind}'],label)
                self.assertEqual((dry['task_understanding'],dry['facts']),(frames-self.frames(),len(gone)),label)
                self.assertEqual(self.frames(),0 if serving or not awareness else frames,label)


KINDS=('window_text','page_text','screenshots','background_screenshots','typed_text','agent_sessions')
AWARE=('page_text','background_screenshots','typed_text')  # the capabilities Screen Awareness off takes away
SHELL_DEFAULTS={'share_'+kind:False for kind in KINDS}  # as the packaged shell writes them in place of an unreadable file
# config.json when parse_args takes the startup capabilities from it, then when the consent snapshot reads it; whether
# the shell passed --settings-defaulted.
FILES={'absent':('absent','absent',False),'normal':('normal','normal',False),'corrupt':('corrupt','corrupt',False),
       'absent, then read':('absent','normal',False),'corrupt, then read':('corrupt','normal',False),
       'read, then absent':('normal','absent',False),'read, then corrupt':('normal','corrupt',False),
       "the shell's defaults for an unreadable one":('defaults','defaults',True),
       'without the switches left at their defaults':('sparse','sparse',False)}


def in_memory(db):
    """db's schema and rows on a connection of its kind in memory: the same SQL without the file writes."""
    copy=sqlite3.connect(':memory:',check_same_thread=False,factory=type(db))
    db.backup(copy);db.close()
    return copy


class StartupPrivacyPropertyTest(unittest.TestCase):
    """A kind's stored data goes only when its switch is known to be off: at a start, and while config.json goes absent
    or unreadable and comes back as it was."""
    def setUp(self):
        from infra import plugins
        switches=patch.dict(plugins.resolved,{'screen_reading':True,'coding_sessions':True});switches.start()
        self.addCleanup(switches.stop)
        self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup)
        self.root=Path(self.temp.name);self.config=self.root/'config.json'
        black=Blacklist(deny_blacklist(self.root/'blacklist.json'))
        self.attention=AttentionStore(self.root/'attention.sqlite',black);self.addCleanup(self.attention.close)
        self.attention.db=in_memory(self.attention.db)
        self.server=AgentdServer(('127.0.0.1',0),'hook','ui',attention=self.attention,tick_interval=1000)
        self.addCleanup(self.server.server_close)
        self.server.privacy_config=str(self.config)
        self.server.capture=CaptureManager(self.server.feed,black,lambda:None,self.root/'capture.log',share_text=False)
        db=in_memory(open_store(self.root/'domain.sqlite'));self.addCleanup(db.close)  # one connection, as main gives them
        self.server.episodes,self.server.memory=Episodes(db,lock=db._idle_lock),Memory(db,lock=db._idle_lock)
        self.work=WorkLog(db,lambda:'c',lock=db._idle_lock)
        # parse_args's character library is no part of these steps.
        repository=patch('daemon.main.characters.Repository',lambda catalog:NS(startup=lambda character:None));repository.start()
        self.addCleanup(repository.stop)

    def write(self,state,settings):
        sparse={key:value for key,value in settings.items() if value not in (False,'focused')}  # the table's defaults
        text={'absent':None,'corrupt':'{','defaults':json.dumps(SHELL_DEFAULTS),'sparse':json.dumps(sparse)}.get(state) \
            if state!='normal' else json.dumps(settings)
        if text==getattr(self,'written',None): return  # a rewrite of the same text only costs time
        if text is None: self.config.unlink()
        else: self.config.write_text(text,encoding='utf-8')
        self.written=text

    def keep(self,signature):
        """Each row stored() looks for that is missing; the stored observation and the brief kept under signature."""
        s,now,there=self.server,time.time(),self.stored()
        events=[event for entry,event in ((('typed_text','attention'),{'ts':now,'kind':'value','app':'Fixture','value':'SYNTHETIC_TYPED'}),
                                          (('agent_sessions','attention'),{'ts':now,'kind':'agent','app':'Fixture'})) if not there[entry]]
        if events: self.attention.ingest_events(events)
        if not there['page_text','attention']:
            self.attention.ingest_browser({'type':'page','ts':now,'url_host':'example.com','text':'page secret'})
        for kind in KINDS:
            if not there[kind,'episodes']: add_episode(s.episodes,1,2,kind,'d',[{'subject':kind}],requires=[kind])
            if not there[kind,'work']:
                self.work.upsert_task({'project':None,'title':kind,'goal':'g','goal_authority':'inferred','status':'active',
                                       'status_authority':'inferred','progress':'p','next_step':None,'blockers':[],
                                       'first_at':1.0,'last_at':2.0,'requires':[kind]})
        with s.memory.lock:
            if not there['observations','memory']:
                s.memory.db.execute('INSERT INTO observation_frames VALUES (?,?,?,?,?,?,?,?,?,?,?)',('frame','c',1.0,'o','k','r',0,'[]','{}','h',None))
            s.memory.db.execute('DELETE FROM observation_briefs')
            s.memory.db.execute('INSERT INTO observation_briefs VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
                                ('brief','c','daily','2026-01-01','UTC',0.0,1.0,1.0,'completed',1,'{}','[]',0))
            s.memory.db.commit()
        s.memory.set_setting('observation_permission_signature',signature)
        s.memory.set_setting('observation_brief_scope',json.dumps([signature,0]))  # written with the rows' epoch

    def stored(self):
        """{(kind, store): whether its row is still there}; the stored observation under ('observations', 'memory'), the
        brief's report under ('brief', 'memory')."""
        a,db=self.attention.db,self.server.memory.db
        count=lambda db,sql:db.execute(sql).fetchone()[0]>0  # noqa: E731
        episodes={json.loads(t)[0]['requires'][0] for (t,) in db.execute('SELECT threads FROM episodes')}
        cards={json.loads(r)[0] for (r,) in db.execute('SELECT requires FROM task_cards')}
        return {**{(kind,'episodes'):kind in episodes for kind in KINDS},**{(kind,'work'):kind in cards for kind in KINDS},
                ('typed_text','attention'):count(a,'SELECT COUNT(*) FROM events_raw WHERE value IS NOT NULL'),
                ('agent_sessions','attention'):count(a,"SELECT COUNT(*) FROM events_raw WHERE kind='agent'"),
                ('page_text','attention'):count(a,'SELECT COUNT(*) FROM context'),
                ('observations','memory'):count(db,'SELECT COUNT(*) FROM observation_frames'),
                ('brief','memory'):count(db,"SELECT COUNT(*) FROM observation_briefs WHERE state='completed' AND body IS NOT NULL")}

    def empty(self):
        s=self.server
        with self.attention.lock:
            self.attention.db.execute('DELETE FROM events_raw');self.attention.db.execute('DELETE FROM context');self.attention.db.commit()
        s.episodes.clear();self.work.clear()
        with s.memory.lock:
            delete_stored(s.memory.db);s.memory.db.execute('DELETE FROM observation_briefs');s.memory.db.commit()

    @staticmethod
    def scope(saved):
        """The (permissions, level) saved gives with every capability."""
        switch=lambda kind:saved.get('share_'+kind,False) is True  # noqa: E731
        level=saved.get('screen_context_level','focused')
        return {**{kind:switch(kind) for kind in KINDS},'window_text':switch('window_text') and level in ('focused','window')},level

    def settled(self,saved,awareness,brief,kept_under,before):
        """What each store of before holds once a start reads saved as the user's own switches."""
        scope=self.scope(saved)
        allowed={**scope[0],**{kind:awareness and scope[0][kind] for kind in AWARE}}
        # what was kept under one scope stays under another unless a kind or the whole window goes
        narrows=lambda kept,now:any(kept[0][k] and not now[0][k] for k in KINDS) or kept[1]=='window'!=now[1]  # noqa: E731
        keeps={'observations':not narrows(kept_under,scope),'brief':not brief or not narrows(kept_under,(allowed,scope[1]))}
        return {entry:there and keeps.get(entry[0],allowed.get(entry[0])) for entry,there in before.items()}

    def start(self,awareness,brief,files,settings):
        """One agentd start as main runs its privacy steps, then the first sync: (what it shares, whether it logged that
        no switch is known)."""
        from daemon.main import LOG, parse_args, startup_privacy
        from character_agent.services.observation import ObservationService
        from character_agent.services.observation_briefs import ObservationBriefs
        from infra import plugins
        s=self.server
        with patch.dict(plugins.resolved,{'screen_awareness':awareness,'daily_brief':brief}),patch.object(LOG,'warning') as warning:
            self.write(files[0],settings)
            args=parse_args(['--privacy-config',str(self.config),*(['--settings-defaulted'] if files[2] else [])])
            self.write(files[1],settings)
            s.consent=ConsentPolicy(s.consent.path,s.consent.capabilities);s._stored_scope=None  # a new process
            s.consent.unread_at_start=args.settings_unread
            s.share_page_text=awareness and args.share_page_text  # the capabilities as main sets them
            s.share_typed_text=awareness and args.share_typed_text
            s.share_agent_sessions=args.share_agent_sessions
            s.share_screenshots=args.share_screenshots
            s.share_background_screenshots=awareness and args.share_background_screenshots
            s.capture.share_text=args.share_window_text
            s.capture.vision=object() if s.share_screenshots or s.share_background_screenshots else None
            s.worklog=WorkLog(s.memory.db,lambda:s.character,lock=s.memory.lock) if brief else None
            startup_privacy(s)
            if brief: ObservationBriefs(NS(server=s))
            if awareness: ObservationService(NS(server=s))
            s.sync_privacy()
            return s.consent.snapshot()[0],warning.called

    def test_stored_data_goes_only_when_its_switch_is_known_to_be_off(self):
        factors=(*KINDS,'focused level')
        vectors=[{**dict.fromkeys(factors,base),**flipped} for base in (True,False)
                 for flipped in ({},*({factor:not base} for factor in factors))]
        cases=list(itertools.product(FILES,('as saved','another','none'),enumerate(vectors)))
        covered=(f'not exhaustive: {len(FILES)} config.json states x 3 stored states x {len(vectors)} switch sets (all on, all off, '
                 'each switch and the level alone flipped from either); Screen Awareness and the daily brief take each of '
                 'their four combinations over the switch sets, and so do a wider and the narrowest other scope')
        for n,(file,data,(index,vector)) in enumerate(cases):
            awareness,brief=index%2==1,index//2%2==1
            if data=='another': data=('everything on','nothing on')[(index//4+index//8)%2]  # both under switches all on and all off
            files=FILES[file]
            known=not files[2] and not {'absent','corrupt'}&set(files[:2])
            settings={**{'share_'+kind:vector[kind] for kind in KINDS},'screen_context_level':'focused' if vector['focused level'] else 'status'}
            # The user's own switches, which the stored data was kept under; or a wider scope, or the narrowest.
            kept_under={'everything on':(dict.fromkeys(KINDS,True),'focused'),
                        'nothing on':(dict.fromkeys(KINDS,False),'status')}.get(data) or self.scope(settings)
            label=f'config.json {file}, data {data}, awareness {awareness}, daily brief {brief}, {settings} (case {n} of {len(cases)}; {covered})'
            if data!='none': self.keep(scope_signature(*kept_under))
            elif any(self.stored().values()): self.empty()
            before=self.stored()
            shared,logged=self.start(awareness,brief,files,settings)
            self.assertEqual(self.stored(),self.settled(settings,awareness,brief,kept_under,before) if known else before,label)
            self.assertEqual(logged,not known,f'logged: {label}')
            if not known: self.assertFalse(any(shared.values()),f'shares while unknown: {label}')
            after=self.stored()
            self.assertEqual(self.start(awareness,brief,files,settings)[0],shared,f'shared again: {label}')
            self.assertEqual(self.stored(),after,f'a second start: {label}')
            if known:  # while running, config.json goes and comes back as it was
                for state in (('absent','corrupt')[index//4%2],'normal'):
                    self.write(state,settings);self.server.sync_privacy()
                    self.assertEqual(self.stored(),after,f'config.json {state} while running: {label}')
            else:  # the next start that reads decides by what it reads
                again=('defaults','defaults',False) if files[2] else FILES['normal']
                self.start(awareness,brief,again,settings)
                self.assertEqual(self.stored(),self.settled(SHELL_DEFAULTS if files[2] else settings,awareness,brief,kept_under,before),
                                 f'read again: {label}')

    def test_a_start_that_could_not_read_deletes_once_a_later_read_shows_a_switch_off(self):
        from infra import plugins
        settings={**{'share_'+kind:kind!='typed_text' for kind in KINDS},'screen_context_level':'focused'}
        for file in ('read, then corrupt','read, then absent',"the shell's defaults for an unreadable one"):
            with self.subTest(file=file),patch.dict(plugins.resolved,{'screen_awareness':True,'daily_brief':True}):
                self.keep(scope_signature(*self.scope(settings)))
                before=self.stored()
                self.start(True,True,FILES[file],settings)
                self.assertEqual(self.stored(),before)  # nothing goes while the switches are unknown
                self.write('normal',settings);self.server.sync_privacy()
                # The shell's defaults at start keep the run from deleting; a read that failed only at start does not.
                gone=set() if FILES[file][2] else {('typed_text',store) for store in ('attention','episodes','work')}
                self.assertEqual({entry for entry,there in self.stored().items() if not there},gone)
                self.server.sync_privacy()
                self.assertEqual({entry for entry,there in self.stored().items() if not there},gone)  # once

    def test_a_start_whose_own_read_failed_deletes_at_the_next_read_what_a_start_that_read_deletes(self):
        from infra import plugins
        s,cancels=self.server,[]
        s.character_agent=NS(cancel=lambda reason,**_:cancels.append(reason));self.addCleanup(setattr,s,'character_agent',None)
        def facts():
            return dict(s.memory.db.execute("SELECT fact_id,text FROM facts WHERE state IN ('active','candidate')"))
        def held():
            frames=sum(s.memory.db.execute('SELECT count(*) FROM '+table).fetchone()[0]
                       for table in ('observation_frames','observation_content','observation_analyses'))
            return self.stored(),frames,sorted(facts().values()),list(cancels)
        def run(file,settings,kept_under,later='normal'):
            """What is held once a start reads config.json as file, then the file reads as later and a sync runs."""
            self.empty()
            with s.memory.lock:
                s.memory.db.execute('DELETE FROM facts');s.memory.db.execute('DELETE FROM facts_fts')
                s.memory.db.execute('INSERT INTO observation_content VALUES (?,?,?,?)',('h','window text',None,1.0))
                s.memory.db.execute('INSERT INTO observation_analyses VALUES (?,?,?,?,?,?)',('a','c',1.0,'r','{}','[]'))
                s.memory.db.commit()
            self.keep(scope_signature(*kept_under))
            for kind in KINDS:  # as the extraction marks a memory from an observation that needed each
                s.memory.add(f'seen through {kind}','observed_context',state='candidate',evidence=[f'requires:{kind}','agent_run:r'])
            cancels.clear()
            before=held()
            self.start(False,False,FILES[file],settings)
            if FILES[file][1]!='normal':
                self.assertEqual(held(),before,f'{file}: nothing goes while the switches are unknown')
                self.write(later,settings);s.sync_privacy()
            return before,held()
        with patch.dict(plugins.resolved,{'coding_sessions':False}):
            on={**{'share_'+kind:True for kind in KINDS},'screen_context_level':'focused'}
            # Kept by her observation service while Screen Awareness was on, without the coding sessions plug-in.
            kept_under=({**self.scope(on)[0],'agent_sessions':False},'focused')
            normal=run('normal',on,kept_under)[1]
            before,owed=run('read, then corrupt',on,kept_under)
            self.assertEqual(owed,normal)
            stores,frames,kept,cancelled=owed
            self.assertEqual((frames,kept,cancelled),before[1:])  # every stored observation and memory stays; no run is cancelled
            self.assertTrue(stores['observations','memory'])
            self.assertTrue(all(stores[kind,'work'] for kind in ('window_text','screenshots')))
            # a revocation after the good read deletes as it does now
            self.write('normal',{**on,'share_window_text':False});s.sync_privacy()
            stores,frames,kept,cancelled=held()
            self.assertEqual((stores['observations','memory'],frames,stores['window_text','work']),(False,0,False))
            self.assertIn('context_changed',cancelled)
            self.assertNotIn('seen through window_text',kept)
            # a scope narrower than the stored one: what goes is what goes at a start that read
            narrow={**on,'share_screenshots':False}
            normal=run('normal',narrow,kept_under)[1]
            owed=run('read, then corrupt',narrow,kept_under)[1]
            # with no earlier read to compare, the switch turned off since the stored scope is also revoked as a running
            # agentd revokes it: the memories extracted through it go and the run is cancelled
            self.assertEqual(owed[:2],normal[:2])
            self.assertEqual(owed[2],[text for text in normal[2] if text!='seen through screenshots'])
            self.assertIn('context_changed',owed[3])
            self.assertEqual((normal[0]['observations','memory'],normal[1]),(False,0))
            # never readable: nothing goes
            for later in ('corrupt','absent'):
                before,after=run('read, then corrupt',on,kept_under,later)
                s.sync_privacy()
                self.assertEqual((after,held()),(before,before),later)


PAUSE_EVENTS=('pause 1','pause 2','pause off','quiet 1','quiet 2','quiet off','meeting on','meeting off','1s','settle','restart')


class QuietAndUserPauseTest(unittest.TestCase):
    """Observation stops while any reason holds: quiet (do not disturb), the meeting switch or the user's own pause."""
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup)
        db=in_memory(open_store(Path(self.temp.name)/'agentd.sqlite'));self.addCleanup(db.close)
        self.now=T0
        self.server=AgentdServer(('127.0.0.1',0),'hook','ui',tick_interval=1000);self.addCleanup(self.server.server_close)
        self.server.clock=lambda:self.now  # with the ticker idle, the events are the only ticks
        self.server.memory=Memory(db)

    def restart(self):
        """A new process on the same store: the pause fields as AgentdServer.__init__ leaves them, then load_pause."""
        s=self.server
        s.paused_until=s.quiet_until=None;s._quiet_meeting=False;s.gate.meeting_manual=False;s._pauses,s._meetings=[],[]
        vars(s).pop('_user_paused_until',None)
        s.load_pause()

    def run_events(self,events):
        """Each event, as the user, the clock, the tick and a restart give them; after each, whether observation is
        paused is checked against why it should be. model['meeting'] is the user's last switch, which quiet's end leaves."""
        s,model=self.server,{'pause':None,'quiet':None,'meeting':False}
        held=lambda end:end is not None and self.now<end  # noqa: E731
        for done,event in enumerate(events):
            label=f'after {list(events[:done+1])} (one of the {len(PAUSE_EVENTS)}**{len(events)} sequences)'
            what,_,arg=event.partition(' ')
            if what in ('pause','quiet'):
                end=None if arg=='off' else self.now+int(arg)
                (s.set_paused_until if what=='pause' else s.set_quiet_until)(end);model[what]=end
            elif what=='meeting':
                s.set_meeting(arg=='on');model['meeting']=arg=='on'
            elif what=='1s':
                self.now+=1
            elif what=='restart':
                self.restart();model['meeting']=False
            ends=[end for end in (model['pause'],model['quiet']) if held(end)]
            self.assertEqual(s.observation_paused_now(),bool(ends) or model['meeting'],label)
            if what=='settle':  # the tick's read, which ends a quiet that has run out
                shown={'paused_until':wall(max(ends)) if ends else None,'meeting':held(model['quiet']) or model['meeting'],
                       'quiet_until':wall(model['quiet']) if held(model['quiet']) else None}
                state=s.observation_state()
                self.assertEqual({key:state[key] for key in shown},shown,label)

    def test_observation_is_paused_exactly_while_quiet_the_meeting_or_the_users_own_pause_holds(self):
        for events in itertools.product(PAUSE_EVENTS,repeat=4):
            s=self.server
            s.memory.set_setting('observation_paused_until',None);s.memory.set_setting('quiet_until',None)
            self.now=T0;self.restart()
            self.run_events(events)

    def test_a_pause_set_while_quiet_runs_out_outlives_it_and_a_restart(self):
        s=self.server
        s.set_quiet_until(self.now+60);self.now+=60
        trace,other=s._trace,[]
        def racing(name,*args,**kwargs):
            if name=='pause.changed' and not other:  # quiet's end has read the user's pause: the user pauses now
                other.append(threading.Thread(target=s.set_paused_until,args=(self.now+3600,)))
                other[0].start();other[0].join(.1)
            return trace(name,*args,**kwargs)
        s._trace=racing
        s._quiet_due();other[0].join(2)
        self.assertTrue(s.observation_paused())
        self.restart()
        self.assertTrue(s.observation_paused())


class ConsentPolicyTest(unittest.TestCase):
    def test_a_start_keeps_what_its_scope_was_kept_under_unless_a_live_change_between_them_would_revoke(self):
        """same_scope, which each start asks of the stored signature, against this policy changing the saved switches
        from the one scope to the other while running."""
        everything,files=dict.fromkeys(KINDS,True),{}  # (granted kinds, level) -> a config.json that saves it
        folder=tempfile.TemporaryDirectory();self.addCleanup(folder.cleanup)
        for n,(level,*on) in enumerate(itertools.product(('status','focused','window'),*((False,True),)*len(KINDS))):
            if level=='status' and on[KINDS.index('window_text')]: continue  # the same scope as with it off
            path=Path(folder.name)/f'scope-{n}.json'
            path.write_text(json.dumps({'screen_context_level':level,**{'share_'+kind:v for kind,v in zip(KINDS,on)}}),encoding='utf-8')
            permissions,level=saved_consent(path,everything)
            files.setdefault((frozenset(k for k in KINDS if permissions[k]),level),path)
        self.assertEqual(len(files),32+64+64)
        wrong=[]
        for (granted,level),old in files.items():
            # today's signature, and an earlier version's for the kinds it signed
            signatures=[scope_signature(dict.fromkeys(granted,True),level),
                        *(digest([{kind:kind in granted for kind in kinds},level]) for kinds in SIGNED_KINDS if granted<=set(kinds))]
            for (now,now_level),new in files.items():
                current=[old];policy=ConsentPolicy(lambda:current[0],lambda:everything)
                policy.snapshot();current[0]=new;policy.snapshot()
                revoked=policy.pending()[0]
                wrong+=[(sorted(granted),level,form,sorted(now),now_level,sorted(revoked)) for form,stored in enumerate(signatures)
                        if same_scope(stored,{k:k in now for k in KINDS},now_level)!=(not revoked)]
        self.assertEqual(wrong[:5],[],f'(kept under, level, signature form, started with, level, live it revokes) of '
                                       f'{len(wrong)} wrong in {len(files)} x {len(files)} scopes, each signature form')

    def test_a_signature_no_version_wrote_keeps_nothing_under_any_scope(self):
        everything=dict.fromkeys(KINDS,True)
        for stored in (digest([['future_kind'],'focused']),'not-a-signature',None,['x'],{'x':1}):  # damaged brief records too
            for level in ('window','focused'):
                with self.subTest(stored=stored,level=level):
                    self.assertFalse(same_scope(stored,everything,level))
        self.assertTrue(same_scope(scope_signature(everything,'window'),everything,'window'))  # control

    def test_saved_config_cannot_expand_startup_capabilities(self):
        with tempfile.TemporaryDirectory() as folder:
            path=Path(folder)/'config.json';path.write_text(json.dumps(dict.fromkeys(
                ('share_window_text','share_page_text','share_screenshots'),True)), encoding='utf-8')
            policy=ConsentPolicy(lambda:path,lambda:dict.fromkeys(('window_text','page_text','screenshots','background_screenshots','typed_text','agent_sessions'),False))
            self.assertFalse(any(policy.snapshot()[0].values()))

    def test_typed_text_needs_the_startup_capability_and_a_true_saved_switch(self):
        with tempfile.TemporaryDirectory() as folder:
            path=Path(folder)/'config.json'
            for saved,capability,expected in (({'share_typed_text':True},True,True),({},True,False),
                                              ({'share_typed_text':'yes'},True,False),
                                              ({'share_typed_text':True},False,False)):
                with self.subTest(saved=saved,capability=capability):
                    path.write_text(json.dumps(saved), encoding='utf-8')
                    capabilities={'window_text':False,'page_text':False,'screenshots':False,'background_screenshots':False,'typed_text':capability,
                                  'agent_sessions':False}
                    self.assertIs(saved_consent(path,capabilities)[0]['typed_text'],expected)

    def test_changing_policy_denies_until_a_stable_read_not_the_earlier_grant(self):
        import os
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'config.json'
            path.write_text(json.dumps({'share_actions': True}), encoding='utf-8')
            self.assertIs(saved_switch(path, 'share_actions'), True)
            path.write_text(json.dumps({'share_actions': True, 'share_screenshots': False}), encoding='utf-8')
            real_fstat = os.fstat
            with patch('observation.privacy.os.fstat',
                       side_effect=lambda fd: NS(st_ino=-1, st_mtime_ns=-1, st_size=real_fstat(fd).st_size)):
                self.assertIs(saved_switch(path, 'share_actions'), False)
            self.assertIs(saved_switch(path, 'share_actions'), True)

    def test_a_switch_turned_off_in_place_within_one_clock_tick_reads_off(self):
        import os
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'config.json'
            path.write_text(json.dumps({'share_typed_text': True}), encoding='utf-8')
            self.assertIs(saved_switch(path, 'share_typed_text'), True)
            kept = path.stat()
            path.write_text(json.dumps({'share_typed_text': None}), encoding='utf-8')  # the same length
            os.utime(path, ns=(kept.st_atime_ns, kept.st_mtime_ns))  # as Windows stamps two writes within one tick
            now = path.stat()
            self.assertEqual((now.st_ino, now.st_mtime_ns, now.st_size), (kept.st_ino, kept.st_mtime_ns, kept.st_size))
            self.assertIs(saved_switch(path, 'share_typed_text'), False)
