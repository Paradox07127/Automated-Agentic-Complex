"""Goals of an earlier version go on as agreements in her memory: the user stated them, and nothing else keeps them."""
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from daemon.start_storage import remember_goals_and_candidates
from infra.store import open_store
from personal.memory import Memory
from support import budget_store


class GoalsToMemoryTests(unittest.TestCase):
    def test_a_private_fact_does_not_replace_a_shared_goal(self):
        memory = Memory(budget_store(self))
        memory.add('daily run', 'inferred_hypothesis', owner='aster')
        with memory.db:
            memory.db.execute("INSERT INTO personal_goals VALUES('a','run','daily run','active',1,1,1)")
        remember_goals_and_candidates(memory)
        self.assertEqual([(f['text'], f['kind'], f['source']) for f in memory.visible('birch')],
                         [('daily run', 'agreement', 'asserted_by_user')])

    def test_goals_still_open_become_agreements_once_and_one_forgotten_stays_forgotten(self):
        tmp = tempfile.TemporaryDirectory(); self.addCleanup(tmp.cleanup)
        db = open_store(Path(tmp.name) / 'agentd.sqlite'); self.addCleanup(db.close)
        memory = Memory(db)
        memory.add('每天喝水', 'asserted_by_user', kind='agreement')
        memory.delete(memory.add('戒糖', 'asserted_by_user', kind='agreement'))
        with db:
            db.executemany("INSERT INTO personal_goals VALUES(?,?,?,?,1,1,1)", [
                ('a', '跑步', '每周跑三次', 'active'), ('b', '日语', '学日语', 'paused'), ('c', '喝水', '每天喝水', 'active'),
                ('d', '糖', '戒糖', 'active'), ('e', '旧事', '搬家', 'completed')])
        remember_goals_and_candidates(memory)
        texts = lambda: sorted(f['text'] for f in memory.visible('aster') if f['kind'] == 'agreement')
        self.assertEqual(texts(), sorted(['每周跑三次', '学日语', '每天喝水']))
        memory.delete(next(f['fact_id'] for f in memory.visible('aster') if f['text'] == '学日语'))
        memory = Memory(db)
        queries = []
        db.set_trace_callback(queries.append)
        remember_goals_and_candidates(memory)
        self.assertFalse([q for q in queries if 'personal_goals' in q or 'facts' in q])
        self.assertEqual(texts(), sorted(['每周跑三次', '每天喝水']))
