"""The observation queue reads and the activity's understanding read."""
import contextlib
import json
import math
from pathlib import Path
import sqlite3
import sys
import time
import unittest
from unittest.mock import patch

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import test_continuous_observation as base
from infra.canonical_json import dump
from observation.attention import AttentionStore
from observation.blacklist import Blacklist
from support import deny_blacklist
from character_agent.services.observation import CHANGED_PENDING, FRAME_KEEP_S, FRESH, MIN_GAP, TEXT_KEEP_S

# The plain queries the queue answered before it was memoized; every read must still equal them.
PENDING = "FROM observation_frames f LEFT JOIN observation_processed p ON p.id=f.id WHERE p.id IS NULL AND NOT EXISTS (SELECT 1 FROM observation_aliases a WHERE a.id=f.id) AND COALESCE(json_extract(f.metadata,'$.transport_page'),0)=0"


def reference(o):
    db,cid,cutoff,fresh=o.db,o.character,o.clock()-TEXT_KEEP_S,o.clock()-FRESH
    newest=db.execute("SELECT max(f.at) "+PENDING+" AND f.character_id=? AND f.origin!='input_event' AND f.at>=?",(cid,fresh)).fetchone()[0]
    interval=600 if newest is None or not db.execute(CHANGED_PENDING,(cid,)).fetchone() else max(MIN_GAP,newest+15-o.last_attempt)
    latest,seen=[],set()
    for ident,key,page in db.execute("SELECT id,source_key,json_extract(metadata,'$.transport_page') FROM observation_frames WHERE character_id=? AND at>=? ORDER BY rowid DESC LIMIT 256",(cid,cutoff)):
        if not page and key not in seen and len(latest)<4: latest.append(ident);seen.add(key)
    by_origin=db.execute('SELECT f.origin,count(*),min(f.at) '+PENDING+' AND f.character_id=? AND f.at>=? GROUP BY f.origin',(cid,fresh)).fetchall()
    return {'pending_characters':[tuple(r) for r in db.execute('SELECT f.character_id,count(*),min(f.at) '+PENDING+' AND f.at>=? GROUP BY f.character_id ORDER BY min(f.at)',(fresh,))],
        'interval':interval,
        'pending':[r[0] for r in db.execute('SELECT f.id '+PENDING+' AND f.character_id=? AND f.at>=? ORDER BY f.at DESC,f.rowid DESC LIMIT 10',(cid,fresh))],
        'backlog':db.execute('SELECT count(*) '+PENDING+' AND f.character_id=? AND f.at>=?',(cid,fresh)).fetchone()[0],
        'by_origin':{origin:n for origin,n,_ in by_origin},
        'oldest':max(0,o.clock()-min((at for _,_,at in by_origin),default=o.clock())),
        'aliases':db.execute('SELECT count(*) FROM observation_aliases a JOIN observation_frames f ON f.id=a.id WHERE f.character_id=?',(cid,)).fetchone()[0],
        'latest':latest}


def actual(o):
    metrics=o.queue_metrics()
    return {'pending_characters':[tuple(r) for r in o.pending_characters()],'interval':o.interval(),
        'pending':[r['id'] for r in o.pending()],'backlog':o.backlog_count(),'by_origin':metrics['by_origin'],
        'oldest':metrics['oldest_pending_age_seconds'],'aliases':metrics['exact_replay_aliases'],
        'latest':[r['id'] for r in o.latest(4)]}


