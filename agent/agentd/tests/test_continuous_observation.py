"""What is kept of the screen and of coding sessions, who reads it, and how a revocation takes it away."""
import dataclasses
import json
from pathlib import Path
import sys
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import test_character_agent_semantic as fixture
from api.context import _read_record
from observation.capture import CaptureManager
from observation.attention import AttentionStore
from observation.blacklist import Blacklist, entry_hides
from sessions.coding_log import KEEP_S as CODING_KEEP_S
from observation.frames import IMAGE_KEEP_S
from observation.summary import Summarizer
from observation.timeline import KEEP_S, SEGMENT_S, Timeline
from observation.privacy import ConsentPolicy, switch_of
from daemon.start_observation import startup_privacy
from infra import paths, plugins
from support import budget_store, clock_tick, fetch, open_timeline  # noqa: E402
from sessions.events import normalize_claude, normalize_codex
from infra.canonical_json import digest, dump
from character_agent.services.observation import ObservationService

PNG=b'\x89PNG\r\n\x1a\n'+b'\x00\x00\x00\rIHDR'+(640).to_bytes(4,'big')+(480).to_bytes(4,'big')+b'fake-test-pixels'
SEEN=('window_text','typed_text','agent_sessions')  # the kinds with a text of their own


class ObservationTests(unittest.TestCase):
    setUp=fixture.SemanticTests.setUp
    factory=fixture.SemanticTests.factory

    tearDown=fixture.SemanticTests.tearDown

    def ready(self):
        """Every switch of SEEN on in config.json, which switches() writes."""
        s=self.server;lists=Blacklist(self.root/'blacklist.json')
        if s.attention is None:
            s.attention=AttentionStore(self.root/'attention.sqlite',lists);self.addCleanup(s.attention.close)
            open_timeline(self,self.root/'timeline.sqlite',s.attention.blacklist,s)
        s.capture=CaptureManager(s.feed,s.attention.blacklist,lambda:None,budget_store(self),share_text=True,vision=object())
        s.share_typed_text=s.share_agent_sessions=s.share_screen_text=True
        s.privacy_config=self.root/'privacy.json';self.switches();s.sync_privacy()
        self.o=self.c.observations
        return self.o

    def switches(self,**on):
        self.server.privacy_config.write_text(dump({switch_of(kind):True for kind in (*SEEN,'screenshots')}|{switch_of(k):v for k,v in on.items()}),encoding='utf-8')

    def record(self,text,mode='window_text',at=None,**window):
        """The id of a window's stored text."""
        self.server.keep_scope()
        window={'app':'Xcode','bundle_id':'fixture.editor','pid':1,'window_id':7,'title':None,'url_host':None}|window
        self.assertEqual(self.server.timeline.ingest([_read_record('screen_text',mode,at or time.time(),text,**window)],live=False),1)
        return self.last()

    def typed(self,text,kind='text_input',**fields):
        self.server.timeline.ingest([dict.fromkeys(('pid','window_id','window_title','url_host','doc','keys','tree','target','app','bundle_id'))
            |{'ts':time.time(),'kind':kind,'text':text}|fields],live=False)
        return self.last()

    def last(self): return 'rec-%d'%self.server.timeline.db.execute('SELECT MAX(id) FROM timeline').fetchone()

    def picture(self,**metadata):
        return self.o.ingest_image(7,'request-one',PNG,{'app':'Canvas','bundle_id':'fixture.canvas','title':'Board'}|metadata,consent='screenshots')

    def hook(self,kind='PostToolUse',normalize=normalize_codex,ts=None,**body):
        """The id of the entry a hook leaves, or None."""
        body={'session_id':'s1','cwd':'/repo',**body}
        event=normalize({**body,'hook_event_name':kind})
        before=self.entries()
        self.server.record_agent_event(dataclasses.replace(event,ts=ts or event.ts),body)
        new=[ident for ident in self.entries() if ident not in before]
        return f'hook-{new[0]}' if new else None

    def entries(self): return [row[0] for row in self.server.activity_db.execute('SELECT id FROM coding_entries')]

    def tasked(self):
        """A task a ten-minute summary found."""
        segment = int(time.time() // SEGMENT_S - 1) * SEGMENT_S
        self.server.summaries.add(segment, '渲染编译', 1, 0, set(), lambda: True)
        self.o.update_tasks(segment, self.o.tasks_before(segment),
                            [{'key':'render','title':'修复渲染编译','state':'blocked','progress':'缺少声明','next_step':''}])
        self.assertEqual(len(self.o.tasks()),1)

    def found(self,query='',kind='raw'): return [item['id'] for item in self.o.search(query,kind=kind)['items']]

    def test_search_pages_reach_older_matches_and_keep_other_sources_at_the_same_time(self):
        self.ready()
        now = int(time.time() // SEGMENT_S) * SEGMENT_S
        segments = [now - n * SEGMENT_S for n in range(90)]
        for segment in segments:
            self.server.summaries.add(segment, 'Report', 1, 0, set(), lambda: True)
        self.o.clock = lambda: now
        image = self.picture(title='Report')
        text = self.record('Report', at=now)
        path = f'/observation/sources?query=Report&since={segments[-2]}'
        found, cursor = [], ''
        for _ in segments:
            status, result = fetch(self.server, 'GET', path + ('&limit=18' if cursor else '&limit=1') + cursor)
            self.assertEqual(status, 200)
            found.extend(item['id'] for item in result['items'])
            if not result['next_cursor']:
                break
            cursor = '&cursor=' + result['next_cursor']
        self.assertEqual(found, [f'tl-{now}', text, image, *(f'tl-{s}' for s in segments[1:-1])])

    def test_a_page_in_flight_does_not_return_text_read_before_a_clear_or_character_switch(self):
        observations = self.ready()
        self.server.memory.character_came(self.server.character)
        for i in range(4):
            self.record(f'Line {i}')
        first = observations.search(limit=1, kind='raw', own_page=True)
        read = observations.get
        for change in ('switch', 'clear'):
            with self.subTest(change):
                def during(ident, **options):
                    row = read(ident, **options)
                    if row:
                        if change == 'switch':
                            self.server.set_character('birch')
                        else:
                            self.assertEqual(fetch(self.server, 'DELETE', '/observation?range=15m')[0], 200)
                    return row
                with patch.object(observations, 'get', during):
                    page = observations.search(limit=2, kind='raw', own_page=True, cursor=first['next_cursor'])
                self.server.set_character('aster')
                self.assertEqual((page['items'], page['next_cursor']), ([], None))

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
        way='a picture';self.assertIsNotNone(self.picture())
        way='a coding entry';self.assertIsNotNone(self.hook(tool_name='exec_command',tool_input={'command':'ls'}))
        way='the tasks of a summary';self.tasked()
        self.assertTrue(self.o.reject_task(self.o.tasks()[0]['id']))
        way='the switches owed since the start';consent.startup_owed=True;self.server.sync_privacy()
        self.assertFalse(consent.startup_owed)
        self.assertEqual(wrong,[])

    def test_one_record_of_each_kind_is_found_and_read_as_its_switch_and_the_exclusions_allow(self):
        self.ready();o=self.o
        rows={'window_text':self.record('Compile failed: x',title='build.log'),
              'typed_text':self.typed('Compile failed, why',app='Mail'),'agent_sessions':self.hook(tool_name='exec_command',tool_input={'command':'echo Compile failed'})}
        selected=self.typed('Compile failed here','selection',app='Mail')
        self.assertEqual(sorted(self.found('compile FAILED')),sorted([*rows.values(),selected]))
        self.assertEqual({o.get(i)['origin']:o.get(i)['requires'] for i in (*rows.values(),selected)},{'native_ax':['window_text'],
            'input_event':['typed_text'],'selection':['typed_text'],'hook':['agent_sessions']})
        self.assertEqual(self.found('build.log'),[rows['window_text']])
        self.assertNotIn(rows['agent_sessions'],self.found(kind='all'))
        for kind,ident in rows.items():
            with self.subTest(kind),patch.object(self.server.consent,'snapshot',lambda now=self.server.consent.snapshot():({**now[0],kind:False},now[1])):
                self.assertEqual((o.get(ident),ident in self.found('compile')),(None,False))
        self.assertIsNotNone(o.get(rows['typed_text']))
        self.server.quiet_until=self.server.clock()+60;self.assertEqual((o.get(selected),self.found()),(None,[]));self.server.quiet_until=None
        self.server.memory.set_setting('character_came',dump([[0,'birch'],[time.time()+1,'aster']]))
        self.assertEqual((o.get(selected),self.found('compile')),(None,[rows['agent_sessions']]),'another character was there')
        self.server.memory.set_setting('character_came',None)
        self.server.attention.blacklist.add('app_names','Mail')
        self.assertEqual((o.get(selected),o.get(rows['typed_text'])),(None,None))

    def test_a_long_text_is_read_whole_in_pages_and_a_later_one_as_its_changes(self):
        self.ready();text='first line\n'+('x'*99+'\n')*2000+'the end'
        before=self.record(text);after=self.record(text+' of it')
        self.assertEqual(self.o.read(after,offset=len(text),max_chars=256)['text'],' of it')
        self.assertEqual(self.o.read(after,query='the END of')['offset'],len(text)-len('the end')-500)
        told=self.o.changes(after)
        self.assertEqual((told['previous_id'],told['previous_available'],told['text'].endswith('+the end of it')),(before,True,True))
        self.assertEqual(self.o.changes(before)['previous_id'],None)
        [segment]=self.server.timeline.segments()
        self.assertEqual({len(r['tree']['text']) for r in self.server.timeline.records(segment['segment'])},{32000},'a summary reads the start')

    def test_a_forgotten_app_takes_its_pictures(self):
        self.ready();ident=self.picture(title='Quarterly plan',url_host='docs.secret.example')
        for field,value in (('titles','Yearly'),('titles','Quarterly')):
            self.assertIsNotNone(self.o.get(ident))
            self.server.frames.delete_hidden(lambda window:entry_hides(field,value,window),())
        self.assertIsNone(self.o.get(ident))

    def test_a_start_that_cannot_read_the_switches_reads_nothing_stored_before_it_and_deletes_none(self):
        self.ready();now=time.time();self.o.clock=lambda:now  # all of it in one tick of a coarse clock
        kept=[self.record('Compile failed',at=now),self.picture(),self.hook(tool_name='exec_command',tool_input={'command':'Compile'},ts=now)]
        self.tasked();consent=self.server.consent
        def restart(unread):
            consent.unread_at_start=unread
            self.c.observations=self.o=ObservationService(self.c,lambda:now)
        self.addCleanup(setattr,consent,'unread_at_start',False)
        restart(True)
        self.assertEqual(([self.o.get(i) for i in kept],self.found(),self.o.read(kept[0]),self.o.tasks(),self.c.worklog.coding(0)),
                         ([None]*3,[],{'error':{'code':'source_unavailable'}},[],[]))
        # What this start reads itself is read.
        later=self.record('Linker warning: unused symbol',at=now+1)
        self.assertEqual(self.found('Linker'),[later])
        restart(False)
        self.assertEqual(([self.o.get(i)['id'] for i in kept],len(self.o.tasks())),(kept,1))

    def test_a_background_screenshot_is_kept_only_while_background_screenshots_is_on(self):
        self.ready()
        ingest=lambda:self.o.ingest_image(7,'request-one',PNG,{'app':'Canvas'},consent='background_screenshots')
        self.assertIsNone(ingest(),'attached screenshots alone keep none')
        self.server.share_background_screenshots=True;self.switches(background_screenshots=True);self.server.sync_privacy()
        ident=ingest()
        self.assertIsNotNone(self.o.get(ident))
        self.assertEqual(ingest(),ident,'the same picture again is the same one')
        self.switches();self.server.sync_privacy()
        self.assertIsNone(self.o.get(ident))

    def test_rebuilding_a_segment_does_not_restore_a_rejected_task_from_a_deleted_app(self):
        observations = self.ready()
        summaries = self.server.summaries
        first = int(time.time() // SEGMENT_S - 2) * SEGMENT_S
        later = first + SEGMENT_S
        task = {'key': 'mail', 'title': 'Review offer', 'state': 'working', 'progress': '', 'next_step': ''}
        notes = ('Notes', None, None, None, False)
        summaries.add(first, 'Draft', 1, 0, {notes, ('Mail', None, None, None, False)}, lambda: True)
        observations.update_tasks(first, observations.tasks_before(first), [task])
        self.assertTrue(observations.reject_task(observations.tasks()[0]['id']))
        self.server.attention.blacklist.add('app_names', 'Mail')
        summaries.add(later, 'Notes', 1, 0, {notes}, lambda: True)
        observations.update_tasks(later, observations.tasks_before(later), [{**task, 'key': 'notes', 'title': 'Slides'}])
        hides = lambda window: window['app'] == 'Mail'  # noqa: E731
        self.server.frames.delete_hidden(hides, [f'tl-{s}' for s in summaries.delete_hidden(hides)])
        summaries.add(first, 'Notes', 1, 0, {notes}, lambda: True)
        self.assertEqual(observations.tasks_before(later + SEGMENT_S)['rejected'], [])
        self.assertEqual([t['title'] for t in observations.tasks()], ['Slides'])

    def test_a_backfill_neither_reads_nor_reopens_a_later_result(self):
        observations = self.ready()
        recent = int(time.time() // SEGMENT_S - 2) * SEGMENT_S
        earlier = recent - SEGMENT_S
        self.record('Drafting report', at=earlier + 1)
        self.record('Report delivered', at=recent + 1)
        summarizer = Summarizer(self.server)
        asked = []

        def run(purpose, instructions, evidence, *, item, **options):
            asked.append(evidence)
            state = 'result' if item == recent else 'working'
            task = {'key': 'report', 'title': 'Report', 'state': state, 'progress': '', 'next_step': ''}
            return {'value': {'title': 'Report', 'summary': state, 'threads': [], 'tasks': [task]}}
        with patch.object(self.c.semantic, 'run', run):
            summarizer._run(recent)
            summarizer._run(earlier)
        self.assertIsNotNone(self.server.summaries.get(earlier))
        self.assertEqual(([t['state'] for t in asked[-1].get('tasks', {}).get('current', [])],
                          [t['state'] for t in observations.tasks()]), ([], ['result']))

    def test_a_late_edit_can_complete_the_latest_task(self):
        observations = self.ready()
        segment = int(time.time() // SEGMENT_S - 2) * SEGMENT_S
        summarizer = Summarizer(self.server)
        for i, state in enumerate(('working', 'result')):
            self.record(state, at=segment + i + 1)
            self.reply = {'title': 'Report', 'summary': state, 'threads': [], 'tasks': [
                {'key': 'report', 'title': 'Report', 'state': state, 'progress': '', 'next_step': ''}]}
            summarizer._run(segment)
            self.assertEqual([t['state'] for t in observations.tasks()], [state])

    def test_a_late_summary_cannot_restore_a_deleted_picture_even_without_any_text_records(self):
        observations, server = self.ready(), self.server
        server.share_background_screenshots = True
        self.switches(background_screenshots=True)
        server.sync_privacy()
        segment = int(time.time() // SEGMENT_S - 1) * SEGMENT_S
        observations.clock = lambda: segment + 90
        server.clock = lambda: segment + SEGMENT_S + 70
        self.reply = {'title': 'Board', 'summary': 'Plan', 'threads': [], 'tasks': [
            {'key': 'plan', 'title': 'Board', 'state': 'working', 'progress': '', 'next_step': ''}]}
        run = self.c.semantic.run
        for when, app in (('queued', None), ('answered', 'Canvas'), ('answered', 'Other')):
            with self.subTest(when=when, app=app):
                server.summaries.clear()
                ident = observations.ingest_image(7, 'frame', PNG, {'app': 'Canvas', 'title': 'Board'}, consent='background_screenshots')
                self.assertIsNotNone(ident)
                def delete():
                    response = fetch(server, 'DELETE', '/observation?range=15m') if app is None else fetch(
                        server, 'POST', '/blacklist', {'field': 'app_names', 'value': app, 'delete_existing': True})
                    self.assertEqual(response[0], 200)
                def race(*args, **kwargs):
                    if when == 'queued':
                        delete()
                    result = run(*args, **kwargs)
                    if when == 'answered':
                        delete()
                    return result
                with patch.object(self.c.semantic, 'run', race):
                    Summarizer(server)._run(segment)
                if when == 'queued':
                    self.assertFalse(any('Board' in call['prompt'] for session in self.sessions for call in session.calls))
                server.attention.blacklist.remove('app_names', 'Canvas')
                kept = app == 'Other'
                self.assertEqual((bool(observations.get(ident)), bool(server.summaries.get(segment)), bool(observations.tasks())), (kept,) * 3)

    def test_agent_sessions_alone_keeps_a_line_of_each_step_and_what_the_user_typed_to_the_agent(self):
        self.ready();self.switches(typed_text=False);self.server.sync_privacy()
        steps=[self.hook(tool_name='exec_command',tool_input={'command':'echo Compile failed'},tool_output='private output'),
               self.hook('UserPromptSubmit',prompt='Please fix the compile error')]
        self.assertEqual([(self.o.get(i)['requires'],self.o.get(i)['text']) for i in steps],
                         [(['agent_sessions'],'echo Compile failed'),(['agent_sessions'],'Please fix the compile error')])
        self.assertNotIn(b'private output',Path(self.root/'activity.sqlite-wal').read_bytes())
        self.assertEqual([self.hook('UserPromptSubmit',prompt='<task-notification>'),self.hook('UserPromptSubmit',prompt='an order',agent_id='sub'),
            self.hook('Notification',notification_type='idle_prompt')],[None]*3,'not what the user wrote, or nothing said')

    def test_a_secret_is_masked_before_a_line_is_cut_through_it(self):
        self.ready();key='sk-ant-api03-'+'k'*80
        for before in (0,100,150):
            with self.subTest(before=before):
                self.hook(tool_name='exec_command',tool_input={'command':'x'*before+' export KEY='+key})
                self.assertNotIn('kkk',self.c.worklog.coding(0)[-1]['text'])

    def test_a_password_under_its_name_in_a_failed_tools_answer_is_masked(self):
        self.ready()
        self.hook(tool_name='deploy',tool_input={'env':'x'},tool_response={'is_error':True,'password':'tulip-77-harbor'})
        [entry]=self.c.worklog.coding(0)
        self.assertEqual((entry['tag'],'tulip' in entry['text']),('fail',False))

    def test_the_steps_of_a_session_go_with_a_title_it_got_from_its_log(self):
        self.ready();registry,lists=self.server.registry,self.server.attention.blacklist
        def renamed(ident):
            registry.ingest(normalize_claude({'session_id':ident,'cwd':'/repo','hook_event_name':'SessionStart'}))
            registry.set_title(('claude',ident),'Payroll review',named=True,generation=registry.title_generation)
        def restarted(ident):
            self.server.session_logs=SimpleNamespace(title=lambda source,session:{ident:'Payroll review'}.get(session),hidden=lambda *_:False,previous_titles=lambda *_:())
            self.hook('Stop',normalize_claude,session_id=ident,last_assistant_message='done')
            self.server.session_logs=None
        for name in (renamed,restarted):
            with self.subTest(name.__name__):
                said=self.hook('UserPromptSubmit',normalize_claude,session_id=name.__name__,prompt='raise the pay of three people')
                other=self.hook('UserPromptSubmit',normalize_claude,session_id='other',prompt='fix the build')
                name(name.__name__)
                self.assertIsNotNone(self.o.get(said))
                lists.add('titles','payroll')
                self.assertEqual((self.o.get(said),[e['text'] for e in self.c.worklog.coding(0)]),(None,['fix the build']))
                self.server.coding.delete_hidden(lists.hides)
                self.assertEqual(self.entries(),[int(other[5:])])
                lists.remove('titles','payroll');self.server.coding.clear();clock_tick()

    def test_a_hidden_session_and_one_in_secure_input_leave_nothing(self):
        self.ready();step=dict(tool_name='Bash',tool_input={'command':'pytest'},normalize=normalize_claude)
        self.server.attention.blacklist.add('titles','工资')
        self.assertIsNone(self.hook(session_title='工资表',**step))
        self.assertIsNone(self.hook(cwd='/repo/工资',**step),'a rule also names a folder')
        self.server.registry.ingest(normalize_claude({'session_id':'named','cwd':'/repo','hook_event_name':'SessionStart'}))
        self.server.registry.set_title(('claude','named'),'工资核对',named=True,generation=self.server.registry.title_generation)
        self.assertIsNone(self.hook(session_id='named',**step),'its title came earlier than this step')
        self.server.attention._secure=True;self.assertIsNone(self.hook(**step));self.server.attention._secure=False
        self.server.set_quiet_until(self.server.clock()+60);self.assertIsNone(self.hook(**step));self.server.set_quiet_until(None)
        kept=[self.hook(session_title='发票',**step),self.hook(cwd='/repo/发票',**step)];self.assertNotIn(None,map(self.o.get,kept))
        self.server.attention.blacklist.add('titles','发票')
        self.assertEqual((list(map(self.o.get,kept)),self.c.worklog.coding(0),self.found()),([None,None],[],[]))
        self.server.coding.delete_hidden(self.server.attention.blacklist.hides)
        self.assertEqual(self.entries(),[])

    def test_agent_sessions_off_keeps_nothing_even_with_typed_text(self):
        self.ready();self.switches(agent_sessions=False);self.server.sync_privacy()
        self.assertEqual([self.hook(tool_input={'command':'echo private'},tool_output='private output'),
            self.hook('Stop',result='private result',last_assistant_message='private answer'),self.hook('UserPromptSubmit',prompt='private prompt')],[None]*3)

    def filled(self):
        """A marked record of each of SEEN, a picture and a task; ident by kind."""
        clock_tick()  # what is no newer than the last clear is dropped
        self.ready()
        rows={'window_text':self.record('OLD window_text'),
              'typed_text':self.typed('OLD typed_text',app='Code'),
              'agent_sessions':self.hook(tool_name='exec_command',tool_input={'command':'OLD agent_sessions'})}
        self.image=self.picture();self.tasked()
        return rows

    def shown(self,rows):
        """The kinds of rows any reader still gives."""
        o,found=self.o,self.found('OLD')
        return {kind for kind,ident in rows.items() if o.get(ident) or 'text' in o.read(ident) or ident in found
                or kind=='agent_sessions' and self.c.worklog.coding(0)}

    def on_disk(self):
        data=b''.join(path.read_bytes() for path in self.root.glob('*.sqlite*'))
        return {kind for kind in SEEN if f'OLD {kind}'.encode() in data}

    def test_a_kind_turned_off_and_on_again_leaves_nothing_from_before_in_a_reader_or_on_disk(self):
        for kind in SEEN:
            with self.subTest(kind):
                rows=self.filled()
                self.assertEqual((self.shown(rows),self.on_disk()),(set(SEEN),set(SEEN)))
                self.switches(**{kind:False});self.server.consent.snapshot()  # any reader's look, before the next sync
                self.switches()
                self.assertEqual((self.shown(rows),self.o.tasks()),(set(),[]))
                self.server.sync_privacy()
                steps=set() if kind=='agent_sessions' else {'agent_sessions'}
                self.assertEqual((self.shown(rows),self.on_disk()),(steps,steps))
                self.assertEqual((self.o.get(self.image),self.o.tasks()),(None,[]))
                clock_tick()
                new=self.record('new line');self.assertEqual(self.found('new line'),[new])
                self.server.timeline.clear();self.server.coding.clear()

    def test_a_switch_turned_off_just_before_the_process_ends_still_deletes_after_it_is_on_again(self):
        rows=self.filled();consent=self.server.consent;consent.mark=self.root/'revoked.json'
        self.switches(window_text=False);consent.snapshot()  # a reader's look, and the process ends before the next sync
        self.assertEqual(json.loads(consent.mark.read_text(encoding='utf-8')),['window_text'])
        consent.mark.write_text('["page_text"]',encoding='utf-8')  # an earlier version's name for what it read of web pages
        self.switches()
        self.server.consent=ConsentPolicy(consent.path,consent.capabilities);self.server.consent.mark=consent.mark
        startup_privacy(self.server)
        self.c.observations=self.o=ObservationService(self.c)
        self.assertEqual(self.shown(rows),set())
        self.server.sync_privacy()
        self.assertFalse(consent.mark.exists())
        self.assertEqual((self.shown(rows),self.on_disk(),self.o.get(self.image)),({'agent_sessions'},{'agent_sessions'},None))

    def test_a_start_under_a_narrower_scope_deletes_what_the_wider_one_kept_with_awareness_on_or_off(self):
        for awareness in (True,False):
            with self.subTest(awareness=awareness):
                rows=self.filled();self.switches(window_text=False)
                self.server.consent.snapshot();self.server.consent.revoked.clear()  # a new process
                if awareness: self.c.observations=self.o=ObservationService(self.c)
                else:
                    timeline=self.server.idle_timeline=self.server.timeline;self.server.timeline=None  # what it stored stays
                    with patch.dict(plugins.resolved,{'screen_awareness':False}): self.server.forget_rescoped_observations()
                    self.server.timeline,self.server.idle_timeline=timeline,None
                self.assertEqual((self.shown(rows),self.on_disk()),({'agent_sessions'},{'agent_sessions'}))
                self.server.coding.clear()

    def test_a_scope_an_earlier_version_saved_is_read_once_and_rewritten(self):
        self.ready();setting=self.server.memory.setting
        granted=sorted(kind for kind,on in self.server.consent.snapshot()[0].items() if on)
        as_digest=lambda kinds:digest([sorted(kinds),'focused'])  # noqa: E731
        as_json=lambda kinds:dump({'level':'window','granted':sorted(kinds)})  # noqa: E731
        for signed,extra,stays in ((as_digest,[],True),(as_digest,['page_text'],True),(as_json,['page_text'],True),
                                   (as_digest,['background_screenshots'],False),(as_json,['background_screenshots'],False)):
            with self.subTest(signed=signed([]),extra=extra):
                ident=self.picture();self.server.memory.set_setting('observation_permission_signature',signed([*granted,*extra]))
                self.c.observations=self.o=ObservationService(self.c)
                self.assertEqual(self.o.get(ident) is not None,stays)
                if stays: self.assertEqual(json.loads(setting('observation_permission_signature')),{'granted':granted})

    def test_a_picture_is_kept_two_hours_what_she_read_a_day_and_the_steps_of_a_session_until_their_record_is_made(self):
        self.ready();now=time.time();o,coding=self.o,self.server.coding
        image,text=self.picture(),self.record('Compile failed');hook=self.hook(tool_name='exec_command',tool_input={'command':'pytest'},ts=now)
        def at(offset):
            o.clock=lambda:now+offset
            self.server.expire_stored(now+offset)
        at(IMAGE_KEEP_S-1);self.assertIn('content',o.image(image))
        at(IMAGE_KEEP_S+9);self.assertEqual((o.image(image)['error']['code'],o.get(image)['metadata']['title']),('image_unavailable','Board'))
        self.assertEqual(self.picture(),image,'an unchanged picture comes back');self.assertIn('content',o.image(image))
        at(KEEP_S-9);self.assertEqual([o.get(i)['text'] for i in (text,hook)],['Compile failed','pytest'])
        at(KEEP_S+9);self.assertEqual([o.get(i) for i in (text,hook)],[None,None])
        self.assertEqual([(e['tool'],e['tag'],e['text']) for e in self.c.worklog.coding(0)],[('exec_command',None,'')])
        at(CODING_KEEP_S+9);self.assertEqual(self.entries(),[])

    def test_what_is_kept_goes_at_its_time_limit_with_screen_awareness_off_too(self):
        self.ready();s=self.server;now=time.time();self.picture();self.record('Compile failed');self.typed('my diary')
        path=paths.timeline_db(s.state_dir)
        kept=lambda:s.activity_db.execute('SELECT image IS NOT NULL FROM observation_frames').fetchall()
        on_disk=lambda:[word for word in ('Compile failed','my diary') for file in path.parent.glob(path.name+'*') if word.encode() in file.read_bytes()]
        s.timeline.close();s.timeline=None
        # Opening a store takes nothing, however old: only the tick keeps the time limits.
        s.idle_timeline=Timeline(path,s.capture.blacklist,s.summaries,clock=lambda:now+2*KEEP_S);self.addCleanup(s.idle_timeline.close)
        for offset,pictures,texts in ((0,[(1,)],['Compile failed','my diary']),(IMAGE_KEEP_S+9,[(0,)],['Compile failed','my diary']),(KEEP_S+9,[],[])):
            with self.subTest(offset=offset):
                s.expire_stored(now+offset)
                self.assertEqual((kept(),on_disk()),(pictures,texts))
        kept_files=[paths.before_update(s.state_dir),*(s.state_dir/f'agentd.sqlite{end}.unreadable' for end in ('','-wal'))]
        for file in kept_files:file.touch()
        for days,stays in ((13,True),(15,False)):
            s.expire_stored(now+days*86400);self.assertEqual([file.exists() for file in kept_files],[stays]*3)

    def test_reports_still_expire_when_daily_brief_is_off_and_the_surviving_week_keeps_its_sources(self):
        work, now = self.server.worklog, time.time()
        self.c.worklog.close()
        self.c.worklog = None
        self.enterContext(patch.dict(plugins.resolved, daily_brief=False))
        self.c.follow_choices({'history_retention': '7d'})
        row = {'headline': 'Report', 'body': {}, 'inject': '', 'partial': False, 'requires': []}
        work.clock = lambda: now
        day = work.put_day('day', '2026-11-04', {**row, 'sources': ['task-role-build']})
        work.clock = lambda: now + 60
        week = work.put_day('week', '2026-11-02', {**row, 'sources': [day]})
        self.server.expire_stored(now + 7 * 86400 + 60)
        self.assertEqual([r['id'] for r in work.reports()], [week])
        work.forget_days('task-role-build'.__eq__)
        self.assertEqual(work.reports(), [])

    def test_quiet_ending_between_check_and_commit_does_not_deadlock_memory_lock(self):
        self.ready()
        lock=threading.Lock();self.server.memory.lock=self.o.lock=lock
        def quiet_ends():
            self.server.quiet_until=self.server.clock()-1;return True
        done=[]
        worker=threading.Thread(target=lambda:done.append(self.o.ingest_image(7,'one',PNG,{'app':'Xcode'},quiet_ends,consent='screenshots')),daemon=True)
        worker.start();worker.join(2)
        # Unstick a self-deadlocked worker so tearDown can close the store.
        if worker.is_alive(): lock.release();worker.join(2)
        self.assertEqual(len(done),1,'ingest hung on memory.lock')
        self.assertIsNotNone(done[0])
        self.assertFalse(self.server.observation_paused())
