"""GPU admission and real residency-controller regressions; no model or GPU required."""
import fcntl
import gc
from pathlib import Path
import tempfile
import threading
import unittest
from unittest import mock
import weakref

from model_residency import GpuAdmission, GpuBudgetUnavailable, ModelResidency, PEAK_MIB, RESERVED_MIB, LOCAL_HEADROOM_MIB, MIB
from voice_packs import Entry


def entry(voice_id, variant='v5dev', game_lexicon=False, version='1'):
    """A zh registry entry of an installed voice, as voice_packs.installed builds it."""
    return Entry({'version': version, 'variant': variant, 'game_lexicon': game_lexicon}, voice_id, 'zh', Path('voices') / voice_id, [])


class ResidencyTest(unittest.TestCase):
    def setUp(self):
        self.events = []
        self.cache = ModelResidency(GpuAdmission(lambda: 32 * 1024 * MIB), lambda: self.events.append('collect'))

    def factory(self, name):
        events = self.events
        class Model:
            def close(self):
                events.append('close:' + name)
        events.append('load:' + name)
        return Model()

    def test_load_failure_keeps_the_resident_models_and_caches_nothing_new(self):
        self.cache.load('si', lambda: self.factory('si'))
        def fail():
            raise RuntimeError('synthetic load failure')
        with self.assertRaisesRegex(RuntimeError, 'synthetic'):
            self.cache.load('aster', fail)
        self.assertEqual(list(self.cache.models), ['si'])
        self.assertNotIn('close:si', self.events)

    def test_headroom_is_checked_again_for_every_new_model(self):
        free = [32 * 1024 * MIB]
        self.cache.admission.free_bytes = lambda: free[0]
        self.cache.load('si', lambda: self.factory('si'))
        free[0] = (LOCAL_HEADROOM_MIB + PEAK_MIB - 1) * MIB
        with self.assertRaises(GpuBudgetUnavailable):
            self.cache.load('aster', lambda: self.fail('allocation must not start'))
        # The resident model was evicted to make room, and freed too little.
        self.assertEqual(list(self.cache.models), [])
        self.assertIn('close:si', self.events)

    def test_a_card_with_room_for_one_model_evicts_the_resident_one_first(self):
        free = [6800 * MIB]
        self.cache.admission.free_bytes = lambda: free[0]
        def allocate(name):
            free[0] -= 4000 * MIB
            return self.factory(name)
        def collect():
            self.events.append('collect')
            free[0] = 6800 * MIB
        self.cache.cleanup = collect
        self.cache.load('si', lambda: allocate('si'))
        self.cache.load('perlica', lambda: allocate('perlica'))
        self.assertEqual(list(self.cache.models), ['perlica'])
        self.assertLess(self.events.index('close:si'), self.events.index('load:perlica'))

    def test_post_load_violation_closes_the_new_model(self):
        free = [32 * 1024 * MIB]
        self.cache.admission.free_bytes = lambda: free[0]
        def allocate():
            free[0] = (LOCAL_HEADROOM_MIB - 1) * MIB
            return self.factory('si')
        with self.assertRaises(GpuBudgetUnavailable):
            self.cache.load('si', allocate)
        self.assertEqual(self.cache.models, {})
        self.assertIn('close:si', self.events)

    def test_a_rejected_model_is_unreachable_when_the_cache_is_collected(self):
        free = [32 * 1024 * MIB]
        self.cache.admission.free_bytes = lambda: free[0]
        refs, alive = [], []
        def allocate():
            free[0] = (LOCAL_HEADROOM_MIB - 1) * MIB
            model = self.factory('si')
            model.cycle = model
            refs.append(weakref.ref(model))
            return model
        def collect():
            gc.collect()
            alive.append(refs[-1]() is not None)
        self.cache.cleanup = collect
        with self.assertRaises(GpuBudgetUnavailable):
            self.cache.load('si', allocate)
        self.assertEqual(alive, [False])

    def test_a_model_load_error_is_not_an_admission_failure(self):
        def fail():
            raise FileNotFoundError('s1.ckpt')
        with self.assertRaises(FileNotFoundError):
            self.cache.load('si', fail)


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

    def test_cannot_borrow_another_process_reservation(self):
        self.job.write_text(f'pid=999\npeakMiB={RESERVED_MIB}\n')
        with self.assertRaises(GpuBudgetUnavailable), self.admission.load():
            self.fail('not admitted')

    def test_busy_admission_lock_refuses_allocation_and_allows_retry(self):
        held, release = threading.Event(), threading.Event()

        def hold():
            with (self.root / '.admit.lock').open('a') as lock:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                held.set()
                release.wait(3)

        holder = threading.Thread(target=hold)
        holder.start()
        try:
            self.assertTrue(held.wait(2))
            with mock.patch('model_residency.LOCK_WAIT_SECONDS', 0.05):
                with self.assertRaises(GpuBudgetUnavailable), self.admission.load():
                    self.fail('not admitted')
        finally:
            release.set()
            holder.join()
        with self.admission.load():
            pass

    def test_peak_overshoot_is_rejected_and_lock_is_released(self):
        with self.assertRaises(GpuBudgetUnavailable), self.admission.load():
            self.used[101] = RESERVED_MIB + 1
        self.used[101] = 0
        with self.admission.load():
            pass

    def test_missing_or_malformed_registration_fails_closed(self):
        for contents in ('pid=bad\npeakMiB=4923\n', 'pid=101\npeakMiB=1\n', f'pid=101\npeakMiB={PEAK_MIB}\n'):
            self.job.write_text(contents)
            with self.assertRaises(GpuBudgetUnavailable), self.admission.load():
                self.fail('not admitted')
        self.job.unlink()
        with self.assertRaises(GpuBudgetUnavailable), self.admission.load():
            self.fail('not admitted')