class ObservationQueueTests(unittest.TestCase):
    setUp=base.ObservationTests.setUp
    tearDown=base.ObservationTests.tearDown
    factory=base.ObservationTests.factory
    ready=base.ObservationTests.ready
    source=base.ObservationTests.source
    finding=base.ObservationTests.finding

    def same(self):
        now=time.time();self.o.clock=lambda:now  # one instant for both sides
        try: self.assertEqual(actual(self.o),reference(self.o))
        finally: self.o.clock=time.time

    def frames(self):
        self.ready()
        ids=[self.source('Compile failed: missing RenderTarget declaration '+str(n),key='editor-'+str(n%3)) for n in range(6)]
        self.o.ingest_inputs([{'id':n,'ts':time.time(),'kind':'value','app':'Editor','value':'typed '+str(n)} for n in range(3)])
        self.same()
        return ids

    def test_commit_from_another_connection_refreshes_the_queue(self):
        ids=self.frames()
        with contextlib.closing(sqlite3.connect(str(self.root/'domain.sqlite'))) as other:
            other.execute("INSERT INTO observation_processed VALUES(?,'analysis-other',?)",(ids[0],time.time()));other.commit()
            self.same()

    def test_service_writes_and_a_run_keep_the_queue_exact(self):
        ids=self.frames()
        self.reply=self.finding(ids[-1]);self.assertEqual(self.o.run_once()['state'],'completed');self.same()
        self.source('Build succeeded; tests not run',key='editor-0');self.same()
        self.source('Build succeeded; tests not run',key='editor-0');self.same()  # unchanged: only its at moves

    def test_frames_age_out_of_the_window_without_a_write(self):
        self.frames()
        later=time.time()+FRESH-30
        for offset in (0,60):
            self.o.clock=lambda:later+offset
            self.assertEqual(actual(self.o),reference(self.o))
        self.assertEqual(self.o.backlog_count(),0)

    def test_the_queue_read_does_not_walk_the_interpreted_history(self):
        self.frames()
        def steps():
            count=[0]
            def tick(): count[0]+=1;return 0
            self.o.memo.clear();self.db.set_progress_handler(tick,10)
            try: self.o._pending_rows()
            finally: self.db.set_progress_handler(None,0)
            return count[0]
        fresh=steps();old=time.time()-TEXT_KEEP_S-60
        rows=[('old-%d'%n,self.o.character,old-n*30,'native_ax','old','r',0,'[]','{}','old',None) for n in range(5000)]
        self.db.executemany('INSERT INTO observation_frames VALUES(?,?,?,?,?,?,?,?,?,?,?)',rows)
        self.db.executemany("INSERT INTO observation_processed VALUES(?,'expired:fresh',?)",[(r[0],old) for r in rows])
        self.db.commit()
        loaded=steps()
        self.assertLess(loaded,2*fresh,(fresh,loaded))
        self.same()  # control: the pending frames are all still read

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

    def test_an_analysis_cannot_cite_a_work_event_as_evidence(self):
        work=self.work_event()
        value=self.finding(work,quote='检查编译结果')
        self.assertEqual(self.o.validate(value),[])
        self.assertEqual([value[s] for s in ('observed_facts','work_events','task_updates')],[[],[],[]])

    def test_a_work_event_chain_is_checked_once_per_link(self):
        previous=[self.work_event()]
        for level in range(12):
            current=['work-chain-%d-%s'%(level,side) for side in 'ab']
            for ident in current: self.store_event(ident,previous,'analysis-chain-%d'%level)
            previous=current
        with patch.object(self.o,'get',wraps=self.o.get) as get:
            self.assertIsNotNone(self.o.get(previous[0]))
        self.assertLess(get.call_count,4*12)

    def test_delete_existing_removes_what_cites_a_hidden_frame_through_work_events(self):
        work=self.work_event()
        self.store_event('work-second',[work],'analysis-second')
        self.store_event('work-third',['work-second'],'analysis-third')
        self.o.forget_hidden(lambda window:window.get('app')=='Xcode',True)
        for table in ('observation_analyses','observation_work_events'):
            self.assertEqual(self.db.execute('SELECT id FROM '+table).fetchall(),[],table)

    def test_a_search_reads_the_sources_its_work_events_share_once(self):
        self.ready();frames=[self.source('Compile failed: missing RenderTarget declaration '+str(n),key='editor-'+str(n)) for n in range(6)]
        events=['work-shared-%02d'%n for n in range(12)]
        for ident in events: self.store_event(ident,frames,'analysis-'+ident)
        with patch.object(self.o,'get',wraps=self.o.get) as get:
            found=self.o.search(kind='work_events',limit=30)['items']
        self.assertEqual(sorted(item['id'] for item in found),events)
        self.assertEqual(get.call_count,len(events)+len(frames))

    def understood(self, attention=False):
        """Six frames and their analysis, whose understanding has been read once."""
        if attention:
            store=self.server.attention=AttentionStore(self.root/'attention.sqlite',Blacklist(deny_blacklist(self.root/'blacklist.json')))
            self.addCleanup(store.db.close);self.addCleanup(setattr,self.server,'attention',None)
        ids=self.frames()
        self.reply=self.finding(ids[-1]);self.assertEqual(self.o.run_once()['state'],'completed')
        self.assertEqual(self.tasks(),['render-fix'])
        return ids

    def tasks(self):
        current=self.o.understanding()
        if not current['tasks']: self.assertNotIn('Compile failed',dump(current))
        return [t['task_key'] for t in current['tasks']]

    def test_the_understanding_read_reads_its_sources_again_only_after_a_write(self):
        self.understood()
        deps=len(json.loads(self.db.execute('SELECT dependencies FROM observation_analyses').fetchone()[0]))
        with patch.object(self.o,'get',wraps=self.o.get) as get:
            self.assertEqual([self.tasks() for _ in range(10)],[['render-fix']]*10)
        self.assertEqual(get.call_count,0)
        self.source('Build succeeded; tests not run',key='terminal',app='Terminal')
        with patch.object(self.o,'get',wraps=self.o.get) as get:
            self.assertEqual(self.tasks(),['render-fix'])
        self.assertEqual(get.call_count,deps)

    def test_the_understanding_read_drops_an_analysis_whose_frame_ages_out_without_a_write(self):
        self.understood()
        oldest=self.db.execute('SELECT min(at) FROM observation_frames').fetchone()[0]
        self.o.clock=lambda:oldest+FRAME_KEEP_S+1
        self.assertEqual(self.tasks(),[])

    def test_the_understanding_read_follows_a_consent_revocation_that_leaves_the_switches_on(self):
        self.understood()
        self.server.consent.revoke({'window_text'})
        self.assertEqual(self.tasks(),[])

    def test_the_understanding_read_follows_a_consent_switch_turned_off(self):
        self.understood()
        self.server.capture.share_text=False
        self.assertEqual(self.tasks(),[])

    def test_the_understanding_read_follows_a_blacklist_entry_added_without_a_store_write(self):
        self.understood(attention=True)
        self.server.attention.blacklist.add('app_names','Xcode')
        self.assertEqual(self.tasks(),[])
        self.server.attention.blacklist.remove('app_names','Xcode')
        self.assertEqual(self.tasks(),['render-fix'])

    def test_the_understanding_read_follows_a_pause_and_its_end(self):
        self.understood()
        self.server.paused_until=self.server.clock()+60
        self.assertFalse(self.o.understanding()['available'])
        self.server.paused_until=None
        self.assertEqual(self.tasks(),['render-fix'])
        self.source('Build succeeded; tests not run',key='terminal',app='Terminal')
        get=self.o.get
        def paused_meanwhile(*args,**kwargs):
            self.server.paused_until=self.server.clock()+60;return get(*args,**kwargs)
        with patch.object(self.o,'get',paused_meanwhile): self.o.understanding()
        self.server.paused_until=None
        self.assertEqual(self.tasks(),['render-fix'])

    def test_the_understanding_read_follows_a_character_switch(self):
        self.understood()
        self.server.character='birch'
        self.assertEqual(self.tasks(),[]);self.assertEqual(self.o.understanding()['character_id'],'birch')

    def test_task_understanding_reads_no_current_source_or_queue(self):
        self.understood()
        with patch.object(self.o,'latest',side_effect=AssertionError),patch.object(self.o,'backlog_count',side_effect=AssertionError):
            current=self.o.task_understanding_context()
        self.assertTrue(current['available'])
        self.assertEqual([(h['task'],h['goal'],h['status']) for h in current['hypotheses']],[('修复渲染编译','恢复构建','blocked')])
        self.assertEqual(current['uncertainties'],['尚无测试证据'])

    def test_an_understanding_that_cites_a_timeline_summary_goes_when_the_summary_does(self):
        # The summary lives in another store: its deletion moves nothing the held validity is keyed on.
        self.understood();segment=int(time.time())-60;summaries={segment:{'text':'Coding in Xcode for an hour'}}
        class Timeline:
            def summary(self,at):return summaries.get(at)
        self.server.timeline=Timeline();self.addCleanup(setattr,self.server,'timeline',None)
        row=self.db.execute('SELECT * FROM observation_analyses ORDER BY rowid DESC LIMIT 1').fetchone()
        cited=json.loads(row[5])+[self.o.dependency(self.o.get('tl-%d'%segment))]
        self.db.execute('INSERT INTO observation_analyses VALUES(?,?,?,?,?,?)',('analysis-tl',row[1],row[2]+1,row[3],row[4],dump(cited)));self.db.commit()
        first,again=self.tasks(),self.tasks()
        self.assertTrue(first);self.assertEqual(again,first)
        summaries.clear()
        self.assertEqual(self.tasks(),[])

    def test_window_text_pages_join_only_pages_of_the_same_window_and_snapshot(self):
        # Both helpers number snapshots from s-1 in each process, so an id comes back after a restart.
        self.ready();body={'app':'Xcode','bundle_id':'fixture.editor','source':'ax','snapshot_pages':2,
            'coverage':{'status':'complete','scope':'window'}}
        pages=lambda:self.db.execute("SELECT count(*) FROM observation_frames WHERE source_key LIKE 'page:%'").fetchone()[0]
        self.o.ingest_text({**body,'window_id':7,'pid':1,'snapshot_id':'s-7','snapshot_page':1,'text':'OLD WINDOW TAIL'})
        self.o.ingest_text({**body,'window_id':9,'pid':2,'snapshot_id':'s_7','snapshot_page':1,'text':'OTHER SNAPSHOT TAIL'})
        self.o.ingest_text({**body,'window_id':9,'pid':2,'snapshot_id':'s-7','snapshot_page':0,'text':'new head '})
        self.assertEqual(self.o.latest(),[])
        ident=self.o.ingest_text({**body,'window_id':9,'pid':2,'snapshot_id':'s-7','snapshot_page':1,'text':'new tail'})
        self.assertEqual(self.o.get(ident)['text'],'new head new tail')
        self.assertEqual(pages(),2)  # the joined snapshot's pages go; the two unfinished ones stay

    def test_a_replayed_input_stays_one_frame_after_input_near_is_filled_in(self):
        self.ready();event={'id':41,'ts':time.time(),'kind':'value','app':'Editor','role':'AXTextArea','value':'typed once'}
        self.o.ingest_inputs([{**event,'input_near':None}])
        self.o.ingest_inputs([{**event,'input_near':1}])
        self.o.input_replays.clear()  # a restarted agentd has only the stored identity
        self.o.ingest_inputs([{**event,'input_near':0}])
        self.assertEqual(self.db.execute("SELECT count(*) FROM observation_frames WHERE origin='input_event'").fetchone()[0],1)


if __name__=='__main__':
    unittest.main()
