"""Consent regression tests across saved config, cached context and the line dispatch boundary."""
import datetime
import itertools
import json
import math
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
from support import add_episode, budget_store, deny_blacklist, enable_plugins, request
from observation.capture import CaptureManager
from character.gate import Gate
from observation.privacy import ConsentPolicy, delete_stored, saved_switch, scope_signature
from daemon.agentd_server import AgentdServer
from infra.localtime import wall
from infra.store import open_store
from personal.episodes import Episodes
from personal.memory import Memory
from personal.worklog import TABLES, WorkLog
from support import serve_in_thread
from test_server import KernelLines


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
        self.server.capture=CaptureManager(self.server.feed,black,lambda:self.front,budget_store(self),share_text=True)
        self.server.sync_privacy()
        self.server.capture.text({**self.front,"text":"SYNTHETIC_WINDOW_SECRET "*15,"source":"ax","secure_input":False})

    def save(self,**changes):
        self.settings.update(changes);self.config.write_text(json.dumps(self.settings), encoding='utf-8')

    def serve(self):
        thread=serve_in_thread(self.server);self.addCleanup(thread.join,2);self.addCleanup(self.server.shutdown)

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
        self.serve()
        body={"field":"title_patterns","value":"SYNTHETIC_HIDDEN","delete_existing":True}
        self.assertEqual(request(self,'POST','/blacklist',body,'ui')[0],200)
        self.assertEqual(cards(),['window card'])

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
        self.serve();self.save(share_page_text=False)
        body={"type":"page","ts":time.time(),"url_host":"example.com","title":"Fixture","text":"REVOKED_PAGE_SECRET"}
        self.assertEqual(request(self,'POST','/context/browser',body,'hook')[0],200)
        self.assertEqual(self.attention.db.execute('SELECT COUNT(*) FROM context').fetchone()[0],0)
        self.assertFalse(request(self,'GET','/context/browser/policy',token='hook')[1]['text_enabled'])

    def test_a_saved_wider_scope_waits_for_a_restart(self):
        self.assertTrue(self.server.page_text_allowed())
        self.server.share_page_text=False  # what this run started with
        self.assertFalse(self.server.page_text_allowed())

    def test_native_revocation_tombstone_survives_a_quick_off_on(self):
        self.assertIn('SYNTHETIC_WINDOW_SECRET',self.server.context('hello'))
        self.save(share_window_text=False)
        self.save(share_window_text=True)  # the next file poll only sees the final grant
        self.server.sync_privacy(['window_text'])
        self.assertNotIn('SYNTHETIC_WINDOW_SECRET',self.server.context('hello'))

    def test_dry_run_counts_equal_the_rows_the_real_sync_then_deletes(self):
        self.server.share_typed_text=True;self.save(share_typed_text=True);self.server.sync_privacy();self.serve()
        now=time.time()
        self.attention.ingest_events([{"ts":now,"kind":"value","app":"Fixture","value":"SYNTHETIC_TYPED"},
                                      {"ts":now,"kind":"prompt","app":"claude","value":"SYNTHETIC_PROMPT"}])
        self.attention.ingest_browser({"type":"page","ts":time.time(),"url_host":"example.com","text":"page secret"})
        s=self.server;s.episodes,s.memory=(kind(open_store(self.root/'domain.sqlite')) for kind in (Episodes,Memory))
        self.addCleanup(s.episodes.db.close);self.addCleanup(s.memory.db.close)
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
        sync=lambda **extra:request(self,'POST','/context/privacy/sync',{'revoke':['typed_text','page_text'],**extra},'ui')  # noqa: E731
        before=rows()
        status,dry=sync(dry_run=True)
        self.assertEqual(status,200,dry)
        self.assertEqual(rows(),before)
        self.assertEqual(sync()[0],200)
        after=rows()
        self.assertEqual({k:dry['counts'][k] for k in queries},{k:before[k]-after[k] for k in queries})
        self.assertEqual({k:dry['counts'][k] for k in queries},
                         {"browser_text":1,"typed_values":2,"episodes":2,"facts":2})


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
        self.server.capture=CaptureManager(self.server.feed,black,lambda:None,budget_store(self),share_text=False)
        db=in_memory(open_store(self.root/'domain.sqlite'));self.addCleanup(db.close)  # one connection, as main gives them
        self.server.episodes,self.server.memory=Episodes(db,lock=db.lock),Memory(db,lock=db.lock)
        self.work=WorkLog(db,lambda:'c',lock=db.lock)
        # parse_args's character library is no part of these steps.
        repository=patch('daemon.arguments.characters.Repository',lambda catalog:NS(startup=lambda character:None));repository.start()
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
        s.episodes.clear()
        with s.memory.lock:
            delete_stored(s.memory.db)
            for table in TABLES: s.memory.db.execute(f'DELETE FROM {table}')
            s.memory.db.execute('DELETE FROM observation_briefs');s.memory.db.commit()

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
        from daemon.arguments import parse_args
        from daemon.start_observation import LOG, startup_privacy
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


