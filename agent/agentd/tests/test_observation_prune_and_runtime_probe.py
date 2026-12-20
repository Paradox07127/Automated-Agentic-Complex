"""Observation prune keeps the retention tiers in bounded batches."""
import json
from pathlib import Path
import sqlite3
import sys
import threading
import unittest
from unittest.mock import patch
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from infra.store import CONTINUOUS_OBSERVATION_SCHEMA, OBSERVATION_BRIEF_SCHEMA, open_store
from character_agent.services import observation as frames
from character_agent.services.observation import (EVENT_KEEP, FRAME_KEEP_S, IMAGE_KEEP_S, KEPT_METADATA, TEXT_KEEP_S,
                                                   ObservationService, digest, dump)
from character_agent.services.observation_briefs import ObservationBriefs, RETENTION

TABLES = ('observation_frames', 'observation_content', 'observation_processed',
          'observation_input_identity', 'observation_aliases', 'observation_analyses',
          'observation_work_events', 'observation_briefs')
NOW = 2000000000


def reference_prune(db):
    """The retention tiers as plain unbatched statements over the whole tables."""
    db.execute('DELETE FROM observation_frames WHERE at<?', (NOW-FRAME_KEEP_S,))
    db.execute('DELETE FROM observation_processed WHERE id NOT IN (SELECT id FROM observation_frames)')
    db.execute('DELETE FROM observation_input_identity WHERE observation_id NOT IN (SELECT id FROM observation_frames)')
    db.execute('DELETE FROM observation_aliases WHERE id NOT IN (SELECT id FROM observation_frames) OR canonical_id NOT IN (SELECT id FROM observation_frames)')
    db.execute('DELETE FROM observation_content WHERE hash NOT IN (SELECT content_hash FROM observation_frames)')
    for column, empty, keep in (('image', 'NULL', IMAGE_KEEP_S), ('text', "''", TEXT_KEEP_S)):
        db.execute(f'UPDATE observation_content SET {column}={empty} WHERE created_at<?1 AND NOT EXISTS '
                   '(SELECT 1 FROM observation_frames f WHERE f.content_hash=observation_content.hash AND f.at>=?1)', (NOW-keep,))
    for rowid, raw in db.execute('SELECT rowid,metadata FROM observation_frames WHERE at<?', (NOW-TEXT_KEEP_S,)).fetchall():
        meta = json.loads(raw)
        kept = {k: meta[k] for k in KEPT_METADATA if k in meta}
        if isinstance(meta.get('nodes'), list):
            kept.update(nodes_sha256=digest(meta['nodes']), nodes_count=len(meta['nodes']))
        db.execute('UPDATE observation_frames SET metadata=? WHERE rowid=?', (dump(kept), rowid))
    for table in ('observation_analyses', 'observation_work_events'):
        db.execute('DELETE FROM '+table+' WHERE at<?', (NOW-EVENT_KEEP,))
    db.execute('DELETE FROM observation_briefs WHERE updated_at<?', (NOW-RETENTION,))
    db.commit()


# Frame i is captured this long ago: past every tier, past the text, past the screenshot, or just now.
AGES = (FRAME_KEEP_S+1, TEXT_KEEP_S+1, IMAGE_KEEP_S+1, 0)


