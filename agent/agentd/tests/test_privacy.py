"""Consent regression tests across saved config, cached context and the line dispatch boundary."""
from contextlib import closing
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
from support import give_stores, add_episode, add_session, budget_store, enable_plugins, open_timeline, request, typed
from observation.capture import CaptureManager
from observation.timeline import COLUMNS, Timeline
from character.gate import Gate
from daemon.start_storage import merge_text_consents
from observation.privacy import ConsentPolicy, delete_stored, saved_switch, scope_signature, switch_of
from daemon.agentd_server import AgentdServer
from infra import paths, plugins
from infra.localtime import wall
from infra.store import open_store
from personal.episodes import Episodes
from personal.memory import Memory
from personal.worklog import WorkLog
from support import serve_in_thread
from test_server import KernelLines


class PrivacyRevocationTest(unittest.TestCase):
    def setUp(self):
        enable_plugins(self,'screen_awareness')
        self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup)
        self.root=Path(self.temp.name);self.config=self.root/'config.json'
        self.settings={"share_screen_text":True,"share_screenshots":True}
        self.save()
        black=Blacklist(self.root/'blacklist.json')
        self.attention=AttentionStore(self.root/'attention.sqlite',black)
        self.addCleanup(self.attention.close)
        self.front={"window_id":42,"pid":1234,"app":"Fixture","title":"Synthetic"}
        self.attention.ingest({"ts":time.time(),"idle_s":0,"front":self.front})
        self.server=AgentdServer(('127.0.0.1',0),'hook','ui',attention=self.attention,
                                share_screen_text=True,tick_interval=1000)
        give_stores(self, self.server)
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
        self.assertIn('SYNTHETIC_WINDOW_SECRET',self.server.context())
        self.save(share_screen_text=False)
        self.assertNotIn('SYNTHETIC_WINDOW_SECRET',self.server.context())
        self.assertIsNone(self.server.capture.window_text())
        self.save(share_screen_text=True)
        self.assertNotIn('SYNTHETIC_WINDOW_SECRET',self.server.context(),'re-enabling cannot resurrect a cache')

    def test_unreadable_config_fails_closed(self):
        self.config.write_text('{', encoding='utf-8')
        self.assertNotIn('SYNTHETIC_WINDOW_SECRET',self.server.context())

    def test_until_the_user_says_whether_one_text_switch_replaces_the_narrower_ones_nothing_is_read_and_what_they_gathered_stays(self):
        self.server.memory=Memory(open_store(self.root/'domain.sqlite'));self.addCleanup(self.server.memory.db.close)
        work=self.server.worklog=WorkLog(self.server.memory.db,lambda:'c')
        for answer,left in ((True,1),(False,0)):
            with self.subTest(answer=answer):
                work.db.execute('DELETE FROM session_summaries');add_session(work,'window record',['window_text'])
                self.save(share_screen_text='ask');self.server.sync_privacy()
                self.assertFalse(self.server.consent.snapshot()[0]['window_text'])
                self.assertNotIn('SYNTHETIC_WINDOW_SECRET',self.server.context())
                self.assertEqual(len(work.sessions()),1)
                self.save(share_screen_text=answer);self.server.sync_privacy()
                self.assertEqual((self.server.consent.snapshot()[0]['window_text'],len(work.sessions())),(answer,left))

    def test_what_an_earlier_version_kept_of_web_pages_goes_with_the_text_switch(self):
        db=open_store(self.root/'domain.sqlite');self.addCleanup(db.close)
        s=self.server;s.episodes,s.memory,s.worklog=Episodes(db,lock=db.lock),Memory(db,lock=db.lock),WorkLog(db,lambda:'c',lock=db.lock)
        add_session(s.worklog,'page record',['page_text','typed_text']);add_session(s.worklog,'typed record',['typed_text'])
        add_episode(s.episodes,1,2,'t','d',[{'subject':'"page_text"'}],requires=['page_text'])
        s.memory.add('from a page','observed_context',evidence=['requires:page_text'])
        with s.activity_db as activity:
            activity.execute('INSERT INTO observation_frames VALUES (?,?,?,?,?,?,?,?)',('frame','c',1.0,'["page_text"]','k','{}','h',None))
        merge_text_consents(s.memory,s.activity_db,self.config)
        self.assertEqual(s.activity_db.execute('SELECT requires FROM observation_frames').fetchall(),[('["window_text"]',)])
        self.assertEqual(json.loads(db.execute('SELECT threads FROM episodes').fetchone()[0])[0]['subject'],'"page_text"')
        self.save(share_screen_text=False);s.sync_privacy()
        self.assertEqual([r['title'] for r in s.worklog.sessions()],['typed record'])
        self.assertEqual((db.execute('SELECT COUNT(*) FROM episodes').fetchone(),db.execute("SELECT COUNT(*) FROM facts WHERE state='active'").fetchone()),((0,),(0,)))

    def earlier(self,root):
        """The stores as an earlier version left them; what() -> what is left of the summaries, days, episodes and memories."""
        root.mkdir();s=self.server;db=give_stores(self,s,root);s.worklog.character=lambda:'c'
        for segment,text,screen,typed in ((600,'actions',0,0),(1200,'typed',0,1),(1800,'actions and pictures',4,0)):
            db.execute('INSERT INTO screen_summaries VALUES (?,?,?,?,?)',(segment,text,screen,typed,'[]'))
        for period,date,sources in (('day','2026-11-03',['tl-600']),('day','2026-11-04',['episode:9']),('week','2026-11-02',['c-day-2026-11-03'])):
            s.worklog.put_day(period,date,{'headline':f'{period} of {sources[0]}','body':{},'inject':'','partial':False,'sources':sources,'requires':[]})
        for title,apps,sources in (('of an app',['Xcode'],[]),('of a page',[],['tl-600']),('of a chat',[],['history:1'])):
            add_episode(s.episodes,1,2,title,'d',[{'subject':'x','evidence':sources}],apps=apps)
        windows='windows:[["Xcode", null, null, "t"]]'
        for text,source,evidence in (('seen','observed_context',['agent_run:r']),('inferred and seen','inferred_hypothesis',['agent_run:r',windows]),
                                     ('inferred','inferred_hypothesis',['agent_run:r']),('said and seen','asserted_by_user',['agent_run:r',windows])):
            s.memory.add(text,source,evidence=evidence)
        s.memory.add('added by hand','asserted_by_user',manual=True);db.commit()
        return lambda:[[row for row,in db.execute(sql)] for sql in ('SELECT text FROM screen_summaries ORDER BY segment','SELECT headline FROM day_summaries ORDER BY date',
            'SELECT title FROM episodes ORDER BY id',"SELECT text FROM facts WHERE state='active' ORDER BY id")]

    EARLIER=[['actions','typed','actions and pictures'],['week of c-day-2026-11-03','day of tl-600','day of episode:9'],['of an app','of a page','of a chat'],
             ['seen','inferred and seen','inferred','said and seen','added by hand']]

    def test_a_no_deletes_all_an_earlier_version_made_of_the_screen_and_nothing_the_user_said(self):
        for saved in ('ask',True):
            with self.subTest(saved=saved):
                what=self.earlier(self.root/str(saved));s=self.server
                self.save(share_screen_text=saved);s.sync_privacy()
                merge_text_consents(s.memory,s.activity_db,self.config)
                self.assertEqual(what(),self.EARLIER)
                with closing(Timeline(paths.timeline_db(s.state_dir),self.attention.blacklist)) as timeline:  # Screen Awareness is off
                    timeline.ingest([{**dict.fromkeys(COLUMNS),'ts':time.time(),'kind':'click','app':'Xcode','tree':None}])
                    self.save(share_screen_text=False);s.sync_privacy()
                    self.assertEqual(timeline.segments(),[])
                self.assertEqual(what(),[[],['day of episode:9'],['of a chat'],['inferred','said and seen','added by hand']])

    def test_with_the_text_switch_off_already_an_update_deletes_nothing_an_earlier_version_kept(self):
        what=self.earlier(self.root/'off');s=self.server
        self.save(share_screen_text=False);s.sync_privacy()
        merge_text_consents(s.memory,s.activity_db,self.config)
        s.forget_switched_off(frozenset({'typed_text','background_screenshots'}))
        self.assertEqual(what(),self.EARLIER)

    def test_a_start_that_cannot_read_the_switches_leaves_the_marks_to_a_later_one(self):
        what=self.earlier(self.root/'later');s=self.server
        start=lambda:merge_text_consents(s.memory,s.activity_db,self.config)  # noqa: E731
        self.config.write_text('{', encoding='utf-8');start()
        self.assertEqual((what(),s.memory.setting('text_consents_merged')),(self.EARLIER,None))
        self.save();start()
        self.assertEqual((s.summaries.between(600,601)[0]['requires'],s.memory.setting('text_consents_merged')),(['window_text'],'1'))

    def test_with_the_daily_brief_off_a_revocation_and_a_blacklist_delete_take_the_work_records_they_cover(self):
        self.server.memory=Memory(open_store(self.root/'domain.sqlite'));self.addCleanup(self.server.memory.db.close)
        work=self.server.worklog=WorkLog(self.server.memory.db,lambda:'c')
        for title,kind in (('window record','window_text'),('typed record','typed_text'),('SYNTHETIC_HIDDEN record','typed_text')):
            add_session(work,title,[kind])
        kept=lambda:sorted(s['title'] for s in work.sessions())  # noqa: E731
        self.save(share_screen_text=False);self.server.sync_privacy()
        self.assertEqual(kept(),['SYNTHETIC_HIDDEN record','typed record'])  # what is typed is still shared
        self.serve()
        body={"field":"titles","value":"SYNTHETIC_HIDDEN","delete_existing":True}
        self.assertEqual(request(self,'POST','/blacklist',body,'ui')[0],200)
        self.assertEqual(kept(),['typed record'])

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
        self.save(share_screen_text=False)
        with patch.object(self.server.character_agent,'cancel',cancel):
            revoking=threading.Thread(target=self.server.sync_privacy,daemon=True)
            resuming=threading.Thread(target=continuation,daemon=True)
            revoking.start();resuming.start();revoking.join(2);resuming.join(2)
        self.assertFalse(revoking.is_alive());self.assertFalse(resuming.is_alive())

    def test_a_saved_wider_scope_waits_for_a_restart(self):
        self.assertTrue(self.server.screen_text_allowed())
        self.server.share_screen_text=False  # what this run started with
        self.assertFalse(self.server.screen_text_allowed())

    def test_native_revocation_tombstone_survives_a_quick_off_on(self):
        self.assertIn('SYNTHETIC_WINDOW_SECRET',self.server.context())
        self.save(share_screen_text=False)
        self.save(share_screen_text=True)  # the next file poll only sees the final grant
        self.server.sync_privacy(['window_text'])
        self.assertNotIn('SYNTHETIC_WINDOW_SECRET',self.server.context())

    def test_dry_run_counts_equal_the_rows_the_real_sync_then_deletes(self):
        self.server.share_typed_text=True;self.save(share_typed_text=True);self.server.sync_privacy();self.serve()
        now=time.time()
        open_timeline(self,self.root/'timeline.sqlite',self.attention.blacklist,self.server).ingest([typed(now,'SYNTHETIC_TYPED')])
        s=self.server;s.episodes,s.memory=(kind(open_store(self.root/'domain.sqlite')) for kind in (Episodes,Memory))
        self.addCleanup(s.episodes.db.close);self.addCleanup(s.memory.db.close)
        both=add_episode(s.episodes,1,2,"t","d",[{"subject":"x"}],requires=["window_text","typed_text"])
        linked,kept=(add_episode(s.episodes,3,4,"t","d",[{"subject":"x"}],requires=["agent_sessions"]) for _ in range(2))
        s.memory.add("observed one","observed_context",evidence=[f"episode:{both}@d",f"episode:{linked}@d"])
        s.memory.add("told via linked","asserted_by_user",evidence=[f"episode:{linked}@d"])
        s.memory.add("observed kept","observed_context",evidence=[f"episode:{kept}@d"])
        queries={"typed_values":(self.server.timeline.db,"SELECT COUNT(*) FROM timeline WHERE text IS NOT NULL"),
                 "episodes":(s.episodes.db,"SELECT COUNT(*) FROM episodes"),
                 "facts":(s.memory.db,"SELECT COUNT(DISTINCT fact_id) FROM facts WHERE state = 'active'")}
        rows=lambda:{k:conn.execute(sql).fetchone()[0] for k,(conn,sql) in queries.items()}
        sync=lambda **extra:request(self,'POST','/context/privacy/sync',{'revoke':['typed_text','window_text'],**extra},'ui')  # noqa: E731
        before=rows()
        status,dry=sync(dry_run=True)
        self.assertEqual(status,200,dry)
        self.assertEqual(rows(),before)
        self.assertEqual(sync()[0],200)
        after=rows()
        self.assertEqual({k:dry['counts'][k] for k in queries},{k:before[k]-after[k] for k in queries})
        self.assertEqual({k:dry['counts'][k] for k in queries},
                         {"typed_values":1,"episodes":1,"facts":1})