class QuietTest(unittest.TestCase):
    """Do not disturb, turned on by hand or by the quiet hours: she neither speaks up nor reads the screen until it ends."""
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup)
        self.db=in_memory(open_store(Path(self.temp.name)/'agentd.sqlite'));self.addCleanup(self.db.close)
        self.now=self.at(12)
        self.restart()

    @staticmethod
    def at(hour,minute=0,day=20):
        return datetime.datetime(2026,11,day,hour,minute).timestamp()

    def restart(self):
        self.server=s=AgentdServer(('127.0.0.1',0),'hook','ui',tick_interval=1000,gate=Gate(enabled=True,db=self.db))
        self.addCleanup(s.server_close)
        s.clock=lambda:self.now  # with the ticker idle, the test's ticks are the only ones
        s.memory=Memory(self.db)
        s.load_quiet()

    def shown(self,now=None):
        """After a tick at now: the end the pages show, 'on' without one, or None while it is off."""
        s=self.server;self.now=self.now if now is None else now
        s.quiet_tick()
        state=s.observation_state()
        self.assertEqual((s.observation_paused(),s.gate.check('back')),(True,'dnd') if state['quiet'] else (False,None))
        return state['quiet'] and (state['quiet_until'] or 'on') or None

    def test_it_ends_at_its_time_or_by_hand_and_survives_a_restart_in_both_forms(self):
        s=self.server
        s.set_quiet_until(self.now+600)
        self.restart()
        self.assertEqual(self.shown(),wall(self.at(12,10)))
        self.assertIsNone(self.shown(self.at(12,10)))
        self.server.set_quiet_until(math.inf)
        self.now=self.at(12,day=25);self.restart()
        self.assertEqual(self.shown(),'on')
        self.server.set_quiet_until(None)
        self.assertIsNone(self.shown())
        self.restart()
        self.assertIsNone(self.shown())

    def test_what_happened_under_it_stays_unseen_after_it_ends(self):
        s=self.server
        s.set_quiet_until(self.now+60)
        self.now+=30;s.set_quiet_until(math.inf)
        self.now+=30;s.set_quiet_until(None)
        self.now+=30
        self.assertEqual([s.paused_at(self.now-ago) for ago in (100,60,45,10)],[False,True,True,False])

    def test_a_line_held_under_it_is_tried_again_once_it_ends(self):
        s,tried=self.server,[]
        s.gate.spawn=lambda fn:fn()
        s.set_quiet_until(self.now+60)
        self.assertEqual(s.gate.admit('back','P1',retry=lambda:tried.append(1)),(False,'dnd'))
        self.shown(self.now+59);self.assertEqual(tried,[])
        self.shown(self.now+1);self.assertEqual(tried,[1])

    def test_ending_where_the_quiet_hours_go_on_it_stays_on_and_wakes_nothing(self):
        s,tried=self.server,[]
        s.gate.spawn=lambda fn:fn()
        s.set_quiet_hours(True,[[22*60,0],[0,8*60]])
        self.now=self.at(21,50);s.set_quiet_until(self.at(22,20))
        self.assertEqual(s.gate.admit('back','P1',retry=lambda:tried.append(1)),(False,'dnd'))
        midnight=self.at(0,day=21)
        for now,end in ((self.at(22,20),midnight),(midnight,self.at(8,day=21))):
            self.assertEqual(self.shown(now),wall(end))
        self.assertEqual(tried,[])
        self.assertIsNone(self.shown(self.at(8,day=21)));self.assertEqual(tried,[1])

    def test_a_pause_saved_by_an_earlier_version_still_holds_until_its_end(self):
        self.server.memory.set_setting('observation_paused_until',repr(self.now+600))
        self.restart()
        self.assertEqual(self.shown(),wall(self.at(12,10)))
        self.server.set_quiet_until(None)
        self.restart()
        self.assertIsNone(self.shown())

    def test_the_quiet_hours_turn_it_on_for_each_range_also_across_midnight_and_a_restart(self):
        self.server.set_quiet_hours(True,[[22*60,8*60],[12*60,13*60]])
        for now,end in ((self.at(21,59),None),(self.at(22),self.at(8,day=21)),(self.at(7,59,day=21),self.at(8,day=21)),
                        (self.at(8,day=21),None),(self.at(12,30,day=21),self.at(13,day=21)),(self.at(13,day=21),None)):
            for restarted in (False,True):
                with self.subTest(now=wall(now),restarted=restarted):
                    if restarted:
                        self.restart()
                        self.assertEqual(self.server.observation_paused(),end is not None,'before the first tick')
                    self.assertEqual(self.shown(now),end and wall(end))

    def test_ended_by_hand_inside_the_quiet_hours_it_stays_off_until_they_next_start(self):
        self.server.set_quiet_hours(True,[[22*60,8*60]])
        self.assertIsNotNone(self.shown(self.at(23)))
        self.server.set_quiet_until(None)
        self.assertIsNone(self.shown())
        self.server.set_quiet_hours(True,[[22*60,9*60]])
        self.assertIsNone(self.shown())
        self.server.set_quiet_hours(True,[[22*60,8*60]])
        self.restart()
        self.assertIsNone(self.shown(self.at(7,59,day=21)))
        self.assertEqual(self.shown(self.at(22,day=21)),wall(self.at(8,day=22)))

    def test_a_change_of_the_quiet_hours_moves_or_ends_only_what_they_turned_on(self):
        self.server.set_quiet_hours(True,[[22*60,8*60]])
        self.shown(self.at(23));self.restart()
        s=self.server
        s.set_quiet_hours(True,[[22*60,9*60]])
        self.assertEqual(self.shown(),wall(self.at(9,day=21)))
        s.set_quiet_hours(False,[[22*60,9*60]])
        self.assertIsNone(self.shown())
        s.set_quiet_until(self.now+600)
        s.set_quiet_hours(True,[[22*60,9*60]])
        self.assertEqual(self.shown(),wall(self.at(23,10)))

    def test_one_set_by_hand_with_the_end_of_the_quiet_hours_stays_when_they_change(self):
        self.server.set_quiet_hours(True,[[22*60,8*60]])
        self.now=self.at(21);self.server.set_quiet_until(self.at(8,day=21))
        self.shown(self.at(23));self.restart()
        for on,end in ((True,7*60),(False,7*60)):
            self.server.set_quiet_hours(on,[[22*60,end]])
            self.assertEqual(self.shown(),wall(self.at(8,day=21)))

    def test_switched_off_where_two_ranges_overlap_the_quiet_hours_end_what_they_turned_on(self):
        ranges=[[22*60,8*60],[7*60,9*60]]
        self.server.set_quiet_hours(True,ranges)
        self.shown(self.at(23));self.shown(self.at(7,30,day=21))
        self.server.set_quiet_hours(False,ranges)
        self.assertIsNone(self.shown())

    def test_the_quiet_hours_wait_for_a_shared_screen_to_end(self):
        self.server.set_quiet_hours(True,[[22*60,8*60]])
        with patch.object(self.server.live,'active',return_value=True):
            self.assertIsNone(self.shown(self.at(22)))
        self.assertEqual(self.shown(),wall(self.at(8,day=21)))


class ConsentPolicyTest(unittest.TestCase):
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
