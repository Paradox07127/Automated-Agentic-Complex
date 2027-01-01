from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from character_agent.services.store import RunStore  # noqa: E402
from tool_gateway.ledger import EffectLedger  # noqa: E402


class LedgerTest(unittest.TestCase):
    def test_an_action_done_once_is_not_done_again(self):
        tmp = tempfile.TemporaryDirectory(); self.addCleanup(tmp.cleanup)
        store = RunStore(Path(tmp.name) / 'runs.sqlite'); self.addCleanup(store.close)
        ledger = EffectLedger(store)
        receipt = {'effect': 'confirmed', 'tool': 'desktop_act'}
        effect = ledger.effect('run:1', 'run', 'desktop_act', 'hash')
        self.assertIsNone(effect.replay)
        with effect:
            effect.settle('committed', receipt)
        self.assertEqual(ledger.effect('run:1', 'run', 'desktop_act', 'hash').replay, receipt)
        with self.assertRaisesRegex(ValueError, 'effect_conflict'):
            ledger.effect('run:1', 'run', 'desktop_open', 'hash')
        failed = ledger.effect('run:2', 'run', 'desktop_act', 'hash')
        with self.assertRaises(RuntimeError), failed:
            raise RuntimeError('handler failed')
        self.assertEqual(ledger.effect('run:2', 'run', 'desktop_act', 'hash').replay,
                         {'error': {'code': 'effect_unknown'}})
        self.assertEqual(ledger.acknowledge('run'), ['desktop_act'])
        self.assertEqual(ledger.acknowledge('run'), [])
        self.assertEqual(ledger.effect('run:2', 'run', 'desktop_act', 'hash').replay,
                         {'error': {'code': 'effect_unknown'}})