KINDS=('window_text','screenshots','background_screenshots','typed_text','agent_sessions')
SHELL_DEFAULTS={switch_of(kind):False for kind in KINDS}  # as the packaged shell writes them in place of an unreadable file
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
        black=Blacklist(self.root/'blacklist.json')
        self.attention=AttentionStore(self.root/'attention.sqlite',black);self.addCleanup(self.attention.close)
        self.attention.db=in_memory(self.attention.db)
        self.server=AgentdServer(('127.0.0.1',0),'hook','ui',attention=self.attention,tick_interval=1000)
        give_stores(self, self.server)
        self.addCleanup(self.server.server_close)
        self.server.privacy_config=str(self.config)
        self.server.capture=CaptureManager(self.server.feed,black,lambda:None,budget_store(self),share_text=False)
        db=in_memory(open_store(self.root/'domain.sqlite'));self.addCleanup(db.close)  # one connection, as main gives them
        self.server.episodes,self.server.memory=Episodes(db,lock=db.lock),Memory(db,lock=db.lock)
        self.timeline=open_timeline(self,self.root/'timeline.sqlite',black,self.server)
        self.work=WorkLog(db,lambda:'c',lock=db.lock)
        # parse_args's character library is no part of these steps.
        repository=patch('daemon.arguments.characters.Repository',lambda catalog:NS(startup=lambda character:None,refusal=lambda character:None));repository.start()
        self.addCleanup(repository.stop)

    def write(self,state,settings):
        sparse={key:value for key,value in settings.items() if value is not False}  # the table's defaults
        text={'absent':None,'corrupt':'{','defaults':json.dumps(SHELL_DEFAULTS),'sparse':json.dumps(sparse)}.get(state) \
            if state!='normal' else json.dumps(settings)
        if text==getattr(self,'written',None): return  # a rewrite of the same text only costs time
        if text is None: self.config.unlink()
        else: self.config.write_text(text,encoding='utf-8')
        self.written=text

    def keep(self,signature):
        """Each row stored() looks for that is missing; the stored observation kept under signature."""
        s,now,there=self.server,time.time(),self.stored()
        if not there['typed_text','timeline']: self.timeline.ingest([typed(now,'SYNTHETIC_TYPED')])
        if not there['agent_sessions','activity']:
            with s.activity_db as activity:
                activity.execute("INSERT INTO coding_entries (character_id,at,agent,session,role,text) VALUES ('c',?,'claude','s','stop','done')",(now,))
        for kind in KINDS:
            if not there[kind,'episodes']: add_episode(s.episodes,1,2,kind,'d',[{'subject':kind}],requires=[kind])
            if not there[kind,'work']:
                add_session(self.work,kind,[kind])
        if not there['observations','activity']:
            with s.activity_db as activity:
                activity.execute('INSERT INTO observation_frames VALUES (?,?,?,?,?,?,?,?)',('frame','c',1.0,'[]','k','{}','h',None))
        s.memory.set_setting('observation_permission_signature',signature)

    def stored(self):
        """{(kind, store): whether its row is still there}; the stored observation under ('observations', 'activity')."""
        a,db=self.attention.db,self.server.memory.db
        count=lambda db,sql:db.execute(sql).fetchone()[0]>0  # noqa: E731
        episodes={json.loads(t)[0]['requires'][0] for (t,) in db.execute('SELECT threads FROM episodes')}
        records={json.loads(r)[0] for (r,) in db.execute('SELECT requires FROM session_summaries')}
        return {**{(kind,'episodes'):kind in episodes for kind in KINDS},**{(kind,'work'):kind in records for kind in KINDS},
                ('typed_text','timeline'):count(self.timeline.db,'SELECT COUNT(*) FROM timeline WHERE text IS NOT NULL'),
                ('agent_sessions','activity'):count(self.server.activity_db,'SELECT COUNT(*) FROM coding_entries'),
                ('observations','activity'):count(self.server.activity_db,'SELECT COUNT(*) FROM observation_frames')}

    def empty(self):
        s=self.server
        with self.attention.lock:
            self.attention.db.execute('DELETE FROM events');self.attention.db.commit()
        s.episodes.clear()
        with self.work.lock,self.work.db:
            self.work.db.execute('DELETE FROM session_summaries')
        delete_stored(s.activity_db)
        with s.activity_db as activity: activity.execute('DELETE FROM coding_entries')
        with self.timeline.lock,self.timeline.db: self.timeline.db.execute('DELETE FROM timeline')

    @staticmethod
    def scope(saved):
        """The kinds whose stored data stays under saved with every capability: granted, or not answered yet."""
        return {kind for kind in KINDS if saved.get(switch_of(kind),False) is not False}

    def settled(self,saved,kept_under,before):
        """What each store of before holds once a start reads saved as the user's own switches."""
        scope=self.scope(saved)
        # what was seen under one scope stays under another unless a kind goes
        seen=kept_under<=scope
        return {(kind,store):there and (kind=='observations' or kind in scope) and (seen or store not in ('activity','timeline')) for (kind,store),there in before.items()}

    def start(self,awareness,brief,files,settings):
        """One agentd start as main runs its privacy steps, then the first sync: (what it shares, whether it logged that
        no switch is known)."""
        from daemon.arguments import parse_args
        from daemon.start_observation import LOG, startup_privacy
        from character_agent.services.observation import ObservationService
        s=self.server
        with patch.dict(plugins.resolved,{'screen_awareness':awareness,'daily_brief':brief}),patch.object(LOG,'warning') as warning:
            self.write(files[0],settings)
            args=parse_args(['--privacy-config',str(self.config),*(['--settings-defaulted'] if files[2] else [])])
            self.write(files[1],settings)
            s.consent=ConsentPolicy(s.consent.path,s.consent.capabilities);s._stored_scope=None  # a new process
            s.consent.unread_at_start=args.settings_unread
            s.share_screen_text=awareness and args.share_screen_text  # the capabilities as main sets them
            s.share_typed_text=awareness and args.share_typed_text
            s.share_agent_sessions=args.share_agent_sessions
            s.share_screenshots=args.share_screenshots
            s.share_background_screenshots=awareness and args.share_background_screenshots
            s.capture.share_text=args.share_screen_text
            s.capture.vision=object() if s.share_screenshots or s.share_background_screenshots else None
            s.worklog=WorkLog(s.memory.db,lambda:s.character,lock=s.memory.lock)
            startup_privacy(s)
            if awareness: ObservationService(NS(server=s))
            s.sync_privacy()
            return s.consent.snapshot()[0],warning.called

    def test_stored_data_goes_only_when_its_switch_is_known_to_be_off(self):
        vectors=[{**dict.fromkeys(KINDS,base),**flipped} for base in (True,False)
                 for flipped in ({},*({kind:not base} for kind in KINDS),{'window_text':'ask'},{'window_text':'ask','background_screenshots':'ask'})]
        cases=list(itertools.product(FILES,('as saved','another','none'),enumerate(vectors)))
        covered=(f'not exhaustive: {len(FILES)} config.json states x 3 stored states x {len(vectors)} switch sets (all on, all off, '
                 'each switch alone flipped from either, the text switch not answered yet, alone and with the background screenshots); Screen Awareness and the daily brief take each of '
                 'their four combinations over the switch sets, and so do a wider and the narrowest other scope')
        for n,(file,data,(index,vector)) in enumerate(cases):
            awareness,brief=index%2==1,index//2%2==1
            if data=='another': data=('everything on','nothing on')[(index//4+index//8)%2]  # both under switches all on and all off
            files=FILES[file]
            known=not files[2] and not {'absent','corrupt'}&set(files[:2])
            settings={switch_of(kind):vector[kind] for kind in KINDS}
            # The user's own switches, which the stored data was kept under; or a wider scope, or the narrowest.
            kept_under=self.scope(settings) if data in ('as saved','none') else set(KINDS) if data=='everything on' else set()
            label=f'config.json {file}, data {data}, awareness {awareness}, daily brief {brief}, {settings} (case {n} of {len(cases)}; {covered})'
            if data!='none': self.keep(scope_signature(kept_under))
            elif any(self.stored().values()): self.empty()
            before=self.stored()
            shared,logged=self.start(awareness,brief,files,settings)
            self.assertEqual(self.stored(),self.settled(settings,kept_under,before) if known else before,label)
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
                self.assertEqual(self.stored(),self.settled(SHELL_DEFAULTS if files[2] else settings,kept_under,before),
                                 f'read again: {label}')


    def test_a_yes_keeps_what_is_stored_before_the_switches_follow(self):
        asked={switch_of(kind):'ask' if kind in ('window_text','background_screenshots') else True for kind in KINDS}
        for awareness in (True,False):
            with self.subTest(awareness=awareness):
                self.keep(scope_signature(set(KINDS)))
                self.start(awareness,False,FILES['normal'],asked)
                before=self.stored()
                self.write('normal',dict.fromkeys(asked,True))
                self.server.sync_privacy()  # config.json is written before agentd hears of it
                self.assertEqual((self.stored(),self.server.consent.revoked),(before,set()))

    def test_with_screen_reading_alone_what_screen_awareness_kept_may_not_be_used(self):
        s=self.server
        self.start(True,False,FILES['normal'],dict.fromkeys(SHELL_DEFAULTS,True))
        self.assertTrue(s.kept_allowed(['window_text','typed_text']))
        s.share_screen_text=False  # Screen Awareness goes off; reading a window she is asked about stays
        self.assertTrue(s.consent.snapshot()[0]['window_text'])
        self.assertFalse(s.kept_allowed(['window_text']))
        self.assertTrue(s.kept_allowed(['agent_sessions']))

    def test_a_feature_going_off_stops_reading_and_keeps_what_is_stored(self):
        self.keep(scope_signature(set(KINDS)))
        self.start(True,False,FILES['normal'],dict.fromkeys(SHELL_DEFAULTS,True))
        before,consent=self.stored(),self.server.consent
        epoch=consent.snapshot()[1]
        self.server.share_typed_text=False
        self.server.sync_privacy()
        self.assertEqual((self.stored(),consent.permissions['typed_text']),(before,False))
        self.assertGreater(consent.epoch,epoch)  # what was read under it and not stored yet is dropped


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
        give_stores(self, s)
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

    def test_the_quiet_hours_start_during_a_collaboration_and_leave_it_on(self):
        self.server.set_quiet_hours(True,[[22*60,8*60]])
        with patch.object(self.server.live,'active',return_value=True),patch.object(self.server.live,'stop') as stop:
            self.assertEqual(self.shown(self.at(22)),wall(self.at(8,day=21)))
        stop.assert_not_called()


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