def seed(db, count):
    for statement in CONTINUOUS_OBSERVATION_SCHEMA:
        if not statement.startswith('CREATE TRIGGER'): db.execute(statement)
    db.execute(OBSERVATION_BRIEF_SCHEMA[0])
    db.executemany('INSERT INTO observation_content VALUES(?,?,?,?)',
                   [(str(i), 'body '+str(i), b'pixels', NOW-AGES[i%4]) for i in range(2, count)])
    # Frames 0, 1 and 31 share old content '31': it keeps its screenshot and text while fresh frames hold it.
    db.execute("UPDATE observation_content SET created_at=? WHERE hash='31'", (NOW-FRAME_KEEP_S-10,))
    db.executemany('INSERT INTO observation_frames VALUES(?,?,?,?,?,?,?,?,?,?,?)',
                   [(str(i), ('aster','birch')[i%2], NOW-(AGES[i%4] if i>=2 else (FRAME_KEEP_S+1, 0)[i]),
                     'native_ax', 'editor', str(i), 0, '[]',
                     json.dumps({'blob':'private', 'app':'Xcode', 'kind':'live_hook', 'title':'private',
                                 **({'nodes':[{'value':str(i)}]} if i%3 == 0 else {})}),
                     '31' if i<2 else str(i), None) for i in range(count)])
    db.executemany('INSERT INTO observation_processed VALUES(?,?,?)', [(str(i),'a',NOW) for i in range(count)])
    db.executemany('INSERT INTO observation_input_identity VALUES(?,?)', [(str(i),str(i)) for i in range(count)])
    db.executemany('INSERT INTO observation_aliases VALUES(?,?)', [('31','0'), ('1','32'), ('33','34')])
    for i, at in enumerate((NOW-EVENT_KEEP-1, NOW-EVENT_KEEP, NOW)):
        db.execute('INSERT INTO observation_analyses VALUES(?,?,?,?,?,?)',(str(i),'aster',at,'r','{}','[]'))
        db.execute('INSERT INTO observation_work_events VALUES(?,?,?,?,?,?,?)',(str(i),'aster',at,'title','{}','[]','a'))
        db.execute('INSERT INTO observation_briefs VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
                   (str(i),'aster','daily','2026-01-01','UTC',0,1,at,'completed',1,'{}','[]',0))
    db.commit()


def services(db):
    observation = object.__new__(ObservationService)
    observation.db, observation.lock, observation.clock = db, threading.RLock(), lambda: NOW
    observation.stripped = (0, 0)
    briefs = object.__new__(ObservationBriefs)
    briefs.db, briefs.lock, briefs.clock = db, observation.lock, observation.clock
    briefs.controller = SimpleNamespace(retention=lambda: None)
    return observation, briefs


class PruneTests(unittest.TestCase):
    @patch.object(frames, 'PRUNE_BATCH', 5)
    def test_prune_keeps_each_retention_tier_across_batches(self):
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)/'domain.sqlite'
            legacy = sqlite3.connect(path)
            seed(legacy, 40)
            expected = sqlite3.connect(':memory:'); legacy.backup(expected); legacy.close()
            reference_prune(expected)
            db = open_store(path)
            try:
                observation, briefs = services(db)
                observation.prune()
                briefs.prune()
                for table in TABLES:
                    self.assertEqual(db.execute('SELECT * FROM '+table+' ORDER BY 1').fetchall(),
                                     expected.execute('SELECT * FROM '+table+' ORDER BY 1').fetchall(), table)
                self.assertEqual(db.execute("SELECT text,image FROM observation_content WHERE hash='31'").fetchone(), ('body 31', b'pixels'))
                self.assertEqual(json.loads(db.execute("SELECT metadata FROM observation_frames WHERE id='9'").fetchone()[0]),
                                 {'app':'Xcode', 'kind':'live_hook', 'title':'private', 'nodes_sha256':digest([{'value':'9'}]), 'nodes_count':1})
            finally:
                db.close(); expected.close()


class ReclaimTest(unittest.TestCase):
    def test_text_blanked_in_place_makes_the_store_vacuum_while_the_user_is_away(self):
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            db = open_store(Path(tmp)/'store.sqlite')
            seed(db, 0)
            db.executemany('INSERT INTO observation_content VALUES(?,?,?,?)',
                           [(str(i), 'x'*3000, None, NOW) for i in range(400)])
            db.commit()
            db.execute("UPDATE observation_content SET text=''")  # as prune does past TEXT_KEEP_S
            db.commit()
            # What reclaim measures where SQLite lacks dbstat: the blanked text is unused space.
            self.assertGreater(frames.unused_without_dbstat(db), 400*3000*.9)
            observation, _ = services(db)
            observation.server = SimpleNamespace(activity=lambda: {'activity': 'away'})
            observation.reclaim_checked = float('-inf')
            frames.RECLAIMED.clear()
            with patch.object(frames, 'RECLAIM_BYTES', 0), patch.object(frames, 'compact') as compact:
                observation.reclaim()
            frames.RECLAIMED.clear()
            compact.assert_called_once()
            db.close()


if __name__ == '__main__': unittest.main()
