"""GPU admission and residency; no model or GPU required."""
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest

from model_residency import GpuAdmission, GpuBudgetUnavailable, ModelResidency, RESERVED_MIB, MIB


class ResidencyTest(unittest.TestCase):
    def test_a_card_with_room_for_one_model_evicts_the_resident_one_first(self):
        free, events = [6800 * MIB], []
        def allocate(name):
            events.append('load:' + name)
            free[0] -= 4000 * MIB
            return SimpleNamespace(close=lambda: events.append('close:' + name))
        def collect():
            free[0] = 6800 * MIB
        cache = ModelResidency(GpuAdmission(lambda: free[0]), collect)
        cache.load('si', lambda: allocate('si'))
        cache.load('perlica', lambda: allocate('perlica'))
        self.assertEqual(list(cache.models), ['perlica'])
        self.assertLess(events.index('close:si'), events.index('load:perlica'))


class SharedAdmissionTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.job = self.root / 'tts.txt'
        self.job.write_text(f'pid=101\npeakMiB={RESERVED_MIB}\nowner=fixture\n')
        self.used = {101: 0, 202: 2048}
        self.admission = GpuAdmission(lambda: 24 * 1024 * MIB, self.job, lambda: self.used, pid=101)

    def test_other_jobs_unallocated_reservations_are_subtracted(self):
        other = self.root / 'other.txt'
        other.write_text('pid=202\npeakGiB=16\nowner=other\n')
        before = other.read_bytes()
        with self.assertRaises(GpuBudgetUnavailable), self.admission.load():
            self.fail('not admitted')
        self.assertEqual(other.read_bytes(), before)
        self.used[202] = 16 * 1024
        with self.admission.load():
            pass


if __name__ == '__main__':
    unittest.main()