class LoadEntryTest(unittest.TestCase):
    """serve_tts.load_entry, taken from the source because serve_tts needs FastAPI and a token file to import."""
    def setUp(self):
        import ast
        path = Path(__file__).with_name('serve_tts.py')
        nodes = [n for n in ast.parse(path.read_text()).body if isinstance(n, ast.FunctionDef) and n.name in ('load_entry', 'residency_key', 'engine_key', 'evict')]
        self.built = []
        built = self.built
        class Runtime:
            def __init__(self, voice, lang, variant='v5dev', game_lexicon=False):
                built.append((voice.name, game_lexicon))
                self.identity = {'voice_id': voice.name, 'game_lexicon': game_lexicon}
            def switch(self, voice, lang):
                built.append(('switch', voice.name))
                self.identity = {**self.identity, 'voice_id': voice.name}
            def close(self):
                built.append(('close', self.identity['voice_id']))
        class HTTPException(Exception):
            pass
        class LexiconInstalled(Exception):
            pass
        self.namespace = dict(gc=mock.Mock(), Runtime=Runtime, HTTPException=HTTPException, GpuBudgetUnavailable=GpuBudgetUnavailable, LexiconInstalled=LexiconInstalled,
                              residency=ModelResidency(GpuAdmission(lambda: 32 * 1024 * MIB), lambda: None), loaded=None, loaded_key=None,
                              remember=lambda key: None)
        self.namespace['resident'] = self.namespace['residency'].models
        exec(compile(ast.Module(nodes, []), str(path), 'exec'), self.namespace)

    def test_entries_sharing_a_voice_get_their_own_lexicon_runtime(self):
        plain, lexicon = entry('X'), entry('X', game_lexicon=True)
        for voice, game_lexicon in ((plain, False), (lexicon, True), (lexicon, True)):
            self.namespace['load_entry'](voice)
            self.assertEqual(self.namespace['loaded'].identity['game_lexicon'], game_lexicon)
        self.assertEqual(self.built, [('X', False), ('X', True)])

    def test_turbo_voices_share_one_runtime_that_switches_and_dev_voices_get_their_own(self):
        a, b, d = entry('A', 'v5turbo'), entry('B', 'v5turbo'), entry('D', 'v5dev')
        for voice in (a, b, b, d, a):
            self.namespace['load_entry'](voice)
            self.assertEqual(self.namespace['loaded'].identity['voice_id'], voice.voice_id)
        self.assertEqual(self.built, [('A', False), ('switch', 'B'), ('D', False), ('switch', 'A')])

    def test_a_replaced_pack_is_switched_to_again_with_the_same_key(self):
        a = entry('A', 'v5turbo')
        self.namespace['load_entry'](a)
        self.namespace['evict']('A')
        self.namespace['load_entry'](a)
        self.assertEqual(self.built, [('A', False), ('switch', 'A')])


class GpuLockTest(unittest.TestCase):
    """serve_tts.gpu with the real collector, taken from the source like LoadEntryTest."""
    def test_requests_freeze_nothing_beyond_what_the_load_froze(self):
        import ast
        import contextlib
        path = Path(__file__).with_name('serve_tts.py')
        nodes = [n for n in ast.parse(path.read_text()).body if isinstance(n, ast.FunctionDef) and n.name == 'gpu']
        namespace = dict(gc=gc, contextlib=contextlib, lock=threading.Lock())
        exec(compile(ast.Module(nodes, []), str(path), 'exec'), namespace)
        self.addCleanup(gc.unfreeze)
        gc.collect()
        gc.freeze()  # what load_entry freezes with the runtime
        loaded = gc.get_freeze_count()
        for _ in range(100):
            response = type('Stream', (), {})  # alive while the lock is let go, garbage after, like ndjson's class
            with namespace['gpu']():
                pass
            del response
        self.assertEqual(gc.get_freeze_count(), loaded)


if __name__ == '__main__':
    unittest.main()
