"""GPU admission and real residency-controller regressions; no model or GPU required."""
import fcntl
from pathlib import Path
import tempfile
import threading
import time
import unittest

from model_residency import GpuAdmission, GpuBudgetUnavailable, ModelResidency, MAX_MODELS, PEAK_MIB, RESERVED_MIB, LOCAL_HEADROOM_MIB, MIB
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

    def test_switching_between_resident_models_reloads_none(self):
        self.assertEqual(MAX_MODELS, 3)
        first = self.cache.load('si', lambda: self.factory('si'))
        self.cache.load('aster', lambda: self.factory('aster'))
        for name in ['si', 'aster'] * 10:
            self.cache.load(name, lambda: self.fail('reloaded'))
        self.assertIs(first, self.cache.load('si', lambda: self.fail('reloaded')))
        self.assertEqual(self.events, ['load:si', 'load:aster'])

    def test_a_fourth_model_evicts_the_least_recently_used(self):
        for name in ('si', 'aster', 'birch'):
            self.cache.load(name, lambda: self.factory(name))
        self.cache.load('si', lambda: self.fail('reloaded'))
        self.cache.load('cedar', lambda: self.factory('cedar'))
        self.assertEqual(list(self.cache.models), ['birch', 'si', 'cedar'])
        self.assertEqual(self.events[3:], ['close:aster', 'collect', 'load:cedar'])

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

    def test_a_dedicated_8_gib_card_admits_one_model(self):
        # Without the ws job file nothing else shares the GPU; an RTX 3070 with the desktop running has about 6.8 GiB free.
        self.cache.admission.free_bytes = lambda: 6800 * MIB
        self.cache.load('si', lambda: self.factory('si'))
        self.assertEqual(list(self.cache.models), ['si'])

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
        self.assertEqual(self.events, ['load:si', 'collect', 'close:si', 'collect', 'load:perlica'])

    def test_too_little_memory_for_even_one_model_still_fails(self):
        self.cache.admission.free_bytes = lambda: (LOCAL_HEADROOM_MIB + PEAK_MIB - 1) * MIB
        with self.assertRaises(GpuBudgetUnavailable):
            self.cache.load('si', lambda: self.fail('allocation must not start'))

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

    def hold_admission_lock(self, seconds):
        held = threading.Event()
        def hold():
            with (self.root / '.admit.lock').open('a') as lock:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                held.set()
                time.sleep(seconds)
        holder = threading.Thread(target=hold)
        holder.start()
        self.addCleanup(holder.join)
        held.wait()

    def test_briefly_busy_admission_lock_is_waited_for(self):
        self.hold_admission_lock(0.5)
        with self.admission.load():
            pass

    def test_busy_admission_lock_fails_after_bounded_wait_without_allocating(self):
        self.hold_admission_lock(3)
        start = time.monotonic()
        with self.assertRaisesRegex(GpuBudgetUnavailable, 'busy'), self.admission.load():
            self.fail('not admitted')
        self.assertLess(time.monotonic() - start, 3)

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
        from unittest import mock
        path = Path(__file__).with_name('serve_tts.py')
        nodes = [n for n in ast.parse(path.read_text()).body if isinstance(n, ast.FunctionDef) and n.name in ('load_entry', 'residency_key', 'engine_key', 'evict')]
        self.built = []
        built = self.built
        class Runtime:
            def __init__(self, voice, lang, variant='v5dev', game_lexicon=False):
                built.append((voice.name, game_lexicon))
                self.identity = {'voice_id': voice.name, 'frontend_lexicon_sha256': 'lexicon-sha' if game_lexicon else None}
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
        for voice, sha in ((plain, None), (lexicon, 'lexicon-sha'), (lexicon, 'lexicon-sha')):
            self.namespace['load_entry'](voice)
            self.assertEqual(self.namespace['loaded'].identity['frontend_lexicon_sha256'], sha)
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


class PreloadTest(unittest.TestCase):
    """serve_tts.load_entry, remember and preload, taken from the source as LoadEntryTest does."""
    def namespace(self, last, installed=()):
        import ast, contextlib, json, os, traceback
        from unittest import mock
        path = Path(__file__).with_name('serve_tts.py')
        nodes = [n for n in ast.parse(path.read_text()).body
                 if isinstance(n, ast.FunctionDef) and n.name in ('load_entry', 'remember', 'preload', 'residency_key', 'engine_key')]
        built = []
        class Runtime:
            lang = 'ja'
            def __init__(self, voice, lang, variant='v5dev', game_lexicon=False):
                built.append((voice.name, variant))
            def switch(self, voice, lang):
                built.append(('switch', voice.name))
            def synthesize(self, text, output_name, accelerated=False, keep_files=True):
                built.append(('warm', text, accelerated, keep_files))
            def close(self):
                pass
        namespace = dict(gc=mock.Mock(), Runtime=Runtime, HTTPException=Exception, GpuBudgetUnavailable=GpuBudgetUnavailable,
                         LexiconInstalled=Exception, residency=ModelResidency(GpuAdmission(lambda: 32 * 1024 * MIB), lambda: None),
                         loaded=None, loaded_key=None, LAST_LOADED=last, json=json, os=os,
                         gpu=contextlib.nullcontext, traceback=traceback, built=built, registry=lambda: dict(enumerate(installed)))
        exec(compile(ast.Module(nodes, []), str(path), 'exec'), namespace)
        return namespace

    def test_a_new_process_preloads_only_the_runtime_the_last_one_used_last(self):
        with tempfile.TemporaryDirectory() as tmp:
            last = Path(tmp) / 'tts-last-loaded.json'
            entries = {(voice_id, variant): entry(voice_id, variant) for voice_id, variant in (('A', 'v5turbo'), ('B', 'v5dev'), ('C', 'v5turbo'), ('D', 'v5dev'))}
            before = self.namespace(last, entries.values())
            for key in (('A', 'v5turbo'), ('B', 'v5dev'), ('A', 'v5turbo'), ('C', 'v5turbo'), ('D', 'v5dev')):
                before['load_entry'](entries[key])
            after = self.namespace(last, entries.values())
            after['preload']()
            self.assertEqual(after['built'], [('D', 'v5dev'), ('warm', 'こんにちは。', True, False)])
            after['load_entry'](entries['D', 'v5dev'])
            self.assertEqual(len(after['built']), 2)
            # A replaced pack has another version, so the record no longer names an installed voice.
            replaced = self.namespace(last, [entry('D', 'v5dev', version='2')])
            replaced['preload']()
            self.assertEqual(replaced['built'], [])

    def test_without_a_record_nothing_is_preloaded(self):
        with tempfile.TemporaryDirectory() as tmp:
            ns = self.namespace(Path(tmp) / 'tts-last-loaded.json')
            ns['preload']()
            self.assertEqual(ns['built'], [])


if __name__ == '__main__':
    unittest.main()
